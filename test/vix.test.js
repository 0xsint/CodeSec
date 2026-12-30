'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { createVix, parse, messagesFor, sizeFor, CONTEXT, SIZES } = require('../vix');
const { createWorkspace, replaceOnce, realLines, NEEDS_APPROVAL } = require('../vix-tools');
const { describe } = require('../vix-context');
const { parseModelfile } = require('../model');
const { createServer } = require('../collab');
const { makeStore } = require('../settings');

const HER = { name: 'vix:latest', size: 5e9, size_vram: 5e9, details: { parameter_size: '7.6B', quantization_level: 'Q4_K_M' } };
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** A stand-in for Ollama: `write(messages, n)` says what the model answers to the nth question; null = nothing, for ever. */
async function ollama(t, write, { models = [HER], loaded = [HER] } = {}) {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; }).on('end', () => {
      const ask = body && JSON.parse(body);
      got.push([req.url, ask]);
      if (req.url === '/api/tags') return res.end(JSON.stringify({ models }));
      if (req.url === '/api/ps') return res.end(JSON.stringify({ models: loaded }));
      if (req.url === '/api/generate') { loaded = ask.keep_alive ? models : []; return res.end('{"done":true}'); }
      const answer = write(ask.messages, got.filter((g) => g[0] === '/api/chat').length);
      if (answer === null) return undefined;
      if (answer.error) { res.writeHead(500, { 'content-type': 'application/json' }); return res.end(JSON.stringify(answer)); }
      const { text, reason = 'stop' } = typeof answer === 'string' ? { text: answer } : answer;
      const half = Math.ceil(text.length / 2); // in pieces, as the real one does
      for (const content of [text.slice(0, half), text.slice(half)]) res.write(`${JSON.stringify({ message: { content } })}\n`);
      return res.end(`${JSON.stringify({ message: { content: '' }, done: true, done_reason: reason })}\n`);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const vix = createVix({ endpoint: () => `http://127.0.0.1:${server.address().port}` });
  t.after(() => vix.stop());
  return { vix, got, port: server.address().port, chats: () => got.filter((g) => g[0] === '/api/chat').map((g) => g[1]) };
}
/** Repeats what it was asked, and how many questions the conversation has. */
const echo = (messages) => {
  const mine = messages.filter((m) => m.role === 'user');
  const text = mine[mine.length - 1].content;
  return text === 'hang' ? null : JSON.stringify({ n: mine.length, text });
};
const folder = (t, files = {}) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-vix-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  for (const [name, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), text);
  return dir;
};
const call = (name, input) => `On it.\n<tool name="${name}">\n${Object.entries(input).map(([k, v]) => `<arg name="${k}">${v}</arg>\n`).join('')}`; // Ollama leaves out the end, "</tool>"

test('conversations are kept apart, and can be forgotten', async (t) => {
  const { vix, chats } = await ollama(t, echo);
  const n = async (session) => JSON.parse((await vix.ask({ session, text: 'x' })).text).n;
  assert.deepEqual([await n('a'), await n('a'), await n('b')], [1, 2, 1]);
  vix.forget('a');
  assert.deepEqual([await n('a'), await n('b')], [1, 2]);
  assert.ok(chats().every((c) => c.model === 'vix' && c.options.num_ctx === CONTEXT));
});

test('she asks before she changes or runs anything, and does nothing when refused', async (t) => {
  const root = folder(t);
  const { vix } = await ollama(t, (m) => (/<result>/.test(m[m.length - 1].content) ? 'Done.' : call('write_file', { path: 'sub/a.txt', content: 'hello\n' })));
  for (const allowed of [false, true]) {
    const seen = [];
    const r = await vix.ask({ session: 'a', text: 'make a.txt', root }, { onEvent: (e) => { seen.push(e); if (e.type === 'tool') { assert.equal(e.needs, true); assert.ok(!fs.existsSync(path.join(root, 'sub'))); vix.answer(e.id, allowed); } } });
    assert.equal(fs.existsSync(path.join(root, 'sub/a.txt')), allowed);
    assert.match(r.text, allowed ? /^Done/ : /won't do that/);
    assert.ok(seen.every((e) => e.id) && !seen.some((e) => e.type === 'text' && /<tool/.test(e.text)));
  }
  assert.equal(fs.readFileSync(path.join(root, 'sub/a.txt'), 'utf8'), 'hello\n');
});

test('guests get no tools, whatever the model writes', async (t) => {
  const { vix, chats } = await ollama(t, () => call('list_files', {}));
  const seen = [];
  const r = await vix.ask({ session: 'guest', text: 'list my files', file: { name: 'a.js', text: 'let a' } }, { onEvent: (e) => seen.push(e.type) });
  assert.equal(r.text, 'On it.');
  assert.ok(!seen.includes('tool') && !seen.includes('result'));
  assert.doesNotMatch(chats()[0].messages[0].content, /<tool|write_file/);
  assert.match(chats()[0].messages[1].content, /File a\.js:[\s\S]*let a[\s\S]*My request: list my files/);
});

test('an answer that was cut off writes nothing, and a change that is only shown is asked for once', async (t) => {
  const root = folder(t, { 'a.txt': 'old' });
  const cut = await ollama(t, (_m, n) => (n === 1 ? { text: call('write_file', { path: 'a.txt', content: 'half' }), reason: 'length' } : 'I stop.'));
  await cut.vix.ask({ session: 'a', text: 'change a.txt', root }, { onEvent: (e) => assert.notEqual(e.type, 'tool') });
  assert.equal(fs.readFileSync(path.join(root, 'a.txt'), 'utf8'), 'old');
  const talker = await ollama(t, () => 'I changed it.');
  await talker.vix.ask({ session: 'a', text: 'change a.txt', root });
  assert.equal(talker.chats().length, 2);
  assert.match(talker.chats()[1].messages.pop().content, /Nothing has been changed/);
  await talker.vix.ask({ session: 'b', text: 'what is in a.txt?', root });
  assert.equal(talker.chats().length, 3);
});

test('she can be stopped before the first word, and while she waits for an answer', async (t) => {
  const { vix } = await ollama(t, (m) => (/tool/.test(m[m.length - 1].content) ? call('run_file', { path: 'a.js' }) : null));
  for (const text of ['hang', 'use a tool']) {
    const abort = new AbortController();
    const since = Date.now();
    await vix.ask({ session: text, text, root: os.tmpdir() }, { signal: abort.signal, onEvent: (e) => { if (e.state === 'thinking' && text === 'hang') setTimeout(() => abort.abort(), 50); if (e.type === 'tool') abort.abort(); } });
    assert.ok(Date.now() - since < 2000);
  }
  assert.equal(vix.active(), false);
});

test('problems are explained: no Ollama, no model, or another model with her name', async (t) => {
  const off = createVix({ endpoint: () => 'http://127.0.0.1:1' });
  await assert.rejects(off.ask({ session: 'a', text: 'x' }), /Start Ollama/);
  assert.deepEqual([(await off.status()).running, off.found()], [false, false]);
  await assert.rejects(createVix({ endpoint: () => null }).ask({ session: 'a', text: 'x' }), /allowed in Settings/);
  const old = await ollama(t, echo, { models: [{ ...HER, details: { parameter_size: '3.1B' } }] });
  assert.equal((await old.vix.status()).old, true);
  await assert.rejects(old.vix.ask({ session: 'a', text: 'x' }), /not downloaded yet/);
  assert.equal(old.chats().length, 0);
  const none = await ollama(t, echo, { models: [] });
  await assert.rejects(none.vix.ask({ session: 'a', text: 'x' }), /not downloaded yet/);
  const good = await ollama(t, echo);
  assert.equal((await good.vix.status()).ready && good.vix.found(), true);
});

test('she reads less where the processor does the work', async (t) => {
  const root = folder(t, { 'a.py': 'x = 1  # words to fill the line\n'.repeat(600) });
  const length = async (size_vram) => {
    const { vix, chats } = await ollama(t, () => 'ok', { loaded: [{ ...HER, size_vram }] });
    await vix.ask({ session: 'a', text: 'what is this?', root, path: path.join(root, 'a.py') });
    return chats()[0].messages.pop().content.length;
  };
  const [gpu, partly, cpu] = [await length(5e9), await length(3e9), await length(0)];
  assert.ok(gpu > partly && partly > cpu && cpu < 5000, `${gpu} ${partly} ${cpu}`);
});

test('the same file is sent once, and a long conversation still fits', () => {
  const long = Array.from({ length: 40 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', text: `${i} ${'x'.repeat(1500)}` }));
  const sent = messagesFor('system', long);
  assert.ok(sent.reduce((n, m) => n + m.content.length, 0) < CONTEXT * 3.2);
  assert.equal(sent[1].role, 'user');
  assert.match(sent[sent.length - 1].content, /^39 /);
  const steps = [{ role: 'user', text: 'the task' }, ...Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'user' : 'assistant', result: !!(i % 2), text: 'y'.repeat(1500) }))];
  assert.equal(messagesFor('system', steps)[1].content, 'the task'); // what was asked is never lost
});

test('parse reads a tool call as models write it', () => {
  assert.deepEqual(parse('Hi.'), { text: 'Hi.', call: null });
  assert.deepEqual(parse('Ok\n```xml\n<tool name="edit_file">\n<arg name="path"> a.js </arg>\n<arg name="old_text">a</arg>\n<arg name="new_text">\n  b("</arg>")</arg>\n</tool>\n```'), { text: 'Ok', call: { name: 'edit_file', input: { path: 'a.js', old_text: 'a', new_text: '  b("</arg>")' } } });
  assert.equal(parse('<tool name="write_file"><arg name="path">a</arg><arg name="content">```js\nlet a;\n```</arg>').call.input.content, 'let a;\n');
  assert.equal(parse('<tool>').call.broken, true);
});

test('a call without its last </arg> keeps what she wrote', () => {
  assert.deepEqual(parse('<tool name="write_file">\n<arg name="path">a.py</arg>\n<arg name="content">x = 1\n').call, { name: 'write_file', input: { path: 'a.py', content: 'x = 1\n' } });
});

test('edits: what she repeats is not there twice, and a whole function replaces the old one', () => {
  const js = 'function a(p) {\n  return p;\n}\n\nmodule.exports = { a };\n';
  const twice = 'function a(p) {\n  return p;\n}\n\nfunction b() {\n  return 1;\n}\n\nmodule.exports = { a, b };\n';
  assert.equal(replaceOnce(js, 'function a(p) {', twice).trim(), twice.trim());
  const py = 'class S:\n    def get(self, key):\n        return self.d[key]\n\n    def b(self):\n        pass\n';
  assert.equal(replaceOnce(py, 'return self.d[key]', 'def get(self, key, e=None):\n    return self.d.get(key, e)'), 'class S:\n    def get(self, key, e=None):\n        return self.d.get(key, e)\n\n    def b(self):\n        pass\n');
});

test('a change that breaks a file is refused, and names that nothing defines are reported', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'vixcheck-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const text = 'function a(p) {\n  return p;\n}\n';
  fs.writeFileSync(path.join(root, 'a.js'), text);
  const w = createWorkspace(root, { room: () => 2000 });
  const broken = await w.execute('edit_file', { path: 'a.js', old_text: '  return p;', new_text: '  return p;\n}' });
  assert.ok(broken.error && /syntax error/.test(broken.text));
  assert.equal(fs.readFileSync(path.join(root, 'a.js'), 'utf8'), text);
  const unknown = await w.execute('edit_file', { path: 'a.js', old_text: 'return p;', new_text: 'return p * rate;' });
  assert.match(unknown.text, /"rate" \(line 2\) is used but not defined/);
  assert.equal(w.wrong().length, 1);
  await w.execute('edit_file', { path: 'a.js', old_text: 'function a(p) {', new_text: 'function a(p, rate) {' });
  assert.deepEqual(w.wrong(), []);
  // Only one function of a long file: it is made an edit of that function before the user is asked.
  const long = `${Array.from({ length: 60 }, (_x, i) => `function f${i}(x) {\n  return x + ${i};\n}\n`).join('\n')}`;
  fs.writeFileSync(path.join(root, 'long.js'), long);
  const call = w.prepare({ name: 'write_file', input: { path: 'long.js', content: 'function f7(x) {\n  return x - 7;\n}\n' } });
  assert.deepEqual(call, { name: 'edit_file', input: { path: 'long.js', old_text: 'function f7(x) {\n  return x + 7;\n}', new_text: 'function f7(x) {\n  return x - 7;\n}' } });
  assert.match((await w.execute('run_file', { path: 'nothing.js' })).text, /No such file/);
});

test('edits: exact, or with the spaces of the file, but only in one place', () => {
  assert.equal(replaceOnce('a\nb\n', 'b', '$&'), 'a\n$&\n');
  assert.equal(replaceOnce('if x:\n    a = 1\n    b = 2\n', 'a = 1\nb = 2', 'a = 3\nif a:\n  b = 4'), 'if x:\n    a = 3\n    if a:\n      b = 4\n');
  assert.equal(replaceOnce('def f(x):\n    return x\n', 'return x', 'if x:\n    return 1\nreturn 2'), 'def f(x):\n    if x:\n        return 1\n    return 2\n');
  assert.equal(replaceOnce('if (x) {\n  b\n}\n', 'b\n}', 'c\n}'), 'if (x) {\n  c\n}\n');
  assert.throws(() => replaceOnce('a a', 'a', 'b'), /2 times/);
  assert.throws(() => replaceOnce('a', 'c', 'b'), /not in the file/);
  assert.equal(realLines('import a\\nprint("x\\n")'), 'import a\nprint("x\\n")');
});

test('her tools stay in the project and do not lose code', async (t) => {
  const root = folder(t, { 'crlf.txt': 'one\r\ntwo\r\n', 'big.txt': 'line\n'.repeat(4000), 'a.js': 'function getUsr() {}\nconst getUsrs = 1;\nmodule.exports = 1;\n' });
  fs.mkdirSync(path.join(root, '.git'));
  const work = createWorkspace(root);
  t.after(() => work.stop());
  const does = async (name, input) => { const r = await work.execute(name, input); return `${r.error ? 'x ' : ''}${r.text}`; };
  const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
  for (const p of ['../out.txt', path.join(os.tmpdir(), 'out.txt'), '.git/hooks/x', '.GIT/config']) assert.match(await does('write_file', { path: p, content: 'x' }), /^x Error/, p);
  assert.match(await does('read_file', { path: '../../etc/passwd' }), /^x Error/);
  assert.match(await does('fly', {}), /unknown tool/);
  assert.match(await does('constructor', {}), /unknown tool/);
  assert.match(await does('write_file', { path: 'a' }), /missing argument content/);
  assert.match(await does('edit_file', { path: 'crlf.txt', old_text: 'two', new_text: 'three\nfour' }), /^Edited/);
  assert.equal(read('crlf.txt'), 'one\r\nthree\r\nfour\r\n');
  assert.match(await does('write_file', { path: 'big.txt', content: 'x' }), /would lose the rest/);
  assert.match(await does('write_file', { path: 'a.js', content: 'function a() {}\n// ... rest of the code\n' }), /left out/);
  assert.match(await does('write_file', { path: 'a.js', content: "const x = require('mysql');\n" }), /does not have the package mysql/);
  await does('replace_all', { path: 'a.js', old_text: 'getUsr', new_text: 'getUser' });
  assert.equal(read('a.js'), 'function getUser() {}\nconst getUsrs = 1;\nmodule.exports = 1;\n');
  assert.match(await does('make_sound', { path: 's.wav', sound: 'coin' }), /0\.43 seconds/);
  assert.equal(fs.readFileSync(path.join(root, 's.wav')).toString('latin1', 0, 4), 'RIFF');
});

test('programs: their result, their end, and only the pages they serve', async (t) => {
  const root = folder(t, { 'ok.js': 'console.log("hi")', 'bad.js': 'process.exit(3)', 'web.js': "require('http').createServer((q, r) => r.end('page')).listen(0, '127.0.0.1', function () { console.log(this.address().port); })", 'sleep.js': 'setTimeout(() => {}, 1e6)' });
  const work = createWorkspace(root, { startMs: 1200 });
  t.after(() => work.stop());
  assert.deepEqual(await work.execute('run_file', { path: 'ok.js' }), { text: 'exit code 0\nhi', error: false });
  assert.deepEqual(await work.execute('run_file', { path: 'bad.js' }), { text: 'exit code 3', error: true });
  assert.match((await work.execute('check_url', { url: 'http://localhost:1/' })).text, /start_app first/);
  const port = /Running\n(\d+)/.exec((await work.execute('start_app', { path: 'web.js' })).text)[1];
  assert.equal(work.running(), 1);
  assert.equal((await work.execute('check_url', { url: `http://localhost:${port}/` })).text, 'status 200\npage');
  for (const url of ['https://example.com/', 'http://example.com/', 'file:///etc/passwd', 'http://localhost@example.com/']) assert.match((await work.execute('check_url', { url })).text, /only http:\/\/localhost/);
  work.stop();
  assert.equal(work.running(), 0);
  const abort = new AbortController();
  setTimeout(() => abort.abort(), 300);
  const since = Date.now();
  await work.execute('run_file', { path: 'sleep.js' }, abort.signal);
  assert.ok(Date.now() - since < 6000);
});

/** What a tool answers, with "x " before an error. */
const doing = (work) => async (name, input = {}) => { const r = await work.execute(name, input); return `${r.error ? 'x ' : ''}${r.text}`; };

test('she finds files and lines, reads on in a long file, and is not shown secrets', async (t) => {
  const root = folder(t, { 'a.test.js': 'let price = 1;\n', 'b.js': '// Price of it\nlet b;\n', '.env': 'PRICE_KEY=1\n', 'long.txt': Array.from({ length: 900 }, (_, i) => `line ${i + 1}`).join('\n') });
  const does = doing(createWorkspace(root, { room: () => 5000 }));
  assert.equal(await does('find_files', { pattern: '*.test.js' }), 'a.test.js');
  assert.equal(await does('find_files', { pattern: 'LONG' }), 'long.txt');
  assert.match(await does('find_files', { pattern: '*.py' }), /^No file/);
  assert.equal(await does('search_files', { text: 'price' }), 'a.test.js:1: let price = 1;\nb.js:1: // Price of it');
  assert.match(await does('search_files', { text: 'line' }), /more lines have it/);
  const from = /from_line (\d+)/.exec(await does('read_file', { path: 'long.txt' }))[1];
  assert.match(await does('read_file', { path: 'long.txt', from_line: from }), new RegExp(`^From line ${from}:\nline ${from}\n`));
  assert.match(await does('read_file', { path: 'long.txt', from_line: '5000' }), /^x .*only 900 lines/);
  assert.match(await does('read_file', { path: '.env' }), /^x .*secrets/);
  assert.doesNotMatch(await does('edit_file', { path: '.env', old_text: 'nothing', new_text: 'x' }), /PRICE_KEY/);
});

test('she moves and deletes files, only in the project and not over others', async (t) => {
  const root = folder(t, { 'a.txt': 'a', 'b.txt': 'b' });
  fs.mkdirSync(path.join(root, '.git')); fs.writeFileSync(path.join(root, '.git/config'), 'x');
  const binned = [];
  const does = doing(createWorkspace(root, { trash: async (f) => { binned.push(path.basename(f)); fs.rmSync(f); } }));
  assert.match(await does('move_file', { path: 'a.txt', new_path: 'b.txt' }), /^x .*already exists/);
  assert.match(await does('move_file', { path: 'a.txt', new_path: '../a.txt' }), /^x /);
  assert.match(await does('move_file', { path: '.git/config', new_path: 'c' }), /^x Error: Git's own/);
  assert.equal(await does('move_file', { path: 'a.txt', new_path: 'lib/a.txt' }), 'Moved a.txt to lib/a.txt');
  for (const p of ['lib', '.', '.git/config', '../x', 'none']) assert.match(await does('delete_file', { path: p }), /^x /, p);
  assert.equal(await does('delete_file', { path: 'b.txt' }), 'Deleted b.txt');
  assert.deepEqual([binned, fs.existsSync(path.join(root, 'lib/a.txt'))], [['b.txt'], true]);
});

test('commands: their output, their end, and those that keep running', async (t) => {
  const root = folder(t, { 'loop.js': 'console.log("up"); setInterval(() => {}, 1000)' });
  const work = createWorkspace(root, { startMs: 2500, commandSeconds: 40 }); // a shell alone takes seconds to start on a busy computer
  const short = createWorkspace(root, { commandSeconds: 4 });
  t.after(() => { work.stop(); short.stop(); });
  const does = doing(work);
  const [said, failed, late, running] = await Promise.all([does('run_command', { command: 'echo "h\u00e9 there"' }), does('run_command', { command: 'exit 3' }), doing(short)('run_command', { command: 'node loop.js' }), does('start_command', { command: 'node loop.js' })]);
  assert.equal(said, 'exit code 0\nh\u00e9 there');
  assert.equal(failed, 'x exit code 3');
  assert.match(late, /^x .*timed out after 4s. Use start_command/);
  assert.match(running, /^Running/);
  for (let i = 0; i < 100 && !/up$/.test(await does('app_output')); i++) await wait(200);
  assert.match(await does('app_output'), /^\$ node loop\.js \(running\):\nup$/);
  assert.equal(await does('stop_app'), 'Stopped 1 app');
  assert.equal(work.running(), 0);
});

test('the web: only when allowed, only pages that were found or linked, and not without end', async (t) => {
  let on = false; let asked = 'look at https://linked.example.org/a please';
  const sent = [];
  const connect = async () => ({ search: async (q) => { sent.push(q); return 'URL: https://found.example.org/x\nText'; }, read: async (u) => { sent.push(u); return 'page'; }, close: async () => {} });
  const work = createWorkspace(folder(t), { webOn: () => on, connect, request: () => asked });
  const does = doing(work);
  assert.match(await does('web_search', { query: 'x' }), /^x .*web access is off/);
  assert.match(await does('read_page', { url: 'https://linked.example.org/a' }), /^x .*web access is off/);
  assert.deepEqual(sent, []);
  on = true; work.begin();
  assert.match(await does('read_page', { url: 'https://found.example.org/x' }), /^x .*Search first/);
  assert.match(await does('web_search', { query: 'q'.repeat(201) }), /^x .*200 characters/);
  assert.match(await does('web_search', { query: 'x' }), /Text/);
  assert.equal(await does('read_page', { url: 'https://found.example.org/x' }), 'page');
  assert.equal(await does('read_page', { url: 'https://linked.example.org/a' }), 'page');
  for (const url of ['https://found.example.org/x?leak=1', 'http://localhost:1/', 'http://192.168.0.1/']) assert.match(await does('read_page', { url }), /^x .*Search first/);
  await does('web_search', { query: 'y' }); await does('web_search', { query: 'y' });
  assert.match(await does('web_search', { query: 'y' }), /^x .*more than 5/);
  asked = 'next'; work.begin();
  assert.match(await does('web_search', { query: 'y' }), /Text/);
});

test('notes are kept for the project, shown to her, and only saved after a yes', async (t) => {
  const root = folder(t);
  let notes = [];
  const does = doing(createWorkspace(root, { notes: { read: () => notes, write: (l) => { notes = l; } } }));
  assert.equal(await does('remember', { note: ' uses\n tabs ' }), 'Noted');
  assert.equal(await does('remember', { note: 'uses tabs' }), 'That is noted already');
  assert.match(await does('remember', { note: 'x'.repeat(201) }), /^x /);
  for (let i = 0; i < 11; i++) await does('remember', { note: `n${i}` });
  assert.match(await does('remember', { note: 'one more' }), /^x .*12 notes already/);
  assert.match(await does('forget', { note: 'spaces' }), /^x .*no note/);
  assert.equal(await does('forget', { note: 'TABS' }), 'Deleted 1 note');
  assert.equal(notes.length, 11);
  assert.ok(['remember', 'forget', 'run_command', 'start_command', 'delete_file', 'move_file'].every((n) => NEEDS_APPROVAL.has(n)));
});

test('she is offered the web and her notes only when there are any, and can ask the user', async (t) => {
  const root = folder(t);
  const { chats, port } = await ollama(t, (m, n) => (n === 1 ? call('ask_user', { question: 'Which colour?' }) : 'Thanks.'));
  let on = false; let notes = [];
  const vix = createVix({ endpoint: () => `http://127.0.0.1:${port}`, webOn: () => on, notesOf: () => ({ read: () => notes, write() {} }) });
  t.after(() => vix.stop());
  const seen = [];
  await vix.ask({ session: 'a', text: 'pick one', root }, { onEvent: (e) => { seen.push(e.type); if (e.type === 'question') { assert.equal(e.text, 'Which colour?'); vix.answer(e.id, 'green'); } } });
  assert.ok(seen.includes('question') && !seen.includes('tool'));
  assert.match(chats()[1].messages.pop().content, /The user says: green/);
  assert.doesNotMatch(chats()[0].messages[0].content, /web_search|- forget|Your notes/);
  on = true; notes = ['uses tabs'];
  await vix.ask({ session: 'b', text: 'what is https://example.org/ about?', root });
  const { messages } = chats()[2];
  assert.match(messages[0].content, /web_search[^]*- forget[^]*Your notes about this project:\n- uses tabs/);
  assert.match(messages.pop().content, /Read the linked page/);
  assert.ok(messages[0].content.length < 6500, `${messages[0].content.length}`); // the code needs the room
});

test('too many waiting questions are refused, and stopping ends them all', async (t) => {
  const { vix } = await ollama(t, echo);
  const all = Array.from({ length: 6 }, () => vix.ask({ session: 'a', text: 'hang' }));
  await assert.rejects(vix.ask({ session: 'a', text: 'x' }), /too many questions/);
  vix.stop();
  for (const r of await Promise.allSettled(all)) assert.equal(r.reason.name, 'AbortError');
});

test('the size fits the memory, unless one is chosen', () => {
  assert.deepEqual([sizeFor('auto', 8e9), sizeFor('auto', 16e9), sizeFor('normal', 8e9), sizeFor('light', 64e9), sizeFor('constructor', 16e9)], ['light', 'normal', 'normal', 'light', 'normal']);
});

/** A share with her in it. connect() resolves { hello, ask(message), next(test), ws }. */
async function share(t, readOnly = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-vixshare-'));
  const { vix } = await ollama(t, (m, n) => { return m[m.length - 1].content === 'bad' ? { error: 'C:/secret/place broke' } : echo(m, n); });
  const state = { on: true, asked: [], forgotten: [] };
  const collab = createServer(root, { readOnly, vix: {
    enabled: () => state.on,
    ask: (q, o) => { state.asked.push(q); return vix.ask(q, o); },
    forget: (s) => { state.forgotten.push(s); vix.forget(s); },
  } });
  await new Promise((r) => collab.server.listen(0, '127.0.0.1', r));
  t.after(() => { collab.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const connect = async () => {
    const ws = new WebSocket(`ws://127.0.0.1:${collab.server.address().port}/ws?token=${collab.token}`);
    const got = []; const waiting = [];
    ws.onmessage = (e) => { const m = JSON.parse(e.data); const i = waiting.findIndex((w) => w.test(m)); if (i < 0) got.push(m); else waiting.splice(i, 1)[0].resolve(m); };
    const next = (match) => { const i = got.findIndex(match); return i < 0 ? new Promise((resolve) => { waiting.push({ test: match, resolve }); }) : Promise.resolve(got.splice(i, 1)[0]); };
    let id = 0;
    const ask = (text, more) => { const mine = ++id; ws.send(JSON.stringify({ type: 'vix-ask', id: mine, text, ...more })); return next((m) => m.type === 'vix' && m.id === mine && m.done); };
    return { ws, next, ask, hello: await next((m) => m.type === 'hello') };
  };
  return { collab, state, connect };
}

test('guests can talk to her, each in their own conversation, without tools', async (t) => {
  const { state, connect } = await share(t);
  const [a, b] = [await connect(), await connect()];
  assert.equal(a.hello.vix, true);
  // A guest cannot name a folder, a session or a path of the host.
  const first = JSON.parse((await a.ask('hi', { root: 'C:/', session: 'host', path: 'C:/x', project: true, file: { name: 'a.js', text: 'let a' } })).text);
  assert.equal(first.n, 1);
  assert.match(first.text, /^File a\.js:\n```\nlet a\n```[^]*My request: hi$/);
  assert.deepEqual(Object.keys(state.asked[0]).sort(), ['file', 'session', 'text']);
  assert.equal(JSON.parse((await a.ask('hi')).text).n, 2);
  assert.equal(JSON.parse((await b.ask('hi')).text).n, 1);
  assert.ok(state.asked.every((q) => /^guest-/.test(q.session)));
  a.ws.send('{"type":"vix-reset"}');
  assert.equal(JSON.parse((await a.ask('hi')).text).n, 1);
});

test('a guest is told little about problems, and cannot ask twice at once or too much', async (t) => {
  const { state, connect } = await share(t);
  const a = await connect();
  assert.equal((await a.ask('bad')).error, 'Vix could not answer.');
  assert.match((await a.ask('')).error, /between 1 and/);
  assert.match((await a.ask('x'.repeat(4001))).error, /between 1 and/);
  const hanging = a.ask('hang');
  await a.next((m) => m.type === 'vix' && m.state === 'thinking' && m.id === 4);
  assert.match((await a.ask('x')).error, /still answering/);
  a.ws.send('{"type":"vix-stop"}');
  assert.equal((await hanging).text, '(stopped)');
  assert.equal(state.asked.length, 2);
});

test('the host can turn her off for guests, and leaving ends the conversation', async (t) => {
  const { collab, state, connect } = await share(t);
  const a = await connect();
  await a.ask('hi');
  state.on = false;
  collab.vixChanged();
  assert.equal((await a.next((m) => m.type === 'vix-on')).on, false);
  assert.match((await a.ask('hi')).error, /not available/);
  assert.equal(state.forgotten.length, 1);
  assert.equal((await connect()).hello.vix, false);
  state.on = true;
  collab.vixChanged();
  await a.ask('hi');
  a.ws.close();
  for (let i = 0; i < 100 && state.forgotten.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
  assert.equal(state.forgotten.length, 2);
});

test('a share without her says so', async (t) => {
  const collab = createServer(os.tmpdir(), {});
  await new Promise((r) => collab.server.listen(0, '127.0.0.1', r));
  t.after(() => collab.close());
  const ws = new WebSocket(`ws://127.0.0.1:${collab.server.address().port}/ws?token=${collab.token}`);
  assert.equal((await new Promise((r) => { ws.onmessage = (e) => r(JSON.parse(e.data)); })).vix, false);
});

test('settings from before her show her; the choice to hide her is kept', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-vixset-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = makeStore(dir);
  fs.writeFileSync(store.file, '{"noAi":false}');
  assert.deepEqual(store.read().vix, { show: true, guests: true, size: 'auto', web: false, model: '' });
  store.write({ ...store.read(), vix: { ...store.read().vix, show: false } });
  assert.equal(store.read().vix.show, false);
});

test('her recipe fits the code, and the installed app has it without the old one', () => {
  const recipe = parseModelfile(fs.readFileSync(path.join(__dirname, '../vix.Modelfile'), 'utf8'));
  assert.equal(recipe.from, SIZES.normal.base);
  assert.equal(recipe.parameters.num_ctx, CONTEXT);
  const { files } = require('../package.json').build;
  for (const f of ['vix.js', 'vix-tools.js', 'vix-context.js', 'vix.Modelfile', 'ollama-client.js', '!server/vix/**']) assert.ok(files.includes(f), f);
});

test('a file of 2 MB is searched to its end, within the room there is', (t) => {
  const lines = Array.from({ length: 50000 }, (_, i) => `value_${i} = compute(${i})  # filler text`);
  lines.splice(45000, 0, 'def apply_discount(price):', '    return price * 0.83');
  const body = lines.join('\n');
  assert.ok(body.length > 1.8e6);
  for (const question of ['what does apply_discount return?', 'explain line 45001']) {
    const r = describe('f.py', body, question, 16000);
    assert.match(r.text, /return price \* 0\.83/, question);
    assert.ok(r.text.length <= 16000, `${r.text.length}`);
    assert.match(r.note, /50002 lines/);
  }
  assert.ok(describe('f.py', 'x'.repeat(2e6), 'what is this?', 16000).text.length <= 16000); // a single line
  assert.ok(describe('f.py', `${'a "\n'.repeat(5e5)}`, 'zzz', 16000).text.length <= 16000); // nothing fits
  assert.deepEqual(describe('f.py', 'a = 1\n', 'hi', 16000), { text: 'File f.py:\n```\na = 1\n```', note: null });
});
