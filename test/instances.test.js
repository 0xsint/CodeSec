'use strict';
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { sessionFolder, claim, tunnelFor } = require('../instances');
const { makeStore } = require('../settings');

const folder = (t) => { const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-inst-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true })); return dir; };

test('each window has its own browser data, and that of closed ones is cleared', (t) => {
  const temp = folder(t);
  const gone = cp.spawnSync(process.execPath, ['-e', '']).pid;
  for (const name of [`codesec-window-${gone}`, `codesec-window-${process.ppid}`, 'codesec-window-x', 'other']) fs.mkdirSync(path.join(temp, name));
  const data = folder(t);
  fs.writeFileSync(path.join(data, 'Local State'), 'key');
  const dir = sessionFolder(temp, data);
  assert.equal(fs.readFileSync(path.join(dir, 'Local State'), 'utf8'), 'key'); // for the saved Claude key
  assert.equal(dir, path.join(temp, `codesec-window-${process.pid}`));
  assert.deepEqual(fs.readdirSync(temp).sort(), [`codesec-window-${process.pid}`, `codesec-window-${process.ppid}`, 'codesec-window-x', 'other'].sort());
});

test('only one program can claim a thing, until it lets go or ends', async (t) => {
  const data = folder(t);
  const child = cp.spawn(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '../instances'))}).claim('domain', ${JSON.stringify(data)}).then((r) => { console.log(!!r); setInterval(() => {}, 1000); })`]);
  t.after(() => child.kill());
  assert.match(String(await new Promise((r) => child.stdout.once('data', r))), /true/);
  assert.equal(await claim('domain', data), null);
  const other = await claim('domain', folder(t));
  assert.ok(other);
  other();
  const closed = new Promise((r) => child.once('close', r));
  child.kill();
  await closed;
  const release = await claim('domain', data);
  assert.ok(release);
  assert.equal(await claim('domain', data), null);
  release();
  await new Promise((r) => setTimeout(r, 50));
  (await claim('domain', data))();
});

test("ngrok: a window gets the address of its own port, not another window's", () => {
  const answer = (addr, url) => ({ tunnels: [{ public_url: url.replace('https', 'http'), config: { addr } }, { public_url: url, config: { addr } }] });
  const answers = [answer('http://localhost:5001', 'https://a'), null, {}, answer('http://localhost:15002', 'https://b'), answer('localhost:5002', 'https://c')];
  assert.deepEqual([5001, 5002, 5003].map((p) => tunnelFor(answers, p)), ['https://a', 'https://c', null]);
});

test('two windows changing different settings keep both changes', (t) => {
  const dir = folder(t);
  const [a, b] = [makeStore(dir), makeStore(dir)];
  a.write({ ...a.read(), noAi: false });
  const [inA, inB] = [a.read(), b.read()];
  a.write({ ...inA, collab: { ...inA.collab, domain: 'x.com' }, disabledRules: ['R1'] });
  const seen = b.write({ ...inB, appearance: 'light', collab: { ...inB.collab, port: 5 } });
  assert.deepEqual([seen.appearance, seen.collab.domain, seen.collab.port, seen.disabledRules], ['light', 'x.com', 5, ['R1']]);
  assert.deepEqual(a.read(), seen);
  assert.deepEqual(fs.readdirSync(dir), ['codesec-settings.json']);
});

test('a window hears of changes by another, not of its own', async (t) => {
  const dir = folder(t);
  const [a, b] = [makeStore(dir), makeStore(dir)];
  a.write(a.read()); b.read();
  const heard = { a: [], b: [] };
  for (const [name, store] of [['a', a], ['b', b]]) t.after(store.watch((s) => heard[name].push(s.noAi), 20));
  await new Promise((r) => setTimeout(r, 100));
  a.write({ ...a.read(), noAi: false });
  for (let i = 0; i < 200 && !heard.b.length; i++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(heard, { a: [], b: [false] });
});
