'use strict';
// The integrated terminals of the open project: each is a shell of its own, so several things
// can run at a time. Also finds the tasks a project defines, which run in one each. Not full
// terminal emulators (no cursor addressing/colors), but enough to run commands and see their output.
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCompleter, promptFolder } = require('./complete');

const MAX_TERMINALS = 20;
const EOL = process.platform === 'win32' ? '\r\n' : '\n';
const isFolder = (dir) => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };
const strip = (s) => s.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');

/** getRoot(): the open project's folder, or null. shells: shellrun.js. */
function createTerminals({ send, getRoot, shells }) {
  const all = new Map(); // id -> terminal
  const complete = createCompleter();
  const about = (t) => ({ id: t.id, name: t.name, task: t.task, command: t.command, running: t.running });
  const tell = (t, more) => send('terminal-state', { ...about(t), ...more });

  function setRunning(t, running, command = t.command) {
    if (t.running === running && t.command === command) return;
    t.running = running;
    t.command = command;
    tell(t);
  }
  function write(t, line) {
    if (!t.ready) { t.waiting.push(line); return; } // the first prompt would look like the end of it
    t.tail = ''; try { t.shell.stdin.write(`${line}${EOL}`); } catch { /* 'exit' follows */ }
  }

  function startShell(t) {
    t.tail = ''; // the end of its output, which holds the prompt
    t.ready = false;
    t.waiting = [];
    const shell = shells.interactive(t.cwd);
    t.shell = shell;
    const show = (d) => {
      if (t.shell !== shell) return; // closed, or replaced by a new one
      const text = strip(d.toString());
      t.tail = (t.tail + text).slice(-2000);
      send('terminal-data', { id: t.id, text });
      const folder = promptFolder(t.tail);
      if (!folder) return;
      t.cwd = folder;
      if (t.ready) setRunning(t, false); else begin();
    };
    const begin = () => {
      if (t.shell !== shell || t.ready) return;
      t.ready = true;
      if (t.first) { send('terminal-data', { id: t.id, text: `$ ${t.first}` }); write(t, t.first); t.first = null; }
      for (const line of t.waiting.splice(0)) write(t, line);
    };
    setTimeout(begin, 5000).unref(); // its prompt may be one that is not recognized
    shell.stdout.on('data', show);
    shell.stderr.on('data', show); // where bash writes its prompt
    shell.stdin.on('error', () => { /* 'exit' follows */ });
    const ended = (why) => { if (t.shell !== shell) return; t.shell = null; t.first = null; send('terminal-data', { id: t.id, text: `\n[${why}]\n` }); setRunning(t, false); };
    shell.on('error', (err) => ended(`no shell could be started: ${err.message}`));
    shell.on('close', (code) => ended(`shell exited, code ${code}`));
  }

  /** With a `command` it is a task's: named after it, and running it from the start. */
  function open({ name, command, cwd } = {}) {
    if (all.size >= MAX_TERMINALS) throw new Error(`${MAX_TERMINALS} terminals are open already. Close one first.`);
    const root = getRoot();
    const dir = cwd ? path.resolve(root || os.homedir(), String(cwd)) : root;
    if (cwd && !isFolder(dir)) throw new Error(`The folder ${dir} does not exist.`);
    let n = 1;
    while ([...all.values()].some((t) => t.number === n)) n++;
    const t = { id: crypto.randomUUID(), number: command ? 0 : n, name: String(name || command || `terminal ${n}`).slice(0, 80), task: !!command, root, cwd: dir, tail: '', ready: false, waiting: [], command: command ? String(command) : '', running: !!command, first: command ? String(command) : null, shell: null, interrupting: null };
    all.set(t.id, t);
    startShell(t);
    return about(t);
  }

  /** Synchronous, also for when the app is about to exit. */
  function end(list) {
    const running = list.map((t) => t.shell).filter(Boolean);
    for (const t of list) { all.delete(t.id); t.shell = null; tell(t, { running: false, closed: true }); }
    shells.endAll(running);
  }

  /** The open terminals: those of another project are ended first, and one is opened if none are left. */
  function start(needOne = true) {
    end([...all.values()].filter((t) => t.root !== getRoot()));
    if (!all.size && needOne) open();
    return [...all.values()].map(about);
  }
  const get = (id) => { const t = all.get(id); if (!t) throw new Error('This terminal is closed.'); return t; };

  function input({ id, line }) {
    const t = get(id);
    if (!t.shell) startShell(t);
    const text = String(line);
    if (!t.running && text.trim()) setRunning(t, true, text.trim().slice(0, 200)); // else it is an answer to what runs
    write(t, text);
  }

  // Ctrl+C. The prompt comes back when the command ended. On Windows it does not when that was
  // the shell's own doing (a batch file, a for loop): then a new shell goes on in the same folder.
  async function stopCommand(t) {
    const { shell } = t;
    if (!t.ready) { t.first = null; t.waiting = []; setRunning(t, false); } // it had not begun
    if (!shell || promptFolder(t.tail) || !t.ready) return; // nothing is running
    await shell.interrupt();
    if (process.platform !== 'win32') return;
    for (let i = 0; i < 10; i++) {
      if (t.shell !== shell || promptFolder(t.tail)) return;
      await new Promise((r) => setTimeout(r, 50));
    }
    t.shell = null;
    await shell.end();
    if (all.get(t.id) !== t || t.shell) return; // closed meanwhile, or used again
    if (!t.cwd || !isFolder(t.cwd)) t.cwd = t.root;
    startShell(t);
  }

  return {
    open, start, input,
    interrupt(id) { const t = get(id); t.interrupting ??= stopCommand(t).finally(() => { t.interrupting = null; }); return t.interrupting; },
    close: (id) => { if (all.has(id)) end([all.get(id)]); },
    closeAll: () => end([...all.values()]),
    complete: ({ id, line, cursor, history }) => complete({ line, cursor, history, cwd: (all.has(id) && all.get(id).cwd) || getRoot() || os.homedir() }),
    tasks: () => (getRoot() ? projectTasks(getRoot()) : []),
  };
}

/* ---------------- tasks a project defines ---------------- */

/** JSON as VS Code writes it: with comments and trailing commas. */
function parseLoose(text) {
  const keep = (re, s) => s.replace(re, (m, string) => string || '');
  const plain = keep(/("(?:\\.|[^"\\])*")|\/\/[^\n]*|\/\*[\s\S]*?\*\//g, text.replace(/^\uFEFF/, ''));
  return JSON.parse(keep(/("(?:\\.|[^"\\])*")|,(?=\s*[}\]])/g, plain));
}
const quoteArg = (a) => (/^[\w@%+=:,./\\-]+$/.test(a) ? a : process.platform === 'win32' ? `"${a.replace(/"/g, '\\"')}"` : `'${a.replace(/'/g, "'\\''")}'`);

function npmTasks(root) {
  const has = (f) => fs.existsSync(path.join(root, f));
  const { scripts } = parseLoose(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const tool = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : has('bun.lockb') || has('bun.lock') ? 'bun' : 'npm';
  return Object.keys(scripts || {}).filter((s) => /^[\w@.:/-]+$/.test(s)).map((s) => ({ name: s, command: `${tool} run ${s}`, from: 'package.json' }));
}

function vscodeTasks(root) {
  const { tasks } = parseLoose(fs.readFileSync(path.join(root, '.vscode', 'tasks.json'), 'utf8'));
  const system = { win32: 'windows', darwin: 'osx' }[process.platform] || 'linux';
  const fill = (s) => String(s).replace(/\$\{(workspaceFolder|workspaceRoot)\}/g, () => root);
  const out = [];
  for (const task of Array.isArray(tasks) ? tasks : []) {
    const t = { ...task, ...(task && task[system]) };
    const name = t.label || t.taskName || t.script;
    let command = t.type === 'npm' && t.script ? `npm run ${t.script}` : typeof t.command === 'string' ? t.command : '';
    if (!name || !command) continue;
    if (t.type === 'process') command = quoteArg(fill(command));
    const args = (Array.isArray(t.args) ? t.args : []).map((a) => quoteArg(fill(a && typeof a === 'object' ? [a.value].flat().join(' ') : a)));
    const one = { name: String(name), command: [fill(command), ...args].join(' '), from: 'tasks.json' };
    if (t.options && t.options.cwd) one.cwd = fill(t.options.cwd); else if (t.type === 'npm' && t.path) one.cwd = String(t.path);
    if (/\$\{/.test(one.command + (one.cwd || '')) || /[\r\n]/.test(one.command)) continue; // needs VS Code to fill it in
    out.push(one);
  }
  return out;
}

function makeTasks(root) {
  const there = fs.readdirSync(root); // not existsSync, which takes any case on Windows
  const file = ['GNUmakefile', 'makefile', 'Makefile'].find((f) => there.includes(f));
  if (!file) return [];
  const names = [...fs.readFileSync(path.join(root, file), 'utf8').matchAll(/^([A-Za-z0-9][\w.-]*)[ \t]*:(?![:=])/gm)].map((m) => m[1]);
  return [...new Set(names)].slice(0, 50).map((n) => ({ name: n, command: `make ${n}`, from: file }));
}

/** [{ name, command, from, cwd? }]. Only reads; a file that cannot be read has no tasks. */
function projectTasks(root) {
  return [npmTasks, vscodeTasks, makeTasks].flatMap((find) => { try { return find(root); } catch { return []; } });
}

module.exports = { createTerminals, projectTasks };
