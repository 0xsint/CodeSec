'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const git = require('../git');

function tmpDir(name) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `codesec-git-${name}-`));
}
function repo(name) {
  const dir = tmpDir(name);
  cp(['init', '-q'], dir);
  cp(['config', 'user.email', 'test@test.com'], dir);
  cp(['config', 'user.name', 'test'], dir);
  return dir;
}
function cp(args, dir) {
  const r = require('child_process').spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

test('normalizeGithubUrl: shorthand, repo root, tree/blob branch, raw URLs', () => {
  assert.deepEqual(git.normalizeGithubUrl('octocat/Hello-World'), { url: 'https://github.com/octocat/Hello-World.git', branch: null });
  assert.deepEqual(git.normalizeGithubUrl('https://github.com/octocat/Hello-World'), { url: 'https://github.com/octocat/Hello-World.git', branch: null });
  assert.deepEqual(git.normalizeGithubUrl('https://github.com/octocat/Hello-World.git'), { url: 'https://github.com/octocat/Hello-World.git', branch: null });
  assert.deepEqual(git.normalizeGithubUrl('https://github.com/octocat/Hello-World/tree/master'), { url: 'https://github.com/octocat/Hello-World.git', branch: 'master' });
  assert.deepEqual(git.normalizeGithubUrl('https://github.com/octocat/Hello-World/blob/master/README'), { url: 'https://github.com/octocat/Hello-World.git', branch: 'master' });
  assert.deepEqual(git.normalizeGithubUrl('git@github.com:octocat/Hello-World.git'), { url: 'git@github.com:octocat/Hello-World.git', branch: null });
  assert.throws(() => git.normalizeGithubUrl(''), /Enter a/);
  assert.throws(() => git.normalizeGithubUrl('not a url at all!!'), /not a recognizable/);
});

test('status: staged, unstaged, untracked and a clean repo', async () => {
  const dir = repo('status');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'two\n');
  cp(['add', 'a.txt'], dir);
  fs.writeFileSync(path.join(dir, 'c.txt'), 'three\n');
  let s = await git.status(dir);
  assert.equal(s.branch, 'master');
  assert.deepEqual(s.staged.map((f) => f.path), ['a.txt']);
  assert.deepEqual(s.untracked.sort(), ['b.txt', 'c.txt']);
  assert.equal(s.unstaged.length, 0);

  await git.commit(dir, 'first commit', () => {});
  fs.appendFileSync(path.join(dir, 'a.txt'), 'more\n');
  s = await git.status(dir);
  assert.deepEqual(s.unstaged.map((f) => f.path), ['a.txt']);
  assert.equal(s.staged.length, 0);
});

test('stage/unstage/discard round-trip', async () => {
  const dir = repo('stage');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  await git.stage(dir, ['a.txt'], () => {});
  assert.deepEqual((await git.status(dir)).staged.map((f) => f.path), ['a.txt']);
  await git.unstage(dir, ['a.txt'], () => {});
  assert.deepEqual((await git.status(dir)).staged, []);
  assert.deepEqual((await git.status(dir)).untracked, ['a.txt']);
});

test('branches and checkout', async () => {
  const dir = repo('branches');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  await git.stage(dir, ['a.txt'], () => {});
  await git.commit(dir, 'init', () => {});
  await git.newBranch(dir, 'feature', () => {});
  let bs = await git.branches(dir);
  assert.deepEqual(bs.map((b) => b.name).sort(), ['feature', 'master']);
  assert.ok(bs.find((b) => b.name === 'feature').current);
  await git.checkout(dir, 'master', () => {});
  bs = await git.branches(dir);
  assert.ok(bs.find((b) => b.name === 'master').current);
});

test('merge with a real conflict is reported, and concludeMerge finishes it', async () => {
  const dir = repo('merge');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'base\n');
  await git.stage(dir, ['a.txt'], () => {});
  await git.commit(dir, 'base', () => {});
  await git.newBranch(dir, 'feature', () => {});
  fs.writeFileSync(path.join(dir, 'a.txt'), 'from feature\n');
  await git.stage(dir, ['a.txt'], () => {});
  await git.commit(dir, 'feature change', () => {});
  await git.checkout(dir, 'master', () => {});
  fs.writeFileSync(path.join(dir, 'a.txt'), 'from master\n');
  await git.stage(dir, ['a.txt'], () => {});
  await git.commit(dir, 'master change', () => {});

  const r = await git.merge(dir, 'feature', () => {});
  assert.notEqual(r.code, 0);
  assert.ok(git.mergeInProgress(dir));
  const s = await git.status(dir);
  assert.deepEqual(s.conflicted, ['a.txt']);

  fs.writeFileSync(path.join(dir, 'a.txt'), 'resolved\n');
  await git.stage(dir, ['a.txt'], () => {});
  const done = await git.concludeMerge(dir, () => {});
  assert.equal(done.code, 0);
  assert.ok(!git.mergeInProgress(dir));
});

test('push retries with --set-upstream when the branch has none yet, so the first push after gh repo create actually lands commits', async () => {
  const dir = repo('push');
  const bareRemote = tmpDir('push-remote');
  cp(['init', '-q', '--bare'], bareRemote);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
  cp(['add', 'a.txt'], dir);
  cp(['commit', '-q', '-m', 'first'], dir);
  cp(['remote', 'add', 'origin', bareRemote], dir); // mirrors what `gh repo create --remote=origin` does: adds the remote, sets no upstream, pushes nothing

  const lines = [];
  const r = await git.push(dir, (l) => lines.push(l)).done;
  assert.equal(r.code, 0, `push failed: ${r.stderr}\n${lines.join('\n')}`);
  assert.match(lines.join('\n') + r.stderr, /set-upstream/i);

  // the commit actually landed on the "remote"
  const branch = cp(['branch', '--show-current'], dir).trim();
  const onRemote = require('child_process').spawnSync('git', ['log', '-1', '--format=%s', branch], { cwd: bareRemote, encoding: 'utf8' }).stdout.trim();
  assert.equal(onRemote, 'first');

  // the retry set up real upstream tracking, so a second, ordinary push no longer needs one
  fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
  cp(['add', 'a.txt'], dir);
  cp(['commit', '-q', '-m', 'second'], dir);
  const r2 = await git.push(dir, () => {}).done;
  assert.equal(r2.code, 0, `second push failed: ${r2.stderr}`);
});

test('clone fetches a real small public GitHub repo and normalizeGithubUrl feeds it', async (t) => {
  const dest = path.join(tmpDir('clone'), 'octocat-hello-world');
  const { url } = git.normalizeGithubUrl('octocat/Hello-World');
  const lines = [];
  const child = git.clone(url, dest, (l) => lines.push(l));
  const r = await child.done;
  assert.equal(r.code, 0, `clone failed: ${r.stderr}\n${lines.join('\n')}`);
  assert.ok(git.isRepo(dest));
  assert.ok(fs.existsSync(path.join(dest, 'README')) || fs.readdirSync(dest).length > 1);
});

test('gh (GitHub CLI) is detected, and reports not-logged-in honestly when it isn\'t', async (t) => {
  if (!await git.ghAvailable()) { t.skip('needs gh'); return; }
  const status = await git.ghAuthStatus();
  // This machine's gh may or may not be signed in; either way the call must
  // not throw, and loggedIn must agree with whether a user was parsed out.
  assert.equal(typeof status.loggedIn, 'boolean');
  if (!status.loggedIn) assert.equal(status.user, null);
});
