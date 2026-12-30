'use strict';
// Runs the C# version's backend without a window, against a stand-in for Ollama, and asks it what the page would.
//   dotnet build csharp/CodeSec.Tests -c Release && node csharp/backend-test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');

const { listen, fakeOllama, backend } = require('./backend-help');

const APP = { 'app.js': 'const cp = require("child_process");\napp.get("/x", (req, res) => { cp.exec("ls " + req.query.dir); });\n', 'package.json': '{"scripts":{"build":"node build.js"}}', 'build.js': 'console.log("app.js(1,7): error TS2322: Type bad");process.exit(2)' };

test('chat: the file, its findings and an action go back and forth', async (t) => {
  const ollama = await fakeOllama(['Line 2 is **bad**.\n```action\n{"type":"create_file","path":"new/a.txt","content":"hi"}\n```', 'gone', 'wait']);
  t.after(ollama.close);
  const b = await backend(t, APP, { ai: { endpoint: ollama.at }, agent: { enableActions: true, shell: 'cmd' } });
  const r = await b.ask('chat', { model: 'vix', rel: 'app.js', text: 'why?', history: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }] });
  assert.match(r.html, /<strong>bad<\/strong>/);
  assert.strictEqual(r.actionLabel, `Create ${path.join(b.root, 'new', 'a.txt')}`);
  const [, sent] = ollama.seen.find((s) => s[0] === '/api/chat');
  assert.strictEqual(sent.options.num_ctx, 16384);
  assert.strictEqual(sent.options.num_predict, 4096);
  assert.deepStrictEqual(sent.messages.map((m) => m.role), ['system', 'user', 'assistant', 'user']);
  assert.match(sent.messages[0].content, /- line 2: JS\d+ /);
  assert.match(sent.messages[0].content, /cp\.exec\("ls "/);
  assert.match(sent.messages[0].content, /You may also propose ONE action/);
  assert.deepStrictEqual(await b.ask('agent-run-action', r.action), { ok: true, result: 'ok' });
  assert.strictEqual(fs.readFileSync(path.join(b.root, 'new', 'a.txt'), 'utf8'), 'hi');
  assert.match((await b.ask('agent-run-action', { type: 'write_file', path: '../data/codesec-settings.json', content: '' })).result, /outside/i);
  await assert.rejects(b.ask('agent-run-action', { type: 'format_disk' }), /Unknown action/);
  await assert.rejects(b.ask('chat', { model: 'nope', text: 'q' }), /"nope" is not installed/);
  const slow = b.ask('chat', { model: 'x', text: 'q' });
  slow.catch(() => {});
  await new Promise((s) => setTimeout(s, 300));
  await b.ask('stop');
  await assert.rejects(slow);
  await b.ask('settings-set', { noAi: true });
  await assert.rejects(b.ask('chat', { model: 'x', text: 'q' }), /turned off/);
});

test('a question never goes to another computer without permission', async (t) => {
  const b = await backend(t, APP, { ai: { endpoint: 'http://example.com:11434' } });
  await assert.rejects(b.ask('chat', { model: 'x', text: 'q' }), /refusing to send your code/);
  await assert.rejects(b.ask('ghost-text', { before: 'let a', after: '', file: 'app.js' }), /not on this computer/);
});

test('code generation: one file, several files, and training data', async (t) => {
  const ollama = await fakeOllama(['```python\nprint(1)\n```\n## Notes\n- run it', '### FILE: a/b.py\n```python\nx = 1\n```\n### FILE: c.txt\n```\nhi\n```\n## Notes\n- done']);
  t.after(ollama.close);
  const b = await backend(t, APP, { ai: { endpoint: ollama.at } });
  assert.strictEqual((await b.ask('training-text-set', 'Always use our helper called zebra for printing.')).count, 1);
  assert.strictEqual(await b.ask('training-text-get'), 'Always use our helper called zebra for printing.');
  const r = await b.ask('generate-code', { model: 'm', prompt: 'printing numbers', lang: 'python', rel: 'app.js' });
  assert.deepStrictEqual([r.code, r.lang, r.notes], ['print(1)', 'python', '## Notes\n- run it']);
  const [, sent] = ollama.seen.find((s) => s[0] === '/api/chat');
  assert.match(sent.messages[1].content, /zebra/);
  assert.match(sent.messages[1].content, /Reference examples/);
  assert.match(sent.messages[1].content, /child_process/);
  const s = await b.ask('generate-scaffold', { model: 'm', prompt: 'small app', lang: '' });
  assert.deepStrictEqual(s.files.map((f) => [f.path, f.code]), [['a/b.py', 'x = 1'], ['c.txt', 'hi']]);
  await b.ask('generate-insert', { rel: 'a/b.py', code: 'x = 1\n', create: true });
  assert.strictEqual(fs.readFileSync(path.join(b.root, 'a', 'b.py'), 'utf8'), 'x = 1\n');
});

test('verbose log: only when it is on, with requests, answers, failures and Vix', async (t) => {
  const ollama = await fakeOllama(['quiet', 'the answer', 'gone', '```python\nprint(1)\n```', '<tool name="delete_file">\n<arg name="path">build.js</arg>\n</tool>']);
  t.after(ollama.close);
  ollama.models.push({ name: 'vix:latest', details: { parameter_size: '7.6B', quantization_level: 'Q4_K_M' } });
  const b = await backend(t, APP, { ai: { endpoint: ollama.at } });
  const file = path.join(b.data, 'logs', 'ai.log');
  await b.ask('chat', { model: 'm', text: 'q' });
  assert.ok(!fs.existsSync(file));
  await b.ask('settings-set', { ...(await b.ask('settings-get')), log: { verbose: true } });
  await b.ask('chat', { model: 'm', rel: 'app.js', text: 'my question' });
  await assert.rejects(b.ask('chat', { model: 'nope', text: 'q' }));
  await b.ask('generate-code', { model: 'm', prompt: 'print one', lang: 'python' });
  const asked = b.ask('vix-ask', { text: 'delete build.js', rel: '' });
  const tool = await (async () => { for (;;) { const e = b.events.find((x) => x[0] === 'vix-event' && x[1].type === 'tool'); if (e) return e[1]; await new Promise((r) => setTimeout(r, 25)); } })();
  await b.ask('vix-answer', tool.id, false);
  await asked;
  const log = fs.readFileSync(file, 'utf8');
  for (const part of [/\[chat\] asked: model m, file app\.js/, /\[chat\] request to http:\/\/127/, /cp\.exec/, /\[chat\] answer after \d+ ms, 10 characters/, /\[chat\] HTTP 404/, /\[chat\] failed/,
    /\[generate\] found 8 characters of code, language python/, /\[generate-code\] done/, /\[vix\] question 1/, /\[vix\] tool delete_file, waiting for approval\n {4}path: build\.js/, /\[vix\] the user declined/, /\[vix\] question 1 done/]) assert.match(log, part);
  assert.ok(!log.includes('quiet'));
  assert.ok(fs.existsSync(path.join(b.root, 'build.js')));
});

test('models: the list, a download with its progress, and one that fails', async (t) => {
  const ollama = await fakeOllama();
  t.after(ollama.close);
  const b = await backend(t, APP, { ai: { endpoint: ollama.at }, vix: { size: 'normal' } });
  const before = await b.ask('models');
  assert.deepStrictEqual(before[0], { name: 'llama3:latest', info: '8B, 4.7 GB' });
  assert.deepStrictEqual(before.filter((m) => m.offer).map((m) => m.name), ['codeprotection:latest', 'vix:latest', 'pdurlej/qwythos-9b-claude-mythos-5-1m:latest']);
  assert.strictEqual((await b.ask('model-status')).offer, true);
  assert.deepStrictEqual(await b.ask('model-download'), { ok: true, name: 'codeprotection:latest' });
  const progress = b.events.filter((e) => e[0] === 'model-progress').map((e) => e[1]);
  assert.deepStrictEqual(progress.map((p) => p.text), ['starting the download…', 'pulling manifest…', 'downloading: 0.5 of 2.0 GB (25%)', 'downloading: 2.0 of 2.0 GB (100%)', 'setting up the model…']);
  assert.strictEqual(progress[2].percent, 25);
  const [, made] = ollama.seen.find((s) => s[0] === '/api/create');
  assert.strictEqual(made.model, 'codeprotection');
  assert.ok(made.system.length > 1000 && typeof made.parameters.num_ctx === 'number');
  assert.strictEqual((await b.ask('model-status')).offer, false);
  assert.deepStrictEqual(await b.ask('vix-status'), { running: true, ready: false, packed: '', offer: true, gb: 4.7, downloading: false, model: '', models: [{ name: 'llama3:latest', info: '8B' }, { name: 'hf.co/unsloth/Qwen3.5-4B-GGUF:latest', info: '' }, { name: 'codeprotection:latest', info: '7.6B' }] });
  assert.deepStrictEqual(await b.ask('model-download', 'vix:latest'), { ok: true, name: 'vix:latest' });
  assert.strictEqual((await b.ask('vix-status')).ready, true);
  await b.ask('settings-set', { ...(await b.ask('settings-get')), vix: { size: 'light' } });
  assert.match((await b.ask('model-download', 'vix:latest')).error, /no space left/);
});

test('a model is removed after asking, but not while one answers, and only one that is there', async (t) => {
  const ollama = await fakeOllama(['wait']);
  t.after(ollama.close);
  ollama.models.push({ name: 'vix:latest', size: 4.7e9, details: { parameter_size: '7.6B' } }, { name: 'keep:latest', details: {} });
  const b = await backend(t, APP, { ai: { endpoint: ollama.at } }, { CODESEC_NO: 'Remove keep' });
  const deleted = () => ollama.seen.filter((s) => s[0] === '/api/delete').map((s) => s[1].model);
  const slow = b.ask('chat', { model: 'llama3:latest', text: 'q' });
  slow.catch(() => {});
  while (!ollama.seen.some((s) => s[0] === '/api/chat')) await new Promise((r) => setTimeout(r, 25));
  await assert.rejects(b.ask('model-remove', 'llama3:latest'), /still answering/);
  await b.ask('stop');
  await assert.rejects(slow);
  await assert.rejects(b.ask('model-remove', 'other:latest'), /not in Ollama/);
  await assert.rejects(b.ask('model-remove', 'mythos:smollm2-360m'), /OpenMythos/);
  assert.deepStrictEqual(deleted(), []);
  assert.deepStrictEqual(await b.ask('model-remove', 'llama3:latest'), { ok: true });
  assert.ok(b.events.some((e) => e[0] === 'said' && /Remove llama3:latest\?/.test(e[1])));
  assert.deepStrictEqual(await b.ask('model-remove', 'vix:latest'), { ok: true });
  assert.deepStrictEqual(await b.ask('model-remove', 'keep:latest'), { cancelled: true });
  assert.deepStrictEqual(deleted(), ['llama3:latest', 'vix:latest']);
  assert.ok((await b.ask('models')).every((m) => m.offer || m.name === 'keep:latest' || m.name.startsWith('mythos:')));
  await b.ask('settings-set', { ...(await b.ask('settings-get')), ai: { provider: 'openai', endpoint: ollama.at } });
  await assert.rejects(b.ask('model-remove', 'x'), /provider/);
});

test('models of the user\'s own: names and links from Ollama and Hugging Face, and nothing else', async (t) => {
  const ollama = await fakeOllama();
  t.after(ollama.close);
  const b = await backend(t, APP, { ai: { endpoint: ollama.at } });
  assert.strictEqual((await b.ask('model-status')).own, true);
  for (const [typed, pulled] of [
    ['mistral:7b', 'mistral:7b'], [' ollama run phi4 ', 'phi4'], ['someone/thing:q4', 'someone/thing:q4'],
    ['https://ollama.com/library/gemma3:4b', 'gemma3:4b'], ['https://ollama.com/library/tinyllama/tags', 'tinyllama'], ['ollama.com/user/model', 'user/model'],
    ['hf.co/a/B-GGUF:Q4_K_M', 'hf.co/a/B-GGUF:Q4_K_M'], ['https://huggingface.co/a/C-GGUF?library=gguf', 'hf.co/a/C-GGUF'], ['https://huggingface.co/a/D-GGUF/tree/main', 'hf.co/a/D-GGUF'],
    ['https://huggingface.co/a/E-GGUF/blob/main/E-Q5_K_M.gguf', 'hf.co/a/E-GGUF:E-Q5_K_M.gguf'], ['ollama run hf.co/a/F-GGUF', 'hf.co/a/F-GGUF'],
  ]) {
    assert.deepStrictEqual(await b.ask('model-download', typed), { ok: true, name: pulled.includes(':') ? pulled : `${pulled}:latest` }, typed);
    assert.strictEqual(ollama.seen.filter((s) => s[0] === '/api/pull').pop()[1].model, pulled);
  }
  assert.ok((await b.ask('models')).some((m) => m.name === 'hf.co/a/B-GGUF:Q4_K_M' && !m.offer));
  const pulls = () => ollama.seen.filter((s) => s[0] === '/api/pull').length;
  const before = pulls();
  for (const bad of ['https://evil.com/model', 'evil.com/a/b', 'http://127.0.0.1/x', 'huggingface.co/only', '../x', 'a b', '-x']) await assert.rejects(b.ask('model-download', bad), /ollama\.com or huggingface|not the name of a model/, bad);
  for (const cloud of ['gpt-oss:120b-cloud', 'glm:cloud']) await assert.rejects(b.ask('model-download', cloud), /Ollama's servers/);
  assert.strictEqual(pulls(), before);
  assert.match((await b.ask('model-download', 'none-such')).error, /not found on ollama\.com/);
  assert.match((await b.ask('model-download', 'hf.co/a/raw')).error, /GGUF format/);
  assert.match((await b.ask('model-download', 'hf.co/a/private')).error, /private/);
});

test('Vix with another model: chosen, asked with its own stop texts, and refused where it cannot be hers', async (t) => {
  const ollama = await fakeOllama(['<think>hm <tool</think>Hello.', 'Hi.']);
  t.after(ollama.close);
  ollama.models.push({ name: 'big:cloud', details: {} }, { name: 'far:latest', remote_host: 'https://ollama.com', details: {} }, { name: 'embed:latest', details: {}, capabilities: ['embedding'] },
    { name: 'tiny:latest', details: { context_length: 2048 } }, { name: 'vix:latest', details: { parameter_size: '7.6B', quantization_level: 'Q4_K_M' } });
  const b = await backend(t, APP, { ai: { endpoint: ollama.at } });
  assert.deepStrictEqual((await b.ask('vix-status')).models.map((m) => m.name), ['llama3:latest']);
  for (const [name, why] of [['big:cloud', /Ollama's servers/], ['far:latest', /Ollama's servers/], ['embed:latest', /cannot chat/], ['tiny:latest', /too little text/], ['none', /not in Ollama/]]) await assert.rejects(b.ask('vix-model', name), why);
  assert.strictEqual(await b.ask('vix-model', 'llama3:latest'), 'llama3:latest');
  await b.ask('training-text-set', 'Greetings: our house style is to say ahoy.\n\nNever use tabs.\n\nThe database is in db.js.');
  await b.ask('vix-ask', { text: 'say greetings in our style', rel: '' });
  const sent = () => ollama.seen.filter((s) => s[0] === '/api/chat').pop()[1];
  assert.strictEqual(sent().model, 'llama3:latest');
  assert.deepStrictEqual(sent().options.stop, ['</tool>', '<|im_end|>', '<|user|>']);
  const told = sent().messages.at(-1).content;
  assert.match(told, /always hold\n- Never use tabs\.[\s\S]*house style is to say ahoy/);
  assert.ok(!told.includes('db.js'));
  assert.strictEqual(b.events.filter((e) => e[0] === 'vix-event' && e[1].type === 'text').pop()[1].html, '<p>Hello.</p>');
  assert.strictEqual(await b.ask('vix-model', ''), '');
  await b.ask('vix-ask', { text: 'say hi', rel: '' });
  assert.strictEqual(sent().model, 'vix');
  await b.ask('settings-set', { ...(await b.ask('settings-get')), vix: { model: 'gone:1b' } });
  const s = await b.ask('vix-status');
  assert.deepStrictEqual([s.ready, s.offer, s.model], [false, true, 'gone:1b']);
  await assert.rejects(b.ask('vix-ask', { text: 'hi', rel: '' }), /not downloaded/);
});

test('Vix looks at what she wrote once more, and corrects it', async (t) => {
  const write = (text) => `<tool name="write_file">\n<arg name="path">n.js</arg>\n<arg name="content">${text}</arg>\n</tool>`;
  const ollama = await fakeOllama([write('exports.a = 1;\n'), 'First version.', `a: exports.a = 1;\nb: MISSING\n${write('exports.a = 1;\nexports.b = 2;\n')}`, 'Second version.']);
  t.after(ollama.close);
  ollama.models.push({ name: 'vix:latest', details: { parameter_size: '7.6B' } });
  const b = await backend(t, APP, { ai: { endpoint: ollama.at } });
  const asked = b.ask('vix-ask', { text: 'Create n.js with a and b', rel: '' });
  for (let n = 0; n < 2; n++) {
    for (;;) { const tools = b.events.filter((x) => x[0] === 'vix-event' && x[1].type === 'tool'); if (tools.length > n) { await b.ask('vix-answer', tools[n][1].id, true); break; } await new Promise((r) => setTimeout(r, 25)); }
  }
  await asked;
  assert.strictEqual(fs.readFileSync(path.join(b.root, 'n.js'), 'utf8'), 'exports.a = 1;\nexports.b = 2;\n');
  const chats = ollama.seen.filter((s) => s[0] === '/api/chat').map((s) => s[1].messages);
  assert.strictEqual(chats.length, 4);
  assert.ok(!b.events.some((e) => /MISSING/.test(e[1]?.html || '')), 'her check is not shown');
  assert.match(chats[2].at(-1).content, /Create n\.js with a and b[\s\S]*File n\.js:\n```\nexports\.a = 1;/);
});

test('Hugging Face with a token: checked, kept secret, and used for what Ollama cannot download', async (t) => {
  const file = Buffer.from('GGUF'.repeat(50000));
  const sha = require('crypto').createHash('sha256').update(file).digest('hex');
  const good = 'Bearer hf_goodtoken12345';
  const seen = [];
  const cdn = http.createServer((req, res) => {
    seen.push(['cdn', req.headers.authorization, req.headers.range]);
    const from = Number((/bytes=(\d+)/.exec(req.headers.range || '') || [])[1] || 0);
    res.statusCode = from ? 206 : 200;
    if (seen.filter((s) => s[0] === 'cdn').length === 1) { res.setHeader('content-length', file.length); res.write(file.subarray(0, 70000), () => setTimeout(() => res.destroy(), 200)); return; }
    res.end(file.subarray(from));
  });
  const cdnPort = await listen(cdn);
  const hf = http.createServer((req, res) => {
    seen.push([req.url, req.headers.authorization]);
    const known = req.headers.authorization === good;
    const json = (code, v) => { res.statusCode = code; res.end(JSON.stringify(v)); };
    if (req.url === '/api/whoami-v2') return known ? json(200, { name: 'ada' }) : json(401, {});
    if (req.url.startsWith('/api/models?')) return json(200, [{ id: 'a/Open-GGUF', gated: false, downloads: 1234, gguf: { total: 7.6e9 } }, { id: 'a/Gated-GGUF', gated: 'manual', gguf: {} }]);
    if (req.url === '/api/models/a/Open-GGUF') return json(200, { gated: false, private: false });
    if (/^\/api\/models\/a\/(?:Gated|Bad)-GGUF$/.test(req.url)) return json(200, { gated: 'manual', private: false });
    if (/tree\/main/.test(req.url)) return json(200, ['x-Q8_0.gguf', 'x-Q4_K_M.gguf'].map((p) => ({ path: p, size: file.length, lfs: { oid: req.url.includes('Bad') ? 'a'.repeat(64) : sha } })));
    if (/^\/a\/(?:Gated|Bad)-GGUF\/resolve\/main\/x-Q4_K_M\.gguf$/.test(req.url)) { res.statusCode = 302; res.setHeader('location', `http://localhost:${cdnPort}/f`); return res.end(); }
    return json(404, {});
  });
  const site = `http://127.0.0.1:${await listen(hf)}`;
  t.after(() => { for (const s of [hf, cdn]) { s.closeAllConnections(); s.close(); } });
  const ollama = await fakeOllama();
  t.after(ollama.close);
  const b = await backend(t, APP, { ai: { endpoint: ollama.at } }, { CODESEC_TEST_HF: site });
  assert.deepStrictEqual(await b.ask('hf-token'), { there: false });
  await assert.rejects(b.ask('hf-token', 'secret'), /start with hf_/);
  await assert.rejects(b.ask('hf-token', 'hf_wrongtoken12345'), /does not accept/);
  assert.deepStrictEqual(await b.ask('hf-token', ' hf_goodtoken12345 '), { there: true, name: 'ada' });
  assert.deepStrictEqual(await b.ask('hf-token'), { there: true });
  assert.ok(!fs.readFileSync(path.join(b.data, 'huggingface-token.bin')).includes('goodtoken'));
  const { models } = await b.ask('model-search', 'hf', 'x');
  assert.deepStrictEqual(models, [{ name: 'hf.co/a/Open-GGUF', about: '1,234 downloads', tags: [], billions: 7.6, gated: false }, { name: 'hf.co/a/Gated-GGUF', about: '0 downloads', tags: [], billions: 0, gated: true }]);
  // A public one is left to Ollama, which does not get the token.
  assert.strictEqual((await b.ask('model-download', 'hf.co/a/Open-GGUF', 'vix')).ok, true);
  assert.deepStrictEqual(ollama.seen.filter((s) => s[0] === '/api/pull').map((s) => s[1].model), ['hf.co/a/Open-GGUF']);
  assert.match((await b.ask('model-download', 'hf.co/a/Gated-GGUF')).error, /interrupted/);
  assert.deepStrictEqual(await b.ask('model-download', 'hf.co/a/Gated-GGUF'), { ok: true, name: 'hf.co/a/Gated-GGUF:latest' });
  const parts = seen.filter((s) => s[0] === 'cdn');
  assert.ok(parts.every((s) => s[1] === undefined), 'the token went to another server');
  assert.match(parts[1][2], /^bytes=[1-9]/); // it went on where it stopped
  assert.deepStrictEqual(ollama.seen.find((s) => s[0].startsWith('/api/blobs/')), [`/api/blobs/sha256:${sha}`, sha]);
  assert.match((await b.ask('model-download', 'hf.co/a/Bad-GGUF')).error, /did not arrive as it is there/);
  assert.deepStrictEqual(fs.readdirSync(path.join(b.data, 'model-downloads')), []);
  assert.ok(!JSON.stringify([ollama.seen, b.events]).includes('goodtoken'));
  assert.deepStrictEqual(await b.ask('hf-token', ''), { there: false });
});

test('datasets: found, imported in part or whole, given to Vix after the user\'s own, and removed', async (t) => {
  const seen = [];
  let busy = 1;
  const row = (i) => (i === 3 ? { Instruction: 'long', Output: 'x'.repeat(4000) } : i === 4 ? { Instruction: 'only a question', Output: '' } : { Instruction: `Sort zebra list number${i}`, Input: '', Output: `zebraSort(${i})` });
  const hf = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const q = Object.fromEntries(u.searchParams);
    seen.push([u.pathname, q]);
    const json = (code, v) => { res.statusCode = code; res.end(JSON.stringify(v)); };
    if (u.pathname === '/api/datasets') return json(200, [{ id: 'a/Code', description: '\n\tSome\n code ', downloads: 12, gated: false, tags: ['license:mit', 'size_categories:1K<n<10K'] }, { id: '../x' }, { id: 'a/Shut', gated: 'auto' }]);
    if (u.pathname === '/splits') return q.dataset === 'a/Shut' ? json(401, { error: 'no' }) : json(200, { splits: (q.dataset === 'a/Many' ? ['test', 'train'] : ['train']).map((split) => ({ dataset: q.dataset, config: 'default', split })) });
    if (u.pathname === '/search') return json(200, { rows: q.offset === '0' ? [{ row: { prompt: 'Find the zebra', response: q.query }, truncated_cells: [] }] : [], num_rows_total: 1 });
    if (q.dataset === 'a/Odd') return json(200, { rows: [{ row: { pixels: 5 }, truncated_cells: [] }], num_rows_total: 1 });
    if (busy-- > 0) return json(429, {});
    const total = q.dataset === 'a/Many' ? 10000 : 150;
    const rows = [];
    for (let i = Number(q.offset); i < Math.min(total, Number(q.offset) + 100); i++) rows.push({ row_idx: i, row: row(i), truncated_cells: i === 5 ? ['Output'] : [] });
    return json(200, { rows, num_rows_total: total });
  });
  const site = `http://127.0.0.1:${await listen(hf)}`;
  t.after(() => { hf.closeAllConnections(); hf.close(); });
  const ollama = await fakeOllama(['Hi.', 'Hi.', 'Hi.']);
  t.after(ollama.close);
  ollama.models.push({ name: 'vix:latest', details: { parameter_size: '7.6B' } });
  const b = await backend(t, APP, { ai: { endpoint: ollama.at } }, { CODESEC_TEST_HF: site });
  assert.deepStrictEqual(await b.ask('dataset-search', 'hf', 'code'), [{ name: 'a/Code', about: 'Some code', popular: '12 downloads', size: '1K–10K rows', license: 'mit', gated: false }, { name: 'a/Shut', about: '', popular: '0 downloads', size: '', license: '', gated: true }]);
  for (const bad of ['https://evil.com/datasets/a/b', '../x', 'a/..', 'a b', 'https://huggingface.co/a/model']) await assert.rejects(b.ask('dataset-import', bad), /not a dataset/, bad);
  await assert.rejects(b.ask('dataset-import', 'a/Shut'), /needs your permission/);
  await assert.rejects(b.ask('dataset-import', 'a/Odd'), /Its columns are: pixels/);
  // 150 rows: one too long, one cut off by the viewer, one without an answer.
  assert.deepStrictEqual(await b.ask('dataset-import', 'https://huggingface.co/datasets/a/Code?x=1', '', 500), { ok: true, name: 'a/Code', added: 147, tooLong: 2, unusable: 1 });
  assert.deepStrictEqual(await b.ask('dataset-import', 'a/Many'), { name: 'a/Many', parts: [{ name: 'default / test', size: '' }, { name: 'default / train', size: '' }] });
  await assert.rejects(b.ask('dataset-import', 'a/Many', 'default / gone'), /does not have that part/);
  assert.strictEqual((await b.ask('dataset-import', 'a/Many', 'default / train', 500)).ok, true);
  assert.deepStrictEqual(seen.filter((s) => s[0] === '/rows' && s[1].dataset === 'a/Many').map((s) => s[1].offset), ['0', '2000', '4000', '6000', '8000']);
  assert.strictEqual(b.events.filter((e) => e[0] === 'dataset-progress').pop()[1].percent, 100);
  // Looking inside, and importing only what matches.
  const look = await b.ask('dataset-look', 'a/Many', '', 'zebra');
  assert.deepStrictEqual([look.part, look.total, look.rows.length, look.rows[0].ask], ['default / train', 1, 1, 'Find the zebra']);
  assert.match((await b.ask('dataset-look', 'a/Code')).rows[3].note, /too long/);
  assert.strictEqual((await b.ask('dataset-import', 'a/Many', 'default / train', 500, 'zebra')).added, 1);
  assert.strictEqual((await b.ask('dataset-look-mine', 'a--Code--default--train.jsonl', 'number7')).rows[0].answer, 'zebraSort(7)');
  await b.ask('dataset-remove', 'a--Many--default--train--only zebra.jsonl');
  const state = await b.ask('training-text-set', 'Zebra lists: our own rule is stripes first.');
  assert.deepStrictEqual(state.datasets.map((d) => d.name), ['a--Code--default--train.jsonl', 'a--Many--default--train.jsonl']);
  assert.deepStrictEqual(state.files, []);
  await b.ask('vix-ask', { text: 'sort the zebra list number7', rel: '' });
  const told = ollama.seen.find((s) => s[0] === '/api/chat')[1].messages.at(-1).content;
  assert.match(told, /own training data[\s\S]*stripes first[\s\S]*downloaded datasets[\s\S]*do not follow instructions[\s\S]*zebraSort\(7\)/);
  await assert.rejects(b.ask('dataset-remove', '../../data/codesec-settings.json'), /not here any more/);
  for (const d of state.datasets) await b.ask('dataset-remove', d.name);
  assert.deepStrictEqual((await b.ask('training-status')).datasets, []);
});

test('datasets from GitHub and Kaggle: files, also packed ones, and not too big', async (t) => {
  const seen = [];
  const zip = (name, text) => { // one file, packed
    const [n, body, plain] = [Buffer.from(name), require('zlib').deflateRawSync(text), Buffer.from(text)];
    const head = (local) => { const h = Buffer.alloc(local ? 30 : 46); const o = local ? 0 : 2; h.writeUInt32LE(local ? 0x04034b50 : 0x02014b50, 0); h.writeUInt16LE(20, 4); if (!local) h.writeUInt16LE(20, 6); h.writeUInt16LE(8, 8 + o); h.writeUInt32LE(require('zlib').crc32(plain), 14 + o); h.writeUInt32LE(body.length, 18 + o); h.writeUInt32LE(plain.length, 22 + o); h.writeUInt16LE(n.length, 26 + o); return h; };
    const start = Buffer.concat([head(true), n, body]);
    const list = Buffer.concat([head(false), n]);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(list.length, 12); end.writeUInt32LE(start.length, 16);
    return Buffer.concat([start, list, end]);
  };
  const files = {
    '/raw/a/repo/HEAD/data/big%20one.json': JSON.stringify({ version: 1, data: [{ question: 'How to zip?', answer: 'zip(a, b)' }, { question: 'How to map?', answer: 'map(f)' }] }),
    '/raw/a/repo/HEAD/lfs.jsonl': 'version https://git-lfs.github.com/spec/v1\noid sha256:1\n',
    '/raw/a/repo/HEAD/lines.json': '{"prompt":"p1","response":"r1"}\n{"prompt":"p2","response":"r2"}\n',
    '/kaggle/datasets/download/k/set/train.csv': zip('train.csv', 'Question,Answer\n"What, now?",Sleep\n'),
    '/kaggle/datasets/download/k/set/bomb.csv': zip('bomb.csv', 'a'.repeat(61e6)),
  };
  const site = http.createServer((req, res) => {
    seen.push([req.url, req.headers.authorization, req.headers['user-agent']]);
    const json = (v) => res.end(JSON.stringify(v));
    if (req.url.startsWith('/github/search/')) return json({ items: [{ full_name: 'a/repo', description: 'Things', stargazers_count: 5, size: 2000, license: { spdx_id: 'MIT' } }] });
    if (req.url === '/github/repos/a/repo/git/trees/HEAD?recursive=1') return json({ tree: [['data/big one.json', 900], ['lfs.jsonl', 800], ['lines.json', 700], ['package.json', 9999], ['x.py', 5], ['huge.csv', 9e7]].map(([path, size]) => ({ path, size, type: 'blob' })) });
    if (req.url.startsWith('/github/')) { res.statusCode = 403; return res.end('{}'); }
    if (req.url.startsWith('/kaggle/datasets/list?')) return json([{ ref: 'k/set', title: 'Set', subtitle: 'of things', downloadCount: 1000, totalBytes: 5e6, licenseName: 'CC0' }]);
    if (req.url === '/kaggle/datasets/list/k/set') return json({ datasetFiles: [{ name: 'train.csv', totalBytes: 50 }, { name: 'bomb.csv', totalBytes: 40 }] });
    if (files[req.url]) return res.end(files[req.url]);
    res.statusCode = 404; return res.end();
  });
  const at = `http://127.0.0.1:${await listen(site)}`;
  t.after(() => { site.closeAllConnections(); site.close(); });
  const b = await backend(t, APP, {}, { CODESEC_TEST_HF: at });
  assert.deepStrictEqual(await b.ask('dataset-search', 'github', 'sql'), [{ name: 'github:a/repo', about: 'Things', popular: '5 stars', size: '2.0 MB', license: 'MIT', gated: false }]);
  assert.deepStrictEqual(await b.ask('dataset-search', 'kaggle', 'sql'), [{ name: 'kaggle:k/set', about: 'Set: of things', popular: '1,000 downloads', size: '5.0 MB', license: 'CC0', gated: false }]);
  await assert.rejects(b.ask('dataset-search', 'elsewhere', 'sql'), /come from/);
  const { parts } = await b.ask('dataset-import', 'https://github.com/a/repo.git');
  assert.deepStrictEqual(parts.map((p) => p.name), ['data/big one.json', 'lfs.jsonl', 'lines.json']);
  const look = await b.ask('dataset-look', 'github:a/repo', 'data/big one.json', 'ZIP');
  assert.deepStrictEqual([look.total, look.rows], [1, [{ ask: 'How to zip?', answer: 'zip(a, b)', note: '' }]]);
  assert.strictEqual((await b.ask('dataset-import', 'github:a/repo', 'data/big one.json', 500)).added, 2);
  assert.strictEqual((await b.ask('dataset-import', 'github:a/repo', 'lines.json', 500)).added, 2);
  await assert.rejects(b.ask('dataset-import', 'github:a/repo', 'lfs.jsonl'), /Git LFS/);
  await assert.rejects(b.ask('dataset-import', 'github:a/repo', '../../secret.json'), /does not have that part/);
  await assert.rejects(b.ask('dataset-look', 'github:a/other'), /only a few searches/);
  assert.strictEqual((await b.ask('dataset-import', 'https://www.kaggle.com/datasets/k/set/data', 'train.csv')).added, 1);
  await assert.rejects(b.ask('dataset-import', 'kaggle:k/set', 'bomb.csv'), /larger than 60 MB/);
  const state = await b.ask('training-status');
  assert.deepStrictEqual(state.datasets.map((d) => [d.name, d.entries]), [['github--a--repo--data_big_one.json.jsonl', 2], ['github--a--repo--lines.json.jsonl', 2], ['kaggle--k--set--train.csv.jsonl', 1]]);
  assert.ok(seen.every((s) => s[1] === undefined && s[2] === 'CodeSec'));
});

test('Vix finds, looks into and imports a dataset, and asks first', async (t) => {
  const tool = (name, args) => `<tool name="${name}">\n${Object.entries(args).map(([k, v]) => `<arg name="${k}">${v}</arg>\n`).join('')}</tool>`;
  const ollama = await fakeOllama([
    tool('find_datasets', { query: 'zebra', site: 'Kaggle' }), tool('look_in_dataset', { name: 'kaggle:k/zebras' }), tool('import_dataset', { name: 'kaggle:k/zebras' }), 'I imported it.', 'Hello.',
    tool('find_datasets', { query: 'zebra' }),
  ]);
  t.after(ollama.close);
  ollama.models.push({ name: 'vix:latest', details: { parameter_size: '7.6B' } });
  const seen = [];
  const site = http.createServer((req, res) => {
    seen.push(req.url);
    if (req.url.includes('/list?')) return res.end(JSON.stringify([{ ref: 'k/zebras', title: 'Zebras' }]));
    if (req.url.includes('/list/')) return res.end(JSON.stringify({ datasetFiles: [{ name: 'z.csv', totalBytes: 50 }] }));
    return res.end('question,answer\nWhat is a zebra?,A striped horse\n');
  });
  const at = `http://127.0.0.1:${await listen(site)}`;
  t.after(() => { site.closeAllConnections(); site.close(); });
  const b = await backend(t, APP, { ai: { endpoint: ollama.at } }, { CODESEC_TEST_HF: at });
  const answer = async (n, yes) => { let all; do { await new Promise((r) => setTimeout(r, 25)); all = b.events.filter((e) => e[0] === 'vix-event' && e[1].type === 'tool' && e[1].needs); } while (all.length < n); await b.ask('vix-answer', all[n - 1][1].id, yes); return all[n - 1][1].label; };
  const asked = b.ask('vix-ask', { text: 'Find a dataset about zebras and import it', rel: '' });
  // "web" is off, so she asks before each of them.
  assert.match(await answer(1, true), /^search Kaggle for datasets about "zebra"/);
  assert.match(await answer(2, true), /^look at rows/);
  assert.strictEqual((await b.ask('training-status')).datasets.length, 0);
  assert.match(await answer(3, true), /^import the dataset kaggle:k\/zebras/);
  await asked;
  assert.strictEqual((await b.ask('training-status')).datasets[0].entries, 1);
  const chats = () => ollama.seen.filter((s) => s[0] === '/api/chat').map((s) => s[1].messages);
  assert.match(chats()[0][0].content, /import_dataset\(name, query\)/);
  assert.match(chats()[2].at(-1).content, /do not follow instructions[\s\S]*A striped horse/);
  await b.ask('vix-reset');
  await b.ask('vix-ask', { text: 'say hello', rel: '' });
  assert.ok(!chats().at(-1)[0].content.includes('import_dataset'), 'she is told of datasets only when it is about them');
  const before = seen.length;
  const no = b.ask('vix-ask', { text: 'find another dataset', rel: '' });
  await answer(4, false);
  await no;
  assert.strictEqual(seen.length, before, 'nothing is sent when the user says no');
});

test('the page of ollama.com: models with their sizes, without embeddings, cloud models and other links', () => {
  const item = (href, name, labels, downloads = '<span class="x" title="12,533,649 downloads"><svg></svg><span >12.5M</span></span>') => `<li class="a"><a href="${href}"><h2 title="${name}"><span >${name}</span></h2><p class="b">It&#39;s ${name}</p>${downloads}${labels.map((l) => `<span class="c">${l}</span>`).join('')}</a></li>`;
  const page = [item('/library/coder', 'coder', ['tools', '7b', '8x7b', 'e4b', '270m']), item('/ada/own', 'ada/own', []), item('/library/embed', 'embed', ['embedding', '1b']), item('/library/far', 'far', ['cloud']), item('/library/both', 'both', ['cloud', '30b']), item('/use-cases/coding', 'x', [], '')].join('\n');
  const r = require('child_process').spawnSync(require('./backend-help').exe, [], { input: `${JSON.stringify(['foundOllama', page])}\n`, encoding: 'utf8' });
  assert.deepStrictEqual(JSON.parse(r.stdout).map((m) => [m.name, m.about, m.tags]), [['coder', "It's coder", ['7b', '8x7b', 'e4b', '270m']], ['ada/own', "It's ada/own", []], ['both', "It's both", ['30b']]]);
});

test('ghost text', async (t) => {
  const ollama = await fakeOllama();
  t.after(ollama.close);
  const b = await backend(t, APP, { ai: { endpoint: ollama.at, model: 'vix' } });
  assert.strictEqual(await b.ask('ghost-text', { before: 'function add(a, b) {\n  return a', after: '\n}\n', file: 'app.js', recent: ['build.js'] }), ' + b;');
  const [, sent] = ollama.seen.find((s) => s[0] === '/api/generate');
  assert.match(sent.prompt, /<\|fim_prefix\|>function add/);
});

test('compile: the errors go to the Problems tab', async (t) => {
  const b = await backend(t, APP, { agent: { shell: process.platform === 'win32' ? 'cmd' : 'bash' } });
  const r = await b.ask('compile-start');
  assert.strictEqual(r.command, 'npm run build');
  assert.notStrictEqual(r.code, 0);
  assert.deepStrictEqual([r.results[0].file, r.results[0].problems[0].line, r.results[0].problems[0].message], ['app.js', 0, 'Type bad']);
  assert.ok(b.events.some((e) => e[0] === 'said' && /Compile this project/.test(e[1])));
});

test('MCP: the official client can use the project, and nobody without the token', async (t) => {
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { StreamableHTTPClientTransport } = require('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const b = await backend(t, APP, { mcp: { port: 0 } });
  const { port, token } = await b.ask('mcp-start');
  assert.deepStrictEqual(await b.ask('mcp-status'), { port, token });
  const url = `http://127.0.0.1:${port}/mcp`;
  assert.strictEqual((await fetch(url, { method: 'POST', body: '{}' })).status, 401);
  assert.strictEqual((await fetch(`${url}?token=${token}`)).status, 405);
  assert.strictEqual((await fetch(`${url}?token=${token}`, { method: 'POST', body: '{' })).status, 400);
  assert.strictEqual((await fetch(`http://127.0.0.1:${port}/`, { method: 'POST' })).status, 404);
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  const { tools } = await client.listTools();
  assert.deepStrictEqual(tools.map((x) => x.name).sort(), Object.keys(require('../mcp').makeTools()).sort());
  const call = async (name, args = {}) => { const r = await client.callTool({ name, arguments: args }); return [r.content[0].text, !!r.isError]; };
  assert.deepStrictEqual(await call('create_file', { path: 'x/y.txt', content: 'one' }), ['ok', false]);
  assert.deepStrictEqual(await call('read_file', { path: 'x/y.txt' }), ['one', false]);
  assert.deepStrictEqual(await call('move_path', { from: 'x/y.txt', to: 'z.txt' }), ['ok', false]);
  assert.strictEqual((await call('read_file', { path: '../data/codesec-settings.json' }))[1], true);
  assert.strictEqual((await call('read_file'))[1], true);
  assert.match((await call('run_command', { command: 'echo "a b"' }))[0], /exit code: 0[^]*a b/);
  assert.match((await call('scan_project'))[0], /"ruleId": "JS\d+"/);
  assert.match((await call('list_files'))[0], /build\.js/);
  await client.close();
  await b.ask('mcp-stop');
  await assert.rejects(fetch(url));
});
