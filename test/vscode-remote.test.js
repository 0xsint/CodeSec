'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { archive, forward, install, platformOf } = require('../vscode-remote');

const machine = (stdout) => ({ exec: async () => ({ stdout, stderr: '' }) });

test('the server that fits the machine is chosen, and an unknown machine is refused', async () => {
  assert.equal(await platformOf(machine('Linux x86_64\n')), 'linux-x64');
  assert.equal(await platformOf(machine('Linux aarch64\n')), 'linux-arm64');
  assert.equal(await platformOf(machine('Linux x86_64\nmusl\n')), 'alpine-x64');
  assert.equal(await platformOf(machine('Darwin arm64\n')), 'darwin-arm64');
  for (const other of ['FreeBSD amd64\n', 'Linux mips\n', '']) await assert.rejects(platformOf(machine(other)), /no extension server/);
});

test('a download is kept only if it matches its checksum, and is checked again when reused', async (t) => {
  const cache = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-reh-'));
  t.after(() => fs.rmSync(cache, { recursive: true, force: true }));
  const good = Buffer.from('the real archive');
  const sum = crypto.createHash('sha256').update(good).digest('hex');
  let served = Buffer.from('something else');
  let asked = 0;
  const get = async (url) => { asked++; return new Response(url.endsWith('.sha256') ? `${sum}  name\n` : served); };
  const load = () => archive({ version: '1', platform: 'linux-x64', cache, get, tell: () => {} });
  await assert.rejects(load(), /damaged/);
  assert.deepEqual(fs.readdirSync(cache), []);
  served = good;
  assert.deepEqual(await load(), good);
  const before = asked;
  assert.deepEqual(await load(), good);
  assert.equal(asked, before);
  fs.writeFileSync(path.join(cache, 'vscodium-reh-linux-x64-1.tar.gz'), 'changed later');
  assert.deepEqual(await load(), good);
  assert.ok(asked > before);
});

test('nothing is downloaded or written over there when the user says no', async () => {
  const conn = { list: async () => ({ dir: '/home/dev' }), stat: async () => null, exec: () => assert.fail('ran a command'), mkdirp: () => assert.fail('wrote') };
  assert.equal(await install(conn, { version: '1', commit: 'c', cache: 'x', get: () => assert.fail('downloaded'), tell: () => {}, offer: async () => false }), null);
});

test('the port on this computer passes data both ways, only on the loopback address, and closes', async (t) => {
  const echo = net.createServer((s) => s.pipe(s));
  await new Promise((r) => echo.listen(0, '127.0.0.1', r));
  t.after(() => echo.close());
  const open = async () => { const s = net.connect(echo.address().port, '127.0.0.1'); return { stdin: s, stdout: s }; };
  const one = await forward(open, 0);
  const two = await forward(open, one.port); // taken, so another one
  assert.notEqual(two.port, one.port);
  two.close();
  const say = (host) => new Promise((resolve, reject) => { const s = net.connect(one.port, host, () => s.write('hello')); s.on('data', (d) => { s.destroy(); resolve(String(d)); }); s.on('error', reject); s.setTimeout(1500, () => { s.destroy(); reject(new Error('no answer')); }); });
  assert.equal(await say('127.0.0.1'), 'hello');
  const lan = Object.values(os.networkInterfaces()).flat().find((a) => a.family === 'IPv4' && !a.internal);
  if (lan) await assert.rejects(say(lan.address));
  one.close();
  await assert.rejects(say('127.0.0.1'));
});
