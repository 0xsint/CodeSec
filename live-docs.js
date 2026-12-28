'use strict';
// The host's half of live editing: one shared, unsaved text per open file.
// Every participant (guests over WebSocket, the host's own window over IPC) is
// a "peer". Nothing reaches the disk until somebody saves.
const fs = require('fs');
const { resolveInside, MAX_BYTES } = require('./files');
const { apply, diffLines, transform, moveIndex, placeOf, isOp, COLOURS } = require('./ui/live-ot');

const MAX_HISTORY = 20000;
const PEOPLE_MS = 250; // who is where is told at most this often

function readText(full) {
  const stat = fs.statSync(full);
  if (!stat.isFile()) throw new Error('Not a file.');
  if (stat.size > MAX_BYTES) throw new Error('This file is too large to edit live.');
  const bytes = fs.readFileSync(full);
  const raw = bytes.toString('utf8');
  if (!Buffer.from(raw, 'utf8').equals(bytes)) throw new Error('This file is not UTF-8, so it cannot be edited live.');
  const bom = raw.startsWith('\uFEFF');
  return { bom, eol: raw.includes('\r\n') ? '\r\n' : '\n', text: (bom ? raw.slice(1) : raw).replace(/\r\n?/g, '\n') };
}

const SECRET = 'The host keeps this file secret.';
const READ_ONLY = 'This share is read-only for you.';

/** `onSaved(path)` runs after a peer's save has been written to disk. `hides(path)`: guests get nothing of that file. */
function createLiveDocs(root, { isReadOnly, onSaved, hides = () => false }) {
  const docs = new Map(); // real path -> doc
  const peers = new Set(); // everyone connected; peer.at is the one place their cursor is, or null
  let nextId = 1;
  let peopleTimer = null;
  const dirty = (doc) => doc.text !== doc.disk;

  function getDoc(rel) {
    const full = resolveInside(root, String(rel));
    let doc = docs.get(full);
    if (!doc) {
      const { text, eol, bom } = readText(full);
      doc = { full, rel: String(rel), text, disk: text, eol, bom, rev: 0, history: [], seen: new Map(), peers: new Map(), reloads: false };
      docs.set(full, doc);
    }
    return doc;
  }

  function broadcast(doc, msg) { for (const [peer, path] of doc.peers) peer.send({ ...msg, path }); }

  /* ---- where everyone is ---- */
  const cursorMsg = (p, path) => ({ type: 'cursor', path, id: p.id, name: p.name, colour: p.colour, cursor: p.at && [p.at.anchor, p.at.head] });
  function tellCursor(p, doc) { for (const [peer, path] of doc.peers) if (peer !== p) peer.send(cursorMsg(p, path)); }
  function leave(p) {
    if (!p.at) return;
    const { doc } = p.at;
    p.at = null;
    tellCursor(p, doc);
    peopleSoon();
  }
  const isCursor = (c) => Array.isArray(c) && c.length === 2 && c.every((i) => Number.isSafeInteger(i) && i >= 0);
  function lookAt(p, doc, [anchor, head]) {
    if (p.at && p.at.doc !== doc) leave(p);
    const max = doc.text.length;
    p.at = { doc, anchor: Math.min(anchor, max), head: Math.min(head, max) };
    tellCursor(p, doc);
    peopleSoon();
  }
  /** Everybody else, with the file and line (from 0) they are at. Guests are not told of secret files. */
  function peopleFor(to, lines) {
    return [...peers].filter((p) => p !== to).map((p) => {
      const at = p.at && (to.host || !hides(p.at.doc.rel)) ? p.at : null;
      if (at && !lines.has(p)) lines.set(p, placeOf(at.doc.text, at.head).line);
      return { id: p.id, name: p.name, colour: p.colour, path: at && at.doc.rel, line: at && lines.get(p), ...(to.host && { guest: p.guest }) };
    });
  }
  function peopleSoon() {
    if (peopleTimer) return;
    peopleTimer = setTimeout(() => {
      peopleTimer = null;
      const lines = new Map();
      for (const p of peers) p.send({ type: 'people', people: peopleFor(p, lines) });
    }, PEOPLE_MS);
    peopleTimer.unref();
  }

  function commit(doc, op, cid, seq) {
    doc.text = apply(doc.text, op);
    for (const { at } of peers) if (at && at.doc === doc) { at.anchor = moveIndex(op, at.anchor); at.head = moveIndex(op, at.head); }
    const entry = { rev: ++doc.rev, cid, seq, op };
    doc.history.push(entry);
    if (doc.history.length > MAX_HISTORY) doc.history.splice(0, MAX_HISTORY / 2);
    broadcast(doc, { type: 'ops', ops: [entry], dirty: dirty(doc) });
  }

  /** Every operation after `rev`, or null if that is no longer known. */
  function since(doc, rev) {
    if (!Number.isInteger(rev) || rev < 0 || rev > doc.rev || doc.rev - rev > doc.history.length) return null;
    return rev === doc.rev ? [] : doc.history.slice(rev - doc.rev);
  }

  const snapshot = (doc, path) => ({ type: 'doc', path, text: doc.text, rev: doc.rev, dirty: dirty(doc) });

  /** The cursors already in a file, for somebody who just got its text. */
  function tellOthers(to, doc, path) { for (const p of peers) if (p !== to && p.at && p.at.doc === doc) to.send(cursorMsg(p, path)); }

  function receiveOp(peer, doc, msg) {
    const { cid, seq, rev } = msg;
    if (typeof cid !== 'string' || !Number.isSafeInteger(seq)) return;
    if (seq <= (doc.seen.get(cid) || 0)) return; // sent again after a reconnect, but it had arrived
    try {
      if (!peer.host && peer.readOnly()) throw new Error(READ_ONLY);
      const missed = since(doc, rev);
      if (!missed || !isOp(msg.op)) throw new Error('Out of step with the host; reloaded the shared text.');
      let op = msg.op;
      let cursor = isCursor(msg.cursor) ? msg.cursor : null; // in the sender's text, with this edit in it
      for (const h of missed) {
        const [theirs, mine] = transform(h.op, op);
        if (cursor) cursor = cursor.map((i) => moveIndex(theirs, i));
        op = mine;
      }
      if (Buffer.byteLength(apply(doc.text, op)) > MAX_BYTES) throw new Error('This file is too large to edit live.');
      doc.seen.set(cid, seq);
      commit(doc, op, cid, seq);
      if (cursor) lookAt(peer, doc, cursor);
    } catch (err) {
      // The sender already shows its own edit, so put it back on the shared text.
      peer.send(snapshot(doc, msg.path));
      tellOthers(peer, doc, msg.path);
      peer.send({ type: 'error', path: msg.path, message: err.message });
    }
  }

  function save(doc) {
    resolveInside(root, doc.rel); // it may have been renamed or deleted meanwhile
    fs.writeFileSync(doc.full, (doc.bom ? '\uFEFF' : '') + (doc.eol === '\n' ? doc.text : doc.text.replace(/\n/g, doc.eol)));
    doc.disk = doc.text;
    broadcast(doc, { type: 'saved', dirty: false });
  }

  /** readOnly(): for this person only; without it, what holds for everyone. guest: what the host's window knows them by. */
  function connect(send, { host = false, name = host ? 'Host' : 'Guest', guest = null, readOnly = isReadOnly } = {}) {
    const taken = new Set([...peers].map((p) => p.colour));
    const free = COLOURS.findIndex((_, i) => !taken.has(i));
    const peer = { id: nextId++, send, host, name, guest, readOnly, colour: free < 0 ? nextId % COLOURS.length : free, at: null };
    peers.add(peer);
    peopleSoon();
    return {
      receive(msg) {
        if (!msg || typeof msg.path !== 'string') return;
        try {
          if (!host && hides(msg.path)) throw new Error(SECRET);
          const doc = getDoc(msg.path);
          if (msg.type === 'open') {
            doc.peers.set(peer, msg.path);
            if (host) doc.reloads = msg.reloads === true;
            const missed = msg.rev == null ? null : since(doc, msg.rev);
            send(missed ? { type: 'ops', path: msg.path, resume: true, ops: missed, dirty: dirty(doc) } : snapshot(doc, msg.path));
            tellOthers(peer, doc, msg.path);
          } else if (msg.type === 'op') receiveOp(peer, doc, msg);
          else if (msg.type === 'cursor') {
            if (!msg.cursor) { if (peer.at && peer.at.doc === doc) leave(peer); return; }
            const missed = isCursor(msg.cursor) && doc.peers.has(peer) && since(doc, msg.rev);
            if (missed) lookAt(peer, doc, missed.reduce((c, h) => c.map((i) => moveIndex(h.op, i)), msg.cursor));
          } else if (msg.type === 'close') { doc.peers.delete(peer); if (peer.at && peer.at.doc === doc) leave(peer); }
          else if (msg.type === 'save') {
            if (!host && readOnly()) throw new Error(READ_ONLY);
            save(doc);
            onSaved(msg.path);
          }
        } catch (err) { send({ type: 'error', path: msg.path, message: String((err && err.message) || err) }); }
      },
      close() {
        for (const doc of docs.values()) doc.peers.delete(peer);
        leave(peer);
        peers.delete(peer);
        peopleSoon();
      },
    };
  }

  /**
   * Picks up changes made to the files by anything else. Unsaved shared edits win, as in any editor.
   * The host's editor reloads the files it has open by itself and sends that as an edit
   * (`doc.reloads`), so taking it from the disk here too would put the change in twice.
   */
  function syncDisk() {
    for (const doc of docs.values()) {
      let now;
      try { now = readText(doc.full); } catch { continue; } // deleted, or unreadable right now
      const wasDirty = dirty(doc);
      doc.eol = now.eol; doc.bom = now.bom;
      if (now.text === doc.disk) continue;
      doc.disk = now.text;
      const op = wasDirty || (doc.reloads && [...doc.peers.keys()].some((p) => p.host)) ? null : diffLines(doc.text, now.text);
      if (op) commit(doc, op, 'disk', 0);
      else broadcast(doc, { type: 'ops', ops: [], dirty: dirty(doc) });
    }
  }

  /** Files with unsaved shared edits; with `notOpenOnHost`, only those the host has no tab for. */
  function unsaved({ notOpenOnHost = false } = {}) {
    return [...docs.values()]
      .filter((d) => dirty(d) && fs.existsSync(d.full) && !(notOpenOnHost && [...d.peers.keys()].some((p) => p.host)))
      .map((d) => d.rel);
  }

  /** Takes guests out of the files that have become secret. */
  function recheck() {
    for (const doc of docs.values()) {
      for (const [peer, name] of [...doc.peers]) if (!peer.host && hides(name)) { doc.peers.delete(peer); if (peer.at && peer.at.doc === doc) leave(peer); peer.send({ type: 'error', path: name, message: SECRET }); }
    }
    peopleSoon();
  }

  return { connect, recheck, syncDisk, unsaved, save: (rel) => save(getDoc(rel)) };
}

module.exports = { createLiveDocs };
