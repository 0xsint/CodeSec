'use strict';
// Runs the real Claude Code program, exactly as Anthropic ships it, in a terminal
// inside CodeSec. People sign in on Claude Code's own login screen, with their
// Claude account or an API key; CodeSec never sees or stores those credentials.
//
// Keep it that way. Anthropic's terms allow running Claude Code inside another
// product only if the program is unmodified and none of its sign-in methods are
// removed or restricted, so pass no flags or environment that change sign-in:
// https://code.claude.com/docs/en/legal-and-compliance
//
// Kept free of Electron so it is testable; `program` can be replaced in tests.
const cp = require('child_process');
const path = require('path');
const { extensionExecutable, executablePath } = require('./claude');

const size = (n, fallback) => (Number.isInteger(n) && n > 0 && n < 1000 ? n : fallback);

function createTerminal({ onData, onExit, program = () => ({ file: extensionExecutable() || executablePath(), args: [] }) }) {
  let host = null; // the process running claude-pty-host.js

  const tell = (message) => { if (host && host.connected) host.send(message, () => { /* it may be exiting */ }); };

  function stop() {
    const old = host;
    host = null; // first, so its late output and exit are ignored
    if (old && old.connected) old.disconnect(); // the host exits, which closes the terminal and what runs in it
  }

  /** Resolves with the program's process id once it is running. */
  function start({ root, cols, rows, args: more = [] }) {
    stop();
    const { file, args } = program();
    if (!file) return Promise.reject(new Error('The Claude Code program is missing. Reinstall CodeSec, or install the Claude Code extension for VS Code.'));
    const mine = cp.fork(path.join(__dirname, 'claude-pty-host.js'), [], { env: process.env, execArgv: [] });
    host = mine;
    return new Promise((resolve, reject) => {
      const finish = (code) => { if (host === mine) { host = null; onExit(code); } };
      mine.on('message', (m) => {
        if (m.type === 'started') resolve(m.pid);
        else if (m.type === 'error') { if (host === mine) host = null; reject(new Error(`Could not start Claude Code: ${m.message}`)); } else if (m.type === 'data' && host === mine) onData(m.data);
        else if (m.type === 'exit') finish(m.code);
      });
      mine.on('error', (err) => { reject(err); finish(1); });
      mine.on('exit', (code) => { reject(new Error('Claude Code did not start.')); finish(code); });
      mine.send({ type: 'start', file, args: [...args, ...more], root, cols: size(cols, 100), rows: size(rows, 30) });
    });
  }

  return {
    start, stop,
    write: (data) => tell({ type: 'write', data: String(data) }),
    resize: (cols, rows) => tell({ type: 'resize', cols: size(cols, 100), rows: size(rows, 30) }),
    running: () => !!host,
  };
}

module.exports = { createTerminal };
