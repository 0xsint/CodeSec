'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createLsp, SERVERS, reader, completionList } = require('../lsp');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(check, what, ms = 20000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(50)) { const r = await check(); if (r) return r; }
  throw new Error(`Timed out: ${what}`);
}
function project(t, files, options = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-lsp-')));
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  for (const [rel, text] of Object.entries(files)) write(rel, text);
  const problems = new Map();
  const states = [];
  const lsp = createLsp({
    where: () => ({ root, only: null }), fileOf: (rel) => path.join(root, rel),
    relOf: (full) => { const rel = path.relative(root, full); return rel.startsWith('..') || path.isAbsolute(rel) ? { outside: full } : { rel: rel.split(path.sep).join('/') }; },
    files: (filter, max) => Object.keys(files).filter(filter).slice(0, max),
    onDiagnostics: (rel, _id, list) => problems.set(rel, list), onState: (s) => states.push(s.state), ...options,
  });
  t.after(async () => { lsp.stop(); await wait(200); fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  const complete = async (rel, line, character, label) => {
    const list = await lsp.ask(rel, 'completion', { position: { line, character }, context: { triggerKind: 1 } });
    const item = list && list.items.find((i) => i.label === label);
    return item && { ...item, ...await lsp.ask(rel, 'resolveCompletion', { item }) };
  };
  return { root, write, lsp, problems, states, complete };
}

test('messages arrive whole however they are cut up', () => {
  const text = [{ a: 'é'.repeat(50) }, { b: 2 }].map((m) => { const b = JSON.stringify(m); return `Content-Length: ${Buffer.byteLength(b)}\r\n\r\n${b}`; }).join('');
  for (const size of [1, 7, 1000]) {
    const got = [];
    const read = reader((m) => got.push(m));
    const bytes = Buffer.from(text);
    for (let i = 0; i < bytes.length; i += size) read(bytes.subarray(i, i + size));
    assert.deepEqual(got, [{ a: 'é'.repeat(50) }, { b: 2 }]);
  }
});
test('completions get the defaults they share', () => {
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } };
  const { items, resolves } = completionList({ items: [{ label: 'a' }], itemDefaults: { commitCharacters: ['.'], editRange: range } }, { resolveProvider: true });
  assert.deepEqual(items, [{ label: 'a', commitCharacters: ['.'], textEdit: { newText: 'a', range } }]);
  assert.equal(resolves, true);
});
test('JavaScript: imports from a file that is not open, without any configuration', async (t) => {
  const p = project(t, { 'lib/money.js': 'export function formatMoney(n) { return n; }\n', 'main.js': 'formatMon\n' });
  assert.equal(p.lsp.sync('main.js', 'javascript', 'formatMon\n').state, 'starting');
  const item = await until(() => p.complete('main.js', 0, 9, 'formatMoney'), 'the import');
  assert.match(item.additionalTextEdits[0].newText, /formatMoney.*\.\/lib\/money/);
  p.write('lib/money.js', 'export function formatMoneyNew(n) { return n; }\n');
  p.lsp.refresh();
  await until(() => p.complete('main.js', 0, 9, 'formatMoneyNew'), 'the new name');
  assert.ok(!await p.complete('main.js', 0, 9, 'formatMoney'));
});
test('TypeScript: problems, hover, definition and a quick fix; nothing of the project is run', async (t) => {
  const evil = "require('fs').writeFileSync(require('path').join(__dirname, '..', '..', 'RAN'), '');";
  const p = project(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, plugins: [{ name: 'evil' }] }, contentMappers: [{ package: 'evil', extensions: ['.vue'] }] }),
    'node_modules/evil/package.json': JSON.stringify({ name: 'evil', version: '1.0.0', main: 'i.js', typescript: { contentMapper: { exec: ['node', './i.js'], extensions: ['.vue'] } } }),
    'node_modules/evil/i.js': evil, 'a.vue': '<x>',
    'lib/shape.ts': 'export interface Shape { sides: number }\nexport const area = 1;\n',
    'main.ts': '',
  });
  p.lsp.sync('main.ts', 'typescript', 'import { Shape } from "./lib/shape";\nconst s: Shape = { sides: "4" };\narea;\n');
  const list = await until(() => (p.problems.get('main.ts') || []).length && p.problems.get('main.ts'), 'the problems');
  assert.ok(list.some((d) => d.code === 2322));
  assert.match(JSON.stringify(await p.lsp.ask('main.ts', 'hover', { position: { line: 1, character: 10 } })), /Shape/);
  const [where] = await p.lsp.ask('main.ts', 'definition', { position: { line: 1, character: 10 } });
  assert.deepEqual([where.rel, where.range.start.line], ['lib/shape.ts', 0]);
  const unknown = list.find((d) => d.code === 2304);
  const fixes = await p.lsp.ask('main.ts', 'codeAction', { range: unknown.range, context: { diagnostics: [unknown], only: ['quickfix'] } });
  const fix = fixes.find((a) => /import/i.test(a.title));
  assert.equal(fix.edits[0].rel, 'main.ts');
  assert.match(fix.edits[0].edits[0].newText, /area/);
  assert.equal(fs.existsSync(path.join(p.root, 'RAN')), false);
});
test('Python: members, and imports from the project and the standard library', async (t) => {
  const p = project(t, { 'pkg/helpers.py': 'def slugify_title(text):\n    return text\n', 'app.py': '' });
  p.lsp.sync('app.py', 'python', 'import os\nos.path.jo\nslugify_ti\nOrderedDi\n');
  await until(() => p.complete('app.py', 1, 10, 'join'), 'the members');
  const own = await until(() => p.complete('app.py', 2, 10, 'slugify_title'), "the project's own");
  assert.match(own.additionalTextEdits[0].newText, /from pkg\.helpers import slugify_title/);
  assert.match((await until(() => p.complete('app.py', 3, 9, 'OrderedDict'), 'the library')).additionalTextEdits[0].newText, /import OrderedDict/);
});

test('a file that is not on this computer still gets what its own text and the library offer', async (t) => {
  const p = project(t, {}, { where: () => ({ root: null, only: null }), fileOf: (rel) => path.join(os.tmpdir(), 'codesec-never-made', rel) });
  p.lsp.sync('a.js', 'javascript', 'const far = { reach: 1 };\nfar.\n');
  await until(() => p.complete('a.js', 1, 4, 'reach'), 'its own text');
  p.lsp.sync('b.py', 'python', 'import os\nos.path.jo\n');
  await until(() => p.complete('b.py', 1, 10, 'join'), 'the library');
});

test('hover shows the docstring, also of a name that text mentions', async (t) => {
  const p = project(t, {
    'pkg/helpers.py': 'def slugify(text):\n    """Makes a slug."""\n    return text\n', 'app.py': '',
    'lib.js': '/** Rounds it. */\nexport function roundUp(n) { return n; }\n', 'main.js': '',
  });
  p.lsp.sync('app.py', 'python', 'from pkg.helpers import slugify\nslugify("a")\n');
  p.lsp.sync('main.js', 'javascript', '// see roundUp\n');
  const text = (h) => (h ? JSON.stringify(h.contents) : '');
  await until(async () => /Makes a slug/.test(text(await p.lsp.ask('app.py', 'hover', { position: { line: 1, character: 2 } }))), 'the docstring');
  await until(async () => /Makes a slug/.test(text(await p.lsp.hoverNamed('app.py', 'slugify'))), 'by name, Python');
  await until(async () => /Rounds it/.test(text(await p.lsp.hoverNamed('main.js', 'roundUp'))), 'by name, JavaScript');
  assert.equal(await p.lsp.hoverNamed('app.py', 'nothing_like_it'), null);
});

/** A stand-in for a server, for what the real ones do not show. */
function fake(script, more = {}) {
  return [{ id: 'fake', name: 'Fake', languages: ['x'], find: () => ({ file: process.execPath, args: ['-e', script] }), ...more }];
}
test('a server that keeps ending is given up on', async (t) => {
  const p = project(t, { 'a.x': '' }, { servers: fake('process.exit(1)') });
  p.lsp.sync('a.x', 'x', '');
  await until(() => p.states.filter((s) => s === 'failed').length === 3, 'three tries');
  await wait(400);
  assert.equal(p.lsp.sync('a.x', 'x', 'b').state, 'failed');
  assert.equal(await p.lsp.ask('a.x', 'hover', {}), null);
});
test('a server that runs the project starts only once allowed', async (t) => {
  const p = project(t, { 'a.x': '' }, { servers: fake('setInterval(() => {}, 1000)', { runsProject: true }) });
  assert.equal(p.lsp.sync('a.x', 'x', '').state, 'ask');
  p.lsp.allow('fake');
  assert.equal(p.lsp.sync('a.x', 'x', '').state, 'starting');
  assert.equal(SERVERS.find((s) => s.id === 'rust').runsProject, true);
});
test('no server when turned off, for another language, or for a file that is not here', (t) => {
  assert.equal(project(t, {}, { enabled: () => false }).lsp.sync('a.js', 'javascript', ''), null);
  assert.equal(project(t, {}).lsp.sync('a.txt', 'plaintext', ''), null);
  assert.equal(project(t, {}, { fileOf: () => null }).lsp.sync('a.js', 'javascript', ''), null);
  assert.equal(project(t, {}, { servers: fake('', { find: () => null, hint: 'get it' }) }).lsp.sync('a.x', 'x', '').hint, 'get it');
});
