'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const c = require('../containers');
const { which } = require('../lint-tools');

test('docker, podman and wsl listings are understood', () => {
  assert.deepEqual(c.describeContainer('docker', { ID: 'abc', Names: 'web', Image: 'node:22', State: 'running', Labels: 'a=b,devcontainer.local_folder=C:\\p' }),
    { kind: 'docker', id: 'abc', name: 'web', image: 'node:22', running: true, folder: 'C:\\p' });
  assert.equal(c.describeContainer('podman', { Id: 'x', Names: ['db'], State: 'exited', Labels: null }).running, false);
  assert.deepEqual(c.parseDistros(Buffer.from('\ufeffUbuntu\r\ndocker-desktop\r\n\r\n', 'utf16le')), ['Ubuntu']);
});

test('a dev container is entered as its user, in the folder of the project', () => {
  const info = { Config: { WorkingDir: '/srv', Labels: { 'devcontainer.local_folder': 'C:\\code\\p', 'devcontainer.metadata': '[{"remoteUser":"node"}]' } }, Mounts: [{ Source: '/run/desktop/mnt/host/c/code/p', Destination: '/workspaces/p' }] };
  assert.deepEqual(c.startingPoint(info), { user: 'node', dir: '/workspaces/p' });
  assert.deepEqual(c.startingPoint({ Config: { WorkingDir: '/srv' } }), { user: '', dir: '/srv' });
  assert.equal(c.parseUp('log\n{"outcome":"success","containerId":"1"}\n').containerId, '1');
  assert.equal(c.parseUp('nothing'), null);
});

const env = which('env');
test('files are listed, read, written, renamed and deleted through a shell', { skip: !env && 'needs env and sh' }, async (t) => {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-ct-'));
  t.after(() => fs.rmSync(disk, { recursive: true, force: true }));
  const root = spawnSync(env, ['sh', '-c', 'cd "$1" && pwd -P', 'sh', disk.replace(/\\/g, '/')], { encoding: 'utf8' }).stdout.trim();
  const conn = new c.ContainerConnection('docker:x', env, () => []);
  t.after(() => conn.close());
  const name = "it's $HOME `x`.txt";
  await conn.mkdirp(`${root}/a/b`);
  const bytes = Buffer.from([0, 1, 2, 255, 10, 13, 10]);
  await conn.write(`${root}/a/${name}`, bytes);
  assert.deepEqual(await conn.call('readFile', `${root}/a/${name}`), bytes);
  const { dir, entries } = await conn.list(`${root}/a`);
  assert.equal(dir, `${root}/a`);
  assert.deepEqual(entries.map((e) => [e.name, e.type]), [['b', 'dir'], [name, 'file']]);
  assert.deepEqual((await conn.list(`${root}/a/b`)).entries, []);
  await conn.call('rename', `${root}/a/${name}`, `${root}/a/c.txt`);
  const copy = path.join(disk, 'copy');
  await conn.call('fastGet', `${root}/a/c.txt`, copy);
  assert.deepEqual(fs.readFileSync(copy), bytes);
  await conn.call('fastPut', copy, `${root}/a/d.txt`);
  assert.equal((await conn.stat(`${root}/a/d.txt`)).size, bytes.length);
  await conn.call('unlink', `${root}/a/d.txt`);
  assert.equal(await conn.stat(`${root}/a/d.txt`), null);
  await assert.rejects(conn.list(`${root}/missing`), /Not found/);
  assert.ok(conn.same(new c.ContainerConnection('y', env, () => [])));
  assert.ok(!conn.same(new c.ContainerConnection('y', env, () => ['z'])));
});
