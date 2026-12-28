'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createClaude, describeTool, extensionExecutable, executablePath, explainError, READONLY_TOOLS } = require('../claude');

/** A stand-in SDK: `turn(options)` is an async generator playing one turn, and calls are recorded. */
function setup(turn, onEvent = () => {}) {
  const calls = [];
  const events = [];
  const sdk = {
    tool: (name, description, schema, handler) => ({ name, handler }),
    createSdkMcpServer: (o) => o,
    query: ({ prompt, options }) => { calls.push({ prompt, options }); return turn(options); },
  };
  const claude = createClaude({
    scan: async () => [{ file: 'a.php' }], loadSdk: async () => sdk,
    onEvent: (e) => { events.push(e); onEvent(e, claude); },
  });
  return { claude, calls, events };
}
const done = { type: 'result', subtype: 'success', is_error: false, session_id: 's1', total_cost_usd: 0.1, result: '' };
const say = (text) => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text }] } });
const base = { root: 'C:/p', text: 'hi', mode: 'ask' };

test('project settings and MCP files are never loaded, and edits are not pre-approved', async () => {
  const { claude, calls } = setup(async function* () { yield done; });
  await claude.send(base);
  const o = calls[0].options;
  assert.deepStrictEqual(o.settingSources, []);
  assert.strictEqual(o.strictMcpConfig, true);
  assert.strictEqual(o.permissionMode, 'default');
  assert.deepStrictEqual(o.allowedTools, ['mcp__codesec__scan_project']);
  assert.strictEqual(o.cwd, 'C:/p');
  assert.strictEqual(o.env, undefined);
});

test('any mode other than ask is limited to read-only tools', async () => {
  const { claude, calls } = setup(async function* () { yield done; });
  await claude.send({ ...base, mode: 'readonly' });
  await claude.send({ ...base, mode: undefined });
  await claude.send(base);
  assert.deepStrictEqual(calls.map((c) => c.options.tools), [READONLY_TOOLS, READONLY_TOOLS, undefined]);
});

test('a conversation continues until reset, and the API key goes only into the environment', async () => {
  const { claude, calls, events } = setup(async function* () { yield say('hello'); yield done; });
  assert.deepStrictEqual(await claude.send({ ...base, apiKey: 'k' }), { stopped: false, costUsd: 0.1 });
  await claude.send(base);
  claude.reset();
  await claude.send(base);
  assert.deepStrictEqual(calls.map((c) => c.options.resume), [undefined, 's1', undefined]);
  assert.strictEqual(calls[0].options.env.ANTHROPIC_API_KEY, 'k');
  assert.deepStrictEqual(events[0], { type: 'text', text: 'hello' });
});

for (const [decision, check] of [
  ['allow', (r) => assert.deepStrictEqual(r, { behavior: 'allow', updatedInput: { command: 'dir' } })],
  ['session', (r) => assert.deepStrictEqual(r.updatedPermissions, [{ type: 'addRules', destination: 'session' }])],
  ['deny', (r) => assert.strictEqual(r.behavior, 'deny')],
  ['anything else', (r) => assert.strictEqual(r.behavior, 'deny')],
]) {
  test(`a command waits for the user: ${decision}`, async () => {
    let result;
    const { claude, events } = setup(async function* (o) {
      result = await o.canUseTool('Bash', { command: 'dir' }, { signal: o.abortController.signal, suggestions: [{ type: 'addRules', destination: 'localSettings' }] });
      yield done;
    }, (e, c) => { if (e.type === 'ask') c.answer(e.id, { decision }); });
    await claude.send(base);
    check(result);
    assert.strictEqual(events[0].detail, 'dir');
    assert.strictEqual(events[1].type, 'ask-closed');
  });
}

test("the user's answers to Claude's questions are passed back", async () => {
  let result;
  const questions = [{ question: 'Which?', options: [{ label: 'A' }] }];
  const { claude } = setup(async function* (o) {
    result = await o.canUseTool('AskUserQuestion', { questions }, { signal: o.abortController.signal });
    yield done;
  }, (e, c) => { if (e.type === 'ask') c.answer(e.id, { decision: 'allow', answers: { 'Which?': 'A' } }); });
  await claude.send(base);
  assert.deepStrictEqual(result.updatedInput, { questions, answers: { 'Which?': 'A' } });
});

test('stop denies a waiting approval and ends the turn', async () => {
  let result;
  const { claude } = setup(async function* (o) {
    result = await o.canUseTool('Write', { file_path: 'x', content: 'y' }, { signal: o.abortController.signal });
    throw new Error('aborted');
  }, (e, c) => { if (e.type === 'ask') c.stop(); });
  assert.strictEqual((await claude.send(base)).stopped, true);
  assert.strictEqual(result.behavior, 'deny');
  assert.strictEqual(claude.busy(), false);
});

test('a second message during a turn is refused, and failures are reported', async () => {
  const { claude } = setup(async function* () {
    yield { type: 'assistant', error: 'authentication_failed', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Not logged in' }] } };
    yield { ...done, is_error: true, result: 'Not logged in' };
  });
  const first = claude.send(base);
  await assert.rejects(claude.send(base), /still working/);
  await assert.rejects(first, /Add an Anthropic API key/);
});

test('approvals show the whole change', () => {
  assert.strictEqual(describeTool('Edit', { file_path: 'a.js', old_string: 'x\ny', new_string: 'z' }), 'a.js\n\n- x\n- y\n+ z');
  assert.match(describeTool('Write', { file_path: 'a.js', content: 'l1\nl2' }), /a\.js\n\nl1\nl2/);
  assert.strictEqual(explainError('disk full'), 'disk full');
});

test('the bundled program exists, and a packaged app uses the unpacked copy', () => {
  assert.ok(fs.existsSync(executablePath()));
  const p = executablePath((id) => path.join('C:', 'app', 'resources', 'app.asar', 'node_modules', id));
  assert.match(p, /app\.asar\.unpacked[\\/]node_modules/);
});

test('the newest usable VS Code extension is chosen, and none is fine', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-claude-'));
  const here = `${process.platform}-${process.arch}`;
  const bin = process.platform === 'win32' ? 'claude.exe' : 'claude';
  const add = (name, withBinary = true) => {
    const dir = path.join(home, '.vscode', 'extensions', name, 'resources', 'native-binary');
    fs.mkdirSync(dir, { recursive: true });
    if (withBinary) fs.writeFileSync(path.join(dir, bin), '');
    return path.join(dir, bin);
  };
  try {
    assert.strictEqual(extensionExecutable(home), undefined);
    add(`anthropic.claude-code-2.1.99-${here}`);
    const newest = add(`anthropic.claude-code-2.1.357-${here}`);
    add(`anthropic.claude-code-2.1.400-${here}`, false); // half-installed
    add('anthropic.claude-code-2.1.500-other-cpu');
    add(`someone.claude-code-9.9.9-${here}`);
    assert.strictEqual(extensionExecutable(home), newest);
  } finally { fs.rmSync(home, { recursive: true, force: true }); }
});
