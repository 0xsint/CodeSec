'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const { createSecrets } = require('../secrets');
const { createServer } = require('../collab');

const VALUE = 'hunter2-the-secret';
function project(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-secrets-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  for (const [name, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), body); }
  return root;
}
async function share(t, root, opts = {}) {
  const collab = createServer(root, { readOnly: false, ...opts });
  await new Promise((r) => collab.server.listen(0, '127.0.0.1', r));
  t.after(() => collab.close());
  const url = (what, q = {}) => `http://127.0.0.1:${collab.server.address().port}/api/${what}?${new URLSearchParams({ token: collab.token, ...q })}`;
  return { collab, url, get: (rel) => fetch(url('file', { path: rel })), post: (rel, body, more) => fetch(url('file', { path: rel, ...more }), { method: 'POST', body }) };
}

test('what is obviously secret is found, and what only looks like it is not', () => {
  const { named } = createSecrets('.');
  for (const f of ['.env', '.ENV', '.env.local', 'app/.env.production', 'prod.env', '.env.bak', '.env~', '..env.swp', '.env (2)', '.envrc', '.npmrc', '.git-credentials', 'id_rsa', 'id_ed25519', 'server.pem', 'tls.key', 'cert.pfx', 'release.jks', 'terraform.tfstate.backup', 'prod.tfvars', 'secrets.yml', 'config/secrets.prod.yaml', 'credentials.json', '.aws/config', 'secrets/any.txt', 'client_secret_12.json', 'my-service-account.json', 'wp-config.php', '.git/config', '.git/hooks/pre-commit']) assert.ok(named(f), f);
  for (const f of ['.env.example', '.env.local.example', '.env.template', 'secrets.example.yml', 'env.js', 'src/env/index.js', 'next-env.d.ts', 'environment.ts', 'id_rsa.pub', 'public.crt', 'key.js', 'monkey.png', 'secrets.js', 'credentials.ts', 'tokens.css', 'package.json', '.gitignore', '.github/workflows/a.yml']) assert.ok(!named(f), f);
});

test('the user can add files, folders and globs, and share one after all, but never .git', () => {
  let rules = ['config/production.json', 'Private/', '*.dump', '!public.pem', '!.git', ''];
  const { named } = createSecrets('.', () => rules);
  for (const f of ['config/production.json', 'private/a.js', 'x/private/a.js', 'db/today.dump', 'other.pem', '.git/config']) assert.ok(named(f), f);
  for (const f of ['config/test.json', 'x/public.pem']) assert.ok(!named(f), f);
  rules = [];
  assert.ok(!named('db/today.dump') && named('public.pem'), 'a change counts at once');
});

test('guests see the name of a secret file but cannot read, change, create or replace one', async (t) => {
  const root = project(t, { '.env': VALUE, 'src/a.js': 'a', '.ssh/id_rsa': VALUE, '.git/config': VALUE, 'app/key.pem': VALUE });
  const { collab, url, get, post } = await share(t, root);
  const { tree } = await (await fetch(url('tree'))).json();
  assert.deepEqual(tree.children.find((c) => c.name === '.env'), { name: '.env', path: '.env', type: 'file', secret: true });
  assert.deepEqual(tree.children.find((c) => c.name === '.ssh').children, [], 'not even which keys there are');
  assert.deepEqual(collab.secrets.sort(), ['.env', '.ssh/', 'app/key.pem']);
  assert.equal((await get('src/a.js')).status, 200);
  const ways = ['.env', './.env', 'src/../.env', 'src\\..\\.env', '.ssh/id_rsa', '.git/config', 'app//key.pem', path.join(root, '.env')];
  if (process.platform === 'win32') ways.push('.ENV', '.env.', '.env ', '.env::$DATA', '.git::$INDEX_ALLOCATION/config', '.GIT/config');
  for (const way of ways) {
    const r = await get(way);
    assert.notEqual(r.status, 200, way);
    assert.doesNotMatch(await r.text(), /hunter2/, way);
    assert.notEqual((await post(way, 'changed')).status, 200, way);
  }
  for (const made of ['.env.local', 'new/.env', '.git/hooks/pre-commit', 'x.pem']) {
    assert.equal((await post(made, 'x', { create: '1' })).status, 403, made);
    assert.ok(!fs.existsSync(path.join(root, made)), made);
  }
  assert.equal((await fetch(url('mkdir', { path: '.git/x' }), { method: 'POST' })).status, 403);
  for (const f of ['.env', '.ssh/id_rsa', '.git/config', 'app/key.pem']) assert.equal(fs.readFileSync(path.join(root, f), 'utf8'), VALUE);
  assert.equal((await post('src/b.js', '', { create: '1' })).status, 200);
});

test('a link or a short Windows name does not lead around it', async (t) => {
  const root = project(t, { '.env': VALUE, 'keep/secrets/a.txt': VALUE });
  const { get, post } = await share(t, root);
  const names = [];
  try { fs.symlinkSync(path.join(root, '.env'), path.join(root, 'notes.txt')); names.push('notes.txt'); } catch { /* Windows wants a right for this */ }
  fs.symlinkSync(path.join(root, 'keep', 'secrets'), path.join(root, 'docs'), 'junction');
  names.push('docs/a.txt');
  if (process.platform === 'win32') for (const m of cp.execSync('dir /x /a', { cwd: root, encoding: 'latin1' }).matchAll(/\s(\S*~\d\S*)\s/g)) names.push(m[1]);
  for (const name of names) assert.equal((await get(name)).status, 403, name);
  assert.equal((await post('docs/new.txt', 'x', { create: '1' })).status, 403);
  t.diagnostic(`tried ${names.join(', ')}`);
});

test('a live guest gets nothing of a secret file, and no word that it changed', async (t) => {
  const root = project(t, { '.env': VALUE, 'a.txt': 'a' });
  const { collab } = await share(t, root);
  const ws = new WebSocket(`ws://127.0.0.1:${collab.server.address().port}/ws?token=${collab.token}`);
  const got = [];
  ws.onmessage = (m) => got.push(m.data);
  await new Promise((r) => { ws.onopen = r; });
  ws.send(JSON.stringify({ type: 'open', path: '.env' }));
  await new Promise((r) => setTimeout(r, 200));
  fs.writeFileSync(path.join(root, '.env'), `${VALUE} again`);
  await new Promise((r) => setTimeout(r, 500));
  ws.close();
  assert.ok(got.some((m) => /keeps this file secret/.test(m)));
  assert.doesNotMatch(got.join(), /hunter2/);
  assert.ok(!got.some((m) => /"change"/.test(m) && /\.env/.test(m)));
});
