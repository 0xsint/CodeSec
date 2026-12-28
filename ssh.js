'use strict';
// SSH/SFTP access to a server, and the link between a folder on this machine
// and one on the server. Kept free of Electron so it can be tested with plain Node.
const crypto = require('crypto');
const { EventEmitter } = require('events');
const fs = require('fs');
const path = require('path');
const { Client } = require('ssh2');
const { resolveInside, resolveNewInside, uniqueDestination, replaceFile, SKIP } = require('./files');

const MAX_FILE = 20 * 1024 * 1024; // larger files stay on the server
const MAX_ENTRIES = 20000;         // a folder with more than this is not something to copy whole
const AT_ONCE = 6;                 // files transferred side by side
const CONNECT_MS = 20000;
const NO_SUCH_FILE = 2;            // SFTP status code
const caseless = process.platform === 'win32' || process.platform === 'darwin';

/** Checks what the user typed for a connection; what comes back is safe to save (it holds no password). */
function normalizeProfile(p) {
  const host = String((p && p.host) || '').trim();
  const user = String((p && p.user) || '').trim();
  const port = Number((p && p.port) || 22);
  const auth = ['password', 'key', 'agent'].includes(p && p.auth) ? p.auth : 'password';
  const keyPath = auth === 'key' ? String(p.keyPath || '').trim() : '';
  if (!host || /[\s/@]/.test(host)) throw new Error('Enter the server\'s host name or address, e.g. example.com.');
  if (!user) throw new Error('Enter the user name to sign in with.');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('The port must be a number from 1 to 65535.');
  if (auth === 'key' && !keyPath) throw new Error('Choose the private key file to sign in with.');
  return { id: `${user}@${host}:${port}`, host, port, user, auth, keyPath };
}

const fingerprint = (key) => `SHA256:${crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, '')}`;
/** A raw host key starts with its own type, as a length-prefixed string. */
const keyType = (key) => key.subarray(4, 4 + key.readUInt32BE(0)).toString('latin1');

function friendly(err) {
  const m = String((err && err.message) || err);
  if (/All configured authentication methods failed/.test(m)) return new Error('The server did not accept this user name with this password or key.');
  if (/ENOTFOUND|EAI_AGAIN/.test(m)) return new Error('No server was found under that name.');
  if (/ECONNREFUSED/.test(m)) return new Error('The server refused the connection. Is SSH running on that port?');
  if (/no passphrase given|bad passphrase|bad decrypt|integrity check failed/i.test(m)) return new Error('This private key needs its passphrase, or the passphrase is wrong.');
  return err instanceof Error ? err : new Error(m);
}

/**
 * One server. `checkHost({ type, fingerprint })` decides whether the server's
 * key is the right one. The password stays in this object's memory only, so a
 * dropped connection can be made again without asking.
 */
class Connection {
  constructor(profile, { password = '', passphrase = '', checkHost }) {
    this.profile = profile;
    this.secret = { password, passphrase };
    this.checkHost = checkHost;
    this.client = null;
    this.sftp = null;
    this.connecting = null;
    this.closed = false;
  }

  get id() { return this.profile.id; }

  ensure() {
    if (this.closed) return Promise.reject(new Error('Disconnected from the server.'));
    if (this.sftp) return Promise.resolve(this.sftp);
    if (!this.connecting) this.connecting = this.open().finally(() => { this.connecting = null; });
    return this.connecting;
  }

  open() {
    const { host, port, user, auth, keyPath } = this.profile;
    const config = { host, port, username: user, readyTimeout: 0, keepaliveInterval: 30000 };
    if (auth === 'password') Object.assign(config, { password: this.secret.password, tryKeyboard: true });
    else if (auth === 'key') {
      try { config.privateKey = fs.readFileSync(keyPath); } catch { return Promise.reject(new Error(`Cannot read the private key ${keyPath}`)); }
      if (this.secret.passphrase) config.passphrase = this.secret.passphrase;
    } else config.agent = process.platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : process.env.SSH_AUTH_SOCK;
    if (auth === 'agent' && !config.agent) return Promise.reject(new Error('No SSH agent is running.'));

    return new Promise((resolve, reject) => {
      const client = new Client();
      this.client = client;
      let timer = null;
      let refused = null;
      const stopClock = () => clearTimeout(timer);
      const startClock = () => { stopClock(); timer = setTimeout(() => fail(new Error('The server did not answer in time.')), CONNECT_MS); };
      const fail = (err) => { stopClock(); reject(friendly(refused || err)); client.end(); client.destroy(); };
      // The clock stands still while the user is asked about the server's key.
      config.hostVerifier = (key, verify) => {
        stopClock();
        Promise.resolve(this.checkHost({ type: keyType(key), fingerprint: fingerprint(key) })).then((ok) => {
          if (!ok) refused = new Error('Not connected: the server\'s identity was not accepted.');
          else startClock();
          verify(!!ok);
        }, (err) => { refused = err; verify(false); });
      };
      client.on('keyboard-interactive', (_name, _text, _lang, prompts, finish) => {
        // Servers that ask for the password this way ask one hidden question; anything else is not ours to guess at.
        finish(prompts.length === 1 && !prompts[0].echo && /passw/i.test(prompts[0].prompt) ? [this.secret.password] : prompts.map(() => ''));
      });
      client.on('ready', () => client.sftp((err, sftp) => {
        if (err) return fail(new Error(`The server does not offer file access (SFTP): ${err.message}`));
        stopClock();
        if (this.closed) return fail(new Error('Disconnected from the server.'));
        this.sftp = sftp;
        sftp.on('error', () => { /* reported to whoever is waiting for an answer */ });
        sftp.on('close', () => { if (this.sftp === sftp) this.sftp = null; });
        resolve(sftp);
      }));
      client.on('error', fail);
      client.on('close', () => { if (this.client === client) this.sftp = null; fail(new Error('The server closed the connection.')); });
      startClock();
      try { client.connect(config); } catch (err) { fail(err); }
    });
  }

  /** Runs a command and resolves with { code, stdout, stderr }. */
  async exec(command) {
    await this.ensure();
    return new Promise((resolve, reject) => {
      this.client.exec(command, (err, stream) => {
        if (err) return reject(err);
        let stdout = '';
        let stderr = '';
        let code = null;
        stream.on('data', (d) => { stdout += d; });
        stream.stderr.on('data', (d) => { stderr += d; });
        stream.on('exit', (c) => { code = c; });
        stream.on('close', () => resolve({ code, stdout, stderr }));
      });
    });
  }

  /** Starts a command and resolves with it as something like a ChildProcess, for talking to it while it runs. */
  async stream(command) {
    await this.ensure();
    return new Promise((resolve, reject) => {
      this.client.exec(command, (err, channel) => (err ? reject(err) : resolve(new RemoteProcess(channel))));
    });
  }

  /** A terminal on the server, running `command` or else the user's shell. */
  async shell({ cols = 80, rows = 24 } = {}, command = null) {
    await this.ensure();
    const pty = { term: 'xterm-256color', cols, rows };
    return new Promise((resolve, reject) => {
      const done = (err, stream) => (err ? reject(err) : resolve(stream));
      if (command) this.client.exec(command, { pty }, done); else this.client.shell(pty, done);
    });
  }

  /** A connection to a port that only the server itself can reach, as a stream. */
  async tunnel(port) {
    await this.ensure();
    return new Promise((resolve, reject) => {
      this.client.forwardOut('127.0.0.1', 0, '127.0.0.1', port, (err, stream) => (err ? reject(new Error(`The server does not allow SSH tunnels: ${err.message}`)) : resolve({ stdin: stream, stdout: stream })));
    });
  }

  async call(name, ...args) {
    const sftp = await this.ensure();
    return new Promise((resolve, reject) => {
      sftp[name](...args, (err, value) => {
        if (!err) return resolve(value);
        const target = typeof args[0] === 'string' ? args[0] : '';
        const e = new Error(err.code === NO_SUCH_FILE ? `Not found on the server: ${target}`
          : err.code === 3 ? `The server does not allow this for your user: ${target}` : `${err.message}${target ? ` (${target})` : ''}`);
        e.code = err.code;
        reject(e);
      });
    });
  }

  /** What is at `p` on the server, or null when nothing is. */
  async stat(p) {
    try { return describe(await this.call('stat', p)); } catch (err) { if (err.code === NO_SUCH_FILE) return null; throw err; }
  }

  /** The folder's absolute path and entries, folders first. */
  async list(dir) {
    const full = await this.call('realpath', dir || '.');
    const entries = await mapLimit(await this.call('readdir', full), AT_ONCE, async (e) => {
      const d = describe(e.attrs);
      if (d.type !== 'link') return { name: e.filename, ...d };
      const to = await this.stat(path.posix.join(full, e.filename)).catch(() => null);
      return { name: e.filename, ...(to || { ...d, type: 'other' }), link: true };
    });
    entries.sort((a, b) => (b.type === 'dir') - (a.type === 'dir') || a.name.localeCompare(b.name));
    return { dir: full, entries };
  }

  async mkdirp(dir) {
    const st = await this.stat(dir);
    if (st && st.type === 'dir') return;
    if (st) throw new Error(`On the server, ${dir} is a file, not a folder.`);
    await this.mkdirp(path.posix.dirname(dir));
    try { await this.call('mkdir', dir); } catch (err) {
      const now = await this.stat(dir); // another transfer may have made it meanwhile
      if (!now || now.type !== 'dir') throw err;
    }
  }

  /** Writes a file in place, which keeps the owner and permissions it has. */
  async write(p, bytes) {
    await this.call('writeFile', p, bytes);
    const st = await this.stat(p);
    if (!st || st.size !== bytes.length) throw new Error(`The upload of ${p} is incomplete. Save or upload it again.`);
    return st;
  }

  close() {
    this.closed = true;
    this.sftp = null;
    this.secret = { password: '', passphrase: '' };
    if (this.client) this.client.end();
  }
}

/** A command on the server, with the parts of a ChildProcess that its users need. */
class RemoteProcess extends EventEmitter {
  constructor(channel) {
    super();
    this.channel = channel;
    this.stdin = channel;
    this.stdout = channel;
    this.stderr = channel.stderr;
    this.killed = false;
    this.exitCode = null;
    let code = null;
    channel.on('exit', (c) => { code = c; });
    channel.on('close', () => { this.exitCode = code === null ? 1 : code; this.emit('exit', this.exitCode, null); });
    channel.on('error', () => { /* 'close' follows */ });
  }

  kill() { this.killed = true; try { this.channel.signal('TERM'); } catch { /* it had ended */ } this.channel.close(); return true; }
}

function describe(attrs) {
  const kind = attrs.mode & 0o170000;
  const type = kind === 0o040000 ? 'dir' : kind === 0o120000 ? 'link' : kind === 0o100000 ? 'file' : 'other';
  return { type, size: attrs.size, mtime: attrs.mtime };
}

async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  let failed = false;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length && !failed) {
      const i = next++;
      try { out[i] = await fn(items[i]); } catch (err) { failed = true; throw err; }
    }
  }));
  return out;
}

/** Whether a name from the server can be a file name here. A server could otherwise steer a download out of its folder. */
function safeName(name, windows = process.platform === 'win32') {
  if (!name || name === '.' || name === '..' || /[/\0]/.test(name)) return false;
  if (!windows) return true;
  return !/[\\:*?"<>|\x00-\x1f]/.test(name) && !/[. ]$/.test(name) && !/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(name);
}

/** The folder under `base` that holds the local copy of `remoteDir`. */
function localFolderFor(base, profileId, remoteDir) {
  const hash = crypto.createHash('sha256').update(`${profileId}\n${remoteDir}`).digest('hex').slice(0, 8);
  const label = `${profileId.replace(/^.*@/, '').replace(/:\d+$/, '')}-${path.posix.basename(remoteDir) || 'root'}`;
  return path.join(base, `${label.replace(/[^\w.-]+/g, '_').slice(0, 60)}-${hash}`);
}

/* ---------------- links: a local folder and its folder on the server ---------------- */
// For each file, a link remembers what both sides looked like when they last
// matched. That is how a change on either side is noticed before it is overwritten.
const remoteMark = (st) => [st.mtime, st.size];
const localMark = (st) => [st.mtimeMs, st.size];
const same = (a, b) => !!a && !!b && a[0] === b[0] && a[1] === b[1];

function createLinks(dir) {
  const loaded = new Map();
  const keyOf = (root) => { const r = path.resolve(root); return caseless ? r.toLowerCase() : r; };
  const fileOf = (root) => path.join(dir, `${crypto.createHash('sha256').update(keyOf(root)).digest('hex').slice(0, 24)}.json`);
  const make = (link) => Object.assign(link, { save: () => save(link) });
  function get(root) {
    const key = keyOf(root);
    if (!loaded.has(key)) {
      let link = null;
      try {
        const saved = JSON.parse(fs.readFileSync(fileOf(root), 'utf8'));
        if (saved.profileId && saved.remoteDir) link = make({ ...saved, root, files: Object.assign(Object.create(null), saved.files) });
      } catch { /* this folder is not linked */ }
      loaded.set(key, link);
    }
    return loaded.get(key);
  }
  function save(link) {
    fs.mkdirSync(dir, { recursive: true });
    const { root, profileId, remoteDir, auto, files } = link;
    const file = fileOf(root);
    replaceFile(file, JSON.stringify({ root, profileId, remoteDir, auto, files }));
  }
  /** Links `root` to a server folder; an existing link to the same place keeps what it knows. */
  function set(root, profileId, remoteDir) {
    const old = get(root);
    if (old && old.profileId === profileId && old.remoteDir === remoteDir) return old;
    const link = make({ root, profileId, remoteDir, auto: true, files: Object.create(null) });
    loaded.set(keyOf(root), link);
    link.save();
    return link;
  }
  return { get, set };
}

/** Runs transfers of one link one after another, so two quick saves cannot cross. */
function inTurn(link, fn) {
  const run = (link.queue || Promise.resolve()).then(fn);
  Object.defineProperty(link, 'queue', { value: run.catch(() => {}), writable: true, configurable: true, enumerable: false });
  return run;
}

function localStat(root, rel) {
  try { return fs.statSync(resolveNewInside(root, rel)); } catch { return null; }
}

/** Every file below the linked server folder that can be copied here, and why others cannot. */
async function remoteFiles(conn, remoteDir, { everything = false } = {}) {
  const files = [];
  const skipped = [];
  const taken = new Set();
  let seen = 0;
  let unreadable = false;
  let level = [''];
  while (level.length) {
    const lists = await mapLimit(level, AT_ONCE, async (rel) => {
      try { return { rel, entries: await conn.call('readdir', path.posix.join(remoteDir, rel)) }; } catch (err) {
        if (!rel || !conn.sftp) throw err;
        unreadable = true;
        skipped.push(`${rel}/ (not readable)`);
        return { rel, entries: [] };
      }
    });
    level = [];
    for (const { rel, entries } of lists) {
      for (const e of entries) {
        if (++seen > MAX_ENTRIES) throw new Error(`This folder holds more than ${MAX_ENTRIES} entries. Open a folder further down.`);
        const childRel = rel ? `${rel}/${e.filename}` : e.filename;
        const d = describe(e.attrs);
        const key = caseless ? childRel.toLowerCase() : childRel;
        if (!everything && SKIP.has(e.filename)) skipped.push(`${childRel}/ (dependency or build folder)`);
        else if (!safeName(e.filename)) skipped.push(`${childRel} (its name is not possible on this computer)`);
        else if (d.type === 'link') skipped.push(`${childRel} (link)`);
        else if (d.type === 'other') skipped.push(`${childRel} (not a regular file)`);
        else if (taken.has(key)) skipped.push(`${childRel} (another name differs only in upper and lower case)`);
        else {
          taken.add(key);
          if (d.type === 'dir') level.push(childRel);
          else if (!everything && d.size > MAX_FILE) skipped.push(`${childRel} (larger than ${MAX_FILE / 1024 / 1024} MB)`);
          else files.push({ rel: childRel, ...d });
        }
      }
    }
  }
  return { files, skipped, unreadable };
}

async function download(conn, link, f) {
  const bytes = await conn.call('readFile', path.posix.join(link.remoteDir, f.rel));
  const full = resolveNewInside(link.root, f.rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, bytes);
  link.files[f.rel] = { r: remoteMark(f), l: localMark(fs.statSync(full)) };
}

/* ---------------- plain transfers, without a link ---------------- */

/** Copies a file or folder from the server into `localDir`, under a new name when that one is taken. */
async function downloadTo(conn, remotePath, localDir, onProgress = () => {}) {
  const name = path.posix.basename(remotePath);
  if (!safeName(name)) throw new Error(`"${name}" cannot be a name on this computer.`);
  const target = path.join(localDir, uniqueDestination(localDir, name));
  const st = await conn.stat(remotePath);
  if (!st) throw new Error(`Not found on the server: ${remotePath}`);
  if (st.type !== 'dir') {
    await conn.call('fastGet', remotePath, target);
    return { target, files: 1, skipped: [] };
  }
  const { files, skipped } = await remoteFiles(conn, remotePath, { everything: true });
  fs.mkdirSync(target);
  let done = 0;
  await mapLimit(files, AT_ONCE, async (f) => {
    const full = path.join(target, f.rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    await conn.call('fastGet', path.posix.join(remotePath, f.rel), full);
    onProgress({ done: ++done, total: files.length });
  });
  return { target, files: done, skipped };
}

/** Copies files and folders of this computer into `remoteDir`. The caller has asked about names already there. */
async function uploadTo(conn, localPaths, remoteDir, onProgress = () => {}) {
  const files = [];
  const folders = [];
  const skipped = [];
  const add = (full, rel) => {
    const st = fs.lstatSync(full);
    if (st.isDirectory()) { folders.push(rel); for (const n of fs.readdirSync(full)) add(path.join(full, n), `${rel}/${n}`); }
    else if (st.isFile()) files.push([full, rel]); else skipped.push(rel);
  };
  for (const p of localPaths) add(p, path.basename(p));
  for (const rel of folders) await conn.mkdirp(path.posix.join(remoteDir, rel));
  let done = 0;
  await mapLimit(files, AT_ONCE, async ([full, rel]) => {
    await conn.call('fastPut', full, path.posix.join(remoteDir, rel));
    onProgress({ done: ++done, total: files.length });
  });
  return { files: done, skipped };
}

/** What to do with one server file: 'get' it, 'keep' the local one, or 'conflict' (both changed; the local one is kept). */
function decide(link, f, editing) {
  const here = localStat(link.root, f.rel);
  if (!here) return 'get';
  const known = link.files[f.rel];
  if (!known) return 'conflict';
  if (same(remoteMark(f), known.r)) return 'keep';
  return same(localMark(here), known.l) && !editing.has(f.rel) ? 'get' : 'conflict';
}

/**
 * Brings the local copy up to date with the server without overwriting local
 * changes. `editing` holds files with unsaved edits. `confirm({ count, bytes })`
 * is asked before a download starts; the result is null when it says no.
 */
function pull(conn, link, { editing = new Set(), confirm = async () => true, onProgress = () => {} } = {}) {
  return inTurn(link, async () => {
    const { files, skipped, unreadable } = await remoteFiles(conn, link.remoteDir);
    const get = [];
    const conflicts = [];
    for (const f of files) {
      const what = decide(link, f, editing);
      if (what === 'get') get.push(f); else if (what === 'conflict') conflicts.push(f.rel);
    }
    if (!await confirm({ count: get.length, bytes: get.reduce((n, f) => n + f.size, 0) })) return null;
    fs.mkdirSync(link.root, { recursive: true });
    let done = 0;
    try {
      await mapLimit(get, AT_ONCE, async (f) => {
        try { await download(conn, link, f); } catch (err) {
          if (!conn.sftp) throw err; // the connection is gone, not just this file
          skipped.push(`${f.rel} (${err.message})`);
        }
        onProgress({ done: ++done, total: get.length });
      });
      // A file deleted on the server goes here too, unless it was changed here.
      if (!unreadable) {
        const there = new Set([...files.map((f) => f.rel), ...skipped.map((s) => s.replace(/ \([^)]*\)$/, ''))]);
        for (const rel of Object.keys(link.files)) {
          if (there.has(rel)) continue;
          const here = localStat(link.root, rel);
          if (here && (!same(localMark(here), link.files[rel].l) || editing.has(rel))) continue;
          if (await conn.stat(path.posix.join(link.remoteDir, rel))) continue;
          if (here) fs.rmSync(resolveInside(link.root, rel));
          delete link.files[rel];
        }
      }
    } finally { link.save(); }
    return { downloaded: done, conflicts, skipped };
  });
}

/** Brings one file here, under the same rules as pull(). */
function pullFile(conn, link, rel, { editing = new Set() } = {}) {
  return inTurn(link, async () => {
    if (!rel.split('/').every((part) => safeName(part))) throw new Error('This file\'s name is not possible on this computer.');
    const st = await conn.stat(path.posix.join(link.remoteDir, rel));
    if (!st) throw new Error('That file is no longer on the server.');
    if (st.type !== 'file') throw new Error('That is not a regular file.');
    if (st.size > MAX_FILE) throw new Error(`That file is larger than ${MAX_FILE / 1024 / 1024} MB.`);
    fs.mkdirSync(link.root, { recursive: true });
    const what = decide(link, { rel, ...st }, editing);
    if (what === 'get') { await download(conn, link, { rel, ...st }); link.save(); }
    return { conflict: what === 'conflict' };
  });
}

/** Files here that differ from what was last transferred. */
function localChanges(link) {
  const changed = [];
  const skipped = [];
  (function walk(dir, rel) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (SKIP.has(e.name)) { skipped.push(`${childRel}/`); continue; }
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, childRel);
      else if (e.isFile()) {
        const st = fs.statSync(full);
        const known = link.files[childRel];
        if (known && same(localMark(st), known.l)) continue;
        if (st.size > MAX_FILE) skipped.push(childRel); else changed.push(childRel);
      }
    }
  }(link.root, ''));
  return { changed, skipped };
}

/**
 * Uploads one file. When the server's copy is not the one last seen here, it is
 * left alone and { conflict: true } comes back, unless `force` is set.
 */
function push(conn, link, rel, { force = false } = {}) {
  return inTurn(link, async () => {
    const clean = path.posix.normalize(String(rel).replace(/\\/g, '/'));
    const full = resolveInside(link.root, clean);
    const st = fs.statSync(full);
    if (st.size > MAX_FILE) throw new Error(`${clean} is larger than ${MAX_FILE / 1024 / 1024} MB.`);
    const bytes = fs.readFileSync(full);
    const target = path.posix.join(link.remoteDir, clean);
    const there = await conn.stat(target);
    const known = link.files[clean];
    if (there && there.type !== 'file') throw new Error(`On the server, ${target} is not a regular file.`);
    if (there && !force && !(known && same(remoteMark(there), known.r))) {
      const equal = there.size === bytes.length && bytes.equals(await conn.call('readFile', target));
      if (!equal) return { conflict: true };
      link.files[clean] = { r: remoteMark(there), l: localMark(st) };
      link.save();
      return { uploaded: false };
    }
    if (!there) await conn.mkdirp(path.posix.dirname(target));
    link.files[clean] = { r: remoteMark(await conn.write(target, bytes)), l: localMark(st) };
    link.save();
    return { uploaded: true };
  });
}

module.exports = {
  Connection, normalizeProfile, fingerprint, safeName, localFolderFor, createLinks,
  pull, pullFile, push, localChanges, downloadTo, uploadTo, mapLimit,
};
