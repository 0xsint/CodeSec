'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createServer } = require('../collab');
const { createJoined, safeRel, clearEmpty } = require('../joined');
const { LiveClient } = require('../ui/live-ot');

const temp = (t, name) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `codesec-${name}-`)); t.after(() => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 })); return d; };
async function until(what, why = 'it did not happen') { for (let i = 0; i < 200; i++) { if (await what()) return; await new Promise((r) => setTimeout(r, 50)); } assert.fail(why); }
const read = (root, rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } };

/** A shared project, and somebody who joined it. */
async function both(t, files, { readOnly = false, approve = false, start = true } = {}) {
  const there = temp(t, 'host');
  for (const [rel, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(there, rel)), { recursive: true }); fs.writeFileSync(path.join(there, rel), body); }
  const host = createServer(there, { readOnly, approve });
  await new Promise((r) => host.server.listen(0, '127.0.0.1', r));
  const sockets = new Set();
  host.server.on('connection', (socket) => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  const { port } = host.server.address();
  const said = [];
  const got = [];
  const state = { ended: null, onLive: () => {} };
  const guest = createJoined({
    link: `http://127.0.0.1:${port}/?token=${host.token}`, name: 'Sam', dir: path.join(temp(t, 'guest'), 'copy'), retryMs: 50, goneMs: 600,
    onProblem: (p) => said.push(p), onLive: (m) => { got.push(m); state.onLive(m); }, onEnded: (why) => { state.ended = why; },
  });
  t.after(() => { guest.leave(); host.close(); });
  if (start) await guest.start();
  return { there, host, sockets, guest, here: guest.root, said, got, state };
}
/** An editor in the joined window with one file open, like vscode-ui/src/live.js. */
function editor({ guest, here, state }, rel) {
  const crlf = read(here, rel).includes('\r\n'); // an editor keeps the line endings
  const e = { text: read(here, rel).replace(/\r\n/g, '\n') };
  e.client = new LiveClient({ path: rel, text: e.text, dirty: false, reloads: true, send: (m) => guest.send(m), onRemote: (_op, text) => { e.text = text; }, onState() {}, onError: (x) => { e.error = x; } });
  state.onLive = (m) => {
    if (m.type === 'offline') e.client.offline(); else if (m.type === 'online') e.client.open();
    else if (m.type === 'save') e.client.save().catch(() => {});
    else if (m.path === rel) e.client.receive(m);
  };
  e.type = (text) => { e.text = text; e.client.edit(text); };
  e.save = () => fs.writeFileSync(path.join(here, rel), crlf ? e.text.replace(/\n/g, '\r\n') : e.text);
  e.client.open();
  return e;
}

test('names from the host cannot leave the folder or become something Git or Windows runs', () => {
  for (const ok of ['a.js', 'src/a b.js', '.gitignore', '.github/x.yml', 'ü/é.md']) assert.equal(safeRel(ok), ok);
  for (const bad of ['', '/a', '../a', 'a/../../b', 'a//b', 'C:/x', 'a\\b', 'a:b', '.git/config', 'x/.GIT/hooks/a', 'git~1/config', '.g\u200cit/config', 'nul', 'con.txt', 'a.', 'a ', 'a\0', null, 5]) assert.equal(safeRel(bad), null, String(bad));
});

test('only copies without any file are cleared away', (t) => {
  const base = temp(t, 'old');
  for (const d of ['empty/p/src', 'kept/p', 'new']) fs.mkdirSync(path.join(base, d), { recursive: true });
  fs.writeFileSync(path.join(base, 'kept/p/mine.js'), '1');
  for (const d of ['empty', 'kept']) fs.utimesSync(path.join(base, d), 1, 1);
  clearEmpty(base);
  clearEmpty(path.join(base, 'none'));
  assert.deepEqual(fs.readdirSync(base).sort(), ['kept', 'new']);
});

test('the copy is exact, and secrets are not in it', async (t) => {
  const bytes = Buffer.from([0, 255, 254, 13, 10, 200]);
  const s = await both(t, { 'a.js': 'x\r\ny\n', 'src/ü.txt': '\ufeffhé', 'pic.png': bytes, '.env': 'PASSWORD=1', 'big.txt': 'x'.repeat(2 * 1024 * 1024 + 1) });
  assert.equal(read(s.here, 'a.js'), 'x\r\ny\n');
  assert.equal(read(s.here, 'src/ü.txt'), '\ufeffhé');
  assert.ok(fs.readFileSync(path.join(s.here, 'pic.png')).equals(bytes));
  assert.equal(read(s.here, '.env'), null);
  assert.equal(read(s.here, 'big.txt'), null);
  assert.match(s.said.join(), /1 file is too large/);
  assert.equal(path.basename(s.here), path.basename(s.there));
});

test('changes and deletions at the host arrive', async (t) => {
  const s = await both(t, { 'a.js': '1', 'b.js': '2', 'c.js': '3' });
  fs.writeFileSync(path.join(s.there, 'a.js'), 'one');
  fs.mkdirSync(path.join(s.there, 'new'));
  fs.writeFileSync(path.join(s.there, 'new/d.js'), '4');
  fs.rmSync(path.join(s.there, 'b.js'));
  await until(() => read(s.here, 'a.js') === 'one' && read(s.here, 'new/d.js') === '4' && read(s.here, 'b.js') === null);
  assert.equal(read(s.here, 'c.js'), '3');
});

test('what is saved here is saved there, also new files and pictures', async (t) => {
  const s = await both(t, { 'a.js': '1' });
  fs.writeFileSync(path.join(s.here, 'a.js'), 'eins ü');
  fs.mkdirSync(path.join(s.here, 'sub'));
  const bytes = Buffer.from([0, 255, 1]);
  fs.writeFileSync(path.join(s.here, 'sub/p.png'), bytes);
  await until(() => read(s.there, 'a.js') === 'eins ü' && read(s.there, 'sub/p.png') !== null && fs.readFileSync(path.join(s.there, 'sub/p.png')).equals(bytes));
  await until(() => s.guest.allSent());
  assert.equal(s.guest.leave(), true);
  assert.equal(fs.existsSync(s.here), false);
});

test('read-only: a change is undone here and never reaches the host', async (t) => {
  const s = await both(t, { 'a.js': '1' }, { readOnly: true });
  fs.writeFileSync(path.join(s.here, 'a.js'), 'mine');
  fs.writeFileSync(path.join(s.here, 'new.js'), 'mine');
  await until(() => read(s.here, 'a.js') === '1');
  assert.match(s.said.join(), /read-only/);
  assert.equal(read(s.there, 'a.js'), '1');
  assert.equal(read(s.there, 'new.js'), null);
  assert.equal(s.guest.leave(), false); // new.js is only here
  assert.equal(read(s.here, 'new.js'), 'mine');
});

test('a file deleted here comes back, as guests cannot delete', async (t) => {
  const s = await both(t, { 'a.js': '1' });
  fs.rmSync(path.join(s.here, 'a.js'));
  await until(() => read(s.here, 'a.js') === '1');
  assert.equal(read(s.there, 'a.js'), '1');
});

test('typing in an open file is shared, and saving saves it on both sides', async (t) => {
  const s = await both(t, { 'a.js': 'one\r\ntwo\r\n' });
  const e = editor({ ...s }, 'a.js');
  await until(() => e.client.synced);
  e.type('zero\none\ntwo\n');
  e.save();
  await until(() => read(s.there, 'a.js') === 'zero\r\none\r\ntwo\r\n');
  await until(() => read(s.here, 'a.js') === 'zero\r\none\r\ntwo\r\n' && !e.client.dirty);
  // The host types and saves: here the text changes first, then the file.
  let peer = null;
  const h = new LiveClient({ path: 'a.js', text: 'zero\none\ntwo\n', dirty: false, send: (m) => peer.receive(m), onRemote() {}, onState() {}, onError: (x) => assert.fail(x) });
  peer = s.host.live.connect((m) => { if (m.path) h.receive(m); }, { host: true });
  h.open();
  h.edit('Hzero\none\ntwo\n');
  await until(() => e.text.startsWith('Hzero'));
  assert.ok(!read(s.here, 'a.js').startsWith('H'));
  await h.save();
  await until(() => read(s.here, 'a.js') === 'Hzero\r\none\r\ntwo\r\n');
  assert.equal(e.text, 'Hzero\none\ntwo\n');
  assert.equal(read(s.there, 'a.js'), 'Hzero\r\none\r\ntwo\r\n');
});

test('saved and closed at once, it still arrives', async (t) => {
  const s = await both(t, { 'a.js': 'one\n' });
  const e = editor(s, 'a.js');
  await until(() => e.client.synced);
  e.type('two\n');
  e.save();
  e.client.stop();
  s.guest.send({ type: 'close', path: 'a.js' });
  await until(() => read(s.there, 'a.js') === 'two\n');
  await new Promise((r) => setTimeout(r, 700));
  assert.equal(read(s.here, 'a.js'), 'two\n');
});

test('after a lost connection, what was typed and saved meanwhile arrives', async (t) => {
  const s = await both(t, { 'a.js': 'one\n', 'b.js': 'b' });
  const e = editor(s, 'a.js');
  await until(() => e.client.synced);
  const [g] = s.host.guests;
  assert.equal(g.name, 'Sam');
  for (const socket of s.sockets) socket.destroy();
  await until(() => s.got.some((m) => m.type === 'offline'));
  e.type('two\n');
  e.save();
  fs.writeFileSync(path.join(s.here, 'b.js'), 'bb');
  await until(() => read(s.there, 'a.js') === 'two\n' && read(s.there, 'b.js') === 'bb');
  assert.ok(s.got.some((m) => m.type === 'online'));
  assert.equal(e.text, 'two\n');
});

test('the host decides who comes in, and can end it; the copy then stays', async (t) => {
  const s = await both(t, { 'a.js': '1' }, { approve: true, start: false });
  const started = s.guest.start();
  await until(() => s.host.guests.length === 1);
  assert.deepEqual(s.host.guests.map(({ name, state }) => [name, state]), [['Sam', 'waiting']]);
  const { id } = s.host.guests[0];
  s.host.decide(id, true);
  const root = await started;
  s.host.decide(id, false);
  await until(() => s.state.ended);
  assert.equal(s.got.at(-1).type, 'stopped');
  assert.equal(read(root, 'a.js'), '1');
});

test('turned away, nothing is left here', async (t) => {
  const s = await both(t, { 'a.js': '1' }, { approve: true, start: false });
  const started = s.guest.start();
  started.catch(() => {});
  await until(() => s.host.guests.length === 1);
  s.host.decide(s.host.guests[0].id, false);
  await assert.rejects(started, /did not let you in/);
  assert.equal(s.guest.root, null);
});

test('when the host stops sharing, it ends', async (t) => {
  const s = await both(t, { 'a.js': '1' });
  s.host.close();
  await until(() => s.state.ended);
  assert.match(s.state.ended, /stopped sharing/);
});

test('when the host is gone without a word, it ends after a while', async (t) => {
  const s = await both(t, { 'a.js': '1' });
  s.host.server.close();
  for (const socket of s.sockets) socket.destroy();
  await until(() => s.state.ended);
  assert.match(s.state.ended, /has ended/);
});

test('a host that lies about names writes nothing outside, and an old one is told apart', async (t) => {
  const dir = temp(t, 'evil');
  let v = '1';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const files = ['../../evil.txt', '.git/config', 'ok.txt', 'OK.txt'].map((p) => ({ name: 'x', path: p, type: 'file', size: 1, v }));
    if (url.pathname === '/api/join') res.end('{"state":"in","guest":"g"}');
    else if (url.pathname === '/api/tree') res.end(JSON.stringify({ tree: { name: '..', children: files } }));
    else res.end('data');
  });
  const real = createServer(dir, {});
  server.on('upgrade', (req, socket, head) => { req.url = `/ws?token=${real.token}`; real.server.emit('upgrade', req, socket, head); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { real.close(); server.close(); server.closeAllConnections(); });
  const base = temp(t, 'evilguest');
  const make = (n) => createJoined({ link: `http://127.0.0.1:${server.address().port}/?token=abcdef123`, name: 'S', dir: path.join(base, n, 'in') });
  const guest = make('a');
  const root = await guest.start();
  assert.deepEqual(fs.readdirSync(base, { recursive: true }).map((x) => path.basename(x)).sort(), ['a', 'in', 'ok.txt', 'shared project']);
  assert.equal(path.basename(root), 'shared project');
  guest.leave();
  v = undefined;
  await assert.rejects(make('b').start(), /older CodeSec/);
});
