'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { run, debug, languageOf, debuggable } = require('../runtime');

function tmpFile(name, body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-rt-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

test('languageOf / debuggable', () => {
  assert.equal(languageOf('a.js'), 'javascript');
  assert.equal(languageOf('a.py'), 'python');
  assert.equal(debuggable('a.js'), true);
  assert.equal(debuggable('a.py'), false);
});

test('run() streams output and reports the exit code', async () => {
  const file = tmpFile('hello.js', 'console.log("hi"); process.exitCode = 3;');
  const lines = [];
  const code = await new Promise((resolve) => {
    run(file, { onLine: (l) => lines.push(l), onExit: (c) => resolve(c) });
  });
  assert.equal(code, 3);
  assert.ok(lines.includes('hi'));
});

test('debug() actually pauses at a real breakpoint and can evaluate there', async (t) => {
  const file = tmpFile('my count #1.js', ['let x = 1;', 'x = x + 1;', 'console.log("done", x);', ''].join('\n'));
  const paused = [];
  const consoleLines = [];
  let exited = null;
  const session = await debug(file, [1], {
    onPaused: (p) => paused.push(p),
    onConsole: (l) => consoleLines.push(l),
    onExited: (c) => { exited = c; },
  });
  t.after(() => session.stop());
  for (let i = 0; i < 100 && !paused.length; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(paused.length, 1, 'stopped at the breakpoint on line 2 (0-based line 1)');
  assert.equal(paused[0].line, 1);
  const value = await session.evaluate('x', paused[0].callFrameId);
  assert.equal(value, '1', 'x has not been incremented yet at the breakpoint');
  await session.resume();
  for (let i = 0; i < 100 && exited === null; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal(exited, 0);
  assert.ok(consoleLines.some((l) => l.includes('done')));
});

test('debug() lets a program end that says nothing, and waits for one that takes its time', async () => {
  const file = tmpFile('quiet.js', ['setTimeout(() => {', '  process.exitCode = 3;', '}, 3000);', ''].join('\n'));
  const paused = [];
  const code = await new Promise((resolve, reject) => {
    const session = debug(file, [1], { onPaused: (p) => { paused.push(p.line); session.then((s) => s.resume()).catch(reject); }, onExited: resolve });
    session.catch(reject);
  });
  assert.deepEqual([paused, code], [[1], 3]);
});
