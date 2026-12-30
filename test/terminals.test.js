'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const shells = require('../shellrun');
const { createTerminals, projectTasks } = require('../terminals');

const tmp = () => fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-terminals-')));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

function setup(t) {
  const at = { root: tmp() };
  fs.writeFileSync(path.join(at.root, 'server.js'), 'console.log(`up=${process.argv[2]} pid=${process.pid};`); setInterval(() => {}, 1000);');
  const out = {};
  const state = {};
  const terminals = createTerminals({ shells, getRoot: () => at.root, send: (event, d) => { if (event === 'terminal-data') out[d.id] = (out[d.id] || '') + d.text; else state[d.id] = d; } });
  t.after(() => terminals.closeAll());
  const until = async (what, label) => { for (let i = 0; i < 300; i++) { if (what()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(`timed out: ${label} ${JSON.stringify(out)}`); };
  const serve = (name) => `"${process.execPath}" server.js ${name}`;
  const pid = async (id, name) => { const re = new RegExp(`up=${name} pid=(\\d+);`); await until(() => re.test(out[id]), name); return Number(re.exec(out[id])[1]); };
  return { at, out, state, terminals, until, serve, pid };
}

test('several run at a time, and stopping or closing one leaves the others', async (t) => {
  const { terminals, state, out, until, serve, pid } = setup(t);
  const [first] = terminals.start();
  assert.equal(terminals.start().length, 1, 'start() keeps what is there');
  terminals.input({ id: first.id, line: serve('a') });
  const task = terminals.open({ name: 'web', command: serve('b') });
  assert.deepEqual([first.name, task.name, task.task, task.running], ['terminal 1', 'web', true, true]);
  const [a, b] = await Promise.all([pid(first.id, 'a'), pid(task.id, 'b')]);
  assert.equal(state[first.id].running, true);
  assert.equal(terminals.open().name, 'terminal 2');
  await terminals.interrupt(first.id);
  await until(() => !alive(a) && !state[first.id].running, 'stopping the first');
  assert.ok(alive(b));
  terminals.input({ id: first.id, line: 'echo still-here' });
  await until(() => /still-here/.test(out[first.id].split('pid=')[1]), 'using the first again');
  terminals.close(task.id);
  await until(() => !alive(b), 'closing the task');
  assert.equal(state[task.id].closed, true);
  assert.throws(() => terminals.input({ id: task.id, line: 'x' }), /closed/);
});

test('a finished task is not running, and another project ends the terminals', async (t) => {
  const { at, terminals, state, until, serve, pid } = setup(t);
  const done = terminals.open({ name: 'hello', command: 'echo hello' });
  const web = terminals.open({ name: 'web', command: serve('c') });
  const c = await pid(web.id, 'c');
  await until(() => state[done.id] && !state[done.id].running, 'finishing');
  at.root = tmp();
  const now = terminals.start();
  assert.equal(now.length, 1);
  assert.ok(![done.id, web.id].includes(now[0].id));
  await until(() => !alive(c), 'ending the old project');
});

test('a task runs in the folder it names', async (t) => {
  const { at, terminals, out, until } = setup(t);
  fs.mkdirSync(path.join(at.root, 'sub'));
  const { id } = terminals.open({ name: 'where', command: process.platform === 'win32' ? 'echo in %CD%.' : 'echo "in $PWD."', cwd: 'sub' });
  await until(() => (out[id] || '').includes(`in ${path.join(at.root, 'sub')}.`), 'the folder');
  assert.throws(() => terminals.open({ name: 'x', command: 'x', cwd: 'missing' }), /does not exist/);
});

test('finds the tasks of package.json, VS Code and make', () => {
  const root = tmp();
  assert.deepEqual(projectTasks(root), []);
  fs.writeFileSync(path.join(root, 'package.json'), '{"scripts":{"dev":"vite","bad & name":"x"}}');
  fs.writeFileSync(path.join(root, 'yarn.lock'), '');
  fs.writeFileSync(path.join(root, 'Makefile'), 'CC := gcc\nall: a.o\n\tcc\na.o: a.c\n.PHONY: all\nall: b\n');
  fs.mkdirSync(path.join(root, '.vscode'));
  fs.writeFileSync(path.join(root, '.vscode', 'tasks.json'), `{ // "comment"
    "tasks": [
      { "label": "serve", "type": "shell", "command": "php", "args": ["-S", "localhost:8000", "a b"], "options": { "cwd": "\${workspaceFolder}/web" }, },
      { "label": "asks", "command": "x \${input:y}" }, /* , */ { "label": "url", "command": "curl http://x" },
      { "label": "both", "dependsOn": ["serve"] },
    ],
  }`);
  const quoted = process.platform === 'win32' ? '"a b"' : "'a b'";
  assert.deepEqual(projectTasks(root), [
    { name: 'dev', command: 'yarn run dev', from: 'package.json' },
    { name: 'serve', command: `php -S localhost:8000 ${quoted}`, from: 'tasks.json', cwd: `${root}/web` },
    { name: 'url', command: 'curl http://x', from: 'tasks.json' },
    { name: 'all', command: 'make all', from: 'Makefile' }, { name: 'a.o', command: 'make a.o', from: 'Makefile' },
  ]);
});
