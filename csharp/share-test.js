'use strict';
// Sharing, joining, Discord, tunnels and the debugger of the C# version, against the JavaScript version as the other side.
//   dotnet build csharp/CodeSec.Tests -c Release && node csharp/share-test.js
const test = require('node:test');
const codexTest = require('./codex-test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { createServer } = require('../collab');
const { createJoined } = require('../joined');
const { LiveClient } = require('../ui/live-ot');
const { backend } = require('./backend-help');

const pause = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function until(what, why = 'it did not happen') { for (let i = 0; i < 300; i++) { const r = await what(); if (r) return r; await pause(25); } return assert.fail(typeof why === 'function' ? why() : why); }
const read = (root, rel) => { try { return fs.readFileSync(path.join(root, rel), 'utf8'); } catch { return null; } };
const FILES = { 'a.txt': 'one\ntwo\nthree\n', 'w.txt': 'x\r\ny\r\n', 'src/b.js': 'let b;\n', '.env': 'KEY=hunter2', 'node_modules/x/i.js': '1', 'pic.bin': Buffer.from([0, 255, 254, 10]) };

/** C# shares a project. */
async function host(t, { readOnly = false, approve = false, ...settings } = {}, env = {}) {
  const b = await backend(t, FILES, { collab: { approve, ...settings.collab }, ...settings.more }, env);
  const share = await b.ask('collab-start', { readOnly });
  const base = `http://127.0.0.1:${share.port}`;
  const api = async (what, { method = 'GET', body, token = share.token, ...q } = {}) => { const r = await fetch(`${base}/api/${what}?${new URLSearchParams({ token, ...q })}`, { method, body }); const text = await r.text(); let json; try { json = JSON.parse(text); } catch { /* a file */ } return { status: r.status, text, json }; };
  return { ...b, share, base, api };
}
/** A page of a guest, as in a browser. */
async function page(h, query = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${h.share.port}/ws?${new URLSearchParams({ token: h.share.token, ...query })}`);
  const got = [];
  const on = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); got.push(m); for (const f of on) f(m); };
  await new Promise((yes, no) => { ws.onopen = yes; ws.onerror = () => no(new Error('refused')); });
  return { ws, got, on, send: (m) => ws.send(JSON.stringify(m)), first: (type) => until(() => got.find((m) => m.type === type), `no ${type}`) };
}
function editor(rel, send, listen, more = {}) {
  const e = { text: more.text || '', errors: [] };
  e.client = new LiveClient({ path: rel, text: e.text, dirty: false, send, onRemote: (_op, text) => { e.text = text; }, onState() {}, onError: (x) => e.errors.push(x), ...more });
  listen((m) => { if (m.path === rel) e.client.receive(m); });
  e.type = (text) => { e.text = text; e.client.edit(text); };
  e.client.open();
  return e;
}

test('a browser: the token, files, secrets, writing, changes and the invitation', async (t) => {
  const h = await host(t);
  assert.strictEqual((await h.api('auth', { token: 'wrong' })).status, 401);
  assert.strictEqual((await h.api('auth')).json.readOnly, false);
  const { tree } = (await h.api('tree')).json;
  assert.deepStrictEqual(tree.children.map((c) => [c.name, c.type, !!c.secret]), [['src', 'dir', false], ['.env', 'file', true], ['a.txt', 'file', false], ['pic.bin', 'file', false], ['w.txt', 'file', false]]);
  assert.deepStrictEqual(h.share.secrets, ['.env']);
  assert.strictEqual((await h.api('file', { path: 'a.txt' })).json.content, FILES['a.txt']);
  for (const p of ['.env', 'src/../.env', '.ENV', './.env', '.git/config']) { const r = await h.api('file', { path: p }); assert.strictEqual(r.status, 403, p); assert.ok(!r.text.includes('hunter2')); }
  if (process.platform === 'win32') assert.strictEqual((await h.api('file', { path: '.env::$DATA' })).status, 403);
  for (const p of ['../data/codesec-settings.json', path.join(h.data, 'codesec-settings.json'), 'none.txt']) { const r = await h.api('file', { path: p }); assert.ok(r.status >= 400, p); assert.ok(!r.text.includes(h.dir), r.text); }
  assert.strictEqual((await h.api('file', { method: 'POST', body: 'changed', path: 'a.txt' })).status, 200);
  assert.strictEqual(read(h.root, 'a.txt'), 'changed');
  assert.strictEqual((await h.api('file', { method: 'POST', body: 'n', path: 'new/c.txt', create: '1' })).status, 200);
  assert.strictEqual((await h.api('file', { method: 'POST', body: 'n', path: 'new/c.txt', create: '1' })).status, 409);
  assert.strictEqual((await h.api('file', { method: 'POST', body: 'n', path: '../evil.txt', create: '1' })).status, 403);
  assert.strictEqual((await h.api('file', { method: 'POST', body: 'x'.repeat(5e6), path: 'a.txt' }).catch(() => ({ status: 400 }))).status, 400);
  assert.strictEqual(read(h.root, 'a.txt'), 'changed');
  assert.strictEqual((await h.api('mkdir', { method: 'POST', path: 'e/f' })).status, 200);
  assert.ok(fs.existsSync(path.join(h.root, 'e/f')));
  assert.deepStrictEqual((await h.api('changes', { since: 0 })).json.changes.slice(0, 1).map((c) => c.path), ['a.txt']);
  const html = await (await fetch(`${h.base}/`, { headers: { 'x-forwarded-proto': 'https' } })).text();
  assert.match(html, /og:image" content="https:\/\/127\.0\.0\.1:\d+\/invite\.png\?v=2"/);
  assert.ok(html.includes('class LiveClient') && !html.includes(h.root) && !html.includes('/*live-ot*/'));
  assert.strictEqual((await fetch(`${h.base}/invite.png`)).headers.get('content-type'), 'image/png');
  const jump = await fetch(`${h.base}/_discord/join?secret=${encodeURIComponent(`https://x.y/?token=${h.share.askToken}`)}`, { redirect: 'manual' });
  assert.strictEqual(jump.headers.get('location'), `/?token=${h.share.askToken}`);
  assert.strictEqual((await fetch(`${h.base}/_discord/join?secret=${encodeURIComponent('https://x.y/?token=abcdefgh')}`)).status, 404);
  await until(() => h.events.some((e) => e[0] === 'scanned' && e[1].fromCollab));
  await h.ask('collab-stop');
  assert.strictEqual(await h.ask('collab-status'), null);
  await assert.rejects(fetch(h.base));
});

test('the host decides who comes in, who edits, and who leaves', async (t) => {
  const h = await host(t, { approve: true, readOnly: true });
  assert.strictEqual((await h.api('tree')).status, 403);
  await assert.rejects(page(h));
  assert.strictEqual((await h.api('join', { method: 'POST' })).json.state, 'name');
  const sam = (await h.api('join', { method: 'POST', name: ' S\u202eam😀\u0000 ' })).json;
  assert.strictEqual(sam.state, 'waiting');
  await until(() => h.events.some((e) => e[0] === 'said' && e[1] === 'attention'));
  const list = (await h.ask('collab-status')).guestList;
  assert.deepStrictEqual(list.map((g) => [g.name, g.state, g.readOnly]), [['Sam😀', 'waiting', true]]);
  await assert.rejects(page(h, { guest: sam.guest }));
  for (let i = 0; i < 4; i++) await h.api('join', { method: 'POST', name: `n${i}` });
  assert.strictEqual((await h.api('join', { method: 'POST', name: 'late' })).json.state, 'full');
  await h.ask('collab-guest', list[0].id, true);
  assert.strictEqual((await h.api('join', { method: 'POST', guest: sam.guest })).json.state, 'in');
  const p = await page(h, { guest: sam.guest });
  assert.strictEqual((await p.first('hello')).readOnly, true);
  const save = () => h.api('file', { method: 'POST', body: 'sam', path: 'a.txt', guest: sam.guest });
  assert.strictEqual((await save()).status, 403);
  await h.ask('collab-guest-readonly', list[0].id, false);
  assert.strictEqual((await p.first('mode')).readOnly, false);
  assert.strictEqual((await save()).status, 200);
  await h.ask('collab-set-readonly', true);
  assert.strictEqual((await save()).status, 403);
  const settings = await h.ask('settings-get');
  await h.ask('settings-set', { ...settings, collab: { ...settings.collab, approve: false } });
  assert.strictEqual((await h.api('auth')).status, 200);
  assert.strictEqual((await h.api('auth', { token: h.share.askToken })).status, 403); // a stranger always has to ask
  await h.ask('collab-guest', list[0].id, false);
  await p.first('removed');
  await until(() => p.ws.readyState === 3);
  assert.strictEqual((await h.api('tree', { guest: sam.guest })).status, 403);
});

test('many type at once, with the host, and all have the same text; saving keeps the line ends', async (t) => {
  const h = await host(t);
  const pages = [await page(h), await page(h), await page(h)];
  const all = pages.map((p) => editor('w.txt', p.send, (f) => p.on.push(f)));
  let from = 0;
  const mine = editor('w.txt', (m) => h.ask('collab-live-send', m), (f) => { const look = setInterval(() => { for (; from < h.events.length; from++) if (h.events[from][0] === 'collab-live') f(h.events[from][1]); }, 5); t.after(() => clearInterval(look)); }, { text: 'x\ny\n' });
  all.push(mine);
  await until(() => all.every((e) => e.client.synced), () => JSON.stringify(all.map((e) => [e.client.synced, e.text])));
  let seed = 7;
  const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  for (let i = 0; i < 400; i++) {
    const e = all[rnd(all.length)];
    const now = [...e.text]; // an editor does not cut an emoji in half
    now.splice(rnd(now.length + 1), rnd(4), ['q', 'new\n', '😀', ''][rnd(4)]);
    e.type(now.join(''));
    e.client.look(rnd(e.text.length + 1));
    if (i % 10 === 0) await pause(8);
  }
  await until(() => all.every((e) => e.client.synced) && new Set(all.map((e) => e.text)).size === 1, () => JSON.stringify(all.map((e) => [e.text.length, e.client.synced, e.errors])));
  assert.deepStrictEqual(all.flatMap((e) => e.errors), []);
  assert.strictEqual(read(h.root, 'w.txt'), 'x\r\ny\r\n');
  await until(() => all[0].client.others.size === 3, () => JSON.stringify([...all[0].client.others.values()]));
  const people = pages[0].got.filter((m) => m.type === 'people').pop().people;
  assert.ok(people.some((p) => p.name === 'Host' && p.path === 'w.txt' && Number.isInteger(p.line)));
  assert.ok(people.every((p) => !('guest' in p)));
  await all[1].client.save();
  assert.strictEqual(read(h.root, 'w.txt'), all[0].text.replace(/\n/g, '\r\n'));
  pages[0].send({ type: 'open', path: '.env' });
  assert.match((await pages[0].first('error')).message, /secret/);
  fs.writeFileSync(path.join(h.root, 'w.txt'), 'from outside\r\n');
  await until(() => all.every((e) => e.text === 'from outside\n'), () => JSON.stringify(all.map((e) => e.text.slice(0, 40))));
  pages[2].ws.send('x'.repeat(10)); // not JSON: only that page is gone
  await until(() => pages[2].ws.readyState === 3);
  assert.strictEqual((await h.ask('collab-status')).guests, 2);
});

test('everyone chooses the colour of their own cursor, the host too, and only a colour is taken', async (t) => {
  const h = await host(t);
  const [sam, kim] = [await page(h), await page(h)];
  const live = () => h.events.filter((e) => e[0] === 'collab-live').map((e) => e[1]);
  const seen = (got, find) => { const last = got.filter((m) => m.type === 'people').pop(); return last && last.people.find(find); };
  const given = (await sam.first('hello')).colour;
  assert.ok(Number.isInteger(given));
  for (const p of [sam, kim]) p.send({ type: 'open', path: 'a.txt' });
  await kim.first('doc');
  sam.send({ type: 'cursor', path: 'a.txt', rev: 0, cursor: [1, 2] });
  await until(() => kim.got.some((m) => m.type === 'cursor' && m.colour === given));
  sam.send({ type: 'colour', colour: '#12aBcd' });
  await until(() => kim.got.some((m) => m.type === 'cursor' && m.colour === '#12aBcd' && m.cursor[0] === 1), 'the cursor in its new colour');
  await until(() => seen(kim.got, (p) => p.colour === '#12aBcd') && seen(live(), (p) => p.colour === '#12aBcd'), 'the new colour for all');
  for (const colour of ['red', '#12345', '#1234567', '#12345g', '#fff;}*{}', 5, {}, ['#123456'], true]) sam.send({ type: 'colour', colour });
  await h.ask('collab-live-send', { type: 'colour', colour: '#ff0000' });
  await until(() => seen(kim.got, (p) => p.name === 'Host').colour === '#ff0000', 'the colour of the host');
  assert.ok(seen(kim.got, (p) => p.colour === '#12aBcd'));
  sam.send({ type: 'colour', colour: null });
  await until(() => seen(kim.got, (p) => p.name !== 'Host').colour === given, 'the one that was given');
});

test('the JavaScript CodeSec joins a project shared from C#', async (t) => {
  const h = await host(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-guest-'));
  const said = []; let why = null;
  const guest = createJoined({ link: `${h.base}/?token=${h.share.token}`, name: 'Kim', dir: path.join(dir, 'copy'), retryMs: 50, onProblem: (p) => said.push(p), onEnded: (w) => { why = w; } });
  t.after(() => { guest.leave(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  await guest.start();
  assert.deepStrictEqual(fs.readdirSync(guest.root, { recursive: true }).map((f) => f.replace(/\\/g, '/')).sort(), ['a.txt', 'pic.bin', 'src', 'src/b.js', 'w.txt']);
  assert.ok(fs.readFileSync(path.join(guest.root, 'pic.bin')).equals(FILES['pic.bin']));
  fs.writeFileSync(path.join(guest.root, 'src/b.js'), 'let c;\n');
  await until(() => read(h.root, 'src/b.js') === 'let c;\n');
  fs.writeFileSync(path.join(h.root, 'a.txt'), 'host');
  await until(() => read(guest.root, 'a.txt') === 'host');
  fs.rmSync(path.join(h.root, 'a.txt'));
  await until(() => read(guest.root, 'a.txt') === null);
  await h.ask('collab-stop');
  await until(() => why);
  assert.match(why, /stopped sharing/);
  assert.deepStrictEqual(said, []);
});

/** JavaScript shares a project, and C# joins it. */
async function guest(t, opts = {}) {
  const there = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-there-'));
  for (const [rel, body] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(there, rel)), { recursive: true }); fs.writeFileSync(path.join(there, rel), body); }
  const js = createServer(there, { readOnly: false, ...opts });
  await new Promise((r) => { js.server.listen(0, '127.0.0.1', r); });
  const sockets = new Set();
  js.server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  const b = await backend(t, { 'own.txt': '1' });
  t.after(() => { js.close(); fs.rmSync(there, { recursive: true, force: true, maxRetries: 5 }); });
  const link = `http://127.0.0.1:${js.server.address().port}/?token=${js.token}`;
  const folder = async () => (await b.ask('collab-status')).joined.folder;
  return { b, js, there, link, sockets, folder, problems: () => b.events.filter((e) => e[0] === 'problem').map((e) => e[1]) };
}

test('C# joins a project shared from JavaScript, and both sides stay the same', async (t) => {
  const { b, js, there, link, sockets, folder, problems } = await guest(t);
  await assert.rejects(b.ask('join-start', 'https://example.com', 'Kim'), /not a CodeSec share link/);
  await assert.rejects(b.ask('join-start', link, ' '), /name first/);
  await b.ask('join-start', `codesec://join?link=${encodeURIComponent(link)}`, 'Kim');
  const here = await folder();
  assert.deepStrictEqual(fs.readdirSync(here, { recursive: true }).map((f) => f.replace(/\\/g, '/')).sort(), ['a.txt', 'pic.bin', 'src', 'src/b.js', 'w.txt']);
  assert.ok(fs.readFileSync(path.join(here, 'pic.bin')).equals(FILES['pic.bin']));
  assert.strictEqual((await b.ask('settings-get')).collab.name, 'Kim');
  await assert.rejects(b.ask('collab-start', { readOnly: true }), /somebody else/);

  await b.ask('write-file', 'src/b.js', 'let c;\n');
  await until(() => read(there, 'src/b.js') === 'let c;\n');
  fs.mkdirSync(path.join(here, 'deep/er'), { recursive: true });
  fs.writeFileSync(path.join(here, 'deep/er/n.txt'), 'new');
  await until(() => read(there, 'deep/er/n.txt') === 'new');
  fs.writeFileSync(path.join(there, 'a.txt'), 'host\n');
  await until(() => read(here, 'a.txt') === 'host\n');
  fs.rmSync(path.join(here, 'a.txt'));
  await until(() => read(here, 'a.txt') === 'host\n');
  assert.ok(problems().some((p) => /only the host can delete/.test(p)));

  // Typing in an open file, a lost connection, and saving.
  let from = 0; let e = null;
  const look = setInterval(() => { for (; from < b.events.length; from++) { const [name, m] = b.events[from]; if (name !== 'collab-live' || !e) continue; if (m.type === 'offline') e.client.offline(); else if (m.type === 'online') e.client.open(); else if (m.type === 'save') e.client.save().catch(() => {}); else if (m.path === 'w.txt') e.client.receive(m); } }, 5);
  t.after(() => clearInterval(look));
  from = b.events.length;
  e = editor('w.txt', (m) => b.ask('collab-live-send', m), () => {}, { text: 'x\ny\n', reloads: true });
  await until(() => e.client.synced);
  let theirs = ''; const peer = js.live.connect((m) => { if (m.type === 'doc') theirs = m.text; }, { host: true });
  e.type('x\ny\nz\n');
  await until(() => { peer.receive({ type: 'open', path: 'w.txt' }); return theirs === 'x\ny\nz\n'; });
  assert.strictEqual(read(there, 'w.txt'), 'x\r\ny\r\n');
  await b.ask('write-file', 'w.txt', 'x\r\ny\r\nz\r\n');
  await b.ask('collab-live-sync');
  await until(() => read(there, 'w.txt') === 'x\r\ny\r\nz\r\n');
  for (const s of sockets) s.destroy();
  e.type('x\ny\nz\nmore\n');
  await until(() => problems().some((p) => /was lost/.test(p)));
  await until(() => problems().some((p) => /Connected to .* again/.test(p)), () => problems().join('\n'));
  await until(() => { peer.receive({ type: 'open', path: 'w.txt' }); return theirs === 'x\ny\nz\nmore\n'; });
  assert.strictEqual(js.guests[0].name, 'Kim');

  const copy = path.dirname(here);
  js.setReadOnly(true);
  await until(() => problems().some((p) => /read-only for you\.$/.test(p)));
  await b.ask('write-file', 'src/b.js', 'nope');
  await until(() => read(here, 'src/b.js') === 'let c;\n');
  assert.strictEqual(read(there, 'src/b.js'), 'let c;\n');
  await b.ask('open-path', b.root); // another project ends it
  await until(() => !fs.existsSync(copy), () => fs.readdirSync(here, { recursive: true }).join());
  assert.strictEqual(await b.ask('collab-status'), null);
});

test('C# waits for the host, is turned away, and keeps the copy when the host ends it', async (t) => {
  const { b, js, link, folder } = await guest(t, { approve: true });
  const first = b.ask('join-start', link, 'Kim');
  const refused = assert.rejects(first, /did not let you in/);
  await until(() => js.guests[0]);
  js.decide(js.guests[0].id, false);
  await refused;
  assert.ok(!fs.existsSync(path.join(b.data, 'joined')) || !fs.readdirSync(path.join(b.data, 'joined')).length);
  const second = b.ask('join-start', link, 'Kim');
  await until(() => js.guests[0]);
  js.decide(js.guests[0].id, true);
  await second;
  const here = await folder();
  js.decide(js.guests[0].id, false);
  assert.match((await b.until('join-ended')).why, /ended your visit/);
  assert.strictEqual(read(here, 'a.txt'), FILES['a.txt']);
  await b.ask('join-leave');
  const third = b.ask('join-start', link, 'Kim');
  const stopped = assert.rejects(third, /Stopped/);
  await until(() => js.guests.some((g) => g.state === 'waiting'));
  await b.ask('join-cancel');
  await stopped;
});

test('guests talk to Vix, who has no tools there', async (t) => {
  const http = require('http');
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const d of req) body += d;
    const m = { name: 'vix:latest', size: 1, size_vram: 1, details: { parameter_size: '7.6B', quantization_level: 'Q4_K_M' } };
    if (req.url !== '/api/chat') return res.end(JSON.stringify({ models: [m] }));
    seen.push(JSON.parse(body));
    return res.end(`${JSON.stringify({ message: { content: 'Hi! ' } })}\n${JSON.stringify({ message: { content: '<tool name="run_command"><arg name="command">calc</arg></tool>' }, done: true })}\n`);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const h = await host(t, { more: { ai: { endpoint: `http://127.0.0.1:${server.address().port}` } } });
  const p = await page(h);
  if (!(await p.first('hello')).vix) await until(() => p.got.some((m) => m.type === 'vix-on' && m.on));
  p.send({ type: 'vix-ask', id: 3, text: 'hello', file: { name: 'a.txt', text: 'one' } });
  const done = await until(() => p.got.find((m) => m.type === 'vix' && m.done));
  assert.deepStrictEqual([done.id, done.text], [3, 'Hi!']);
  assert.match(seen[0].messages[0].content, /Here you can only chat/);
  const settings = await h.ask('settings-get');
  await h.ask('settings-set', { ...settings, vix: { ...settings.vix, guests: false } });
  await until(() => p.got.some((m) => m.type === 'vix-on' && !m.on));
  p.send({ type: 'vix-ask', id: 4, text: 'hello' });
  assert.match((await until(() => p.got.find((m) => m.id === 4 && m.done))).error, /not available/);
});

test('guests talk to Codex, which can only talk there', { skip: !codexTest.installed && 'Codex is not installed' }, async (t) => {
  const { say, run, patch } = codexTest;
  const secret = path.join(os.tmpdir(), `codesec-secret-${crypto.randomUUID()}.txt`); fs.writeFileSync(secret, 'TOPSECRET\n'); t.after(() => fs.rmSync(secret, { force: true }));
  const plays = [[say('Hi there.')], [say('Again.')]];
  const tries = [run(`cat ${secret}`), patch(`*** Begin Patch\n*** Update File: ${secret}\n@@\n-TOPSECRET\n+x\n*** End Patch`)];
  const m = await codexTest.model(plays);
  t.after(m.close);
  const mine = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-mine-')); fs.writeFileSync(path.join(mine, 'AGENTS.md'), 'PRIVATE-NOTE'); t.after(() => fs.rmSync(mine, { recursive: true, force: true, maxRetries: 9, retryDelay: 200 }));
  const h = await host(t, {}, { CODEX_HOME: mine, CODESEC_TEST_CODEX: `model = "gpt-5.5"\nmodel_provider = "here"\nmodel_providers.here.name = "here"\nmodel_providers.here.base_url = "http://127.0.0.1:${m.port}/v1"\nmodel_providers.here.wire_api = "responses"\n` });
  const p = await page(h);
  assert.strictEqual((await p.first('hello')).codex, false, 'off until the host turns it on');
  p.send({ type: 'codex-ask', id: 1, text: 'hello' });
  assert.match((await until(() => p.got.find((x) => x.type === 'codex' && x.done))).error, /not available/);
  assert.deepStrictEqual(await h.ask('codex-guests', true), { on: true, ready: true, error: '' });
  await until(() => p.got.some((x) => x.type === 'codex-on' && x.on));
  const ask = async (id, text, more) => { p.send({ type: 'codex-ask', id, text, ...more }); return until(() => p.got.find((x) => x.type === 'codex' && x.id === id && x.done)); };
  assert.strictEqual((await ask(2, 'hello', { file: { name: 'a.txt', text: 'one' } })).text, 'Hi there.');
  assert.strictEqual((await ask(3, 'more')).text, 'Again.');
  assert.match(JSON.stringify(m.seen[1].input), /open_file[^]*one[^]*Hi there[^]*more/, 'it goes on with the conversation');
  const first = JSON.stringify(m.seen[0]);
  for (const no of ['PRIVATE-NOTE', os.userInfo().username, 'exec_command', 'view_image']) assert.ok(!first.includes(no), no);
  // Neither works without an environment: the first can change nothing, the second finds nothing.
  assert.deepStrictEqual(m.seen[0].tools.map((x) => x.name || x.type).filter((x) => !['apply_patch', 'tool_search'].includes(x)), []);
  for (const id of [4, 5]) { plays.splice(0, plays.length, [tries[id - 4]]); const r = await ask(id, 'read it'); // whether the model is asked once more, before the answer is ended, differs
    assert.match(r.error, /tried to use a tool/); }
  assert.ok(!JSON.stringify(p.got).includes('SECRET') && !JSON.stringify(m.seen.map((s) => s.input.filter((x) => /output/.test(x.type)))).includes('TOPSECRET'));
  assert.strictEqual(fs.readFileSync(secret, 'utf8'), 'TOPSECRET\n');
  assert.ok(!fs.existsSync(path.join(mine, 'auth.json')) && !fs.existsSync(path.join(mine, 'sessions')));
  await h.ask('codex-guests', false);
  await until(() => p.got.filter((x) => x.type === 'codex-on').at(-1).on === false);
  assert.match((await ask(7, 'hello')).error, /not available/);
});

// Newer models are told of their tools in the conversation itself, and call them from a script.
test('guests talk to Codex with a newer model, and it runs only what the host allows', { skip: !codexTest.installed && 'Codex is not installed' }, async (t) => {
  const { say } = codexTest;
  let n = 0;
  const script = (command) => ({ type: 'custom_tool_call', id: `s${++n}`, call_id: `k${n}`, name: 'exec', input: `const r = await tools.run_command(${JSON.stringify({ command })}); text(r);` });
  const direct = (command) => ({ type: 'function_call', id: `s${++n}`, call_id: `k${n}`, name: 'run_command', arguments: JSON.stringify({ command }) });
  const m = await codexTest.model([[say('Hi there.')], [script('echo no')], [say('I cannot.')],
    [script('echo made > made.txt; echo printed')], [say('Made it.')],
    [direct('echo bad > bad.txt')], [direct('echo bad > bad2.txt')], [say('Then not.')],
    [direct('echo \u202e hidden > bad.txt')], [say('Hm.')],
    [direct('echo bad > bad.txt')], [say('Only talk.')]]);
  t.after(m.close);
  const h = await host(t, {}, { CODESEC_TEST_CODEX: `model = "gpt-6.3-astra"\nmodel_provider = "here"\nmodel_providers.here.name = "here"\nmodel_providers.here.base_url = "http://127.0.0.1:${m.port}/v1"\nmodel_providers.here.wire_api = "responses"\n` });
  const p = await page(h);
  await p.first('hello');
  await h.ask('codex-guests', true);
  await until(() => p.got.some((x) => x.type === 'codex-on' && x.on));
  const send = (id, text) => p.send({ type: 'codex-ask', id, text });
  const done = (id) => until(() => p.got.find((x) => x.type === 'codex' && x.id === id && x.done));
  const asks = () => h.events.filter((e) => e[0] === 'codex-guests-ask' && !e[1].gone).map((e) => e[1]);
  const asked = (nth) => until(() => asks()[nth - 1]);
  const there = (f) => fs.existsSync(path.join(h.root, f));
  send(1, 'hello');
  assert.strictEqual((await done(1)).text, 'Hi there.');
  assert.ok(m.seen[0].input.some((i) => i.type === 'additional_tools'), 'this is a model of that kind');
  assert.ok(!JSON.stringify(m.seen[0]).includes('run_command'), 'no commands until the host turns them on');
  send(2, 'run it'); assert.strictEqual((await done(2)).text, 'I cannot.');
  assert.strictEqual(asks().length, 0);

  assert.strictEqual(await h.ask('codex-guests-commands', true), true);
  send(3, 'make it');
  const first = await asked(1);
  assert.strictEqual(first.command, 'echo made > made.txt; echo printed');
  assert.strictEqual(first.folder, h.root);
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(!there('made.txt'), 'not before the host has agreed');
  await h.ask('codex-guests-answer', first.id, true);
  assert.strictEqual((await done(3)).text, 'Made it.');
  assert.ok(there('made.txt'));
  assert.match(JSON.stringify(m.seen[4].input), /exit code: 0[^]*printed/);
  assert.ok(p.got.some((x) => /^Codex runs: echo made/.test(x.note || '')));

  send(4, 'and this'); await h.ask('codex-guests-answer', (await asked(2)).id, false);
  assert.strictEqual((await done(4)).text, 'Then not.');
  assert.strictEqual(asks().length, 2, 'after a no, it is not asked again for that answer');
  send(5, 'hide it'); assert.strictEqual((await done(5)).text, 'Hm.');
  assert.strictEqual(asks().length, 2, 'text that turns around what is shown is not even asked about');

  // A guest who stops takes the question away, and a late yes does nothing.
  send(6, 'again'); const late = await asked(3);
  p.send({ type: 'codex-stop' }); await done(6);
  await until(() => h.events.some((e) => e[0] === 'codex-guests-ask' && e[1].gone && e[1].id === late.id));
  await h.ask('codex-guests-answer', late.id, true);
  // Who may only read has no commands.
  await h.ask('collab-set-readonly', true); await new Promise((r) => setTimeout(r, 200));
  const before = m.seen.length;
  send(7, 'hello'); assert.strictEqual((await done(7)).text, 'Only talk.');
  assert.ok(!JSON.stringify(m.seen.slice(before).map((s) => s.input.filter((i) => i.type === 'additional_tools'))).includes('run_command'));
  assert.ok(!there('bad.txt') && !there('bad2.txt'));
});

test('Discord shows the project and a link that always asks, and hands over an invite', async (t) => {
  const name = `codesec-discord-${crypto.randomUUID()}`;
  const at = process.platform === 'win32' ? `\\\\?\\pipe\\${name}` : path.join(os.tmpdir(), name);
  const frame = (op, data) => { const b = Buffer.from(JSON.stringify(data)); const h = Buffer.alloc(8); h.writeInt32LE(op, 0); h.writeInt32LE(b.length, 4); return Buffer.concat([h, b]); };
  const got = []; let client;
  const server = net.createServer((s) => {
    client = s; let buf = Buffer.alloc(0);
    s.on('error', () => {});
    s.on('data', (d) => { buf = Buffer.concat([buf, d]); while (buf.length >= 8 && buf.length >= 8 + buf.readInt32LE(4)) { const n = buf.readInt32LE(4); const m = JSON.parse(buf.subarray(8, 8 + n)); got.push(m); if (buf.readInt32LE(0) === 0) s.write(frame(1, { cmd: 'DISPATCH', evt: 'READY' })); buf = buf.subarray(8 + n); } });
  });
  await new Promise((r) => { server.listen(at, r); });
  t.after(() => { if (client) client.destroy(); server.close(); });
  const h = await host(t, { more: { discord: { enable: true, names: true, invite: true, appId: '123456789012345678' } } }, { CODESEC_DISCORD: process.platform === 'win32' ? name : at });
  assert.ok(h.events.some((e) => e[0] === 'said' && e[1] === 'links discord-123456789012345678 True'));
  await h.ask('discord-file', 'src/b.js');
  const last = () => { const a = got.filter((m) => m.cmd === 'SET_ACTIVITY').pop(); return a && a.args.activity; };
  await until(() => last() && last().buttons && last().details === 'Editing b.js', () => JSON.stringify(got));
  assert.strictEqual(got[0].client_id, '123456789012345678');
  assert.ok(last().buttons[0].url.endsWith(`/?token=${h.share.askToken}`));
  assert.strictEqual((await h.ask('discord-status')).state, 'connected');
  client.write(frame(1, { evt: 'ACTIVITY_JOIN', data: { secret: 'http://1.2.3.4:5/?token=abcdefgh' } }));
  await until(() => h.events.some((e) => e[0] === 'said' && e[1] === 'open http://1.2.3.4:5/?token=abcdefgh'));
  const settings = await h.ask('settings-get');
  await h.ask('settings-set', { ...settings, discord: { ...settings.discord, enable: false } });
  await until(() => client.destroyed);
  assert.strictEqual((await h.ask('discord-status')).state, 'off');
});

for (const [name, allowed] of [['deleted afterwards', true], ['kept if its DNS record cannot be deleted', false]]) test(`the user's own domain, through a stand-in for cloudflared: ${name}`, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-cf-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const log = path.join(dir, 'log.txt');
  fs.writeFileSync(path.join(dir, 'cf.js'), `const fs=require('fs');const a=process.argv.slice(2);const c=a[a.indexOf('--config')+1];const s=a.slice(a.indexOf('--config')+2);
    fs.appendFileSync(${JSON.stringify(log)},s[0]+(s[0]==='run'?(/hostname/.test(fs.readFileSync(c,'utf8'))?'+'.repeat(fs.readFileSync(c,'utf8').match(/hostname/g).length):'-'):'')+(process.env.TUNNEL_TOKEN||'')+' ');
    if(s[0]==='create')fs.writeFileSync(s[2],'{"TunnelID":"T1"}',{mode:0o400,flag:'wx'});if(s[0]==='list')console.log('[{"id":"T1"}]');
    if(s[0]==='route')console.error(s[3]==='bad.example.com'?'ERR failed: record exists':'INF Added CNAME '+s[3]+' which will route to this tunnel');if(s[3]==='bad.example.com')process.exit(1);
    if(s[0]==='run'){console.error('INF Registered tunnel connection');setInterval(()=>{},1000)}`);
  const cmd = path.join(dir, process.platform === 'win32' ? 'cf.cmd' : 'cf');
  fs.writeFileSync(cmd, process.platform === 'win32' ? `@"${process.execPath}" "${path.join(dir, 'cf.js')}" %*\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${path.join(dir, 'cf.js')}" "$@"\n`, { mode: 0o755 });
  const token = Buffer.from(JSON.stringify({ zoneID: 'Z1', accountID: 'A1', apiToken: 'KEY' })).toString('base64').replace(/(.{30})/g, '$1\n');
  fs.writeFileSync(path.join(dir, 'cert.pem'), `-----BEGIN ARGO TUNNEL TOKEN-----\n${token}\n-----END ARGO TUNNEL TOKEN-----\n`);
  const asked = [];
  const cloudflare = require('http').createServer((req, res) => {
    asked.push(`${req.method} ${req.url.split('?')[0]} ${req.headers.authorization}`);
    if (!allowed) { res.statusCode = 403; res.end('{"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}'); return; }
    // More than was asked for: only what leads to this tunnel may go.
    const all = [['R1', 'code.example.com', 'T1.cfargotunnel.com'], ['R2', 'www.example.com', 'T2.cfargotunnel.com'], ['R3', 'shop.example.com', 'example.net']];
    res.end(JSON.stringify({ success: true, result: req.method === 'GET' ? all.map(([id, name, content]) => ({ id, name, type: 'CNAME', content })) : { id: 'R1' } }));
  }).listen(0, '127.0.0.1');
  await new Promise((r) => cloudflare.once('listening', r));
  t.after(() => { cloudflare.closeAllConnections(); cloudflare.close(); });
  const h = await host(t, { collab: { cloudflaredCommand: cmd } }, { TUNNEL_ORIGIN_CERT: path.join(dir, 'cert.pem'), TUNNEL_TOKEN: 'other', CODESEC_TEST_CLOUDFLARE: `http://127.0.0.1:${cloudflare.address().port}` });
  assert.match((await h.ask('collab-domain', 'bad.example.com')).error, /name is already in use.*record exists/);
  fs.writeFileSync(log, ''); asked.length = 0; // the tunnel of that attempt was deleted as well, if it could be
  assert.deepStrictEqual(await h.ask('collab-domain', 'https://Code.example.com/'), { domainUrl: 'https://code.example.com' });
  assert.strictEqual((await h.ask('collab-status')).domainUrl, 'https://code.example.com');
  // Other names, added and removed while it runs.
  await assert.rejects(h.ask('tunnel-route-add', 'app.example.com', 'ftp://x'), /not a place to lead to/);
  await assert.rejects(h.ask('tunnel-route-add', 'code.example.com', '5173'), /address of the shared project/);
  assert.deepStrictEqual(await h.ask('tunnel-route-add', 'https://App.example.com', '5173'), [{ host: 'app.example.com', service: 'http://localhost:5173', live: true, problem: null }]);
  const config = () => fs.readFileSync(path.join(h.data, 'cloudflared', 'config.yml'), 'utf8');
  assert.match(config(), /hostname: "code\.example\.com"[^]*hostname: "app\.example\.com"\n    service: "http:\/\/localhost:5173"\n  - service: http_status:404/);
  const [, bad] = await h.ask('tunnel-route-add', 'bad.example.com', 'https://127.0.0.1:8443/');
  assert.strictEqual(bad.live, false); assert.match(bad.problem, /name is already in use/);
  assert.ok(!config().includes('bad.example.com'));
  assert.strictEqual((await h.ask('tunnel-route-remove', 'bad.example.com')).length, 1);
  assert.strictEqual((await h.ask('collab-status')).domainUrl, 'https://code.example.com', 'the share stayed up');
  await h.ask('tunnel-route-remove', 'app.example.com');
  assert.ok(!config().includes('app.example.com'));
  assert.strictEqual(fs.readFileSync(log, 'utf8').trim().split(' ').filter((x) => x !== 'list').join(' '), `${allowed ? 'create ' : ''}route run+ route run++ route run++ run++ run+`);
  fs.writeFileSync(log, ''); asked.length = 0;
  await h.ask('collab-stop');
  await until(() => h.events.some((e) => e[0] === 'collab-domain-status' && (allowed ? /tunnel and the DNS record of code\.example\.com were deleted/ : /^Sharing on code\.example\.com .*still on your Cloudflare account: .*403: Authentication error/).test(e[1].text)), 'the end of the tunnel');
  assert.deepStrictEqual(asked, ['GET /zones/Z1/dns_records Bearer KEY', ...allowed ? ['DELETE /zones/Z1/dns_records/R1 Bearer KEY'] : []]);
  assert.strictEqual(fs.readFileSync(log, 'utf8'), allowed ? 'delete ' : 'run- ');
  assert.ok(!JSON.stringify(h.events).includes('KEY'));
  await assert.rejects(h.ask('collab-domain', 'x.example.com'), /Start sharing first/);
});

test('unsaved shared edits are saved when sharing stops, and a taken port is explained', async (t) => {
  const h = await host(t);
  const e = await (async () => { const p = await page(h); return editor('a.txt', p.send, (f) => p.on.push(f)); })();
  await until(() => e.client.synced);
  e.type('typed');
  await until(() => e.client.synced);
  const busy = net.createServer();
  await new Promise((r) => { busy.listen(0, r); });
  t.after(() => busy.close());
  await h.ask('collab-stop');
  assert.strictEqual(read(h.root, 'a.txt'), 'typed');
  await assert.rejects(h.ask('collab-start', { port: busy.address().port }), /already in use/);
  await assert.rejects(h.ask('collab-start', { port: 70000 }), /from 1 to 65535/);
  // The page sends the port as it was typed.
  for (const port of ['abc', '70000', '-1', '3001x']) await assert.rejects(h.ask('collab-start', { port }), /from 1 to 65535/);
  const free = await new Promise((r) => { const n = net.createServer().listen(0, () => { const { port } = n.address(); n.close(() => r(port)); }); });
  assert.strictEqual((await h.ask('collab-start', { port: ` ${free} ` })).port, free);
  assert.strictEqual((await h.ask('settings-get')).collab.port, free);
  await h.ask('collab-stop');
  assert.ok((await h.ask('collab-start', { port: '' })).port);
});

test('the debugger stops at a breakpoint, looks at values, steps, and lets the program end', async (t) => {
  const b = await backend(t, { 'a b.js': 'function add(a, b) {\n  const sum = a + b;\n  return sum;\n}\nconsole.log(add(2, 3));\nconsole.error("oops");\nprocess.exitCode = 4;\n', 'bad.js': 'throw new Error("no");\n', 'c.py': '' });
  assert.deepStrictEqual([await b.ask('debuggable', 'a b.js'), await b.ask('debuggable', 'c.py')], [true, false]);
  assert.strictEqual(await b.ask('debug-evaluate', '1'), 'Not debugging.');
  await b.ask('debug-start', 'a b.js', [1]);
  const p = await b.until('debug-paused');
  assert.strictEqual(p.line, 1);
  assert.deepStrictEqual(p.frames[0], { name: 'add', line: 1 });
  assert.strictEqual(await b.ask('debug-evaluate', 'a * 10', p.callFrameId), '20');
  assert.match(await b.ask('debug-evaluate', 'nope', p.callFrameId), /Uncaught/);
  await b.ask('debug-step-over');
  const next = await b.until('debug-paused', 2);
  assert.strictEqual(next.line, 2);
  assert.strictEqual(await b.ask('debug-evaluate', 'sum', next.callFrameId), '5');
  await b.ask('debug-set-breakpoints', [5]);
  await b.ask('debug-resume');
  assert.strictEqual((await b.until('debug-paused', 3)).line, 5);
  await b.ask('debug-resume');
  assert.strictEqual(await b.until('debug-exited'), 4);
  assert.deepStrictEqual(b.events.filter((e) => e[0] === 'debug-console').map((e) => e[1]), ['5', 'oops']);
  await b.ask('debug-start', 'bad.js', []);
  await b.until('debug-exited', 2);
  assert.ok(b.events.some((e) => e[0] === 'debug-console' && /\[uncaught\].*no/.test(e[1])));
  await b.ask('debug-start', 'a b.js', [1]);
  await b.until('debug-paused', 4);
  await b.ask('debug-stop');
  assert.strictEqual(await b.ask('debug-evaluate', '1'), 'Not debugging.');
});
