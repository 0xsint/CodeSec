'use strict';
// Installs dist/CodeSec-Setup-*.exe into a temporary folder, updates it and removes it. What would go into the registry and the
// Start menu goes into a key and a folder of the test, so an installed CodeSec is not touched.
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const dist = path.join(__dirname, 'dist');
const app = path.join(process.env.CODESEC_DIST || dist, 'win-x64'); // what was packed; see publish.js
const version = /<Version>([^<]+)/.exec(fs.readFileSync(path.join(__dirname, 'Directory.Build.props'), 'utf8'))[1];
const setup = path.join(dist, `CodeSec-Setup-${version}.exe`);
const KEY = 'HKCU\\Software\\CodeSec-setup-test';
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const reg = (...a) => cp.spawnSync('reg.exe', a, { encoding: 'utf8' }).stdout;
// Of the installed programs only which there are: others may change what theirs say meanwhile.
const real = () => ['HKCU\\Software\\Classes\\codesec', 'HKCU\\Software\\Classes\\*\\shell'].map((k) => reg('query', k, '/s')).join('') + reg('query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall') + reg('query', 'HKCU\\Environment', '/v', 'Path');

test('installs, updates and uninstalls', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec setup '));
  const env = { ...process.env, CODESEC_SETUP_TEST: path.join(dir, 'windows'), __COMPAT_LAYER: 'RunAsInvoker' }; // no question for an administrator
  t.after(async () => { reg('delete', KEY, '/f'); await wait(300); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); });
  const run = (exe, ...a) => cp.spawnSync(exe, a, { env, encoding: 'utf8' });
  const before = real();
  const folder = path.join(dir, 'Programs', 'Code Sec');
  const has = (f) => fs.existsSync(path.join(folder, f));

  // "Open with" still leads to a CodeSec that is gone
  const openWith = `${KEY}\\Classes\\Applications\\CodeSec.exe\\shell\\open\\command`;
  reg('add', openWith, '/ve', '/d', `"${path.join(dir, 'gone', 'CodeSec.exe')}" "%1"`, '/f');

  // A shortcut with the name from before
  const shortcuts = path.join(dir, 'windows/Programs');
  fs.mkdirSync(shortcuts, { recursive: true });
  fs.writeFileSync(path.join(shortcuts, 'CodeSec (C#).lnk'), '');

  // What is on PATH already stays as it is, with its variables
  const PATH = `${KEY}\\Environment`;
  const onPath = () => /REG_EXPAND_SZ\s+(.*?)\r?\n/.exec(reg('query', PATH, '/v', 'Path'))[1];
  reg('add', PATH, '/v', 'Path', '/t', 'REG_EXPAND_SZ', '/d', '%USERPROFILE%\\x;C:\\y', '/f');

  const first = run(setup, '--quiet', '--folder', folder, '--without', 'claude,server,containers,network');
  assert.equal(first.status, 0, first.stderr);
  for (const f of ['CodeSec.exe', 'Uninstall.exe', 'ui/index.html', 'ui/ssh.html', 'vscode-server/node.exe', 'build/icon.ico', 'preload.js']) assert.ok(has(f), f);
  assert.ok(!has('server-kit') && !has('node_modules/@anthropic-ai') && !has('.new') && !has('.old'));
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(folder, 'features.json'), 'utf8')), { ssh: true, server: false, network: false, gitExclude: true, containers: false });
  assert.ok(fs.statSync(path.join(folder, 'Uninstall.exe')).size < 80e6);
  assert.match(reg('query', KEY, '/s'), /UninstallString[^\n]+Code Sec\\Uninstall\.exe" --uninstall/);
  assert.match(reg('query', `${KEY}\\Classes\\codesec\\shell\\open\\command`, '/ve'), /CodeSec\.exe" "%1"/);
  assert.ok(reg('query', openWith, '/ve').includes(`"${path.join(folder, 'CodeSec.exe')}" "%1"`));
  assert.match(reg('query', `${KEY}\\Classes\\*\\OpenWithList`), /CodeSec\.exe/);
  assert.deepEqual(fs.readdirSync(shortcuts), [`CodeSec ${version}.lnk`]);
  assert.ok(reg('query', `${KEY}\\Classes\\*\\shell\\CodeSecCs`, '/ve').includes(`Open with CodeSec ${version}`));

  // The command line program, found through PATH by both shells
  const bin = path.join(folder, 'bin');
  assert.equal(onPath(), `%USERPROFILE%\\x;C:\\y;${bin}`);
  const others = process.env.PATH.split(';').filter((p) => !fs.existsSync(path.join(p, 'codesec.exe'))).join(';'); // without one that is installed here
  const shell = { env: { ...env, PATH: `${others};${bin}`, CODESEC_DATA: path.join(dir, 'data') }, encoding: 'utf8' };
  for (const [exe, ...a] of [['cmd.exe', '/d', '/c', 'codesec version'], ['powershell.exe', '-NoProfile', '-Command', 'codesec version']]) assert.equal(cp.spawnSync(exe, a, shell).stdout.trim(), version);
  const code = path.join(dir, 'code');
  fs.mkdirSync(code);
  fs.writeFileSync(path.join(code, 'a.js'), "const cp = require('child_process');\ncp.exec('ls ' + req.query.dir);\n");
  const scan = cp.spawnSync('cmd.exe', ['/d', '/c', 'codesec scan --fail'], { ...shell, cwd: code });
  assert.equal(scan.status, 1, scan.stdout + scan.stderr);
  assert.match(scan.stdout, /a\.js:2/);

  // Every file as it was packed
  const crypto = require('crypto');
  const print = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
  const installed = JSON.parse(fs.readFileSync(path.join(folder, 'installed.json'), 'utf8'));
  for (const f of installed.files.filter((x) => !['Uninstall.exe', 'features.json', 'installed.json'].includes(x))) assert.equal(print(path.join(folder, f)), print(path.join(app, f)), f);

  // An update takes over what the user has put there, and brings parts that were left out
  fs.writeFileSync(path.join(folder, 'mine.txt'), 'x');
  fs.appendFileSync(path.join(folder, 'preload.js'), 'damaged');
  const node = cp.spawn(path.join(folder, 'vscode-server/node.exe'), ['-e', 'setTimeout(() => {}, 60000)']);
  await wait(300);
  assert.match(run(setup, '--quiet', '--folder', folder).stderr, /still open \(node\.exe\)/);
  node.kill();
  await wait(300);
  // as if an older version had been there
  fs.writeFileSync(path.join(folder, 'installed.json'), JSON.stringify({ ...installed, version: '0.0.1' }));
  fs.renameSync(path.join(shortcuts, `CodeSec ${version}.lnk`), path.join(shortcuts, 'CodeSec 0.0.1.lnk'));
  const second = run(setup, '--quiet', '--folder', folder, '--without', 'links,menu,claude,cli');
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(fs.readdirSync(shortcuts), [`CodeSec ${version}.lnk`]);
  assert.ok(!has('bin') && onPath() === '%USERPROFILE%\\x;C:\\y');
  assert.ok(has('server-kit/linux-x64/codesec') && has('mine.txt'));
  assert.equal(print(path.join(folder, 'preload.js')), print(path.join(app, 'preload.js')));
  assert.ok(!/CodeSecCs|OpenWithList\\CodeSec|Applications\\CodeSec|Classes\\codesec/.test(reg('query', KEY, '/s')));

  // A folder with something else in it is not used itself
  const other = path.join(dir, 'other');
  fs.mkdirSync(path.join(other, 'CodeSec-cs'), { recursive: true });
  fs.writeFileSync(path.join(other, 'CodeSec-cs/a.txt'), 'x');
  assert.match(run(setup, '--quiet', '--folder', other).stderr, /Choose an empty folder/);

  assert.equal(run(path.join(folder, 'Uninstall.exe'), '--uninstall', '--quiet').status, 0);
  for (let i = 0; i < 100 && (has('installed.json') || has('CodeSec.exe')); i++) await wait(100);
  await wait(200);
  assert.deepEqual(fs.readdirSync(folder), ['mine.txt']);
  assert.ok(!/Uninstall\\CodeSec-cs/.test(reg('query', KEY, '/s')));
  assert.deepEqual(fs.readdirSync(shortcuts), []);
  assert.equal(real(), before, 'the real registry changed');
});
