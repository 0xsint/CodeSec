'use strict';
// The compilers' side of the Problems tab:
//  - checkSyntax() asks compilers and interpreters found on this machine whether files
//    parse. It runs by itself after each scan, so it may only use modes that never run
//    the project's own code. (That rules out `perl -c`, which runs BEGIN blocks, and
//    cargo, dotnet, tsc and the like, which run build scripts or project-local programs:
//    those only run when the user presses "compile".)
//  - parseOutput() turns what a compiler or a crashing program printed into problems.
// Problems have the shape described in lint.js.
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const msvc = require('./msvc');

/* ---------------- finding and running programs ---------------- */

/** Full path of a program on PATH. Never looks in the current folder, as Windows would: an opened project could plant a python.exe there. */
function which(name, env = process.env) {
  const exts = process.platform === 'win32' ? ['.exe'] : [''];
  for (const dir of (env.PATH || env.Path || '').split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    // System32's bash is the door to WSL, where these paths mean nothing.
    if (name === 'bash' && /[\\/](system32|WindowsApps)[\\/]?$/i.test(dir)) continue;
    for (const ext of exts) {
      const full = path.join(dir, name + ext);
      try { if (fs.statSync(full).isFile()) return full; } catch { try { if (fs.lstatSync(full).isSymbolicLink()) return full; } catch { /* not here */ } } // Store apps are links that stat() cannot follow
    }
  }
  return null;
}

function exec(bin, args, { input, cwd, env, timeout = 20000, signal } = {}) {
  return new Promise((resolve) => {
    let out = '';
    let child;
    const finish = (code) => resolve({ code, out });
    try { child = cp.spawn(bin, args, { cwd, env, windowsHide: true, timeout, signal }); } catch { finish(null); return; }
    const add = (d) => { if (out.length < 4e6) out += d; };
    child.stdout.setEncoding('utf8').on('data', add);
    child.stderr.setEncoding('utf8').on('data', add);
    child.on('error', () => finish(null));
    child.on('close', finish);
    child.stdin.on('error', () => { /* it ended early */ });
    child.stdin.end(input);
  });
}

/* ---------------- syntax checks ---------------- */

const PYTHON = `
import sys, json, warnings
sys.stdin.reconfigure(encoding='utf-8')
found = []
for i, f in enumerate(json.load(sys.stdin)):
    try:
        with open(f, 'rb') as h: src = h.read()
        with warnings.catch_warnings(record=True) as ws:
            warnings.simplefilter('always')
            try: compile(src, f, 'exec', dont_inherit=True)
            except SyntaxError as e: found.append([i, e.lineno or 1, e.offset or 1, 'error', type(e).__name__ + ': ' + str(e.msg)])
            except (ValueError, RecursionError, MemoryError): pass
        for w in ws: found.append([i, w.lineno or 1, 1, 'warning', w.category.__name__ + ': ' + str(w.message)])
    except OSError: pass
print('\\x01' + json.dumps(found))
`;
const POWERSHELL = `
[Console]::InputEncoding = [Console]::OutputEncoding = New-Object Text.UTF8Encoding $false
$i = 0; $found = @()
foreach ($f in @([Console]::In.ReadToEnd() | ConvertFrom-Json)) { foreach ($p in $f) {
  $t = $null; $e = $null
  [void][Management.Automation.Language.Parser]::ParseInput([IO.File]::ReadAllText($p), [ref]$t, [ref]$e)
  foreach ($x in $e) { $found += ,@($i, $x.Extent.StartLineNumber, $x.Extent.StartColumnNumber, 'error', $x.Message) }
  $i++
} }
[Console]::Out.Write([char]1 + (ConvertTo-Json -Compress -Depth 4 -InputObject @($found)))
`;
/** Runs one program over many files; it answers with [file index, line, column, severity, message] rows. */
async function batch(bin, args, files, source, signal) {
  const { out } = await exec(bin, args, { input: JSON.stringify(files), timeout: 60000, signal });
  const mark = out.indexOf('\x01');
  if (mark < 0) return null; // did not work, e.g. the Microsoft Store's stand-in for Python
  let rows;
  try { rows = JSON.parse(out.slice(mark + 1)); } catch { return null; }
  const byFile = new Map(files.map((f) => [f, []]));
  for (const [i, line, col, severity, message] of rows) byFile.get(files[i]).push({ line: line - 1, col: Math.max(0, col - 1), severity, code: 'syntax', message, source });
  return byFile;
}
/** Runs one program per file, a few at a time, and reads its messages. */
async function each(bin, argsFor, files, source, signal, root, reject, env) {
  const byFile = new Map();
  const queue = [...files];
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (queue.length && !(signal && signal.aborted)) {
      const file = queue.shift();
      const { code, out } = await exec(bin, argsFor(file), { cwd: root, env, signal });
      if (code === null || (reject && reject.test(out))) continue;
      const rel = path.relative(root, file).split(path.sep).join('/');
      byFile.set(file, parseOutput(out, { root, source }).filter((p) => p.file === rel).map(({ file: _, ...p }) => ({ ...p, code: 'syntax' })));
    }
  }));
  return byFile;
}

const CHECKERS = [
  { name: 'python', ext: /\.pyw?$/i, bins: ['python', 'python3'], run: (bin, files, signal) => batch(bin, ['-I', '-c', PYTHON], files, 'python', signal) },
  { name: 'powershell', ext: /\.psm?1$/i, bins: ['powershell', 'pwsh'], run: (bin, files, signal) => batch(bin, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', POWERSHELL], files, 'powershell', signal) },
  { name: 'php', ext: /\.(php|phtml)$/i, bins: ['php'], run: (bin, files, signal, root) => each(bin, (f) => ['-n', '-d', 'display_errors=1', '-l', f], files, 'php', signal, root) },
  { name: 'ruby', ext: /\.rb$/i, bins: ['ruby'], run: (bin, files, signal, root) => each(bin, (f) => ['-c', f], files, 'ruby', signal, root) },
  { name: 'bash', ext: /\.(sh|bash)$/i, bins: ['bash'], run: (bin, files, signal, root) => each(bin, (f) => ['-n', f.split(path.sep).join('/')], files, 'bash', signal, root) },
  { name: 'gofmt', ext: /\.go$/i, bins: ['gofmt'], run: (bin, files, signal, root) => each(bin, (f) => ['-e', '-l', f], files, 'gofmt', signal, root) },
  // A header that is only found with the project's own flags says nothing about the file.
  { name: 'gcc', ext: /\.(c|cc|cpp|cxx)$/i, bins: ['gcc', 'clang'], run: (bin, files, signal, root) => each(bin, (f) => ['-fsyntax-only', '-I', root, '-I', path.join(root, 'include'), f], files, 'gcc', signal, root, /No such file or directory|file not found/),
    // Without those, Visual Studio.
    instead: (vs, files, signal, root) => each(vs.cl, (f) => [...msvc.FLAGS, ...msvc.standard(f), '/Zs', '/I', root, '/I', path.join(root, 'include'), f], files, 'msvc', signal, root, /\bC1083\b/, vs.env) },
];
const MAX_FILES = 300; // per compiler and scan

const checkable = (file) => CHECKERS.some((c) => c.ext.test(file));

/** A checker that remembers unchanged files, as every save rescans the project. */
function createChecker({ find = which, findVs = find === which ? msvc.find : async () => null } = {}) {
  const cache = new Map(); // full path -> { stamp, problems }
  /** Checks project files (relative paths). Resolves with [{ file, problems }] for each file a compiler has actually read. */
  return async function checkSyntax(root, rels, { signal } = {}) {
    const results = [];
    await Promise.all(CHECKERS.map(async (c) => {
      const mine = rels.filter((r) => c.ext.test(r));
      if (!mine.length) return;
      const todo = new Map(); // full path -> [rel, stamp]
      for (const rel of mine) {
        const full = path.join(root, rel);
        let stamp;
        try { const s = fs.statSync(full); stamp = `${s.mtimeMs}:${s.size}`; } catch { continue; }
        const known = cache.get(full);
        if (known && known.stamp === stamp) results.push({ file: rel, problems: known.problems });
        else if (todo.size < MAX_FILES) todo.set(full, [rel, stamp]);
      }
      const bin = todo.size && c.bins.map((b) => find(b)).find(Boolean);
      const vs = !bin && todo.size && c.instead ? await findVs() : null;
      if (!bin && !vs) return;
      const byFile = await (vs ? c.instead(vs, [...todo.keys()], signal, root) : c.run(bin, [...todo.keys()], signal, root));
      if (!byFile || (signal && signal.aborted)) return;
      for (const [full, problems] of byFile) {
        const [rel, stamp] = todo.get(full);
        cache.set(full, { stamp, problems });
        results.push({ file: rel, problems });
      }
    }));
    return results;
  };
}

/* ---------------- reading compiler output ---------------- */

const severityOf = (word) => (/warn|deprecat|notice/i.test(word) ? 'warning' : /note|info|message|hint/i.test(word) ? 'info' : 'error');

/**
 * Problems in the output of a compiler, or of a program that crashed. Relative paths are
 * looked up in `cwd`, then in `root`. Each has a `file`: relative to root when it is in the
 * project, else as printed with `outside: true` (e.g. a system header).
 */
function parseOutput(text, { root, cwd = root, source = 'compiler' }) {
  const found = new Map();
  const locate = (name) => {
    let p = name.trim().replace(/^["']|["']$/g, '');
    if (/^res:\/\//.test(p)) p = path.join(root, p.slice(6));
    else if (/^file:\/\//.test(p)) { p = p.replace(/^file:\/\/\/?/, process.platform === 'win32' ? '' : '/'); try { p = decodeURIComponent(p); } catch { /* as it is */ } } else if (process.platform === 'win32' && /^\/[a-z]\//i.test(p)) p = `${p[1]}:${p.slice(2)}`; // Git Bash
    for (const base of [cwd, root]) {
      const full = path.resolve(base, p);
      const rel = path.relative(root, full);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      if (fs.existsSync(full)) return { file: rel.split(path.sep).join('/') };
    }
    return { file: p, outside: true };
  };
  const add = (name, line, col, severity, message, code) => {
    const p = { ...locate(name), line: Math.max(0, Number(line) - 1), col: Math.max(0, Number(col || 1) - 1), severity, code: code || '', message: message.trim(), source };
    const key = [p.file, p.line, p.severity, p.code, p.message].join('\0'); // several tools print everything twice
    if (!found.has(key)) found.set(key, p);
  };

  let rust = null; // the message a "--> file" line belongs to
  let godot = null;
  let frame = null; // the last "File x, line n" of a Python traceback, or Node's "file:line"
  for (const raw of text.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '').split(/\r?\n/)) {
    const l = raw.trimEnd();
    if (!l || l.length > 2000) continue;
    let m;
    // rustc: the message first, then where
    if (rust && (m = /^\s*--> (.+?):(\d+):(\d+)$/.exec(l))) { add(m[1], m[2], m[3], rust.severity, rust.message, rust.code); rust = null; continue; }
    if ((m = /^(error|warning)(?:\[(\w+)\])?: (.+)$/.exec(l))) { rust = { severity: severityOf(m[1]), code: m[2], message: m[3] }; continue; }
    // Godot: likewise
    if (godot && (m = /^\s*at: .*?\(?(res:\/\/[^()]+?):(\d+)\)?$/.exec(l))) { add(m[1], m[2], 1, godot.severity, godot.message); godot = null; continue; }
    if ((m = /^(?:USER )?(?:SCRIPT |SHADER )?(ERROR|WARNING): (.+)$/.exec(l))) { godot = { severity: severityOf(m[1]), message: m[2] }; continue; }
    // Python
    if ((m = /^\s*File "(.+?)", line (\d+)/.exec(l))) { const { outside } = locate(m[1]); if (!outside || !frame) frame = { name: m[1], line: m[2] }; continue; }
    // Node: "C:\x\a.js:3" on a line of its own
    if ((m = /^((?:file:\/\/\/?)?\S.*?\.[cm]?[jt]sx?):(\d+)$/.exec(l))) { frame = { name: m[1], line: m[2] }; continue; }
    if (frame && (m = /^(?:Uncaught )?([\w.]*(?:Error|Exception|Interrupt))(?: \[\w+\])?(?:: (.*))?$/.exec(l))) { add(frame.name, frame.line, 1, 'error', m[2] ? `${m[1]}: ${m[2]}` : m[1]); frame = null; continue; }
    // MSVC, C#, tsc: file(line,col): error X123: message [project]
    if ((m = /^\s*(?:\d+>)?(.+?)\((\d+)(?:[,:](\d+))?(?:,\d+(?:,\d+)?)?\)\s*:\s*(fatal error|error|warning|info|message)\s*([A-Z]+\d+)?\s*:\s*(.*?)(?:\s+\[[^\]]+proj(?:::[^\]]*)?\])?$/i.exec(l))) { add(m[1], m[2], m[3], severityOf(m[4]), m[6], m[5]); continue; }
    // tsc with colours
    if ((m = /^(.+?):(\d+):(\d+) - (error|warning) (TS\d+): (.*)$/.exec(l))) { add(m[1], m[2], m[3], severityOf(m[4]), m[6], m[5]); continue; }
    // Kotlin
    if ((m = /^([ew]): (.+?\.kts?):(?:(\d+):(\d+):?| \((\d+), (\d+)\):) (.*)$/.exec(l))) { add(m[2], m[3] || m[5], m[4] || m[6], m[1] === 'w' ? 'warning' : 'error', m[7]); continue; }
    // PHP
    if ((m = /^(?:PHP )?(Parse error|Fatal error|Warning|Notice|Deprecated):\s+(.*) in (.+?)(?: on line |:)(\d+)$/.exec(l))) { add(m[3], m[4], 1, severityOf(m[1]), m[2]); continue; }
    // gcc, clang, javac, Dart, Swift, shader compilers: file:line:col: error: message
    if ((m = /^(.+?):(\d+):(?:(\d+):)?\s*(fatal error|error|warning|note|info)(?:\[(\w+)\])?\s*:\s*(.*)$/i.exec(l))) { if (!/^note$/i.test(m[4])) add(m[1], m[2], m[3], severityOf(m[4]), m[6], m[5]); continue; }
    // Lua: "luac: a.lua:3: message", LÖVE: "Error: main.lua:3: message"
    if ((m = /^(?:[^:]*?luac?[\w.]*(?:\.exe)?: |luajit: |(?:Syntax )?[Ee]rror: )?(.+?\.luau?):(\d+): (.*)$/.exec(l))) { add(m[1], m[2], 1, 'error', m[3]); continue; }
    // Go, Ruby
    if ((m = /^(?:vet: )?(.+?\.(?:go|rb)):(\d+):(?:(\d+):)?(?:in .*?:)? ?(.*)$/.exec(l))) { add(m[1], m[2], m[3], /^warning: /.test(m[4]) ? 'warning' : 'error', m[4].replace(/^warning: /, '')); continue; }
    // bash; it repeats the offending line, which says nothing new
    if ((m = /^(.+?): line (\d+): (.*)$/.exec(l))) { if (!/^`.*'$/.test(m[3])) add(m[1], m[2], 1, 'error', m[3]); }
  }
  return [...found.values()];
}

/** Problems by file, as the Problems tab wants them. */
function groupByFile(problems) {
  const byFile = new Map();
  for (const p of problems) { if (!byFile.has(p.file)) byFile.set(p.file, []); byFile.get(p.file).push(p); }
  return [...byFile].map(([file, list]) => ({ file, outside: !!list[0].outside, problems: list }));
}

module.exports = { which, createChecker, checkable, parseOutput, groupByFile };
