'use strict';
// Somebody else's shared project (collab.js), opened in this CodeSec. Its files are copied into a
// folder here, so that the whole editor works on them, and both sides are kept the same: what
// changes there is written here, what is saved here is sent there, and open files are typed in
// together. To the host this is a guest like one in a browser, with the same rights.
//
// The host is not trusted: what it names a file decides nothing about where one is written
// (safeRel), and it never gets anything but files of this folder. Kept free of Electron.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { SKIP, MAX_BYTES } = require('./files');
const { apply } = require('./ui/live-ot');

const MAX_FILES = 5000;
const MAX_TOTAL = 500 * 1024 * 1024;
const MAX_NEW = 50; // new files sent at once; more are the output of some program
const AT_ONCE = 6;
const SAVE_MS = 10000;
const GONE_MS = 60000; // a host that cannot be reached for this long has stopped sharing

const hash = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(\..*)?$/i;

/** A path from the host if it names a file inside the project on every system, and not one Git runs programs from. */
function safeRel(rel) {
  if (typeof rel !== 'string' || !rel || rel.length > 400) return null;
  for (const part of rel.split('/')) {
    if (!part || part === '.' || part === '..' || /[\\:*?"<>|\x00-\x1f]/.test(part) || /[. ]$/.test(part) || RESERVED.test(part)) return null;
    if (/^(\.git|git~\d+)$/i.test(part.replace(/[\u200c-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, ''))) return null;
  }
  return rel;
}

/**
 * link: the share's address, http(s)://host/?token=…  name: what the host sees.
 * dir: a folder of its own for the copy. onLive(msg): for the editor, as from collab.js; besides those
 * { type: 'offline' }, { type: 'online' }, and { type: 'save', path, text }, which asks the editor to save there.
 * onState({ text, waiting }), onMode(readOnly), onProblem(text), onEnded(why).
 */
function createJoined({ link, name, dir, onState = () => {}, onLive = () => {}, onMode = () => {}, onProblem = () => {}, onEnded = () => {}, retryMs = 1500, goneMs = GONE_MS }) {
  const at = new URL(link);
  const token = at.searchParams.get('token');
  const stop = new AbortController();
  const known = new Map();    // path -> hash of what both sides had last
  const versions = new Map(); // path -> the host's version of it that was looked at
  const live = new Map();     // path -> { text, rev, dirty, reloads } for files open in the editor and tied to the host's
  const asked = new Map();    // path -> reloads, for those it opened, tied or not
  const saving = new Map();   // path -> { had, done } until the host answered
  let guest = '';
  let root = null;
  let ws = null;
  let opened = false;
  let ended = false;
  let readOnly = true;
  let watcher = null;
  let lostAt = 0;
  let retry = null;

  const full = (rel) => path.join(root, ...rel.split('/'));
  /** What is there, or null. Never follows a link out of the folder. */
  function here(rel) {
    try { const f = full(rel); return fs.lstatSync(f).isFile() && inside(f) ? fs.readFileSync(f) : null; } catch { return null; }
  }
  function inside(f) {
    const back = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(f));
    return !back.startsWith('..') && !path.isAbsolute(back);
  }
  function put(rel, bytes) {
    const f = full(rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    if (path.dirname(f) !== root && !inside(path.dirname(f))) throw new Error('outside the folder');
    known.set(rel, hash(bytes)); // first, so that the watcher finds nothing new
    try { if (fs.lstatSync(f).isSymbolicLink()) fs.unlinkSync(f); } catch { /* new */ }
    fs.writeFileSync(f, bytes);
  }

  async function ask(what, { method = 'GET', body, params = {}, raw } = {}) {
    const url = new URL(`/api/${what}`, at.origin);
    for (const [k, v] of Object.entries({ ...params, token, ...(guest && { guest }) })) url.searchParams.set(k, v);
    let r;
    try { r = await fetch(url, { method, body, redirect: 'error', signal: AbortSignal.any([stop.signal, AbortSignal.timeout(60000)]) }); } catch (err) {
      if (stop.signal.aborted) throw new Error('Stopped.');
      throw Object.assign(new Error(`${at.host} cannot be reached. The share may have ended.`), { away: true });
    }
    const limit = raw ? MAX_BYTES : 16 * 1024 * 1024;
    const parts = [];
    let size = 0;
    for await (const part of r.body || []) { size += part.length; if (size > limit) throw new Error('The answer was too large.'); parts.push(part); }
    const bytes = Buffer.concat(parts);
    if (r.ok && raw) return bytes;
    let answer = null;
    try { answer = JSON.parse(bytes.toString('utf8')); } catch { /* a proxy's own page */ }
    if (r.ok && answer) return answer;
    throw Object.assign(new Error((answer && String(answer.error || '').slice(0, 200)) || `${at.host} answered ${r.status}.`), { status: r.status, away: !answer });
  }

  const pause = (ms) => new Promise((resolve) => { const t = setTimeout(resolve, ms); stop.signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });

  /** Asks to come in, and waits for the host's answer. */
  async function comeIn() {
    let failed = 0;
    for (;;) {
      let r;
      try { r = await ask('join', { method: 'POST', params: { name } }); failed = 0; } catch (err) {
        if (!guest || !err.away || ++failed > 5) throw err.status === 401 ? new Error('This link is no longer valid. Ask for a new one.') : err;
        r = {};
      }
      if (typeof r.guest === 'string') guest = r.guest;
      if (r.state === 'in') return;
      if (r.state === 'out') throw new Error('The host did not let you in.');
      if (r.state === 'name') throw new Error('Enter a name first. The host sees it.');
      onState({ waiting: true, text: r.state === 'full' ? 'Several people are waiting to join. Trying again…' : 'Waiting for the host to let you in…' });
      await pause(2000);
      if (stop.signal.aborted) throw new Error('Stopped.');
    }
  }

  /* ---- one thing at a time, so that a late answer never overtakes a newer one ---- */
  let line = Promise.resolve();
  const next = (what) => { line = line.then(() => (ended ? undefined : what())).catch((err) => { if (!ended && !err.away) onProblem(err.message); }); return line; };

  /** The host's files: { path, v, size }, without those that cannot be here. */
  async function listThere() {
    const { tree } = await ask('tree');
    const files = [];
    const taken = new Set();
    let odd = 0;
    (function walk(node, depth) {
      for (const c of Array.isArray(node && node.children) ? node.children : []) {
        if (!c || c.secret) continue;
        if (c.type === 'dir') { if (depth < 100) walk(c, depth + 1); continue; }
        if (typeof c.v !== 'string') throw new Error('The host has an older CodeSec, whose projects only open in the browser. Both need 0.3.1 or later.');
        const lower = String(c.path).toLowerCase();
        if (!safeRel(c.path) || taken.has(lower) || files.length >= MAX_FILES) { odd++; continue; }
        taken.add(lower); // "a.js" and "A.js" are one file on Windows
        files.push({ path: c.path, v: c.v, size: Number(c.size) || 0 });
      }
    }(tree, 0));
    return { name: tree && tree.name, files, odd };
  }

  /** Fetches one file, unless what is here has not been sent yet. */
  async function pull({ path: rel, v, size }) {
    if (live.has(rel)) return true; // its text comes over the live connection
    if (size > MAX_BYTES) { versions.set(rel, v); return false; }
    let bytes;
    try { bytes = await ask('file', { params: { path: rel, raw: '1' }, raw: true }); } catch (err) {
      if (err.away || stop.signal.aborted) throw err;
      versions.set(rel, v); // for example a link out of the project
      return false;
    }
    if (live.has(rel)) return true;
    const mine = here(rel);
    if (mine && hash(mine) !== known.get(rel) && !mine.equals(bytes)) return true; // changed here too; push() sorts it out
    versions.set(rel, v);
    if (mine && mine.equals(bytes)) known.set(rel, hash(bytes)); else put(rel, bytes);
    return true;
  }

  async function syncAll(progress) {
    const there = await listThere();
    if (!root) {
      const folder = String(there.name || '').replace(/[^\p{L}\p{N} ._-]/gu, '_').slice(0, 60);
      root = path.join(dir, safeRel(folder) && !SKIP.has(folder) ? folder : 'shared project');
      fs.mkdirSync(root, { recursive: true });
      root = fs.realpathSync.native(root);
    }
    const paths = new Set(there.files.map((f) => f.path));
    for (const [rel, had] of [...known]) {
      if (paths.has(rel)) continue;
      const mine = here(rel);
      known.delete(rel);
      versions.delete(rel);
      if (mine && hash(mine) === had) fs.rmSync(full(rel), { force: true }); // deleted there
    }
    const todo = there.files.filter((f) => versions.get(f.path) !== f.v);
    let total = 0;
    const wanted = todo.filter((f) => f.size > MAX_BYTES || (total += f.size) <= MAX_TOTAL);
    let left = there.odd + todo.length - wanted.length;
    let done = 0;
    let i = 0;
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      while (i < wanted.length) { if (!await pull(wanted[i++])) left++; if (progress) progress(++done, wanted.length); }
    }));
    return left;
  }

  /** Writes the shared text of an open file here, once the host has it on disk. */
  function settle(rel) {
    const doc = live.get(rel);
    if (!doc || doc.dirty) return;
    const mine = here(rel);
    const before = mine ? mine.toString('utf8') : '';
    if (mine && hash(mine) !== known.get(rel)) return; // on its way there
    const text = (before.startsWith('\ufeff') ? '\ufeff' : '') + (before.includes('\r\n') ? doc.text.replace(/\n/g, '\r\n') : doc.text);
    if (before !== text || !mine) put(rel, Buffer.from(text));
    onLive({ type: 'saved', path: rel, dirty: false });
  }

  /** Something here is no longer what both sides had. Sends it, or puts back what may not change. */
  async function push(rel) {
    const mine = here(rel);
    if (!mine) {
      if (!known.has(rel)) return;
      onProblem(`${rel}: only the host can delete or rename files of a shared project, so it was put back.`);
      const doc = live.get(rel);
      versions.delete(rel);
      known.delete(rel);
      if (doc) { doc.dirty = false; settle(rel); } else await pull({ path: rel, v: '' });
      return;
    }
    if (known.get(rel) === hash(mine)) return;
    const had = known.get(rel);
    if (readOnly) {
      if (!had) return; // a file of one's own, such as the output of a program
      onProblem(`${rel}: this share is read-only for you, so your change was undone.`);
      known.set(rel, hash(mine));
      versions.delete(rel);
      if (live.has(rel)) { live.get(rel).dirty = false; settle(rel); } else await pull({ path: rel, v: '' });
      return;
    }
    if (mine.length > MAX_BYTES) { onProblem(`${rel} is larger than 2 MB, so it was not sent to the host.`); return; }
    const doc = live.get(rel);
    if (doc && doc.reloads) {
      // The editor's typing may still be on its way, so it says when to save.
      known.set(rel, hash(mine));
      await new Promise((resolve) => {
        const timer = setTimeout(() => { onProblem(`${rel}: the host has not confirmed that it saved this.`); saving.get(rel).done(); }, SAVE_MS);
        saving.set(rel, { had, done: () => { clearTimeout(timer); saving.delete(rel); resolve(); } });
        onLive({ type: 'save', path: rel, text: mine.toString('utf8').replace(/^\ufeff/, '').replace(/\r\n?/g, '\n') });
      });
      return;
    }
    if (had) {
      const there = await ask('file', { params: { path: rel, raw: '1' }, raw: true }).catch((err) => { if (err.away) throw err; return null; });
      if (there && hash(there) !== had && !there.equals(mine)) {
        known.set(rel, hash(there));
        onProblem(`${rel} changed at the host and here, so yours was not sent. Save it again to replace the host's.`);
        return;
      }
    }
    try {
      await ask('file', { method: 'POST', body: mine, params: { path: rel, ...(!had && { create: '1' }) } });
      known.set(rel, hash(mine));
    } catch (err) {
      if (err.away) throw err;
      onProblem(`${rel} was not sent to the host: ${err.message}`);
      if (had) known.set(rel, hash(mine)); // once is enough to say so
      return;
    }
    if (!had && asked.has(rel)) tell({ type: 'open', path: rel, rev: null }); // now there is something to open
  }

  /** The answer will not come: what was being saved counts as not sent yet. */
  function unsaid(rel) {
    const { had, done } = saving.get(rel);
    if (had) known.set(rel, had); else known.delete(rel);
    done();
  }

  /* ---- what changes here ---- */
  const touched = new Set();
  let flushTimer = null;
  function flush() {
    flushTimer = null;
    if (!ws || ws.readyState !== 1) return; // sent once the host is back
    const all = [...touched];
    touched.clear();
    const fresh = all.filter((rel) => !known.has(rel));
    if (fresh.length > MAX_NEW && !readOnly) onProblem(`${fresh.length} new files appeared at once, so they were kept here and not sent to the host.`);
    for (const rel of all) if (known.has(rel) || fresh.length <= MAX_NEW) next(() => push(rel));
  }
  function touch(rel) {
    if (!safeRel(rel) || rel.split('/').some((part) => SKIP.has(part))) return;
    touched.add(rel);
    if (!flushTimer) flushTimer = setTimeout(flush, 250); // one save causes several events
  }
  function watch() {
    watcher = fs.watch(root, { recursive: true }, (_event, file) => { if (file) touch(String(file).split(path.sep).join('/')); });
    watcher.on('error', () => { if (!ended) onProblem('The copy of the shared project can no longer be watched, so changes are not sent. Join again.'); });
  }

  /* ---- the live connection ---- */
  const tell = (msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  let syncSoon = null;
  const syncLater = () => { if (!syncSoon) syncSoon = setTimeout(() => { syncSoon = null; if (opened) next(() => syncAll()); }, 300); };

  function receive(msg) {
    if (msg.type === 'change') { syncLater(); return; }
    if (msg.type === 'hello' || msg.type === 'mode') { readOnly = msg.readOnly !== false; onMode(readOnly); return; }
    if (msg.type === 'removed') { end('The host ended your visit.'); return; }
    if (msg.type === 'ended') { end('The host stopped sharing.'); return; }
    if (msg.type === 'people') { onLive(msg); return; }
    const rel = msg.path;
    if (!asked.has(rel) || !['doc', 'ops', 'saved', 'error', 'cursor'].includes(msg.type)) return;
    if (msg.type === 'doc') live.set(rel, { text: String(msg.text), rev: msg.rev, dirty: !!msg.dirty, reloads: asked.get(rel) });
    const doc = live.get(rel);
    if (msg.type === 'ops' && doc) {
      for (const h of msg.ops) if (h.rev > doc.rev) { doc.text = apply(doc.text, h.op); doc.rev = h.rev; }
      doc.dirty = !!msg.dirty;
    }
    if (msg.type === 'saved' && doc) doc.dirty = false;
    if (msg.type === 'error' && !doc && !known.has(rel)) return; // a file that is only here
    onLive(msg);
    if (msg.type === 'saved' || msg.type === 'error') { const s = saving.get(rel); if (s) s.done(); }
    if (msg.type !== 'cursor' && msg.type !== 'error') settle(rel);
  }

  function connect() {
    return new Promise((resolve, reject) => {
      const url = new URL('/ws', at.origin);
      url.protocol = at.protocol === 'https:' ? 'wss:' : 'ws:';
      url.searchParams.set('token', token);
      url.searchParams.set('guest', guest);
      const mine = new WebSocket(url);
      const timer = setTimeout(() => mine.close(), 20000);
      mine.onopen = () => { clearTimeout(timer); if (ended) { mine.close(); return; } ws = mine; lostAt = 0; resolve(); };
      mine.onmessage = (e) => {
        if (ended) return;
        let msg;
        try { msg = JSON.parse(e.data); } catch { return; }
        try { if (msg) receive(msg); } catch (err) { onProblem(`The host sent something odd: ${err.message}`); }
      };
      mine.onerror = () => { /* 'close' follows */ };
      mine.onclose = () => {
        clearTimeout(timer);
        reject(Object.assign(new Error(`The connection to ${at.host} failed.`), { away: true }));
        if (ws !== mine) return;
        ws = null;
        if (ended) return;
        lostAt = Date.now();
        for (const rel of [...saving.keys()]) unsaid(rel);
        onLive({ type: 'offline' });
        onProblem(`The connection to ${at.host} was lost. Trying again…`);
        retry = setTimeout(again, retryMs);
      };
    });
  }
  async function again() {
    if (ended) return;
    try {
      const r = await ask('join', { method: 'POST', params: { name } });
      if (r.state === 'out') { end('The host ended your visit.'); return; }
      if (r.state !== 'in') { guest = r.guest || guest; throw new Error('waiting'); }
      await connect();
      if (ended) return;
      onProblem(`Connected to ${at.host} again.`);
      onLive({ type: 'online' });
      for (const [rel, had] of known) { const mine = here(rel); if (!mine || hash(mine) !== had) touch(rel); } // saved meanwhile
      if (touched.size && !flushTimer) flushTimer = setTimeout(flush, 250);
      syncLater();
    } catch (err) {
      if (ended) return;
      if (err.status === 401 || Date.now() - lostAt > goneMs) end('The share has ended.');
      else retry = setTimeout(again, retryMs * 2);
    }
  }

  function halt() {
    ended = true;
    clearTimeout(retry);
    clearTimeout(flushTimer);
    clearTimeout(syncSoon);
    stop.abort();
    if (watcher) watcher.close();
    watcher = null;
    for (const rel of [...saving.keys()]) unsaid(rel);
    if (ws) ws.close();
  }
  /** It ended by itself: the copy stays, so that nothing written here is lost. */
  function end(why) {
    if (ended) return;
    halt();
    onLive({ type: 'stopped' });
    onEnded(why);
  }

  /** Whether everything in the folder is at the host too. */
  function allSent() {
    if (!root) return true;
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).every((e) => {
      const f = path.join(d, e.name);
      if (e.isDirectory()) return walk(f);
      const rel = path.relative(root, f).split(path.sep).join('/');
      const mine = here(rel);
      return !!mine && known.get(rel) === hash(mine);
    });
    try { return walk(root); } catch { return false; }
  }

  return {
    host: at.host, link,
    get root() { return root; },
    get readOnly() { return readOnly; },
    get ended() { return ended; },
    /** Resolves with the folder of the copy, once it is whole. */
    async start() {
      try {
        onState({ text: `Connecting to ${at.host}…` });
        await comeIn();
        await connect(); // first, so that nothing that changes from now on is missed
        onState({ text: 'Getting the list of files…' });
        const left = await syncAll((done, all) => onState({ text: `Getting the files… ${done} of ${all}` }));
        if (stop.signal.aborted) throw new Error('Stopped.');
        opened = true;
        watch();
        syncLater();
        if (left) onProblem(`${left} file${left === 1 ? ' is' : 's are'} too large or cannot be opened here, so ${left === 1 ? 'it is' : 'they are'} missing.`);
        return root;
      } catch (err) {
        halt();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
        throw err;
      }
    },
    /** From the editor, as to collab.js. */
    send(msg) {
      if (!msg || typeof msg.path !== 'string') return;
      if (msg.type === 'open') asked.set(msg.path, msg.reloads === true);
      if (msg.type === 'close') { asked.delete(msg.path); live.delete(msg.path); versions.delete(msg.path); if (saving.has(msg.path)) { unsaid(msg.path); touch(msg.path); } syncLater(); }
      tell(msg);
    },
    /** Looks at the files being edited at once, without waiting for the system to report a save. */
    saved() { for (const rel of live.keys()) touch(rel); },
    allSent,
    /** Ends it. Resolves true if the copy was deleted, which only happens when all of it is at the host. */
    leave() {
      const sent = allSent();
      if (!ended) { halt(); onLive({ type: 'stopped' }); }
      if (!sent) return false;
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); return true; } catch { return false; }
    },
  };
}

/** Removes the copies in `base` that were emptied, but whose folder a program still held at the time. Anything with a file in it stays. */
function clearEmpty(base) {
  let names = [];
  try { names = fs.readdirSync(base); } catch { return; }
  for (const name of names) {
    const dir = path.join(base, name);
    try {
      if (Date.now() - fs.statSync(dir).mtimeMs < 60000) continue; // another window may be about to fill it
      if (fs.readdirSync(dir, { recursive: true, withFileTypes: true }).every((e) => e.isDirectory())) fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* next time */ }
  }
}

module.exports = { createJoined, safeRel, clearEmpty };
