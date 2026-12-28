'use strict';
// Suggestions for the integrated terminal (cmd.exe): earlier commands, programs on
// PATH, files and folders from the shell's current folder, and the subcommands,
// branches and scripts of common tools. Reads the disk only, never runs anything.
// Kept free of Electron so it is testable.
const fs = require('fs');
const os = require('os');
const path = require('path');
const BUILTINS = ['call', 'cd', 'chcp', 'cls', 'copy', 'date', 'del', 'dir', 'echo', 'exit', 'findstr', 'for', 'if', 'md', 'mkdir', 'mklink', 'move', 'path', 'popd', 'pushd', 'rd', 'ren', 'rmdir', 'set', 'start', 'time', 'tree', 'type', 'ver', 'where'];
const UNIX_BUILTINS = ['alias', 'bg', 'cd', 'command', 'echo', 'eval', 'exec', 'exit', 'export', 'fg', 'history', 'jobs', 'kill', 'popd', 'printf', 'pushd', 'pwd', 'read', 'set', 'source', 'test', 'type', 'ulimit', 'umask', 'unset', 'wait'];
const DIRS_ONLY = new Set(['cd', 'chdir', 'pushd', 'rd', 'rmdir', 'md', 'mkdir', 'tree']);
const words = (s) => s.split(' ');
const SUB = {
  git: words('add bisect blame branch checkout cherry-pick clean clone commit config diff fetch grep init log merge mv pull push rebase reflog remote reset restore revert rm show stash status submodule switch tag worktree'),
  npm: words('audit ci exec init install link list outdated pack publish rebuild run start test uninstall update version view'),
  yarn: words('add build dev init install remove run start test upgrade why'),
  pnpm: words('add dev exec init install remove run start test update why'),
  docker: words('build compose cp exec images inspect logs network ps pull push restart rm rmi run start stop system tag volume'),
  cargo: words('add bench build check clean clippy doc fmt init install new publish remove run test tree update'),
  go: words('build clean doc env fmt generate get install mod run test tool version vet work'),
  dotnet: words('add build clean format new nuget pack publish restore run sln test tool watch'),
  pip: words('check download freeze install list show uninstall'),
  gh: words('api auth browse gist issue pr release repo run search workflow'),
  winget: words('install list search show source uninstall upgrade'),
  flutter: words('analyze build clean create devices doctor pub run test upgrade'),
  dart: words('analyze compile create fix format pub run test'),
};
const TAKES_BRANCH = new Set(['checkout', 'switch', 'merge', 'rebase', 'branch', 'cherry-pick', 'log', 'diff', 'reset', 'push', 'pull']);
const MAX = 50;

const list = (dir) => { try { return fs.readdirSync(dir, { withFileTypes: true }); } catch { return []; } };

/** Nearest folder at or above `dir` that holds `name`. */
function up(dir, name) {
  for (let d = dir; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, name))) return d;
    if (d === path.dirname(d)) return null;
  }
}

function gitBranches(cwd) {
  const root = up(cwd, '.git');
  if (!root) return [];
  let git = path.join(root, '.git');
  try {
    if (fs.statSync(git).isFile()) { // a worktree or submodule
      git = path.resolve(root, fs.readFileSync(git, 'utf8').replace(/^gitdir:\s*/, '').trim());
      const common = path.join(git, 'commondir');
      if (fs.existsSync(common)) git = path.resolve(git, fs.readFileSync(common, 'utf8').trim());
    }
  } catch { return []; }
  const found = new Set();
  const walk = (dir, prefix) => { for (const e of list(dir)) { if (e.isDirectory()) walk(path.join(dir, e.name), `${prefix}${e.name}/`); else found.add(prefix + e.name); } };
  walk(path.join(git, 'refs', 'heads'), '');
  try { for (const m of fs.readFileSync(path.join(git, 'packed-refs'), 'utf8').matchAll(/ refs\/heads\/(.+)$/gm)) found.add(m[1].trim()); } catch { /* none are packed */ }
  return [...found].sort();
}

function npmScripts(cwd) {
  const dir = up(cwd, 'package.json');
  try { return Object.entries(JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).scripts || {}); } catch { return []; }
}

/** The command being typed at the end of `text`: its words so far, and where the last one starts. */
function parse(text) {
  let parts = [];
  let start = -1;
  let quoted = false;
  let word = '';
  const end = () => { if (start >= 0) parts.push({ word, start }); start = -1; word = ''; };
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { quoted = !quoted; if (start < 0) start = i; } else if (!quoted && /\s/.test(c)) end();
    else if (!quoted && /[&|<>()]/.test(c)) {
      end();
      if (!/[<>]/.test(c)) parts = []; // a new command; after < or > comes a file
      else if (!parts.length) parts.push({ word: '', start: i });
    } else { if (start < 0) start = i; word += c; }
  }
  if (start < 0) { start = text.length; word = ''; }
  return { before: parts.map((p) => p.word), word, start };
}

function createCompleter({ env = process.env, now = Date.now } = {}) {
  let programs = null;
  let readAt = 0;
  function onPath() {
    if (programs && now() - readAt < 60000) return programs;
    const names = new Set();
    for (const dir of new Set((env.PATH || env.Path || '').split(path.delimiter))) {
      if (!path.isAbsolute(dir)) continue;
      for (const e of list(dir)) {
        const m = process.platform === 'win32' ? /^(.+)\.(exe|cmd|bat|com)$/i.exec(e.name) : [0, e.name];
        if (m) names.add(m[1]);
      }
    }
    programs = [...names].sort((a, b) => a.length - b.length || a.localeCompare(b));
    readAt = now();
    return programs;
  }

  function paths(word, cwd, dirsOnly) {
    const cut = Math.max(word.lastIndexOf('/'), word.lastIndexOf('\\')) + 1;
    const head = word.slice(0, cut);
    const leaf = word.slice(cut).toLowerCase();
    const sep = process.platform !== 'win32' || (head.includes('/') && !head.includes('\\')) ? '/' : '\\';
    if (/^[\\/]{2}/.test(head)) return []; // a network share: looking there could hang, and signs in to it
    const from = process.platform !== 'win32' && head.startsWith('~/') ? path.join(os.homedir(), head.slice(2)) : head;
    return list(path.resolve(cwd, from || '.'))
      .filter((e) => e.name.toLowerCase().startsWith(leaf) && (leaf || !e.name.startsWith('.')))
      .map((e) => ({ name: e.name, dir: e.isDirectory() }))
      .filter((e) => e.dir || !dirsOnly)
      .sort((a, b) => b.dir - a.dir || a.name.localeCompare(b.name))
      .map((e) => {
        const full = head + e.name + (e.dir ? sep : '');
        return { text: /[\s&()^,;=]/.test(full) ? `"${full}"` : full, label: e.name + (e.dir ? sep : ''), kind: e.dir ? 'folder' : 'file' };
      });
  }

  /** Suggestions for `line` with the cursor at `cursor`: { items: [{ text, label, kind, detail?, from }] }; an item replaces the line from its `from` to the cursor. */
  return function complete({ line, cursor = line.length, cwd, history = [] }) {
    const text = line.slice(0, cursor);
    const { before, word, start } = parse(text);
    const low = word.toLowerCase();
    const items = [];
    const seen = new Set();
    const add = (from, item) => { const key = `${from}:${item.text.toLowerCase()}`; if (items.length < MAX && !seen.has(key) && item.text !== text.slice(from)) { seen.add(key); items.push({ ...item, from }); } };
    const names = (list_, kind) => { for (const n of list_) { const [name, detail] = Array.isArray(n) ? n : [n]; if (name.toLowerCase().startsWith(low)) add(start, { text: name, label: name, kind, detail }); } };
    if (!text.trim()) return { items };

    if (cursor === line.length) {
      const whole = text.trimStart().toLowerCase();
      const from = text.length - text.trimStart().length;
      [...new Set([...history].reverse())].filter((h) => h.toLowerCase().startsWith(whole)).slice(0, 3)
        .forEach((h) => add(from, { text: h, label: h, kind: 'history' }));
    }

    const command = before.length ? path.basename(before[0]).replace(/\.(exe|cmd|bat)$/i, '').toLowerCase() : null;
    if (!before.length) {
      if (!/[\\/]/.test(word) && word) { names(process.platform === 'win32' ? BUILTINS : UNIX_BUILTINS, 'command'); names(onPath(), 'program'); }
      if (word) for (const p of paths(word, cwd)) add(start, p);
    } else {
      const sub = before[1];
      if (/^(npm|pnpm|yarn)$/.test(command) && ((before.length === 2 && /^(run|run-script)$/.test(sub)) || (before.length === 1 && command !== 'npm'))) names(npmScripts(cwd), 'script');
      if (before.length === 1 && SUB[command]) names(SUB[command], 'subcommand');
      if (command === 'git' && before.length >= 2 && TAKES_BRANCH.has(sub)) names(gitBranches(cwd), 'branch');
      if (!word.startsWith('-') && (word || !SUB[command] || before.length > 1)) for (const p of paths(word, cwd, DIRS_ONLY.has(command))) add(start, p);
    }
    return { items };
  };
}

/** The folder in the prompt of cmd.exe, or of the shell shellrun.js starts elsewhere, if `output` ends with one. */
function promptFolder(output) {
  const m = /(?:^|[\r\n])([A-Za-z]:\\[^<>|"?*\r\n]*)>\s*$/.exec(output) || /(?:^|\n)(\/[^\r\n]*)\$ $/.exec(output);
  return m ? m[1] : null;
}

module.exports = { createCompleter, promptFolder, gitBranches };
