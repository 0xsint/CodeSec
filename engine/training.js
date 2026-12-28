'use strict';

/**
 * The user's own training data: files in ~/.codesec/training. The entries that fit a
 * request best are sent to the on-device model with it. The model's weights do not
 * change, so a new or edited file counts from the next request on.
 *
 * .jsonl / .json  one object per example: {prompt, response}, {instruction, input, output},
 *                 {messages: [...]} or {text}, optionally with "language"
 * .csv            the same names as column headings
 * .txt / .md      notes, a blank line between them
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const MAX_FILE = 20 * 1024 * 1024; // read again after each change, by the app itself
const MAX_ENTRY = 3000;
const TYPES = ['.jsonl', '.ndjson', '.json', '.csv', '.txt', '.md'];
const ASK = ['prompt', 'instruction', 'question', 'problem'];
const ANSWER = ['response', 'completion', 'output', 'answer', 'solution', 'code'];
const TEXT = ['text', 'lesson', 'description', 'content'];
const LANGS = { js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript', ts: 'typescript', tsx: 'typescript', py: 'python', python3: 'python', rb: 'ruby', cs: 'c#', csharp: 'c#', 'c++': 'cpp', cc: 'cpp', h: 'c', sh: 'bash', shell: 'bash', golang: 'go', kt: 'kotlin', rs: 'rust' };
const COMMON = new Set('the and for with that this are from you your want need please write create make using use should would like can will not into how what why when does have has code function'.split(' '));

const folder = () => process.env.CODESEC_TRAINING || path.join(os.homedir(), '.codesec', 'training');
const language = (raw) => { const l = String(raw || '').trim().toLowerCase(); return LANGS[l] || l; };
const words = (text) => new Set((String(text).toLowerCase().match(/[\p{L}\p{N}_]+/gu) || []).filter((w) => w.length > 2 && !COMMON.has(w)));

function pick(record, names) {
  for (const n of names) if (typeof record[n] === 'string' && record[n].trim()) return record[n].trim();
  return '';
}

/** { ask, answer, lang } for one record, or null when it has nothing usable. `ask` is '' for a plain note. */
function toEntry(record) {
  if (typeof record === 'string') return record.trim() ? { ask: '', answer: record.trim(), lang: '' } : null;
  if (!record || typeof record !== 'object') return null;
  const lang = language(record.language || record.lang);
  if (Array.isArray(record.messages)) {
    const said = (role) => record.messages.filter((m) => m && m.role === role && typeof m.content === 'string').map((m) => m.content.trim()).join('\n\n');
    return said('assistant') ? { ask: said('user'), answer: said('assistant'), lang } : null;
  }
  const answer = pick(record, ANSWER);
  const ask = [pick(record, ASK), answer ? pick(record, ['input']) : ''].filter(Boolean).join('\n');
  if (answer) return { ask, answer, lang };
  const text = pick(record, TEXT);
  return text ? { ask, answer: text, lang } : null;
}

function parseCsv(text) {
  const rows = [[]];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += c; i++; } else quoted = false;
    } else if (c === '"' && !cell) quoted = true;
    else if (c === ',') { rows[rows.length - 1].push(cell); cell = ''; }
    else if (c === '\n') { rows[rows.length - 1].push(cell); cell = ''; rows.push([]); }
    else if (c !== '\r') cell += c;
  }
  if (quoted) throw new Error('a quoted cell is never closed');
  rows[rows.length - 1].push(cell);
  const names = rows.shift().map((n) => n.trim().toLowerCase());
  return rows.filter((r) => r.some((v) => v)).map((r) => Object.fromEntries(names.map((n, i) => [n, r[i] || ''])));
}

/** The records in a file's text. Throws, saying where, when it cannot be read. */
function parse(name, text) {
  text = text.replace(/^\uFEFF/, '');
  const type = path.extname(name).toLowerCase();
  if (type === '.csv') return parseCsv(text);
  if (type === '.txt' || type === '.md') return text.split(/\r?\n\s*\r?\n/);
  if (type === '.json') {
    const data = JSON.parse(text);
    if (Array.isArray(data)) return data;
    return Array.isArray(data.rows) ? data.rows.map((r) => (r && r.row) || r) : [data];
  }
  return text.split('\n').flatMap((line, i) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; } catch { throw new Error(`line ${i + 1} is not valid JSON`); }
  });
}

const cache = new Map(); // file -> { stamp, entries, problem }
let storedText = ''; // user-typed training text, kept in memory
let storedEntries = [];

/** Replace the user-typed training text. */
function setStoredText(text) {
  storedText = text || '';
  storedEntries = parse('training-text.txt', storedText).map(toEntry).filter(Boolean).map(indexed); // like a .txt file
}

/** Return the user-typed training text. */
function getStoredText() {
  return storedText;
}

/** An entry with the words relevant() looks for. */
const indexed = (e) => ({ ...e, words: words(`${e.ask} ${e.answer.slice(0, MAX_ENTRY)}`), askWords: words(e.ask) });

function readFile(file) {
  const { size, mtimeMs } = fs.statSync(file);
  const stamp = `${size} ${mtimeMs}`;
  const known = cache.get(file);
  if (known && known.stamp === stamp) return known;
  const read = { stamp, entries: [], problem: '' };
  try {
    if (size > MAX_FILE) throw new Error('is larger than 20 MB');
    const records = parse(file, fs.readFileSync(file, 'utf8'));
    read.entries = records.map(toEntry).filter(Boolean).map(indexed);
    if (!read.entries.length) throw new Error('has no entries CodeSec understands');
  } catch (err) { read.problem = err.message; }
  cache.set(file, read);
  return read;
}

/** Everything in the folder: { folder, files: [{ name, entries, problem }], entries }. */
function load() {
  const dir = folder();
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => TYPES.includes(path.extname(n).toLowerCase()) && n !== 'README.txt').sort(); } catch { /* not made yet */ }
  const files = [];
  const entries = [];
  for (const name of names) {
    let read;
    try { read = readFile(path.join(dir, name)); } catch (err) { read = { entries: [], problem: err.message }; }
    files.push({ name, entries: read.entries.length, problem: read.problem });
    for (const e of read.entries) entries.push(e);
  }
  entries.push(...storedEntries);
  return { folder: dir, files, entries };
}

/** The entries that fit `request` best, as text for the model, at most maxChars long; '' if none do. */
function relevant(request, lang, maxChars = 6000) {
  const wanted = words(request);
  const { entries } = load();
  if (!wanted.size || !entries.length) return '';
  const seenIn = new Map(); // a word that few entries have says more
  for (const w of wanted) seenIn.set(w, entries.reduce((n, e) => n + e.words.has(w), 0));
  const target = language(lang);
  const ranked = entries.map((e) => {
    let score = 0;
    for (const w of wanted) if (e.words.has(w)) score += Math.log(1 + entries.length / seenIn.get(w)) * (e.askWords.has(w) ? 2 : 1);
    if (e.lang && target) score *= e.lang === target ? 1.5 : 0.5;
    return { e, score: score / Math.sqrt(8 + e.words.size) };
  }).filter((r) => r.score > 0).sort((a, b) => b.score - a.score);
  const out = [];
  let left = maxChars;
  for (const { e } of ranked) {
    if (out.length === 5) break;
    const answer = e.answer.length > MAX_ENTRY ? `${e.answer.slice(0, MAX_ENTRY)}\n... (truncated)` : e.answer;
    const text = e.ask ? `### Asked: ${e.ask.slice(0, 600)}\nAnswer: ${answer}` : `### Note\n${answer}`;
    if (text.length > left) continue;
    out.push(text);
    left -= text.length;
  }
  if (!out.length) return '';
  return ["# The user's own training data", 'Entries chosen by the user that may fit this request. Where one applies, follow it over your general knowledge.', ...out].join('\n\n');
}

const README = `Your own training data for CodeSec's on-device model.

Put files in this folder. CodeSec picks the entries that fit each question and
gives them to the model with it. Changes count from your next question on.

.jsonl  one example per line:
        {"prompt": "How do we query the database?", "response": "Use db.safe(sql, params).", "language": "javascript"}
.json   a list of the same objects
.csv    columns named prompt, response and (optional) language
.txt    notes, with a blank line between them
.md     the same as .txt

{"instruction", "input", "output"}, {"messages": [...]} and {"text"} work as well.
Files can be up to 20 MB each. This README is not used.
`;

/** Makes the folder, with a README, and returns its path. */
function prepare() {
  const dir = folder();
  fs.mkdirSync(dir, { recursive: true });
  try { fs.writeFileSync(path.join(dir, 'README.txt'), README, { flag: 'wx' }); } catch (err) { if (err.code !== 'EEXIST') throw err; }
  return dir;
}

module.exports = { folder, load, relevant, prepare, parse, toEntry, setStoredText, getStoredText };
