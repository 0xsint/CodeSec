'use strict';
// Project file access, kept free of Electron so it can be tested with plain Node.
const fs = require('fs');
const path = require('path');
const { scan, languageFor } = require('./engine/scanner');
const { MANIFESTS } = require('./engine/project');

const SKIP = new Set(['node_modules', 'vendor', 'dist', 'build', 'out', '.git', '.venv', 'venv', '__pycache__']);
const MAX_BYTES = 2 * 1024 * 1024; // server/vix/large.py has the same for Vix

const wanted = (p) => (languageFor(p) || MANIFESTS[path.basename(p)]) && !/\.min\.js$/.test(p);

/** A `**` glob (as used by codeprotection.exclude) turned into a RegExp over a forward-slash relative path. */
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*' && glob[i + 1] === '*') { re += '.*'; i++; } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else if ('.+^${}()|[]\\'.includes(c)) re += `\\${c}`;
    else re += c;
  }
  return new RegExp(`^${re}$`);
}

/** Builds a matcher from the exclude globs; rel is a path relative to the project root, forward-slashed. */
function excluder(globs) {
  const res = (globs || []).map(globToRegExp);
  return (rel) => res.some((re) => re.test(rel));
}

/** Source files under `target`, skipping dependency folders and configured excludes. `also` accepts further files by path. */
function* walk(target, { excluded, root, also } = {}) {
  let stat;
  try { stat = fs.lstatSync(target); } catch { return; }
  if (stat.isDirectory()) {
    let names = [];
    try { names = fs.readdirSync(target).sort(); } catch { return; }
    for (const name of names) {
      if (SKIP.has(name)) continue;
      const full = path.join(target, name);
      if (excluded && root) {
        const rel = path.relative(root, full).split(path.sep).join('/');
        if (excluded(rel)) continue;
      }
      yield* walk(full, { excluded, root, also });
    }
  } else if (stat.isFile() && (wanted(target) || (also && also(target))) && stat.size <= MAX_BYTES) {
    yield target;
  }
}

/** Absolute path of `rel`, refusing anything that leaves `root`. The target must already exist. */
function resolveInside(root, rel) {
  const full = fs.realpathSync(path.resolve(root, rel));
  const back = path.relative(fs.realpathSync(root), full);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) throw new Error('That file is outside the open project.');
  return full;
}

/**
 * Absolute path of `rel` under `root`, refusing anything that leaves it, for
 * a file or folder that is about to be *created* and so may not exist yet.
 * Existing ancestors are checked by their real path (so a symlink can't walk
 * the result outside root); the new leaf name itself just can't be "..".
 */
function resolveNewInside(root, rel) {
  const rootReal = fs.realpathSync(root);
  const norm = path.posix.normalize(String(rel).replace(/\\/g, '/'));
  if (!norm || norm === '.' || norm.startsWith('..') || path.isAbsolute(norm)) throw new Error('That path is outside the open project.');
  const full = path.join(rootReal, norm);
  const back = path.relative(rootReal, full);
  if (!back || back.startsWith('..') || path.isAbsolute(back)) throw new Error('That path is outside the open project.');
  if (fs.existsSync(full)) {
    const real = fs.realpathSync(full);
    const back2 = path.relative(rootReal, real);
    if (!back2 || back2.startsWith('..') || path.isAbsolute(back2)) throw new Error('That path is outside the open project.');
  }
  return full;
}

/** Creates an empty new file (parent folders included) at `rel`, refusing to overwrite one that already exists. */
function createFile(root, rel) {
  const full = resolveNewInside(root, rel);
  if (fs.existsSync(full)) throw new Error('A file already exists at that path.');
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, '');
  return full;
}

/** Creates a new folder (and any missing parents) at `rel`. */
function createFolder(root, rel) {
  const full = resolveNewInside(root, rel);
  fs.mkdirSync(full, { recursive: true });
  return full;
}

/** `rel`, renamed to not collide with an existing entry (e.g. "a (2).txt"), for copy/paste into a folder that already has that name. */
function uniqueDestination(root, rel) {
  const full = path.join(fs.realpathSync(root), rel);
  if (!fs.existsSync(full)) return rel;
  const dir = path.posix.dirname(rel.replace(/\\/g, '/'));
  const base = path.basename(rel);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let n = 2; ; n++) {
    const candidate = (dir === '.' ? '' : `${dir}/`) + `${stem} (${n})${ext}`;
    if (!fs.existsSync(path.join(fs.realpathSync(root), candidate))) return candidate;
  }
}

/** Writes a file whole or not at all. Windows refuses for a moment while a virus scanner or the like has the old one open. */
function replaceFile(file, text) {
  const temp = `${file}.${process.pid}.tmp`; // another CodeSec window may be writing it too
  fs.writeFileSync(temp, text);
  for (let i = 0; i < 6; i++) {
    try { fs.renameSync(temp, file); return; } catch (err) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(err.code)) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 * 2 ** i); // 0.3 s in all
    }
  }
  fs.writeFileSync(file, text);
  fs.rmSync(temp, { force: true });
}

/** Moves/renames a file or folder, refusing to overwrite an existing entry or move a folder into its own descendant. */
function movePath(root, relFrom, relTo) {
  const from = resolveInside(root, relFrom);
  const to = resolveNewInside(root, relTo);
  if (fs.existsSync(to)) throw new Error('A file or folder already exists at that path.');
  if (to === from || (to + path.sep).startsWith(from + path.sep)) throw new Error('Cannot move a folder into itself or one of its own subfolders.');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
}

/** Copies a file or folder (recursively), refusing to overwrite an existing entry. */
function copyPath(root, relFrom, relTo) {
  const from = resolveInside(root, relFrom);
  const to = resolveNewInside(root, relTo);
  if (fs.existsSync(to)) throw new Error('A file or folder already exists at that path.');
  if ((to + path.sep).startsWith(from + path.sep)) throw new Error('Cannot copy a folder into itself or one of its own subfolders.');
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.cpSync(from, to, { recursive: true });
}

/** Permanently deletes a file or folder (recursively). There is no undo. */
function deletePath(root, rel) {
  fs.rmSync(resolveInside(root, rel), { recursive: true, force: false });
}

/** Applies the automatic fix of one finding, after checking it is still there. */
function applyFix(root, rel, { ruleId, line, col }, scanOpts = {}) {
  const full = resolveInside(root, rel);
  const bytes = fs.readFileSync(full);
  const src = bytes.toString('utf8');
  if (!Buffer.from(src, 'utf8').equals(bytes)) throw new Error('This file is not UTF-8, so CodeSec will not rewrite it.');
  const found = scan(src, { fileName: full, ...scanOpts }).find((f) => f.ruleId === ruleId && f.line === line && f.col === col);
  if (!found || !found.edits) throw new Error('The file has changed since the scan. Rescan and try again.');
  const next = [...found.edits].sort((a, b) => b.start - a.start)
    .reduce((s, e) => s.slice(0, e.start) + e.text + s.slice(e.end), src);
  fs.writeFileSync(full, next);
}

const COMMENT = { python: (t) => `# ${t}`, c: (t) => `/* ${t} */` };

/** The line that goes above `line` to have that rule ignored there. */
function ignoreNote(line, ruleId, language) {
  return /^\s*/.exec(line)[0] + (COMMENT[language] || ((t) => `// ${t}`))(`codeprotection-ignore-next-line ${ruleId}`);
}

/** What the editor offers for the text it shows, saved or not: findings with the edits that fix or silence them. */
function fixesFor(rel, text, scanOpts = {}) {
  if (!wanted(rel) || text.length > MAX_BYTES) return [];
  const lines = text.split(/\r?\n/);
  return scan(text, { fileName: rel, ...scanOpts }).map(({ ruleId, title, line, col, endLine, edits, editTitle, canSuppress }) => ({
    ruleId, title, line, col, endLine, edits, editTitle, ignore: canSuppress ? ignoreNote(lines[line], ruleId, languageFor(rel)) : null,
  }));
}

/** Inserts a `codeprotection-ignore-next-line RULE` comment above the flagged line, matching its indent/EOL. */
function suppressFinding(root, rel, { ruleId, line }, language) {
  const full = resolveInside(root, rel);
  const bytes = fs.readFileSync(full);
  const src = bytes.toString('utf8');
  if (!Buffer.from(src, 'utf8').equals(bytes)) throw new Error('This file is not UTF-8, so CodeSec will not rewrite it.');
  const eol = src.includes('\r\n') ? '\r\n' : '\n';
  const lines = src.split(/\r?\n/);
  if (line < 0 || line >= lines.length) throw new Error('The file has changed since the scan. Rescan and try again.');
  lines.splice(line, 0, ignoreNote(lines[line], ruleId, language));
  fs.writeFileSync(full, lines.join(eol));
}

/** A nested { name, path, type, children } tree of every non-excluded entry under root, for the Explorer. With `versions`, files also have their size and `v`, which changes when they do. */
function buildTree(root, excluded, cap = 5000, versions = false) {
  let count = 0;
  function dir(full, rel) {
    const node = { name: rel ? path.basename(rel) : path.basename(root) || root, path: rel, type: 'dir', children: [] };
    let names = [];
    try { names = fs.readdirSync(full).sort((a, b) => a.localeCompare(b)); } catch { return node; }
    const dirs = []; const files = [];
    for (const name of names) {
      if (SKIP.has(name) || count >= cap) continue;
      const childFull = path.join(full, name);
      const childRel = rel ? `${rel}/${name}` : name;
      if (excluded && excluded(childRel)) continue;
      let st;
      try { st = fs.lstatSync(childFull); } catch { continue; }
      if (st.isDirectory()) dirs.push(dir(childFull, childRel));
      else { count++; files.push({ name, path: childRel, type: 'file', ...(versions && { size: st.size, v: `${st.mtimeMs}:${st.size}` }) }); }
    }
    node.children = [...dirs, ...files];
    return node;
  }
  return dir(root, '');
}

/** Writes editor content back to a project file, refusing to leave the project. */
function writeFile(root, rel, content) {
  fs.writeFileSync(resolveInside(root, rel), content);
}

module.exports = {
  walk, wanted, resolveInside, resolveNewInside, applyFix, suppressFinding, fixesFor, excluder, globToRegExp,
  buildTree, writeFile, createFile, createFolder, movePath, copyPath, deletePath, uniqueDestination, replaceFile, MAX_BYTES, SKIP,
};
