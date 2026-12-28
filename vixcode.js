'use strict';
// The user's account on VixCode (vixcode.demoness.site): signing in, and its API, which is
// described at /api/openapi.json there.
//
// The user signs in on the website, in their browser: OAuth's authorization code flow with PKCE. The site then
// shows a code on its page /app/callback, which the user pastes into CodeSec. A code is of no use without the
// secret half that only this CodeSec knows (`verifier`). CodeSec never sees the password. What it keeps (`store`) are the tokens, and they are sent to BASE only.
//
// A refresh token works once, and using an old one ends the permission. All CodeSec windows share
// the stored one, so only one of them renews at a time (`lock`), after reading what is stored now.
//
// Kept free of Electron so it can be tested.
const crypto = require('crypto');

const BASE = 'https://vixcode.demoness.site';
/** CodeSec as registered on that site, under Apps. Not a secret. The settings may name another one. */
const CLIENT_ID = 'app_hfOmn3v9PmR_jSMLkIfs7w';
const CALLBACK = '/app/callback'; // the redirect address it is registered with, on the same site
const CODE = /^[\w-]{20,200}$/;
const SCOPES = ['cloud:read', 'cloud:write', 'scan']; // not the site's tasks: CodeSec's own run on this computer, see tasks.js
const SIGN_IN_MS = 10 * 60 * 1000;
const TIMEOUT = 30000;
const EARLY = 60000; // renew this long before the end
const PART = { files: 50, bytes: 1900000, characters: 400000 }; // what one upload may hold: the site takes 2 MB
const UPLOAD_MS = 180000; // for one part
const MAX_ANSWER = 20 * 1024 * 1024;
const isKey = (key) => typeof key === 'string' && /^[\w-]{1,64}$/.test(key);
const wait = (ms, signal) => new Promise((resolve) => { const t = setTimeout(resolve, ms); if (signal) signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true }); });

/**
 * A project as the site takes it: { parts, leftOut }. Files are { path, code }. Each part goes in one upload.
 * leftOut has the paths of files that are too long for it.
 */
function split(files) {
  const parts = [];
  const leftOut = [];
  let room = 0;
  for (const file of files) {
    const size = Buffer.byteLength(JSON.stringify(file)) + 1;
    if (file.code.length > PART.characters || file.path.length > 200 || size > PART.bytes - 1000) { leftOut.push(file.path); continue; }
    if (!parts.length || size > room || parts.at(-1).length >= PART.files) { parts.push([]); room = PART.bytes - 1000; }
    parts.at(-1).push(file);
    room -= size;
  }
  return { parts, leftOut };
}
/** The title of each part says which project it belongs to: all parts of one upload have the same `name` and `when`. */
const titleOf = (name, when, i, all) => `${name.slice(0, 50)} (${when.toISOString().slice(0, 19).replace('T', ' ')})${all > 1 ? `, part ${i + 1} of ${all}` : ''}`;
const TITLE = /^(.*) \((\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\)(?:, part (\d+) of (\d+))?$/s;
/** The site's links, with the parts of one upload put together: { title, project, keys, files, expires, missing }. */
function groupLinks(links) {
  const out = [];
  const uploads = new Map();
  for (const l of links) {
    const [, name, when, part = '1', all = '1'] = TITLE.exec(l.title || '') || [];
    if (!name) { out.push({ title: l.title, project: false, keys: [l.key], files: l.files, expires: l.expires, missing: 0 }); continue; }
    const id = `${name}\n${when}\n${all}`;
    if (!uploads.has(id)) { uploads.set(id, { title: name, when, project: true, all: Number(all), found: new Map() }); out.push(uploads.get(id)); }
    uploads.get(id).found.set(Number(part), l);
  }
  return out.map((u) => {
    if (!u.found) return u;
    const mine = [...u.found].sort((a, b) => a[0] - b[0]).map(([, l]) => l);
    const ends = mine.map((l) => l.expires).filter(Boolean);
    return { title: u.title, when: u.when, project: true, keys: mine.map((l) => l.key), files: mine.reduce((n, l) => n + (Number(l.files) || 0), 0), expires: ends.length ? Math.min(...ends) : null, missing: Math.max(0, u.all - mine.length) };
  });
}

/** What went wrong, in the site's words if it said. */
function problem(status, data) {
  const said = data && (typeof data.detail === 'string' ? data.detail : data.error_description || (data.detail && data.detail.message));
  const err = new Error(`VixCode: ${said ? String(said).slice(0, 300) : status === 429 ? 'the limit for now is reached, try again later' : status === 413 ? 'that is more than 2 MB' : status >= 500 ? `the site has a problem (${status})` : `the site refused that (${status})`}`);
  err.status = status;
  err.code = data && data.error;
  const secrets = data && (data.secrets || (data.detail && data.detail.secrets));
  if (Array.isArray(secrets)) err.secrets = secrets.slice(0, 50).map((s) => ({ path: String(s.path), line: Number(s.line) || 0 }));
  return err;
}

/**
 * store: { read(), write(tokens or null) }. lock() resolves with a function that gives it back, or null while
 * another window has it. openBrowser(url) shows the site. `clientId` returns the ID from the settings, or ''.
 */
function createVixcode({ base = BASE, clientId = () => '', store, lock = async () => () => {}, openBrowser, fetchImpl = fetch, signInMs = SIGN_IN_MS }) {
  let signing = null; // { cancel, code } while the browser is open
  let renewing = null;
  /** The site's IDs start with app_. Anything else that was entered, such as the app's name, is not one. */
  const id = () => { const own = String(clientId() || '').trim(); return own.startsWith('app_') ? own : CLIENT_ID; };

  async function send(url, options, signal, ms = TIMEOUT) {
    const limit = AbortSignal.timeout(ms);
    let res;
    let text;
    try {
      res = await fetchImpl(url, { ...options, redirect: 'error', signal: signal ? AbortSignal.any([signal, limit]) : limit });
      text = await res.text();
    } catch (err) {
      if (signal && signal.aborted) throw err;
      throw Object.assign(new Error('VixCode cannot be reached. Check the internet connection, or try again later.'), { offline: true });
    }
    let data = null;
    try { data = JSON.parse(text); } catch { /* some answers are empty */ }
    if (!res.ok) throw problem(res.status, data);
    return data;
  }
  const form = (where, fields) => send(`${base}/oauth/${where}`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(fields).toString() });
  function keep(got, client) {
    if (!got || typeof got.access_token !== 'string' || typeof got.refresh_token !== 'string') throw new Error('VixCode: the site did not send a sign-in');
    const tokens = { client, access: got.access_token, refresh: got.refresh_token, until: Date.now() + (Number(got.expires_in) || 3600) * 1000 };
    store.write(tokens);
    return tokens;
  }

  /** Opens the site in the browser, and waits until the user has pasted the code it shows (`code`). */
  async function signIn() {
    const client = id();
    if (signing) signing.cancel();
    const verifier = crypto.randomBytes(48).toString('base64url');
    const redirect = base + CALLBACK;
    const mine = signing = {};
    let timer;
    try {
      const pasted = new Promise((resolve, reject) => {
        timer = setTimeout(() => reject(new Error('No code was entered within 10 minutes. Try again.')), signInMs);
        mine.cancel = () => reject(new Error('cancelled'));
        mine.code = resolve;
      });
      pasted.catch(() => {}); // reported below, also if the browser does not open
      const ask = new URL(`${base}/oauth/authorize`);
      ask.search = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: redirect, scope: SCOPES.join(' '), state: crypto.randomBytes(24).toString('base64url'), code_challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' });
      await openBrowser(ask.href);
      const code = await pasted;
      try { keep(await form('token', { grant_type: 'authorization_code', client_id: client, code, redirect_uri: redirect, code_verifier: verifier }), client); } catch (err) {
        if (err.code === 'invalid_grant') throw new Error('VixCode did not take that code. It works once, for 5 minutes, and only for the sign-in it was made for. Sign in again to get a new one.');
        if (err.code === 'invalid_client') throw Object.assign(new Error(`VixCode does not accept the client ID ${client}. Either no app there has this ID (it is not the app's name), or the app was registered with a secret, which a program on your computer cannot use. Look under "Your apps" on the Apps page, and register it again without a secret if needed.`), { status: err.status });
        throw err;
      }
    } finally {
      clearTimeout(timer);
      if (signing === mine) signing = null;
    }
  }

  /** New tokens in place of `old`, unless another window has renewed them already. */
  async function renew(old) {
    let free = null;
    for (let i = 0; !free; i++) {
      free = await lock();
      if (!free) { if (i > 200) throw new Error('VixCode: another CodeSec window is renewing the sign-in. Try again.'); await wait(200); }
    }
    try {
      const now = store.read();
      if (!now) throw signedOut();
      if (now.access !== old.access && now.until - EARLY > Date.now()) return now;
      try {
        return keep(await form('token', { grant_type: 'refresh_token', client_id: now.client, refresh_token: now.refresh }), now.client);
      } catch (err) {
        if (err.code !== 'invalid_grant' && err.code !== 'invalid_client') throw err; // no connection, for one: the sign-in is kept
        store.write(null);
        throw signedOut('Your VixCode sign-in has ended. Sign in again.');
      }
    } finally { free(); }
  }
  const signedOut = (text = 'Sign in to VixCode first.') => Object.assign(new Error(text), { signedOut: true });
  async function tokens(old) {
    const now = store.read();
    if (!now) throw signedOut();
    if (old ? now.access !== old.access : now.until - EARLY > Date.now()) return now;
    renewing = renewing || renew(now).finally(() => { renewing = null; });
    return renewing;
  }
  /** Runs fn(access token), once more with a new one if the site does not take it. */
  async function signed(fn) {
    const first = await tokens();
    try { return await fn(first.access); } catch (err) {
      if (err.status !== 401) throw err;
      return fn((await tokens(first)).access);
    }
  }

  const call = (method, path, body, signal, ms) => signed((access) => send(`${base}/api${path}`, {
    method, headers: { authorization: `Bearer ${access}`, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined,
  }, signal, ms));
  const at = (what, key) => { if (!isKey(key)) throw new Error('VixCode: that is not a valid ID'); return `/${what}/${key}`; };

  return {
    signIn,
    cancel() { if (signing) signing.cancel(); },
    /** The code that the site showed. Throws if it cannot be one, and goes on waiting. */
    code(text) {
      const code = String(text).trim();
      if (!signing) throw new Error('Click "sign in with VixCode" first.');
      if (!CODE.test(code)) throw new Error('That is not the code. Copy all of it from the page.');
      signing.code(code);
    },
    ready: () => !!id(),
    signedIn: () => !!store.read(),
    /** Forgets the sign-in here, and ends it on the site if that can be reached. */
    async signOut() {
      const now = store.read();
      store.write(null);
      if (now) try { await form('revoke', { token: now.refresh, client_id: now.client }); } catch { return false; }
      return true;
    },
    link: (key) => `${base}/#/s/${key}`,
    me: () => call('GET', '/me'),
    links: () => call('GET', '/cloud'),
    shareFiles: ({ title, files, keep: keepIt, allowSecrets }, signal) => call('POST', '/cloud', { title, files, keep: !!keepIt, allow_secrets: !!allowSecrets }, signal, UPLOAD_MS),
    /** What a link shows. The site asks for no account here, so none is sent. */
    shared: (key) => { at('cloud', key); return send(`${base}/api/shared`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }) }, undefined, UPLOAD_MS); },
    unlink: (key) => call('DELETE', at('cloud', key)),
    scan: (path, code) => call('POST', '/scan', { path, code }),
    rule: async (rule) => ((await call('GET', at('rules', rule))) || {}).text || '',
  };
}

module.exports = { createVixcode, split, titleOf, groupLinks, isKey, BASE, CLIENT_ID, SCOPES };
