'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const shellrun = require('../shellrun');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-shellrun-'));
}

test('runCaptured runs a real command in cwd and reports its exit code and output', async () => {
  const dir = tmpDir();
  const { code, stdout } = await shellrun.runCaptured('cmd', 'echo hi-there', dir);
  assert.strictEqual(code, 0);
  assert.match(stdout, /hi-there/);
});

test('runCaptured reports a non-zero exit code honestly', async () => {
  const dir = tmpDir();
  const { code } = await shellrun.runCaptured('cmd', 'exit 7', dir);
  assert.strictEqual(code, 7);
});

test('run() streams output lines as they arrive', async () => {
  const dir = tmpDir();
  const lines = [];
  const child = shellrun.run('cmd', 'echo one && echo two', dir, (line) => lines.push(line));
  await child.done;
  assert.ok(lines.some((l) => l.includes('one')));
  assert.ok(lines.some((l) => l.includes('two')));
});

test('the command actually runs in the given cwd', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'marker.txt'), 'present');
  const { stdout } = await shellrun.runCaptured('cmd', process.platform === 'win32' ? 'dir /b' : 'ls', dir);
  assert.match(stdout, /marker\.txt/);
});

test('an unsupported shell name falls back to powershell rather than throwing', async () => {
  const dir = tmpDir();
  const { code } = await shellrun.runCaptured('not-a-real-shell', 'exit 0', dir);
  assert.strictEqual(code, 0);
});

test('Ctrl+C ends the running command, and the shell goes on where it was', async () => {
  const dir = fs.realpathSync(tmpDir());
  fs.mkdirSync(path.join(dir, 'sub'));
  fs.writeFileSync(path.join(dir, 'child.js'), 'console.log("child up"); setInterval(() => {}, 1000);');
  fs.writeFileSync(path.join(dir, 'parent.js'), 'require("child_process").spawn(process.execPath, [__dirname + "/child.js"], { stdio: "inherit" }).on("spawn", function () { console.log("pid=" + this.pid + ";"); }); setInterval(() => {}, 1000);');
  const shell = shellrun.interactive(dir);
  let out = '';
  for (const s of [shell.stdout, shell.stderr]) s.on('data', (d) => { out += d; });
  const until = async (what) => { for (let i = 0; i < 200; i++) { if (what()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(`timed out: ${out}`); };
  const type = (line) => shell.stdin.write(`${line}${process.platform === 'win32' ? '\r\n' : '\n'}`);
  try {
    type('cd sub');
    type(`"${process.execPath}" ../parent.js`);
    await until(() => /child up/.test(out) && /pid=\d+;/.test(out));
    const pid = Number(/pid=(\d+);/.exec(out)[1]);
    await shell.interrupt();
    await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } });
    type(process.platform === 'win32' ? 'echo now in %CD%.' : 'echo "now in $PWD."');
    await until(() => out.includes(`now in ${path.join(dir, 'sub')}.`));
    assert.strictEqual(shell.exitCode, null);
  } finally { await shell.end(); }
});
