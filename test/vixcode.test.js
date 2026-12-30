'use strict';
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { createVixcode, split, titleOf, groupLinks, SCOPES, CLIENT_ID } = require('../vixcode');

/** A stand-in for the site, as strict about tokens as the real one says it is. */
async function site(t, { answer = () => ({ ok: true }), expires = 3600 } = {}) {
  const s = { codes: new Map(), access: new Set(), refresh: new Set(), used: new Set(), calls: [], n: 0, down: false, deny: false, iss: null };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', async () => {
      const say = (status, data) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(data)); };
      const url = new URL(req.url, 'http://x');
      s.calls.push(`${req.method} ${url.pathname}`);
      if (s.down) return req.socket.destroy();
      const give = () => { s.n++; const a = `vxa_${s.n}`; const r = `vxr_${s.n}`; s.access.add(a); s.refresh.add(r); say(200, { access_token: a, refresh_token: r, expires_in: expires, token_type: 'Bearer' }); };
      const form = new URLSearchParams(body);
      if (url.pathname === '/oauth/token') {
        if (form.get('client_id') !== 'app_1') return say(401, { error: 'invalid_client' });
        if (form.get('grant_type') === 'refresh_token') {
          await new Promise((r) => setTimeout(r, 30));
          const r = form.get('refresh_token');
          if (!s.refresh.delete(r)) { s.access.clear(); s.refresh.clear(); return say(400, { error: 'invalid_grant' }); }
          s.access.clear();
          return give();
        }
        const code = s.codes.get(form.get('code'));
        s.codes.delete(form.get('code'));
        if (!code || code.redirect_uri !== form.get('redirect_uri') || crypto.createHash('sha256').update(form.get('code_verifier')).digest('base64url') !== code.code_challenge) return say(400, { error: 'invalid_grant' });
        return give();
      }
      if (url.pathname === '/oauth/revoke') { s.revoked = form.get('token'); return say(200, {}); }
      if (!s.access.has(String(req.headers.authorization).replace('Bearer ', ''))) return say(401, { detail: 'Sign in' });
      return answer({ path: url.pathname, method: req.method, body: body && JSON.parse(body), res, say, s });
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  s.base = `http://127.0.0.1:${server.address().port}`;
  /** The site's page with the code, after the user has allowed the app. */
  s.browser = async (address) => { const q = Object.fromEntries(new URL(address).searchParams); s.asked = q; s.code = crypto.randomBytes(32).toString('base64url'); s.codes.set(s.code, q); };
  return s;
}
const memory = (value = null) => ({ value, read() { return this.value; }, write(v) { this.value = v; } });
/** A CodeSec whose user pastes the code, or what `paste` says. */
const make = (s, { paste = () => s.code, ...more } = {}) => {
  const v = createVixcode({ base: s.base, clientId: () => 'app_1', store: memory(), openBrowser: async (a) => { await s.browser(a); setImmediate(() => { const c = paste(); if (c) v.code(c); }); }, ...more });
  return v;
};

test('signing in: through the browser, with PKCE, and the tokens are kept', async (t) => {
  const s = await site(t, { answer: ({ say }) => say(200, { user: 'ann', premium: true }) });
  const store = memory();
  const v = make(s, { store });
  await assert.rejects(v.me(), /Sign in/);
  await v.signIn();
  assert.deepEqual([s.asked.code_challenge_method, s.asked.scope, s.asked.response_type], ['S256', SCOPES.join(' '), 'code']);
  assert.equal(s.asked.redirect_uri, `${s.base}/app/callback`);
  assert.equal(store.value.access, 'vxa_1');
  assert.equal((await v.me()).user, 'ann');
  assert.throws(() => v.code(s.code), /first/); // nobody is signing in any more
  assert.equal(await v.signOut(), true);
  assert.deepEqual([store.value, s.revoked, v.signedIn()], [null, 'vxr_1', false]);
});

test('signing in: a wrong or foreign code, no ID, too late, and cancelled', async (t) => {
  const s = await site(t);
  // Something else that was copied is refused, and the right code still works.
  const v = make(s, { paste: () => { assert.throws(() => v.code('hello there'), /not the code/); assert.throws(() => v.code(''), /not the code/); return ` ${s.code}\n`; } });
  await v.signIn();
  assert.equal(v.signedIn(), true);
  // A code made for another sign-in, such as one that somebody sends the user, does not fit this one's secret.
  const other = make(s, { paste: () => { const c = crypto.randomBytes(32).toString('base64url'); s.codes.set(c, { ...s.asked, code_challenge: 'x' }); return c; } });
  await assert.rejects(other.signIn(), /did not take that code/);
  assert.equal(other.signedIn(), false);
  await assert.rejects(make(s, { clientId: () => 'app_nobody' }).signIn(), (e) => e.status === 401 && /client ID app_nobody[^]*without a secret/.test(e.message));
  await assert.rejects(make(s, { paste: () => '', signInMs: 50 }).signIn(), /within 10 minutes/);
  const gone = make(s, { paste: () => { gone.cancel(); } });
  await assert.rejects(gone.signIn(), /cancelled/);
});

test('the built-in app ID is used unless the settings name another', async (t) => {
  const s = await site(t);
  for (const own of ['', 'CodeSec']) { // a name is no ID
    await make(s, { clientId: () => own, paste: () => '', signInMs: 20 }).signIn().catch(() => {});
    assert.equal(s.asked.client_id, CLIENT_ID);
  }
  assert.match(CLIENT_ID, /^app_[\w-]{10,}$/);
});

test('tokens are renewed once, also for many questions and several windows at a time', async (t) => {
  const s = await site(t, { answer: ({ say }) => say(200, []) });
  const store = memory();
  let held = false;
  const lock = async () => { if (held) return null; held = true; return () => { held = false; }; };
  const [a, b] = [make(s, { store, lock }), make(s, { store, lock })];
  await a.signIn();
  for (const old of [() => { store.value = { ...store.value, until: 0 }; }, () => { s.access.clear(); }]) { // too old, or taken back by the site
    const before = s.n;
    old();
    await Promise.all([a.links(), a.links(), b.links(), b.links(), a.me()]);
    assert.equal(s.n, before + 1);
    assert.equal(store.value.access, `vxa_${s.n}`);
  }
  assert.equal(held, false);
});

test('without a connection the sign-in is kept; when the site has ended it, it is forgotten', async (t) => {
  const s = await site(t, { answer: ({ say }) => say(200, []) });
  const store = memory();
  const v = make(s, { store });
  await v.signIn();
  store.value = { ...store.value, until: 0 };
  s.down = true;
  await assert.rejects(v.links(), /cannot be reached/);
  assert.equal(store.value.refresh, 'vxr_1');
  s.down = false;
  await v.links();
  s.refresh.clear(); s.access.clear();
  await assert.rejects(v.links(), /has ended/);
  assert.equal(store.value, null);
});

test('problems are told in the words of the site, and IDs cannot lead elsewhere', async (t) => {
  const s = await site(t, { answer: ({ path: p, say }) => (p === '/api/cloud' ? say(409, { detail: 'It has a key in it.', secrets: [{ path: 'a.py', line: 2 }] }) : say(403, { detail: 'You need Premium.' })) });
  const v = make(s);
  await v.signIn();
  await assert.rejects(v.scan('a.py', 'x'), (e) => e.status === 403 && e.message === 'VixCode: You need Premium.');
  await assert.rejects(v.shareFiles({ files: [] }), (e) => e.secrets[0].path === 'a.py' && e.secrets[0].line === 2);
  const n = s.calls.length;
  for (const key of ['../me', 'a/b', '', undefined, 'a?b']) assert.throws(() => v.unlink(key), /valid ID/);
  assert.equal(s.calls.length, n);
});

test('a project is split into parts the site takes, and nothing gets lost', () => {
  const small = Array.from({ length: 120 }, (_, i) => ({ path: `f${i}.js`, code: 'x' }));
  assert.deepEqual(split(small).parts.map((p) => p.length), [50, 50, 20]);
  const big = Array.from({ length: 9 }, (_, i) => ({ path: `é${i}.txt`, code: '\n"é'.repeat(100000) })); // much longer once written as JSON
  const { parts, leftOut } = split([...big, { path: 'long.txt', code: 'x'.repeat(400001) }, { path: `${'d/'.repeat(100)}x`, code: '' }]);
  assert.deepEqual(parts.flat(), big);
  assert.equal(leftOut.length, 2);
  for (const files of parts) assert.ok(Buffer.byteLength(JSON.stringify({ title: 'x'.repeat(100), files, keep: true, allow_secrets: false })) < 2e6);
  assert.deepEqual(split([]), { parts: [], leftOut: [] });
});

test('the parts of an upload are put together again, and a missing one is noticed', () => {
  const when = new Date('2026-12-28T10:00:00Z');
  const link = (title, key, expires = 9) => ({ title, key, files: 2, expires });
  const name = `my (old) app${'x'.repeat(80)}`;
  const t = (i) => titleOf(name, when, i, 12);
  assert.ok(t(11).length <= 100);
  const got = groupLinks([link(t(10), 'k11'), link('Shared code', 's'), link(t(1), 'k2', 5), link(t(0), 'k1'), link(titleOf(name, new Date('2026-12-28T10:00:01Z'), 0, 1), 'other')]);
  assert.deepEqual(got.map((g) => [g.keys, g.files, g.expires, g.missing, g.project]), [[['k1', 'k2', 'k11'], 6, 5, 9, true], [['s'], 2, 9, 0, false], [['other'], 2, 9, 0, true]]);
});

test('an upload can be stopped, and reading a link sends no permission', async (t) => {
  let seen;
  const s = await site(t, { answer: () => {} }); // never answers
  const v = make(s);
  await v.signIn();
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 50);
  await assert.rejects(v.shareFiles({ title: 'x', files: [{ path: 'a', code: '' }], keep: true }, stop.signal));
  const open = http.createServer((q, r) => { seen = q.headers.authorization; r.end('{"contents":[{"path":"a","code":"b"}]}'); });
  await new Promise((r) => open.listen(0, '127.0.0.1', r));
  t.after(() => open.close());
  const reader = createVixcode({ base: `http://127.0.0.1:${open.address().port}`, clientId: () => '', store: memory({ access: 'secret', refresh: 'r', until: Date.now() + 1e6 }), openBrowser() {} });
  assert.equal((await reader.shared('k')).contents[0].code, 'b');
  assert.equal(seen, undefined);
});

test('no permission for tasks on the site is asked for', () => { assert.deepEqual(SCOPES, ['cloud:read', 'cloud:write', 'scan']); });

test('the installed app has it', () => {
  assert.ok(require('../package.json').build.files.includes('vixcode.js'));
  assert.match(fs.readFileSync(path.join(__dirname, '../ui/index.html'), 'utf8'), /src="vixcode\.js"/);
});
