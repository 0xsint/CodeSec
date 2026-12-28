'use strict';
// What ghost text (ghost.js) is told about the project besides the text around the cursor: the
// functions of the files this one uses, those further away in this file, and code like it in
// files looked at lately. Runs where the project is, so also on a server. Only reads.
const fs = require('fs');
const path = require('path');
const { resolveInside, wanted, MAX_BYTES } = require('./files');

const PER_FILE = 1200; // characters
const TOTAL = 3600;
const NEAR = 4000; // what the model sees of this file anyway
const EXTENSIONS = ['', '.js', '.ts', '.tsx', '.jsx', '.mjs', '.cjs', '.py', '/index.js', '/index.ts', '/index.tsx', '/__init__.py'];
const DECLARES = /^\s*(?:export\s+)?(?:default\s+)?(?:pub(?:\([^)]*\))?\s+|public\s+|protected\s+|static\s+|abstract\s+|final\s+)*(?:async\s+)?(?:(?:function\*?|class|interface|type|enum|def|func|fn|struct|trait|impl|module)\s+\S|(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>))/;

const words = (text) => new Set(text.match(/[A-Za-z_$][\w$]{2,}/g) || []);

/** The files of the project that `text`, the content of `rel`, loads. */
function uses(text, rel) {
  const here = path.posix.dirname(rel);
  const out = [];
  for (const m of text.matchAll(/(?:\bfrom\s+|\brequire\(\s*|\bimport\(?\s*|#include\s+)["']([^"'\n]+)["']/g)) if (m[1][0] === '.' || m[0][0] === '#') out.push(path.posix.join(here, m[1]));
  if (/\.py$/.test(rel)) {
    for (const m of text.matchAll(/^[ \t]*(?:from[ \t]+(\.*)([\w.]*)[ \t]+import|import[ \t]+()([\w.]+))/gm)) {
      const dots = m[1] || '';
      const name = (m[2] || m[4] || '').replace(/\./g, '/');
      if (!name) continue;
      out.push(path.posix.join(here, ...Array(Math.max(0, dots.length - 1)).fill('..'), name));
      if (!dots) out.push(name);
    }
  }
  return [...new Set(out)];
}

/** What is being typed belongs to this: `git` in "git.sta" and in "git.status(ro", `open` in "open(fi". */
const focusOf = (before) => { const m = /([\w$]+)(?:\.[\w$]*)?(?:\([^()]*)?$/.exec(before.slice(before.lastIndexOf('\n') + 1)); return m ? m[1] : ''; };

/** The names a JavaScript file offers, as it lists them itself. */
const offers = (text) => { const m = /^module\.exports\s*=\s*\{[^{}]*\}/m.exec(text); return m ? `${m[0].replace(/\s+/g, ' ').slice(0, 900)}\n` : ''; };

/** The lines that declare something; those `known` mentions come first when there is too much. */
function outline(text, known, max = PER_FILE) {
  const lines = text.split(/\r?\n/);
  const found = [];
  lines.forEach((line, i) => {
    if (line.length > 240 || !DECLARES.test(line)) return;
    const about = i && /^\s*(?:\/\/|\/\*\*.*\*\/|#(?!include))/.test(lines[i - 1]) && lines[i - 1].length < 200 ? `${lines[i - 1]}\n` : '';
    found.push({ i, text: about + line.replace(/\s*\{?\s*$/, ''), hit: [...words(line)].some((w) => known.has(w)) });
  });
  let left = max;
  const kept = [...found].sort((a, b) => b.hit - a.hit || a.i - b.i).filter((f) => (left -= f.text.length + 1) >= 0);
  return kept.sort((a, b) => a.i - b.i).map((f) => f.text).join('\n');
}

/** The part of `text` that is most like what is being written, or null. */
function similar(text, near, size = 16) {
  if (near.size < 4) return null;
  const lines = text.split(/\r?\n/);
  let best = null;
  for (let at = 0; at < lines.length; at += size / 2) {
    const part = lines.slice(at, at + size).join('\n');
    const mine = words(part);
    let both = 0;
    for (const w of mine) if (near.has(w)) both++;
    const score = both / (mine.size + near.size - both || 1);
    if (score > 0.2 && (!best || score > best.score)) best = { score, text: part.trim().slice(0, PER_FILE) };
  }
  return best;
}

/** [{ path, text }], the most useful last, as that is nearest to the cursor. */
function related(root, rel, { before, after, recent = [] }, excluded = () => false) {
  const read = (name) => {
    try {
      const full = resolveInside(root, name);
      const st = fs.statSync(full);
      return st.isFile() && st.size <= MAX_BYTES && wanted(name) && !excluded(name) ? fs.readFileSync(full, 'utf8') : null;
    } catch { return null; }
  };
  const known = words(before.slice(-NEAR) + after.slice(0, 1000));
  const near = words(before.split('\n').slice(-12).join('\n'));
  const own = read(rel) || before + after;
  const out = [];
  const seen = new Set([rel]);
  let left = TOTAL;
  const add = (name, text) => { if (text && text.length <= left) { out.unshift({ path: name, text }); left -= text.length; } };
  if (own.length > NEAR) {
    const shown = before.slice(-NEAR) + after.slice(0, 1000);
    add(rel, outline(own, known).split('\n').filter((l) => !shown.includes(l)).join('\n'));
  }
  // The file that what is being typed comes from goes first, and gets the most room.
  const focus = focusOf(before);
  const from = focus && own.split('\n').find((l) => new RegExp(`\\b${focus.replace(/\$/g, '\\$')}\\b`).test(l) && uses(l, rel).length);
  const first = from ? uses(from, rel) : [];
  for (const target of [...first, ...uses(own, rel).slice(0, 30)]) {
    const name = EXTENSIONS.map((e) => target + e).find((n) => !seen.has(n) && read(n) !== null);
    if (!name) continue;
    seen.add(name);
    const text = read(name);
    add(name, offers(text) + outline(text, known, first.includes(target) ? 1800 : 500));
  }
  const like = recent.filter((name) => !seen.has(name)).slice(0, 6).map((name) => ({ name, best: similar(read(name) || '', near) })).filter((f) => f.best).sort((a, b) => b.best.score - a.best.score)[0];
  if (like) add(like.name, like.best.text);
  return out;
}

module.exports = { related, focusOf, outline, uses, similar };
