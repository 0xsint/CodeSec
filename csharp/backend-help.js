'use strict';
// For backend-test.js and share-test.js: the C# version's backend without a window, and a stand-in for Ollama.
const cp = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const exe = path.join(__dirname, 'CodeSec.Tests/bin/Release/net11.0', process.platform === 'win32' ? 'codesec-tests.exe' : 'codesec-tests');
const listen = (server) => new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port)));

/** Ollama, as far as CodeSec uses it. `answers` are given one after the other. */
async function fakeOllama(answers = []) {
  const seen = [];
  const models = [{ name: 'llama3:latest', size: 4.7e9, details: { parameter_size: '8B' } }];
  const server = http.createServer(async (req, res) => {
    let body = '';
    if (req.url.startsWith('/api/blobs/')) { const sum = require('crypto').createHash('sha256'); for await (const d of req) sum.update(d); seen.push([req.url, sum.digest('hex')]); res.statusCode = 201; return res.end(); }
    for await (const d of req) body += d;
    const ask = body ? JSON.parse(body) : null;
    seen.push([req.url, ask]);
    const lines = (list) => { for (const l of list) res.write(`${JSON.stringify(l)}\n`); res.end(); };
    if (req.url === '/api/tags' || req.url === '/api/ps') return res.end(JSON.stringify({ models: req.url === '/api/tags' ? models : [] }));
    if (req.url === '/api/pull') {
      const wrong = { 'none-such': 'pull model manifest: file does not exist', 'hf.co/a/raw': 'pull model manifest: 400: {"error":"Repository is not GGUF or is not compatible with llama.cpp"}', 'hf.co/a/private': 'pull model manifest: realm host "huggingface.co" does not match original host "hf.co"' }[ask.model];
      if (wrong) return lines([{ status: 'pulling manifest' }, { error: wrong }]);
      if (!/^(?:qwen|llama)/.test(ask.model)) models.push({ name: ask.model.includes(':') ? ask.model : `${ask.model}:latest`, details: {} });
      if (ask.model.includes('q3')) return lines([{ error: 'no space left' }]);
      return lines([{ status: 'pulling manifest' }, { status: 'pulling', digest: 'a', total: 2e9, completed: 5e8 }, { status: 'pulling', digest: 'a', total: 2e9, completed: 2e9 }, { status: 'success' }]);
    }
    if (req.url === '/api/show') return res.end(JSON.stringify({ ...(ask.model.includes('blind') && { capabilities: ['completion'] }), parameters: 'temperature 1\nstop                           "<|user|>"' }));
    if (req.url === '/api/create' && ask.files) { models.push({ name: ask.model, details: {} }); return lines([{ status: 'success' }]); }
    if (req.url === '/api/create') { models.push({ name: `${ask.model}:latest`, details: { parameter_size: '7.6B', quantization_level: 'Q4_K_M' } }); return lines([{ status: 'success' }]); }
    if (req.url === '/api/delete') { const i = models.findIndex((m) => m.name === ask.model); if (i < 0 || req.method !== 'DELETE') { res.statusCode = 404; return res.end('{"error":"model not found"}'); } models.splice(i, 1); return res.end(); }
    if (req.url === '/api/copy') { res.statusCode = 200; return res.end(); }
    if (req.url === '/api/generate') return lines([{ response: ' + b;' }, { response: '\n' }, { response: '}' , done: true }]);
    if (req.url === '/api/chat') {
      const text = answers.shift();
      if (text === 'wait') return undefined;
      if (text.startsWith('part:')) return res.write(`${JSON.stringify({ message: { content: text.slice(5) } })}\n`); // and no end
      if (text === 'gone') { res.statusCode = 404; return res.end('{}'); }
      return res.end(JSON.stringify({ message: { content: text } }));
    }
    res.statusCode = 404; return res.end();
  });
  const port = await listen(server);
  return { at: `http://127.0.0.1:${port}`, seen, models, close: () => { server.closeAllConnections(); server.close(); } };
}

async function backend(t, files, settings = {}, env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-backend-'));
  const root = path.join(dir, 'project');
  const data = path.join(dir, 'data');
  fs.mkdirSync(root); fs.mkdirSync(data);
  for (const [name, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); }
  fs.writeFileSync(path.join(data, 'codesec-settings.json'), JSON.stringify({ noAi: false, ...settings }));
  const child = cp.spawn(exe, ['session', data], { env: { ...process.env, CODESEC_TRAINING: path.join(dir, 'training'), ...env } });
  const waiting = new Map();
  const events = [];
  let id = 0;
  require('readline').createInterface({ input: child.stdout }).on('line', (line) => {
    if (line.startsWith('= ')) { const m = JSON.parse(line.slice(2)); const [yes, no] = waiting.get(m.id); if (m.error) no(new Error(m.error)); else yes(m.value); return; }
    const m = /^([\w-]+) (\{.*|\[.*|".*|null|-?\d+)$/.exec(line);
    events.push(m ? [m[1], JSON.parse(m[2])] : ['said', line]);
  });
  child.stderr.on('data', (d) => events.push(['stderr', String(d)]));
  const ask = (name, ...args) => new Promise((yes, no) => { waiting.set(++id, [yes, no]); child.stdin.write(`${JSON.stringify([id, name, ...args])}\n`); });
  const until = async (name, n = 1) => { for (let i = 0; i < 400; i++) { const all = events.filter((e) => e[0] === name); if (all.length >= n) return all[n - 1][1]; await new Promise((r) => setTimeout(r, 25)); } throw new Error(`no ${name}: ${JSON.stringify(events).slice(0, 2000)}`); };
  t.after(async () => { child.stdin.end(); await new Promise((r) => { if (child.exitCode !== null) r(); else child.on('exit', r); setTimeout(() => { child.kill(); r(); }, 8000); }); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); });
  await ask('open-path', root);
  await until('scanned');
  return { ask, until, events, root, data, dir };
}

module.exports = { exe, listen, fakeOllama, backend };
