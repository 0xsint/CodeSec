'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const { createTerminal } = require('../claude-terminal');

const ECHO = 'process.stdout.write("cwd=" + process.cwd() + " tty=" + process.stdout.isTTY + " cols=" + process.stdout.columns + "\\n"); process.stdin.once("data", (d) => { console.log("got " + String(d).trim()); process.exit(3); })';

function run(script) {
  let out = '';
  let exited;
  const exit = new Promise((r) => { exited = r; });
  const t = createTerminal({ onData: (d) => { out += d; }, onExit: exited, program: () => ({ file: process.execPath, args: ['-e', script] }) });
  const until = async (re) => { for (let i = 0; i < 100 && !re.test(out); i++) await new Promise((r) => setTimeout(r, 50)); assert.match(out, re); };
  return { t, exit, until };
}

test('the program gets a real terminal in the project folder, input, and its exit code is reported', async () => {
  const { t, exit, until } = run(ECHO);
  await t.start({ root: os.tmpdir(), cols: 200, rows: 30 });
  await until(/tty=true cols=200/);
  t.write('hello\r');
  await until(/got hello/);
  assert.strictEqual(await exit, 3);
  assert.strictEqual(t.running(), false);
});

test('stop really ends the program, quietly, and input or resizing afterwards is harmless', async () => {
  let exits = 0;
  const t = createTerminal({ onData: () => {}, onExit: () => { exits++; }, program: () => ({ file: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'] }) });
  const pid = await t.start({ root: os.tmpdir(), cols: -1, rows: 'x' });
  const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };
  assert.ok(alive());
  assert.strictEqual(t.running(), true);
  t.stop();
  t.write('x'); t.resize(10, 10);
  for (let i = 0; i < 100 && alive(); i++) await new Promise((r) => setTimeout(r, 50));
  assert.strictEqual(alive(), false);
  assert.strictEqual(exits, 0);
  assert.strictEqual(t.running(), false);
});

test('a missing program is reported clearly', async () => {
  const t = createTerminal({ onData: () => {}, onExit: () => {}, program: () => ({ file: undefined, args: [] }) });
  await assert.rejects(t.start({ root: os.tmpdir() }), /Claude Code program is missing/);
});
