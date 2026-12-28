'use strict';
/** Bridge to the on-device Mythos backend (server/mythos/server.py).
 *
 * Runs the Python server as a child process and speaks its stdin/stdout JSON-lines
 * protocol: {type:'load',model} / {type:'chat',...} in, and
 * {type:'status','ready','token','done','error'} out.
 *
 * Models (keys) are prefixed `mythos:` so the app can tell them apart from
 * Ollama/OpenAI model names. The Python side downloads weights from Hugging
 * Face on first load, caching them locally.
 */
const { spawn, execFile } = require('child_process');
const path = require('path');

// Python cannot read inside app.asar; the packaged app has these files next to it.
const SCRIPT = path.join(__dirname, '..', 'server', 'mythos', 'server.py').replace(/app\.asar(?=[\\/])/, 'app.asar.unpacked');
const PACKAGES = ['open_mythos', 'torch', 'transformers', 'safetensors', 'huggingface_hub'];
const IDLE_MS = 10 * 60 * 1000; // then the memory is given back

/* Mythos model keys -> the keys server.py's mythos_model.MODELS understands. */
const MODEL_KEYS = {
  'mythos:smollm2-360m': 'smollm2-360m',
  'mythos:smollm2-1.7b': 'smollm2-1.7b',
};

// Too large to share an 8 GB graphics card with CodeSec's own model.
const isLarge = (model) => model === 'mythos:smollm2-1.7b';
const isMythos = (model) => typeof model === 'string' && Object.hasOwn(MODEL_KEYS, model);
const pythonBin = () => process.env.OPENMYTHOS_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const pythonEnv = () => ({ ...process.env, PYTHONUTF8: '1', PYTHONUNBUFFERED: '1', PYTHONDONTWRITEBYTECODE: '1' });

function abortError() {
  const err = new Error('This operation was aborted');
  err.name = 'AbortError';
  return err;
}

/** One backend process, started when first needed. `command` is [program, ...args], for tests. */
function createMythos({ command, idleMs = IDLE_MS } = {}) {
  let proc = null;
  let loaded = null; // the model key it has in memory
  let pending = null; // { resolve, reject, onStatus, onToken, text }
  let busy = false;
  let idle = null;

  function finish(how, value) {
    const p = pending;
    pending = null;
    if (p) p[how](value);
  }

  function start() {
    const [program, ...args] = command || [pythonBin(), SCRIPT];
    const child = spawn(program, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env: pythonEnv() });
    proc = child;
    let buffer = '';
    let log = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (proc !== child) return; // stopped; a newer one may be running
      buffer += d;
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        let event;
        try { event = JSON.parse(line); } catch { continue; }
        handle(event);
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { log = (log + d).slice(-4000); });
    child.stdin.on('error', () => {}); // 'close' below reports it
    const ended = (message) => {
      if (proc !== child) return;
      proc = null;
      loaded = null;
      finish('reject', new Error(message));
    };
    child.on('error', (err) => ended(`Could not start Python (${program}): ${err.message}. Install it from python.org, or set OPENMYTHOS_PYTHON to its path.`));
    child.on('close', () => {
      const missing = /No module named '([\w.]+)'/.exec(log);
      ended(missing
        ? `Python is missing the package ${missing[1]}. Run: pip install open-mythos safetensors huggingface_hub`
        : `The OpenMythos process stopped. ${log.trim().split('\n').pop()}`.trim());
    });
  }

  function handle(event) {
    if (!pending) return;
    if (event.type === 'status') pending.onStatus(event.state);
    else if (event.type === 'token') { pending.text += event.text; pending.onToken(pending.text); }
    else if (event.type === 'ready') finish('resolve', event);
    else if (event.type === 'done') finish('resolve', { text: pending.text, tokens: event.tokens, seconds: event.seconds, truncated: event.truncated });
    else if (event.type === 'error') finish('reject', new Error(`OpenMythos: ${event.message}`));
  }

  const request = (message, { onStatus = () => {}, onToken = () => {} }) => new Promise((resolve, reject) => {
    pending = { resolve, reject, onStatus, onToken, text: '' };
    if (!proc) start();
    proc.stdin.write(`${JSON.stringify(message)}\n`);
  });

  function stop() {
    clearTimeout(idle);
    const child = proc;
    proc = null;
    loaded = null;
    if (child) child.kill();
    finish('reject', abortError());
  }

  /**
   * Answers `messages` (a leading system message is allowed), loading the model first if needed.
   * onProgress gets 'downloading' / 'loading' as { state }, then { text }, everything written so far.
   */
  async function chat({ model, messages, maxTokens = 1024, temperature = 0.2, signal, onProgress = () => {} }) {
    if (!isMythos(model)) throw new Error(`Not a Mythos model: ${model}`);
    if (busy) throw new Error('OpenMythos is still answering something else. Wait for it, or stop it.');
    if (signal && signal.aborted) throw abortError();
    busy = true;
    clearTimeout(idle);
    if (signal) signal.addEventListener('abort', stop);
    try {
      const key = MODEL_KEYS[model];
      if (!proc || loaded !== key) {
        loaded = null;
        await request({ type: 'load', model: key }, { onStatus: (state) => onProgress({ state }) });
        loaded = key;
      }
      const system = messages[0] && messages[0].role === 'system' ? messages[0].content : '';
      const reply = await request({ type: 'chat', system, messages: system ? messages.slice(1) : messages, maxTokens, temperature }, { onToken: (text) => onProgress({ text }) });
      if (!reply.text.trim()) throw new Error('OpenMythos returned an empty response.');
      return reply;
    } finally {
      busy = false;
      if (signal) signal.removeEventListener('abort', stop);
      if (proc) { idle = setTimeout(stop, idleMs); idle.unref(); }
    }
  }

  /** Gives the memory back for another model, unless it is answering. */
  const release = () => { if (!busy) stop(); };

  return { chat, stop, release, active: () => !!proc };
}

let usable = null; // a promise, once the check has passed or is running
/** Whether this computer's Python has what the backend needs. Does not import it, so it is quick. */
function available() {
  if (!usable) {
    const code = `import importlib.util as u,sys;sys.exit(any(u.find_spec(n) is None for n in ${JSON.stringify(PACKAGES)}))`;
    usable = new Promise((resolve) => execFile(pythonBin(), ['-c', code], { timeout: 10000, windowsHide: true, env: pythonEnv() }, (err) => resolve(!err)));
    usable.then((ok) => { if (!ok) usable = null; }); // it may be installed later
  }
  return usable;
}

const models = async () => (await available() ? Object.keys(MODEL_KEYS) : []);

module.exports = { isMythos, isLarge, models, createMythos, SCRIPT, ...createMythos() };
