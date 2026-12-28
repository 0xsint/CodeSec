'use strict';
// What Vix (vix.js) is shown of a file or a project. Her model can hold only a small part of it at once,
// so all of it is searched here and she gets the parts that fit the question, with their line numbers.
const fs = require('fs');
const path = require('path');

const MAX_FILE = 2 * 1024 * 1024;
const PROJECT_LARGE = 8 * 1024 * 1024; // how much of a project's large files is searched for one question
const USUAL = 200000; // files up to this size are always searched
const LINES = 40; // the size of one part
const CHARS = 1600;
const SKIP_DIRS = new Set(['__pycache__', '.git', '.venv', 'venv', 'node_modules', 'dist', 'build', 'target', 'vendor', '.next', '.idea', '.vs', 'bin', 'obj']);
const SECRET = /^(\.env.*|.*\.(pem|key|pfx|p12|kdbx)|id_(rsa|dsa|ecdsa|ed25519).*|credentials.*|secrets?\..*|\.npmrc|\.netrc|\.pypirc)$/i;
const NOISE = /(\.min\.(js|css)|\.map|\.lock|-lock\.json|\.svg)$/i;
const COMMON = new Set(('the and for you can this that with what how does make please add fix file code from into not are was use '
  + 'should would could have has why when where all any get set new').split(' '));
const DEFINES = /^\s*(?:(?:export|default|public|private|protected|static|async|pub|abstract|final)\s+)*(?:def|class|function|func|fn|interface|struct|enum|trait|impl|module|namespace|type|sub|CREATE\s+TABLE)\b[^\n]{0,90}|^#{1,4}\s[^\n]{1,90}/i;

/** Lowercase words, also the parts of camelCase and snake_case names. */
function words(text) {
  const found = [...(text.match(/[A-Za-z][a-z]+|[A-Z]{2,}/g) || []), ...(text.match(/[\p{L}\p{N}_]{3,}/gu) || [])];
  return found.map((w) => w.toLowerCase()).filter((w) => w.length > 2 && !COMMON.has(w));
}

/** Whether a file probably holds passwords or keys, by its name. */
const isSecret = (full) => SECRET.test(path.basename(full));

/** The text of a file, or null if it is too big, not text, or probably holds secrets. */
function readText(full, max = MAX_FILE) {
  try {
    if (SECRET.test(path.basename(full)) || fs.statSync(full).size > max) return null;
    const data = fs.readFileSync(full);
    return data.subarray(0, 4096).includes(0) ? null : data.toString('utf8').replace(/\r\n/g, '\n');
  } catch { return null; }
}

/** { first, last, text } of each part. A very long line is cut into several. */
function split(body) {
  const parts = [];
  const lines = body.split('\n');
  let held = [];
  let size = 0;
  let first = 1;
  lines.forEach((line, i) => {
    const n = i + 1;
    if (held.length && (held.length >= LINES || size + line.length > CHARS)) {
      parts.push({ first, last: n - 1, text: held.join('\n') });
      held = []; size = 0; first = n;
    }
    for (; line.length > CHARS; line = line.slice(CHARS)) parts.push({ first: n, last: n, text: line.slice(0, CHARS) });
    held.push(line);
    size += line.length + 1;
  });
  parts.push({ first, last: lines.length, text: held.join('\n') });
  return parts;
}

/** Gives every part a score: how well it fits the question. Rare words count for more. */
function rate(parts, question) {
  const ask = new Set(words(question));
  const seen = new Map();
  for (const p of parts) {
    p.bag = new Map();
    for (const w of words(p.text)) if (ask.has(w)) { p.bag.set(w, (p.bag.get(w) || 0) + 1); seen.set(w, (seen.get(w) || 0) + 1); }
  }
  const rare = (w) => Math.log(1 + parts.length / seen.get(w));
  for (const p of parts) {
    p.score = 0;
    for (const [w, n] of p.bag) p.score += rare(w) * Math.sqrt(Math.min(n, 3));
    // Where something is defined matters more than where it is used.
    if (p.bag.size) for (const line of p.text.split('\n')) if (DEFINES.test(line)) for (const w of new Set(words(line))) if (p.bag.has(w)) p.score += 2 * rare(w);
  }
  return ask;
}

/** The parts of one file that fit the question best, in the order of the file. */
function pick(body, question, room) {
  const parts = split(body);
  rate(parts, question);
  const asked = [...question.matchAll(/\blines?\s+(\d{1,7})/gi)].map((m) => Number(m[1]));
  for (const p of parts) if (asked.some((n) => p.first <= n && n <= p.last)) p.score += 1000;
  const top = parts.reduce((a, p) => Math.max(a, p.score), 0);
  // Common words match nearly everywhere; parts with no more than those would only distract her.
  const best = parts.map((_p, i) => i).filter((i) => parts[i].score > top * 0.3).sort((a, b) => parts[b].score - parts[a].score);
  // What comes right after a good part often belongs to it, and what a file starts with explains it.
  const near = best.slice(0, 2).flatMap((i) => [i, i + 1]).filter((i) => i < parts.length);
  const order = new Set(best.length ? [...near, 0, ...best] : [0, parts.length - 1, ...parts.keys()]);
  const chosen = [];
  for (const i of order) {
    room -= parts[i].text.length + 40;
    if (room < 0) break;
    chosen.push(i);
  }
  return chosen.sort((a, b) => a - b).map((i) => parts[i]);
}

/** The lines that define something, those that fit the question kept first. */
function outline(body, question, room) {
  const ask = new Set(words(question));
  const found = [];
  body.split('\n').forEach((line, i) => {
    if (DEFINES.test(line.slice(0, 300))) { const text = line.trim().slice(0, 100); found.push({ n: i + 1, text, hits: words(text).filter((w) => ask.has(w)).length }); }
  });
  const kept = [];
  for (const f of found.sort((a, b) => b.hits - a.hits || a.n - b.n)) { room -= f.text.length + 9; if (room < 0) break; kept.push(f); }
  return kept.sort((a, b) => a.n - b.n).map((f) => `${f.n}: ${f.text}`).join('\n');
}

/** "1-40, 380-460" for the lines of the parts. */
function spans(parts) {
  const out = [];
  for (const { first, last } of parts) {
    const before = out[out.length - 1];
    if (before && first <= before[1] + 1) before[1] = Math.max(last, before[1]); else out.push([first, last]);
  }
  return out.map(([a, b]) => (a === b ? `${a}` : `${a}-${b}`)).join(', ');
}

/** What she is given of a file, and a note for the user if that is not all of it (else null). */
function describe(name, body, question, room) {
  if (body.length <= room) return { text: `File ${name}:\n\`\`\`\n${body.trimEnd()}\n\`\`\``, note: null };
  const count = body.split('\n').length;
  const listing = outline(body, question, room / 8);
  const parts = pick(body, question, room - listing.length - 300);
  return {
    text: [
      `File ${name} has ${count} lines, too many to show. These are the parts that fit the request best; the rest is left out.`,
      ...(listing ? [`Some of what it defines, by line:\n${listing}`] : []),
      ...parts.map((p) => `${name}, lines ${p.first} to ${p.last}:\n\`\`\`\n${p.text.trimEnd()}\n\`\`\``),
    ].join('\n\n'),
    note: `${name} is long (${count} lines), so Vix searched it and read the parts that fit your question: lines ${spans(parts)}.`,
  };
}

/** Relative paths of the project's files, without secrets (added to `secret`) and without following links. */
function projectFiles(root, limit = 3000, secret = []) {
  const out = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(path.join(root, dir), { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.isDirectory() - b.isDirectory() || (a.name < b.name ? -1 : 1));
    for (const e of entries) {
      if (out.length >= limit) return;
      const rel = dir ? `${dir}/${e.name}` : e.name;
      if (e.isDirectory()) { if (!SKIP_DIRS.has(e.name)) walk(rel); } else if (e.isFile()) (SECRET.test(e.name) ? secret : out).push(rel);
    }
  };
  walk('');
  return out;
}

/** A list of the project's files, and the parts of them that fit the question best. */
async function project(root, question, room) {
  const names = projectFiles(root);
  if (!names.length) return '';
  const listing = `${names.slice(0, 70).join('\n')}${names.length > 70 ? `\n(and ${names.length - 70} more)` : ''}`.slice(0, room / 3);
  const out = [`Project ${path.basename(root)} has these files:\n${listing}`];
  const parts = [];
  let large = PROJECT_LARGE;
  let since = Date.now();
  for (const name of names.slice(0, 1500)) {
    if (NOISE.test(name)) continue;
    const full = path.join(root, name);
    let size;
    try { size = fs.statSync(full).size; } catch { continue; }
    if (size > USUAL) { if (size > large) continue; large -= size; }
    const body = readText(full);
    if (body) for (const p of split(body)) parts.push({ ...p, name });
    if (Date.now() - since > 30) { await new Promise((r) => setImmediate(r)); since = Date.now(); } // the windows are served by this process too
  }
  const ask = rate(parts, question);
  const low = question.toLowerCase();
  for (const p of parts) {
    p.score += 2.5 * new Set(words(p.name).filter((w) => ask.has(w))).size;
    if (low.includes(path.posix.basename(p.name).toLowerCase())) p.score += 30 - Math.min(29, p.first / LINES);
    if (p.first === 1 && /^readme/i.test(p.name)) p.score += 1.5; // a useful introduction when nothing else matches
  }
  let left = room - out[0].length;
  for (const p of parts.sort((a, b) => b.score - a.score).slice(0, 6)) {
    if (p.score <= 0 || left < 300) break;
    out.push(`From ${p.name}, starting at line ${p.first}:\n\`\`\`\n${p.text.slice(0, left)}\n\`\`\``);
    left -= p.text.length;
  }
  return out.join('\n\n');
}

module.exports = { describe, project, projectFiles, readText, isSecret, words, SKIP_DIRS, MAX_FILE };
