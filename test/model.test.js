'use strict';
// model.js against a stand-in for Ollama: nothing is downloaded.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { parseModelfile, isOurs, installed, download } = require('../model');

const RECIPE = 'FROM base:7b\nPARAMETER temperature 0.3\nPARAMETER num_ctx 32768\nSYSTEM """Be careful.\nFROM here on, x = """doc""" stays."""';

async function ollama(t, answers) {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => { got.push([req.url, body && JSON.parse(body)]); answers[req.url](res); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { got, endpoint: `http://127.0.0.1:${server.address().port}` };
}
const lines = (...msgs) => (res) => res.end(msgs.map((m) => `${JSON.stringify(m)}\n`).join(''));

test('parseModelfile reads the recipe, and the real one', () => {
  assert.deepEqual(parseModelfile(RECIPE), { from: 'base:7b', parameters: { temperature: 0.3, num_ctx: 32768 }, system: 'Be careful.\nFROM here on, x = """doc""" stays.' });
  const real = parseModelfile(fs.readFileSync(path.join(__dirname, '../engine/Modelfile'), 'utf8'));
  assert.equal(real.from, 'hf.co/unsloth/Qwen3.5-4B-GGUF:latest');
  assert.ok(real.system.length < 70000, `${real.system.length} characters do not fit ${real.parameters.num_ctx} tokens`);
  assert.match(real.system, /^You are CodeSec's/);
});

test('download pulls the base, adds up its files, then creates the model', async (t) => {
  const s = await ollama(t, {
    '/api/pull': (res) => {
      const all = [{ status: 'pulling manifest' }, { status: 'pulling a', digest: 'a', total: 3e9, completed: 1e9 }, { status: 'pulling b', digest: 'b', total: 1e9, completed: 1e9 }, { status: 'success' }].map((m) => JSON.stringify(m)).join('\n');
      res.write(all.slice(0, 50)); // a line may arrive in pieces
      setTimeout(() => res.end(all.slice(50)), 20);
    },
    '/api/create': lines({ status: 'writing manifest' }, { status: 'success' }),
  });
  const seen = [];
  await download({ endpoint: s.endpoint, recipe: RECIPE, onProgress: (p) => seen.push(p) });
  assert.deepEqual(s.got.map((g) => g[0]), ['/api/pull', '/api/create']);
  assert.equal(s.got[0][1].name, 'base:7b');
  assert.equal(s.got[1][1].model, 'codeprotection');
  assert.equal(s.got[1][1].from, 'base:7b');
  assert.deepEqual(s.got[1][1].parameters, { temperature: 0.3, num_ctx: 32768 });
  assert.ok(seen.some((p) => p.percent === 50 && /2\.0 of 4\.0 GB/.test(p.text)));
});

test('an error, or an answer that just ends, does not go on to create', async (t) => {
  for (const [answer, says] of [[lines({ error: 'no space left on device' }), /no space left/], [lines({ status: 'pulling manifest' }), /stopped before/]]) {
    const s = await ollama(t, { '/api/pull': answer });
    await assert.rejects(download({ endpoint: s.endpoint, recipe: RECIPE }), says);
    assert.equal(s.got.length, 1);
  }
});

test('download can be cancelled', async (t) => {
  const s = await ollama(t, { '/api/pull': (res) => res.write('{"status":"pulling manifest"}\n') });
  const abort = new AbortController();
  await assert.rejects(download({ endpoint: s.endpoint, recipe: RECIPE, signal: abort.signal, onProgress: (p) => { if (/pulling/.test(p.text)) abort.abort(); } }), { name: 'AbortError' });
});

test('installed tells "not running" from "no models"', async (t) => {
  const s = await ollama(t, { '/api/tags': lines({ models: [] }) });
  assert.deepEqual(await installed(s.endpoint), []);
  assert.equal(await installed('http://127.0.0.1:1'), null);
  assert.ok(isOurs('codeprotection:latest') && !isOurs('codeprotection-old:latest'));
});
