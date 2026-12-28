'use strict';
/** Bridge to the on-device Mythos backend (server/mythos/server.py).
 *
 * Spawns the Python server as a child process and speaks its stdin/stdout
 * JSON-lines protocol: {type:'load',model} / {type:'chat',...} / {type:'stop'}
 * in, and {type:'status','ready','token','done','error'} out.
 *
 * Models (keys) are prefixed `mythos:` so the app can tell them apart from
 * Ollama/OpenAI model names. The Python side downloads weights from Hugging
 * Face on first load, caching them locally.
 */
const { spawn } = require('child_process');
const path = require('path');
const SCRIPT = path.join(__dirname, '..', 'server', 'mythos', 'server.py');

/* Mythos model keys -> the keys server.py's mythos_model.MODELS understands. */
const MODEL_KEYS = {
  'mythos:smollm2-360m': 'smollm2-360m',
  'mythos:smollm2-1.7b': 'smollm2-1.7b',
};
const MYTHOS_MODELS = Object.keys(MODEL_KEYS);

function isMythos(model) {
  return typeof model === 'string' && MODEL_KEYS[model] !== undefined;
}

function pythonBin() {
  return process.platform === 'win32' ? 'python' : 'python3';
}

class MythosBackend {
  constructor() {
    this.proc = null;
    this.buffer = '';
    this.pending = null;
    this.exited = false;
  }

  send(obj) {
    if (!this.proc || this.proc.exitCode !== null && this.proc.exitCode !== 0) {
      throw new Error('Mythos backend is not running.');
    }
    this.proc.stdin.write(JSON.stringify(obj) + '\n');
  }

  start() {
    if (this.proc && !this.exited) return this.proc;
    if (this.proc) { this.proc = null; this.exited = false; }
    const bin = pythonBin();
    this.proc = spawn(bin, [SCRIPT], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc.stdin.setDefaultEncoding('utf-8');
    this.proc.stdout.setEncoding('utf-8');
    this.proc.stdout.on('data', (d) => this.onData(String(d)));
    this.proc.stderr.on('data', () => {});
    this.proc.on('error', (err) => { this.exited = true; this.fail(new Error('Mythos backend failed to start: ' + err.message)); });
    this.proc.on('exit', () => { this.exited = true; if (this.pending) this.fail(new Error('Mythos backend exited.')); });
    return this.proc;
  }

  onData(text) {
    this.buffer += text;
    let idx;
    while ((idx = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (!line.trim()) continue;
      try { this.handle(JSON.parse(line)); } catch { /* ignore malformed lines */ }
    }
  }

  handle(event) {
    const p = this.pending;
    if (!p) return;
    if (event.type === 'status') {
      if (p.onStatus) p.onStatus(event.state);
    } else if (event.type === 'ready') {
      this.resolve(p, { model: event.model, device: event.device });
    } else if (event.type === 'token') {
      p.tokens.push(event.text);
      if (p.onToken) p.onToken(event.text);
    } else if (event.type === 'done') {
      this.resolve(p, { text: p.tokens.join(''), tokens: event.tokens, seconds: event.seconds, truncated: event.truncated });
    } else if (event.type === 'error') {
      this.reject(new Error('Mythos ' + event.during + ': ' + event.message));
    }
  }

  resolve(p, value) { this.pending = null; p.resolve(value); }
  fail(err) { if (this.pending) { this.reject(err); } this.pending = null; }
  reject(err) { const p = this.pending; if (p) { this.pending = null; p.reject(err); } }

  async load(model) {
    const key = MODEL_KEYS[model];
    if (!key) throw new Error('Unknown Mythos model: ' + model);
    this.start();
    return new Promise((resolve, reject) => {
      if (this.pending) { reject(new Error('Mythos backend is busy.')); return; }
      this.pending = { resolve, reject };
      try { this.send({ type: 'load', model: key }); }
      catch (err) { this.pending = null; reject(err); }
    });
  }

  async chat({ system, messages, maxTokens, temperature }, onToken) {
    this.start();
    return new Promise((resolve, reject) => {
      if (this.pending) { reject(new Error('Mythos backend is busy.')); return; }
      this.pending = {
        resolve, reject, tokens: [], onToken,
        onStatus: (state) => { if (state === 'loading') { /* still loading */ } },
      };
      try {
        this.send({ type: 'chat', system, messages, maxTokens: String(maxTokens), temperature: String(temperature) });
      } catch (err) { this.pending = null; reject(err); }
    });
  }

  stop() {
    if (this.proc) {
      try { this.send({ type: 'stop' }); } catch { /* ignore */ }
      try { this.proc.kill(); } catch { /* ignore */ }
    }
    this.proc = null;
    this.exited = true;
    this.pending = null;
  }
}

const backend = new MythosBackend();

function models() {
  return [...MYTHOS_MODELS];
}

async function load(model) {
  return backend.load(model);
}

async function chat(cfg, onToken) {
  const key = MODEL_KEYS[cfg.model];
  if (!key) throw new Error('Not a Mythos model: ' + cfg.model);
  return backend.chat({
    system: cfg.system || '',
    messages: cfg.messages || [],
    maxTokens: cfg.maxTokens || 0,
    temperature: cfg.temperature != null ? cfg.temperature : 0.2,
  }, onToken);
}

function stop() {
  backend.stop();
}

module.exports = { isMythos, models, load, chat, stop };
