'use strict';
// Coding tasks, done by a model on this computer: a request makes files, and more messages change
// them. A task is kept in CodeSec's own data until the user deletes it, and nothing of it is in the
// project before the user puts it there. One task works at a time, as each needs the whole model.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { replaceFile } = require('./files');

const MAX_PROMPT = 8000;
const isKey = (key) => /^[0-9a-f]{16}$/.test(key);
const ended = (task) => ['done', 'failed', 'stopped'].includes(task.status);

/* ---------------- what the model is told, and what it says ---------------- */
const RULES = [
  'You write code for the user. Your answer is saved as files by a program, so its form matters.',
  'For each file that you make or change, write a line "### FILE: relative/path.ext", and below it one fenced code block with the complete file. Never shorten a file with "..." or "rest of the code".',
  'Make as few files as work. Leave out files that stay as they are. Write relative paths with their folder. The files must fit together: imports, names, ports.',
  'After the last file, say in one to three sentences what you made and how to run it. No other code blocks.',
  'Write secure code: no secrets in it, no shell commands or SQL built from text, checked input.',
].join('\n');
const ANSWER = 'You answer questions about code. Answer briefly and correctly, in Markdown. Do not make or change files.';

/** What does not fit is named but not shown; `shown` has the paths of the files the model sees whole. */
function messagesFor(task, room) {
  const now = task.turns.at(-1);
  const asks = now.mode === 'ask';
  const shown = new Set();
  let left = room - now.prompt.length - 1500;
  const parts = [];
  const low = now.prompt.toLowerCase();
  const named = (f) => low.includes(path.posix.basename(f.path).toLowerCase());
  for (const f of [...task.contents].sort((a, b) => named(b) - named(a) || a.code.length - b.code.length)) {
    if (f.code.length + f.path.length + 30 > left) continue;
    left -= f.code.length + f.path.length + 30;
    shown.add(f.path);
    const fence = '`'.repeat(Math.max(3, ...(f.code.match(/`+/g) || []).map((m) => m.length + 1)));
    parts.push(`### FILE: ${f.path}\n${fence}\n${f.code}\n${fence}`);
  }
  const hidden = task.contents.filter((f) => !shown.has(f.path)).map((f) => f.path);
  const before = [];
  for (const t of task.turns.slice(0, -1).reverse()) { // the newest first, as far as they fit
    const text = `User: ${t.prompt}\nYou: ${String(t.text || '').slice(0, 600) || '(files)'}`;
    if (text.length > Math.min(left, 3000)) break;
    left -= text.length;
    before.unshift(text);
  }
  const user = [
    before.length && `Earlier in this conversation:\n${before.join('\n')}`,
    parts.length && `The files as they are now:\n\n${parts.join('\n\n')}`,
    hidden.length && `These files exist too, but are too long to show. Do not write them: ${hidden.join(', ')}`,
    task.language && !asks && `Language: ${task.language}`,
    `${asks ? 'Question' : 'Request'}: ${now.prompt}`,
  ].filter(Boolean).join('\n\n');
  return { messages: [{ role: 'system', content: asks ? ANSWER : RULES }, { role: 'user', content: user }], shown };
}

const NAMES = { python: 'main.py', py: 'main.py', javascript: 'main.js', js: 'main.js', typescript: 'main.ts', ts: 'main.ts', html: 'index.html', css: 'style.css', c: 'main.c', cpp: 'main.cpp', 'c++': 'main.cpp', csharp: 'Program.cs', cs: 'Program.cs', java: 'Main.java', go: 'main.go', rust: 'main.rs', rs: 'main.rs', php: 'index.php', ruby: 'main.rb', rb: 'main.rb', sql: 'main.sql', lua: 'main.lua', kotlin: 'Main.kt', swift: 'main.swift', bash: 'main.sh', sh: 'main.sh', shell: 'main.sh', powershell: 'main.ps1', json: 'data.json', yaml: 'config.yaml', markdown: 'README.md', md: 'README.md' };
/** The file name in the line above a block, however the model wrote it, or ''. */
function nameIn(line) {
  const marked = /\bFILE(?:NAME)?\s*:\s*[*`"]*([^*`"]+)/i.exec(line);
  if (marked) return marked[1].trim();
  const bare = /^\s*(?:[#>*-]+\s*|\d+[.)]\s+)?[*`"]*([\w@.()[\]\\/ -]*\w\.\w{1,10}|(?:[\w./-]*\/)?(?:Dockerfile|Makefile|\.\w[\w.-]*))[*`"]*\s*:?\s*[*`]*\s*$/.exec(line);
  return bare && !/\s\w+\s/.test(bare[1]) ? bare[1].trim() : '';
}
/** A path that stays in the project, or ''. */
function safePath(name) {
  const p = path.posix.normalize(name.replace(/\\/g, '/').replace(/^(?:\.?\/)+/, ''));
  return !p || p === '.' || p.length > 200 || p.endsWith('/') || /[:*?"<>|\0-\x1f]/.test(p) || p.split('/').some((x) => x === '..' || /[. ]$/.test(x) || /^\.git$/i.test(x)) ? '' : p;
}
/**
 * What an answer holds: { files: [{ path, code }], text, cut, refused }. `text` is the answer without the
 * files, `cut` the name of a file that has no end, `refused` names that are no paths in a project.
 */
function parse(answer, { language = '', contents = [] } = {}) {
  const lines = String(answer).replace(/<think>[\s\S]*?(?:<\/think>|$)/g, '').replace(/\r\n/g, '\n').split('\n');
  const blocks = [];
  const text = [];
  for (let i = 0; i < lines.length; i++) {
    const open = /^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/.exec(lines[i]);
    if (!open) { text.push(lines[i]); continue; }
    let above = text.length - 1;
    while (above >= 0 && !text[above].trim()) above--;
    const name = above >= 0 ? nameIn(text[above]) : '';
    const code = [];
    let depth = 0; // a README has blocks of its own
    let closed = false;
    for (i++; i < lines.length; i++) {
      const line = lines[i].trim();
      const fence = /^(`{3,}|~{3,})(.*)$/.exec(line);
      if (fence && fence[1][0] === open[1][0] && fence[1].length >= open[1].length) {
        if (fence[2].trim()) depth++; else if (depth) depth--; else { closed = true; break; }
      }
      code.push(lines[i]);
    }
    if (name) text.splice(above);
    blocks.push({ name, lang: open[2].toLowerCase(), code: code.join('\n').replace(/\s+$/, ''), closed, raw: `${open[1]}${open[2]}\n${code.join('\n')}\n${open[1]}` });
    if (!name) text.push(`\0${blocks.length - 1}`);
  }
  const files = new Map();
  const refused = [];
  let cut = '';
  let named = blocks.filter((b) => b.name);
  if (!named.length) { // no names at all: the longest block that is not a command to type
    const shell = /^(?:bash|sh|shell|console|cmd|powershell|text|txt|plaintext)$/;
    const best = blocks.filter((b) => b.code && (!shell.test(b.lang) || shell.test(language.toLowerCase()))).sort((a, b) => b.code.length - a.code.length)[0];
    if (best) {
      const usual = NAMES[best.lang] || NAMES[language.toLowerCase()] || 'main.txt';
      best.name = contents.length === 1 && (!best.lang || path.posix.extname(contents[0].path) === path.posix.extname(usual)) ? contents[0].path : usual;
      named = [best];
    }
  }
  for (const b of named) {
    const p = safePath(b.name);
    if (!b.closed) { cut = b.name; continue; }
    if (!p) { refused.push(b.name); continue; }
    if (b.code) files.set(p, `${b.code}\n`);
  }
  const rest = text.map((l) => { const m = /^\0(\d+)$/.exec(l); if (!m) return l; const b = blocks[m[1]]; return b.name ? '' : b.raw; }).join('\n').replace(/\n{3,}/g, '\n\n').trim();
  return { files: [...files].map(([p, code]) => ({ path: p, code })), text: rest, cut, refused };
}

/* ---------------- the tasks ---------------- */
/**
 * ask(messages, { model, signal, onText(all so far) }) => { text, cut }: one answer of a model here.
 * scan(files) => what CodeSec's scanner says of them. room(): characters a question may have.
 * onEvent({ type: 'task' | 'text' | 'step', key, … }).
 */
function createTasks({ dir, ask, scan, room = () => 24000, onEvent = () => {} }) {
  const live = new Map(); // key -> { task, abort } of those that wait or work in this window
  let line = Promise.resolve();
  const fileOf = (key) => { if (!isKey(key)) throw new Error('That is not a valid task.'); return path.join(dir, `${key}.json`); };
  const save = (task) => { fs.mkdirSync(dir, { recursive: true }); replaceFile(fileOf(task.id), JSON.stringify(task)); };
  const elsewhere = (pid) => { if (!pid || pid === process.pid) return false; try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; } };

  function get(key) {
    const file = fileOf(key);
    if (live.has(key)) return live.get(key).task;
    let task;
    try { task = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new Error('This task does not exist any more.'); }
    if (!ended(task) && !elsewhere(task.pid)) { // CodeSec was closed while it worked
      task.status = 'stopped';
      task.turns.at(-1).status = 'stopped';
    }
    return task;
  }

  async function work(key) {
    const { task, abort } = live.get(key);
    const turn = task.turns.at(-1);
    const { signal } = abort;
    const tell = (e) => { try { onEvent({ key, ...e }); } catch { /* nobody is looking */ } };
    const finish = (status) => { task.status = turn.status = status; };
    try {
      signal.throwIfAborted();
      finish('running');
      save(task);
      tell({ type: 'task', task });
      tell({ type: 'step', step: 'the model is starting…' });
      const { messages, shown } = messagesFor(task, room(task.model));
      let first = true;
      const answer = await ask(messages, { model: task.model, signal, onText(text) { if (signal.aborted) return; if (first) { first = false; tell({ type: 'step', step: turn.mode === 'ask' ? 'answering…' : 'writing…' }); } turn.text = text; tell({ type: 'text', text }); } });
      signal.throwIfAborted();
      if (turn.mode === 'ask') { turn.text = `${answer.text}${answer.cut ? '\n\n(Cut off: the answer reached the length limit.)' : ''}`; finish('done'); return; }
      const got = parse(answer.text, task);
      const notes = [];
      if (got.cut || answer.cut) notes.push(`The answer reached the length limit${got.cut ? `, so ${got.cut} is not finished and was left out` : ''}. Ask for less at once, or for one file at a time.`);
      if (got.refused.length) notes.push(`Left out, because it is no path in a project: ${got.refused.join(', ')}`);
      const had = new Map(task.contents.map((f) => [f.path, f]));
      const blind = got.files.filter((f) => had.has(f.path) && !shown.has(f.path));
      if (blind.length) notes.push(`${blind.map((f) => f.path).join(', ')} stayed as it was: it is too long for the model to see, so it would have lost what is in it.`);
      const changed = got.files.filter((f) => !blind.includes(f) && (!had.has(f.path) || had.get(f.path).code !== f.code));
      for (const f of changed) had.set(f.path, f);
      task.contents = [...had.values()].sort((a, b) => (a.path < b.path ? -1 : 1));
      turn.changes = changed.map((f) => ({ path: f.path }));
      if (!changed.length && !notes.length) notes.push('No file was changed.');
      turn.text = [got.text, ...notes.map((n) => `*${n}*`)].filter(Boolean).join('\n\n');
      if (changed.length) turn.gate = scan(task.contents);
      finish(!changed.length && (got.cut || answer.cut) ? 'failed' : 'done');
    } catch (err) {
      if (signal.aborted) finish('stopped');
      else { finish('failed'); turn.text = `${turn.text ? `${turn.text}\n\n` : ''}*${err.message}*`; }
    } finally {
      live.delete(key);
      if (!abort.gone) { try { save(task); } catch (err) { turn.text += `\n\n*This task could not be saved: ${err.message}*`; } }
      tell({ type: 'task', task });
    }
  }

  function add(task, { prompt, mode }) {
    const text = String(prompt || '').trim();
    if (!text) throw new Error('Say what it should do.');
    if (text.length > MAX_PROMPT) throw new Error(`That is too long. Up to ${MAX_PROMPT} characters fit.`);
    if (!task.model) throw new Error('Choose a model first. You can download one in the list.');
    Object.assign(task, { status: 'queued', pid: process.pid });
    task.turns.push({ prompt: text, mode: mode === 'ask' ? 'ask' : 'code', status: 'queued', text: '', changes: [] });
    save(task);
    live.set(task.id, { task, abort: new AbortController() });
    line = line.then(() => work(task.id)).catch(() => { /* told in the task */ });
    return { id: task.id };
  }
  function idle(key) {
    const task = get(key);
    if (!ended(task)) throw new Error('This task is still working.');
    return task;
  }

  return {
    get,
    /** The newest first, without what is in them. */
    list() {
      let names = [];
      try { names = fs.readdirSync(dir); } catch { /* none yet */ }
      const all = [];
      for (const n of names) {
        const key = n.replace(/\.json$/, '');
        if (!n.endsWith('.json') || !isKey(key)) continue;
        try { const { id, title, created, status, model } = get(key); all.push({ id, title, created, status, model }); } catch { /* damaged or just deleted */ }
      }
      return all.sort((a, b) => b.created - a.created);
    },
    start({ prompt, model, mode, language }) {
      const title = String(prompt || '').trim().split('\n')[0];
      return add({ id: crypto.randomBytes(8).toString('hex'), title: title.length > 70 ? `${title.slice(0, 69)}…` : title, created: Date.now() / 1000, model: String(model || ''), language: String(language || '').slice(0, 30), turns: [], contents: [] }, { prompt, mode });
    },
    message(key, { prompt, model, mode }) { const task = idle(key); if (model) task.model = String(model); return add(task, { prompt, mode }); },
    /** Has it fix what the scanner found in the files. */
    fix(key, model) {
      const task = idle(key);
      const found = scan(task.contents).findings;
      if (!found.length) throw new Error('Nothing was found that needs a fix.');
      if (model) task.model = String(model);
      return add(task, { mode: 'code', prompt: `Fix these security problems, and change nothing else:\n${found.slice(0, 20).map((f) => `- ${f.path}, line ${f.line + 1}: ${f.title}. ${f.advice}`).join('\n')}`.slice(0, MAX_PROMPT) });
    },
    stop(key) {
      const at = live.get(key);
      if (at) at.abort.abort(); else if (!ended(get(key))) throw new Error('This task works in another CodeSec window. Stop it there.');
    },
    remove(key) {
      const file = fileOf(key);
      const at = live.get(key);
      if (at) { at.abort.gone = true; at.abort.abort(); } else if (fs.existsSync(file) && !ended(get(key))) throw new Error('This task works in another CodeSec window. Stop it there.');
      fs.rmSync(file, { force: true });
    },
    stopAll() { for (const { abort } of live.values()) abort.abort(); },
    /** When everything that was asked for has ended. For tests. */
    settled: () => line,
  };
}

module.exports = { createTasks, parse, messagesFor, safePath };
