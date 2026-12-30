'use strict';
// Claude Code for the guests of a share, with the real program: a stand-in for Anthropic's model says what it does, on this computer,
// and the key is made up, so no account is used and nothing is sent. ssh-test.js has the same for a project on a server.
//   dotnet build csharp/CodeSec.Tests -c Release && node --test csharp/claude-guests-test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { listen, backend } = require('./backend-help');

const program = path.join(__dirname, '../node_modules/@anthropic-ai', `claude-agent-sdk-${process.platform}-${process.arch}`, process.platform === 'win32' ? 'claude.exe' : 'claude');
const installed = fs.existsSync(program);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, why = 'it did not happen') => { for (let i = 0; i < 600; i++) { const v = what(); if (v) return v; await wait(50); } throw new Error(why); };

/** The model: each of `plays` is one answer. Each costs $0.014 by Claude Code's reckoning. */
async function model(plays) {
  const seen = [];
  let n = 0;
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const d of req) body += d;
    if (req.method !== 'POST' || !/^\/v1\/messages(\?|$)/.test(req.url)) { res.statusCode = 404; res.end('{}'); return; }
    const ask = JSON.parse(body);
    seen.push({ ...ask, key: req.headers['x-api-key'] });
    const play = plays.shift() || 'nothing more';
    const block = typeof play === 'string' ? { type: 'text', text: '' } : { type: 'tool_use', id: `toolu_${++n}`, name: play.name, input: {} };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const event = (type, more) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...more })}\n\n`);
    event('message_start', { message: { id: `m${seen.length}`, type: 'message', role: 'assistant', model: ask.model, content: [], stop_reason: null, usage: { input_tokens: 1000, output_tokens: 1 } } });
    event('content_block_start', { index: 0, content_block: block });
    event('content_block_delta', { index: 0, delta: block.type === 'text' ? { type: 'text_delta', text: play } : { type: 'input_json_delta', partial_json: JSON.stringify(play.input) } });
    if (play === 'and so on') return; // without an end
    event('content_block_stop', { index: 0 });
    event('message_delta', { delta: { stop_reason: block.type === 'text' ? 'end_turn' : 'tool_use' }, usage: { output_tokens: 500 } });
    event('message_stop', {});
    res.end();
  });
  const port = await listen(server);
  return { url: `http://127.0.0.1:${port}`, seen, close() { server.closeAllConnections(); server.close(); } };
}
const command = (text) => ({ name: 'mcp__codesec__run_command', input: { command: text } });
/** Signs the guests' Claude Code in, as a Console account does that makes a key. */
function signIn(data, files = { '.claude.json': { primaryApiKey: 'sk-ant-api03-made-up' } }) {
  const dir = path.join(data, 'claude-guests');
  fs.mkdirSync(dir, { recursive: true });
  for (const [name, inside] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), JSON.stringify(inside));
  return dir;
}

module.exports = { installed, program, model, command, signIn };
if (require.main === module) {
  const FILES = { 'a.txt': 'one\n' };
  async function start(t, plays, claude = {}, env = {}) {
    const m = await model(plays);
    t.after(m.close);
    const h = await backend(t, FILES, { collab: { approve: false }, claude }, { CODESEC_CLAUDE: program, CODESEC_TEST_CLAUDE: m.url, ANTHROPIC_API_KEY: 'sk-ant-api03-my-own', ...env });
    const share = await h.ask('collab-start', { readOnly: false });
    const ws = new WebSocket(`ws://127.0.0.1:${share.port}/ws?token=${share.token}`), got = [];
    ws.onmessage = (e) => got.push(JSON.parse(e.data)); t.after(() => ws.close());
    const hello = await until(() => got.find((x) => x.type === 'hello'));
    const send = (id, text, more) => ws.send(JSON.stringify({ type: 'claude-ask', id, text, ...more }));
    const done = (id) => until(() => got.find((x) => x.type === 'claude' && x.id === id && x.done), `no answer ${id}: ${JSON.stringify(h.events.filter((e) => e[0] === 'stderr'))}`);
    const asks = () => h.events.filter((e) => e[0] === 'claude-guests-ask' && !e[1].gone).map((e) => e[1]);
    return { m, h, ws, got, hello, send, done, ask: (id, text, more) => { send(id, text, more); return done(id); }, asks, asked: (nth) => until(() => asks()[nth - 1], `not asked ${nth}`), on: () => until(() => got.some((x) => x.type === 'claude-on' && x.on), 'the guests were not told') };
  }
  test.describe('Claude Code for guests', { concurrency: 3, skip: installed ? false : 'Claude Code is not installed' }, () => {
    test('it only talks, and reads nothing here', async (t) => {
      const secret = path.join(os.tmpdir(), `codesec-secret-${process.pid}.txt`); fs.writeFileSync(secret, 'TOPSECRET\n'); t.after(() => fs.rmSync(secret, { force: true }));
      const at = secret.replaceAll('\\', '/');
      const s = await start(t, ['Hi @there.', 'Again.', 'No.', { name: 'Read', input: { file_path: secret } }, 'After that.']);
      assert.equal(s.hello.claude, false, 'off until the host turns it on');
      assert.match((await s.ask(1, 'hello')).error, /not available/);
      const dir = signIn(s.h.data);
      assert.deepEqual(await s.h.ask('claude-guests', true), { on: true, ready: true, error: '', spent: 0, limit: 5 });
      await s.on();
      assert.equal((await s.ask(2, 'hello', { file: { name: 'a.txt', text: `one @${at}` } })).text, 'Hi @there.');
      assert.equal((await s.ask(3, 'more')).text, 'Again.');
      assert.match(JSON.stringify(s.m.seen[1].messages), /open_file[^]*one[^]*Hi @there[^]*more/, 'it goes on with the conversation');
      assert.equal((await s.ask(4, [`@${at}`, `@"${at}"`, `@${secret}`, `(@${at})`, `@${at}#L1-2`, '@a.txt', '/context', '!whoami'].join('\n'))).text, 'No.');
      for (const x of s.m.seen) { const { metadata, key, ...said } = x; const all = JSON.stringify(said); for (const no of ['TOPSECRET', s.h.data.replaceAll('\\', '\\\\'), 'claude-guests', os.hostname()]) assert.ok(!all.includes(no), no); assert.deepEqual(x.tools || [], []); assert.equal(key, 'sk-ant-api03-made-up', "not the user's own"); }
      assert.match((await s.ask(5, 'read it')).error, /tried to use a tool/);
      assert.ok(!JSON.stringify([s.got, s.m.seen]).includes('TOPSECRET'));
      const state = await s.h.ask('claude-guests-state');
      assert.ok(state.spent >= 0.04 && state.spent <= 0.3, `three answers, and one that was cut off: ${state.spent}`);
      await s.h.ask('claude-guests', false);
      await until(() => s.got.filter((x) => x.type === 'claude-on').at(-1).on === false);
      assert.ok(!fs.existsSync(path.join(dir, 'projects')), 'the conversations are gone');
      assert.match((await s.ask(7, 'hello')).error, /not available/);
    });

    test('it runs only what the host allows', async (t) => {
      const s = await start(t, ['Hi.', command('echo made > made.txt; echo printed'), 'Made it.', command('echo bad > bad.txt'), command('echo bad > bad2.txt'), 'Then not.', command('echo \u202e hidden > bad.txt'), 'Hm.', command('echo bad > bad.txt'), 'Only talk.']);
      const there = (f) => fs.existsSync(path.join(s.h.root, f));
      signIn(s.h.data);
      await s.h.ask('claude-guests', true); await s.on();
      assert.equal((await s.ask(1, 'hello')).text, 'Hi.');
      assert.ok(!JSON.stringify(s.m.seen[0]).includes('run_command'), 'no commands until the host turns them on');
      assert.equal(await s.h.ask('claude-guests-commands', true), true);
      s.send(2, 'make it');
      const first = await s.asked(1);
      assert.deepEqual([first.command, first.folder], ['echo made > made.txt; echo printed', s.h.root]);
      await wait(300); assert.ok(!there('made.txt'), 'not before the host has agreed');
      await s.h.ask('claude-guests-answer', first.id, true);
      assert.equal((await s.done(2)).text, 'Made it.');
      assert.ok(there('made.txt'));
      assert.match(JSON.stringify(s.m.seen[2].messages), /exit code: 0[^]*printed/);
      assert.deepEqual(s.m.seen[1].tools.map((x) => x.name), ['mcp__codesec__run_command']);
      assert.ok(s.got.some((x) => /^Claude Code runs: echo made/.test(x.note || '')));
      s.send(3, 'and this'); await s.h.ask('claude-guests-answer', (await s.asked(2)).id, false);
      assert.equal((await s.done(3)).text, 'Then not.');
      assert.equal(s.asks().length, 2, 'after a no, it is not asked again for that answer');
      assert.equal((await s.ask(4, 'hide it')).text, 'Hm.');
      assert.equal(s.asks().length, 2, 'text that turns around what is shown is not even asked about');
      s.send(5, 'again'); const late = await s.asked(3);
      s.ws.send(JSON.stringify({ type: 'claude-stop' })); await s.done(5);
      await until(() => s.h.events.some((e) => e[0] === 'claude-guests-ask' && e[1].gone && e[1].id === late.id));
      await s.h.ask('claude-guests-answer', late.id, true);
      await s.h.ask('collab-set-readonly', true); await wait(200);
      const before = s.m.seen.length;
      assert.equal((await s.ask(6, 'hello')).text, 'Only talk.');
      assert.deepEqual(s.m.seen[before].tools || [], [], 'who may only read has no commands');
      assert.ok(!there('bad.txt') && !there('bad2.txt'));
    });

    test('what it costs has a limit, also when it is stopped', async (t) => {
      const s = await start(t, ['and so on', 'One.', 'Two.', 'Three.']);
      const dir = signIn(s.h.data);
      await s.h.ask('claude-guests', true); await s.on();
      s.send(1, 'hello'); await until(() => s.got.some((x) => x.id === 1 && x.text));
      s.ws.send(JSON.stringify({ type: 'claude-stop' })); assert.match((await s.done(1)).error, /Stopped/);
      const spent = async () => (await s.h.ask('claude-guests-state')).spent;
      await until(() => !fs.readFileSync(path.join(dir, 'spent.json'), 'utf8').includes('nothing')); await wait(500);
      assert.equal(await spent(), 0.25, 'nobody knows what that was, so it counts as more');
      for (const bad of [0, -1, 1e9, 'x', null]) await assert.rejects(s.h.ask('claude-guests-limit', bad), /between 1 and 1000/);
      assert.equal(await s.h.ask('claude-guests-limit', 2), 2);
      const month = JSON.parse(fs.readFileSync(path.join(dir, 'spent.json'), 'utf8')).month;
      const used = (usd, when = month) => fs.writeFileSync(path.join(dir, 'spent.json'), JSON.stringify({ month: when, usd }));
      used(1.98); assert.equal((await s.ask(2, 'hello')).text, 'One.');
      assert.equal(await spent(), 1.99);
      assert.match((await s.ask(3, 'hello')).error, /limit for Claude Code is used up/);
      assert.equal(s.m.seen.length, 2, 'and then nothing is sent');
      used(1.99, '2020-01'); assert.equal((await s.ask(4, 'hello')).text, 'Two.', 'another month');
      assert.equal(await spent(), 0.01, 'only what this answer added');
    });

    test('a Claude plan does not count, and neither does what the environment has', async (t) => {
      const s = await start(t, [], { guests: true }, { CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-my-own' });
      const ready = async () => { const now = await s.h.ask('claude-guests-state'); return [now.ready, now.error]; };
      assert.deepEqual(await ready(), [false, '']);
      signIn(s.h.data, { '.credentials.json': { claudeAiOauth: { accessToken: 'sk-ant-oat01-x', refreshToken: 'sk-ant-ort01-x', expiresAt: Date.now() + 9e8, scopes: ['user:inference', 'user:profile'], subscriptionType: 'max' } } });
      assert.deepEqual(await ready(), [false, '']);
      assert.match((await s.ask(1, 'hello')).error, /not available/);
      assert.equal(s.m.seen.length, 0);
    });

    test('signing in asks for a Console account', async (t) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-fake-')); t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 9, retryDelay: 200 }));
      const fake = path.join(dir, 'claude.js'), log = path.join(dir, 'log'), kind = path.join(dir, 'kind');
      fs.writeFileSync(fake, `const fs = require('fs'); const [, , , what, ...more] = process.argv;
        const mark = process.env.CLAUDE_CONFIG_DIR + '/signed';
        if (what === 'login') { fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify([more, Object.keys(process.env).filter((k) => /(KEY|TOKEN)$/.test(k) && /ANTHROPIC|CLAUDE/.test(k))]) + '\\n'); setTimeout(() => fs.writeFileSync(mark, ''), 300); }
        else console.log(JSON.stringify({ loggedIn: fs.existsSync(mark), authMethod: fs.existsSync(mark) ? fs.readFileSync(${JSON.stringify(kind)}, 'utf8') : 'none', apiProvider: 'firstParty' }));`);
      fs.writeFileSync(kind, 'claude.ai');
      const s = await start(t, [], {}, { CODESEC_CLAUDE: fake });
      const told = (n) => until(() => s.h.events.filter((e) => e[0] === 'claude-guests')[n - 1]).then((e) => [e[1].ready, e[1].error]);
      assert.equal((await s.h.ask('claude-guests', true)).ready, false);
      assert.deepEqual(await told(1), [false, 'That is not a Claude Console account, which is needed for guests.']);
      fs.writeFileSync(kind, 'oauth_token'); fs.rmSync(path.join(s.h.data, 'claude-guests/signed'));
      await s.h.ask('claude-guests', true);
      assert.deepEqual(await told(2), [true, '']);
      await s.on();
      assert.deepEqual(fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)), [[['--console'], []], [['--console'], []]]);
    });
  });
}
