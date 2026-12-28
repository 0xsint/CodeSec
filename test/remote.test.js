'use strict';
// remote.js against the real server/agent.js, started through a shell as it is over SSH.
const test = require('node:test');
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { createRemote } = require('../remote');
const { DEFAULTS } = require('../settings');
const { ALL } = require('../features');
const { which } = require('../lint-tools');

const sh = which('sh');
const options = { skip: !sh && 'needs sh' };

async function setup(t, { settings = DEFAULTS, answer = true } = {}) {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-remote-'));
  const root = path.join(disk, 'p');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'bad.js'), 'const cp = require("child_process");\nmodule.exports = (req) => { cp.exec("ls " + req.query.dir); };\n');
  fs.writeFileSync(path.join(root, 'hi.js'), 'console.log("ran in", process.cwd());\n');
  const bin = path.join(disk, 'codesec').replace(/\\/g, '/');
  fs.writeFileSync(bin, `#!/bin/sh\nexec '${process.execPath.replace(/\\/g, '/')}' '${path.join(__dirname, '../server/codesec.js').replace(/\\/g, '/')}' "$@"\n`, { mode: 0o755 });
  const events = [];
  const asked = [];
  const children = [];
  const conn = {
    async stream(command) { const c = cp.spawn(sh, ['-c', command]); children.push(c); return c; },
    async tunnel(port) { const s = net.connect(port, '127.0.0.1'); return { stdin: s, stdout: s }; },
  };
  const remote = createRemote({
    id: 'me@host:22', root, bin, getConn: () => conn, features: ALL, getSettings: () => settings,
    send: (name, data) => events.push([name, data]), ui: { ask: async (q) => { asked.push(q); return answer; }, saveShared: async () => false, githubCode: () => {} },
  });
  t.after(async () => { await remote.close(); await new Promise((r) => setTimeout(r, 600)); fs.rmSync(disk, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); });
  let from = 0;
  /** The next event of that name. */
  const event = async (name, matches = () => true) => {
    for (let n = 0; n < 400; n++) {
      const i = events.findIndex((e, k) => k >= from && e[0] === name && matches(e[1]));
      if (i >= 0) { from = i + 1; return events[i][1]; }
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error(`no ${name}: ${JSON.stringify(events).slice(0, 1500)}`);
  };
  await remote.start();
  return { remote, root, events, asked, children, event };
}

test('a folder over there is scanned, edited, run and searched there', options, async (t) => {
  const { remote, root, event } = await setup(t);
  const scanned = await event('scanned');
  assert.equal(scanned.root, `me@host:22:${root}`);
  assert.ok(scanned.results.some((r) => r.file === 'bad.js'));
  assert.ok(remote.open.results.length);
  assert.equal(remote.open.label, `me@host:22:${root}`);
  assert.match(await remote.invoke('read', 'hi.js'), /ran in/);
  await remote.invoke('write-file', 'hi.js', 'console.log("changed é");\n');
  assert.equal(fs.readFileSync(path.join(root, 'hi.js'), 'utf8'), 'console.log("changed é");\n');
  await event('scanned');
  await remote.invoke('run-start', 'hi.js');
  assert.equal((await event('run-line', (l) => /changed/.test(l.line))).line, 'changed é');
  assert.equal((await event('run-exit')).code, 0);
  await remote.invoke('create-file', 'new/a.txt');
  assert.ok(fs.existsSync(path.join(root, 'new/a.txt')));
  assert.match(JSON.stringify(await remote.invoke('file-tree')), /a\.txt/);
  await assert.rejects(remote.invoke('read', '../codesec'), /.+/);
  await assert.rejects(remote.invoke('no-such'), /Unknown request/);
  const [terminal] = await remote.invoke('terminal-start');
  await remote.invoke('terminal-input', { id: terminal.id, line: 'echo from-the-terminal' });
  await event('terminal-state', (d) => d.id === terminal.id && d.running);
  await event('terminal-data', (d) => d.id === terminal.id && /from-the-terminal/.test(d.text));
});

test('questions are asked here and say where they come from', options, async (t) => {
  const { remote, root, asked, event } = await setup(t, { answer: false });
  await event('scanned');
  const finding = remote.open.results.find((r) => r.file === 'bad.js').findings[0];
  assert.equal(await remote.invoke('fix', 'bad.js', finding, 'Fix it'), false);
  assert.match(asked[0].detail, /^On me@host:22:/);
  assert.match(fs.readFileSync(path.join(root, 'bad.js'), 'utf8'), /cp\.exec/);
});

test('a lost connection is reported and made again by the next call', options, async (t) => {
  const { remote, children, event, events } = await setup(t);
  await event('scanned');
  children[0].stdin.end();
  await event('problem', (p) => /was lost/.test(p));
  assert.match(await remote.invoke('read', 'hi.js'), /ran in/);
  assert.equal(children.length, 2);
  await event('scanned');
  assert.ok(!events.some(([n, d]) => n === 'problem' && !/was lost/.test(d)));
});

test('a shared project is reached through a tunnel, once the user lets the guest in', options, async (t) => {
  const { remote, event } = await setup(t);
  await event('scanned');
  const status = await remote.invoke('collab-start', { readOnly: true });
  const forward = await remote.forward(status.port);
  try {
    const at = (what, init) => fetch(`http://127.0.0.1:${forward.port}/api/${what}token=${status.token}`, init);
    assert.equal((await at('tree?')).status, 403);
    const asked = event('collab-guests');
    const { guest } = await (await at('join?name=Sam&', { method: 'POST' })).json();
    const [sam] = (await asked).list;
    assert.deepEqual([sam.name, sam.state], ['Sam', 'waiting']);
    await remote.invoke('collab-guest', sam.id, true);
    assert.match(await (await at(`tree?guest=${guest}&`)).text(), /bad\.js/);
  } finally { forward.close(); }
  await remote.invoke('collab-stop');
});
