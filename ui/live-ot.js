'use strict';
// Live editing, shared by the host window, the guest page (collab.js inlines
// this file into it) and the server: text operations that can be merged when
// two people type at once, plus the client half of the sync protocol.
//
// An operation is an array covering the whole text: a positive number keeps
// that many characters, a negative one deletes them, a string is inserted.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.LiveOT = factory();
}(typeof self !== 'undefined' ? self : this, () => {
  function push(op, c) {
    if (!c) return op; // 0 or ''
    const last = op.length - 1;
    if (typeof c === 'string') {
      if (typeof op[last] === 'string') op[last] += c;
      else if (op[last] < 0) { // always insert before deleting, so equal edits look equal
        if (typeof op[last - 1] === 'string') op[last - 1] += c;
        else op.splice(last, 0, c);
      } else op.push(c);
    } else if (typeof op[last] === 'number' && (op[last] > 0) === (c > 0)) op[last] += c;
    else op.push(c);
    return op;
  }
  const isNoop = (op) => op.every((c) => typeof c === 'number' && c > 0);
  const isOp = (op) => Array.isArray(op) && op.every((c) => (typeof c === 'string' ? c !== '' && !c.includes('\r') : Number.isSafeInteger(c) && c !== 0));

  function apply(text, op) {
    let out = '';
    let at = 0;
    for (const c of op) {
      if (typeof c === 'string') out += c;
      else if (c > 0) { out += text.slice(at, at + c); at += c; } else at -= c;
      if (at > text.length) break;
    }
    if (at !== text.length) throw new Error('operation does not fit the text');
    return out;
  }

  /** The operation turning `a` into `b` (one replaced stretch), or null if they are equal. */
  function diff(a, b) {
    if (a === b) return null;
    const max = Math.min(a.length, b.length);
    let start = 0;
    while (start < max && a[start] === b[start]) start++;
    if (start && /[\uD800-\uDBFF]/.test(a[start - 1])) start--; // never split an emoji in half
    let end = 0;
    while (end < max - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
    if (end && /[\uDC00-\uDFFF]/.test(a[a.length - end])) end--;
    const op = [];
    push(op, start);
    push(op, b.slice(start, b.length - end));
    push(op, -(a.length - end - start));
    push(op, end);
    return op;
  }

  /**
   * Like diff(), but compares line by line, so separate changes stay separate.
   * For a file rewritten elsewhere: whatever lies between two changes counts as
   * untouched, and a cursor or scroll position in there does not move.
   */
  function diffLines(a, b) {
    if (a === b) return null;
    const A = a.match(/[^\n]*\n|[^\n]+$/g) || [];
    const B = b.match(/[^\n]*\n|[^\n]+$/g) || [];
    let start = 0;
    while (start < A.length && start < B.length && A[start] === B[start]) start++;
    let end = 0;
    while (end < A.length - start && end < B.length - start && A[A.length - 1 - end] === B[B.length - 1 - end]) end++;
    const n = A.length - start - end; const m = B.length - start - end;
    // Myers' algorithm; two mostly different texts are not worth the time.
    const limit = Math.min(n + m, 400);
    const trace = [];
    let v = new Map([[1, 0]]);
    let found = -1;
    for (let d = 0; d <= limit && found < 0; d++) {
      trace.push(new Map(v));
      for (let k = -d; k <= d; k += 2) {
        let x = k === -d || (k !== d && v.get(k - 1) < v.get(k + 1)) ? v.get(k + 1) : v.get(k - 1) + 1;
        while (x < n && x - k < m && A[start + x] === B[start + x - k]) x++;
        v.set(k, x);
        if (x >= n && x - k >= m) { found = d; break; }
      }
    }
    if (found < 0) return diff(a, b);
    const steps = []; // backwards: a line of A dropped, a line of B added, or a number of lines kept
    let x = n; let y = m;
    for (let d = found; d > 0; d--) {
      v = trace[d];
      const k = x - y;
      const down = k === -d || (k !== d && v.get(k - 1) < v.get(k + 1));
      const px = v.get(down ? k + 1 : k - 1);
      const py = px - (down ? k + 1 : k - 1);
      while (x > (down ? px : px + 1)) { x--; steps.push(A[start + x].length); }
      if (down) steps.push(B[start + py]); else steps.push(-A[start + px].length);
      x = px; y = py;
    }
    while (x > 0) { x--; steps.push(A[start + x].length); }
    const op = [];
    for (let i = 0; i < start; i++) push(op, A[i].length);
    for (const s of steps.reverse()) push(op, s);
    for (let i = A.length - end; i < A.length; i++) push(op, A[i].length);
    return op;
  }

  const rest = (c, n) => (c > 0 ? c - n : c + n) || undefined;

  /** One operation doing `a`, then `b`. */
  function compose(a, b) {
    const out = [];
    let i = 0; let j = 0;
    let x = a[i++]; let y = b[j++];
    while (x !== undefined || y !== undefined) {
      if (typeof x === 'number' && x < 0) { push(out, x); x = a[i++]; continue; }
      if (typeof y === 'string') { push(out, y); y = b[j++]; continue; }
      if (x === undefined || y === undefined) throw new Error('operations do not follow each other');
      const n = Math.min(typeof x === 'string' ? x.length : x, Math.abs(y));
      if (typeof x === 'string') {
        if (y > 0) push(out, x.slice(0, n));
        x = x.slice(n) || undefined;
      } else { push(out, y > 0 ? n : -n); x = rest(x, n); }
      y = rest(y, n);
      if (x === undefined) x = a[i++];
      if (y === undefined) y = b[j++];
    }
    return out;
  }

  /** For two operations made on the same text: [a', b'] so that a then b' equals b then a'. `a` goes first when both insert at one spot. */
  function transform(a, b) {
    const a2 = []; const b2 = [];
    let i = 0; let j = 0;
    let x = a[i++]; let y = b[j++];
    while (x !== undefined || y !== undefined) {
      if (typeof x === 'string') { push(a2, x); push(b2, x.length); x = a[i++]; continue; }
      if (typeof y === 'string') { push(a2, y.length); push(b2, y); y = b[j++]; continue; }
      if (x === undefined || y === undefined) throw new Error('operations were made on different texts');
      const n = Math.min(Math.abs(x), Math.abs(y));
      if (x > 0 && y > 0) { push(a2, n); push(b2, n); } else if (x < 0 && y > 0) push(a2, -n);
      else if (x > 0 && y < 0) push(b2, -n);
      x = rest(x, n); y = rest(y, n);
      if (x === undefined) x = a[i++];
      if (y === undefined) y = b[j++];
    }
    return [a2, b2];
  }

  /** Where a cursor at `index` ends up once `op` is applied. */
  function moveIndex(op, index) {
    let at = 0; // position in the old text
    let out = index;
    for (const c of op) {
      if (at > index || (at === index && typeof c === 'string')) break;
      if (typeof c === 'string') out += c.length;
      else if (c > 0) at += c;
      else { out -= Math.min(-c, index - at); at -= c; }
    }
    return out;
  }

  /** Where a cursor is after `op`, for the person who made that change: at its end. */
  function endOf(op) {
    let at = 0;
    let end = 0;
    for (const c of op) {
      if (typeof c === 'string') at += c.length; else if (c > 0) at += c;
      if (typeof c === 'string' || c < 0) end = at;
    }
    return end;
  }

  /** The line and column of a position, both counted from 0. */
  function placeOf(text, index) {
    let line = 0;
    let start = 0;
    for (let nl = text.indexOf('\n'); nl >= 0 && nl < index; nl = text.indexOf('\n', start)) { line++; start = nl + 1; }
    return { line, col: Math.min(index, text.length) - start };
  }

  // One for each person, by the number the server gives them. Dark letters are readable on all of them.
  const COLOURS = ['#ff9b7a', '#6fb1ff', '#62d391', '#e8bd4f', '#cf97f5', '#f58bb8', '#55c8d8', '#aebd68'];
  /** The colour of a person: one they chose (#rrggbb), or one of the above by number. It comes from strangers and goes into styles, so nothing else gets through. */
  const colourOf = (c) => (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? c : COLOURS[Number(c) % COLOURS.length] || COLOURS[0]);
  /** What can be read on it: dark or white text. */
  function inkOn(colour) {
    const [r, g, b] = [1, 3, 5].map((i) => (parseInt(colour.slice(i, i + 2), 16) / 255) ** 2.2);
    return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.2 ? '#10151f' : '#ffffff';
  }
  const LOOK_MS = 40; // moving the cursor without typing is told at most this often

  /**
   * One file being edited live. At most one operation is in flight; whatever is
   * typed meanwhile waits in `buffer`. The owner calls edit() after each local
   * change and receive() for each server message, and gets back
   * onRemote(op, newText), onState() and onError(text).
   *
   * reloads: this editor takes changes on disk by itself, and sends them as edits. Host only.
   *
   * look(anchor, head) tells the others where this person's cursor is; away() that it is in no file
   * or another one. `others` has everybody else's in this file, and onOthers() runs when they move.
   */
  class LiveClient {
    constructor({ path, text, dirty, send, onRemote, onState, onError, onOthers = () => {}, reloads = false }) {
      Object.assign(this, { path, text, localDirty: !!dirty, send, onRemote, onState, onError, onOthers, reloads });
      this.cursor = null; // [anchor, head] in `text`, while this person is in this file
      this.cursorSent = true;
      this.cursorTimer = null;
      this.others = new Map(); // id -> { id, name, colour, anchor, head, at }
      this.cid = Math.random().toString(36).slice(2) + Date.now().toString(36);
      this.seq = 0;
      this.rev = null; // null until the server has answered for the first time
      this.online = false;
      this.inflight = null; // { op, seq }
      this.buffer = null;
      this.serverDirty = false;
      this.save_ = null; // { sent, promise, resolve, reject }
    }

    get attached() { return this.rev !== null; }
    get synced() { return this.attached && this.online && !this.inflight && !this.buffer; }
    get dirty() { return this.attached ? this.serverDirty || !!this.inflight || !!this.buffer : this.localDirty; }

    open() { this.send({ type: 'open', path: this.path, rev: this.rev, ...(this.reloads && { reloads: true }) }); }

    /** The connection dropped. Typing goes on; open() on the new connection catches up. */
    offline() {
      this.online = false;
      if (this.save_) this.save_.sent = false;
      this.forgetOthers();
    }

    forgetOthers() {
      if (!this.others.size) return;
      this.others.clear();
      this.onOthers();
    }

    look(anchor, head = anchor) {
      if (this.cursor && this.cursor[0] === anchor && this.cursor[1] === head) return;
      this.cursor = [anchor, head];
      this.cursorSent = false;
      if (!this.cursorTimer) this.cursorTimer = setTimeout(() => { this.cursorTimer = null; this.pump(); }, LOOK_MS);
    }

    away() {
      if (!this.cursor) return;
      this.cursor = null;
      this.cursorSent = true;
      if (this.online) this.send({ type: 'cursor', path: this.path, cursor: null });
    }

    /** Keeps every cursor on its own piece of text after a change. */
    shift(op, mine) {
      for (const o of this.others.values()) { o.anchor = moveIndex(op, o.anchor); o.head = moveIndex(op, o.head); }
      if (!this.cursor) return;
      if (mine) { const end = endOf(op); this.cursor = [end, end]; this.cursorSent = false; } else this.cursor = this.cursor.map((i) => moveIndex(op, i));
    }

    edit(text) {
      const op = diff(this.text, text);
      if (!op) return;
      this.text = text;
      this.shift(op, true);
      if (!this.attached) this.localDirty = true;
      else this.queue(op);
      this.onState();
    }

    queue(op) {
      this.buffer = this.buffer ? compose(this.buffer, op) : op;
      if (isNoop(this.buffer)) this.buffer = null;
      this.pump();
    }

    pump() {
      if (!this.online) return;
      if (!this.inflight && this.buffer) {
        this.inflight = { op: this.buffer, seq: ++this.seq };
        this.buffer = null;
        this.sendInflight();
      }
      if (this.save_ && !this.save_.sent && this.synced) {
        this.save_.sent = true;
        this.send({ type: 'save', path: this.path });
      }
      if (this.synced && this.cursor && !this.cursorSent && !this.cursorTimer) {
        this.cursorSent = true;
        this.send({ type: 'cursor', path: this.path, rev: this.rev, cursor: this.cursor });
      }
    }

    sendInflight() {
      // The cursor goes with the typing, or it would lag behind it for as long as somebody types.
      const cursor = this.buffer ? null : this.cursor;
      if (cursor) this.cursorSent = true;
      this.send({ type: 'op', path: this.path, cid: this.cid, rev: this.rev, seq: this.inflight.seq, op: this.inflight.op, ...(cursor && { cursor }) });
    }

    /** Saves the shared text to disk on the host, once everything typed here has arrived there. */
    save() {
      if (this.save_) return this.save_.promise;
      const s = { sent: false };
      s.promise = new Promise((resolve, reject) => { s.resolve = resolve; s.reject = reject; });
      this.save_ = s;
      this.pump(); // the answer may arrive right here, clearing save_
      return s.promise;
    }

    endSave(err) {
      const s = this.save_;
      this.save_ = null;
      if (s) { if (err) s.reject(err); else s.resolve(); }
    }

    /** Live editing ended for good. */
    stop() {
      clearTimeout(this.cursorTimer);
      this.cursorTimer = null;
      this.endSave(new Error('Live sharing stopped before the file was saved.'));
      this.forgetOthers();
    }

    receive(msg) {
      if (msg.type === 'cursor') { this.other(msg); return; }
      if (msg.type === 'doc') this.snapshot(msg);
      else if (msg.type === 'ops') this.remote(msg);
      else if (msg.type === 'saved') { this.serverDirty = msg.dirty; if (this.save_ && this.save_.sent) this.endSave(); }
      else if (msg.type === 'error') { this.endSave(new Error(msg.message)); this.onError(msg.message); }
      this.onState();
      if (this.others.size) this.onOthers();
    }

    /** Somebody else's cursor, as it is in the server's text. */
    other({ id, name, colour, cursor }) {
      if (!cursor) this.others.delete(id);
      else if (this.attached) {
        const at = (i) => [this.inflight && this.inflight.op, this.buffer].reduce((n, op) => (op ? moveIndex(op, n) : n), i);
        this.others.set(id, { id, name, colour, anchor: at(cursor[0]), head: at(cursor[1]), at: Date.now() });
      }
      this.onOthers();
    }

    snapshot(msg) {
      this.forgetOthers(); // the server tells about them again
      const local = this.text;
      const keepLocal = !this.attached && this.localDirty && !msg.dirty; // unsaved work from before going live
      this.rev = msg.rev;
      this.serverDirty = msg.dirty;
      this.online = true;
      this.localDirty = false;
      this.inflight = this.buffer = null;
      const op = keepLocal ? diff(msg.text, local) : diffLines(local, msg.text);
      this.cursorSent = !this.cursor;
      if (!keepLocal && op) this.shift(op, false);
      if (keepLocal) { if (op) this.queue(op); } else {
        this.text = msg.text;
        if (op) this.onRemote(op, this.text);
      }
      this.pump();
    }

    remote(msg) {
      if (!this.attached) return;
      if (msg.resume) { this.forgetOthers(); this.cursorSent = !this.cursor; }
      for (const h of msg.ops) {
        if (h.rev <= this.rev) continue;
        this.rev = h.rev;
        if (this.inflight && h.cid === this.cid && h.seq === this.inflight.seq) { this.inflight = null; continue; }
        let op = h.op;
        if (this.inflight) [op, this.inflight.op] = transform(op, this.inflight.op);
        if (this.buffer) [op, this.buffer] = transform(op, this.buffer);
        this.text = apply(this.text, op);
        this.shift(op, false);
        this.onRemote(op, this.text);
      }
      this.serverDirty = msg.dirty;
      if (msg.resume) { this.online = true; if (this.inflight) this.sendInflight(); }
      this.pump();
    }
  }

  return { apply, diff, diffLines, compose, transform, moveIndex, placeOf, isOp, isNoop, COLOURS, colourOf, inkOn, LiveClient };
}));
