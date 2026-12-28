'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { createMythos, isMythos, SCRIPT } = require('../engine/mythos');
const codegen = require('../engine/codegen');

// Stands in for server.py: the same protocol, and it says what it was sent.
const FAKE = `
let loads = 0;
const send = (e) => process.stdout.write(JSON.stringify(e) + '\\n');
require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const m = JSON.parse(line);
  if (m.type === 'load') { loads++; send({ type: 'status', state: 'loading' }); send({ type: 'ready', model: m.model, device: 'cpu' }); return; }
  const text = m.messages[m.messages.length - 1].content;
  if (text === 'hang') return;
  if (text === 'die') { console.error("ModuleNotFoundError: No module named 'open_mythos'"); process.exit(1); }
  if (text === 'fail') { send({ type: 'error', during: 'chat', message: 'too long' }); return; }
  send({ type: 'token', text: 'é ' }); send({ type: 'token', text: JSON.stringify([loads, m.system, m.messages.length, m.maxTokens]) });
  send({ type: 'done', tokens: 2, seconds: 1, truncated: false });
});`;
const fake = () => createMythos({ command: [process.execPath, '-e', FAKE] });
const ask = (m, text, more) => m.chat({ model: 'mythos:smollm2-360m', messages: [{ role: 'system', content: 'S' }, { role: 'user', content: text }], ...more });

test('answers, streams, and loads a model only when it changes', async () => {
  const m = fake();
  const seen = [];
  assert.equal((await ask(m, 'hi', { onProgress: (p) => seen.push(p.state || p.text) })).text, 'é [1,"S",1,1024]');
  assert.deepEqual(seen, ['loading', 'é ', 'é [1,"S",1,1024]']);
  assert.match((await ask(m, 'hi')).text, /^é \[1,/);
  assert.match((await ask(m, 'hi', { model: 'mythos:smollm2-1.7b' })).text, /^é \[2,/);
  m.stop();
});

test('stopping ends the request at once, and the next one works', async () => {
  const m = fake();
  const abort = new AbortController();
  const hanging = ask(m, 'hang', { signal: abort.signal });
  await assert.rejects(ask(m, 'hi'), /still answering/);
  setTimeout(() => abort.abort(), 300);
  await assert.rejects(hanging, /abort/);
  assert.match((await ask(m, 'hi')).text, /^é \[1,/);
  m.stop();
});

test('errors say what to do, and it recovers', async () => {
  const m = fake();
  await assert.rejects(ask(m, 'fail'), /too long/);
  await assert.rejects(ask(m, 'die'), /pip install open-mythos/);
  assert.match((await ask(m, 'hi')).text, /^é/);
  m.stop();
  await assert.rejects(ask(createMythos({ command: ['no-such-python-here'] }), 'hi'), /Could not start Python/);
  await assert.rejects(ask(m, 'hi', { model: 'llama3' }), /Not a Mythos model/);
  assert.equal(isMythos('toString'), false);
});

test('release frees an idle model but never interrupts an answer', async () => {
  const m = fake();
  await ask(m, 'hi');
  m.release();
  assert.match((await ask(m, 'hi')).text, /^é \[1,/, 'a new process loaded it again');
  const hanging = ask(m, 'hang');
  m.release();
  assert.equal(await Promise.race([hanging.catch(() => 'ended'), new Promise((r) => setTimeout(r, 300, 'still going'))]), 'still going');
  m.stop();
  await assert.rejects(hanging, /abort/);
});

test('unload asks Ollama to drop only our model', async () => {
  const asked = [];
  let names = ['llama3:latest', 'codeprotection:latest'];
  const s = require('http').createServer((q, r) => {
    let b = '';
    q.on('data', (d) => { b += d; }).on('end', () => {
      if (q.url === '/api/generate') { asked.push(JSON.parse(b)); names = ['llama3:latest']; }
      r.end(JSON.stringify({ models: names.map((name) => ({ name })) }));
    });
  });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  await require('../model').unload(`http://127.0.0.1:${s.address().port}`);
  s.close();
  assert.deepEqual(asked.map((a) => [a.model, a.keep_alive]), [['codeprotection:latest', 0]]);
  await require('../model').unload('http://127.0.0.1:1');
});

test('the Python side is where the bridge looks, and prompts for it leave the examples out', () => {
  assert.ok(fs.existsSync(SCRIPT), SCRIPT);
  assert.ok(require('../package.json').build.asarUnpack.includes('server/mythos/**'));
  const size = (o) => codegen.buildGenerateMessages({ prompt: 'sort a list of users by age', lang: 'python', ...o }).reduce((n, m) => n + m.content.length, 0);
  assert.ok(size({ maxExamples: 0 }) < 3000 && size({}) > size({ maxExamples: 0 }));
});
