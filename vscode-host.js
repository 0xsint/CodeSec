'use strict';
// Runs VS Code extensions for the editor (ui/workbench.js). Extensions need VS Code's extension host; this
// starts VSCodium's server (vscode-server/, MIT), which has one, and serves the page that talks
// to it (vscode-ui-dist/, built from vscode-ui/). Both only listen on this computer, and the
// server answers nobody without the token made here at each start.
// Kept free of Electron so it is testable.
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');

const PORT = 47821; // kept the same, as the page's own settings are stored by address
const PORTS = '47831-47850'; // the first free one, so mostly the same: VS Code remembers trust and open files by it
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ttf': 'font/ttf', '.woff2': 'font/woff2', '.wasm': 'application/wasm', '.mp3': 'audio/mpeg' };

/** Serves the files of `root`, and nothing else. */
function servePage(root, port) {
  const server = http.createServer((req, res) => {
    let full;
    try { full = path.join(root, decodeURIComponent(new URL(req.url, 'http://localhost').pathname)); } catch { res.writeHead(400).end(); return; }
    if (full.endsWith(path.sep)) full = path.join(full, 'index.html');
    if (!full.startsWith(root + path.sep) || full.includes('\0')) { res.writeHead(404).end(); return; }
    fs.createReadStream(full)
      .once('open', () => res.writeHead(200, { 'content-type': TYPES[path.extname(full).toLowerCase()] || 'application/octet-stream', 'x-content-type-options': 'nosniff', 'cache-control': 'no-cache' }))
      .once('error', () => { if (!res.headersSent) res.writeHead(404); res.end(); })
      .pipe(res);
  });
  return new Promise((resolve, reject) => {
    server.once('error', (err) => { if (err.code === 'EADDRINUSE' && port) server.listen(0, '127.0.0.1'); else reject(err); });
    server.once('listening', () => resolve(server));
    server.listen(port, '127.0.0.1');
  });
}

/** Which VS Code the server in `home` and the page are from. */
function product(home) {
  const { commit, version } = JSON.parse(fs.readFileSync(path.join(home, 'product.json'), 'utf8'));
  return { commit, version };
}
/** The page, for any number of servers: { origin, close, url(server, folder, extra) } with server = { authority, token, commit }. */
async function startPage({ dir, port = PORT }) {
  const page = await servePage(path.join(dir, 'vscode-ui-dist'), port);
  const origin = `http://localhost:${page.address().port}`;
  return {
    origin, close: () => page.close(),
    url({ authority, token, commit }, folder, extra = {}) {
      const where = folder ? `/${folder.replace(/\\/g, '/').replace(/^\//, '')}` : null;
      return `${origin}/index.html#${encodeURIComponent(JSON.stringify({ authority, token, commit, folder: where, parent: '*', ...extra }))}`;
    },
  };
}

/** `home`: the server's folder. `data`: where extensions and their settings are kept. */
async function start({ home, data, onExit = () => {} }) {
  const { commit } = product(home);
  const token = crypto.randomBytes(24).toString('hex');
  fs.mkdirSync(data, { recursive: true });
  const tokenFile = path.join(data, `token-${process.pid}`); // in a file, as other programs can read command lines
  fs.writeFileSync(tokenFile, token, { mode: 0o600 });
  const child = cp.spawn(path.join(home, process.platform === 'win32' ? 'node.exe' : 'node'), [
    path.join(home, 'out', 'server-main.js'), '--host', '127.0.0.1', '--port', PORTS, '--connection-token-file', tokenFile,
    '--server-data-dir', data, '--extensions-dir', path.join(data, 'extensions'), '--telemetry-level', 'off', '--accept-server-license-terms',
  ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  const stop = () => {
    if (child.exitCode !== null || !child.pid) return;
    // With the extension hosts it started, and whatever those started.
    if (process.platform === 'win32') cp.spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }); else child.kill();
  };
  try {
    const serverPort = await new Promise((resolve, reject) => {
      let log = '';
      const read = (chunk) => { if (log.length < 20000) log += chunk; const m = /listening on (\d+)/.exec(log); if (m && log.includes('agent started')) resolve(Number(m[1])); }; // it reads the token file between the two
      child.stdout.setEncoding('utf8').on('data', read);
      child.stderr.setEncoding('utf8').on('data', read);
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`The extension server stopped (code ${code}). ${log.slice(-400)}`)));
      setTimeout(() => reject(new Error('The extension server did not start in time.')), 30000).unref();
    });
    child.once('exit', onExit);
    return { stop, token, commit, authority: `127.0.0.1:${serverPort}` };
  } catch (err) { stop(); throw err; } finally { fs.rmSync(tokenFile, { force: true }); }
}

module.exports = { start, startPage, product };
