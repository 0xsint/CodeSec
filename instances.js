'use strict';
// What several CodeSec windows running at once must not share. Each is a program of its own;
// settings, extensions and Claude's memory are common to all of them.
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const path = require('path');

const PREFIX = 'codesec-window-';

function isRunning(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err.code === 'EPERM'; }
}

/**
 * The browser data (cache, storage) of a window that is not the first: Chromium's cannot be used by
 * two programs. It gets the first window's key (`data`/Local State), or it could not read the saved
 * Claude key; Windows only lets this user open that. Also clears away what windows that are closed by now left in `temp`.
 */
function sessionFolder(temp, data, pid = process.pid) {
  let names = [];
  try { names = fs.readdirSync(temp); } catch { /* made below */ }
  for (const name of names) {
    const old = new RegExp(`^${PREFIX}(\\d+)$`).exec(name);
    if (!old || Number(old[1]) === pid || isRunning(Number(old[1]))) continue;
    try { fs.rmSync(path.join(temp, name), { recursive: true, force: true }); } catch { /* next time */ }
  }
  const dir = path.join(temp, `${PREFIX}${pid}`);
  fs.mkdirSync(dir, { recursive: true });
  try { fs.copyFileSync(path.join(data, 'Local State'), path.join(dir, 'Local State')); } catch { /* CodeSec has not been used before */ }
  return dir;
}

/**
 * Takes something only one window may use, `name`, for those with the same `data` folder. Resolves
 * with a function that gives it back, or null if another has it. The system frees it after a crash.
 */
function claim(name, data) {
  const id = `codesec-${crypto.createHash('sha256').update(`${data}\0${name}`).digest('hex').slice(0, 24)}`;
  return new Promise((resolve) => {
    const server = net.createServer((s) => s.destroy());
    server.once('error', (err) => resolve(err.code === 'EADDRINUSE' ? null : () => {})); // if this cannot be told, do not stand in the way
    server.listen(process.platform === 'win32' ? `\\\\?\\pipe\\${id}` : `\0${id}`, () => {
      server.unref();
      resolve(() => server.close());
    });
  });
}

/** The public address ngrok gave to `port`, from its answers for each ngrok running here. */
function tunnelFor(answers, port) {
  const all = answers.flatMap((a) => (a && a.tunnels) || []);
  const mine = all.find((t) => String(t.public_url).startsWith('https://') && new RegExp(`(^|:)${port}/?$`).test(String(t.config && t.config.addr)));
  return mine ? mine.public_url : null;
}

module.exports = { sessionFolder, claim, tunnelFor };
