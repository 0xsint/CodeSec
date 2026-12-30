'use strict';
// Compares the Claude panel of the C# version with the JavaScript one, which uses Anthropic's own Agent SDK: how the program is
// started, all that it is told, and what the panel shows. Then the rest of the Claude tab. fake-claude.js stands in for the program.
//   dotnet build csharp/CodeSec.Tests -c Release && node --test csharp/claude-parity.js
const { describe, test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { backend } = require('./backend-help');
const { createClaude } = require('../claude');
const { renderMarkdown } = require('../engine/chat-view');

const FAKE = path.join(__dirname, 'fake-claude.js');
const FILES = { 'app.js': 'eval(location.hash);\n' };
const reply = { decision: 'session', answers: { 'Which?': 'A' } };
const lines = (file) => fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

/** What the program was told, without what differs each time. */
function told(file) {
  return lines(file).map((m) => {
    if (m.args) return { ...m, cwd: fs.realpathSync(m.cwd).toLowerCase() };
    if (m.type === 'control_request') { const { sdkMcpServerManifests, ...request } = m.request; return { ...m, request_id: 0, request }; } // the first only saves asking for them
    if (m.type === 'control_response') {
      const { error, error_code: _, ...rest } = m.response;
      const r = rest.response && rest.response.mcp_response && rest.response.mcp_response.result;
      if (r && r.capabilities) r.capabilities = {};
      if (r && r.tools) r.tools = r.tools.map(({ name, description, annotations, inputSchema }) => ({ name, description, annotations, type: inputSchema.type, properties: inputSchema.properties }));
      if (r && r.content) { assert.match(r.content[0].text, /app\.js/); r.content = 'scan'; }
      return { type: m.type, response: { ...rest, error } };
    }
    return m;
  });
}

async function inJs(root, log, text, mode, answer) {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  const events = [];
  const claude = createClaude({
    scan: async () => [{ file: 'app.js' }],
    loadSdk: async () => ({ ...sdk, query: (q) => { q.options.pathToClaudeCodeExecutable = FAKE; q.options.env.FAKE_CLAUDE_LOG = log; return sdk.query(q); } }),
    onEvent: (e) => {
      if (e.type !== 'session') events.push(e.type === 'text' ? { type: 'text', html: renderMarkdown(e.text) } : e);
      if (e.type === 'ask') answer(e, (r) => claude.answer(e.id, r), claude.stop);
    },
  });
  let result;
  try { result = await claude.send({ root, text, mode, model: 'opus', apiKey: 'k' }); } catch (e) { result = e.message; }
  return { result, events };
}

describe('Claude', { concurrency: 4 }, () => {
const allow = (e, say) => say(reply);
for (const [text, mode, answer] of [
  ['hello', 'ask'], ['scan', 'readonly'], ['run', 'ask', allow], ['run', 'ask', (e, say) => say({ decision: 'allow' })], ['run', 'ask', (e, say) => say({ decision: 'deny' })], ['run', 'ask', (e, say) => say({})],
  ['edit', 'ask', allow], ['question', 'readonly', allow], ['cancel', 'ask', () => {}], ['odd', undefined], ['login', 'ask'], ['limit', 'ask'], ['crash', 'ask'], ['hold', 'ask', (e, say, stop) => stop()],
]) {
  test(`the same as the JavaScript version: ${text}, ${mode}${answer ? `, ${answer}` : ''}`, async (t) => {
    const log = path.join(os.tmpdir(), `codesec-claude-${process.pid}-${Math.random()}.log`);
    t.after(() => { for (const f of [log, `${log}.js`]) fs.rmSync(f, { force: true }); });
    const b = await backend(t, FILES, { claude: { enable: true, model: 'opus' } }, { CODESEC_CLAUDE: FAKE, FAKE_CLAUDE_LOG: log, ANTHROPIC_API_KEY: 'k' });
    let seen = 0;
    const watch = setInterval(() => { for (; seen < b.events.length; seen++) { const [name, e] = b.events[seen]; if (name === 'claude-event' && e.type === 'ask') answer(e, (r) => b.ask('claude-answer', e.id, r), () => b.ask('claude-stop')); } }, 10);
    const result = await b.ask('claude-send', { text, mode }).catch((e) => e.message);
    clearInterval(watch);
    const events = b.events.filter((e) => e[0] === 'claude-event' && e[1].type !== 'reset').map((e) => e[1]);
    const js = await inJs(b.root, `${log}.js`, text, mode, answer);
    assert.deepStrictEqual({ result, events }, js);
    await new Promise((r) => setTimeout(r, 200));
    // When stopped, it may or may not still hear that the approval was refused.
    const heard = (file) => told(file).filter((m) => text !== 'hold' || m.type !== 'control_response');
    assert.deepStrictEqual(heard(log), heard(`${log}.js`));
  });
}

test('the panel: a key, consent, one conversation for each project, and /forget', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-claude-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'log');
  const b = await backend(t, FILES, {}, { CODESEC_CLAUDE: FAKE, FAKE_CLAUDE_LOG: log, ANTHROPIC_API_KEY: '', CLAUDE_CONFIG_DIR: dir });
  const send = (text) => b.ask('claude-send', { text, mode: 'ask' });
  await assert.rejects(send('hello'), /needs an Anthropic API key/);
  assert.strictEqual(await b.ask('claude-has-key'), false);
  await b.ask('claude-set-key', 'sk-secret-ü');
  assert.strictEqual(await b.ask('claude-has-key'), true);
  assert.ok(!fs.readFileSync(path.join(b.data, 'claude-key.bin')).includes('secret'));
  assert.deepStrictEqual(await send('hello'), { stopped: false, costUsd: 0.125 });
  assert.strictEqual((await b.ask('settings-get')).claude.enable, true);
  await send('hello again');
  const started = lines(log).filter((m) => m.args);
  assert.deepStrictEqual(started.map((m) => m.key), ['sk-secret-ü', 'sk-secret-ü']);
  assert.ok(!started[0].args.join().includes('--resume') && started[1].args.at(-1).startsWith('--resume=1111'));

  const slow = send('wait');
  await b.until('claude-event', 4);
  await assert.rejects(send('hello'), /still working/);
  await b.ask('claude-stop');
  assert.deepStrictEqual(await slow, { stopped: true, costUsd: null });

  const other = path.join(b.dir, 'other');
  fs.mkdirSync(other);
  await b.ask('open-path', other);
  const resets = () => b.events.filter((e) => e[0] === 'claude-event' && e[1].type === 'reset').map((e) => e[1].log);
  assert.deepStrictEqual(resets().at(-1), []);
  await b.ask('open-path', b.root);
  assert.deepStrictEqual(resets().at(-1).slice(0, 2), [{ type: 'you', text: 'hello' }, { type: 'text', html: renderMarkdown('Hello **there**') }]);
  const kept = path.join(dir, 'projects', 'p');
  assert.strictEqual(fs.readdirSync(kept).length, 2);
  await b.ask('claude-forget');
  assert.deepStrictEqual([fs.readdirSync(kept), fs.readdirSync(path.join(b.data, 'claude-memory'))], [[], []]);
  await b.ask('claude-set-key', '');
  assert.strictEqual(await b.ask('claude-has-key'), false);
  await b.ask('settings-set', { noAi: true });
  await assert.rejects(send('hello'), /turned off/);
});

test('Claude Code in a terminal: size, typing, its end, going on with it, and /forget', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-claude-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const log = path.join(dir, 'log');
  const b = await backend(t, FILES, {}, { CODESEC_CLAUDE: FAKE, FAKE_CLAUDE_LOG: log, CLAUDE_CONFIG_DIR: dir });
  const shown = () => b.events.filter((e) => e[0] === 'claude-term-data').map((e) => e[1]).join('');
  const until = async (re, from = 0) => { for (let i = 0; i < 200 && !re.test(shown().slice(from)); i++) await new Promise((r) => setTimeout(r, 25)); assert.match(shown().slice(from), re); };
  await b.ask('claude-term-start', { cols: 120, rows: 40 });
  await until(/tty=true size=120x40/);
  await b.ask('claude-term-resize', { cols: 90, rows: 20 });
  await until(/size=90x20/);
  assert.strictEqual(await b.ask('claude-term-write', 'é'), false);
  await until(/got "é"/);
  await b.ask('claude-term-write', 'q');
  assert.strictEqual(await b.until('claude-term-exit'), 3);
  assert.match(shown(), /bye ü/);
  await b.ask('claude-term-write', 'late');

  let from = shown().length;
  await b.ask('claude-term-start', { cols: 100, rows: 30 });
  await until(/size=100x30/, from);
  const args = () => lines(log).filter((m) => m.args).map((m) => m.args);
  assert.deepStrictEqual([args()[0][0], args()[1].slice(0, 2)], ['--session-id', ['--resume', args()[0][1]]]);
  for (const c of '/forget') await b.ask('claude-term-write', c);
  assert.strictEqual(await b.ask('claude-term-write', '\r'), true);
  assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'projects', 'p')), []);
  from = shown().length;
  await b.ask('claude-term-start', { cols: 100, rows: 30 });
  await until(/size=100x30/, from);
  assert.strictEqual(args()[2][0], '--session-id');
  assert.notStrictEqual(args()[2][1], args()[0][1]);
  await b.ask('claude-term-stop');
  await new Promise((r) => setTimeout(r, 1500));
  assert.strictEqual(b.events.filter((e) => e[0] === 'claude-term-exit').length, 1); // stopping is quiet
});
});
