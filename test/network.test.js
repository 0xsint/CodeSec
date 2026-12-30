'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { normalizeShare, rdpFile } = require('../network');
const features = require('../features');

test('normalizeShare takes the usual spellings and refuses other paths', () => {
  assert.deepEqual(normalizeShare('smb://nas/code/site/'), { root: '\\\\nas\\code', path: '\\\\nas\\code\\site' });
  assert.deepEqual(normalizeShare('\\\\10.0.0.5\\C$'), { root: '\\\\10.0.0.5\\C$', path: '\\\\10.0.0.5\\C$' });
  for (const bad of ['', 'nas', '\\\\nas', 'C:\\x', '\\\\.\\pipe\\x', '\\\\?\\C:\\x', '\\\\nas\\code\\..\\x']) assert.throws(() => normalizeShare(bad), /Enter a share/, bad);
});

test('rdpFile shares no drive unless one is chosen', () => {
  const none = rdpFile({ host: 'srv', user: 'DOM\\me' });
  assert.match(none, /^full address:s:srv:3389\r\nusername:s:DOM\\me\r\n/);
  assert.match(none, /\r\ndrivestoredirect:s:\r\n/);
  assert.match(rdpFile({ host: 'srv', port: 3390, drive: 'd:' }), /drivestoredirect:s:D:\\;\r\n/);
});

test('rdpFile refuses values that could add settings of their own', () => {
  assert.throws(() => rdpFile({ host: 'srv\r\ndrivestoredirect:s:*' }), /name or address/);
  assert.throws(() => rdpFile({ host: 'srv', user: 'me\r\nx:s:y' }), /valid user/);
  assert.throws(() => rdpFile({ host: 'srv', drive: '*' }), /drive such as/);
  assert.throws(() => rdpFile({ host: 'srv', port: 70000 }), /port/);
});

test('features: all on without a file, and the server part needs SSH', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-features-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(features.read(dir), features.ALL);
  fs.writeFileSync(path.join(dir, 'features.json'), '{"ssh":false,"server":true,"network":true,"gitExclude":false}');
  assert.deepEqual(features.read(dir), { ssh: false, server: false, network: true, gitExclude: false, containers: true });
});
