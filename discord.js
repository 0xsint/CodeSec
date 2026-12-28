'use strict';
/** Discord Rich Presence: what Discord shows about CodeSec, and two ways from there to a Cloud share.
 *
 * Talks to the Discord program on this computer over its local pipe; nothing goes out by itself.
 * - A button on the profile. It is a plain link, so it opens the browser and needs no CodeSec.
 * - A game invite ("join secret"), for a chat. On a computer Discord only gives it to a program
 *   there, so whoever accepts needs CodeSec, which opens the link in their browser (main.js). On a
 *   phone Discord opens the address set for the application, which can be a share (collab.js).
 * Whoever can see the profile can use these: the link has to be one that always asks the host.
 */
// Hello, Discord!
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { DEFAULTS } = require('./settings');

const CLIENT_ID = '1586183363616841934';
const MAX_FRAME = 1024 * 1024;
const MAX_URL = 512; // Discord's limits
const MAX_SECRET = 128;
const MAX_LINE = 128;
const MAX_BUTTON = 32;
const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };

function pipes() {
  const each = (base) => Array.from({ length: 10 }, (_, i) => `${base}${i}`);
  if (process.platform === 'win32') return each('\\\\?\\pipe\\discord-ipc-');
  const dir = process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || os.tmpdir();
  return ['', 'app/com.discordapp.Discord', 'snap.discord'].flatMap((sub) => each(path.join(dir, sub, 'discord-ipc-')));
}
function encode(op, data) {
  const body = Buffer.from(JSON.stringify(data));
  const head = Buffer.alloc(8);
  head.writeInt32LE(op, 0);
  head.writeInt32LE(body.length, 4);
  return Buffer.concat([head, body]);
}

/** The button's link, or null when Discord would not take it. */
function joinLink(url, token) {
  const link = `${url}/?token=${token}`;
  return /^https?:\/\/[^/]/.test(link) && link.length <= MAX_URL ? link : null;
}

/** The link in a game invite. Somebody else made it, so anything but a share's address is refused. */
function readSecret(secret) {
  let url;
  try { url = new URL(String(secret)); } catch { return null; }
  const token = url.searchParams.get('token') || '';
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || !/^[\w-]{6,64}$/.test(token)) return null;
  return `${url.origin}/?token=${token}`;
}

const cut = (text, max) => { const all = [...text]; return all.length > max ? `${all.slice(0, max - 1).join('')}…` : text; };
const BUTTON = 'Join in browser';
/** The application's ID to use: the user's own, or CodeSec's when that is empty or cannot be one. */
const appIdOf = (typed) => (/^\d{17,20}$/.test(String(typed || '').trim()) ? String(typed).trim() : CLIENT_ID);
/**
 * `share`: { id, guests, link, by } while sharing; by: 'button', 'invite' or 'both'. Names are only given (`file`, `project`) if the user wants them shown.
 * `texts`: the user's own, from the settings. A line that ends up empty is left out.
 */
function activityFor({ since, file = '', project = '', share, texts = {} }) {
  const words = { file, project, people: share ? String(share.guests + 1) : '1' };
  const fill = (key, max = MAX_LINE) => {
    const text = String(texts[key] === undefined ? DEFAULTS.discord[key] : texts[key]);
    const full = text.replace(/\{(file|project|people)\}/g, (_, word) => words[word]).replace(/\s+/g, ' ').trim();
    return [...full].length < 2 ? '' : cut(full, max); // Discord refuses a line of one character
  };
  const activity = { timestamps: { start: since }, instance: false };
  const details = fill(file ? 'editing' : 'noFile');
  const state = share ? fill('sharing') : project ? fill('project') : '';
  if (details) activity.details = details;
  if (state) activity.state = state;
  if (share && share.link) {
    const size = share.guests + 1;
    activity.party = { id: share.id, size: [size, Math.max(16, size + 1)] };
    if (share.by !== 'invite') activity.buttons = [{ label: fill('button', MAX_BUTTON) || BUTTON, url: share.link }];
    if (share.by !== 'button' && share.link.length <= MAX_SECRET) activity.secrets = { join: share.link };
  }
  return activity;
}

/** onJoin(secret): the user accepted a game invite. `places`, `retryMs` and `gapMs` are for tests. */
function createDiscord({ onJoin = () => {}, clientId = CLIENT_ID, places = pipes, retryMs = 20000, gapMs = 4000 } = {}) {
  let id = clientId;
  let notBoth = false; // Discord refused a button and an invite together
  let refused = ''; // why Discord did not take the last activity
  let on = false;
  let socket = null;
  let ready = false;
  let retry = null;
  let wanted = null;
  let shown; // what Discord was last told, as JSON
  let last = 0;
  let later = null;

  /** Tells Discord, but not more often than it allows (5 times in 20 seconds). */
  function show() {
    const now = notBoth && wanted && wanted.buttons && wanted.secrets ? { ...wanted, secrets: undefined } : wanted;
    if (!ready || later || JSON.stringify(now) === shown) return;
    const wait = last + gapMs - Date.now();
    if (wait > 0) { later = setTimeout(() => { later = null; show(); }, wait); later.unref(); return; }
    last = Date.now();
    shown = JSON.stringify(now);
    socket.write(encode(OP.FRAME, { cmd: 'SET_ACTIVITY', args: { pid: process.pid, activity: now }, nonce: crypto.randomUUID() }));
  }

  function connect(list) {
    if (!on) return;
    if (!list.length) { retry = setTimeout(() => connect(places()), retryMs); retry.unref(); return; } // Discord may be started later
    const mine = net.connect(list[0]);
    socket = mine;
    let connected = false;
    let buf = Buffer.alloc(0);
    mine.on('connect', () => { connected = true; mine.write(encode(OP.HANDSHAKE, { v: 1, client_id: id })); });
    mine.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (socket === mine && buf.length >= 8) {
        const size = buf.readInt32LE(4);
        if (size < 0 || size > MAX_FRAME) { mine.destroy(); return; }
        if (buf.length < 8 + size) return;
        const op = buf.readInt32LE(0);
        let data;
        try { data = JSON.parse(buf.subarray(8, 8 + size).toString('utf8')); } catch { mine.destroy(); return; }
        buf = buf.subarray(8 + size);
        if (op === OP.PING) mine.write(encode(OP.PONG, data));
        else if (op === OP.CLOSE) { refused = String((data && data.message) || 'it closed the connection').slice(0, 300); mine.destroy(); } // e.g. no application has this ID
        else if (op === OP.FRAME && data) receive(data);
      }
    });
    mine.on('error', () => {}); // 'close' follows
    mine.on('close', () => {
      if (socket !== mine) return;
      socket = null;
      ready = false;
      connect(connected ? [] : list.slice(1));
    });
  }
  function receive({ cmd, evt, data }) {
    if (evt === 'READY') {
      ready = true;
      refused = '';
      notBoth = false;
      shown = undefined;
      socket.write(encode(OP.FRAME, { cmd: 'SUBSCRIBE', evt: 'ACTIVITY_JOIN', nonce: crypto.randomUUID() }));
      show();
    } else if (evt === 'ACTIVITY_JOIN' && data) onJoin(data.secret);
    else if (cmd === 'SET_ACTIVITY' && evt === 'ERROR' && !notBoth && shown && JSON.parse(shown) && JSON.parse(shown).buttons && JSON.parse(shown).secrets) { notBoth = true; show(); } // the button works for everyone, so that one stays
    else if (cmd === 'SET_ACTIVITY') refused = evt === 'ERROR' ? String((data && data.message) || 'no reason given').slice(0, 300) : '';
  }

  function stop() {
    on = false;
    ready = false;
    refused = '';
    clearTimeout(retry);
    clearTimeout(later);
    later = null;
    const old = socket;
    socket = null;
    if (old) old.destroy();
  }
  function start() { if (!on) { on = true; connect(places()); } }

  return {
    refused: () => refused,
    notBoth: () => notBoth,
    start,
    /** Closing the pipe also takes the activity off the profile. */
    stop,
    /** Shows it as another application. The ID belongs to the connection, so that starts again. */
    setApp(next) {
      if (next === id) return;
      id = next;
      if (on) { stop(); start(); }
    },
    set(activity) { wanted = activity; show(); },
    state: () => (!on ? 'off' : ready ? 'connected' : 'waiting'),
  };
}

module.exports = { createDiscord, activityFor, joinLink, readSecret, appIdOf, CLIENT_ID };
