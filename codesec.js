#!/usr/bin/env node
'use strict';
// CodeSec on a server, without its window. Installed over SSH into ~/.codesec by
// "set up CodeSec here"; uses the same engine, lint and sharing code as the app.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Worker } = require('worker_threads');
const { merge, DEFAULTS } = require('../settings');

const HELP = `codesec <command> [folder] [options]      (folder: the current one unless given)

  scan        find vulnerable code           --json, --fail (exit 1 on findings)
  lint        find code that cannot compile
  report      write codesec-report.md        --sarif for codesec-report.sarif
  map         describe the project: routes, inputs, dependencies
  deps        check dependencies for known CVEs (sends names and versions to osv.dev)
  build|test  run the project's build or tests
  share       edit the project in a browser  --write to allow changes, --port N
  config      show the settings transferred from your computer`;

const args = process.argv.slice(2);
const flag = (name) => args.includes(`--${name}`);
const valueOf = (name) => { const i = args.indexOf(`--${name}`); return i < 0 ? null : args[i + 1]; };
const plain = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--port');
const [command = 'help', folder = '.'] = plain;
const root = path.resolve(folder);

function settings() {
  let saved = {};
  try { saved = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'config.json'), 'utf8')); } catch { /* defaults */ }
  return merge(DEFAULTS, saved);
}
/** The app's own scan, in the same worker. */
function scan() {
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, '..', 'scan-worker.js'), { workerData: { root, only: null, settings: settings() } });
    worker.on('message', (m) => { if (m.done) resolve(m.done); });
    worker.on('error', reject);
  });
}

const commands = {
  help: () => console.log(HELP),
  config: () => console.log(JSON.stringify(settings(), null, 2)),
  async scan() {
    const { results, count } = await scan();
    if (flag('json')) console.log(JSON.stringify(results, null, 1));
    else {
      for (const { file, findings } of results) for (const f of findings) console.log(`${f.severity.toUpperCase().padEnd(8)} ${file}:${f.line + 1}  ${f.title} [${f.ruleId}]`);
      console.log(`${results.reduce((n, r) => n + r.findings.length, 0)} finding(s), ${count} file(s) scanned`);
    }
    if (flag('fail') && results.length) process.exitCode = 1;
  },
  async lint() {
    const s = settings();
    const { problems, toCheck } = await scan();
    const checked = s.lint.compilers ? await require('../lint-tools').createChecker()(root, toCheck) : [];
    const compiled = new Set(checked.map((c) => c.file));
    let n = 0;
    const print = (file, p) => { n++; console.log(`${p.severity.padEnd(8)} ${file}:${p.line + 1}:${p.col + 1}  ${p.message}`); };
    // A real compiler's word on syntax replaces the built-in guess.
    for (const r of problems) for (const p of r.problems) if (p.code !== 'syntax' || !compiled.has(r.file)) print(r.file, p);
    for (const r of checked) for (const p of r.problems) print(r.file, p);
    console.log(`${n} problem(s)`);
  },
  async report() {
    const { toMarkdown, toSarif } = require('../engine/report');
    const { results } = await scan();
    const file = path.join(root, flag('sarif') ? 'codesec-report.sarif' : 'codesec-report.md');
    fs.writeFileSync(file, flag('sarif') ? toSarif(results) : toMarkdown(results).replace('# CodeProtection report', '# CodeSec report'));
    console.log(`wrote ${file}`);
  },
  async map() {
    const ORDER = ['critical', 'high', 'medium', 'low'];
    const { results, info } = await scan();
    if (!info) throw new Error('This project could not be mapped.');
    const findingsByFile = results.map((r) => ({ file: r.file, count: r.findings.length, worst: ORDER[Math.min(...r.findings.map((f) => ORDER.indexOf(f.severity)))] })).sort((a, b) => b.count - a.count);
    console.log(require('../engine/project').buildProjectMap({ ...info, portLive: null, findingsByFile }));
  },
  async deps() {
    const osv = require('../engine/osv');
    const { info } = await scan();
    const deps = info ? info.deps : [];
    const known = osv.queryableDeps(deps);
    if (!known.length) return console.log('No dependencies with a concrete version were found.');
    console.log(osv.toMarkdown(await osv.queryOsv(deps, { endpoint: settings().cve.endpoint }), known.length));
  },
  // The next three are not for people: the app uses them for a folder opened on the server.
  agent() {
    widenPath();
    for (const k of ['log', 'info', 'debug']) console[k] = console.error; // stdout is for messages only
    require('./agent').serve(process.stdin, process.stdout);
  },
  claude() { // codesec claude <folder> <its arguments>
    widenPath();
    const child = require('child_process').spawn('claude', args.slice(2), { cwd: root, stdio: 'inherit' });
    child.on('error', () => { console.error('Claude Code is not installed on the server. See https://code.claude.com/docs/en/setup'); process.exitCode = 127; });
    child.on('exit', (code) => process.exit(code === null ? 1 : code));
    for (const signal of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(signal, () => child.kill(signal));
  },
  relay() { // codesec relay --port N: stdin and stdout to a port of this machine
    const socket = require('net').connect(Number(valueOf('port')), '127.0.0.1');
    socket.on('error', () => process.exit(1));
    socket.on('close', () => process.exit(0));
    process.stdin.pipe(socket);
    socket.pipe(process.stdout);
  },
  build: () => runScript('build'),
  test: () => runScript('test'),
  share() {
    const port = Number(valueOf('port') || 0);
    const handle = require('../collab').createServer(root, { readOnly: !flag('write') });
    handle.server.on('error', (err) => { console.error(err.message); process.exit(1); });
    // This server may face the internet, so only an SSH tunnel leads here.
    handle.server.listen(port, '127.0.0.1', () => {
      const p = handle.server.address().port;
      console.log(`Sharing ${root} (${flag('write') ? 'can be edited' : 'read only'}). On your computer, run\n\n  ssh -L ${p}:127.0.0.1:${p} ${os.userInfo().username}@<this server>\n\nand open http://127.0.0.1:${p}/?token=${handle.token}\n\nCtrl+C stops sharing.`);
    });
  },
};

/** npm and Claude Code are often only on the PATH of an interactive login. */
function widenPath() {
  process.env.PATH = [process.env.PATH, path.dirname(process.execPath), path.join(os.homedir(), '.local/bin')].filter(Boolean).join(path.delimiter);
}

function runScript(kind) {
  const line = settings()[kind].command || require('../detect').detectCommand(root, kind);
  if (!line) throw new Error(`No ${kind} command was found for this project.`);
  console.log(`$ ${line}`);
  const child = require('child_process').spawn(line, { cwd: root, shell: true, stdio: 'inherit' });
  child.on('close', (code) => { process.exitCode = code === null ? 1 : code; });
}

(async () => {
  if (!Object.prototype.hasOwnProperty.call(commands, command)) throw new Error(`Unknown command "${command}".\n\n${HELP}`);
  if (command !== 'help' && command !== 'config' && !(fs.existsSync(root) && fs.statSync(root).isDirectory())) throw new Error(`Not a folder: ${root}`);
  await commands[command]();
})().catch((err) => { console.error(err.message); process.exitCode = 1; });
