'use strict';
// A project that stays on an SSH server, in a container or in WSL. This has the same
// invoke() as backend.js, but passes every call to server/agent.js over there. If the
// connection drops, the next call starts the agent again.
const { EventEmitter } = require('events');
const net = require('net');
const { PassThrough } = require('stream');
const { remoteSessions } = require('./claude-memory');
const { portError } = require('./collab');

const START_MS = 30000;
const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

// What the agent may tell the window. The server is not trusted with anything else.
const EVENTS = new Set(['scanning', 'scanned', 'checked', 'problem', 'run-line', 'run-exit', 'debug-paused', 'debug-console', 'debug-exited',
  'terminal-data', 'terminal-state', 'fuzz-line', 'git-line', 'git-ignore-changed', 'path-renamed', 'path-deleted', 'collab-live', 'collab-guests']);

/** The settings that matter over there; never tokens, keys, or programs of this computer. */
function settingsFor({ noAi, minimumSeverity, disabledRules, exclude, cve, lint, build, test, fuzz, agent }) {
  return { noAi, minimumSeverity, disabledRules, exclude, cve, lint, build, test, fuzz, agent };
}

/** A process that is still being started, for callers that need one at once (the Agent SDK). */
class LateProcess extends EventEmitter {
  constructor(starting, firstLine) {
    super();
    this.stdin = new PassThrough();
    this.stdout = new PassThrough();
    this.killed = false;
    this.exitCode = null;
    this.process = null;
    starting.then((p) => {
      this.process = p;
      p.on('exit', (code) => { this.exitCode = code === null ? 1 : code; this.emit('exit', this.exitCode, null); });
      p.stdin.on('error', () => { /* it ended; 'exit' follows */ });
      p.stderr.resume();
      if (this.killed) { p.kill(); return; }
      p.stdin.write(`${firstLine}\n`);
      this.stdin.pipe(p.stdin);
      p.stdout.pipe(this.stdout);
    }, (err) => { this.exitCode = 1; this.emit('error', err); });
  }

  kill() { this.killed = true; if (this.process) this.process.kill(); return true; }
}

/**
 * getConn(): the connection to use now, or throws. bin: the codesec command over there.
 * send, ui, onOpen: as in backend.js. onLost(): the agent ended without being asked to.
 */
function createRemote({ id, root, bin, getConn, send, ui, getSettings, features, onOpen = () => {}, onLost = () => {} }) {
  const label = (r) => `${id}:${r}`;
  const blank = (r) => ({ root: r, label: label(r), only: null, results: [], summary: '', info: null, godot: null, portLive: null });
  let open = blank(root);
  let agent = null; // the running process
  let starting = null;
  let closed = false;
  let nextId = 1;
  let asking = 0;
  const waiting = new Map(); // call id -> { resolve, reject }
  const active = { run: false, debug: false, sharing: false }; // what the window believes is going on

  const tell = (message) => { if (agent) agent.stdin.write(`${JSON.stringify(message)}\n`); };

  async function answer({ ask, what, args }) {
    let value = false;
    asking++;
    try {
      if (what === 'ask') {
        const { type, message, detail, buttons } = args[0];
        value = await ui.ask({ type: type === 'question' || type === 'info' ? type : 'warning', message: String(message).slice(0, 500), detail: `On ${id}:\n${String(detail).slice(0, 5000)}`, buttons: buttons.slice(0, 2).map((b) => String(b).slice(0, 40)) });
      } else if (what === 'saveShared') value = await ui.saveShared(args[0].map(String));
    } finally { asking--; }
    tell({ answer: ask, value });
  }

  function event(name, data) {
    if (name === 'github-code') { if (/^[0-9A-Z]{4}-[0-9A-Z]{4}$/.test(data)) ui.githubCode(data); return; }
    if (name === 'project-state') { Object.assign(open, data); return; }
    if (!EVENTS.has(name)) return;
    if (name === 'scanning' && data.count === 0) {
      const changed = data.root !== open.root;
      open = blank(data.root);
      onOpen(open.root, changed);
    }
    if (name === 'scanned') open.results = data.results;
    if (name === 'run-exit') active.run = false;
    if (name === 'debug-exited') active.debug = false;
    if (name === 'collab-live' && (data.type === 'started' || data.type === 'stopped')) active.sharing = data.type === 'started';
    // The window tells projects apart by their root, so it gets one that no other server or this computer can have.
    send(name, data && typeof data.root === 'string' ? { ...data, root: label(data.root) } : data);
  }

  function receive(m) {
    if (m.id) {
      const w = waiting.get(m.id);
      waiting.delete(m.id);
      if (w) { if (m.error === undefined) w.resolve(m.value); else w.reject(new Error(m.error)); }
    } else if (m.ask) answer(m).catch(() => { /* the agent is gone */ });
    else if (m.event) event(m.event, m.data);
  }

  function lost(why) {
    agent = null;
    for (const w of waiting.values()) w.reject(new Error(why));
    waiting.clear();
    if (closed) return;
    if (active.run) event('run-exit', { code: null, error: why, problems: [] });
    if (active.debug) event('debug-exited', null);
    if (active.sharing) event('collab-live', { type: 'stopped' });
    send('problem', why);
    onLost();
  }

  async function start() {
    const conn = getConn();
    const process_ = await conn.stream(`sh -lc ${quote(`exec ${quote(bin)} agent`)}`);
    let stderr = '';
    process_.stderr.on('data', (d) => { stderr = (stderr + d).slice(-2000); });
    process_.stdin.on('error', () => { /* 'exit' follows */ });
    await new Promise((resolve, reject) => {
      let ready = false;
      const timer = setTimeout(() => { reject(new Error('CodeSec on the server did not answer in time.')); process_.kill(); }, START_MS);
      let rest = '';
      process_.stdout.setEncoding('utf8');
      process_.stdout.on('data', (d) => {
        const lines = (rest + d).split('\n');
        rest = lines.pop();
        for (const line of lines) {
          if (ready) { if (line) receive(JSON.parse(line)); continue; }
          // A login script may print something first.
          if (line.trim() === '{"ready":"codesec-agent"}') { ready = true; clearTimeout(timer); agent = process_; resolve(); }
        }
      });
      const ended = () => {
        clearTimeout(timer);
        if (!ready) reject(new Error(`CodeSec could not start on the server: ${stderr.trim() || 'no reason was given'}`));
        else if (agent === process_) lost(`The connection to ${id} was lost. It is made again when you go on.`);
      };
      process_.on('exit', ended);
      process_.on('error', ended);
    });
    tell({ start: { root: open.root, settings: settingsFor(getSettings()), features } });
  }

  function ensure() {
    if (closed) return Promise.reject(new Error('This project was closed.'));
    if (agent) return Promise.resolve();
    if (!starting) starting = start().finally(() => { starting = null; });
    return starting;
  }

  async function invoke(name, ...args) {
    await ensure();
    if (name === 'run-start') active.run = true;
    if (name === 'debug-start') active.debug = true;
    const call = nextId++;
    return new Promise((resolve, reject) => {
      waiting.set(call, { resolve, reject });
      tell({ id: call, call: name, args });
    });
  }

  /** Ends the agent, after it has asked about unsaved shared edits. */
  async function close() {
    if (closed) return;
    if (agent) {
      const done = invoke('close').catch(() => { /* gone already */ });
      let finished = false;
      done.then(() => { finished = true; });
      // A dead connection must not hold things up, but a question on screen may.
      for (let i = 0; !finished && (i < 50 || asking); i++) await Promise.race([done, new Promise((r) => setTimeout(r, 100))]);
    }
    closed = true;
    const old = agent;
    agent = null;
    for (const w of waiting.values()) w.reject(new Error('This project was closed.'));
    waiting.clear();
    if (old) old.stdin.end();
  }

  /** Makes a port of the server reachable on this computer and its network, at `localPort` (0 = any free one). */
  async function forward(port, localPort = 0) {
    const probe = await getConn().tunnel(port, bin); // reports a server that does not allow it
    probe.stdin.end();
    probe.stdout.resume();
    const sockets = new Set();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      socket.on('error', () => { /* 'close' follows */ });
      (async () => getConn().tunnel(port, bin))().then(({ stdin, stdout }) => {
        stdin.on('error', () => socket.destroy());
        socket.pipe(stdin);
        stdout.pipe(socket);
        socket.on('close', () => stdin.end());
      }, () => socket.destroy());
    });
    await new Promise((resolve, reject) => { server.once('error', (err) => reject(portError(err, localPort))); server.listen(localPort, resolve); });
    return { port: server.address().port, close: () => { server.close(); for (const s of sockets) s.destroy(); } };
  }

  const claude = (args) => `${quote(bin)} claude ${[open.root, ...args].map(quote).join(' ')}`;
  return {
    id, bin, invoke, close, forward, start: ensure, connection: getConn,
    get open() { return open; },
    settingsChanged: () => tell({ settings: settingsFor(getSettings()) }),
    /** Runs Claude Code over there for the Agent SDK. The key goes in over stdin, so it is on no command line and in no file. */
    spawnClaude: (apiKey) => ({ args }) => new LateProcess((async () => getConn().stream(
      `sh -lc ${quote(`IFS= read -r k; if [ -n "$k" ]; then export ANTHROPIC_API_KEY="$k"; fi; export CLAUDE_CODE_ENTRYPOINT=sdk-ts; exec ${claude(args)}`)}`,
    ))(), String(apiKey || '').replace(/[\r\n]/g, '')),
    /** The path check for Claude Code over there: throws when it is missing. */
    async needClaude() {
      const r = await getConn().exec(`sh -lc ${quote(claude(['--version']))}`);
      if (r.code !== 0) throw new Error(`Claude Code does not run on ${id}. Install it there first (https://code.claude.com/docs/en/setup). ${r.stderr.trim().slice(-300)}`);
    },
    claudeTerminal: (size, args) => getConn().shell(size, `sh -lc ${quote(`exec ${claude(args)}`)}`),
    claudeSessions: remoteSessions(async (script) => getConn().exec(`sh -lc ${quote(script)}`)),
  };
}

module.exports = { createRemote, settingsFor, quote };
