'use strict';
const test = require('node:test');
const assert = require('node:assert');
const web = require('../web');

const call = (name, args) => JSON.stringify({ name, arguments: args });
const base = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'q' }];

/** Runs a turn against scripted model replies and a fake search server. */
async function run(replies, { server = {}, ...opts } = {}) {
  const seen = [];
  const asked = [];
  let closed = 0;
  const result = await web.chatWithWeb({
    messages: base,
    ask: async (messages) => { asked.push(structuredClone(messages)); return { text: replies[Math.min(asked.length, replies.length) - 1] }; },
    connectImpl: async () => ({
      search: async (q) => { seen.push(['search', q]); return 'Title: A\nURL: https://found.example.com/a\nHighlights: hi'; },
      read: async (u) => { seen.push(['read', u]); return 'page text'; },
      close: async () => { closed++; },
      ...server,
    }),
    ...opts,
  });
  return { ...result, seen, asked, closed };
}

test('extractCall reads bare, fenced, tagged and prose-wrapped calls', () => {
  const json = call('web_search', { query: 'a } b' });
  for (const s of [json, `\`\`\`json\n${json}\n\`\`\``, `<tool_call>\n${json}\n</tool_call>`, `Let me check. ${json} ok`]) {
    assert.deepStrictEqual(web.extractCall(s), { name: 'web_search', value: 'a } b' });
  }
  for (const s of ['', 'plain answer', '{"name": "run_command", "arguments": {}}', '{"name": "web_search", "arguments": {}}', '{"name": "web_search", "argu']) {
    assert.strictEqual(web.extractCall(s), null);
  }
});

test('publicUrl refuses local, internal and non-web addresses', () => {
  assert.strictEqual(web.publicUrl('https://example.com/a#b'), 'https://example.com/a');
  for (const u of ['http://localhost:3000', 'http://127.0.0.1/', 'http://2130706433/', 'http://[::1]/', 'http://169.254.169.254/x', 'http://db.internal/', 'file:///c:/x', 'https://u:p@example.com/', 'nope']) {
    assert.strictEqual(web.publicUrl(u), null, u);
  }
});

test('an answer without a lookup never connects', async () => {
  const r = await run(['hello'], { connectImpl: () => assert.fail('connected') });
  assert.strictEqual(r.text, 'hello');
  assert.deepStrictEqual(r.lookups, []);
});

test('searches, reads a result, then answers, and closes the connection', async () => {
  const labels = [];
  const r = await run([call('web_search', { query: 'x' }), call('read_page', { url: 'https://found.example.com/a' }), 'done'], { onLookup: (l) => labels.push(l) });
  assert.strictEqual(r.text, 'done');
  assert.deepStrictEqual(r.seen, [['search', 'x'], ['read', 'https://found.example.com/a']]);
  assert.deepStrictEqual(labels, ['searched: x', 'read: https://found.example.com/a']);
  assert.match(r.asked[2].at(-1).content, /page text/);
  assert.deepStrictEqual(r.lookups[0].sources, ['https://found.example.com/a']);
  assert.strictEqual(r.closed, 1);
  assert.strictEqual(base[0].content, 'sys');
});

test('a page the user linked can be read, but not an address the model made up', async () => {
  const linked = await run([call('read_page', { url: 'https://example.com/doc' }), 'ok'], { userTexts: ['see (https://example.com/doc).'] });
  assert.deepStrictEqual(linked.seen, [['read', 'https://example.com/doc']]);
  const leak = await run([call('web_search', { query: 'x' }), call('read_page', { url: 'https://found.example.com/a?d=secret' }), 'ok']);
  assert.deepStrictEqual(leak.seen, [['search', 'x']]);
  assert.match(leak.lookups[1].error, /only public pages/);
});

test('a link in the question is opened first, unless it is in code or has a query string', async () => {
  const ask = (content) => run(['ok'], { messages: [base[0], { role: 'user', content }], userTexts: [content] });
  const r = await ask('read https://example.com/doc.');
  assert.deepStrictEqual(r.seen, [['read', 'https://example.com/doc']]);
  assert.match(r.asked[0].at(-1).content, /page text/);
  for (const q of ['why? ```\nget("https://example.com/doc")\n```', 'see https://example.com/doc?token=abc', 'see http://localhost:3000/']) {
    assert.deepStrictEqual((await ask(q)).seen, []);
  }
});

test('an over-long query is refused', async () => {
  const r = await run([call('web_search', { query: 'x'.repeat(web.MAX_QUERY + 1) }), 'ok']);
  assert.deepStrictEqual(r.seen, []);
  assert.match(r.lookups[0].error, /too long/);
});

test('a failed lookup is reported to the model and the user', async () => {
  const r = await run([call('web_search', { query: 'x' }), 'could not check'], { server: { search: async () => { throw new Error('HTTP 429'); } } });
  assert.match(r.lookups[0].error, /free search limit/);
  assert.match(r.asked[1].at(-1).content, /Error: the free search limit/);
});

test('stops after the lookup limit', async () => {
  const r = await run([call('web_search', { query: 'x' })]);
  assert.strictEqual(r.seen.length, web.MAX_LOOKUPS);
  assert.match(r.text, /stopped after/);
});

test('stopping the chat ends the turn instead of telling the model', async () => {
  const c = new AbortController();
  await assert.rejects(run([call('web_search', { query: 'x' }), 'no'], { signal: c.signal, server: { search: async () => { c.abort(); throw new Error('aborted'); } } }), /aborted/);
});
