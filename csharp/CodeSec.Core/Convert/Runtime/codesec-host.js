'use strict';
// Written by CodeSec. This extension is a C# program now (see csharp/). It is started here, and does through this file
// what it needs of VS Code and of npm packages. Only one side runs at a time: who asks waits for the answer.
const path = require('path');
const { createRequire } = require('module');
const { Worker, MessageChannel, receiveMessageOnPort, isMainThread, parentPort, workerData } = require('worker_threads');

if (!isMainThread && workerData && workerData.codesec) {
  // The program is held by a thread of its own, so that waiting for it can block this extension's other code.
  const { exe, dir, port, bell } = workerData.codesec;
  const child = require('child_process').spawn(exe, [dir], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  const tell = (m) => { port.postMessage(m); Atomics.add(bell, 0, 1); Atomics.notify(bell, 0); };
  let errors = '';
  let parts = [];
  child.stderr.setEncoding('utf8').on('data', (d) => { errors = (errors + d).slice(-4000); });
  child.stdout.on('data', (d) => {
    let from = 0;
    for (let at; (at = d.indexOf(10, from)) >= 0; from = at + 1) {
      parts.push(d.subarray(from, at));
      tell({ line: Buffer.concat(parts).toString('utf8') });
      parts = [];
    }
    if (from < d.length) parts.push(d.subarray(from));
  });
  child.on('error', (err) => tell({ end: err.message }));
  child.on('close', (code) => tell({ end: `it ended with exit code ${code}. ${errors}`.trim() }));
  child.stdin.on('error', () => { /* it has ended, which is told above */ });
  parentPort.on('message', (line) => child.stdin.write(line + '\n'));
} else {
  const root = __dirname;
  const { main, program } = require('./package.json').codesec;
  const bell = new Int32Array(new SharedArrayBuffer(4));
  const { port1, port2 } = new MessageChannel();
  const exe = path.join(root, 'csharp', 'bin', program + (process.platform === 'win32' ? '.exe' : ''));
  const worker = new Worker(__filename, { workerData: { codesec: { exe, dir: root, port: port2, bell } }, transferList: [port2] });
  worker.on('error', (err) => console.error('CodeSec:', err));
  worker.unref();
  port1.unref();

  let ended = '';
  let free = [];
  const say = (m) => { if (ended) throw new Error(ended); if (free.length) { m.free = free; free = []; } worker.postMessage(JSON.stringify(m)); };
  const hear = () => {
    for (;;) {
      const rung = Atomics.load(bell, 0);
      const got = receiveMessageOnPort(port1);
      if (!got) { Atomics.wait(bell, 0, rung); continue; }
      if (got.message.end) throw new Error((ended = `The C# part of this extension does not run: ${got.message.end}`));
      const m = JSON.parse(got.message.line);
      for (const id of m.free || []) { const h = handles.get(id); if (h && --h.n === 0) { handles.delete(id); if (idOf.get(h.v) === id) idOf.delete(h.v); } }
      return m;
    }
  };

  /* ---- values: what is Node's goes over as a number, what is C#'s is built again here ---- */
  const handles = new Map(); // id -> { v, n: how often it was sent }
  const idOf = new Map();
  let lastId = 0;
  const theirs = new WeakMap(); // what was built here -> its number in C#
  const built = new Map(); // that number -> { ref, n: how often it came }
  const settle = new Map(); // promises of C# that are not done yet
  const gone = new FinalizationRegistry(([id, made]) => { free.push([id, made.n]); if (built.get(id) === made) built.delete(id); });
  const symbols = [null, Symbol.iterator, Symbol.asyncIterator]; // those of C#, by number

  function pack(v) {
    if (v === undefined) return { u: 1 };
    if (v === null || typeof v === 'boolean' || typeof v === 'string') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : { n: String(v) };
    if (typeof v === 'symbol' && symbols.includes(v)) return { s: symbols.indexOf(v) };
    if (typeof v === 'object' || typeof v === 'function') { const c = theirs.get(v); if (c) return { c }; }
    let id = idOf.get(v);
    if (!id) { idOf.set(v, (id = ++lastId)); handles.set(id, { v, n: 0 }); }
    handles.get(id).n++;
    let k = { function: 'f', bigint: 'b', symbol: 's' }[typeof v] || (Array.isArray(v) ? 'a' : 'o');
    if (k === 'o') try { if (typeof v.then === 'function') k = 'p'; } catch { /* it does not want to be looked at */ }
    return k === 's' ? { h: id, k, d: v.description } : { h: id, k };
  }
  function unpack(m) {
    if (m === null || typeof m !== 'object') return m;
    if (m.u) return undefined;
    if (m.n) return Number(m.n);
    if (m.h) return handles.get(m.h).v;
    if (m.s) return symbols[m.s] || (symbols[m.s] = Symbol(m.d));
    if (m.r) return new RegExp(m.r[0], m.r[1]);
    if (m.g) return m.g.map(unpack)[Symbol.iterator]();
    const id = m.c;
    const known = built.get(id);
    let v = known && known.ref.deref();
    const full = Object.keys(m).length > 1;
    if (v !== undefined) { if (full) { known.n++; fill(v, m); } return v; }
    if (m.f !== undefined) {
      v = function (...a) { return new.target ? ask({ i: 'new', f: { c: id }, a: a.map(pack) }) : ask({ i: 'call', f: { c: id }, t: pack(this), a: a.map(pack) }); };
      Object.defineProperty(v, 'name', { value: m.f, configurable: true });
    } else if (m.a) v = [];
    else if (m.e) v = new Set();
    else if (m.m) v = new Map();
    else if (m.p !== undefined) {
      if (m.p === 0) v = new Promise((yes, no) => settle.set(id, { yes, no }));
      else { const now = { v: undefined }; v = Promise.resolve().then(() => { if (m.p === 2) throw now.v; return now.v; }); keep(id, v); now.v = unpack(m.v); return v; }
      settle.get(id).v = v;
    } else if (m.b) v = handles.get(m.b).v;
    else v = m.x ? new Error() : {};
    keep(id, v);
    fill(v, m);
    return v;
  }
  function keep(id, v) {
    const made = { ref: new WeakRef(v), n: 1 };
    built.set(id, made);
    theirs.set(v, id);
    gone.register(v, [id, made]);
  }
  function fill(v, m) {
    if (m.a) { const list = m.a.map(unpack); v.length = 0; for (const x of list) v.push(x); }
    if (m.e) { v.clear(); for (const x of m.e) v.add(unpack(x)); }
    if (m.m) { v.clear(); for (const [k, x] of m.m) v.set(unpack(k), unpack(x)); }
    if (!m.o) return;
    const now = new Set(m.o.map(([k]) => k));
    if (!m.b && !m.x) for (const k of Object.keys(v)) if (!now.has(k)) delete v[k];
    for (const [k, x] of m.o) { const value = unpack(x); try { v[unpack(k)] = value; } catch { /* VS Code does not let it be changed */ } }
    for (const [k, x] of m.i || []) Object.defineProperty(v, unpack(k), { value: unpack(x), configurable: true, writable: true, enumerable: false });
    for (const [k, x, shown] of m.l || []) { const get = unpack(x); Object.defineProperty(v, unpack(k), { get() { return get.call(this); }, configurable: true, enumerable: shown }); }
  }

  /* ---- what C# asks for ---- */
  const from = (file) => createRequire(path.join(root, file));
  const run = {
    get: (m, t) => t[unpack(m.k)],
    put: (m, t) => { t[unpack(m.k)] = unpack(m.v); },
    has: (m, t) => unpack(m.k) in t,
    delete: (m, t) => delete t[unpack(m.k)],
    call: (m, t) => { const k = unpack(m.k); const f = t[k]; if (typeof f !== 'function') throw new TypeError(`${String(k)} is not a function`); return Reflect.apply(f, t, m.a.map(unpack)); },
    apply: (m, t) => Reflect.apply(unpack(m.f), t, m.a.map(unpack)),
    new: (m) => Reflect.construct(unpack(m.f), m.a.map(unpack)),
    is: (m) => unpack(m.v) instanceof unpack(m.f),
    isa: (m) => typeof globalThis[m.k] === 'function' && unpack(m.v) instanceof globalThis[m.k],
    keys: (m, t) => Object.keys(t),
    each: (m, t) => t[Symbol.iterator],
    waits: (m, t) => (t[Symbol.asyncIterator] ? t[Symbol.asyncIterator]() : undefined),
    primitive: (m) => { const v = unpack(m.v); if (typeof v === 'bigint') return String(v); return m.k === 'string' ? `${v}` : m.k === 'number' && typeof v !== 'symbol' ? (typeof v[Symbol.toPrimitive] === 'function' ? v[Symbol.toPrimitive]('number') : Object(v.valueOf()) === v.valueOf() ? `${v}` : v.valueOf()) : v[Symbol.toPrimitive] ? v[Symbol.toPrimitive]('default') : Object(v.valueOf()) === v.valueOf() ? `${v}` : v.valueOf(); },
    then: (m, t) => { t.then((v) => { ask({ i: 'done', w: m.w, ok2: true, v: pack(v) }); }, (e) => { ask({ i: 'done', w: m.w, ok2: false, v: pack(e) }); }); },
    settle: (m) => { const s = settle.get(m.p); settle.delete(m.p); if (s) (m.ok ? s.yes : s.no)(unpack(m.v)); },
    global: (m) => (m.k === 'require' ? require : globalThis[m.k]),
    require: (m) => (m.k === 'vscode' ? require('vscode') : from(m.f)(m.k)),
    import: (m) => import(/^[./]/.test(m.k) || path.isAbsolute(m.k) ? require('url').pathToFileURL(path.resolve(root, path.dirname(m.f), m.k)).href : require('url').pathToFileURL(from(m.f).resolve(m.k)).href),
  };
  function answer(m) {
    let out;
    try {
      const t = m.t === undefined ? undefined : unpack(m.t);
      out = m.op === 'list' ? { ok: true, l: Array.from(t, pack) } : { ok: true, v: pack(run[m.op](m, t)) };
    } catch (err) { out = { ok: false, v: pack(err) }; }
    say(out);
  }
  function ask(what) {
    say(what);
    for (;;) {
      const m = hear();
      if (m.op) { answer(m); continue; }
      const v = unpack(m.v);
      if (m.ok) return v;
      throw v;
    }
  }
  module.exports = ask({ i: 'run', m: main });
}
