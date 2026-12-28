'use strict';
// Child process that owns the terminal for claude-terminal.js. node-pty leaves a
// worker thread behind after a session, which would stop CodeSec from quitting;
// in a process of its own, ending that process cleans up everything.
const cp = require('child_process');
const pty = require('node-pty');

let term = null;
process.on('message', (m) => {
  if (m.type === 'start') {
    try {
      term = pty.spawn(m.file, m.args, { name: 'xterm-256color', cwd: m.root, env: process.env, cols: m.cols, rows: m.rows });
    } catch (err) {
      process.send({ type: 'error', message: err.message }, () => process.exit(1));
      return;
    }
    process.send({ type: 'started', pid: term.pid });
    term.onData((data) => process.send({ type: 'data', data }));
    term.onExit(({ exitCode }) => process.send({ type: 'exit', code: exitCode }, () => process.exit(0)));
  } else if (m.type === 'write' && term) term.write(m.data);
  else if (m.type === 'resize' && term) { try { term.resize(m.cols, m.rows); } catch { /* exiting */ } }
});
// CodeSec stopped it, quit or crashed. Closing the terminal alone lets a program
// linger for about ten seconds on Windows, along with any commands it started.
process.on('disconnect', () => {
  if (term) {
    try {
      if (process.platform === 'win32') cp.execFileSync('taskkill', ['/pid', String(term.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      else term.kill();
    } catch { /* already gone */ }
  }
  process.exit(0);
});
