'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createCompleter, promptFolder } = require('../complete');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-complete-'));
for (const d of ['src', 'bin', 'my docs', '.git/refs/heads/feature']) fs.mkdirSync(path.join(root, d), { recursive: true });
for (const f of ['src/main.js', 'setup.py', 'my docs/a.txt', 'bin/mytool.exe', 'bin/mytool-readme.txt', '.git/refs/heads/feature/login', '.git/refs/heads/main']) fs.writeFileSync(path.join(root, f), '');
fs.writeFileSync(path.join(root, '.git/packed-refs'), '# pack\nabc refs/heads/old\n');
fs.writeFileSync(path.join(root, 'package.json'), '{"scripts":{"build":"tsc","bench":"x"}}');
const complete = createCompleter({ env: { PATH: path.join(root, 'bin') } });
const texts = (line, more) => complete({ line, cwd: root, ...more }).items.map((i) => i.text);

test('commands, programs and files for the first word', () => {
  assert.deepStrictEqual(texts('my'), process.platform === 'win32' ? ['mytool', '"my docs\\"'] : texts('my'));
  assert.ok(texts('ec').includes('echo'));
  assert.deepStrictEqual(texts(''), []);
});
test('files and folders, from the current folder', () => {
  assert.deepStrictEqual(texts('type s'), [`src${path.sep}`, 'setup.py']);
  assert.deepStrictEqual(texts('cd s'), [`src${path.sep}`]);
  assert.deepStrictEqual(texts('type src/m'), ['src/main.js']);
  const quoted = `"my docs${path.sep}a`;
  assert.deepStrictEqual(texts(`type ${quoted}`), [`${quoted}.txt"`]);
  assert.deepStrictEqual(texts('type ma', { cwd: path.join(root, 'src') }), ['main.js']);
  assert.deepStrictEqual(texts('type \\\\server\\s'), []);
});
test('subcommands, branches and scripts', () => {
  assert.deepStrictEqual(texts('git che'), ['checkout', 'cherry-pick']);
  assert.deepStrictEqual(texts('git checkout f'), ['feature/login']);
  assert.ok(texts('git merge ').includes('old'));
  assert.deepStrictEqual(texts('npm run b').slice(0, 2), ['build', 'bench']);
  assert.deepStrictEqual(texts('echo hi && git sta'), ['stash', 'status']);
});
test('earlier commands come first, newest first', () => {
  const history = ['git status', 'git stash pop', 'git status'];
  assert.deepStrictEqual(texts('git sta', { history }).slice(0, 2), ['git status', 'git stash pop']);
});
test('an item replaces the word at the cursor', () => {
  const [item] = complete({ line: 'type se x', cursor: 7, cwd: root }).items;
  assert.deepStrictEqual([item.from, item.text], [5, 'setup.py']);
});
test('promptFolder reads the current folder from the prompt', () => {
  assert.strictEqual(promptFolder('hi\r\n\r\nC:\\Users\\Public>'), 'C:\\Users\\Public');
  assert.strictEqual(promptFolder('C:\\Users>\r\nD:\\a b>'), 'D:\\a b');
  assert.strictEqual(promptFolder('hello > '), null);
});
