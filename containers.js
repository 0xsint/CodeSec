'use strict';
// Docker and Podman containers (dev containers among them) and WSL, offered the way ssh.js
// offers a server: the same window browses them and the same agent (server/agent.js) runs
// in them. All of it goes through the docker, podman or wsl.exe program on this computer.
const cp = require('child_process');
const { EventEmitter } = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pipeline } = require('stream/promises');
const { Connection } = require('./ssh');
const { which } = require('./lint-tools');
const { createTerminal } = require('./claude-terminal');

const quote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
const NO_SUCH_FILE = 2; // as in SFTP

/** Runs a program of this computer; resolves { code, stdout, stderr }, with stdout as a Buffer. */
function run(file, args, { input, cwd, onLine, timeout } = {}) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn(file, args, { windowsHide: true, cwd, timeout, shell: /\.cmd$/i.test(file) });
    const out = [];
    let stderr = '';
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => { stderr += d; if (onLine) String(d).split(/\r?\n/).filter(Boolean).forEach(onLine); });
    child.on('error', (err) => reject(new Error(`Could not start ${path.basename(file)}: ${err.message}`)));
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out), stderr }));
    child.stdin.on('error', () => { /* it ended early; its exit code says why */ });
    child.stdin.end(input);
  });
}

/** `prefix(tty)` gives the arguments of `file` that run a program over there. */
class ContainerConnection extends Connection {
  constructor(id, file, prefix) {
    super({ id }, { checkHost: null });
    this.file = file;
    this.prefix = prefix;
    this.sftp = true; // always reachable; nothing is kept open
    this.container = true;
    this.children = new Set(); // what was started over there and still runs
  }

  /** Whether `other` leads to the same place. */
  same(other) { return !!other && !!other.container && other.file === this.file && other.prefix(false).join('\0') === this.prefix(false).join('\0'); }

  close() {
    super.close();
    for (const child of this.children) child.kill();
  }

  async ensure() { if (this.closed) throw new Error('Disconnected.'); return true; }

  async raw(command, options) {
    await this.ensure();
    return run(this.file, [...this.prefix(false), 'sh', '-c', command], options);
  }

  async exec(command) {
    const { code, stdout, stderr } = await this.raw(command);
    return { code, stdout: stdout.toString('utf8'), stderr };
  }

  async stream(command) {
    await this.ensure();
    const child = cp.spawn(this.file, [...this.prefix(false), 'sh', '-c', command], { windowsHide: true });
    this.children.add(child);
    child.on('close', () => this.children.delete(child));
    child.on('error', () => this.children.delete(child)); // 'exit' does not follow, but the streams close
    return child;
  }

  async tunnel(port, bin) { return this.stream(`exec ${quote(bin)} relay --port ${Number(port)}`); }

  /** Like an SSH shell channel: data and close events, write(), end() and setWindow(). */
  async shell(size = {}, command = 'cd; if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi') {
    await this.ensure();
    const stream = new EventEmitter();
    const terminal = createTerminal({
      program: () => ({ file: this.file, args: [...this.prefix(true), 'sh', '-c', command] }),
      onData: (d) => stream.emit('data', Buffer.from(d)),
      onExit: (code) => { stream.emit('exit', code); stream.emit('close'); },
    });
    Object.assign(stream, {
      write: (d) => terminal.write(d),
      end: () => { if (terminal.running()) { terminal.stop(); stream.emit('close'); } },
      setWindow: (rows, cols) => terminal.resize(cols, rows),
    });
    await terminal.start({ root: os.homedir(), ...size });
    return stream;
  }

  /** The SFTP calls that ssh.js and the server window make, done with a shell. */
  async call(name, ...args) {
    const sh = async (script, input, ...params) => {
      const r = await this.raw(`set -- ${params.map(quote).join(' ')}; ${script}`, { input });
      if (r.code === 0) return r.stdout;
      const why = r.stderr.trim().split('\n').pop() || `exit code ${r.code}`;
      const missing = /No such file|can't cd to/i.test(why);
      const err = new Error(missing ? `Not found: ${params[0]}` : why);
      if (missing) err.code = NO_SUCH_FILE;
      throw err;
    };
    const parse = (line) => { const [mode, size, mtime] = line.split(' '); return { mode: parseInt(mode, 16), size: Number(size), mtime: Number(mtime) }; };
    const [p] = args;
    switch (name) {
      case 'realpath': return (await sh(p === '.' ? 'cd && pwd -P' : 'cd "$1" && pwd -P', undefined, p)).toString().replace(/\n$/, '');
      case 'stat': return parse((await sh('stat -L -c "%f %s %Y" -- "$1"', undefined, p)).toString());
      case 'readdir': {
        // A pattern that matches nothing stays as it is and stat reports it; that is not an error here.
        const text = (await sh('cd "$1" && { stat -c "%f %s %Y %n" -- ./* ./.[!.]* ./..?* 2>/dev/null || true; }', undefined, p)).toString();
        return text.split('\n').flatMap((line) => {
          const m = /^([0-9a-f]+ \d+ -?\d+) \.\/(.+)$/.exec(line);
          return m ? [{ filename: m[2], attrs: parse(m[1]) }] : [];
        });
      }
      case 'readFile': return sh('cat -- "$1"', undefined, p);
      case 'writeFile': return sh('cat > "$1"', args[1], p);
      case 'mkdir': return sh('mkdir -- "$1"', undefined, p);
      case 'rmdir': return sh('rmdir -- "$1"', undefined, p);
      case 'unlink': return sh('rm -- "$1"', undefined, p);
      case 'rename': return sh('mv -- "$1" "$2"', undefined, p, args[1]);
      case 'chmod': return sh('chmod "$2" "$1"', undefined, p, args[1].toString(8));
      case 'fastGet': return this.copy(`cat -- ${quote(p)}`, (child) => pipeline(child.stdout, fs.createWriteStream(args[1])));
      case 'fastPut': return this.copy(`cat > ${quote(args[1])}`, (child) => pipeline(fs.createReadStream(p), child.stdin));
      default: throw new Error(`Not possible here: ${name}`);
    }
  }

  async copy(command, transfer) {
    const child = await this.stream(command);
    let why = '';
    child.stderr.on('data', (d) => { why += d; });
    const ended = new Promise((resolve) => { child.on('close', resolve); });
    const failed = await transfer(child).then(() => null, (err) => err);
    const code = await ended;
    if (code !== 0) throw new Error(why.trim() || `The copy failed (exit code ${code}).`);
    if (failed) throw failed;
  }
}

const engines = () => ['docker', 'podman'].map((name) => ({ name, file: which(name) })).filter((e) => e.file);
function engine(name) {
  const e = engines().find((x) => x.name === name);
  if (!e) throw new Error(`${name} was not found on this computer.`);
  return e;
}
const checked = async (file, args, options) => {
  const r = await run(file, args, options);
  if (r.code !== 0) throw new Error(r.stderr.trim().split('\n').pop() || `${path.basename(file)} failed (exit code ${r.code}).`);
  return r.stdout.toString('utf8');
};

/** One line of `docker ps --format json`, or one entry of Podman's. */
function describeContainer(engineName, c) {
  const labels = typeof c.Labels === 'string' ? Object.fromEntries(c.Labels.split(',').map((l) => l.split(/=(.*)/s).slice(0, 2))) : c.Labels || {};
  return {
    kind: engineName, id: String(c.ID || c.Id), name: String([].concat(c.Names)[0]).split(',')[0], image: String(c.Image || ''),
    running: /^(running|up)/i.test(c.State || c.Status || ''), folder: labels['devcontainer.local_folder'] || '',
  };
}
/** What `wsl --list --quiet` prints, without Docker's own distributions. */
const parseDistros = (bytes) => bytes.toString('utf16le').replace(/^\ufeff/, '').split(/\r?\n/).map((s) => s.trim()).filter((s) => s && !/^docker-desktop/.test(s));

/** Every container and WSL distribution of this computer: { items, notes } (notes: which program did not answer, and why). */
async function discover() {
  const items = [];
  const notes = [];
  await Promise.all([
    ...engines().map(async ({ name, file }) => {
      try {
        const text = await checked(file, ['ps', '-a', '--format', '{{json .}}'], { timeout: 15000 });
        for (const line of text.split('\n')) if (line.trim()) items.push(describeContainer(name, JSON.parse(line)));
      } catch (err) { notes.push(`${name} did not answer. Is it running? (${err.message.slice(0, 200)})`); }
    }),
    (async () => {
      if (process.platform !== 'win32') return;
      const file = which('wsl');
      const r = file && await run(file, ['--list', '--quiet'], { timeout: 15000 }).catch(() => null);
      if (r && r.code === 0) for (const name of parseDistros(r.stdout)) items.push({ kind: 'wsl', id: name, name, image: '', running: true, folder: '' });
    })(),
  ]);
  if (!engines().length) notes.push('Docker or Podman was not found on this computer.');
  items.sort((a, b) => !!b.folder - !!a.folder || b.running - a.running || a.name.localeCompare(b.name));
  return { items, notes };
}

/** Whom to be and where to start in a container, from `docker inspect`. */
function startingPoint(info) {
  const labels = (info.Config && info.Config.Labels) || {};
  let user = '';
  try { for (const part of [].concat(JSON.parse(labels['devcontainer.metadata'] || '[]'))) user = part.remoteUser || part.containerUser || user; } catch { /* not made by a dev container tool */ }
  const same = (p) => String(p || '').replace(/\\/g, '/').replace(/^\/(run\/desktop\/mnt\/host|host_mnt|mnt)\/([a-z])\//i, '$2:/').replace(/\/$/, '').toLowerCase();
  const local = labels['devcontainer.local_folder'];
  const mount = local && (info.Mounts || []).find((m) => same(m.Source) === same(local));
  return { user, dir: (mount && mount.Destination) || (info.Config && info.Config.WorkingDir) || '.' };
}

/** Connects to one entry of discover(), starting a stopped container. Resolves { conn, dir }. */
async function connect({ kind, id, name }) {
  if (kind === 'wsl') {
    const file = which('wsl');
    if (!file) throw new Error('WSL was not found on this computer.');
    const conn = new ContainerConnection(`wsl:${name}`, file, () => ['--distribution', name, '--exec']);
    return { conn, dir: '.' };
  }
  const { file } = engine(kind);
  if (!/^[\w.-]+$/.test(id)) throw new Error('Not a container.');
  const inspect = async () => JSON.parse(await checked(file, ['inspect', '--type', 'container', id]))[0];
  let info = await inspect();
  if (!info.State.Running) { await checked(file, ['start', id]); info = await inspect(); }
  const { user, dir } = startingPoint(info);
  const conn = new ContainerConnection(`${kind}:${String(info.Name).replace(/^\//, '')}`, file, (tty) => ['exec', tty ? '-it' : '-i', ...(user ? ['--user', user] : []), id]);
  return { conn, dir };
}

/** The last line the dev container tool prints is its answer, as JSON. */
function parseUp(text) {
  for (const line of text.trim().split('\n').reverse()) { try { const r = JSON.parse(line); if (r.outcome) return r; } catch { /* a log line */ } }
  return null;
}
const hasConfig = (folder) => ['.devcontainer/devcontainer.json', '.devcontainer.json'].some((f) => fs.existsSync(path.join(folder, f)))
  || (() => { try { return fs.readdirSync(path.join(folder, '.devcontainer')).some((d) => fs.existsSync(path.join(folder, '.devcontainer', d, 'devcontainer.json'))); } catch { return false; } })();

/** Builds and starts the dev container a folder describes, with the reference tool. Resolves { conn, dir }. */
async function up(folder, onLine) {
  engine('docker');
  // It runs in the folder, so the folder's name never becomes part of a command line.
  const r = await run(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['--yes', '@devcontainers/cli', 'up', '--workspace-folder', '.'], { cwd: folder, onLine });
  const answer = parseUp(r.stdout.toString('utf8'));
  if (!answer || answer.outcome !== 'success') throw new Error(`The dev container did not start: ${(answer && (answer.description || answer.message)) || r.stderr.trim().split('\n').pop() || 'npx failed. Is Node.js installed here?'}`);
  const { conn, dir } = await connect({ kind: 'docker', id: answer.containerId });
  return { conn, dir: answer.remoteWorkspaceFolder || dir };
}

module.exports = { ContainerConnection, discover, connect, up, hasConfig, describeContainer, parseDistros, startingPoint, parseUp };
