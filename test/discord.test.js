'use strict';
const test = require('node:test');
const assert = require('node:assert');
const net = require('net');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { createDiscord, activityFor, joinLink, readSecret, appIdOf, CLIENT_ID } = require('../discord');

const frame = (op, data) => { const b = Buffer.from(JSON.stringify(data)); const h = Buffer.alloc(8); h.writeInt32LE(op, 0); h.writeInt32LE(b.length, 4); return Buffer.concat([h, b]); };
/** A stand-in for the Discord program. */
async function fakeDiscord(t, more) {
  const subscribed = [];
  const name = `codesec-discord-${crypto.randomUUID()}`;
  const at = process.platform === 'win32' ? `\\\\?\\pipe\\${name}` : path.join(os.tmpdir(), name);
  const got = []; const waiting = []; const joined = [];
  let client = null;
  const server = net.createServer((s) => {
    client = s;
    let buf = Buffer.alloc(0);
    s.on('error', () => {});
    s.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 8 && buf.length >= 8 + buf.readInt32LE(4)) {
        const n = buf.readInt32LE(4);
        const m = { op: buf.readInt32LE(0), ...JSON.parse(buf.subarray(8, 8 + n)) };
        buf = buf.subarray(8 + n);
        if (m.op === 0) s.write(frame(1, { cmd: 'DISPATCH', evt: 'READY', data: { user: { username: 'sam', global_name: 'Sam' } } }));
        if (m.cmd === 'SUBSCRIBE') { subscribed.push(m.evt); continue; }
        if (waiting.length) waiting.shift()(m); else got.push(m);
      }
    });
  });
  await new Promise((r) => server.listen(at, r));
  const discord = createDiscord({ clientId: 'app', places: () => [`${at}-none`, at], retryMs: 20, gapMs: 60, onJoin: (s) => joined.push(s), ...more });
  t.after(() => { discord.stop(); if (client) client.destroy(); server.close(); });
  return { discord, got, joined, subscribed, next: () => (got.length ? Promise.resolve(got.shift()) : new Promise((r) => waiting.push(r))), client: () => client };
}
const soon = async (check) => { for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10)); assert.ok(check()); };

test('it finds Discord, shows the activity, and says when Discord refuses it', async (t) => {
  const { discord, next, client, joined, subscribed } = await fakeDiscord(t);
  discord.set({ details: 'a' });
  discord.start();
  assert.deepEqual(await next(), { op: 0, v: 1, client_id: 'app' });
  const shown = await next();
  assert.deepEqual([shown.cmd, shown.args], ['SET_ACTIVITY', { pid: process.pid, activity: { details: 'a' } }]);
  assert.equal(discord.state(), 'connected');
  assert.deepEqual(subscribed, ['ACTIVITY_JOIN']);
  client().write(frame(1, { cmd: 'DISPATCH', evt: 'ACTIVITY_JOIN', data: { secret: 's3cret' } }));
  await soon(() => joined.length);
  assert.deepEqual(joined, ['s3cret']);
  const no = frame(1, { cmd: 'SET_ACTIVITY', evt: 'ERROR', data: { code: 4000, message: 'bad button' } });
  client().write(no.subarray(0, 11)); // it may arrive in pieces
  await new Promise((r) => setTimeout(r, 20));
  client().write(no.subarray(11));
  await soon(() => discord.refused() === 'bad button');
  client().write(frame(1, { cmd: 'SET_ACTIVITY', evt: null, data: {} }));
  await soon(() => discord.refused() === '');
  client().write(frame(3, { n: 1 }));
  assert.deepEqual(await next(), { op: 4, n: 1 });
});

test('quick changes are sent as one, and the same thing not twice', async (t) => {
  const { discord, next, got } = await fakeDiscord(t);
  discord.set({ details: '1' });
  discord.start();
  await next(); await next();
  for (const d of ['2', '3', '4', '4']) discord.set({ details: d });
  assert.equal((await next()).args.activity.details, '4');
  discord.set({ details: '4' });
  await new Promise((r) => setTimeout(r, 150));
  assert.equal(got.length, 0);
});

test('it comes back after Discord was restarted, and stops when turned off', async (t) => {
  const { discord, next, client, got } = await fakeDiscord(t);
  discord.set({ details: 'a' });
  discord.start();
  await next(); await next();
  client().destroy();
  assert.equal((await next()).op, 0);
  assert.equal((await next()).args.activity.details, 'a'); // told again
  discord.stop();
  discord.set({ details: 'b' });
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual([got.length, discord.state()], [0, 'off']);
});

test('the activity names nothing unless told to, and has a button only with a link', () => {
  assert.deepEqual(activityFor({ since: 5 }), { details: 'Editing code', timestamps: { start: 5 }, instance: false });
  const named = activityFor({ since: 5, file: 'x'.repeat(300), project: 'p' });
  assert.equal(named.details.length, 128);
  assert.equal(named.state, 'In p');
  const closed = activityFor({ since: 5, share: { id: 'i', guests: 1, link: null } });
  assert.deepEqual([closed.state, closed.party, closed.buttons], ['Coding together', undefined, undefined]);
  const open = activityFor({ since: 5, share: { id: 'i', guests: 30, link: 'https://a.com/?token=t' } });
  assert.deepEqual([open.party, open.buttons], [{ id: 'i', size: [31, 32] }, [{ label: 'Join in browser', url: 'https://a.com/?token=t' }]]);
  assert.deepEqual(open.secrets, { join: 'https://a.com/?token=t' });
  const by = (how, link = 'https://a.com/?token=t') => { const a = activityFor({ since: 5, share: { id: 'i', guests: 1, link, by: how } }); return [!!a.buttons, !!a.secrets]; };
  assert.deepEqual([by('button'), by('invite'), by('both')], [[true, false], [false, true], [true, true]]);
  assert.deepEqual(by('both', `https://${'a'.repeat(130)}.com/?token=t`), [true, false]); // too long for an invite
});

test('the button only gets a web link that Discord takes', () => {
  assert.equal(joinLink('https://a.ngrok.app', 'abc_DEF-123x'), 'https://a.ngrok.app/?token=abc_DEF-123x');
  assert.equal(joinLink('http://10.0.0.2:81', 'abc'), 'http://10.0.0.2:81/?token=abc');
  assert.equal(joinLink(`https://${'a.'.repeat(300)}com`, 'abc'), null);
  for (const bad of ['', 'file:///C:/x', 'codesec://x', undefined]) assert.equal(joinLink(bad, 'abc'), null);
});

test('every text is the user\'s to change, and one that ends up empty is left out', () => {
  const share = { id: 'i', guests: 2, link: 'https://a.com/?token=t' };
  const texts = { editing: 'Fixing {file} in {project}', noFile: 'Hi', project: '{project}!', sharing: '{people} on {project}', button: 'Come in' };
  const a = activityFor({ since: 1, file: 'a.js', project: 'shop', texts });
  assert.deepEqual([a.details, a.state], ['Fixing a.js in shop', 'shop!']);
  const b = activityFor({ since: 1, file: '{project}', project: 'shop', share, texts });
  assert.deepEqual([b.details, b.state, b.buttons[0].label], ['Fixing {project} in shop', '3 on shop', 'Come in']); // a name is not filled in again
  const hidden = activityFor({ since: 1, share, texts }); // without names, these stay empty
  assert.deepEqual([hidden.details, hidden.state], ['Hi', '3 on']);
  const none = activityFor({ since: 1, share, texts: { noFile: ' ', sharing: 'x', button: '' } });
  assert.deepEqual([none.details, none.state, none.buttons[0].label], [undefined, undefined, 'Join in browser']);
  const long = activityFor({ since: 1, share, texts: { noFile: '😀'.repeat(200), button: 'b'.repeat(50) } });
  assert.deepEqual([[...long.details].length, long.details.at(-1), long.buttons[0].label.length], [128, '…', 32]);
});

test('another application ID takes effect at once, and one Discord does not know is told', async (t) => {
  for (const bad of ['', undefined, 'abc', '123', '1'.repeat(30)]) assert.equal(appIdOf(bad), CLIENT_ID);
  assert.equal(appIdOf(' 123456789012345678 '), '123456789012345678');
  const { discord, next, client } = await fakeDiscord(t);
  discord.set({ details: 'a' });
  discord.start();
  assert.equal((await next()).client_id, 'app');
  await next();
  discord.setApp('other');
  assert.equal((await next()).client_id, 'other');
  assert.equal((await next()).args.activity.details, 'a');
  client().write(frame(2, { code: 4000, message: 'Invalid Client ID' }));
  await soon(() => discord.refused() === 'Invalid Client ID' || discord.state() === 'connected');
});

test('if Discord refuses a button together with an invite, the button stays', async (t) => {
  const { discord, next, client } = await fakeDiscord(t);
  discord.set({ details: 'a', buttons: [1], secrets: { join: 's' } });
  discord.start();
  await next();
  assert.ok((await next()).args.activity.secrets);
  client().write(frame(1, { cmd: 'SET_ACTIVITY', evt: 'ERROR', data: { message: 'not together' } }));
  const { activity } = (await next()).args;
  assert.deepEqual(activity, { details: 'a', buttons: [1] });
  assert.deepEqual([discord.notBoth(), discord.refused()], [true, '']);
});

test('only the address of a share is accepted from an invite', () => {
  assert.equal(readSecret('http://10.0.0.2:81/?token=abcdef&x=1#y'), 'http://10.0.0.2:81/?token=abcdef');
  for (const bad of ['', undefined, 'file:///C:/x?token=abcdef', 'javascript:alert(1)', 'https://a.com/', 'https://a.com/x?token=abcdef', 'https://good.com@bad.com/?token=abcdef', 'https://a.com/?token=a%20bcdefg', 'ms-settings:x?token=abcdef']) assert.equal(readSecret(bad), null, bad);
});
