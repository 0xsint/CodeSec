'use strict';
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const m = require('../claude-memory');
const { which } = require('../lint-tools');

const temp = (t) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-mem-')); t.after(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

test('each project keeps its own conversation until it is forgotten', (t) => {
  const dir = temp(t);
  const memory = m.createMemory(dir);
  const [a, b] = [m.newId(), m.newId()];
  memory.update('C:\\one', { panel: a });
  memory.add('C:\\one', { type: 'you', text: 'hi' });
  memory.update('me@host:22:/two', { terminal: b });
  const again = m.createMemory(dir);
  assert.deepEqual(again.get('C:\\one'), { panel: a, terminal: null, log: [{ type: 'you', text: 'hi' }] });
  assert.equal(again.get('me@host:22:/two').terminal, b);
  assert.deepEqual(again.get('C:\\three'), { panel: null, terminal: null, log: [] });
  for (let i = 0; i < 210; i++) memory.add('C:\\one', { type: 'text', text: String(i) });
  assert.equal(memory.get('C:\\one').log.length, 200);
  memory.update('C:\\one', { panel: null, log: [] });
  assert.equal(fs.readdirSync(dir).length, 1);
});

test('a conversation is saved even while something holds its file', (t) => {
  const dir = temp(t);
  const memory = m.createMemory(dir);
  const { renameSync } = fs;
  t.after(() => { fs.renameSync = renameSync; });
  const refuse = (times) => { let n = 0; fs.renameSync = (...a) => { if (n++ < times) throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); return renameSync(...a); }; };
  for (const [times, text] of [[2, 'for a moment'], [99, 'for long']]) {
    refuse(times);
    memory.add('p', { type: 'you', text });
    assert.equal(memory.get('p').log.at(-1).text, text);
    assert.equal(fs.readdirSync(dir).length, 1);
  }
});

async function forgetsOnlyOne(sessions, base) {
  const [mine, other] = [m.newId(), m.newId()];
  const folder = path.join(base, 'projects', 'C--p');
  fs.mkdirSync(path.join(folder, mine), { recursive: true });
  for (const id of [mine, other]) fs.writeFileSync(path.join(folder, `${id}.jsonl`), '{}');
  assert.equal(await sessions.exists(mine), true);
  assert.equal(await sessions.exists(m.newId()), false);
  assert.equal(await sessions.exists('*'), false);
  await sessions.forget('*');
  await sessions.forget(mine);
  assert.deepEqual(fs.readdirSync(folder), [`${other}.jsonl`]);
}
test('forgetting deletes that conversation of Claude Code and no other', async (t) => {
  const base = temp(t);
  await forgetsOnlyOne({ exists: (id) => m.localSessions.exists(id, base), forget: (id) => m.localSessions.forget(id, base) }, base);
});
const sh = which('sh');
test('the same on a server', { skip: !sh && 'needs sh' }, async (t) => {
  const base = temp(t);
  const env = { ...process.env, CLAUDE_CONFIG_DIR: base.replace(/\\/g, '/') };
  await forgetsOnlyOne(m.remoteSessions(async (script) => ({ code: cp.spawnSync(sh, ['-c', script], { env }).status })), base);
});

test('/forget is noticed in the terminal however it is typed, and nothing else is', () => {
  const typed = (...chunks) => { const f = m.forgetTyped(); return chunks.map((c) => f(c)).pop(); };
  assert.equal(typed(...'/forget', '\r'), true);
  assert.equal(typed(...'/forgex', '\x7f', 't', '\r'), true);
  assert.equal(typed(...'/for', '\x1b[I', ...'get', '\r'), true); // the terminal reporting its focus
  assert.equal(typed('hello\r/forget\r'), true);
  assert.equal(typed(...'do not /forget', '\r'), false);
  assert.equal(typed(...'/forget', '\x1b[D', 'x', '\r'), false);
  assert.equal(typed(...'/forget'), false);
});
