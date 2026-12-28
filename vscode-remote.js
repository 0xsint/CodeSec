'use strict';
// The extension server (see vscode-host.js) for a project on a server or in a container. It runs
// over there, so that extensions, the terminal, Git and search work on the files where they are.
// It only listens on the server's own loopback address; this computer reaches it through the SSH
// connection, and it ends with that connection. Kept free of Electron so it is testable.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { quote } = require('./remote');

const SITE = 'https://github.com/VSCodium/vscodium/releases/download';
const CPU = { x86_64: 'x64', amd64: 'x64', aarch64: 'arm64', arm64: 'arm64' };

/** Which of VSCodium's servers fits that machine, for example 'linux-x64'. */
async function platformOf(conn) {
  const { stdout } = await conn.exec(`sh -c ${quote('uname -sm; for f in /lib/ld-musl-*; do [ -e "$f" ] && echo musl; done; true')}`);
  const [line, ...more] = stdout.trim().split('\n');
  const [system, machine] = line.trim().split(' ');
  const os = { Linux: more.some((l) => l.trim() === 'musl') ? 'alpine' : 'linux', Darwin: 'darwin' }[system];
  if (!os || !CPU[machine]) throw new Error(`There is no extension server for this machine (${line.trim() || 'unknown'}).`);
  return `${os}-${CPU[machine]}`;
}

/** The server's archive on this computer: downloaded once, and checked each time. */
async function archive({ version, platform, cache, get = fetch, tell }) {
  const name = `vscodium-reh-${platform}-${version}.tar.gz`;
  const file = path.join(cache, name);
  const load = async (what) => { const r = await get(`${SITE}/${version}/${what}`); if (!r.ok) throw new Error(`Could not download the extension server: ${r.status}`); return r; };
  const digest = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
  fs.mkdirSync(cache, { recursive: true });
  const sumFile = `${file}.sha256`;
  try { const bytes = fs.readFileSync(file); if (digest(bytes) === fs.readFileSync(sumFile, 'utf8')) return bytes; } catch { /* not here yet */ }
  const sum = (await (await load(`${name}.sha256`)).text()).trim().split(/\s+/)[0];
  if (!/^[0-9a-f]{64}$/.test(sum)) throw new Error('The extension server has no checksum to check it with.');
  const r = await load(name);
  const total = Number(r.headers.get('content-length')) || 0;
  const parts = [];
  let size = 0;
  for await (const chunk of r.body) { parts.push(chunk); size += chunk.length; tell(`Downloading the editor's server… ${total ? `${Math.floor(100 * size / total)}%` : `${size >> 20} MB`}`); }
  const bytes = Buffer.concat(parts);
  if (digest(bytes) !== sum) throw new Error('The download of the extension server is damaged. Try again.');
  fs.writeFileSync(file, bytes);
  fs.writeFileSync(sumFile, sum);
  return bytes;
}

/** Sends `bytes` into a file over there. Quicker than SFTP, which waits for an answer to every piece. */
async function upload(conn, file, bytes, tell) {
  const p = await conn.stream(`sh -c ${quote(`cat > ${quote(file)}`)}`);
  const ended = new Promise((resolve, reject) => { p.on('exit', resolve); p.on('error', reject); });
  let gone = false;
  ended.then(() => { gone = true; }, () => { gone = true; });
  p.stdin.on('error', () => { /* 'exit' follows */ });
  p.stdout.resume();
  p.stderr.resume();
  for (let at = 0; at < bytes.length && !gone; at += 262144) {
    if (!p.stdin.write(bytes.subarray(at, at + 262144))) await Promise.race([new Promise((r) => p.stdin.once('drain', r)), ended]);
    tell(`Copying the editor to the server… ${Math.floor(100 * at / bytes.length)}%`);
  }
  p.stdin.end();
  await ended;
  const st = await conn.stat(file);
  if (!st || st.size !== bytes.length) throw new Error('The upload of the extension server is incomplete. Try again.');
}

/** Installs into ~/.codesec/vscode-<version> unless it is there. `offer()` asks the user first; resolves null if they said no. */
async function install(conn, { version, commit, cache, get, tell, offer }) {
  const { dir: home } = await conn.list('.');
  const base = path.posix.join(home, '.codesec');
  const dir = path.posix.join(base, `vscode-${version}`);
  if (await conn.stat(path.posix.join(dir, 'complete'))) return dir;
  if (!await offer()) return null;
  const platform = await platformOf(conn);
  const bytes = await archive({ version, platform, cache, get, tell });
  await conn.mkdirp(base);
  const file = path.posix.join(base, `vscode-${version}.tar.gz`);
  await upload(conn, file, bytes, tell);
  tell('Unpacking the editor on the server…');
  const r = await conn.exec(`sh -c ${quote(`rm -rf ${quote(dir)} && mkdir -p ${quote(dir)} && gzip -dc ${quote(file)} | (cd ${quote(dir)} && tar -xf - --strip-components=1); rm -f ${quote(file)}; cd ${quote(dir)} && ./node --version && cat product.json`)}`);
  if (!/^v\d+\./.test(r.stdout)) throw new Error(`The extension server does not run there: ${r.stderr.trim().split('\n').pop() || 'no reason was given'}`);
  if (JSON.parse(r.stdout.slice(r.stdout.indexOf('{'))).commit !== commit) throw new Error('The extension server does not fit this version of CodeSec.');
  await conn.write(path.posix.join(dir, 'complete'), Buffer.from(version)); // last: only a whole copy counts
  return dir;
}

// Runs over there, in the server's own Node.js. The token comes in over stdin, so it is on no
// command line; when stdin ends, because the connection did, so does the server.
const RUNNER = `
const { spawn } = require('child_process'), fs = require('fs'), path = require('path');
const [home, data] = process.argv.slice(1);
fs.mkdirSync(data, { recursive: true, mode: 0o700 });
const file = path.join(data, 'token-' + process.pid);
let child = null, text = '';
const forget = () => fs.rmSync(file, { force: true });
const end = () => { forget(); if (child) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} } setTimeout(() => { if (child) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } process.exit(0); }, 1500); };
process.stdin.on('data', (d) => {
  if (child) return;
  text += d;
  if (!text.includes('\\n')) return;
  fs.writeFileSync(file, text.trim(), { mode: 0o600 });
  child = spawn(process.execPath, [path.join(home, 'out', 'server-main.js'), '--host', '127.0.0.1', '--port', '0', '--connection-token-file', file, '--server-data-dir', data, '--extensions-dir', path.join(data, 'extensions'), '--telemetry-level', 'off', '--accept-server-license-terms'], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  child.stdout.on('data', (o) => { process.stdout.write(o); if (String(o).includes('agent started')) forget(); });
  child.on('exit', (code) => { forget(); process.exit(code || 1); });
});
process.stdin.on('end', end); process.stdin.on('close', end);
for (const s of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(s, end);
process.stdout.on('error', end);
`;

/** Makes a port over there reachable on this computer, and only on it. */
async function forward(open, wanted) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => { /* 'close' follows */ });
    open().then(({ stdin, stdout }) => {
      stdin.on('error', () => socket.destroy());
      stdout.on('error', () => socket.destroy());
      stdout.on('close', () => socket.destroy());
      socket.on('close', () => stdin.end());
      socket.pipe(stdin);
      stdout.pipe(socket);
    }, () => socket.destroy());
  });
  await new Promise((resolve, reject) => {
    server.once('error', (err) => { if (err.code === 'EADDRINUSE') server.listen(0, '127.0.0.1'); else reject(err); });
    server.once('listening', resolve);
    server.listen(wanted, '127.0.0.1');
  });
  return { port: server.address().port, close() { server.close(); for (const s of sockets) s.destroy(); } };
}

/**
 * conn: a connection of ssh.js or containers.js. id: its name. bin: the codesec command over there.
 * Resolves { stop, authority, token }, or null if the user did not want it.
 */
async function start({ conn, id, bin, version, commit, cache, get, tell = () => {}, offer = async () => true, onExit = () => {} }) {
  const home = await install(conn, { version, commit, cache, get, tell, offer });
  if (!home) return null;
  tell('Starting the editor on the server…');
  const token = crypto.randomBytes(24).toString('hex');
  const data = path.posix.join(path.posix.dirname(home), 'vscode-data');
  // A login shell, so that extensions find the programs the user has there.
  const child = await conn.stream(`sh -lc ${quote(`exec ${quote(path.posix.join(home, 'node'))} -e ${quote(RUNNER)} ${quote(home)} ${quote(data)}`)}`);
  let tunnel = null;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (tunnel) tunnel.close();
    child.stdin.end();
  };
  child.stdin.on('error', () => { /* 'exit' follows */ });
  try {
    const port = await new Promise((resolve, reject) => {
      let log = '';
      const read = (d) => { if (log.length < 20000) log += d; const m = /listening on (\d+)/.exec(log); if (m && log.includes('agent started')) resolve(Number(m[1])); };
      child.stdout.setEncoding('utf8').on('data', read);
      child.stderr.on('data', read);
      child.on('error', reject);
      child.on('exit', (code) => reject(new Error(`The extension server stopped (code ${code}). ${log.trim().slice(-400)}`)));
      setTimeout(() => reject(new Error('The extension server did not start in time.')), 60000).unref();
      child.stdin.write(`${token}\n`);
    });
    // The name and port stay the same for a server, as VS Code remembers trust and open files by them.
    const hash = crypto.createHash('sha256').update(id).digest('hex');
    tunnel = await forward(() => conn.tunnel(port, bin), 48000 + parseInt(hash.slice(0, 6), 16) % 1000);
    child.on('exit', () => { const was = stopped; stop(); if (!was) onExit(); });
    if (child.exitCode !== null) throw new Error('The extension server stopped.');
    return { stop, token, authority: `s${hash.slice(0, 16)}.localhost:${tunnel.port}` }; // *.localhost is always this computer
  } catch (err) { stop(); throw err; }
}

module.exports = { start, install, platformOf, archive, forward };
