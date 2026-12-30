'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { apply, diff, diffLines, moveIndex, compose, transform, LiveClient } = require('../ui/live-ot');
const { createLiveDocs } = require('../live-docs');
const { createServer } = require('../collab');

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-live-'));
  for (const [name, body] of Object.entries(files)) fs.writeFileSync(path.join(root, name), body);
  return root;
}
const disk = (root, rel) => fs.readFileSync(path.join(root, rel), 'utf8');

function random(seed) { // repeatable, so a failure can be reproduced
  let s = seed;
  return (n) => { s = (s * 1103515245 + 12345) % 2147483648; return Math.floor((s / 2147483648) * n); };
}
function mutate(text, rnd) {
  const at = rnd(text.length + 1);
  const del = rnd(3) ? 0 : rnd(Math.min(6, text.length - at) + 1);
  const ins = ['a', 'b\n', 'xyz', '😀', '😁', ''][rnd(6)];
  return text.slice(0, at) + ins + text.slice(at + del);
}

test('diffLines turns one text into the other, whatever the changes', () => {
  const rnd = random(7);
  for (let i = 0; i < 2000; i++) {
    const text = () => Array.from({ length: rnd(9) }, () => ['a', 'b', 'c', ''][rnd(4)]).join('\n') + (rnd(2) ? '\n' : '');
    const a = text(); const b = text();
    const op = diffLines(a, b);
    if (a === b) assert.strictEqual(op, null); else assert.strictEqual(apply(a, op), b);
  }
  const far = Array.from({ length: 3000 }, (_, i) => `x${i}`).join('\n'); // too different to compare line by line
  assert.strictEqual(apply(far, diffLines(far, far.replace(/x/g, 'y'))), far.replace(/x/g, 'y'));
});

test('a cursor between two changed places stays on its line', () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line ${i}`);
  const a = lines.join('\n');
  const b = ['new', ...lines].join('\n').replace('line 90', 'line 90 changed');
  const at = moveIndex(diffLines(a, b), a.indexOf('line 50'));
  assert.ok(b.slice(at).startsWith('line 50\n'));
});

/** A client whose view is maintained only through onRemote, as a real editor's is. */
function client(rel, text, send, dirty, reloads) {
  const c = new LiveClient({
    path: rel, text, dirty, send, reloads,
    onRemote: (op, next) => { c.view = apply(c.view, op); assert.strictEqual(c.view, next); },
    onState: () => {}, onError: (m) => c.errors.push(m),
  });
  c.view = text; c.errors = [];
  c.type = (next) => { c.view = next; c.edit(next); };
  return c;
}
/** A client talking straight to `live`, without any delay. */
function join(live, rel, text, opts = {}) {
  let c;
  const peer = live.connect((m) => c.receive(m), opts);
  c = client(rel, text, (m) => peer.receive(m), opts.dirty, opts.reloads);
  c.peer = peer;
  c.open();
  return c;
}

test('operations compose and transform correctly on random edits', () => {
  const rnd = random(1);
  for (let i = 0; i < 3000; i++) {
    const base = mutate(mutate('hello world', rnd), rnd);
    const a = diff(base, mutate(base, rnd)); const b = diff(base, mutate(base, rnd));
    if (!a || !b) continue;
    const [a2, b2] = transform(a, b);
    assert.strictEqual(apply(apply(base, a), b2), apply(apply(base, b), a2));
    const mid = apply(base, a);
    const next = diff(mid, mutate(mid, rnd));
    if (next) assert.strictEqual(apply(base, compose(a, next)), apply(mid, next));
  }
});

test('people typing at once, with delays and dropped connections, all end up with the same text', () => {
  for (let seed = 1; seed <= 150; seed++) {
    const rnd = random(seed);
    const live = createLiveDocs(project({ 'a.txt': 'start text' }), { isReadOnly: () => false, onSaved() {} });
    const people = [0, 1, 2].map(() => {
      const p = { up: [], down: [] };
      p.connect = () => {
        const { down } = Object.assign(p, { up: [], down: [] });
        p.peer = live.connect((m) => down.push(JSON.stringify(m)));
        p.c.open();
      };
      p.c = client('a.txt', 'start text', (m) => p.up.push(JSON.stringify(m)));
      p.connect();
      return p;
    });
    const step = (p) => {
      if (p.up.length && rnd(2)) p.peer.receive(JSON.parse(p.up.shift()));
      else if (p.down.length) p.c.receive(JSON.parse(p.down.shift()));
    };
    for (let i = 0; i < 200; i++) {
      const p = people[rnd(3)];
      const what = rnd(40);
      if (what === 0) { p.peer.close(); p.c.offline(); p.connect(); } // messages on the way are lost
      else if (what < 12 && p.c.attached) p.c.type(mutate(p.c.view, rnd));
      else step(p);
    }
    while (people.some((p) => p.up.length || p.down.length)) people.forEach(step);
    const texts = people.map((p) => p.c.view);
    assert.ok(people.every((p) => p.c.synced && p.c.errors.length === 0), `seed ${seed}`);
    assert.strictEqual(texts[0], texts[1], `seed ${seed}`);
    assert.strictEqual(texts[1], texts[2], `seed ${seed}`);
  }
});

test('typing reaches the others without touching the disk; saving writes it with the original line endings', async () => {
  const root = project({ 'a.txt': 'one\r\ntwo' });
  const saved = [];
  const live = createLiveDocs(root, { isReadOnly: () => false, onSaved: (p) => saved.push(p) });
  const host = join(live, 'a.txt', 'one\ntwo', { host: true });
  const guest = join(live, 'a.txt', 'one\ntwo');
  guest.type('one!\ntwo');
  assert.strictEqual(host.view, 'one!\ntwo');
  assert.ok(host.dirty && guest.dirty);
  assert.strictEqual(disk(root, 'a.txt'), 'one\r\ntwo');
  await host.save();
  assert.strictEqual(disk(root, 'a.txt'), 'one!\r\ntwo');
  assert.ok(!host.dirty && !guest.dirty);
  assert.deepStrictEqual(saved, ['a.txt']);
});

test('unsaved work from before sharing started is shared, not lost', () => {
  const live = createLiveDocs(project({ 'a.txt': 'old' }), { isReadOnly: () => false, onSaved() {} });
  const host = join(live, 'a.txt', 'old + mine', { host: true, dirty: true });
  assert.strictEqual(host.view, 'old + mine');
  assert.strictEqual(join(live, 'a.txt', 'old').view, 'old + mine');
});

test('a change on disk reaches everyone, unless there are unsaved shared edits', () => {
  const root = project({ 'a.txt': 'old' });
  const live = createLiveDocs(root, { isReadOnly: () => false, onSaved() {} });
  const c = join(live, 'a.txt', 'old');
  fs.writeFileSync(path.join(root, 'a.txt'), 'new');
  live.syncDisk();
  assert.strictEqual(c.view, 'new');
  assert.ok(!c.dirty);
  c.type('new, edited');
  fs.writeFileSync(path.join(root, 'a.txt'), 'something else');
  live.syncDisk();
  assert.strictEqual(c.view, 'new, edited');
  assert.deepStrictEqual(live.unsaved(), ['a.txt']);
});

test('a change on disk that the host\'s editor passes on itself is not put in twice', () => {
  const root = project({ 'a.txt': 'old\n', 'b.txt': 'old\n' });
  const live = createLiveDocs(root, { isReadOnly: () => false, onSaved() {} });
  const host = join(live, 'a.txt', 'old\n', { host: true, reloads: true });
  const guest = join(live, 'a.txt', 'old\n', { reloads: true }); // a guest cannot say this for everyone
  const alone = join(live, 'b.txt', 'old\n'); // a file the host has no tab for
  for (const f of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(root, f), 'old\nnew\n');
  live.syncDisk(); // also when the watcher says so, not only after the editor's own save
  assert.strictEqual(alone.view, 'old\nnew\n');
  assert.strictEqual(guest.view, 'old\n');
  host.type('old\nnew\n'); // the host's editor reloads the file
  assert.strictEqual(guest.view, 'old\nnew\n');
  assert.ok(!guest.dirty && !host.dirty);
  host.peer.close(); // without the host's editor, the disk counts again
  fs.writeFileSync(path.join(root, 'a.txt'), 'newer\n');
  live.syncDisk();
  assert.strictEqual(guest.view, 'newer\n');
});

test('a read-only guest follows live but cannot edit or save; the host still can', async () => {
  const root = project({ 'a.txt': 'text' });
  const live = createLiveDocs(root, { isReadOnly: () => true, onSaved() {} });
  const host = join(live, 'a.txt', 'text', { host: true });
  const guest = join(live, 'a.txt', 'text');
  guest.type('hacked');
  assert.strictEqual(host.view, 'text');
  assert.strictEqual(guest.view, 'text'); // put back
  assert.strictEqual(guest.errors.length, 1);
  await assert.rejects(guest.save(), /read-only/);
  host.type('text by host');
  assert.strictEqual(guest.view, 'text by host');
});

test('files outside the project cannot be opened live', () => {
  const live = createLiveDocs(project({ 'a.txt': 'x' }), { isReadOnly: () => false, onSaved() {} });
  const c = join(live, '../../secret.txt', '');
  assert.ok(!c.attached);
  assert.strictEqual(c.errors.length, 1);
});

test('live edits travel over a real WebSocket, and close() disconnects guests', async () => {
  const root = project({ 'a.txt': 'hi' });
  const collab = createServer(root, { readOnly: false });
  await new Promise((r) => collab.server.listen(0, '127.0.0.1', r));
  const url = `ws://127.0.0.1:${collab.server.address().port}/ws?token=${collab.token}`;
  const until = async (ok) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok()); };
  const guests = [];
  for (let i = 0; i < 2; i++) {
    const ws = new WebSocket(url);
    const c = client('a.txt', 'hi', (m) => ws.send(JSON.stringify(m)));
    ws.onmessage = (ev) => { const m = JSON.parse(ev.data); if (m.path && m.type !== 'change') c.receive(m); };
    ws.onclose = () => { c.closed = true; };
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    c.open();
    guests.push(c);
  }
  await until(() => guests.every((g) => g.attached));
  const big = 'é'.repeat(200000); // larger than one 16-bit frame length
  guests[0].type(`hi ${big}`);
  guests[1].type('oh hi');
  await until(() => guests.every((g) => g.synced && g.view === `oh hi ${big}`));
  assert.strictEqual(disk(root, 'a.txt'), 'hi');
  await guests[1].save();
  assert.strictEqual(disk(root, 'a.txt'), `oh hi ${big}`);
  collab.close();
  await until(() => guests.every((g) => g.closed));
});

test('a message split over several frames is put back together', async () => {
  const collab = createServer(project({ 'a.txt': 'hi' }), { readOnly: false });
  await new Promise((r) => collab.server.listen(0, '127.0.0.1', r));
  const socket = net.connect(collab.server.address().port, '127.0.0.1');
  const frame = (first, text) => Buffer.concat([Buffer.from([first, 0x80 | text.length, 0, 0, 0, 0]), Buffer.from(text)]);
  let got = '';
  socket.on('data', (d) => { got += d; });
  // the first frame arrives together with the handshake, too
  socket.write(Buffer.concat([
    Buffer.from(`GET /ws?token=${collab.token} HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: abc\r\n\r\n`),
    frame(0x01, '{"type":"open",'), frame(0x80, '"path":"a.txt"}'),
  ]));
  for (let i = 0; i < 100 && !got.includes('"type":"doc"'); i++) await new Promise((r) => setTimeout(r, 10));
  collab.close();
  assert.match(got, /"type":"doc","path":"a.txt","text":"hi"/);
});

test('guests get nothing of a secret file, also not one that becomes secret; the host edits it as always', () => {
  const root = project({ '.env': 'KEY=1', 'a.txt': 'x' });
  const secret = new Set(['.env']);
  const live = createLiveDocs(root, { isReadOnly: () => false, hides: (rel) => secret.has(rel), onSaved() {} });
  const host = join(live, '.env', 'KEY=1', { host: true });
  const sent = [];
  const guest = live.connect((m) => sent.push(m));
  for (const type of ['open', 'save', 'op']) guest.receive({ type, path: '.env', cid: 'c', seq: 1, rev: 0, op: [0] });
  host.type('KEY=12345');
  assert.strictEqual(host.view, 'KEY=12345');
  assert.deepStrictEqual(sent.map((m) => m.type), ['error', 'error', 'error']);
  assert.doesNotMatch(JSON.stringify(sent), /KEY/);
  const mine = join(live, 'a.txt', 'x', { host: true });
  guest.receive({ type: 'open', path: 'a.txt' });
  secret.add('a.txt');
  live.recheck();
  sent.length = 0;
  mine.type('now private');
  assert.deepStrictEqual(sent, []);
});

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
const placesIn = (c) => [...c.others.values()].map((o) => [o.name, o.anchor, o.head]);

test('everyone sees where the others are, also while they type, and when they leave', async () => {
  const live = createLiveDocs(project({ 'a.txt': 'one\ntwo\nthree', 'b.txt': 'b' }), { isReadOnly: () => false, onSaved() {} });
  const host = join(live, 'a.txt', 'one\ntwo\nthree', { host: true });
  const sam = join(live, 'a.txt', 'one\ntwo\nthree', { name: 'Sam' });
  host.look(4, 7);
  await pause(60);
  assert.deepEqual(placesIn(sam), [['Host', 4, 7]]);
  assert.deepEqual(placesIn(host), []); // nobody is told of themselves, and Sam has not looked yet
  sam.look(0);
  sam.type('zero\none\ntwo\nthree'); // the cursor goes with the typing
  assert.deepEqual(placesIn(host), [['Sam', 5, 5]]);
  assert.deepEqual(placesIn(sam), [['Host', 9, 12]]); // still on "two"
  const late = join(live, 'a.txt', '', { name: 'Late' });
  assert.deepEqual(placesIn(late).sort(), [['Host', 9, 12], ['Sam', 5, 5]]);
  sam.away();
  assert.deepEqual(placesIn(host), []);
  host.peer.close();
  assert.deepEqual(placesIn(late), []);
});

test('cursors end up on the same piece of text for everyone, with delays and dropped connections', async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const rnd = random(seed);
    const live = createLiveDocs(project({ 'a.txt': 'start text' }), { isReadOnly: () => false, onSaved() {} });
    const all = ['A', 'B', 'C'].map((name) => {
      const p = { up: [], down: [], name };
      const connect = () => { p.peer = live.connect((m) => p.down.push(m), { name }); };
      p.c = client('a.txt', 'start text', (m) => p.up.push(m));
      p.drop = () => { p.peer.close(); p.up.length = p.down.length = 0; p.c.offline(); connect(); p.c.open(); };
      connect(); p.c.open();
      return p;
    });
    const deliver = (p) => { if (p.up.length && rnd(2)) p.peer.receive(p.up.shift()); else if (p.down.length) p.c.receive(p.down.shift()); };
    for (let i = 0; i < 120; i++) {
      const p = all[rnd(3)];
      const what = rnd(12);
      if (what < 3) p.c.type(mutate(p.c.view, rnd));
      else if (what === 3) p.c.look(rnd(p.c.view.length + 1), rnd(p.c.view.length + 1));
      else if (what === 4 && !rnd(4)) p.drop();
      else deliver(p);
    }
    for (const p of all) p.c.look(rnd(p.c.view.length + 1), rnd(p.c.view.length + 1));
    const settle = () => { for (let n = 0; n < 500; n++) for (const p of all) { if (p.up.length) p.peer.receive(p.up.shift()); if (p.down.length) p.c.receive(p.down.shift()); } };
    settle(); await pause(45); settle();
    for (const p of all) {
      assert.strictEqual(p.c.view, all[0].c.view);
      for (const q of all) if (q !== p) assert.deepEqual(placesIn(p.c).find(([n]) => n === q.name), [q.name, ...q.c.cursor], `seed ${seed}: ${p.name} sees ${q.name}`);
    }
  }
});

test('who is where: the file and line for everyone, but not a secret file for guests', async () => {
  const live = createLiveDocs(project({ '.env': 'A=1\nB=2', 'a.txt': 'x\ny' }), { isReadOnly: () => false, onSaved() {}, hides: (rel) => rel === '.env' });
  const told = { host: [], sam: [] };
  const host = live.connect((m) => told.host.push(m), { host: true });
  const sam = live.connect((m) => told.sam.push(m), { name: 'Sam', guest: 'id-1' });
  host.receive({ type: 'open', path: '.env' });
  host.receive({ type: 'cursor', path: '.env', rev: 0, cursor: [4, 4] });
  sam.receive({ type: 'open', path: 'a.txt' });
  for (const cursor of ['x', [1], [1, -1], [0, 1.5], { length: 2 }]) sam.receive({ type: 'cursor', path: 'a.txt', rev: 0, cursor }); // nonsense
  sam.receive({ type: 'cursor', path: '.env', rev: 0, cursor: [0, 0] });
  sam.receive({ type: 'cursor', path: 'a.txt', rev: 0, cursor: [2, 999] });
  await pause(300);
  const last = (who) => told[who].filter((m) => m.type === 'people').at(-1).people;
  assert.deepEqual(last('host').map(({ name, path, line, guest }) => [name, path, line, guest]), [['Sam', 'a.txt', 1, 'id-1']]);
  assert.deepEqual(last('sam').map(({ name, path, line, guest }) => [name, path, line, guest]), [['Host', null, null, undefined]]);
  assert.ok(!JSON.stringify(told.sam.filter((m) => m.type !== 'error')).includes('.env'));
  assert.notEqual(last('host')[0].colour, last('sam')[0].colour);
});
