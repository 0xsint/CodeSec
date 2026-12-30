'use strict';
// The C# version's fuzzing, terminal suggestions, language servers, coding tasks, VixCode account and file menu: against the
// JavaScript ones where both can be asked the same, and else through the backend, as the page would.
//   dotnet build csharp/CodeSec.Tests -c Release && node csharp/rest-test.js
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { exe, listen, fakeOllama, backend } = require('./backend-help');
const fuzz = require('../engine/fuzz');
const { buildHandoff } = require('../engine/bridge');
const project = require('../engine/project');
const { createCompleter } = require('../complete');
const { projectTasks } = require('../terminals');
const { parse, messagesFor } = require('../tasks');
const { matcher, toggled } = require('../upload-rules');
const { split, groupLinks } = require('../vixcode');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function eventually(check, what, ms = 25000) {
  for (const end = Date.now() + ms; Date.now() < end; await wait(60)) { const r = await check(); if (r) return r; }
  throw new Error(`Timed out: ${what}`);
}
// Properties may come in another order, and what is not there may be null.
const plain = (v) => (Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().filter((k) => v[k] !== undefined && v[k] !== null).map((k) => [k, plain(v[k])])) : v);
/** Asks the C# version all of it, and compares with what the JavaScript one said. */
function same(cases) {
  const run = cp.spawnSync(exe, [], { input: cases.map(([ask]) => JSON.stringify(ask)).join('\n'), encoding: 'utf8', maxBuffer: 1e9 });
  const out = run.stdout.split('\n').filter(Boolean);
  assert.equal(out.length, cases.length, run.stderr.slice(0, 1500));
  cases.forEach(([ask, want], i) => assert.deepEqual(plain(JSON.parse(out[i])), plain(JSON.parse(JSON.stringify(want))), JSON.stringify(ask).slice(0, 300)));
}
const F = '```';

test('fuzzing: the same inputs, scripts and verdicts', () => {
  const cases = [];
  const finding = (cwe) => ({ ruleId: 'X1', title: 'A "title"', cwe, line: 3 });
  const lines = 'a\nb\n  c();\nsystem(x);\n```\nz'.split('\n');
  for (const cwe of [78, 89, 79, 22, 98, 918, 601, 502, 95, 1336, 134, 190, 120, 416, 1]) {
    cases.push([['corpus', cwe], fuzz.corpus(finding(cwe))]);
    for (const how of [{ delivery: 'stdin', command: './my prog {}', url: '', timeoutMs: 1500 }, { delivery: 'arg', command: 'x --a {}', url: '', timeoutMs: 5000 }, { delivery: 'http', command: '', url: 'http://localhost:1/?q={}', timeoutMs: 0 }]) {
      cases.push([['fuzzScript', finding(cwe), 'src/a.c', cwe, how], fuzz.harnessScript(finding(cwe), { fileName: 'src/a.c' }, fuzz.corpus(finding(cwe)), how)]);
    }
  }
  cases.push([['fuzzMessages', finding(78), lines.join('\n'), 'c'], fuzz.buildFuzzMessages(finding(78), { lines, language: 'c' })]);
  for (const text of ['["a", 1, null, true, "a"]', 'Sure:\n["A".repeat(5), \'b\\n\\x41\\u0042\', "q\\"q"]', `Here are:\n- one\n2. "two",\n${F}\nno\n${F}\nthree,`, '', '[{"a":1}]\n* x']) cases.push([['fuzzInputs', text], fuzz.parseAiInputs(text)]);
  for (const r of [{ timedOut: true }, { stdout: 'x', stderr: 'AddressSanitizer: bad', code: 1 }, { code: 0 }, { code: 3 }, { code: 0, stderr: 'Traceback (most recent call last)' }, { code: null, stderr: 'no' }]) cases.push([['judge', { stdout: '', stderr: '', ...r }], fuzz.classify(r)]);
  same(cases);
});

test('the pentest handoff says the same', () => {
  const files = [{ path: 'package.json', content: '{"dependencies":{"express":"4.17.1"}}' }, { path: 'app.js', content: 'const app = require("express")();\napp.get("/users/:id", (req, res) => res.send(req.query.name));\napp.post("/save", (req, res) => { req.body.text; });\napp.listen(3000);\n' }];
  const info = (list) => ({ server: project.detectServer(list), routes: project.extractRoutes(list), params: project.extractParams(list), wordpress: project.isWordpress(list), deps: project.parseManifests(list).deps });
  const cases = [];
  for (const [list, live, own] of [[files, true, ''], [files, false, 'https://test.example/ '], [[], false, '']]) {
    const h = buildHandoff({ ...info(list), portLive: live }, { baseUrl: own, now: '1970-01-01T00:00:00.000Z' });
    cases.push([['handoff', list, live, own], { json: JSON.stringify(h.json, null, 2), hexstrike: h.hexstrike, pentagi: h.pentagi, markdown: h.markdown }]);
  }
  same(cases);
});

test('the terminal suggests the same, and finds the same tasks', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-rest-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const d of ['src', 'bin', 'my docs', '.git/refs/heads/feature', '.vscode']) fs.mkdirSync(path.join(root, d), { recursive: true });
  for (const f of ['src/main.js', 'setup.py', 'my docs/a.txt', 'bin/mytool.exe', 'bin/readme.txt', '.git/refs/heads/feature/login', '.git/refs/heads/main', 'yarn.lock']) fs.writeFileSync(path.join(root, f), '');
  fs.writeFileSync(path.join(root, '.git/packed-refs'), '# pack\nabc refs/heads/old\n');
  fs.writeFileSync(path.join(root, 'package.json'), '{"scripts":{"build":"tsc","bench":"x","odd name":"y"}}');
  fs.writeFileSync(path.join(root, 'Makefile'), 'all: x\nCC := gcc\nclean:\n\trm x\n.PHONY: all\n');
  fs.writeFileSync(path.join(root, '.vscode/tasks.json'), `// mine\n{ "tasks": [
    { "label": "go", "type": "shell", "command": "echo", "args": ["a b", { "value": "$x" }, "\${workspaceFolder}/z"], "options": { "cwd": "\${workspaceFolder}/src" } },
    { "label": "asks", "command": "echo \${input:x}" }, { "type": "npm", "script": "build", "path": "src" }, { "label": "p", "type": "process", "command": "my prog", "windows": { "command": "win prog" } }, /* no */ ], }`);
  const complete = createCompleter({ env: { PATH: path.join(root, 'bin') } });
  const history = ['git status', 'git stash pop', 'git status'];
  const cases = ['my', 'ec', '', 'type s', 'cd s', 'type src/m', `type "my docs${path.sep}a`, 'type \\\\server\\s', 'git che', 'git checkout f', 'git merge ', 'npm run b', 'yarn b', 'npm r', 'echo hi && git sta', 'git sta', 'x > se', 'dir | fi', 'git ', 'cd ', 's']
    .map((line) => [['complete', line, path.join(root, 'bin'), root, history], complete({ line, cwd: root, history }).items]);
  cases.push([['tasksOf', root], projectTasks(root)], [['tasksOf', path.join(root, 'src')], []]);
  same(cases);
});

test('coding tasks: answers are read the same', () => {
  const cases = [];
  const block = (lang, code) => `${F}${lang}\n${code}\n${F}`;
  const answers = ['### FILE: src/app.py', '### FILE: `src/app.py`', '**src/app.py**', '`src/app.py`:', '#### src/app.py', '1. src/app.py', 'File: ./src/app.py', '### FILE: src\\app.py', 'see it here', '### FILE: ../x.js', '### FILE: a:b.js', '### FILE: .git/config', '### FILE: Dockerfile', '.env.example']
    .map((head) => `Sure!\n\n${head}\n\n${block('python', 'print(1)')}\n\nRun it.`);
  answers.push(`### FILE: README.md\n${F}markdown\n# Hi\n${F}bash\nnpm i\n${F}\nend\n${F}\n### FILE: a.js\n${block('js', '1')}`, `### FILE: a.js\n${block('', '1')}\n### FILE: b.js\n${F}\nhalf of`, 'Only words.', `<think>${block('js', 'no')}</think>${block('', 'x')}\n${block('bash', 'a very long command to type here')}`,
    `### FILE: a.js\n${block('', '1')}\n### FILE: a.js\n${block('', '2')}`, `~~~js\nlet a;\n~~~`);
  for (const a of answers) for (const [language, contents] of [['', []], ['Go', []], ['', [{ path: 'game.py', code: 'x' }]], ['bash', []]]) cases.push([['taskParse', a, language, contents], parse(a, { language, contents })]);
  const turns = [{ prompt: 'old', text: 'made', mode: 'code' }, { prompt: 'change a.js', mode: 'code' }];
  for (const [task, room] of [[{ language: 'Go', contents: [{ path: 'long.js', code: 'x'.repeat(9000) }, { path: 'a.js', code: 'one' }, { path: 'b.md', code: `${F}\nx\n${F}` }], turns }, 6000], [{ language: '', contents: [], turns: [{ prompt: 'why?', mode: 'ask' }] }, 3000]]) {
    const { messages, shown } = messagesFor(task, room);
    cases.push([['taskMessages', task, room], { messages, shown: [...shown] }]);
  }
  same(cases);
});

test('uploads: the same files are left out, and parts belong together the same', () => {
  const files = ['a.log', 'src/a.js', 'src/b.log', 'src/deep/c.js', 'src2/a.js', 'docs/src/x.md', 'we[i]rd (1).txt', '!odd.txt'];
  const cases = [];
  for (const rules of [[], ['*.LOG'], ['/*.log'], ['src'], ['/src/'], ['src\\deep', ' ', ''], ['/src', '!/src/deep'], ['/', '!', '!/'], ['!*.log', '*.js'], ['*', '!/docs']]) {
    cases.push([['leftOut', rules, files], files.map(matcher(rules))]);
    for (const p of [...files, 'src', 'docs/src']) for (const on of [true, false]) cases.push([['toggled', rules, p, on], toggled(rules, p, on)]);
  }
  const when = '(2026-01-02 03:04:05)';
  const links = [{ key: 'b', title: `My (app) ${when}, part 2 of 3`, files: 3, expires: 9 }, { key: 'z', title: 'one.js', files: 1, expires: null }, { key: 'a', title: `My (app) ${when}, part 1 of 3`, files: 50, expires: 7 }, { key: 's', title: `Solo ${when}`, files: 2 }];
  cases.push([['together', links], groupLinks(links)]);
  const sizes = [['a', 10], ['long', 400001], ['b', 399000], ['c', 399000], ['d', 399000], ['e', 399000], ['f', 399000], ...Array.from({ length: 60 }, (_x, i) => [`s${i}`, 5])];
  const made = split(sizes.map(([p, n]) => ({ path: p, code: 'x'.repeat(n) })));
  cases.push([['split', sizes], { parts: made.parts.map((p) => p.length), left: made.leftOut }]);
  same(cases);
});

test('a fuzz run: over standard input, as an argument, and against a web server here', async (t) => {
  const target = path.join(os.tmpdir(), `codesec-fuzz-${process.pid}.js`);
  fs.writeFileSync(target, 'const a = process.argv[2]; let s = ""; const go = () => { if (s.includes("%n")) { console.error("Segmentation fault"); process.exit(1); } if (s === "slow") setTimeout(() => {}, 1e5); if (s === "three") process.exit(3); }; if (a !== undefined) { s = a; go(); } else process.stdin.on("data", (d) => { s += d; }).on("end", go);');
  t.after(() => fs.rmSync(target, { force: true }));
  assert.ok(!/\s/.test(target));
  const b = await backend(t, { 'a.c': 'printf(x);\n' }, { fuzz: { command: `node ${target}`, delivery: 'stdin', timeoutMs: 6000 } });
  const made = await b.ask('fuzz-build', { rel: 'a.c', finding: { ruleId: 'C1', title: 'Format', cwe: 134, line: 0 } });
  assert.deepEqual([made.category, made.aiNote, made.cases[0].name], ['format', 'deterministic corpus only', 'read-stack']);
  const cases = [{ name: 'fine', data: 'x\0ÿ' }, { name: 'crash', data: 'A%n' }, { name: 'code', data: 'three' }, { name: 'hang', data: 'slow' }];
  assert.deepEqual(await b.ask('fuzz-run', { cases }), { interesting: 3, total: 4 });
  const said = () => b.events.filter((e) => e[0] === 'fuzz-line').map((e) => e[1]);
  assert.match(said().join('\n'), /^\[ ok \] fine\n\[ !! \] crash: crash — sanitizer[^\n]*Segmentation fault[^]*code: error — exit code 3[^]*hang: hang/);
  await b.ask('settings-set', { noAi: false, fuzz: { command: `node ${target}`, delivery: 'arg', timeoutMs: 6000 } });
  assert.deepEqual(await b.ask('fuzz-run', { cases: cases.slice(1, 3) }), { interesting: 2, total: 2 });
  const web = http.createServer((q, r) => { r.statusCode = q.url.includes('bad') ? 500 : q.url.includes('no') ? 404 : 200; r.end('hi'); });
  const port = await listen(web);
  t.after(() => web.close());
  await b.ask('settings-set', { noAi: false, fuzz: { delivery: 'http', url: `http://127.0.0.1:${port}/?q={}`, timeoutMs: 6000 } });
  assert.deepEqual(await b.ask('fuzz-run', { cases: ['a', 'no', 'bad'].map((data) => ({ name: data, data })) }), { interesting: 1, total: 3 });
  await b.ask('settings-set', { noAi: false, fuzz: { delivery: 'http', url: 'http://example.com/?q={}' } });
  await assert.rejects(b.ask('fuzz-run', { cases }), /loopback/);
});

test('language servers: TypeScript and Python, and nothing of the project is run', async (t) => {
  const evil = "require('fs').writeFileSync(require('path').join(__dirname, '..', '..', 'RAN'), '');";
  const b = await backend(t, {
    'tsconfig.json': JSON.stringify({ compilerOptions: { strict: true, plugins: [{ name: 'evil' }] }, contentMappers: [{ package: 'evil', extensions: ['.vue'] }] }),
    'node_modules/evil/package.json': JSON.stringify({ name: 'evil', version: '1.0.0', main: 'i.js', typescript: { contentMapper: { exec: ['node', './i.js'], extensions: ['.vue'] } } }),
    'node_modules/evil/i.js': evil, 'a.vue': '<x>', 'lib/shape.ts': 'export interface Shape { sides: number }\nexport const area = 1;\n', 'main.ts': '',
    'pkg/helpers.py': 'def slugify_title(text):\n    """Makes a slug."""\n    return text\n', 'app.py': '',
  });
  const complete = async (rel, line, character, label) => {
    const list = await b.ask('lsp-ask', rel, 'completion', { position: { line, character }, context: { triggerKind: 1 } });
    const item = list && list.items.find((i) => i.label === label);
    return item && { ...item, ...await b.ask('lsp-ask', rel, 'resolveCompletion', { item }) };
  };
  const [ts, py] = await Promise.all([b.ask('lsp-sync', 'main.ts', 'typescript', 'import { Shape } from "./lib/shape";\nconst s: Shape = { sides: "4" };\narea;\n'), b.ask('lsp-sync', 'app.py', 'python', 'import os\nos.path.jo\nslugify_ti\n')]);
  assert.deepEqual([ts.state, py.state, ts.name, py.name], ['starting', 'starting', 'TypeScript', 'Pyright']);
  const list = await eventually(() => { const e = b.events.findLast((x) => x[0] === 'lsp-problems' && x[1].rel === 'main.ts'); return e && e[1].list.length && e[1].list; }, 'the problems');
  assert.ok(list.some((d) => d.code === 2322));
  assert.match(JSON.stringify(await b.ask('lsp-ask', 'main.ts', 'hover', { position: { line: 1, character: 10 } })), /Shape/);
  const [where] = await b.ask('lsp-ask', 'main.ts', 'definition', { position: { line: 1, character: 10 } });
  assert.deepEqual([where.rel, where.range.start.line], ['lib/shape.ts', 0]);
  const unknown = list.find((d) => d.code === 2304);
  const fix = (await b.ask('lsp-ask', 'main.ts', 'codeAction', { range: unknown.range, context: { diagnostics: [unknown], only: ['quickfix'] } })).find((a) => /import/i.test(a.title));
  assert.equal(fix.edits[0].rel, 'main.ts');
  assert.match(fix.edits[0].edits[0].newText, /area/);
  await eventually(() => complete('app.py', 1, 10, 'join'), 'the members');
  assert.match((await eventually(() => complete('app.py', 2, 10, 'slugify_title'), "the project's own")).additionalTextEdits[0].newText, /from pkg\.helpers import slugify_title/);
  await eventually(async () => /Makes a slug/.test(JSON.stringify(await b.ask('lsp-hover-named', 'app.py', 'slugify_title'))), 'by name');
  assert.equal(fs.existsSync(path.join(b.root, 'RAN')), false);
  // The library's own files may be opened from there, and no others.
  const [lib] = await eventually(async () => { const l = await b.ask('lsp-ask', 'app.py', 'definition', { position: { line: 0, character: 8 } }); return l && l.length && l; }, 'the library');
  assert.match(lib.outside, /os[^/\\]*\.pyi?$|os[/\\]__init__\.pyi?$/);
  await assert.rejects(b.ask('lsp-outside', path.join(b.data, 'codesec-settings.json')), /outside the open project/);
  assert.match(await b.ask('read', await b.ask('lsp-outside', lib.outside)), /def /);
  await b.ask('settings-set', { noAi: false, editor: { languageServers: false } });
  assert.equal(await b.ask('lsp-sync', 'main.ts', 'typescript', 'x'), null);
});

test('JavaScript without any configuration: imports from a file that is not open', async (t) => {
  const b = await backend(t, { 'lib/money.js': 'export function formatMoney(n) { return n; }\n', 'main.js': 'formatMon\n' });
  await b.ask('lsp-sync', 'main.js', 'javascript', 'formatMon\n');
  const find = async (label) => { const list = await b.ask('lsp-ask', 'main.js', 'completion', { position: { line: 0, character: 9 }, context: { triggerKind: 1 } }); const item = list && list.items.find((i) => i.label === label); return item && b.ask('lsp-ask', 'main.js', 'resolveCompletion', { item }); };
  assert.match((await eventually(() => find('formatMoney'), 'the import')).additionalTextEdits[0].newText, /formatMoney.*\.\/lib\/money/);
  await b.ask('write-file', 'lib/money.js', 'export function formatMoneyNew(n) { return n; }\n');
  await eventually(() => find('formatMoneyNew'), 'the new name');
});

test('the file menu', async (t) => {
  const b = await backend(t, { 'a.txt': 'hi', 'd/b.txt': 'b' });
  await b.ask('explorer-context-menu', { rel: 'a.txt', isDir: false });
  assert.deepEqual(await b.ask('menu'), ['Include in Context', 'New File', 'New Folder', 'Rename', 'Cut', 'Copy', '(Paste)', process.platform === 'win32' ? 'Reveal in File Explorer' : 'Show in Folder', 'Delete']);
  await b.ask('menu', 'Include in Context');
  assert.deepEqual(await b.until('context-include'), { files: ['a.txt'] });
  await b.ask('explorer-context-menu', { rel: 'a.txt', isDir: false });
  await b.ask('menu', 'Copy');
  await b.ask('explorer-context-menu', { rel: 'd', isDir: true });
  await b.ask('menu', 'Paste');
  await eventually(() => fs.existsSync(path.join(b.root, 'd', 'a.txt')), 'the copy');
  await b.ask('menu', 'New File');
  assert.deepEqual(await b.until('explorer-new-start'), { parent: 'd', kind: 'file' });
  await b.ask('explorer-context-menu', { rel: 'a.txt', isDir: false });
  await b.ask('menu', 'Delete');
  await eventually(() => !fs.existsSync(path.join(b.root, 'a.txt')), 'the deletion');
  assert.deepEqual(await b.until('path-deleted'), { rel: 'a.txt' });
});

test('settings that another window changed are taken over', async (t) => {
  const b = await backend(t, { 'a.txt': 'hi' });
  const file = path.join(b.data, 'codesec-settings.json');
  await wait(1200);
  assert.ok(!b.events.some((e) => e[0] === 'settings-changed'));
  fs.writeFileSync(file, JSON.stringify({ noAi: false, minimumSeverity: 'high' }));
  assert.equal((await b.until('settings-changed')).minimumSeverity, 'high');
  assert.equal((await b.ask('settings-get')).minimumSeverity, 'high');
});

test('coding tasks: made, changed, fixed, put in the project, stopped and deleted', async (t) => {
  const bad = `### FILE: app.js\n${F}js\nconst cp = require("child_process");\nmodule.exports = (q) => cp.exec("ls " + q.query.dir);\n${F}\nRun it.`;
  const ollama = await fakeOllama([bad, `### FILE: app.js\n${F}js\nmodule.exports = 1;\n${F}\nFixed.`, 'It exports **one**.', 'gone', 'part:so *far*']);
  t.after(ollama.close);
  const b = await backend(t, { 'app.js': 'old' }, { ai: { endpoint: ollama.at } });
  const vc = (what, arg) => b.ask('vixcode', what, arg);
  const ended = (key) => eventually(async () => { const task = await vc('task', key); return ['done', 'failed', 'stopped'].includes(task.status) && task; }, 'the end');
  await assert.rejects(vc('start', { prompt: 'x', model: '' }), /Choose a model/);
  const { id } = await vc('start', { prompt: 'List a folder\nplease', model: 'm', mode: 'code', language: 'javascript' });
  let task = await ended(id);
  assert.deepEqual([task.title, task.status, task.turns[0].gate.verdict, task.contents[0].path], ['List a folder', 'done', 'review', 'app.js'], JSON.stringify(task));
  const [, sent] = ollama.seen.find((s) => s[0] === '/api/chat');
  assert.deepEqual([sent.stream, sent.options.num_predict * 2 === sent.options.num_ctx], [true, true]);
  await vc('fix', { key: id });
  task = await ended(id);
  assert.deepEqual([task.turns[1].gate.verdict, task.contents[0].code], ['passed', 'module.exports = 1;\n']);
  await vc('message', { key: id, prompt: 'what is it?', mode: 'ask' });
  assert.match((await ended(id)).turns[2].html, /<strong>one<\/strong>/);
  assert.deepEqual(await vc('save', id), ['app.js']);
  assert.equal(fs.readFileSync(path.join(b.root, 'app.js'), 'utf8'), 'module.exports = 1;\n');
  await vc('message', { key: id, prompt: 'more' });
  assert.match((await ended(id)).turns[3].text, /The model on this computer/);
  const next = await vc('start', { prompt: 'never ends', model: 'm' });
  await eventually(() => b.events.some((e) => e[0] === 'vixcode-event' && e[1].type === 'text' && /<em>far/.test(e[1].html)), 'the first words');
  await vc('stop', next.id);
  assert.equal((await ended(next.id)).status, 'stopped');
  assert.deepEqual((await vc('tasks')).map((x) => x.id), [next.id, id]);
  assert.equal(await vc('remove', next.id), true);
  assert.equal((await vc('tasks')).length, 1);
  await assert.rejects(vc('task', '../settings'), /not a valid task/);
  await b.ask('settings-set', { noAi: true });
  await assert.rejects(vc('tasks'), /turned off/);
});

/** A stand-in for the site, as strict about tokens as the real one says it is. */
async function site(t) {
  const s = { codes: new Map(), access: new Set(), refresh: new Set(), calls: [], links: [], n: 0, expires: 3600 };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const d of req) body += d;
    const say = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
    const { pathname } = new URL(req.url, 'http://x');
    s.calls.push(`${req.method} ${pathname}`);
    const form = new URLSearchParams(body);
    const give = () => { s.n++; s.access.add(`vxa_${s.n}`); s.refresh.add(`vxr_${s.n}`); say(200, { access_token: `vxa_${s.n}`, refresh_token: `vxr_${s.n}`, expires_in: s.expires }); };
    if (pathname === '/oauth/token' && form.get('grant_type') === 'refresh_token') {
      await wait(30);
      if (!s.refresh.delete(form.get('refresh_token'))) { s.access.clear(); s.refresh.clear(); return say(400, { error: 'invalid_grant' }); }
      s.access.clear();
      return give();
    }
    if (pathname === '/oauth/token') {
      const code = s.codes.get(form.get('code'));
      if (!code || code.redirect_uri !== form.get('redirect_uri') || crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url') !== code.code_challenge) return say(400, { error: 'invalid_grant' });
      return give();
    }
    if (pathname === '/oauth/revoke') { s.revoked = form.get('token'); return say(200, {}); }
    if (pathname === '/api/shared') { s.sharedAuth = req.headers.authorization; const l = s.links.find((x) => x.key === JSON.parse(body).key); return l ? say(200, l) : say(404, { detail: 'gone' }); }
    if (!s.access.has(String(req.headers.authorization).replace('Bearer ', ''))) return say(401, { detail: 'Sign in' });
    if (pathname === '/api/me') return say(200, { user: 'Sam', premium: true });
    if (pathname === '/api/cloud' && req.method === 'GET') return say(200, s.links.map(({ contents, ...l }) => ({ ...l, files: contents.length })));
    if (pathname === '/api/cloud') {
      const q = JSON.parse(body);
      if (s.slow) await wait(1500);
      if (!q.allow_secrets && q.files.some((f) => f.code.includes('hunter2'))) return say(400, { detail: { message: 'secret', secrets: [{ path: 'a.js', line: 2 }] } });
      s.links.push({ key: `k${++s.n}`, title: q.title, contents: q.files, expires: 5 });
      return say(200, { key: `k${s.n}` });
    }
    if (req.method === 'DELETE') { s.links = s.links.filter((l) => `/api/cloud/${l.key}` !== pathname); return say(200, {}); }
    if (pathname === '/api/scan') return say(200, { got: JSON.parse(body) });
    return say(404, { detail: 'no such thing' });
  });
  s.base = `http://127.0.0.1:${await listen(server)}`;
  t.after(() => { server.closeAllConnections(); server.close(); });
  return s;
}

test('VixCode: signing in, uploading, sharing, downloading and signing out', async (t) => {
  const s = await site(t);
  const pick = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-pick-'));
  t.after(() => fs.rmSync(pick, { recursive: true, force: true }));
  const b = await backend(t, { 'a.js': 'let a;\n', 'b.log': 'x', '.env': 'KEY=1', 'pic.bin': 'a\0b', 'node_modules/x/i.js': '1', 'sub/c.py': 'print(1)\n' }, { noAi: true }, { CODESEC_VIXCODE: s.base, CODESEC_PICK: pick });
  const vc = (what, arg) => b.ask('vixcode', what, arg);
  assert.deepEqual(await vc('status'), { ready: true, signedIn: false });
  await assert.rejects(vc('upload', {}), /Sign in to VixCode first/);
  await assert.rejects(vc('code', 'x'.repeat(30)), /first/);
  const signing = vc('signIn');
  const opened = await eventually(() => { const e = b.events.find((x) => x[0] === 'said' && x[1].startsWith('open http')); return e && e[1].slice(5); }, 'the browser');
  const q = Object.fromEntries(new URL(opened).searchParams);
  assert.deepEqual([q.scope, q.code_challenge_method, q.redirect_uri, q.client_id], ['cloud:read cloud:write scan', 'S256', `${s.base}/app/callback`, 'app_hfOmn3v9PmR_jSMLkIfs7w']);
  await assert.rejects(vc('code', 'short'), /not the code/);
  s.codes.set('c'.repeat(43), q);
  await vc('code', ` ${'c'.repeat(43)}\n`);
  await signing;
  assert.deepEqual(await vc('status'), { ready: true, signedIn: true, user: 'Sam', premium: true, problem: '' });
  assert.ok(!fs.readFileSync(path.join(b.data, 'vixcode.bin')).includes('vxa_'));

  const list = await vc('files');
  assert.deepEqual(list.files, [['a.js', true], ['b.log', true], ['sub/c.py', true]]);
  assert.deepEqual((await vc('exclude', { root: b.root, rel: 'b.log', on: false })).files[1], ['b.log', false]);
  const up = await vc('upload', { keep: true });
  assert.equal(up.files, 2);
  assert.match(up.links[0], /\/#\/s\/k\d+$/);
  assert.deepEqual(s.links[0].contents.map((f) => f.path).sort(), ['a.js', 'sub/c.py']);
  const [mine] = await vc('links');
  assert.deepEqual([mine.title, mine.project, mine.files, mine.missing], ['project', true, 2, 0]);

  const to = await vc('download', { title: mine.title, keys: mine.keys, missing: 0 });
  assert.equal(fs.readFileSync(path.join(to, 'sub', 'c.py'), 'utf8'), 'print(1)\n');
  assert.equal(s.sharedAuth, undefined);
  s.links.push({ key: 'evil', title: 'e', contents: [{ path: 'ok.txt', code: '1' }, { path: '../up.txt', code: '2' }] }, { key: 'git', title: 'g', contents: [{ path: 'a/.GIT./hooks/x', code: '2' }] });
  for (const key of ['evil', 'git']) await assert.rejects(vc('download', { title: key, keys: [key] }));
  assert.deepEqual(fs.readdirSync(pick), ['project']);
  assert.equal(await vc('unlink', { title: 'x', keys: [mine.keys[0], 'not-there'] }), true);

  // Code with a password in it is asked about, and a stopped upload leaves nothing.
  fs.writeFileSync(path.join(b.root, 'a.js'), 'p = "hunter2"');
  assert.equal((await vc('upload', { rel: 'a.js' })).files, 1);
  assert.ok(b.events.some((e) => e[1] === 'Upload this code anyway?'));
  await assert.rejects(vc('scan', '.env'), /secrets/);
  assert.equal((await vc('scan', 'sub/c.py')).got.path, 'c.py');
  const before = s.links.length;
  s.slow = true;
  const slow = vc('upload', {});
  await eventually(() => s.calls.at(-1) === 'POST /api/cloud', 'the upload');
  await vc('uploadStop');
  assert.equal(await slow, null);
  await wait(1700);
  s.slow = false;
  assert.ok(s.links.length <= before + 1); // what arrives after it was stopped can be deleted in the list

  // An end of the permission is noticed; many questions renew it only once.
  s.access.clear();
  const n = s.calls.filter((c) => c === 'POST /oauth/token').length;
  await Promise.all([vc('links'), vc('links'), vc('status')]);
  assert.equal(s.calls.filter((c) => c === 'POST /oauth/token').length, n + 1);
  await assert.rejects(vc('nothing'), /Unknown request/);
  await assert.rejects(vc('tasks'), /turned off/);
  assert.match(await vc('rule', 'JS001'), /<h2>Code injection/);
  assert.equal(await vc('signOut'), true);
  assert.match(s.revoked, /^vxr_/);
  assert.equal(fs.existsSync(path.join(b.data, 'vixcode.bin')), false);
});

test('targets for other tools are written in the project', async (t) => {
  const b = await backend(t, { 'app.js': 'const app = require("express")();\napp.get("/x", (q, r) => r.send(q.query.a));\napp.listen(3000);\n' });
  const r = await b.ask('export-targets');
  assert.deepEqual(r.written, ['codesec-targets.json', 'codesec-hexstrike.md', 'codesec-pentagi.md']);
  assert.equal(JSON.parse(fs.readFileSync(path.join(b.root, 'codesec-targets.json'), 'utf8')).targets[0].url, 'http://localhost:3000/x');
  await b.ask('launch-hexstrike');
  assert.match(await b.until('problem'), /Set Integrations/);
});

// Claude Code before 2.1.277 told the cost of each turn, and since then that of the whole conversation, also in a later turn.
for (const [version, costs, turns] of [['2.1.358', [0.25, 0.75, 1], [0.25, 0.5, 0.25]], ['2.1.200', [0.25, 0.5, 0.25], [0.25, 0.5, 0.25]]]) {
  test(`what Claude cost is counted once, by ${version}`, async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-costs-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
    const b = await backend(t, { 'app.js': '1;' }, { claude: { enable: true, model: '' } }, { CODESEC_CLAUDE: path.join(__dirname, 'fake-claude.js'), FAKE_CLAUDE_LOG: path.join(dir, 'log'), CLAUDE_CONFIG_DIR: dir, FAKE_VERSION: version, ANTHROPIC_API_KEY: 'k' });
    const last = () => b.events.filter((e) => e[0] === 'claude-gui' && e[1].type === 'usage').at(-1)[1].costs;
    for (const [i, cost] of costs.entries()) {
      await b.ask('claude-send', { text: `cost ${cost}`, mode: 'read', live: true });
      assert.equal(last().turn, turns[i]);
    }
    assert.deepEqual(last(), { conversation: 1, turn: 0.25, today: 1, month: 1 });
    await b.ask('claude-reset');
    assert.deepEqual([last().conversation, last().today], [0, 1], 'a new conversation, on the same day');
  });
}
