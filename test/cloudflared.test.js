'use strict';
// cloudflared.js against a stand-in for the cloudflared program: nothing here reaches Cloudflare.
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { createDomainTunnel, normalizeDomain, configFor, routedHost } = require('../cloudflared');
const { createServer, parsePort, portError } = require('../collab');

const ID = '11111111-2222-3333-4444-555555555555';
const ROUTED = 'INF Added CNAME code.example.com which will route to this tunnel tunnelID=x\n';

/** `answers[step]` is { code, out, err, hold }; hold keeps the program running. */
function setup(t, answers = {}, { signedIn = true, id = null } = {}) {
  const disk = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-cloudflared-'));
  t.after(() => fs.rmSync(disk, { recursive: true, force: true }));
  const cert = process.env.TUNNEL_ORIGIN_CERT;
  delete process.env.TUNNEL_ORIGIN_CERT;
  t.after(() => { if (cert !== undefined) process.env.TUNNEL_ORIGIN_CERT = cert; });
  const dir = path.join(disk, 'data');
  fs.mkdirSync(dir);
  if (signedIn) { fs.mkdirSync(path.join(disk, '.cloudflared')); fs.writeFileSync(path.join(disk, '.cloudflared', 'cert.pem'), 'x'); }
  if (id) fs.writeFileSync(path.join(dir, 'tunnel.json'), JSON.stringify({ TunnelID: id }));
  const calls = [];
  const children = [];
  let exits = 0;
  const spawn = (_cmd, all) => {
    const args = all.slice(all.indexOf('--config') + 2);
    calls.push(args);
    const p = new EventEmitter();
    p.stdout = new EventEmitter(); p.stderr = new EventEmitter();
    p.kill = () => { p.killed = true; setImmediate(() => p.emit('close', null)); };
    children.push(p);
    const a = { code: 0, out: '', err: '', ...{ route: { err: ROUTED }, run: { err: 'INF Registered tunnel connection connIndex=0\n', hold: true }, list: { out: `[{"id":"${ID}"}]` } }[args[0]], ...answers[args[0]] };
    setImmediate(() => {
      if (args[0] === 'create' && a.code === 0) fs.writeFileSync(args[2], JSON.stringify({ TunnelID: ID }));
      if (a.out) p.stdout.emit('data', a.out);
      if (a.err) p.stderr.emit('data', a.err);
      if (!a.hold) p.emit('close', a.code);
    });
    return p;
  };
  const tunnel = createDomainTunnel({ dir, domain: 'code.example.com', port: 4321, spawn, settleMs: 1, home: disk, onExit: () => { exits++; } });
  return { tunnel, dir, calls, children, steps: () => calls.map((c) => c[0]), exits: () => exits };
}

test('normalizeDomain takes a pasted address and refuses what is not a domain', () => {
  assert.equal(normalizeDomain(' https://Code.Example.com/x?y '), 'code.example.com');
  assert.equal(normalizeDomain('münchen.example.com'), 'xn--mnchen-3ya.example.com');
  for (const bad of ['', 'localhost', '10.0.0.5', '*.example.com', 'a b.com', '-f', '-x.example.com', 'a..com']) assert.throws(() => normalizeDomain(bad), Error, bad);
});

test('the first time it signs in, makes a tunnel, routes the domain and runs it', async (t) => {
  const s = setup(t, {}, { signedIn: false });
  assert.equal(await s.tunnel.start(), 'https://code.example.com');
  assert.deepEqual(s.steps(), ['login', 'create', 'route', 'run']);
  assert.deepEqual(s.calls[2], ['route', 'dns', ID, 'code.example.com']);
  const config = fs.readFileSync(path.join(s.dir, 'config.yml'), 'utf8');
  assert.match(config, /hostname: "code\.example\.com"\n\s+service: "http:\/\/127\.0\.0\.1:4321"\n\s+- service: http_status:404/);
  s.tunnel.stop();
  assert.ok(s.children[3].killed);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(s.exits(), 0, 'stopping it is not reported as a failure');
});

test('later it uses the same tunnel, or a new one if that was deleted', async (t) => {
  const kept = setup(t, {}, { id: ID });
  await kept.tunnel.start();
  assert.deepEqual(kept.steps(), ['list', 'route', 'run']);
  const gone = setup(t, { list: { out: 'null' } }, { id: ID });
  await gone.tunnel.start();
  assert.deepEqual(gone.steps(), ['list', 'create', 'route', 'run']);
});

test('a name in use, and one outside the signed-in domain, are not run', async (t) => {
  const used = setup(t, { route: { code: 1, err: 'ERR An A, AAAA, or CNAME record with that host already exists.\n' } });
  await assert.rejects(used.tunnel.start(), /already in use.*already exists/);
  assert.ok(!used.calls.flat().some((a) => /overwrite/.test(a)));
  const other = setup(t, { route: { err: 'INF Added CNAME code.example.com.other.org which will route to this tunnel\n' } });
  await assert.rejects(other.tunnel.start(), /not part of the domain/);
  for (const s of [used, other]) assert.ok(!s.steps().includes('run'));
});

test('stopping during sign-in ends it, and a later crash is reported', async (t) => {
  const s = setup(t, { login: { hold: true } }, { signedIn: false });
  const starting = s.tunnel.start();
  await new Promise((r) => setTimeout(r, 10));
  s.tunnel.stop();
  await assert.rejects(starting, /Sharing stopped/);
  assert.deepEqual(s.steps(), ['login']);
  const crash = setup(t);
  await crash.tunnel.start();
  crash.children.at(-1).emit('close', 1);
  assert.equal(crash.exits(), 1);
});

test('clearRoute connects once more without the domain, and keeps the tunnel and the DNS record', async (t) => {
  const s = setup(t);
  await s.tunnel.start();
  assert.equal(await s.tunnel.clearRoute(), 'code.example.com');
  assert.deepEqual(s.steps(), ['create', 'route', 'run', 'run'], 'nothing is deleted');
  const config = fs.readFileSync(path.join(s.dir, 'config.yml'), 'utf8');
  assert.doesNotMatch(config, /hostname/);
  assert.match(config, /ingress:\n {2}- service: http_status:404/);
  assert.ok(s.children[2].killed && s.children[3].killed);
  assert.ok(fs.existsSync(path.join(s.dir, 'tunnel.json')));
  assert.equal(s.exits(), 0);
});

test('clearRoute has nothing to clear before the tunnel ran', async (t) => {
  const s = setup(t, { login: { hold: true } }, { signedIn: false });
  const starting = assert.rejects(s.tunnel.start(), /Sharing stopped/);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(await s.tunnel.clearRoute(), null);
  await starting;
  assert.deepEqual(s.steps(), ['login']);
});

test('routedHost reads each way cloudflared reports success', () => {
  assert.equal(routedHost(ROUTED), 'code.example.com');
  assert.equal(routedHost('INF a.example.com is already configured to route to your tunnel'), 'a.example.com');
  assert.equal(routedHost('something else'), null);
});

test('config keeps Windows paths intact', () => {
  assert.match(configFor({ id: ID, credentials: 'C:\\Users\\a b\\t.json', domain: 'a.example.com', port: 1 }), /credentials-file: "C:\\\\Users\\\\a b\\\\t\.json"/);
});

test('ports: empty means any, and a taken one is explained', async (t) => {
  assert.equal(parsePort(''), 0);
  assert.equal(parsePort('8080'), 8080);
  for (const bad of ['x', '-1', '70000', '1.5']) assert.throws(() => parsePort(bad), /port must be/);
  const first = http.createServer();
  await new Promise((r) => first.listen(0, r));
  t.after(() => first.close());
  const { port } = first.address();
  const share = createServer(os.tmpdir());
  const err = await new Promise((r) => { share.server.once('error', r); share.server.listen(port); });
  assert.match(portError(err, port).message, /already in use/);
});
