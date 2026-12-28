'use strict';
// Shares under the user's own domain, through a named Cloudflare Tunnel. The domain has to
// be on the user's Cloudflare account. The first time, cloudflared opens the browser to sign
// in there; then this makes one tunnel for this computer and points the domain at it. When sharing
// stops, the tunnel's route to the domain is cleared. The tunnel and the DNS record stay, so
// the same domain works again the next time.
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const LOGIN_MS = 10 * 60 * 1000; // someone has to sign in and pick the domain
const STEP_MS = 60 * 1000;
const CONNECT_MS = 45 * 1000;
const CLEAR_MS = 10 * 1000; // CodeSec may be waiting to quit

/** "https://Code.Example.com/x" -> "code.example.com"; throws for what cannot be a public hostname. */
function normalizeDomain(input) {
  const text = String(input || '').trim();
  if (!text) throw new Error('Enter your domain first, e.g. code.example.com.');
  let host = '';
  try { host = new URL(/^[a-z]+:\/\//i.test(text) ? text : `https://${text}`).hostname.replace(/\.$/, ''); } catch { /* reported below */ }
  const label = '[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?';
  if (host.length > 253 || !new RegExp(`^(${label}\\.)+[a-z][a-z0-9-]*[a-z0-9]$`).test(host)) throw new Error(`"${text}" is not a domain name. It should look like code.example.com.`);
  return host;
}

/** The installer changes PATH, which a CodeSec that was already running does not see. */
function resolveCommand(cmd) {
  if (cmd && cmd !== 'cloudflared') return cmd;
  const found = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles].filter(Boolean)
    .map((dir) => path.join(dir, 'cloudflared', 'cloudflared.exe')).find((file) => fs.existsSync(file));
  return found || 'cloudflared';
}

/** Only this hostname reaches the share; without one, the tunnel leads nowhere. JSON strings are valid YAML, also for Windows paths. */
function configFor({ id, credentials, domain, port }) {
  return [
    `tunnel: ${JSON.stringify(id)}`,
    `credentials-file: ${JSON.stringify(credentials)}`,
    'ingress:',
    ...(domain ? [`  - hostname: ${JSON.stringify(domain)}`, `    service: ${JSON.stringify(`http://127.0.0.1:${port}`)}`] : []),
    '  - service: http_status:404',
    '',
  ].join('\n');
}

/** The hostname that `route dns` says it set, or null. It is not always the one asked for, see below. */
function routedHost(output) {
  const m = /Added CNAME (\S+) which will route|(\S+) (?:is already configured|updated) to route/.exec(output);
  return m ? (m[1] || m[2]).toLowerCase() : null;
}

/** The part of cloudflared's output worth showing. */
function reason(output) {
  const lines = output.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const errors = lines.filter((l) => /\bERR\b|error|failed/i.test(l));
  return (errors.length ? errors : lines).slice(-2).join(' ').slice(-500);
}

/**
 * One tunnel for one share. `dir` keeps this computer's tunnel between shares.
 * start() resolves to the public URL; stop() also ends a start() that is still going.
 * clearRoute() stops it and takes the domain off the tunnel at Cloudflare.
 */
function createDomainTunnel({ dir, domain, port, command, onStatus = () => {}, onExit = () => {}, spawn = cp.spawn, home = os.homedir(), settleMs = 1500 }) {
  const host = normalizeDomain(domain);
  const cmd = resolveCommand(command);
  const credentials = path.join(dir, 'tunnel.json');
  const config = path.join(dir, 'config.yml');
  const manage = path.join(dir, 'manage.yml');
  const cert = process.env.TUNNEL_ORIGIN_CERT || path.join(home, '.cloudflared', 'cert.pem');
  let child = null;
  let stopped = false;
  let hasRun = false; // Cloudflare may know the route
  let clearing = null;

  // Variables such as TUNNEL_TOKEN would make cloudflared run another tunnel than this one.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^TUNNEL_/i.test(k) || /^TUNNEL_ORIGIN_CERT$/i.test(k)));

  /** Runs cloudflared until it exits, or until `ready` matches its output (it then keeps running). */
  function run(args, { timeout = STEP_MS, ready = null, cleanup = false } = {}) {
    return new Promise((resolve, reject) => {
      if (stopped && !cleanup) { reject(new Error('Sharing stopped.')); return; }
      // Always with our own config: the user's own config.yml may be for another tunnel.
      const p = spawn(cmd, ['tunnel', '--no-autoupdate', '--config', ready ? config : manage, ...args], { windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
      child = p;
      let out = '';
      let stdout = '';
      let settled = false;
      const settle = (fn, value) => { if (!settled) { settled = true; clearTimeout(timer); fn(value); } };
      const timer = setTimeout(() => { settle(reject, new Error(`cloudflared took too long. ${reason(out)}`)); p.kill(); }, timeout);
      const read = (d) => {
        if (settled) return;
        out += d;
        if (ready && ready.test(out)) settle(resolve, { code: null, out, stdout });
      };
      p.stdout.on('data', (d) => { if (!settled) stdout += d; read(d); });
      p.stderr.on('data', read);
      p.on('error', (err) => {
        if (child === p) child = null;
        settle(reject, new Error(err.code === 'ENOENT'
          ? `"${cmd}" was not found. Install cloudflared (winget install Cloudflare.cloudflared), or set its path in Settings.` : `Could not start "${cmd}": ${err.message}`));
      });
      p.on('close', (code) => {
        if (child === p) child = null;
        if (settled) { if (ready && !stopped) onExit(); return; }
        if (stopped && !cleanup) settle(reject, new Error('Sharing stopped.'));
        else if (ready) settle(reject, new Error(`cloudflared exited before it connected. ${reason(out)}`));
        else settle(resolve, { code, out, stdout });
      });
    });
  }
  async function must(args, what, options) {
    const r = await run(args, options);
    if (r.code !== 0) throw new Error(`${what} ${reason(r.out)}`);
    return r;
  }
  function savedId() {
    try { return JSON.parse(fs.readFileSync(credentials, 'utf8')).TunnelID || null; } catch { return null; }
  }

  /** Resolves with the domain whose route was cleared, or null if there was none yet. */
  async function clear() {
    stopped = true;
    const end = (p) => new Promise((resolve) => { const t = setTimeout(resolve, 5000); p.once('close', () => { clearTimeout(t); resolve(); }); p.kill(); });
    if (child) await end(child);
    if (!hasRun) return null;
    const id = savedId();
    // Cloudflare learns a tunnel's routes from cloudflared when it connects, and remembers
    // them afterwards. So connect once more without any.
    fs.writeFileSync(config, configFor({ id, credentials }));
    await run(['run', id], { timeout: CLEAR_MS, ready: /Registered tunnel connection/i, cleanup: true });
    await new Promise((resolve) => { setTimeout(resolve, settleMs); }); // the routes are sent just after connecting
    if (child) await end(child);
    return host;
  }

  async function start() {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(manage, 'no-autoupdate: true\n');

    if (!fs.existsSync(cert)) {
      onStatus('sign in to Cloudflare in your browser and pick your domain…');
      await must(['login'], 'Could not sign in to Cloudflare.', { timeout: LOGIN_MS });
    }

    onStatus('setting up the tunnel…');
    let id = savedId();
    if (id) { // it may have been deleted in the Cloudflare dashboard
      const { stdout } = await must(['list', '--id', id, '--output', 'json'], 'Could not look up the tunnel.');
      let list = null;
      try { list = JSON.parse(stdout); } catch { throw new Error('Could not read the list of tunnels from cloudflared.'); }
      if (!(list || []).some((t) => t.id === id)) id = null;
    }
    if (!id) {
      fs.rmSync(credentials, { force: true }); // cloudflared does not overwrite it
      await must(['create', '--credentials-file', credentials, `codesec-${crypto.randomBytes(4).toString('hex')}`], 'Could not create the tunnel.');
      id = savedId();
      if (!id) throw new Error('cloudflared did not save the credentials of the new tunnel.');
    }

    onStatus(`pointing ${host} at the tunnel…`);
    // Without --overwrite-dns, so that a website already at this name is never replaced.
    const routed = await must(['route', 'dns', id, host], `Could not point ${host} at the tunnel. If the name is already in use, pick another one, such as a new subdomain, or remove its DNS record in Cloudflare.`);
    const actual = routedHost(routed.out);
    // For a name outside the domain picked at sign-in, cloudflared appends that domain and reports success.
    if (actual && actual !== host) {
      throw new Error(`${host} is not part of the domain you picked when signing in to Cloudflare, so cloudflared made a DNS record for ${actual} instead (you can delete it in Cloudflare). To use another domain, move ${cert} away and try again.`);
    }

    onStatus('connecting to Cloudflare…');
    fs.writeFileSync(config, configFor({ id, credentials, domain: host, port }));
    hasRun = true;
    await run(['run', id], { timeout: CONNECT_MS, ready: /Registered tunnel connection/i });
    return `https://${host}`;
  }

  return {
    start,
    stop() { stopped = true; if (child) child.kill(); },
    clearRoute() { if (!clearing) clearing = clear(); return clearing; },
    get stopped() { return stopped; },
  };
}

module.exports = { createDomainTunnel, normalizeDomain, resolveCommand, configFor, routedHost };
