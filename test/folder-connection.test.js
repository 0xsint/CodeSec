'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { FolderConnection } = require('../folder-connection');
const { uploadTo, downloadTo } = require('../ssh');
const network = require('../network');

const win = process.platform === 'win32';
function temp(t, files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-share-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true }); fs.writeFileSync(path.join(dir, rel), text); }
  return dir;
}

test('lists folders first and never leaves the share', async (t) => {
  const conn = new FolderConnection(temp(t, { 'b.txt': 'hello', 'src/a.js': '1' }));
  const top = await conn.list('.');
  assert.equal(top.dir, '/');
  assert.deepEqual(top.entries.map((e) => [e.name, e.type, e.type === 'file' ? e.size : 0]), [['src', 'dir', 0], ['b.txt', 'file', 5]]);
  assert.equal((await conn.list('/src/../../..')).dir, '/');
  assert.equal(conn.at('/../../x'), path.join(conn.base, 'x'));
  await assert.rejects(conn.list('/nope'), /Not found: \/nope/);
  assert.equal(await conn.stat('/nope'), null);
});

test('names that Windows reads as something else are refused', { skip: !win }, (t) => {
  const conn = new FolderConnection(temp(t));
  for (const bad of ['/..\\..\\x', '/a.txt:stream', '/C:\\x', '/CON']) assert.throws(() => conn.at(bad), /not a possible name/, bad);
});

test('files and folders are copied both ways, and renamed and deleted', async (t) => {
  const conn = new FolderConnection(temp(t));
  const here = temp(t, { 'site/index.html': '<p>', 'site/js/a.js': 'a', 'one.bin': Buffer.from([0, 1, 2]) });
  const up = await uploadTo(conn, [path.join(here, 'site'), path.join(here, 'one.bin')], '/');
  assert.equal(up.files, 3);
  assert.equal(fs.readFileSync(path.join(conn.base, 'site/js/a.js'), 'utf8'), 'a');
  const to = temp(t);
  assert.equal((await downloadTo(conn, '/site', to)).files, 2);
  assert.equal(fs.readFileSync(path.join(to, 'site/js/a.js'), 'utf8'), 'a');
  await downloadTo(conn, '/one.bin', to);
  assert.deepEqual([...fs.readFileSync(path.join(to, 'one.bin'))], [0, 1, 2]);
  await conn.call('rename', '/one.bin', '/two.bin');
  await conn.call('unlink', '/two.bin');
  await conn.call('mkdir', '/new');
  assert.deepEqual((await conn.list('/')).entries.map((e) => e.name), ['new', 'site']);
  await assert.rejects(conn.call('rmdir', '/site')); // only an empty folder
});

test('the transfer folder stays in its place whatever the host is called', (t) => {
  const base = temp(t);
  for (const host of ['srv.example.com', '[::1]', '..', '..\\..\\x']) assert.equal(path.dirname(network.transferFolder(base, host)), base, host);
});

test('a folder gets a drive letter, the same one again, and gives it back', { skip: !win }, async (t) => {
  const dir = temp(t, { 'a.txt': 'x' });
  const letter = await network.letterFor(dir);
  try {
    assert.equal(fs.readFileSync(`${letter}\\a.txt`, 'utf8'), 'x');
    assert.equal(await network.letterFor(dir), letter);
  } finally { await network.freeLetter(letter); }
  assert.equal(fs.existsSync(`${letter}\\a.txt`), false);
});
