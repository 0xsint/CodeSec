'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Server, utils } = require('ssh2');
const ssh = require('../ssh');

const { STATUS_CODE: S, flagsToString } = utils.sftp;
const HOST_KEY = crypto.generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs1', format: 'pem' }, publicKeyEncoding: { type: 'pkcs1', format: 'pem' } }).privateKey;

/** A real SSH server on localhost whose "/" is a temp folder. `extra` adds entries to folder listings. */
async function serve(t, { extra = {}, keyboardOnly = false } = {}) {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-ssh-srv-'));
  const clients = new Set();
  const at = (p) => path.join(disk, path.posix.normalize(`/${p}`));
  const attrs = (st) => ({ mode: st.mode, uid: 0, gid: 0, size: st.size, atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) });
  const server = new Server({ hostKeys: [HOST_KEY] }, (client) => {
    clients.add(client);
    client.on('error', () => {});
    client.on('close', () => clients.delete(client));
    client.on('authentication', (ctx) => {
      if (ctx.username !== 'me') return ctx.reject();
      if (ctx.method === 'password' && !keyboardOnly && ctx.password === 'right') return ctx.accept();
      if (ctx.method === 'keyboard-interactive' && keyboardOnly) return ctx.prompt([{ prompt: 'Password: ', echo: false }], (a) => (a[0] === 'right' ? ctx.accept() : ctx.reject()));
      return ctx.reject([keyboardOnly ? 'keyboard-interactive' : 'password']);
    });
    client.on('session', (accept) => accept().on('sftp', (ok) => {
      const s = ok();
      const handles = new Map();
      let next = 0;
      const give = (id, h) => { const b = Buffer.alloc(4); b.writeUInt32BE(++next); handles.set(next, h); s.handle(id, b); };
      const on = (name, fn) => s.on(name, (id, ...a) => {
        try { fn(id, ...a); } catch (err) { s.status(id, err.code === 'ENOENT' ? S.NO_SUCH_FILE : S.FAILURE); }
      });
      const h = (b) => handles.get(b.readUInt32BE(0));
      on('REALPATH', (id, p) => s.name(id, [{ filename: path.posix.resolve('/', p), longname: '', attrs: {} }]));
      for (const n of ['STAT', 'LSTAT']) on(n, (id, p) => s.attrs(id, attrs(fs.statSync(at(p)))));
      on('FSTAT', (id, b) => s.attrs(id, attrs(fs.fstatSync(h(b).fd))));
      on('OPEN', (id, p, flags) => give(id, { fd: fs.openSync(at(p), flagsToString(flags)) }));
      on('READ', (id, b, off, len) => { const buf = Buffer.alloc(len); const n = fs.readSync(h(b).fd, buf, 0, len, off); if (n) s.data(id, buf.subarray(0, n)); else s.status(id, S.EOF); });
      on('WRITE', (id, b, off, data) => { fs.writeSync(h(b).fd, data, 0, data.length, off); s.status(id, S.OK); });
      on('CLOSE', (id, b) => { if (h(b).fd) fs.closeSync(h(b).fd); s.status(id, S.OK); });
      on('OPENDIR', (id, p) => {
        const list = fs.readdirSync(at(p)).map((n) => ({ filename: n, longname: n, attrs: attrs(fs.statSync(path.join(at(p), n))) }));
        give(id, { list: [...list, ...(extra[path.posix.resolve('/', p)] || [])] });
      });
      on('READDIR', (id, b) => { const d = h(b); if (!d.list) return s.status(id, S.EOF); const { list } = d; d.list = null; if (list.length) s.name(id, list); else s.status(id, S.EOF); });
      on('MKDIR', (id, p) => { fs.mkdirSync(at(p)); s.status(id, S.OK); });
    }));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { for (const c of clients) c.end(); server.close(); fs.rmSync(disk, { recursive: true, force: true }); });
  const put = (rel, text, when) => {
    const full = path.join(disk, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, text);
    if (when) fs.utimesSync(full, when, when);
  };
  return { disk, port: server.address().port, put, get: (rel) => fs.readFileSync(path.join(disk, rel), 'utf8'), drop: () => { for (const c of clients) c.end(); } };
}

function connect(t, srv, { password = 'right', checkHost = async () => true } = {}) {
  const conn = new ssh.Connection(ssh.normalizeProfile({ host: '127.0.0.1', port: srv.port, user: 'me' }), { password, checkHost });
  t.after(() => conn.close());
  return conn;
}

function linkTo(t, conn, remoteDir) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-ssh-loc-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  const links = path.join(base, 'links');
  const root = path.join(base, 'copy');
  fs.mkdirSync(root);
  const link = ssh.createLinks(links).set(root, conn.id, remoteDir);
  const write = (rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  return { link, links, root, write, read: (rel) => fs.readFileSync(path.join(root, rel), 'utf8'), has: (rel) => fs.existsSync(path.join(root, rel)) };
}
const OLD = new Date('2024-01-01');

test('connects and lists a folder, folders first', async (t) => {
  const srv = await serve(t);
  srv.put('www/b.txt', 'x'); srv.put('www/z/inner.txt', 'y');
  const { dir, entries } = await connect(t, srv).list('/www');
  assert.strictEqual(dir, '/www');
  assert.deepStrictEqual(entries.map((e) => [e.name, e.type]), [['z', 'dir'], ['b.txt', 'file']]);
});

test('a wrong password is reported in plain words', async (t) => {
  const srv = await serve(t);
  await assert.rejects(connect(t, srv, { password: 'wrong' }).ensure(), /did not accept/);
});

test('signs in where the server asks for the password interactively', async (t) => {
  const srv = await serve(t, { keyboardOnly: true });
  await connect(t, srv).ensure();
});

test('the host key is checked before the password is sent, and a refusal ends the attempt', async (t) => {
  const srv = await serve(t);
  let asked = null;
  await assert.rejects(connect(t, srv, { checkHost: async (k) => { asked = k; return false; } }).ensure(), /identity was not accepted/);
  assert.match(asked.fingerprint, /^SHA256:[A-Za-z0-9+/]{43}$/);
  assert.match(asked.type, /rsa/);
});

test('a dropped connection is made again by the next request', async (t) => {
  const srv = await serve(t);
  srv.put('a.txt', '1');
  const conn = connect(t, srv);
  await conn.list('/');
  srv.drop();
  while (conn.sftp) await new Promise((r) => setTimeout(r, 10));
  assert.strictEqual((await conn.list('/')).entries.length, 1);
});

test('pull copies a folder, leaving out dependencies and names that could escape it', async (t) => {
  const evil = ['../evil.txt', '..'].concat(process.platform === 'win32' ? ['..\\evil2.txt', 'C:x'] : [])
    .map((filename) => ({ filename, longname: '', attrs: { mode: 0o100644, uid: 0, gid: 0, size: 1, atime: 1, mtime: 1 } }));
  const srv = await serve(t, { extra: { '/www': evil } });
  srv.put('www/index.php', '<?php'); srv.put('www/lib/a.js', 'a'); srv.put('www/node_modules/x/i.js', 'no');
  const conn = connect(t, srv);
  const l = linkTo(t, conn, '/www');
  const r = await ssh.pull(conn, l.link);
  assert.strictEqual(r.downloaded, 2);
  assert.strictEqual(l.read('lib/a.js'), 'a');
  assert.ok(!l.has('node_modules') && !l.has('../evil.txt') && !l.has('../evil2.txt'));
  assert.ok(r.skipped.some((s) => s.startsWith('node_modules/')));
  assert.deepStrictEqual(ssh.localChanges(l.link).changed, []);
});

test('pull can be declined before anything is downloaded', async (t) => {
  const srv = await serve(t);
  srv.put('www/a', '12345');
  const conn = connect(t, srv);
  const l = linkTo(t, conn, '/www');
  assert.strictEqual(await ssh.pull(conn, l.link, { confirm: async (n) => { assert.deepStrictEqual(n, { count: 1, bytes: 5 }); return false; } }), null);
  assert.ok(!l.has('a'));
});

test('push uploads edits and new files in new folders', async (t) => {
  const srv = await serve(t);
  srv.put('www/a.js', 'old', OLD);
  const conn = connect(t, srv);
  const l = linkTo(t, conn, '/www');
  await ssh.pull(conn, l.link);
  l.write('a.js', 'new text'); l.write('deep/er/b.js', 'b'); l.write('empty', '');
  assert.deepStrictEqual(ssh.localChanges(l.link).changed.sort(), ['a.js', 'deep/er/b.js', 'empty']);
  for (const rel of ['a.js', 'deep/er/b.js', 'empty']) assert.deepStrictEqual(await ssh.push(conn, l.link, rel), { uploaded: true });
  assert.strictEqual(srv.get('www/a.js'), 'new text');
  assert.strictEqual(srv.get('www/deep/er/b.js'), 'b');
  assert.deepStrictEqual(ssh.localChanges(l.link).changed, []);
  // What was transferred is remembered after a restart.
  assert.deepStrictEqual(ssh.localChanges(ssh.createLinks(l.links).get(l.root)).changed, []);
});

test('push does not overwrite a file that changed on the server, unless forced', async (t) => {
  const srv = await serve(t);
  srv.put('www/a.js', 'old', OLD);
  const conn = connect(t, srv);
  const l = linkTo(t, conn, '/www');
  await ssh.pull(conn, l.link);
  srv.put('www/a.js', 'theirs'); l.write('a.js', 'mine!');
  assert.deepStrictEqual(await ssh.push(conn, l.link, 'a.js'), { conflict: true });
  assert.strictEqual(srv.get('www/a.js'), 'theirs');
  await ssh.push(conn, l.link, 'a.js', { force: true });
  assert.strictEqual(srv.get('www/a.js'), 'mine!');
});

test('push refuses paths outside the folder', async (t) => {
  const srv = await serve(t);
  const conn = connect(t, srv);
  const l = linkTo(t, conn, '/www');
  fs.writeFileSync(path.join(l.root, '..', 'secret'), 's');
  await assert.rejects(ssh.push(conn, l.link, '../secret'), /outside/);
});

test('a second pull takes server changes and deletions but keeps local and unsaved edits', async (t) => {
  const srv = await serve(t);
  for (const n of ['theirs', 'mine', 'both', 'gone', 'gone-edited', 'typing']) srv.put(`www/${n}`, 'old', OLD);
  const conn = connect(t, srv);
  const l = linkTo(t, conn, '/www');
  await ssh.pull(conn, l.link);
  srv.put('www/theirs', 'server'); srv.put('www/both', 'server'); srv.put('www/typing', 'server');
  l.write('mine', 'local'); l.write('both', 'local'); l.write('gone-edited', 'local');
  fs.rmSync(path.join(srv.disk, 'www/gone')); fs.rmSync(path.join(srv.disk, 'www/gone-edited'));
  const r = await ssh.pull(conn, l.link, { editing: new Set(['typing']) });
  assert.deepStrictEqual(r.conflicts.sort(), ['both', 'typing']);
  assert.deepStrictEqual(['theirs', 'mine', 'both', 'typing', 'gone-edited'].map(l.read), ['server', 'local', 'local', 'old', 'local']);
  assert.ok(!l.has('gone'));
  // Saving the file that was being edited must still notice the server's change.
  l.write('typing', 'typed');
  assert.deepStrictEqual(await ssh.push(conn, l.link, 'typing'), { conflict: true });
});

test('pullFile brings one file and leaves the rest', async (t) => {
  const srv = await serve(t);
  srv.put('www/a', 'a'); srv.put('www/b', 'b');
  const conn = connect(t, srv);
  const l = linkTo(t, conn, '/www');
  assert.deepStrictEqual(await ssh.pullFile(conn, l.link, 'a'), { conflict: false });
  assert.ok(l.has('a') && !l.has('b'));
});

test('safeName and normalizeProfile refuse what cannot be used', () => {
  for (const n of ['..', '.', '', 'a/b']) assert.ok(!ssh.safeName(n, false), n);
  for (const n of ['a\\b', 'a:b', 'nul', 'CON.txt', 'end.', 'end ']) { assert.ok(!ssh.safeName(n, true), n); assert.ok(ssh.safeName(n, false), n); }
  assert.ok(ssh.safeName('.htaccess', true));
  assert.throws(() => ssh.normalizeProfile({ host: '', user: 'a' }), /host/);
  assert.throws(() => ssh.normalizeProfile({ host: 'h', user: 'a', port: 99999 }), /port/);
  assert.ok(!('password' in ssh.normalizeProfile({ host: 'h', user: 'a', password: 'p' })));
});
