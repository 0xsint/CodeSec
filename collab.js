'use strict';
// A tiny local HTTP server so someone else — on the same network, or anywhere
// via a tunnel like ngrok or cloudflared — can view and (unless read-only) edit files in the
// open project from a plain browser, no install needed on their end. Gated by
// a random per-session token; nothing here does its own crypto/auth beyond that.
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveInside, buildTree, createFile, createFolder, MAX_BYTES, SKIP } = require('./files');
const { createLiveDocs } = require('./live-docs');
const { createSecrets } = require('./secrets');

const INVITE = fs.readFileSync(path.join(__dirname, 'ui', 'invite.png'));

function randomToken() { return crypto.randomBytes(9).toString('base64url'); }

/** A non-internal IPv4 address other machines on the LAN could reach, if any. */
function lanAddress() {
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) return net.address;
    }
  }
  return null;
}

/** The port typed by the user; empty or 0 means any free one. */
function parsePort(value) {
  const port = Number(value || 0);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('The port must be a number from 1 to 65535, or 0 for any free one.');
  return port;
}
/** Says what to do when that port cannot be used. */
function portError(err, port) {
  if (err.code === 'EADDRINUSE') return new Error(`Port ${port} is already in use by another program. Pick another one, or 0 for any free one.`);
  if (err.code === 'EACCES') return new Error(`This computer does not allow using port ${port}. Pick another one, or 0 for any free one.`);
  return err;
}

function send(res, code, body, type) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
  res.writeHead(code, { 'Content-Type': type || (Buffer.isBuffer(body) || typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json') });
  res.end(buf);
}

// A minimal hand-rolled RFC 6455 WebSocket server (Node has no built-in one,
// only a client) — just enough to carry small JSON messages both ways: change
// notifications, and the live edits handled by live-docs.js.
const HIDDEN = 'The host keeps this file secret.';
const ASK_MS = 90000; // a page that stopped asking to come in was closed; those in the background ask once a minute
const MAX_ASKING = 5; // at once, so that nobody can bury the host in questions
const VIX_MAX_TEXT = 4000; // characters in one question to Vix
const VIX_MAX_FILE = MAX_BYTES; // and of the file sent with it; she searches it for what fits the question
const WS_MAX = 8 * 1024 * 1024; // the largest message accepted from a guest
const WS_MAGIC = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
function wsAcceptKey(key) { return crypto.createHash('sha1').update(key + WS_MAGIC).digest('base64'); }

/** Encodes one unmasked server->client frame (server frames must never be masked, per spec). */
function wsEncode(data, opcode = 1) {
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data);
  const len = payload.length;
  let header;
  if (len < 126) { header = Buffer.from([0x80 | opcode, len]); }
  else if (len < 65536) { header = Buffer.alloc(4); header[0] = 0x80 | opcode; header[1] = 126; header.writeUInt16BE(len, 2); }
  else { header = Buffer.alloc(10); header[0] = 0x80 | opcode; header[1] = 127; header.writeBigUInt64BE(BigInt(len), 2); }
  return Buffer.concat([header, payload]);
}

/** Decodes one masked client->server frame from the front of `buf`, if a whole one is there yet. */
function wsDecode(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) { if (buf.length < 4) return null; len = buf.readUInt16BE(2); offset = 4; }
  else if (len === 127) { if (buf.length < 10) return null; len = Number(buf.readBigUInt64BE(2)); offset = 10; }
  if (len > WS_MAX) throw new Error('message too large');
  let maskKey = null;
  if (masked) { if (buf.length < offset + 4) return null; maskKey = buf.subarray(offset, offset + 4); offset += 4; }
  if (buf.length < offset + len) return null;
  let payload = buf.subarray(offset, offset + len);
  if (masked) { const out = Buffer.alloc(len); for (let i = 0; i < len; i++) out[i] = payload[i] ^ maskKey[i % 4]; payload = out; }
  return { fin, opcode, payload, consumed: offset + len };
}

/** Upgrades `socket` to a WebSocket, if the handshake and token check out, and returns it to the caller via onOpen(ws). Each JSON message goes to onMessage(ws, msg). Keeps the connection alive with pings. */
function wsAccept(req, socket, head, token, onOpen, onMessage, onClose) {
  const key = req.headers['sec-websocket-key'];
  const url = new URL(req.url, 'http://x');
  if (!key || url.searchParams.get('token') !== token) { socket.destroy(); return; }
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    `Sec-WebSocket-Accept: ${wsAcceptKey(key)}\r\n\r\n`,
  );
  let buf = Buffer.alloc(0);
  let parts = []; // a message may arrive split over several frames
  let partsSize = 0;
  let alive = true;
  const ping = setInterval(() => { if (alive) socket.write(wsEncode(Buffer.alloc(0), 0x9)); }, 25000);
  const onData = (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    try {
      let frame;
      while (alive && (frame = wsDecode(buf))) {
        buf = buf.subarray(frame.consumed);
        if (frame.opcode === 0x8) { socket.end(); return; } // close
        if (frame.opcode === 0x9) { socket.write(wsEncode(frame.payload, 0xA)); continue; } // ping
        if (frame.opcode > 0x2) continue; // pong
        parts.push(frame.payload);
        partsSize += frame.payload.length;
        if (partsSize > WS_MAX) throw new Error('message too large');
        if (!frame.fin) continue;
        const text = Buffer.concat(parts).toString('utf8');
        parts = []; partsSize = 0;
        onMessage(ws, JSON.parse(text));
      }
    } catch { socket.destroy(); } // not something our own page would send
  };
  const ws = { send: (data) => { if (alive) { try { socket.write(wsEncode(JSON.stringify(data))); } catch { /* socket went away */ } } }, end: () => { alive && socket.end(wsEncode(Buffer.alloc(0), 0x8)); }, destroy: () => socket.destroy() };
  const cleanup = () => { if (!alive) return; alive = false; clearInterval(ping); onClose && onClose(ws); };
  socket.on('close', cleanup);
  socket.on('error', cleanup);
  onOpen(ws);
  socket.on('data', onData);
  if (head && head.length) onData(head);
}

/**
 * opts.vix lets guests talk to Vix: { enabled(), ask({ session, text, file }, { onEvent, signal }), forget(session) }.
 * She has no tools here, so nothing a guest writes to her can open, change or run anything.
 * opts.approve: nobody gets further than the front page until guests.decide() lets them in.
 * opts.secrets(): the user's own globs for files whose contents guests never get, see secrets.js.
 * opts.onGuests({ readOnly, list }) runs when somebody asks, comes or goes.
 */
function createServer(root, opts = {}) {
  let readOnly = opts.readOnly !== false;
  const onChange = typeof opts.onChange === 'function' ? opts.onChange : () => {};
  const token = randomToken();
  const askToken = randomToken(); // for a link that strangers can see: whoever uses it always has to be let in, also without `approve`
  let rev = 0;
  const changes = []; // { rev, path } — path === '*' means "many files, refetch the tree"

  const sockets = new Map(); // ws -> its live-editing peer
  const secrets = createSecrets(root, opts.secrets);
  const live = createLiveDocs(root, { isReadOnly: () => readOnly, hides: secrets.hides, onSaved: (rel) => bump(rel) });
  // Everyone who opened the link and asked to come in. The key is the guest's own secret, which lets
  // them back in after a reload; the id is what the host's window knows them by.
  let approve = !!opts.approve;
  const onGuests = typeof opts.onGuests === 'function' ? opts.onGuests : () => {};
  const guests = new Map(); // key -> { id, name, state: 'waiting' | 'in' | 'out', seen, sockets, readOnly, asks }
  /** Whether this person may only read. The host's choice for them, if there is one, counts more than the one for everyone. */
  const onlyReads = (g) => (g && g.readOnly !== undefined ? g.readOnly : readOnly);
  let unnamed = 0;
  const guestList = () => [...guests.values()].filter((g) => g.state === 'waiting' || g.sockets.size).map((g) => ({ id: g.id, name: g.name, state: g.state, readOnly: onlyReads(g) }));
  const tellGuests = () => onGuests({ readOnly, list: guestList() });
  /** Whether this key opens the project. Without approval the token is enough, unless the host removed them. */
  const mayEnter = (key, asks) => { const g = guests.get(key); return g ? g.state === 'in' : !approve && !asks; };
  function dropStale() {
    let gone = false;
    for (const [key, g] of guests) if (g.state === 'waiting' && Date.now() - g.seen > ASK_MS) { guests.delete(key); gone = true; }
    if (gone) tellGuests();
  }
  /** A guest's page asks this until it is let in or turned away. */
  function join(key, typed, asks) {
    const must = approve || asks;
    dropStale();
    const g = guests.get(key);
    if (g) {
      g.seen = Date.now();
      if (g.state === 'waiting' && !approve && !g.asks) { g.state = 'in'; tellGuests(); }
      return { state: g.state, guest: key };
    }
    // Without control characters, and without those that turn the writing direction around.
    const name = String(typed || '').replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim().slice(0, 40);
    if (must && !name) return { state: 'name' };
    if (must && [...guests.values()].filter((x) => x.state === 'waiting').length >= MAX_ASKING) return { state: 'full' };
    const mine = crypto.randomBytes(18).toString('base64url');
    guests.set(mine, { id: crypto.randomUUID(), name: name || (++unnamed > 1 ? `Guest ${unnamed}` : 'Guest'), state: must ? 'waiting' : 'in', seen: Date.now(), sockets: new Set(), asks });
    if (must) tellGuests();
    return { state: guests.get(mine).state, guest: mine };
  }
  /** The host lets somebody in, or turns them away, also later on. */
  function decide(id, allow) {
    const g = [...guests.values()].find((x) => x.id === id);
    if (!g) return;
    g.state = allow ? 'in' : 'out';
    if (!allow) for (const ws of [...g.sockets]) { ws.send({ type: 'removed' }); ws.end(); }
    tellGuests();
  }

  const tellMode = () => { for (const s of sockets.keys()) s.send({ type: 'mode', readOnly: onlyReads(s.guest) }); tellGuests(); };
  /** The host lets one person edit, or only read, at once and whatever holds for everyone. */
  function setGuestReadOnly(id, only) {
    const g = [...guests.values()].find((x) => x.id === id);
    if (!g) return;
    g.readOnly = !!only;
    tellMode();
  }

  const vix = opts.vix || null;
  const vixOn = () => !!vix && vix.enabled();
  const vixChats = new Map(); // ws -> { session, abort }, one conversation for each guest
  function endVix(ws) {
    const chat = vixChats.get(ws);
    if (!chat) return;
    vixChats.delete(ws);
    if (chat.abort) chat.abort.abort();
    vix.forget(chat.session);
  }
  async function askVix(ws, msg) {
    const reply = (event) => ws.send({ type: 'vix', id: msg.id, ...event });
    if (!vixOn()) { reply({ done: true, error: 'Vix is not available here.' }); return; }
    const text = String(msg.text || '').trim();
    if (!text || text.length > VIX_MAX_TEXT) { reply({ done: true, error: `Write between 1 and ${VIX_MAX_TEXT} characters.` }); return; }
    if (!vixChats.has(ws)) vixChats.set(ws, { session: `guest-${crypto.randomUUID()}`, abort: null });
    const chat = vixChats.get(ws);
    if (chat.abort) { reply({ done: true, error: 'Vix is still answering your last message.' }); return; }
    const mine = chat.abort = new AbortController();
    const file = msg.file && typeof msg.file.text === 'string' ? { name: String(msg.file.name).slice(0, 300), text: msg.file.text.slice(0, VIX_MAX_FILE) } : undefined;
    try {
      const r = await vix.ask({ session: chat.session, text, file }, {
        signal: mine.signal,
        onEvent: (e) => { if (e.type === 'text') reply({ text: e.text }); else if (e.type === 'state') reply({ state: e.state }); else if (e.type === 'note') reply({ note: e.text }); },
      });
      reply({ done: true, text: r.text });
    } catch (err) {
      // What went wrong may name folders of this computer, so a guest only learns that it did.
      reply({ done: true, error: err.name === 'AbortError' ? 'Stopped.' : /too many questions/.test(err.message) ? err.message : 'Vix could not answer.' });
    } finally { chat.abort = null; }
  }
  /** Vix's messages; false for any other. */
  function vixMessage(ws, msg) {
    const kind = msg && msg.type;
    if (kind === 'vix-ask') askVix(ws, msg);
    else if (kind === 'vix-stop') { const chat = vixChats.get(ws); if (chat && chat.abort) chat.abort.abort(); }
    else if (kind === 'vix-reset') endVix(ws);
    else return false;
    return true;
  }
  function notify(path) {
    live.syncDisk();
    if (path !== '*' && secrets.named(path)) return; // no news for guests
    rev++;
    changes.push({ rev, path });
    if (changes.length > 500) changes.splice(0, changes.length - 500);
    for (const s of sockets.keys()) s.send({ type: 'change', rev, path });
  }
  function bump(path) {
    if (path !== '*') isNews(path); // the watcher need not report this write again
    notify(path);
    onChange(path); // lets the host app (if any) refresh live too
  }

  // Saves made by anything else on the host (another editor, Claude, git...)
  // are only visible on disk, so watch it while the server runs. These go to
  // the live peers but not to onChange(): that rescans the project and stops
  // whatever is running in it, which may be the very program writing the file.
  const seen = new Map(); // path -> the version of the file last reported
  function isNews(rel) {
    let version;
    try {
      const stat = fs.statSync(path.join(root, rel));
      if (stat.isDirectory()) return false; // its contents are reported by themselves
      version = `${stat.mtimeMs}:${stat.size}`;
    } catch { version = 'gone'; }
    if (seen.get(rel) === version) return false;
    seen.set(rel, version);
    return true;
  }
  let watcher = null;
  let flushTimer = null;
  let treeMoved = false;
  const touched = new Set();
  function flush() {
    flushTimer = null;
    const news = [...touched].filter(isNews);
    touched.clear();
    if (treeMoved || news.length > 20) notify('*');
    else news.forEach(notify);
    treeMoved = false;
  }
  function startWatching() {
    try {
      watcher = fs.watch(root, { recursive: true }, (event, name) => {
        const rel = name && String(name).split(path.sep).join('/');
        if (rel && rel.split('/').some((part) => SKIP.has(part))) return; // guests do not see these
        if (!rel || event === 'rename') treeMoved = true; // created, deleted or renamed
        else touched.add(rel);
        if (!flushTimer) flushTimer = setTimeout(flush, 150); // one save causes several events
      });
      watcher.on('error', stopWatching); // e.g. the project folder was deleted
    } catch { watcher = null; } // not supported here; saves made in CodeSec still arrive
  }
  function stopWatching() {
    if (watcher) watcher.close();
    watcher = null;
    clearTimeout(flushTimer);
    flushTimer = null;
  }

  const server = http.createServer((req, res) => {
    let url;
    try { url = new URL(req.url, 'http://x'); } catch { return send(res, 400, 'bad request'); }

    if (url.pathname === '/' || url.pathname === '/index.html') return send(res, 200, PAGE.replace('<!--embed-->', () => embedFor(req.headers)));
    // A game invite accepted on a phone: Discord opens this at the address set for the application (discord.js). Only this share's own links count.
    if (url.pathname === '/_discord/join') {
      let given = '';
      try { given = new URL(url.searchParams.get('secret')).searchParams.get('token'); } catch { /* not a link */ }
      if (given !== token && given !== askToken) return send(res, 404, 'This invite is no longer valid. Ask for a new one.');
      res.writeHead(302, { Location: `/?token=${given}` });
      return res.end();
    }
    if (url.pathname === '/invite.png') return send(res, 200, INVITE, 'image/png');
    if (!url.pathname.startsWith('/api/')) return send(res, 404, { error: 'not found' });
    const asks = url.searchParams.get('token') === askToken;
    if (!asks && url.searchParams.get('token') !== token) return send(res, 401, { error: 'bad or missing token' });
    if (url.pathname === '/api/join' && req.method === 'POST') return send(res, 200, join(url.searchParams.get('guest'), url.searchParams.get('name'), asks));
    if (!mayEnter(url.searchParams.get('guest'), asks)) return send(res, 403, { error: 'the host has not let you in' });
    const viewer = () => onlyReads(guests.get(url.searchParams.get('guest')));
    const refuse = () => send(res, 403, { error: 'this share is read-only for you' });

    try {
      if ((url.pathname === '/api/file' || url.pathname === '/api/mkdir') && secrets.hides(url.searchParams.get('path') || '')) return send(res, 403, { error: HIDDEN });

      if (url.pathname === '/api/auth') return send(res, 200, { ok: true, readOnly: viewer(), rev });

      if (url.pathname === '/api/tree') return send(res, 200, { tree: secrets.mark(buildTree(root, null, undefined, true)), rev });

      if (url.pathname === '/api/changes') {
        const since = Number(url.searchParams.get('since') || 0);
        return send(res, 200, { rev, changes: changes.filter((c) => c.rev > since) });
      }

      if (url.pathname === '/api/file' && req.method === 'GET') {
        const rel = url.searchParams.get('path') || '';
        const full = resolveInside(root, rel);
        const stat = fs.statSync(full);
        if (!stat.isFile()) return send(res, 400, { error: 'not a file' });
        if (stat.size > MAX_BYTES) return send(res, 400, { error: 'file too large to edit here' });
        if (url.searchParams.get('raw') === '1') return send(res, 200, fs.readFileSync(full), 'application/octet-stream'); // for joined.js, byte for byte
        return send(res, 200, { content: fs.readFileSync(full, 'utf8'), rev });
      }

      if (url.pathname === '/api/file' && req.method === 'POST') {
        if (viewer()) return refuse();
        const rel = url.searchParams.get('path') || '';
        const isNew = url.searchParams.get('create') === '1';
        let full;
        if (isNew) {
          try { full = createFile(root, rel); }
          catch (err) { return send(res, /already exists/.test(err.message) ? 409 : 400, { error: err.message }); }
        } else {
          full = resolveInside(root, rel);
        }
        const body = []; // bytes: a letter may be split over two pieces
        let size = 0;
        let tooBig = false;
        req.on('data', (c) => { body.push(c); size += c.length; if (size > MAX_BYTES * 2) { tooBig = true; req.destroy(); } });
        req.on('end', () => {
          if (tooBig) return send(res, 400, { error: 'too large' });
          if (viewer()) return refuse(); // the host may have decided so while this was on its way
          fs.writeFileSync(full, Buffer.concat(body));
          bump(rel);
          send(res, 200, { ok: true, rev });
        });
        return;
      }

      if (url.pathname === '/api/mkdir' && req.method === 'POST') {
        if (viewer()) return refuse();
        const rel = url.searchParams.get('path') || '';
        createFolder(root, rel);
        bump('*');
        return send(res, 200, { ok: true, rev });
      }

      send(res, 404, { error: 'not found' });
    } catch (err) {
      send(res, 400, { error: String((err && err.message) || err) });
    }
  });

  server.on('listening', startWatching);
  const staleTimer = setInterval(dropStale, 15000);
  staleTimer.unref();
  server.on('close', () => clearInterval(staleTimer));
  server.on('close', stopWatching);

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url, 'http://x');
    const guest = guests.get(url.searchParams.get('guest'));
    const asks = url.searchParams.get('token') === askToken;
    if (url.pathname !== '/ws' || !mayEnter(url.searchParams.get('guest'), asks)) { socket.destroy(); return; }
    wsAccept(req, socket, head, asks ? askToken : token,
      (ws) => {
        ws.guest = guest;
        sockets.set(ws, live.connect(ws.send, { readOnly: () => onlyReads(guest), ...(guest && { name: guest.name, guest: guest.id }) }));
        if (guest) { guest.sockets.add(ws); tellGuests(); }
        ws.send({ type: 'hello', rev, readOnly: onlyReads(guest), vix: vixOn() });
      },
      (ws, msg) => { if (!vixMessage(ws, msg)) sockets.get(ws).receive(msg); },
      (ws) => { if (guest) { guest.sockets.delete(ws); tellGuests(); } endVix(ws); const peer = sockets.get(ws); if (peer) peer.close(); sockets.delete(ws); });
  });

  return {
    server, token, askToken, bump,
    get rev() { return rev; },
    get readOnly() { return readOnly; },
    get socketCount() { return sockets.size; },
    get guests() { return guestList(); },
    decide, setGuestReadOnly,
    /** Those already in stay in. */
    setApprove(v) { approve = !!v; if (!approve) for (const g of guests.values()) if (g.state === 'waiting' && !g.asks) g.state = 'in'; tellGuests(); },
    /** Turning it on stops everyone, also those who were allowed to edit. Turning it off keeps those who were made to only read. */
    setReadOnly(v) { readOnly = !!v; if (readOnly) for (const g of guests.values()) if (g.readOnly === false) g.readOnly = undefined; tellMode(); },
    /** Tells the guests whether Vix is there, after a setting changed. */
    vixChanged() {
      const on = vixOn();
      if (!on) for (const ws of [...vixChats.keys()]) endVix(ws);
      for (const s of sockets.keys()) s.send({ type: 'vix-on', on });
    },
    live,
    /** The files guests see the name of, but not the contents. */
    get secrets() { return secrets.list(secrets.mark(buildTree(root, null))); },
    /** After the user's own globs changed. */
    secretsChanged() { live.recheck(); notify('*'); },
    /** Stops the server and disconnects everyone: closing an HTTP server leaves its WebSockets running. */
    close() { stopWatching(); for (const s of [...sockets.keys()]) { s.send({ type: 'ended' }); s.end(); setTimeout(s.destroy, 500).unref(); } server.close(); },
    lanAddress,
  };
}

/**
 * What Discord, Slack and others show for a pasted link. They read it without the token, and
 * whoever is in that chat sees it, so it says nothing about the project. The image needs its
 * full address, which only the request knows: the link may lead through a tunnel.
 */
function embedFor({ host = '', 'x-forwarded-proto': proto = '' }) {
  const text = "You've been invited to code together";
  const tags = [['og:type', 'website'], ['og:site_name', 'CodeSec'], ['og:title', text], ['theme-color', '#39d6c9']];
  if (/^([\w.-]+|\[[0-9a-f:.]+\])(:\d+)?$/i.test(host)) {
    const image = `${/^https\b/i.test(proto) ? 'https' : 'http'}://${host}/invite.png?v=2`; // chat programs keep a picture by its address: count up when it changes
    tags.push(['og:image', image], ['og:image:type', 'image/png'], ['og:image:width', '1200'], ['og:image:height', '630'], ['og:image:alt', text], ['twitter:card', 'summary_large_image']);
  }
  return tags.map(([name, value]) => `<meta ${name.startsWith('og:') ? 'property' : 'name'}="${name}" content="${value}">`).join('');
}

// The page guests see: no build step, no requests besides /api/* and /ws. Not the app's own workbench
// (vscode-ui/), whose extension server can do anything on this computer.
const PAGE = fs.readFileSync(path.join(__dirname, 'ui', 'guest.html'), 'utf8').replace('/*live-ot*/', () => fs.readFileSync(path.join(__dirname, 'ui', 'live-ot.js'), 'utf8'));

module.exports = { createServer, lanAddress, parsePort, portError, wsDecode };
