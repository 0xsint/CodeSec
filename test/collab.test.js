'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createServer } = require('../collab');

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-collab-'));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  }
  return root;
}
// API
function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('auth rejects a wrong token and accepts the right one', async () => {
  const root = project({ 'a.txt': 'hi' });
  const collab = createServer(root, { readOnly: true });
  const port = await listen(collab.server);
  try {
    const bad = await fetch(`http://127.0.0.1:${port}/api/auth?token=wrong`);
    assert.strictEqual(bad.status, 401);
    const ok = await fetch(`http://127.0.0.1:${port}/api/auth?token=${collab.token}`);
    assert.strictEqual(ok.status, 200);
    const body = await ok.json();
    assert.strictEqual(body.readOnly, true);
  } finally { collab.server.close(); }
});

test('tree and file read reflect the real project', async () => {
  const root = project({ 'a.txt': 'hello', 'sub/b.txt': 'world' });
  const collab = createServer(root, { readOnly: true });
  const port = await listen(collab.server);
  const t = collab.token;
  try {
    const tree = await (await fetch(`http://127.0.0.1:${port}/api/tree?token=${t}`)).json();
    const names = tree.tree.children.map((c) => c.name).sort();
    assert.deepStrictEqual(names, ['a.txt', 'sub']);
    const file = await (await fetch(`http://127.0.0.1:${port}/api/file?path=a.txt&token=${t}`)).json();
    assert.strictEqual(file.content, 'hello');
  } finally { collab.server.close(); }
});

test('read-only share rejects writes; a writable share accepts them and bumps rev', async () => {
  const root = project({ 'a.txt': 'hello' });
  const ro = createServer(root, { readOnly: true });
  const roPort = await listen(ro.server);
  try {
    const r = await fetch(`http://127.0.0.1:${roPort}/api/file?path=a.txt&token=${ro.token}`, { method: 'POST', body: 'changed' });
    assert.strictEqual(r.status, 403);
    assert.strictEqual(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'hello');
  } finally { ro.server.close(); }

  const rw = createServer(root, { readOnly: false });
  const rwPort = await listen(rw.server);
  try {
    const before = rw.rev;
    const r = await fetch(`http://127.0.0.1:${rwPort}/api/file?path=a.txt&token=${rw.token}`, { method: 'POST', body: 'changed' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'changed');
    const changes = await (await fetch(`http://127.0.0.1:${rwPort}/api/changes?since=${before}&token=${rw.token}`)).json();
    assert.strictEqual(changes.changes.length, 1);
    assert.strictEqual(changes.changes[0].path, 'a.txt');
  } finally { rw.server.close(); }
});

test('creating a new file and a new folder works on a writable share, and calls onChange', async () => {
  const root = project({ 'a.txt': 'hi' });
  const seen = [];
  const collab = createServer(root, { readOnly: false, onChange: (p) => seen.push(p) });
  const port = await listen(collab.server);
  const t = collab.token;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/file?path=new/nested.txt&create=1&token=${t}`, { method: 'POST', body: 'brand new' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(fs.readFileSync(path.join(root, 'new', 'nested.txt'), 'utf8'), 'brand new');

    const dupe = await fetch(`http://127.0.0.1:${port}/api/file?path=new/nested.txt&create=1&token=${t}`, { method: 'POST', body: 'x' });
    assert.strictEqual(dupe.status, 409); // refuses to clobber an existing file via create

    const mk = await fetch(`http://127.0.0.1:${port}/api/mkdir?path=empty/sub&token=${t}`, { method: 'POST' });
    assert.strictEqual(mk.status, 200);
    assert.ok(fs.statSync(path.join(root, 'empty', 'sub')).isDirectory());

    assert.ok(seen.includes('new/nested.txt'));
    assert.ok(seen.includes('*'));
  } finally { collab.server.close(); }
});

test('a read-only share refuses to create files or folders', async () => {
  const root = project({ 'a.txt': 'hi' });
  const collab = createServer(root, { readOnly: true });
  const port = await listen(collab.server);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/file?path=new.txt&create=1&token=${collab.token}`, { method: 'POST', body: 'x' });
    assert.strictEqual(r.status, 403);
    const mk = await fetch(`http://127.0.0.1:${port}/api/mkdir?path=sub&token=${collab.token}`, { method: 'POST' });
    assert.strictEqual(mk.status, 403);
    assert.ok(!fs.existsSync(path.join(root, 'new.txt')));
    assert.ok(!fs.existsSync(path.join(root, 'sub')));
  } finally { collab.server.close(); }
});

test('a WebSocket client receives a live push the instant a write happens, and is rejected with a bad token', async () => {
  const root = project({ 'a.txt': 'hi' });
  const collab = createServer(root, { readOnly: false });
  const port = await listen(collab.server);
  const t = collab.token;

  // a wrong token must not even complete the handshake
  const bad = new WebSocket(`ws://127.0.0.1:${port}/ws?token=wrong`);
  await new Promise((resolve) => {
    bad.onerror = resolve;
    bad.onopen = () => { assert.fail('should not have connected with a bad token'); resolve(); };
  });

  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${t}`);
  const messages = [];
  ws.onmessage = (ev) => messages.push(JSON.parse(ev.data));
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });

  assert.strictEqual(collab.socketCount, 1);

  const pushed = new Promise((resolve) => {
    const check = () => { if (messages.some((m) => m.type === 'change' && m.path === 'a.txt')) resolve(); };
    ws.onmessage = (ev) => { messages.push(JSON.parse(ev.data)); check(); };
    check();
  });
  await fetch(`http://127.0.0.1:${port}/api/file?path=a.txt&token=${t}`, { method: 'POST', body: 'changed' });
  await Promise.race([pushed, new Promise((_, rej) => setTimeout(() => rej(new Error('no push within 2s')), 2000))]);

  ws.close();
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(collab.socketCount, 0);
  collab.server.close();
});

test('a save made outside CodeSec reaches guests, as a change and as live text', async () => {
  const root = project({ 'a.txt': 'old', 'node_modules/x.txt': 'x' });
  const hostRefreshes = [];
  const collab = createServer(root, { readOnly: true, onChange: (p) => hostRefreshes.push(p) });
  const port = await listen(collab.server);
  const messages = [];
  const until = async (ok) => { for (let i = 0; i < 300 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok(), JSON.stringify(messages)); };
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${collab.token}`);
  try {
    ws.onmessage = (ev) => messages.push(JSON.parse(ev.data));
    await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
    ws.send(JSON.stringify({ type: 'open', path: 'a.txt' }));
    await until(() => messages.some((m) => m.type === 'doc'));
    await new Promise((r) => setTimeout(r, 300)); // events from creating the project
    messages.length = 0;

    fs.writeFileSync(path.join(root, 'node_modules', 'x.txt'), 'y');
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(!messages.some((m) => m.type === 'change'));

    fs.writeFileSync(path.join(root, 'a.txt'), 'new');
    await until(() => messages.some((m) => m.type === 'change' && m.path === 'a.txt'));
    assert.ok(messages.some((m) => m.type === 'ops' && m.path === 'a.txt' && m.ops.length && !m.dirty));

    fs.writeFileSync(path.join(root, 'b.txt'), 'created');
    await until(() => messages.some((m) => m.type === 'change' && m.path === '*'));
    assert.deepStrictEqual(hostRefreshes, []); // must not rescan or stop a running program
  } finally { collab.close(); }
});

test('the script in the guest page is valid JavaScript', async () => {
  const collab = createServer(project({}), {});
  const port = await listen(collab.server);
  try {
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.strictEqual(scripts.length, 3);
    for (const [, code] of scripts) new Function(code);
  } finally { collab.close(); }
});

test('a path outside the project is refused, even with a valid token', async () => {
  const root = project({ 'a.txt': 'hi' });
  const collab = createServer(root, { readOnly: true });
  const port = await listen(collab.server);
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/file?path=../../etc/passwd&token=${collab.token}`);
    assert.notStrictEqual(r.status, 200);
  } finally { collab.server.close(); }
});

test('a pasted link shows an invitation with an image, and nothing about the project', async () => {
  const root = project({ 'secret-plan.txt': 'hi' });
  const collab = createServer(root, { readOnly: true });
  const port = await listen(collab.server);
  const http = require('http');
  const get = (headers, url = '/') => new Promise((resolve, reject) => http.get({ host: '127.0.0.1', port, path: url, headers }, (res) => { const parts = []; res.on('data', (d) => parts.push(d)).on('end', () => resolve({ type: res.headers['content-type'], body: Buffer.concat(parts) })); }).on('error', reject));
  const image = async (headers) => (/property="og:image" content="([^"]*)"/.exec((await get(headers)).body.toString()) || [])[1];
  try {
    const page = (await get({ host: 'code.example.com', 'x-forwarded-proto': 'https' }, `/?token=${collab.token}`)).body.toString();
    assert.match(page, /<meta property="og:title" content="You've been invited to code together">/);
    assert.ok(!page.includes(collab.token) && !page.includes(path.basename(root)) && !page.includes('secret-plan'));
    assert.equal(await image({ host: 'code.example.com', 'x-forwarded-proto': 'https' }), 'https://code.example.com/invite.png?v=2');
    assert.equal(await image({ host: `127.0.0.1:${port}` }), `http://127.0.0.1:${port}/invite.png?v=2`);
    assert.equal(await image({ host: 'x"><script>alert(1)</script>' }), undefined);
    const png = await get({}, '/invite.png?v=2');
    assert.equal(png.type, 'image/png');
    assert.deepEqual([png.body.toString('latin1', 1, 4), png.body.readUInt32BE(16), png.body.readUInt32BE(20)], ['PNG', 1200, 630]);
  } finally { collab.close(); }
});

/** A share that asks. ask(name, key) is what the guest's page does; get(path, key) uses the project. */
async function asking(t, opts) {
  const root = project({ 'a.txt': 'secret' });
  const told = [];
  const collab = createServer(root, { readOnly: false, approve: true, onGuests: (g) => told.push(g), ...opts });
  const base = `http://127.0.0.1:${await listen(collab.server)}`;
  t.after(() => { collab.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const q = (key, more = '') => `token=${collab.token}${key ? `&guest=${key}` : ''}${more}`;
  return {
    root, collab, told,
    ask: async (name, key) => (await fetch(`${base}/api/join?${q(key, `&name=${encodeURIComponent(name || '')}`)}`, { method: 'POST' })).json(),
    get: (path, key, init) => fetch(`${base}/api/${path}${path.includes('?') ? '&' : '?'}${q(key)}`, init),
    socket: (key) => { const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?${q(key)}`); const got = []; ws.onmessage = (e) => got.push(JSON.parse(e.data)); ws.onerror = () => {}; return { ws, got, opened: new Promise((r) => { ws.addEventListener('open', () => r(true)); ws.addEventListener('close', () => r(false)); }), closed: new Promise((r) => { ws.addEventListener('close', r); }) }; },
  };
}

test('with approval on, nothing can be read, changed or connected to until the host agrees', async (t) => {
  const { root, collab, told, ask, get, socket } = await asking(t);
  assert.deepEqual(await ask(''), { state: 'name' });
  const { state, guest } = await ask('Sam');
  assert.equal(state, 'waiting');
  for (const key of [undefined, 'made-up', guest, collab.guests[0].id]) {
    for (const path of ['auth', 'tree', 'changes', 'file?path=a.txt']) assert.equal((await get(path, key)).status, 403, `${path} ${key}`);
    assert.equal((await get('file?path=a.txt', key, { method: 'POST', body: 'x' })).status, 403);
    assert.equal((await get('mkdir?path=d', key, { method: 'POST' })).status, 403);
    assert.equal(await socket(key).opened, false);
  }
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'secret');
  assert.ok(!JSON.stringify(told).includes(guest)); // the host's window never needs their key
  collab.decide(told.at(-1).list[0].id, true);
  assert.equal((await ask('', guest)).state, 'in');
  assert.equal((await (await get('file?path=a.txt', guest)).json()).content, 'secret');
  assert.equal((await get('tree')).status, 403); // the others still wait
});

test('somebody turned away or removed later is out at once', async (t) => {
  const { collab, told, ask, get, socket } = await asking(t);
  const a = await ask('A');
  collab.decide(collab.guests[0].id, false);
  assert.equal((await ask('A', a.guest)).state, 'out');
  assert.equal((await get('tree', a.guest)).status, 403);
  const b = await ask('B');
  collab.decide(collab.guests[0].id, true);
  const s = socket(b.guest);
  assert.equal(await s.opened, true);
  assert.deepEqual(told.at(-1).list.map((g) => [g.name, g.state]), [['B', 'in']]);
  collab.decide(collab.guests[0].id, false);
  await s.closed;
  assert.equal(s.got.at(-1).type, 'removed');
  assert.equal((await get('tree', b.guest)).status, 403);
  assert.equal(await socket(b.guest).opened, false);
  collab.setApprove(false);
  assert.equal((await get('tree', b.guest)).status, 403); // also when others need not ask
});

test('names are cleaned, few can wait at once, and turning approval off lets those in', async (t) => {
  const { collab, ask, get } = await asking(t);
  const first = await ask(`\u202Eevil\n\u0000${'x'.repeat(100)}`);
  assert.equal(collab.guests[0].name, `evil${'x'.repeat(36)}`);
  for (let i = 0; i < 4; i++) assert.equal((await ask(`n${i}`)).state, 'waiting');
  assert.equal((await ask('one more')).state, 'full');
  collab.setApprove(false);
  assert.equal((await ask('', first.guest)).state, 'in');
  const next = await ask('');
  assert.equal(next.state, 'in');
  collab.setApprove(true);
  assert.equal((await get('tree', next.guest)).status, 200); // was in already
  assert.equal((await get('tree')).status, 403);
});

test('the guest page colours code without ever turning it into HTML', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'ui', 'guest.html'), 'utf8');
  const from = page.indexOf('const words = (text)'), to = page.indexOf("const paint = byId('paint')");
  assert.ok(from > 0 && to > from);
  const { LANGS, paintLine } = new Function(`${page.slice(from, to)}; return { LANGS, paintLine };`)();
  const lines = ['<img src=x onerror=alert(1)>', '"<b>" + \'</span><script>\' // <i>', '/* <u>', 'still <u> */ x < 3 && y > 2 &amp;', '`<svg', 'onload>` $', '"""<p>', '</p>""" #<a>', '<!-- <b', '--> <a href="<x>">', '# <h1>', '[<b>](<i>)', '\\"<', "'\\'<b>'", '日本語<é>', ''];
  const plain = (html) => html.replace(/<span class="[a-z]">|<\/span>/g, '');
  for (const lang of [null, ...Object.values(LANGS).map((l) => l[1])]) {
    let state = '';
    for (const line of lines) {
      const [html, next] = paintLine(line, lang, state);
      state = next;
      assert.ok(!/[<>]/.test(plain(html)), html);
      assert.strictEqual(plain(html).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&'), line);
    }
  }
});

test('the host decides for each person whether they can edit, at once and whatever their page does', async (t) => {
  const { root, collab, ask, get, socket } = await asking(t, { readOnly: true });
  const [a, b] = [await ask('A'), await ask('B')];
  for (const g of collab.guests) collab.decide(g.id, true);
  const [sa, sb] = [socket(a.guest), socket(b.guest)];
  await Promise.all([sa.opened, sb.opened]);
  const until = async (ok) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(ok()); };
  await until(() => collab.guests.length === 2 && sb.got.some((m) => m.type === 'hello'));
  const idOf = (name) => collab.guests.find((g) => g.name === name).id;
  const mode = (s) => s.got.filter((m) => 'readOnly' in m).at(-1).readOnly;
  const write = async (key, body) => (await get('file?path=a.txt', key, { method: 'POST', body })).status;
  const modes = async () => [(await (await get('auth', a.guest)).json()).readOnly, (await (await get('auth', b.guest)).json()).readOnly];
  assert.deepEqual([await write(a.guest, '1'), await write(b.guest, '1')], [403, 403]);

  collab.setGuestReadOnly(idOf('A'), false); // one may edit while the share is read-only
  assert.deepEqual([await write(a.guest, 'by A'), await write(b.guest, 'by B')], [200, 403]);
  await until(() => mode(sa) === false && mode(sb) === true);
  assert.deepEqual(collab.guests.map((g) => [g.name, g.readOnly]), [['A', false], ['B', true]]);
  assert.equal((await get('file?path=new.txt&create=1', b.guest, { method: 'POST', body: '' })).status, 403);
  assert.equal((await get('mkdir?path=d', b.guest, { method: 'POST' })).status, 403);

  // and through live editing
  for (const s of [sa, sb]) s.ws.send(JSON.stringify({ type: 'open', path: 'a.txt' }));
  await until(() => sa.got.some((m) => m.type === 'doc') && sb.got.some((m) => m.type === 'doc'));
  const op = (s, cid, text) => { const { rev, text: now } = s.got.filter((m) => m.type === 'doc').at(-1); s.ws.send(JSON.stringify({ type: 'op', path: 'a.txt', cid, seq: 1, rev, op: [text, now.length] })); };
  op(sb, 'b', 'B');
  await until(() => sb.got.some((m) => m.type === 'error' && /read-only/.test(m.message)));
  sb.ws.send(JSON.stringify({ type: 'save', path: 'a.txt' }));
  await until(() => sb.got.filter((m) => m.type === 'error').length === 2);
  assert.ok(!sa.got.some((m) => m.type === 'ops'));

  collab.setGuestReadOnly(idOf('B'), true);
  collab.setReadOnly(false); // everyone, but not who was made to only read
  assert.deepEqual(await modes(), [false, true]);
  collab.setReadOnly(true); // stops everyone, also who was allowed to edit
  assert.deepEqual(await modes(), [true, true]);
  collab.setReadOnly(false);
  assert.deepEqual(await modes(), [false, true]); // B still only reads
  sb.ws.close(); await sb.closed;
  assert.equal(await write(b.guest, 'x'), 403); // also after coming back
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'by A');
});

test('the link for Discord always asks the host, also when others need not wait', async (t) => {
  const { collab, ask, get } = await asking(t, { approve: false });
  assert.notEqual(collab.askToken, collab.token);
  assert.equal((await ask('')).state, 'in'); // with the usual link
  const base = `http://127.0.0.1:${collab.server.address().port}`;
  const q = (key, more = '') => `token=${collab.askToken}${key ? `&guest=${key}` : ''}${more}`;
  const come = async (key, name = '') => (await fetch(`${base}/api/join?${q(key, `&name=${name}`)}`, { method: 'POST' })).json();
  const tree = async (key) => (await fetch(`${base}/api/tree?${q(key)}`)).status;
  const opens = (key) => new Promise((r) => { const ws = new WebSocket(`${base.replace('http', 'ws')}/ws?${q(key)}`); ws.onerror = () => {}; ws.onopen = () => { r(true); ws.close(); }; ws.onclose = () => r(false); });
  assert.deepEqual([await tree(), await opens()], [403, false]);
  assert.equal((await come()).state, 'name');
  const { state, guest } = await come(undefined, 'Stranger');
  assert.equal(state, 'waiting');
  collab.setApprove(true); collab.setApprove(false); // lets in those who wait, but not this one
  assert.deepEqual([(await come(guest)).state, await tree(guest), await opens(guest)], ['waiting', 403, false]);
  collab.decide(collab.guests.find((g) => g.name === 'Stranger').id, true);
  assert.deepEqual([(await come(guest)).state, await tree(guest), await opens(guest)], ['in', 200, true]);
  assert.equal((await get('tree')).status, 200);
});

test('a game invite accepted on a phone leads to this share, and nowhere else', async (t) => {
  const { collab } = await asking(t);
  const base = `http://127.0.0.1:${collab.server.address().port}`;
  const go = async (secret) => { const r = await fetch(`${base}/_discord/join?secret=${encodeURIComponent(secret)}`, { redirect: 'manual' }); return [r.status, r.headers.get('location')]; };
  assert.deepEqual(await go(`https://code.example.com/?token=${collab.askToken}`), [302, `/?token=${collab.askToken}`]);
  for (const bad of ['', 'x', 'https://evil.com/?token=abcdefgh', 'https://evil.com/']) assert.deepEqual(await go(bad), [404, null]);
});
