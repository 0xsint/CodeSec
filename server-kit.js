'use strict';
// Puts CodeSec's command-line version (server/codesec.js) and the user's config on a server.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { mapLimit } = require('./ssh');
const { quote } = require('./remote');

const FILES = ['server/codesec.js', 'server/agent.js', 'backend.js', 'git.js', 'console-window.js', 'runtime.js', 'ws-client.js', 'shellrun.js', 'terminals.js', 'complete.js', 'mcp.js', 'outside.js', 'settings.js', 'files.js', 'ghost-context.js', 'scan-worker.js', 'lint.js', 'lint-tools.js', 'msvc.js', 'collab.js', 'live-docs.js', 'secrets.js', 'detect.js', 'ui/live-ot.js', 'ui/guest.html', 'ui/invite.png', 'package.json'];
const FOLDERS = ['engine', 'node_modules/acorn', 'node_modules/acorn-jsx', 'node_modules/luaparse'];
const MIN_NODE = 18;

/** Only settings that mean something on a server; never tokens, keys, or paths of this computer. */
function configFor(settings) {
  const { minimumSeverity, disabledRules, exclude, cve, lint, build, test } = settings;
  return { minimumSeverity, disabledRules, exclude, cve, lint, build, test };
}

function kitFiles(base = __dirname) {
  const out = [...FILES];
  const walk = (rel) => {
    for (const e of fs.readdirSync(path.join(base, rel), { withFileTypes: true })) {
      if (e.isDirectory()) walk(`${rel}/${e.name}`); else out.push(`${rel}/${e.name}`);
    }
  };
  FOLDERS.forEach(walk);
  return out;
}

/** Changes whenever any file of the kit does, so that a server with an older one is updated. */
let version = null;
function kitVersion() {
  if (!version) {
    const hash = crypto.createHash('sha256');
    for (const rel of kitFiles()) hash.update(rel).update(fs.readFileSync(path.join(__dirname, rel)));
    version = hash.digest('hex').slice(0, 16);
  }
  return version;
}

/** What is installed: { bin, current } or null. */
async function installed(conn) {
  const dir = path.posix.join((await conn.list('.')).dir, '.codesec');
  const bin = path.posix.join(dir, 'bin/codesec');
  if (!await conn.stat(bin)) return null;
  const there = await conn.call('readFile', path.posix.join(dir, 'version')).then(String, () => '');
  return { bin, current: there === kitVersion() };
}

/** { file, major } of the best Node.js there, or null. */
async function findNode(conn, home) {
  const read = (text) => [...String(text).matchAll(/(\/\S*)\s+v(\d+)\./g)].map((m) => ({ file: m[1], major: Number(m[2]) })).sort((a, b) => b.major - a.major)[0] || null;
  // A login shell, so that a Node.js set up in the user's profile is found.
  const login = read((await conn.exec('sh -lc "command -v node && node --version"')).stdout);
  if (login && login.major >= MIN_NODE) return login;
  // nvm and others set themselves up for interactive shells only; the last is our own copy.
  const places = `"$HOME"/.nvm/versions/node/*/bin/node /usr/local/bin/node /opt/homebrew/bin/node ${quote(path.posix.join(home, '.codesec/node/bin/node'))}`;
  const other = read((await conn.exec(`sh -c ${quote(`for n in ${places}; do [ -x "$n" ] && echo "$n $("$n" --version)"; done; true`)}`)).stdout);
  return other && (!login || other.major > login.major) ? other : login;
}

const NODE_SITE = 'https://nodejs.org/dist/latest-v22.x/';
/** Puts the official Node.js into ~/.codesec/node. This computer downloads and checks it, so the server needs no internet access. */
async function addNode(conn, home, get = fetch) {
  const [system, machine] = (await conn.exec('uname -sm')).stdout.trim().split(' ');
  const os = { Linux: 'linux', Darwin: 'darwin' }[system];
  const cpu = { x86_64: 'x64', amd64: 'x64', aarch64: 'arm64', arm64: 'arm64' }[machine];
  if (!os || !cpu) throw new Error(`There is no ready-made Node.js for this server (${system} ${machine}). Install version ${MIN_NODE} or newer there, then try again.`);
  const load = async (name) => { const r = await get(NODE_SITE + name); if (!r.ok) throw new Error(`Could not download Node.js: ${r.status}`); return Buffer.from(await r.arrayBuffer()); };
  const line = (await load('SHASUMS256.txt')).toString().split('\n').map((l) => l.trim().split(/\s+/)).find(([, name]) => new RegExp(`^node-v[\\d.]+-${os}-${cpu}\\.tar\\.gz$`).test(name || ''));
  if (!line) throw new Error('nodejs.org lists no download for this server.');
  const bytes = await load(line[1]);
  if (crypto.createHash('sha256').update(bytes).digest('hex') !== line[0]) throw new Error('The Node.js download is damaged. Try again.');
  const dir = path.posix.join(home, '.codesec/node');
  const archive = path.posix.join(home, '.codesec/node.tar.gz');
  await conn.mkdirp(dir);
  await conn.write(archive, bytes);
  const r = await conn.exec(`sh -c ${quote(`cd ${quote(dir)} && gzip -dc ../node.tar.gz | tar -xf - --strip-components=1; rm -f ../node.tar.gz; ./bin/node --version`)}`);
  const m = /^v(\d+)\./m.exec(r.stdout);
  if (!m) throw new Error(`The official Node.js does not run on this server (${r.stderr.trim().split('\n').pop() || 'no reason given'}). Install Node.js ${MIN_NODE} or newer there, then try again.`);
  return { file: path.posix.join(dir, 'bin/node'), major: Number(m[1]) };
}

/** Installs into ~/.codesec. `offerNode()` resolves whether Node.js may be added when it is missing. Resolves with { dir, bin, node } or throws with what is missing. */
async function install(conn, settings, onProgress = () => {}, offerNode = async () => false) {
  const system = await conn.exec('uname -s');
  if (system.code !== 0) throw new Error('This needs a Linux, macOS or BSD server.');
  const { dir: home } = await conn.list('.');
  let node = await findNode(conn, home);
  if (!node || node.major < MIN_NODE) {
    if (!await offerNode(node && node.major)) throw new Error(`The server needs Node.js ${MIN_NODE} or newer for this${node ? `; it has version ${node.major}` : ', and none was found'}. Install it there, then try again.`);
    node = await addNode(conn, home);
  }
  const dir = path.posix.join(home, '.codesec');
  const files = kitFiles();
  for (const d of [...new Set(['bin', ...files.map((f) => path.posix.dirname(f))])].sort()) await conn.mkdirp(path.posix.join(dir, d));
  let done = 0;
  await mapLimit(files, 6, async (rel) => {
    await conn.write(path.posix.join(dir, rel), fs.readFileSync(path.join(__dirname, rel)));
    onProgress({ done: ++done, total: files.length });
  });
  await conn.write(path.posix.join(dir, 'config.json'), Buffer.from(JSON.stringify(configFor(settings), null, 1)));
  await conn.write(path.posix.join(dir, 'bin/codesec'), Buffer.from(`#!/bin/sh\nexec ${quote(node.file)} ${quote(path.posix.join(dir, 'server/codesec.js'))} "$@"\n`));
  await conn.call('chmod', path.posix.join(dir, 'bin/codesec'), 0o755);
  await conn.write(path.posix.join(dir, 'version'), Buffer.from(kitVersion())); // last: only a complete copy counts
  return { dir, bin: path.posix.join(dir, 'bin/codesec'), node: String(node.major) };
}

module.exports = { install, installed, addNode, configFor, kitFiles, kitVersion };
