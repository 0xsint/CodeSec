'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { complete, clean, around, requestFor, pick, finished } = require('../ghost');
const { related, focusOf } = require('../ghost-context');

const at = (text) => { const [before, after] = text.split('|'); return { before, after, space: /[ \t]*$/.exec(before)[0] }; };

test('ghost text fits the place of the cursor', () => {
  assert.equal(clean('    if n:\n        return 1\n    return 0', at('def f(n):\n    |\n')), 'if n:\n        return 1\n    return 0');
  assert.equal(clean('\n    res.end();\n    x();', at('f(() => {\n  |\n});')), 'res.end();\n  x();', 'indented as far as the cursor is');
  assert.equal(clean(' b;', at('return a + |\n')), 'b;');
  assert.equal(clean('\n    return 1;\n}', at('function f() {|\n')), '\n    return 1;\n}');
  assert.equal(clean('\n+ b;', at('  return a|\n}')), '', 'no line break in a half-written line');
});
test('ghost text does not repeat what is there', () => {
  assert.equal(clean('x();\n});\nmore();', at('f(() => {\n|\n});\n')), 'x();');
  assert.equal(clean('id = 1;\nSELECT 2', at('SELECT a FROM b WHERE |;\n')), 'id = 1');
  assert.equal(clean('- ham\n- ham\n- ham', at('list\n|')), '- ham');
  assert.equal(clean('a\n\nb', at('x\n|')), 'a');
  assert.equal(clean('   \n ', at('x\n|')), '');
  assert.equal(clean(Array.from({ length: 30 }, (_, i) => `l${i}`).join('\n'), at('x\n|')).split('\n').length, 8);
});
test('ghost text leaves out what the model only added', () => {
  assert.equal(clean("').on('data', read); // it reads", at("x.setEncoding('utf8|\n")), "').on('data', read);");
  assert.equal(clean('get("http://a"); // TODO', at('x.|\n')), 'get("http://a");');
  assert.equal(clean(' the rest // of it', at('// say|\n')), ' the rest // of it', 'in a comment');
  assert.equal(clean('a, b);', at('f(|)\n')), 'a, b', 'the bracket is there already');
  assert.equal(clean('g(")"), b);', at('f(|);\n')), 'g(")"), b');
  assert.equal(clean(' b;\n  more();', at('  a = |\n')), 'b;', 'the line was finished');
  assert.equal(clean('return a;\n  return b;', at('f() {\n  |\n}')), 'return a;', 'never reached');
  assert.equal(clean('if (a) return b;\n  return c;', at('f() {\n  |\n}')), 'if (a) return b;\n  return c;');
  assert.equal(clean('x();\n}\nfunction g() {', at('f() {\n  |\n}\nrest')), 'x();');
});
test('the model is left alone once it has written enough', () => {
  const p = (text) => at(text);
  assert.ok(finished('b;\n', p('a = |\n')));
  assert.ok(!finished('b', p('a = |\n')));
  assert.ok(!finished('\n  one();\n', p('f(() => {|\n')));
  assert.ok(finished('\n  one();\n\n', p('f(() => {|\n')));
  assert.ok(finished('x\n', p('f(|)\n')));
});
test('an installed model made to fill in code is preferred, unless one was chosen', async () => {
  const has = (endpoint, ...names) => [{ provider: 'ollama', endpoint, model: 'codeprotection:latest' }, { fetchImpl: async () => ({ json: async () => ({ models: names.map((name) => ({ name })) }) }) }];
  assert.equal(await pick(...has('http://a', 'llama3:8b', 'qwen2.5-coder:3b', 'vix-codesec:latest')), 'vix-codesec:latest');
  assert.equal(await pick(...has('http://b', 'llama3:8b', 'qwen2.5-coder:3b')), 'qwen2.5-coder:3b');
  assert.equal(await pick(...has('http://c', 'llama3:8b')), 'codeprotection:latest');
  assert.equal(await pick({ provider: 'ollama', endpoint: 'http://d', model: 'x', ghostModel: 'mine' }), 'mine');
  const during = (endpoint, ...loaded) => pick({ provider: 'ollama', endpoint, model: 'codeprotection:latest', chatting: true }, { fetchImpl: async (url) => ({ json: async () => ({ models: (url.endsWith('/ps') ? loaded : ['vix:latest']).map((name) => ({ name })) }) }) });
  assert.equal(await during('http://e', 'codeprotection:latest'), 'codeprotection:latest', 'chat keeps its place on the graphics card');
  assert.equal(await during('http://f', 'codeprotection:latest', 'vix:latest'), 'vix:latest');
});
test('other files are named in the question, and only go to a model on this computer', async () => {
  const sent = [];
  const fetchImpl = async (_u, o) => { sent.push(JSON.parse(o.body).prompt); return { ok: true, json: async () => ({ response: 'x' }) }; };
  const place = { before: 'a', after: '', file: 'src/a.js', context: async () => [{ path: 'src/b.js', text: 'function b()' }] };
  await complete({ endpoint: '', model: 'vix' }, place, { fetchImpl });
  await complete({ endpoint: 'http://example.com', model: 'vix', allowRemote: true }, place, { fetchImpl });
  assert.match(sent[0], /<\|file_sep\|>src\/b\.js\nfunction b\(\)\n<\|file_sep\|>src\/a\.js\n<\|fim_prefix\|>a/);
  assert.doesNotMatch(sent[1], /function b/);
});
test('where the processor runs the model, it gets less to read', async () => {
  const size = async (size_vram) => {
    let sent = '';
    const fetchImpl = async (u, o) => { if (u.endsWith('/ps')) return Response.json({ models: [{ name: 'vix:latest', size: 5e9, size_vram }] }); sent = JSON.parse(o.body).prompt; return { ok: true, json: async () => ({ response: 'x' }) }; };
    await complete({ endpoint: '', model: 'vix' }, { before: 'let a = 1;\n'.repeat(900), after: '\n', file: 'a.js', context: async () => [{ path: 'b.js', text: 'function b()' }] }, { fetchImpl });
    return sent;
  };
  const [fast, slow] = [await size(5e9), await size(0)];
  assert.ok(fast.length > 3500 && slow.length < 1700, `${fast.length} ${slow.length}`);
  assert.doesNotMatch(slow, /function b/);
});
test('the answer is read as it comes, and errors in it are told', async () => {
  let ended = false;
  const stream = (...parts) => async () => new Response(new ReadableStream({ pull(c) { const p = parts.shift(); if (p) c.enqueue(new TextEncoder().encode(p)); else c.close(); }, cancel() { ended = true; } }));
  const ask = (fetchImpl) => complete({ endpoint: '', model: 'vix' }, { before: 'a = ', after: '\n' }, { fetchImpl: (u, o) => (u.endsWith('/ps') ? Response.json({ models: [] }) : fetchImpl(u, o)) });
  assert.equal(await ask(stream('{"respon', 'se":"b"}\n{"response":";\\n"}\n', '{"response":"c"}\n', '{"response":"d"}\n')), 'b;');
  assert.ok(ended);
  await assert.rejects(ask(stream('{"error":"out of memory"}\n')), /No ghost text: out of memory/);
});
test('the project around a file: what it loads, and nothing outside or excluded', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-ghost-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const put = (name, text) => { fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true }); fs.writeFileSync(path.join(root, name), text); };
  put('src/db.js', '// Finds a user.\nasync function findUser(id, options) {\n  secret();\n}\nmodule.exports = { findUser };\n');
  put('src/gen/out.js', 'function made() {}\n');
  put('util.py', 'def slug(text):\n    return text\n');
  const before = "const db = require('./db');\nconst g = require('./gen/out');\nconst no = require('../../outside');\ndb.";
  const found = related(root, 'src/a.js', { before, after: '' }, (rel) => rel.startsWith('src/gen/'));
  assert.deepEqual(found.map((f) => f.path), ['src/db.js']);
  assert.match(found[0].text, /exports = \{ findUser \}/);
  assert.match(found[0].text, /\/\/ Finds a user\.\nasync function findUser\(id, options\)/);
  assert.doesNotMatch(found[0].text, /secret/);
  assert.match(related(root, 'app/x.py', { before: 'from util import slug\n', after: '' })[0].text, /def slug\(text\)/);
  assert.equal(focusOf('x = git.sta'), 'git');
  assert.equal(focusOf('git.status(ro'), 'git');
});
test('the model gets a bounded part of the file, starting at a steady place', () => {
  const a = around('x'.repeat(9500), 'y'.repeat(5000));
  assert.ok(a.prefix.length <= 4000 && a.prefix.length > 2900);
  assert.equal(a.suffix.length, 1000);
  assert.equal(around('x'.repeat(9600), '').prefix.length, a.prefix.length + 100);
});
test('each kind of model is asked in its own form', () => {
  const parts = { prefix: 'a', suffix: 'b' };
  const ours = requestFor({ provider: 'ollama', endpoint: 'http://h', model: 'vix-codesec:latest' }, parts, 9);
  assert.equal(ours.body.prompt, '<|fim_prefix|>a<|fim_suffix|>b<|fim_middle|>');
  assert.equal(ours.body.raw, true);
  const other = requestFor({ provider: 'ollama', endpoint: 'http://h', model: 'codellama' }, parts, 9);
  assert.deepEqual([other.body.prompt, other.body.suffix, other.body.raw], ['a', 'b', undefined]);
  assert.equal(requestFor({ provider: 'openai', endpoint: 'http://h/v1', model: 'm' }, parts, 9).url, 'http://h/v1/completions');
});
test('code never goes to another computer unless that was allowed', async () => {
  let asked = 0;
  const fetchImpl = async () => { asked++; return { ok: true, json: async () => ({ response: 'x' }) }; };
  await assert.rejects(complete({ endpoint: 'http://example.com' }, { before: 'a', after: '' }, { fetchImpl }), /not on this computer/);
  assert.equal(asked, 0);
  assert.equal(await complete({ endpoint: 'http://example.com', allowRemote: true }, { before: 'a', after: '' }, { fetchImpl }), 'x');
});
test('it says what is missing', async () => {
  const ask = (fetchImpl) => complete({ endpoint: '', model: 'llama3' }, { before: 'a', after: '' }, { fetchImpl });
  await assert.rejects(ask(async () => { throw new Error('fetch failed'); }), /does not answer. Start Ollama/);
  await assert.rejects(ask(async () => ({ ok: false, status: 404, json: async () => ({}) })), /llama3 is not installed/);
  await assert.rejects(ask(async () => ({ ok: false, status: 400, json: async () => ({ error: 'does not support insert' }) })), /cannot fill in text/);
});
