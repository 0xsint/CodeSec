'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const kit = require('../server-kit');
const { DEFAULTS } = require('../settings');

/** A connection whose server is a temp folder. */
function fakeConn(t, { node = '/usr/bin/node v22.1.0\n', uname = 0 } = {}) {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-kit-'));
  t.after(() => fs.rmSync(disk, { recursive: true, force: true, maxRetries: 5 }));
  const at = (p) => path.join(disk, p);
  return {
    disk,
    exec: async (c) => (c === 'uname -s' ? { code: uname, stdout: 'Linux\n' } : { code: 0, stdout: node }),
    list: async () => ({ dir: '/home/me', entries: [] }),
    mkdirp: async (d) => { fs.mkdirSync(at(d), { recursive: true }); },
    write: async (p, b) => { fs.writeFileSync(at(p), b); },
    call: async () => {},
  };
}

async function installed(t) {
  const conn = fakeConn(t);
  const r = await kit.install(conn, { ...DEFAULTS, apiKey: 'sk-secret' });
  const project = path.join(conn.disk, 'project');
  fs.mkdirSync(project);
  fs.writeFileSync(path.join(project, 'bad.js'), 'const cp = require("child_process");\nmodule.exports = (req) => { cp.exec("ls " + req.query.dir); eval(req.query.code); };\n');
  fs.writeFileSync(path.join(project, 'broken.js'), 'const = ;\n');
  fs.writeFileSync(path.join(project, 'package.json'), '{"name":"x","scripts":{"test":"node -e \\"console.log(6*7)\\""}}');
  const script = path.join(conn.disk, r.dir, 'server/codesec.js');
  return { conn, r, project, script, run: (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', cwd: project }) };
}

test('the installed copy scans, lints, reports, maps and runs the tests on its own', async (t) => {
  const { r, project, run } = await installed(t);
  assert.equal(r.bin, '/home/me/.codesec/bin/codesec');
  const scan = run('scan', '--fail');
  assert.equal(scan.stderr, '');
  assert.match(scan.stdout, /bad\.js:2 /);
  assert.equal(scan.status, 1);
  assert.ok(JSON.parse(run('scan', project, '--json').stdout).length);
  assert.match(run('lint').stdout, /error\s+broken\.js:1:/);
  assert.match(run('report').stdout, /wrote/);
  assert.match(fs.readFileSync(path.join(project, 'codesec-report.md'), 'utf8'), /^# CodeSec report/);
  const map = run('map');
  assert.equal(map.stderr, '');
  assert.ok(map.stdout.length > 50);
  assert.match(run('test').stdout, /42/);
  assert.match(run('nonsense').stderr, /Unknown command/);
});

test('share serves the project on this machine only, behind its token', async (t) => {
  const { script, project } = await installed(t);
  const child = spawn(process.execPath, [script, 'share', project]);
  const closed = new Promise((r) => child.on('close', r));
  try {
    const url = await new Promise((resolve, reject) => {
      let out = '';
      child.stdout.on('data', (d) => { out += d; const m = /http:\/\/127\.0\.0\.1:\d+\/\?token=\S+/.exec(out); if (m) resolve(m[0]); });
      child.stderr.on('data', (d) => reject(new Error(String(d))));
    });
    const token = new URL(url).searchParams.get('token');
    const tree = (q, init) => fetch(new URL(`/api/${q}`, url), init);
    assert.match(await (await tree(`tree?token=${token}`)).text(), /bad\.js/);
    assert.equal((await tree('tree')).status, 401);
    const write = await tree(`file?token=${token}`, { method: 'POST', body: JSON.stringify({ path: 'bad.js', content: '' }) });
    assert.ok(write.status >= 400); // read only unless --write was given
    assert.match(fs.readFileSync(path.join(project, 'bad.js'), 'utf8'), /child_process/);
  } finally { child.kill(); await closed; }
});

test('only scan settings are transferred', async (t) => {
  const { conn } = await installed(t);
  const text = fs.readFileSync(path.join(conn.disk, 'home/me/.codesec/config.json'), 'utf8');
  assert.doesNotMatch(text, /secret/);
  assert.deepEqual(Object.keys(JSON.parse(text)).filter((k) => !['minimumSeverity', 'disabledRules', 'exclude', 'cve', 'lint', 'build', 'test'].includes(k)), []);
});

test('a server without a usable Node.js, or not Unix, is explained', async (t) => {
  await assert.rejects(kit.install(fakeConn(t, { node: '' }), DEFAULTS), /none was found/);
  await assert.rejects(kit.install(fakeConn(t, { node: '/usr/bin/node v12.0.0\n' }), DEFAULTS), /it has version 12/);
  await assert.rejects(kit.install(fakeConn(t, { uname: 1 }), DEFAULTS), /Linux, macOS or BSD/);
});

test('the kit has every file that its files load', () => {
  const base = path.join(__dirname, '..');
  const { kitFiles } = require('../server-kit');
  const have = new Set(kitFiles());
  for (const file of have) {
    if (!file.endsWith('.js') || file.startsWith('node_modules/')) continue;
    for (const [, what] of fs.readFileSync(path.join(base, file), 'utf8').matchAll(/require\('(\.[^']+)'\)/g)) {
      const at = path.posix.normalize(path.posix.join(path.posix.dirname(file), what));
      assert.ok([at, `${at}.js`, `${at}.json`, `${at}/index.js`].some((f) => have.has(f)), `${file} loads ${what}`);
    }
  }
});
