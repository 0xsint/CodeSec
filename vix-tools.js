'use strict';
// What Vix (vix.js) can do in the open project. vix.js asks the user before anything in NEEDS_APPROVAL.
const cp = require('child_process');
const fs = require('fs');
const { isBuiltin } = require('module');
const os = require('os');
const path = require('path');
const { resolveInside, resolveNewInside, movePath } = require('./files');
const { which } = require('./lint-tools');
const { projectFiles, readText, isSecret } = require('./vix-context');
const { compiler, SOURCE } = require('./msvc');
const { compare } = require('./vix-check');
const web = require('./web');

const SOUNDS = ['jump', 'coin', 'laser', 'explosion', 'powerup', 'hurt', 'click', 'win'];
/** name: [arguments, what it does, arguments that can be left out] */
const TOOLS = {
  list_files: [[], 'List the files in the project.'],
  read_file: [['path'], 'Read a text file. from_line is where to start in a long one.', ['from_line']],
  write_file: [['path', 'content'], 'Create a file, or write all of a short file again with your changes in it.'],
  edit_file: [['path', 'old_text', 'new_text'], 'Change part of a long file: old_text, copied exactly from it, becomes new_text.'],
  replace_all: [['path', 'old_text', 'new_text'], 'Replace old_text everywhere in a file, for example to rename something.'],
  run_file: [['path'], 'Run a code file and return its output.'],
  start_app: [['path'], 'Start a server or window app that keeps running.'],
  check_url: [['url'], 'Read a http://localhost page from an app you started.'],
  stop_app: [[], 'Stop the apps you started.'],
  make_sound: [['path', 'sound'], `Make a .wav file. sound is one of: ${SOUNDS.join(', ')}.`],
  find_files: [['pattern'], 'Find files by name, for example *.test.js.'],
  search_files: [['text'], 'Find the lines that contain a text, in all files.'],
  move_file: [['path', 'new_path'], 'Move or rename a file.'],
  delete_file: [['path'], 'Delete a file.'],
  run_command: [['command'], `Run a ${process.platform === 'win32' ? 'PowerShell' : 'shell'} command in the project folder, for example git status or npm test.`],
  start_command: [['command'], 'Start a command that keeps running, such as npm run dev.'],
  app_output: [[], 'Read what the apps you started have printed.'],
  web_search: [['query'], 'Search the web.'],
  read_page: [['url'], 'Read a web page from the search results, or one the user linked.'],
  ask_user: [['question'], 'Ask the user something you need to know to go on.'],
  remember: [['note'], 'Save a short note about this project, for later conversations.'],
  forget: [['note'], 'Delete the saved notes that contain this text.'],
};
const EDITS = new Set(['write_file', 'edit_file', 'replace_all', 'make_sound', 'move_file', 'delete_file']);
const RUNS = new Set(['run_file', 'run_command', 'start_app', 'start_command']);
const NEEDS_APPROVAL = new Set([...EDITS, ...RUNS, 'remember', 'forget']);
const WEB = new Set(['web_search', 'read_page']); // only with the user's consent
const MAX_OUTPUT = 4000;
const MAX_FOUND = 40; // lines of a search
const MAX_NOTES = 12;
const MAX_NOTE = 200;
const SHORT = 4000; // characters: a file she can write again as a whole, which she does far better than small edits
const HOW = { short: 'This file is short: to change it, write all of it again with write_file.', long: 'This file is long: change it with edit_file or replace_all, in small steps.' };
const WINDOWS = process.platform === 'win32';

/* ---------------- running programs ---------------- */
// extension: [language, program, arguments before the file]
const DIRECT = {
  '.py': ['Python', WINDOWS ? 'python' : 'python3'], '.js': ['JavaScript', 'node'], '.mjs': ['JavaScript', 'node'], '.cjs': ['JavaScript', 'node'],
  '.ts': ['TypeScript', 'node', '--disable-warning=ExperimentalWarning'], '.java': ['Java', 'java'], '.cs': ['C#', 'dotnet', 'run'], '.sh': ['shell', 'bash'],
  '.php': ['PHP', 'php'], '.rb': ['Ruby', 'ruby'], '.go': ['Go', 'go', 'run'], '.pl': ['Perl', 'perl'], '.r': ['R', 'Rscript'], '.jl': ['Julia', 'julia'],
  '.dart': ['Dart', 'dart', 'run'], '.kts': ['Kotlin', 'kotlin'], '.scala': ['Scala', 'scala'], '.exs': ['Elixir', 'elixir'], '.hs': ['Haskell', 'runghc'],
  '.zig': ['Zig', 'zig', 'run'], '.ml': ['OCaml', 'ocaml'], '.fsx': ['F#', 'dotnet', 'fsi'], '.ps1': ['PowerShell', 'pwsh', '-NoProfile', '-File'],
  '.tcl': ['Tcl', 'tclsh'], '.nim': ['Nim', 'nim', 'r', '--hints:off'], '.cr': ['Crystal', 'crystal', 'run'], '.v': ['V', 'v', 'run'], '.rkt': ['Racket', 'racket'],
  '.lua': ['Lua', 'lua'], '.swift': ['Swift', 'swift'],
};
const SLOW = new Set(['.cs', '.fsx', '.kts', '.scala', '.zig', '.nim', '.go', '.cr']); // they compile first
/** How to make a program from a file that has to be compiled first: { language, bin, args(exe), env }. null for other files. */
async function compilerFor(file) {
  const cpp = SOURCE.test(file);
  if (!cpp && !/\.rs$/i.test(file)) return null;
  const language = !cpp ? 'Rust' : /\.c$/i.test(file) ? 'C' : 'C++';
  const found = cpp ? await compiler(file, which) : which('rustc') && { bin: which('rustc'), args: (exe) => [file, '-o', exe] };
  if (!found) throw new Error(`${language} is not installed on this computer, so the file was not run`);
  return { language, ...found };
}

/** Git's own bash first on Windows; which() leaves out the one that starts WSL. */
function findBash() {
  const git = WINDOWS && which('git');
  for (let dir = git && path.dirname(git); dir && dir !== path.dirname(dir); dir = path.dirname(dir)) {
    const bash = path.join(dir, 'bin', 'bash.exe');
    if (fs.existsSync(bash)) return bash;
  }
  return which('bash');
}
/** [program, ...arguments] that runs the file without compiling it first, or null. */
function commandFor(file) {
  const [language, program, ...args] = DIRECT[path.extname(file).toLowerCase()] || [];
  if (!program) return null;
  const bin = program === 'bash' ? findBash() : which(program);
  if (!bin) throw new Error(`${language} is not installed on this computer, so the file was not run`);
  return [bin, ...args, file];
}

/** [program, ...arguments] that runs a command as if it was typed in a terminal. */
function shellFor(command) {
  if (WINDOWS) return ['powershell.exe', '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;${command}`];
  return [['/bin/bash', '/usr/bin/bash'].find((f) => fs.existsSync(f)) || '/bin/sh', '-c', command];
}

/** Ends a program and whatever it started. */
function endTree(child) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return;
  if (WINDOWS) {
    // On a busy computer taskkill can fail or take too long. Then again, and at last the program alone, so that nobody waits for it forever.
    for (let i = 0; i < 2; i++) if (cp.spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 }).status === 0) return;
    child.kill();
  } else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* it had ended */ }
}
/** Starts [program, ...args] with its output kept in `child.output` (the newest part), and `child.ended` for its exit code. */
function start([bin, ...args], cwd, own) {
  const env = { ...(own || process.env), PYTHONDONTWRITEBYTECODE: '1', PYTHONIOENCODING: 'utf-8', NO_COLOR: '1', DOTNET_NOLOGO: '1', DOTNET_CLI_TELEMETRY_OPTOUT: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  const child = cp.spawn(bin, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, detached: !WINDOWS });
  child.output = '';
  for (const s of [child.stdout, child.stderr]) { s.setEncoding('utf8'); s.on('data', (d) => { child.output = (child.output + d).slice(-4 * MAX_OUTPUT); }); }
  child.ended = new Promise((resolve, reject) => { child.on('error', reject); child.on('close', (code, signal) => resolve(code === null ? signal : code)); });
  child.ended.catch(() => {}); // whoever waits for it reports it
  return child;
}

/* ---------------- sounds ---------------- */
const RATE = 22050;
/** Sweeps through `freqs` over `length` seconds, fading out. */
function tone(freqs, length, { square = true, volume = 0.35, noise = 0, decay = 3 } = {}) {
  const n = Math.floor(RATE * length);
  let phase = 0;
  let held = 0;
  return Array.from({ length: n }, (_, i) => {
    const t = i / n;
    const k = Math.min(Math.floor(t * (freqs.length - 1)), freqs.length - 2);
    phase += (freqs[k] + (freqs[k + 1] - freqs[k]) * (t * (freqs.length - 1) - k)) / RATE;
    const wave = Math.sin(2 * Math.PI * phase);
    if (i % Math.floor(1 + 12 * t) === 0) held = Math.random() * 2 - 1;
    return ((square ? Math.sign(wave) * 0.6 : wave) * (1 - noise) + held * noise) * volume * Math.min(1, i / 60) * Math.exp(-decay * t) * (1 - t);
  });
}
const notes = (list, decay) => list.flatMap(([f, length]) => tone([f, f], length, { decay }));
const PLAY = {
  jump: () => tone([260, 720], 0.25),
  coin: () => [...tone([988, 988], 0.08, { decay: 0.5 }), ...tone([1319, 1319], 0.35)],
  laser: () => tone([1500, 180], 0.25),
  explosion: () => tone([120, 40], 0.8, { square: false, volume: 0.7, noise: 0.85 }),
  powerup: () => notes([392, 523, 659, 784, 1047].map((f) => [f, 0.09]), 0.8),
  hurt: () => tone([420, 110], 0.3, { noise: 0.35 }),
  click: () => tone([1100, 700], 0.05, { square: false, volume: 0.5 }),
  win: () => notes([[523, 0.13], [659, 0.13], [784, 0.13], [1047, 0.5]], 1.5),
};
function wav(samples) {
  const out = Buffer.alloc(44 + samples.length * 2);
  out.write('RIFF', 0); out.writeUInt32LE(36 + samples.length * 2, 4); out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(RATE, 24); out.writeUInt32LE(RATE * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34);
  out.write('data', 36); out.writeUInt32LE(samples.length * 2, 40);
  samples.forEach((s, i) => out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, s)) * 32767), 44 + i * 2));
  return out;
}

/* ---------------- editing ---------------- */
const SETS = /^(?:module\.exports\s*=|export\s+default\b|export\s*\{)/;
/**
 * She often names one line to replace, and writes what stands below it once more as well, which would then be there twice.
 * Returns `old` with those lines added, where the file (`text`, which has `old` at `at`) goes on just like that.
 */
function withRepeated(text, at, old, next) {
  if (next === old || !next.startsWith(old.trimEnd())) return old;
  const [below, more] = [text.slice(at + old.trimEnd().length), next.slice(old.trimEnd().length)].map((s) => s.split('\n'));
  if (below[0].trim() || more[0].trim()) return old; // it ends inside a line
  let n = 1;
  while (n < below.length && n < more.length && below[n].trimEnd() === more[n].trimEnd()) n++;
  if (!below.slice(1, n).some((l) => /\w/.test(l))) return old; // only brackets and empty lines: that can be chance
  // What a file exports is set once, and stands last: hers is the new one.
  const last = more.filter((l) => l.trim()).pop();
  let end = n;
  while (end < below.length && !below[end].trim()) end++;
  if (SETS.test(last) && end < below.length && SETS.test(below[end]) && /[;})\w]\s*$/.test(below[end]) && !/\{\s*$/.test(below[end]) && SETS.exec(last)[0] === SETS.exec(below[end])[0]) n = end + 1;
  return old.trimEnd() + below.slice(0, n).join('\n');
}

/** The lines of a long file that look most like the ones she wanted to change, so that she can copy them. */
function nearest(text, old) {
  const bag = (l) => new Set(l.toLowerCase().match(/\w+/g) || []);
  const want = old.split('\n').map(bag).filter((b) => b.size);
  if (!want.length) return '';
  const lines = text.split('\n').map(bag);
  let best = 0;
  let at = -1;
  lines.forEach((_l, i) => {
    let score = 0;
    want.slice(0, 12).forEach((w, j) => { const have = lines[i + j]; if (have) for (const x of w) if (have.has(x)) score += 1 / w.size; });
    if (score > best) { best = score; at = i; }
  });
  if (at < 0 || best < Math.min(want.length, 12) * 0.4) return '';
  const from = Math.max(0, at - 4);
  return `The closest lines, from line ${from + 1}, are:\n${text.split('\n').slice(from, at + Math.min(want.length, 20) + 5).join('\n').slice(0, 1500)}`;
}

/** The function that line `n` (from 1) is in, as it stands in the file, if that is short. '' if there is none. */
function functionAt(text, n) {
  const lines = text.split('\n');
  const indent = (l) => /^[ \t]*/.exec(l)[0].length;
  const starts = /^\s*(?:(?:export|default|public|private|protected|internal|static|async|override|virtual|pub|final)\s+)*(?:def|function|func|fn|fun)\b|^\s*(?:(?:public|private|protected|internal|static|async|override|virtual)\s+)+[\w<>[\], ]+\(|^\s*(?!(?:if|for|while|switch|catch)\b)(?:async\s+)?[\w$]+\s*\([^;]*\)\s*\{\s*$|^\s*(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>/;
  let from = Math.min(n, lines.length) - 1;
  const inner = lines[from].trim() ? indent(lines[from]) : Infinity;
  while (from >= 0 && !(starts.test(lines[from]) && (from === n - 1 || indent(lines[from]) < inner))) from--;
  if (from < 0) return '';
  let to = from + 1;
  while (to < lines.length && (!lines[to].trim() || indent(lines[to]) > indent(lines[from]))) to++;
  if (/^\s*[})]/.test(lines[to] || '')) to++;
  if (to < n || to - from > 40) return '';
  return lines.slice(from, to).join('\n').trimEnd();
}
const NAMED = /^\s*(?:(?:export|default|static|async|pub|public|private)\s+)*(?:(?:def|function|func|fn|fun)\s+)?([\w$]+)\s*\([^\n]*[{:]\s*$/;
/**
 * She names a line of a function to replace, and writes the whole function in its place. Then all of it is meant:
 * [the function as it is in the file, the new one with the same indentation], or null.
 */
function allOfIt(text, old, next) {
  const fresh = next.replace(/^\n+|\s+$/g, '').split('\n');
  const name = fresh.length > 1 && NAMED.exec(fresh[0]);
  const at = text.indexOf(old);
  if (name && functionAt(fresh.join('\n'), 1) !== fresh.join('\n')) return null; // there is more in it than that function
  if (!name || /^(?:if|for|while|switch|catch|with|elif)$/.test(name[1]) || at < 0 || text.indexOf(old, at + 1) >= 0) return null;
  const skipped = /^\s*/.exec(old)[0];
  const now = functionAt(text, text.slice(0, at + skipped.length).split('\n').length);
  const was = now && NAMED.exec(now.split('\n')[0]);
  if (!was || was[1] !== name[1] || old.trim().length >= now.trim().length || !now.includes(old.trim()) || text.split(now).length !== 2) return null;
  const indent = (l) => /^[ \t]*/.exec(l)[0];
  const [there, given] = [indent(now), indent(fresh[0])];
  const size = (list) => Math.min(...list.slice(1).filter((l) => l.trim() && !/^\s*[})]/.test(l)).map((l) => indent(l).length));
  // Only the first line may stand at the margin while the others are indented as in the file.
  const placed = !given && there && size(fresh) >= size(now.split('\n'));
  return [now, fresh.map((l, i) => (!l.trim() ? '' : placed && i ? l : l.startsWith(given) ? there + l.slice(given.length) : l)).join('\n')];
}
/**
 * She writes a long file as only the part she means, such as one class. Returns the one function in it that differs from
 * the file's, as { old_text, new_text }, or null: then it is not clear what to do with it.
 */
function partOf(text, content) {
  const lines = content.replace(/\r\n/g, '\n').split('\n');
  const changes = [];
  for (let i = 0; i < lines.length; i++) {
    const name = NAMED.exec(lines[i]);
    const mine = name && !/^(?:if|for|while|switch|catch|with|elif)$/.test(name[1]) && functionAt(lines.join('\n'), i + 1);
    if (!mine || !mine.startsWith(lines[i])) continue;
    i += mine.split('\n').length - 1;
    if (text.includes(mine)) continue; // as it is in the file
    const there = text.split('\n').map((l, n) => [NAMED.exec(l), n]).filter(([m]) => m && m[1] === name[1]);
    const now = there.length === 1 && functionAt(text, there[0][1] + 1);
    if (!now || text.split(now).length !== 2) return null;
    changes.push({ old_text: now, new_text: mine });
  }
  return changes.length === 1 ? changes[0] : null;
}
/** How to go on after a small edit that did not work: with all of the function, which she does far better. */
const whole = (text, line) => { const f = line && functionAt(text, line); return f ? `\nThe function is now:\n${f}\nWrite all of it again, with the correction in it: call edit_file with old_text "${f.split('\n')[0].trim()}" and new_text the whole corrected function, every line of it.` : ''; };

/** `text` with `old` replaced, which must be there once. Where only the spaces around lines differ, the file's own indentation is kept. */
function replaceOnce(text, old, next) {
  if (!old.trim()) throw new Error('old_text is empty. Copy the lines to change from the file');
  if (old === next) throw new Error('new_text is the same as old_text, so nothing changed');
  const all = allOfIt(text, old, next);
  if (all) return text.replace(all[0], () => all[1]);
  const n = text.split(old).length - 1;
  if (n === 1) {
    old = withRepeated(text, text.indexOf(old), old, next);
    if (old === next) throw new Error('new_text is what the file already holds there, so nothing changed');
    // Several lines in place of a part of one, whose first line stands after the file's own spaces: the others need those too, unless she wrote them.
    const lead = /(?:^|\n)([ \t]+)$/.exec(text.slice(0, text.indexOf(old)));
    const [head, ...more] = next.split('\n');
    if (lead && !old.includes('\n') && more.some((l) => l.trim() && !l.startsWith(lead[1]))) next = [head, ...more.map((l) => (l.trim() ? lead[1] + l : l))].join('\n');
    return text.replace(old, () => next);
  }
  if (n > 1) throw new Error(`old_text occurs ${n} times. Add the lines around it, so that it fits one place only`);
  const lines = text.split('\n');
  const want = old.replace(/^\n+|\s+$/g, '').split('\n').map((l) => l.trim());
  const at = lines.map((_l, i) => i).filter((i) => want.every((w, j) => i + j < lines.length && lines[i + j].trim() === w));
  if (at.length !== 1) throw new Error(`old_text ${at.length ? `fits ${at.length} places` : 'is not in the file'}. Copy the lines exactly as they are in the file`);
  const indent = (l) => /^[ \t]*/.exec(l)[0];
  const [there, given] = [indent(lines[at[0]]), indent(old.replace(/^\n+/, ''))];
  const fresh = next.replace(/^\n+|\s+$/g, '');
  const moved = fresh ? fresh.split('\n').map((l) => (!l.trim() ? '' : l.startsWith(given) ? there + l.slice(given.length) : l)) : [];
  lines.splice(at[0], want.length, ...moved);
  return lines.join('\n');
}

/** Line ends that were written as \\n, on one line, where no string is: never meant as they are. */
function realLines(value) {
  if (value.includes('\n') || !value.includes('\\n')) return value;
  let quote = '';
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const c = value[i];
    if (c === '\\') { if (!quote && value[i + 1] === 'n') out += '\n'; else out += c + (value[i + 1] || ''); i++; continue; }
    if (quote ? c === quote : /["'`]/.test(c)) quote = quote ? '' : c;
    out += c;
  }
  return out;
}
const LEFT_OUT = /^\s*(?:\/\/|#|\/\*|<!--|--)?\s*(?:\.{3}|…)?\s*(?:\(?(?:the\s+)?(?:rest|remaining|remainder|other|existing|previous)\b[^\n]{0,40}\b(?:code|file|functions?|methods?|content|unchanged|same|here)\b|\.{3}\s*(?:\*\/|-->)?\s*$)/im;

/** The lines that differ now, with a few around them, so that she sees what she made. */
function changed(before, after) {
  const [a, b] = [before.split('\n'), after.split('\n')];
  let top = 0;
  while (top < b.length && a[top] === b[top]) top++;
  let end = 0;
  while (end < b.length - top && end < a.length - top && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const from = Math.max(0, top - 4);
  return `lines ${from + 1} to ${Math.min(b.length, b.length - end + 4)} are now:\n${b.slice(from, b.length - end + 4).join('\n').slice(0, 1500)}`;
}

/** The packages a JavaScript or TypeScript text loads, without Node's own. */
function packages(text) {
  const names = [...text.matchAll(/(?:\brequire\(\s*|\bfrom\s+|^\s*import\s+)["']([^"'./][^"']*)["']/gm)].map((m) => m[1]).filter((n) => !isBuiltin(n));
  return new Set(names.map((n) => n.split('/').slice(0, n[0] === '@' ? 2 : 1).join('/')));
}

/** Whether a file name fits `pattern`, where * is any text. Without one, the pattern can be anywhere in it. */
function nameFits(name, pattern) {
  const low = name.toLowerCase();
  const parts = pattern.toLowerCase().replace(/\\/g, '/').replace(/^\.\//, '').split(/\*+\/?/);
  if (parts.length === 1) return low.includes(parts[0]);
  const base = pattern.includes('/') ? low : low.slice(low.lastIndexOf('/') + 1);
  const [first, last] = [parts[0], parts[parts.length - 1]];
  if (!base.startsWith(first)) return false;
  let at = first.length;
  for (const p of parts.slice(1, -1)) { const i = base.indexOf(p, at); if (i < 0) return false; at = i + p.length; }
  return base.length - last.length >= at && base.endsWith(last);
}

/**
 * Her tools in the folder `root`. `room` is how many characters of a file she has been shown at most, `request` what the user asked.
 * `webOn` says whether she may use the internet, `trash` puts a file in the recycle bin, and `notes` has read() and write(list).
 */
function createWorkspace(root, { room = () => 11000, request = () => '', startMs = 3000, commandSeconds = 120, webOn = () => false, connect = web.connect, trash = (full) => fs.rmSync(full), notes = null } = {}) {
  const apps = new Map(); // file or command -> the program she started from it
  const pages = new Set(); // addresses she may read: those the user wrote, and those a search found
  let lookups = 0; // for one question
  const running = () => [...apps.values()].filter((a) => a.exitCode === null && a.signalCode === null);
  const existing = (rel) => { try { return resolveInside(root, rel); } catch (err) { throw err.code === 'ENOENT' ? new Error('No such file') : err; } };
  /** Where she may write. Git's own files are left alone: hooks there could run code later. */
  const writable = (rel) => {
    const full = resolveNewInside(root, rel);
    if (path.relative(fs.realpathSync(root), full).split(path.sep).some((p) => p.toLowerCase() === '.git')) throw new Error("Git's own files can't be changed");
    return full;
  };
  const tidy = (out) => {
    const text = [root + path.sep, `${root.replace(/\\/g, '/')}/`].reduce((s, r) => s.split(r).join(''), out).trim();
    return text.length > MAX_OUTPUT ? `(truncated)\n${text.slice(-MAX_OUTPUT)}` : text;
  };
  const save = (full, data) => { fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, data); };
  /** Runs a command to its end. */
  async function finish(command, cwd, seconds, signal, instead = 'start_app', env) {
    const child = start(command, cwd, env);
    let late = false;
    const timer = setTimeout(() => { late = true; endTree(child); }, seconds * 1000);
    const abort = () => endTree(child);
    if (signal) signal.addEventListener('abort', abort);
    try {
      const code = await child.ended;
      if (late) throw new Error(`timed out after ${seconds}s. Use ${instead} for servers and windows.`);
      return { code, out: child.output };
    } finally { clearTimeout(timer); if (signal) signal.removeEventListener('abort', abort); }
  }
  const wrong = new Map(); // path -> what is wrong with a file since she changed it
  /** Refuses a change after which a file that was fine cannot be parsed. Returns what else to tell her about it. */
  async function look(rel, before, after) {
    const { broken, names, lost } = await compare(rel, before, after);
    wrong.delete(rel);
    if (lost) throw new Error(`nothing was changed, because the line that defines "${lost.name}" would be gone, and line ${lost.line} still uses it. The file is still as it was before.${whole(before, lost.line) || ` Keep the line that defines "${lost.name}".`}`);
    if (broken && before) {
      const lines = after.split('\n');
      const from = Math.max(0, broken.line - 6);
      throw new Error(`nothing was changed, because ${rel} would then have a syntax error in line ${broken.line}: ${broken.message}\nIt would be, from line ${from + 1}:\n${lines.slice(from, broken.line + 4).join('\n').slice(0, 1200)}\nThe file is still as it was before.${whole(before, broken.line) || ' Try again with old_text and new_text that fit together.'}`);
    }
    const what = broken ? `line ${broken.line} has a syntax error: ${broken.message}` : names.length ? `${names.slice(0, 5).map((n) => `"${n.name}" (line ${n.line})`).join(', ')} ${names.length > 1 ? 'are' : 'is'} used but not defined in ${rel}. Define or import ${names.length > 1 ? 'them' : 'it'} there, or add ${names.length > 1 ? 'them' : 'it'} to the parameters of the function that uses ${names.length > 1 ? 'them' : 'it'}` : '';
    if (!what) return '';
    wrong.set(rel, what);
    return `\nBut ${what}. Correct that next.${whole(after, broken ? broken.line : names[0].line)}`;
  }
  /** Changes a file with `fn`, keeping its kind of line ends. */
  async function change(rel, fn) {
    existing(rel);
    const full = writable(rel);
    const text = fs.readFileSync(full, 'utf8');
    const crlf = text.includes('\r\n');
    const plain = crlf ? text.replace(/\r\n/g, '\n') : text;
    let made;
    try { made = fn(plain); } catch (err) { 
      if (isSecret(full)) throw err;
      const place = err.wanted && plain.indexOf(err.wanted);
      const lines = plain.length < 2500 ? `${rel} is:\n${plain}` : (place >= 0 && whole(plain, plain.slice(0, place).split('\n').length).trim()) || nearest(plain, err.wanted || ''); // saves her reading it again
      throw lines ? new Error(`${err.message}. ${lines}`) : err;
    }
    const note = isSecret(full) ? '' : await look(rel, plain, made);
    fs.writeFileSync(full, crlf ? made.replace(/\n/g, '\r\n') : made);
    return isSecret(full) ? `Edited ${rel}` : `Edited ${rel}, ${changed(plain, made)}${note}`;
  }
  const NO_MAIN = /\bCS5001\b|undefined reference to [`'"]?(?:main|WinMain)|LNK1561|LNK2019[^\n]*\bmain\b|undefined symbol: main|\bE0601\b|is not a main package|function main is undeclared|does not contain a main method|main method not found|no main method/i;
  const PAGE = 'This is a web page: the user opens it in a browser, so there is nothing to run or start, and no server to make. Say in one sentence what you did.';
  const outcome = (code, out) => (code !== 0 && NO_MAIN.test(out) ? { text: 'This file only defines things and has no main function, so there is nothing to run. That is not a mistake: do not add one unless the user asks for it.', error: false } : { text: `exit code ${code}${out ? `\n${out}` : ''}`, error: code !== 0 });
  /** Starts something that keeps running, under the name `key`. */
  async function keep(key, command) {
    if (apps.has(key)) endTree(apps.get(key)); // starting it again replaces the old one
    const child = start(command, root);
    apps.set(key, child);
    const code = await Promise.race([child.ended, new Promise((r) => setTimeout(r, startMs, 'running'))]);
    const out = tidy(child.output);
    if (code === 'running') return `Running${out ? `\n${out}` : ''}`;
    apps.delete(key);
    return { text: `It stopped by itself with exit code ${code}${out ? `\n${out}` : ''}`, error: code !== 0 };
  }
  /** One question to the search server, which is an outside service. */
  async function lookUp(signal, fn) {
    if (!webOn()) throw new Error('web access is off. The user can turn it on with the "web" box below the chat');
    if (++lookups > web.MAX_LOOKUPS) throw new Error(`that was more than ${web.MAX_LOOKUPS} lookups for one question. Answer with what you have`);
    let server = null;
    try {
      server = await connect({ signal });
      return (await fn(server) || '(no results)').slice(0, MAX_OUTPUT);
    } catch (err) {
      throw /\b429\b|rate limit/i.test(err.message) ? new Error('the free search limit was reached, try again later') : err;
    } finally { if (server) await server.close().catch(() => {}); }
  }

  const act = {
    list_files() {
      const names = projectFiles(root, 201);
      return names.length > 200 ? `${names.slice(0, 200).join('\n')}\n(more files not shown)` : names.join('\n') || '(empty)';
    },
    find_files({ pattern }) {
      const found = projectFiles(root).filter((n) => nameFits(n, pattern));
      return found.length > 100 ? `${found.slice(0, 100).join('\n')}\n(${found.length - 100} more not shown)` : found.join('\n') || 'No file has such a name';
    },
    async search_files({ text }, signal) {
      if (!text.trim()) throw new Error('text is empty');
      const want = text.toLowerCase();
      const found = [];
      let since = Date.now();
      for (const name of projectFiles(root)) {
        const body = readText(path.join(root, name));
        if (body && body.toLowerCase().includes(want)) {
          body.split('\n').forEach((line, i) => {
            const at = line.toLowerCase().indexOf(want);
            if (at >= 0 && found.length <= MAX_FOUND) found.push(`${name}:${i + 1}: ${line.slice(Math.max(0, at - 60), at + 140).trim()}`);
          });
        }
        if (found.length > MAX_FOUND || (signal && signal.aborted)) break;
        if (Date.now() - since > 30) { await new Promise((r) => setImmediate(r)); since = Date.now(); } // the windows are served by this process too
      }
      return found.length > MAX_FOUND ? `${found.slice(0, MAX_FOUND).join('\n')}\n(more lines have it; search for something more exact)` : found.join('\n') || 'No file contains that text';
    },
    read_file({ path: rel, from_line: from }) {
      const full = existing(rel);
      if (isSecret(full)) throw new Error('this file looks like it holds secrets, so it is not read');
      const text = fs.readFileSync(full, 'utf8').replace(/\r\n/g, '\n');
      const first = Math.floor(Number(from)) || 1;
      if (first > 1) {
        const lines = text.split('\n');
        if (first > lines.length) throw new Error(`the file has only ${lines.length} lines`);
        const rest = lines.slice(first - 1).join('\n');
        return `From line ${first}:\n${rest.slice(0, room())}${rest.length > room() ? '\n(the rest of this file is not shown)' : ''}`;
      }
      if (text && text.length <= SHORT) return `${text}\n(${HOW.short})`;
      const part = text.slice(0, room());
      return text.length > room() ? `${part}\n(the rest is not shown: go on with from_line ${part.split('\n').length})` : text || '(empty file)';
    },
    async write_file({ path: rel, content }) {
      const full = writable(rel);
      const before = fs.existsSync(full) ? fs.readFileSync(full, 'utf8') : '';
      const size = before.length;
      if (size > room() && content.length < size / 2) throw new Error('this file is long and you have not seen all of it, so writing it would lose the rest. Use edit_file');
      if (before && LEFT_OUT.test(content) && !LEFT_OUT.test(before)) throw new Error('you left out a part of the file, which would be lost. Write all of it');
      if (before.replace(/\r\n/g, '\n') === content) throw new Error('that is what the file already holds, so nothing changed');
      if (before && /\.[cm]?[jt]sx?$/i.test(rel)) {
        const had = packages(before);
        let listed = '';
        try { listed = fs.readFileSync(path.join(root, 'package.json'), 'utf8'); } catch { /* there is none */ }
        const fresh = [...packages(content)].find((p) => !had.has(p) && !request().toLowerCase().includes(p.toLowerCase()) && !listed.includes(`"${p}"`) && !fs.existsSync(path.join(root, 'node_modules', p)));
        if (fresh) throw new Error(`nothing was written, because this project does not have the package ${fresh}. The file works without it: whatever it needs is passed in or defined already. Write it again with only the change that was asked for. It is now:\n${before.slice(0, SHORT)}`);
      }
      const note = isSecret(full) ? '' : await look(rel, before.replace(/\r\n/g, '\n') || null, content.replace(/\r\n/g, '\n'));
      save(full, before.includes('\r\n') ? content.replace(/\r?\n/g, '\r\n') : content);
      return `Wrote ${rel}${note}`;
    },
    edit_file({ path: rel, old_text: old, new_text: next }) { return change(rel, (text) => { try { return replaceOnce(text, old, next); } catch (err) { err.wanted = old; throw err; } }); },
    replace_all({ path: rel, old_text: old, new_text: next }) {
      return change(rel, (text) => {
        if (!old.trim() || old === next) throw new Error('old_text is empty or the same as new_text');
        // A name is not replaced inside a longer name.
        const word = (c) => (/[\w$]/.test(c) ? '(?![\\w$])' : '');
        const whole = new RegExp((/[\w$]/.test(old[0]) ? '(?<![\\w$])' : '') + old.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + word(old[old.length - 1]), 'g');
        const made = text.replace(whole, () => next);
        if (made === text) throw new Error('old_text is not in the file');
        return made;
      });
    },
    move_file({ path: rel, new_path: to }) {
      existing(rel); writable(rel); writable(to);
      movePath(root, rel, to);
      return `Moved ${rel} to ${to}`;
    },
    async delete_file({ path: rel }) {
      existing(rel);
      const full = writable(rel);
      if (!fs.statSync(full).isFile()) throw new Error('that is a folder. Only files can be deleted with this');
      await trash(full);
      return `Deleted ${rel}`;
    },
    async run_command({ command }, signal) {
      if (!command) throw new Error('command is empty');
      const { code, out } = await finish(shellFor(command), root, commandSeconds, signal, 'start_command');
      const text = tidy(out);
      return outcome(code, /not a valid statement separator/.test(text) ? `${text}\n(In this shell, write ; between commands, not &&.)` : text);
    },
    start_command({ command }) { if (!command) throw new Error('command is empty'); return keep(`$ ${command}`, shellFor(command)); },
    app_output() {
      if (!apps.size) return 'You have not started anything';
      return [...apps].map(([key, a]) => `${path.isAbsolute(key) ? path.relative(root, key) : key} (${a.exitCode === null && a.signalCode === null ? 'running' : `ended with exit code ${a.exitCode === null ? a.signalCode : a.exitCode}`}):\n${tidy(a.output).slice(-Math.floor(MAX_OUTPUT / apps.size)) || '(nothing yet)'}`).join('\n\n');
    },
    web_search({ query }, signal) {
      if (!query || query.length > web.MAX_QUERY) throw new Error(`the query must have 1 to ${web.MAX_QUERY} characters`);
      return lookUp(signal, async (server) => {
        const found = await server.search(query);
        for (const m of found.matchAll(/^URL: (\S+)/gm)) { const u = web.publicUrl(m[1]); if (u) pages.add(u); }
        return found;
      });
    },
    read_page({ url }, signal) {
      const page = web.publicUrl(url);
      if (!page || !(pages.has(page) || web.urlsIn(request()).includes(page))) throw new Error('only pages from the search results, or linked by the user, can be read. Search first');
      return lookUp(signal, (server) => server.read(page));
    },
    remember({ note }) {
      const text = note.replace(/\s+/g, ' ').trim();
      if (!notes) throw new Error('notes cannot be saved here');
      if (!text || text.length > MAX_NOTE) throw new Error(`a note must have 1 to ${MAX_NOTE} characters`);
      const list = notes.read();
      if (list.includes(text)) return 'That is noted already';
      if (list.length >= MAX_NOTES) throw new Error(`there are ${MAX_NOTES} notes already. Forget one first:\n${list.join('\n')}`);
      notes.write([...list, text]);
      return 'Noted';
    },
    forget({ note }) {
      if (!notes || !note.trim()) throw new Error('say which note');
      const list = notes.read();
      const left = list.filter((n) => !n.toLowerCase().includes(note.trim().toLowerCase()));
      if (left.length === list.length) throw new Error(`no note contains that. The notes are:\n${list.join('\n') || '(none)'}`);
      notes.write(left);
      return `Deleted ${list.length - left.length} note${list.length - left.length === 1 ? '' : 's'}`;
    },
    async run_file({ path: rel }, signal) {
      const file = existing(rel);
      const ext = path.extname(file).toLowerCase();
      const direct = commandFor(file);
      if (direct) { const r = await finish(direct, root, SLOW.has(ext) ? 60 : 20, signal); return outcome(r.code, tidy(r.out)); }
      if (/^\.(html?|css)$/.test(ext)) return PAGE;
      const made = await compilerFor(file);
      if (!made) throw new Error(`I don't know how to run ${ext || 'this kind of'} files`);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vixrun-'));
      try {
        const program = path.join(dir, 'program.exe');
        let r = await finish([made.bin, ...made.args(program)], root, 60, signal, undefined, made.env);
        if (r.code === 0) r = await finish([program], root, 20, signal);
        return outcome(r.code, tidy(r.out));
      } finally { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); }
    },
    async start_app({ path: rel }) {
      const file = existing(rel);
      const command = commandFor(file);
      if (!command) { if (/\.html?$/i.test(file)) return PAGE; throw new Error(`I can't start ${path.extname(file) || 'this kind of'} files`); };
      return keep(file, command);
    },
    async check_url({ url }, signal) {
      let u;
      try { u = new URL(url); } catch { throw new Error('that is not an address'); }
      if (u.protocol !== 'http:' || !['localhost', '127.0.0.1'].includes(u.hostname)) throw new Error('only http://localhost addresses are allowed');
      if (!running().length) throw new Error('no app is running, use start_app first');
      let res;
      const limit = AbortSignal.timeout(5000);
      const ask = (host) => { u.hostname = host; return fetch(u, { redirect: 'manual', signal: signal ? AbortSignal.any([signal, limit]) : limit }); };
      try { res = await ask('127.0.0.1').catch(() => ask('[::1]')); } catch (err) { throw new Error(`could not connect (${(err.cause && err.cause.code) || err.message})`); }
      return { text: `status ${res.status}\n${(await res.text()).slice(0, MAX_OUTPUT)}`.trim(), error: res.status >= 400 };
    },
    stop_app() {
      const n = running().length;
      for (const child of apps.values()) endTree(child);
      apps.clear();
      return n ? `Stopped ${n} app${n === 1 ? '' : 's'}` : 'Nothing was running';
    },
    make_sound({ path: rel, sound }) {
      if (!SOUNDS.includes(sound)) throw new Error(`sound must be one of: ${SOUNDS.join(', ')}`);
      if (!/\.wav$/i.test(rel)) throw new Error('path must end in .wav');
      const samples = PLAY[sound]();
      save(writable(rel), wav(samples));
      return `Saved ${rel} (${(samples.length / RATE).toFixed(2)} seconds)`;
    },
  };

  return {
    root,
    running: () => running().length,
    /** The call as it will be carried out, before the user is asked: a part of a long file becomes an edit of that part. */
    prepare(call) {
      try {
        if (call.name !== 'write_file' || typeof call.input.content !== 'string') return call;
        const before = fs.readFileSync(existing(call.input.path), 'utf8').replace(/\r\n/g, '\n');
        const part = before.length > room() && call.input.content.length < before.length / 2 && partOf(before, call.input.content);
        return part ? { name: 'edit_file', input: { path: call.input.path, ...part } } : call;
      } catch { return call; } // carrying it out says what is wrong
    },
    /** What is still wrong with the files she changed, a line for each. */
    wrong: () => [...wrong].filter(([rel]) => { try { existing(rel); return true; } catch { return false; } }).map(([rel, what]) => `In ${rel}, ${what}.`),
    stop: () => act.stop_app(),
    /** A new question of the user: she may look things up again. */
    begin() { lookups = 0; wrong.clear(); for (const u of web.urlsIn(request())) pages.add(u); },
    /** { text, error }. Never throws for what the model wrote. */
    async execute(name, input, signal) {
      if (!Object.hasOwn(TOOLS, name)) return { text: `Error: unknown tool ${name}`, error: true };
      const missing = TOOLS[name][0].filter((a) => typeof input[a] !== 'string');
      if (missing.length) return { text: `Error: missing argument ${missing.join(', ')}`, error: true };
      try {
        if (name === 'edit_file') input = { ...input, old_text: realLines(input.old_text), new_text: realLines(input.new_text) };
        const r = await act[name](input, signal);
        return typeof r === 'string' ? { text: r, error: false } : r;
      } catch (err) { return { text: `Error: ${err.message}`, error: true }; }
    },
  };
}

module.exports = { createWorkspace, partOf, changed, LEFT_OUT, SOUNDS, replaceOnce, nearest, functionAt, realLines, nameFits, SHORT, HOW, TOOLS, EDITS, RUNS, NEEDS_APPROVAL, WEB };
