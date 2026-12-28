'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const git = require('../git');

function repo(t, files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-exclude-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
    return r.stdout;
  };
  run('init', '-q'); run('config', 'user.email', 'test@test.com'); run('config', 'user.name', 'test');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  return { dir, run, ignore: () => fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), untracked: () => run('ls-files', '--others', '--exclude-standard').split('\n').filter(Boolean) };
}

test('a file and a folder are excluded, listed and included again', async (t) => {
  const r = repo(t, { 'secret.env': 'x', 'logs/a.log': 'x', 'sub/secret.env': 'x' });
  assert.deepEqual(await git.exclude(r.dir, 'secret.env'), { wasTracked: false });
  await git.exclude(r.dir, 'logs');
  await git.exclude(r.dir, 'logs'); // twice adds one line
  assert.equal(r.ignore(), '/secret.env\n/logs/\n');
  assert.deepEqual(r.untracked(), ['.gitignore', 'sub/secret.env']); // only the one that was named
  assert.deepEqual((await git.excluded(r.dir)).sort(), ['logs/', 'secret.env']);
  await git.include(r.dir, 'secret.env');
  await git.include(r.dir, 'logs/');
  assert.equal(r.ignore(), '');
  assert.deepEqual(await git.excluded(r.dir), []);
});

test('a tracked file leaves the repository but stays on disk', async (t) => {
  const r = repo(t, { 'key.txt': 'k', 'a.txt': 'a' });
  r.run('add', '.'); r.run('commit', '-qm', 'one');
  fs.writeFileSync(path.join(r.dir, 'key.txt'), 'edited');
  assert.deepEqual(await git.exclude(r.dir, 'key.txt'), { wasTracked: true });
  assert.deepEqual(r.run('ls-files').split('\n').filter(Boolean), ['a.txt']);
  assert.equal(fs.readFileSync(path.join(r.dir, 'key.txt'), 'utf8'), 'edited');
});

test('names with special characters match only themselves', async (t) => {
  const r = repo(t, { 'a[1].txt': 'x', 'a1.txt': 'x', '#note.txt': 'x', '!b.txt': 'x', 'with space.txt': 'x' });
  for (const f of ['a[1].txt', '#note.txt', '!b.txt', 'with space.txt']) await git.exclude(r.dir, f);
  assert.deepEqual(r.untracked(), ['.gitignore', 'a1.txt']);
});

test('including a file overrides a wider rule, and excluding it again undoes that', async (t) => {
  const r = repo(t, { '.gitignore': '*.log\r\n', 'keep.log': 'x', 'other.log': 'x' });
  await git.include(r.dir, 'keep.log');
  assert.equal(r.ignore(), '*.log\r\n!/keep.log\r\n');
  assert.deepEqual(r.untracked(), ['.gitignore', 'keep.log']);
  await git.exclude(r.dir, 'keep.log');
  assert.equal(r.ignore(), '*.log\r\n');
});

test('a file inside an excluded folder is reported, not silently left out', async (t) => {
  const r = repo(t, { '.gitignore': 'out/\n', 'out/a.txt': 'x' });
  await assert.rejects(git.include(r.dir, 'out/a.txt'), /still excluded by "out\/"/);
});

test('paths outside the project are refused', async (t) => {
  const r = repo(t, { 'a.txt': 'x' });
  for (const bad of ['', '.', '../x', 'missing.txt', 'a.txt\n*']) await assert.rejects(git.exclude(r.dir, bad), /Enter a file|is not in this project/);
});
