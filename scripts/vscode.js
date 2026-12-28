'use strict';
// Gets the two parts of the editor that are not in the source: vscode-server/, VSCodium's server
// for the system this runs on, and vscode-ui-dist/, the page built from vscode-ui/. See VSCODE.md.
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { archive } = require('../vscode-remote');

const VERSION = '1.121.03429'; // the same VS Code version as the packages in vscode-ui/package.json
const app = path.join(__dirname, '..');
const run = (cmd, args, options) => { const r = cp.spawnSync(cmd, args, { stdio: 'inherit', ...options }); if (r.error) throw r.error; if (r.status) throw new Error(`${cmd} stopped with code ${r.status}`); };

/** Without this, nothing is watched on Windows in a project with a folder that starts with a digit in its path. */
function fixWatcher(home) {
  const file = path.join(home, 'node_modules', '@parcel', 'watcher', 'wrapper.js');
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes(".replace(/\\\\/g, '/')")) return;
  const fixed = text.replace(/picomatch\.makeRe\(value,/, "picomatch.makeRe(process.platform === 'win32' ? value.replace(/\\\\/g, '/') : value,");
  if (fixed === text) throw new Error('The file watcher of the new server is different: see VSCODE.md.');
  fs.writeFileSync(file, fixed);
}

async function server() {
  const home = path.join(app, 'vscode-server');
  const exe = path.join(home, process.platform === 'win32' ? 'node.exe' : 'node');
  let have = '';
  try { have = JSON.parse(fs.readFileSync(path.join(home, 'product.json'), 'utf8')).version; } catch { /* not here yet */ }
  if (have !== VERSION || !fs.existsSync(exe)) {
    const cache = process.env.CODESEC_DOWNLOADS || path.join(os.tmpdir(), 'codesec-downloads');
    const platform = `${process.platform}-${process.arch}`;
    let last = '';
    await archive({ version: VERSION, platform, cache, tell: (t) => { if (/0%$/.test(t) && t !== last) console.log(last = t); } });
    fs.rmSync(home, { recursive: true, force: true });
    fs.mkdirSync(home, { recursive: true });
    // Windows has a tar of its own that knows its paths; another one may come first on PATH.
    const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : 'tar';
    run(tar, ['-xzf', path.join(cache, `vscodium-reh-${platform}-${VERSION}.tar.gz`), '-C', home, ...(process.platform === 'win32' ? [] : ['--strip-components=1'])]);
  }
  fixWatcher(home);
}

function page() {
  const ui = path.join(app, 'vscode-ui');
  if (fs.existsSync(path.join(app, 'vscode-ui-dist', 'index.html')) && !process.argv.includes('--build')) return;
  const shell = process.platform === 'win32'; // npm is a .cmd there
  if (!fs.existsSync(path.join(ui, 'node_modules'))) run('npm', ['ci', '--no-audit', '--no-fund'], { cwd: ui, shell });
  run('npm', ['run', 'build'], { cwd: ui, shell });
}

server().then(page).then(() => console.log('Editor: OK, the server and the page are there.')).catch((err) => { console.error(err.message); process.exit(1); });
