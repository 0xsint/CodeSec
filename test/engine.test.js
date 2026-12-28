'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { walk, resolveInside, resolveNewInside, createFile, createFolder, movePath, copyPath, deletePath, uniqueDestination, applyFix, fixesFor } = require('../files');
const { scan } = require('../engine/scanner');
const { RULES } = require('../engine/rules');

function project(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-'));
  for (const [name, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
  }
  return root;
}

test('walk skips dependency folders', () => {
  const root = project({ 'a.js': 'x', 'node_modules/b.js': 'x', 'sub/c.py': 'x' });
  assert.deepStrictEqual([...walk(root)].map((p) => path.basename(p)), ['a.js', 'c.py']);
});

test('paths outside the project are refused', () => {
  const root = project({ 'a.js': 'x' });
  assert.throws(() => resolveInside(path.join(root), '../'), /outside/);
});

test('createFile/createFolder make new entries, including nested ones, and refuse to escape the project', () => {
  const root = project({ 'a.js': 'x' });
  createFile(root, 'src/new.js');
  assert.strictEqual(fs.readFileSync(path.join(root, 'src', 'new.js'), 'utf8'), '');
  createFolder(root, 'deep/nested/dir');
  assert.ok(fs.statSync(path.join(root, 'deep', 'nested', 'dir')).isDirectory());
  assert.throws(() => createFile(root, '../escape.js'), /outside/);
  assert.throws(() => resolveNewInside(root, '../escape'), /outside/);
  assert.throws(() => createFile(root, 'src/new.js'), /already exists/);
});

test('movePath renames/moves a file, refuses to overwrite, and refuses to move a folder into its own subfolder', () => {
  const root = project({ 'src/a.js': 'x', 'src/sub/b.js': 'y' });
  movePath(root, 'src/a.js', 'lib/a.js');
  assert.ok(!fs.existsSync(path.join(root, 'src', 'a.js')));
  assert.strictEqual(fs.readFileSync(path.join(root, 'lib', 'a.js'), 'utf8'), 'x');
  assert.throws(() => movePath(root, 'lib/a.js', 'src/sub/b.js'), /already exists/);
  assert.throws(() => movePath(root, 'src', 'src/sub/deeper'), /into itself/);
});

test('copyPath duplicates a folder recursively and refuses to overwrite an existing destination', () => {
  const root = project({ 'src/a.js': 'x', 'src/sub/b.js': 'y' });
  copyPath(root, 'src', 'src-copy');
  assert.strictEqual(fs.readFileSync(path.join(root, 'src-copy', 'a.js'), 'utf8'), 'x');
  assert.strictEqual(fs.readFileSync(path.join(root, 'src-copy', 'sub', 'b.js'), 'utf8'), 'y');
  assert.ok(fs.existsSync(path.join(root, 'src', 'a.js')), 'the original is untouched');
  assert.throws(() => copyPath(root, 'src', 'src-copy'), /already exists/);
});

test('deletePath removes a file or folder for real, and only from inside the project', () => {
  const root = project({ 'a.js': 'x', 'dir/b.js': 'y' });
  deletePath(root, 'a.js');
  assert.ok(!fs.existsSync(path.join(root, 'a.js')));
  deletePath(root, 'dir');
  assert.ok(!fs.existsSync(path.join(root, 'dir')));
  assert.throws(() => deletePath(root, '../nope'), /outside|no such file/);
});

test('uniqueDestination leaves a free path alone and numbers a colliding one', () => {
  const root = project({ 'a.txt': 'x', 'a (2).txt': 'y' });
  assert.strictEqual(uniqueDestination(root, 'free.txt'), 'free.txt');
  assert.strictEqual(uniqueDestination(root, 'a.txt'), 'a (3).txt');
});

test('applyFix writes the fix and keeps CRLF line endings', () => {
  const rule = RULES.find((r) => r.langs.includes('python') && scan(r.bad, { fileName: 'x.py' }).some((f) => f.edits));
  const root = project({ 'x.py': `# header\r\n${rule.bad}\r\n` });
  const file = path.join(root, 'x.py');
  const found = scan(fs.readFileSync(file, 'utf8'), { fileName: file }).find((f) => f.edits);
  applyFix(root, 'x.py', found);
  const after = fs.readFileSync(file, 'utf8');
  assert.ok(after.startsWith('# header\r\n'));
  assert.ok(!scan(after, { fileName: file }).some((f) => f.ruleId === found.ruleId));
  assert.throws(() => applyFix(root, 'x.py', found), /changed since the scan/);
});

test('fixesFor offers a fix and a comment that silences the finding, for text that is not saved', () => {
  const text = 'import yaml\n\ndef load(f):\n    return yaml.load(f)\n';
  const [found] = fixesFor('x.py', text);
  assert.ok(found.edits.length && found.editTitle);
  const fixed = [...found.edits].sort((a, b) => b.start - a.start).reduce((t, e) => t.slice(0, e.start) + e.text + t.slice(e.end), text);
  assert.ok(!fixesFor('x.py', fixed).some((f) => f.ruleId === found.ruleId));
  const lines = text.split('\n');
  lines.splice(found.line, 0, found.ignore);
  assert.match(found.ignore, /^ {4}# codeprotection-ignore-next-line /);
  assert.ok(!fixesFor('x.py', lines.join('\n')).some((f) => f.ruleId === found.ruleId));
  assert.deepStrictEqual(fixesFor('picture.png', text), []);
});
