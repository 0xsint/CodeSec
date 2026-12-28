'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createOutside, relativeInside, readText } = require('../outside');
const { match } = require('../ui/palette-match');
const { bundle } = require('../vscode-import');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-outside-'));
test.after(() => fs.rmSync(dir, { recursive: true, force: true }));
const put = (rel, text) => { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text); return f; };

test('relativeInside tells project files from others', () => {
  const root = path.join(dir, 'proj');
  assert.equal(relativeInside(root, put('proj/src/a.js', '1')), 'src/a.js');
  assert.equal(relativeInside(root, put('proj/..odd.js', '1')), '..odd.js');
  assert.equal(relativeInside(root, put('proj2/a.js', '1')), null);
  assert.equal(relativeInside(root, root), null);
});

test('only files the user picked can be written outside the project', () => {
  const outside = createOutside();
  const key = outside.add(put('else/x.txt', 'old'));
  assert.ok(!key.includes('\\'));
  outside.write(key, 'new');
  assert.equal(readText(outside.file(key), 100), 'new');
  const other = put('else/y.txt', 'keep').split(path.sep).join('/');
  assert.throws(() => outside.write(other, 'x'), /outside the open project/);
  assert.equal(fs.readFileSync(other, 'utf8'), 'keep');
});

test('binary and large files are refused, since saving would damage them', () => {
  assert.throws(() => readText(put('b.exe', Buffer.from([77, 90, 0, 1])), 100), /not a text file/);
  assert.throws(() => readText(put('big.txt', 'x'.repeat(101)), 100), /too large/);
});

test('the palette ranks matches, and shows what cannot run only when searched for, last', () => {
  const commands = [
    { id: 'pull', title: 'Git: Pull' }, { id: 'open', title: 'File: Open Folder' }, { id: 'snip', title: 'Insert Snippet: open', searchOnly: true },
    { id: 'lens', title: 'Open Changes', from: 'GitLens', off: true },
  ];
  const ids = (q, recent) => match(commands, q, recent).map((c) => c.id);
  assert.deepEqual(ids(''), ['pull', 'open']);
  assert.deepEqual(ids('', ['open']), ['open', 'pull']);
  assert.deepEqual(ids('OPEN'), ['open', 'snip', 'lens']);
  assert.deepEqual(ids('folder open'), ['open']);
  assert.deepEqual(ids('gitlens'), ['lens']);
  assert.deepEqual(ids('zzz'), []);
});

test('an import names the extension\'s commands, translated, without the ones it hides', () => {
  put('ext/package.json', JSON.stringify({ publisher: 'a', name: 'b', version: '1.0.0', contributes: {
    commands: [{ command: 'b.go', title: '%go%', category: 'Bee' }, { command: 'b.secret', title: 'Secret' }, { command: 'b.untitled' }],
    menus: { commandPalette: [{ command: 'b.secret', when: 'false' }, { command: 'b.go', when: 'editorFocus' }] },
  } }));
  put('ext/package.nls.json', '{"go":"Go now"}');
  assert.deepEqual(bundle(path.join(dir, 'ext')).commands, [{ id: 'b.go', title: 'Bee: Go now' }]);
});
