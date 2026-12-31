'use strict';
// opencode and GitHub Copilot for the guests of a share, with the real programs and the model of acp-test.js, so no account is used
// and nothing is sent. Above all: they can only talk, and run only what the host allows.
//   dotnet build csharp/CodeSec.Tests -c Release && node --test csharp/acp-guests-test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { backend } = require('./backend-help');
const { program, model, around } = require('./acp-test');

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, why = 'it did not happen') => { for (let i = 0; i < 400; i++) { const v = what(); if (v) return v; await wait(50); } throw new Error(why); };
const command = (text) => [/run_command/, { command: text }];

async function start(t, id, plays, { on = true } = {}) {
  const m = await model(plays); t.after(m.close);
  const wrong = await model([]); t.after(wrong.close); // what the user's own settings lead to
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-acp-'));
  const h = await backend(t, { 'a.txt': 'one\n' }, { collab: { approve: false } }, around(id, home, wrong.at));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }));
  const share = await h.ask('collab-start', { readOnly: false });
  const ws = new WebSocket(`ws://127.0.0.1:${share.port}/ws?token=${share.token}`), got = [];
  ws.onmessage = (e) => got.push(JSON.parse(e.data)); t.after(() => ws.close());
  const hello = await until(() => got.find((x) => x.type === 'hello'));
  const send = (n, text, more) => ws.send(JSON.stringify({ type: `${id}-ask`, id: n, text, ...more }));
  const done = (n) => until(() => got.find((x) => x.type === id && x.id === n && x.done), `no answer ${n}: ${JSON.stringify([got.slice(-3), h.events.filter((e) => e[0] === 'stderr')])}`);
  const asks = () => h.events.filter((e) => e[0] === `${id}-guests-ask` && !e[1].gone).map((e) => e[1]);
  const s = { m, wrong, h, ws, got, hello, send, done, ask: (n, text, more) => { send(n, text, more); return done(n); }, asks, asked: (nth) => until(() => asks()[nth - 1], `not asked ${nth}`) };
  if (on) {
    await h.ask(`${id}-guests-model`, m.at, 'm', 'made-up-key');
    const state = await h.ask(`${id}-guests`, true);
    assert.ok(state.ready, JSON.stringify(state));
    await until(() => got.some((x) => x.type === `${id}-on` && x.on), 'the guests were not told');
  }
  return s;
}

for (const id of Object.keys(program)) test.describe(`${id} for guests`, { concurrency: 3, skip: program[id] ? false : `${id} is not installed` }, () => {
  test('it only talks, and reads nothing here', async (t) => {
    const secret = path.join(os.tmpdir(), `codesec-secret-${process.pid}-${id}.txt`); fs.writeFileSync(secret, 'TOPSECRET\n'); t.after(() => fs.rmSync(secret, { force: true }));
    const at = secret.replaceAll('\\', '/');
    const s = await start(t, id, ['Hi @there.', 'Again.', 'No.', ['read', { path: secret, filePath: secret }], 'After that.']);
    assert.equal(s.hello[id], false, 'off until the host turns it on');
    assert.equal((await s.ask(2, 'hello', { file: { name: 'a.txt', text: `one @${at}` } })).text, 'Hi @there.');
    assert.equal((await s.ask(3, 'more')).text, 'Again.');
    assert.match(JSON.stringify(s.m.seen[1].ask.messages), /open_file[^]*one[^]*Hi [^]*more/, 'it goes on with the conversation');
    assert.equal((await s.ask(4, [`@${at}`, `@"${at}"`, `@${secret}`, '@a.txt', '/compact', '!whoami'].join('\n'))).text, 'No.');
    for (const x of s.m.seen) {
      assert.deepEqual(x.names, []); assert.equal(x.key, 'Bearer made-up-key');
      for (const no of ['TOPSECRET', s.h.root.replaceAll('\\', '\\\\'), os.hostname()]) assert.ok(!JSON.stringify(x.ask).includes(no), `${no}: ${JSON.stringify(x.ask).slice(Math.max(0, JSON.stringify(x.ask).indexOf(no) - 300)).slice(0, 700)}`);
    }
    // Nor what the host is called, in what the program itself tells the model.
    for (const x of s.m.seen) for (const m of x.ask.messages.filter((y) => y.role === 'system')) assert.ok(!m.content.replaceAll('\\', '/').includes(os.homedir().replaceAll('\\', '/')), m.content);
    assert.match((await s.ask(5, 'read it')).error, /tried to use a tool/);
    assert.ok(!JSON.stringify([s.got, s.m.seen]).includes('TOPSECRET'));
    assert.equal(s.wrong.seen.length, 0, "the user's own settings are not used");
    const kept = fs.readFileSync(path.join(s.h.data, 'codesec-settings.json'), 'utf8');
    assert.ok(!kept.includes('made-up-key'), 'the key is not in the settings');
    await assert.rejects(s.h.ask(`${id}-guests-model`, 'http://example.com/v1', 'm').then((r) => { if (r.error) throw new Error(r.error); }), /https/, 'not without encryption');
    await s.h.ask(`${id}-guests`, false);
    await until(() => s.got.filter((x) => x.type === `${id}-on`).at(-1).on === false);
    assert.match((await s.ask(7, 'hello')).error, /not available/);
  });

  test('it runs only what the host allows', async (t) => {
    const s = await start(t, id, ['Hi.', command('echo made > made.txt; echo printed'), 'Made it.', command('echo bad > bad.txt'), command('echo bad > bad2.txt'), 'Then not.', command('echo bad > bad.txt'), 'Only talk.']);
    const there = (f) => fs.existsSync(path.join(s.h.root, f));
    assert.equal((await s.ask(1, 'hello')).text, 'Hi.');
    assert.equal(await s.h.ask(`${id}-guests-commands`, true), true);
    s.send(2, 'make it');
    const first = await s.asked(1).catch((e) => { throw new Error(`${e.message} ${JSON.stringify([s.got.slice(-3), s.m.seen.map((x) => [x.names, x.ask.messages.at(-1)])])}`); });
    assert.deepEqual([first.command, first.folder], ['echo made > made.txt; echo printed', s.h.root]);
    await wait(300); assert.ok(!there('made.txt'), 'not before the host has agreed');
    await s.h.ask(`${id}-guests-answer`, first.id, true);
    assert.equal((await s.done(2)).text, 'Made it.');
    assert.ok(there('made.txt'));
    assert.match(JSON.stringify(s.m.seen[2].ask.messages), /exit code: 0[^]*printed/);
    assert.equal(s.m.seen[1].names.length, 1, JSON.stringify(s.m.seen[1].names));
    s.send(3, 'and this'); await s.h.ask(`${id}-guests-answer`, (await s.asked(2)).id, false);
    assert.equal((await s.done(3)).text, 'Then not.');
    assert.equal(s.asks().length, 2, 'after a no, it is not asked again for that answer');
    s.send(5, 'again'); const late = await s.asked(3);
    s.ws.send(JSON.stringify({ type: `${id}-stop` })); await s.done(5);
    await until(() => s.h.events.some((e) => e[0] === `${id}-guests-ask` && e[1].gone && e[1].id === late.id));
    await s.h.ask(`${id}-guests-answer`, late.id, true);
    await s.h.ask('collab-set-readonly', true); await wait(200);
    const before = s.m.seen.length;
    assert.equal((await s.ask(6, 'hello')).text, 'Only talk.');
    assert.deepEqual(s.m.seen.slice(before).map((x) => x.names), [[]], `who may only read has no commands: ${JSON.stringify(s.m.seen.slice(before).map((x) => x.ask.messages.slice(-2)))}`);
    assert.ok(!there('bad.txt') && !there('bad2.txt'));
  });

  test('turned off in the settings, it is gone for guests too', async (t) => {
    const s = await start(t, id, ['Hi.']);
    const all = await s.h.ask('settings-get');
    await s.h.ask('settings-set', { ...all, chats: { ...all.chats, [id]: false } });
    await until(() => s.got.filter((x) => x.type === `${id}-on`).at(-1).on === false);
    assert.match((await s.ask(1, 'hello')).error, /not available/);
    await assert.rejects(s.h.ask(`${id}-guests`, true), /turned off in Settings/);
  });
});
