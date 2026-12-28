'use strict';
// Windows shares (SMB) and Remote Desktop. Windows itself does the work: a share
// is opened by its \\server\share path, and Remote Desktop by mstsc.
const cp = require('child_process');
const fs = require('fs');
const path = require('path');

/** `input` as \\server\share[\folder]; also takes smb:// and forward slashes. */
function normalizeShare(input) {
  const s = String(input || '').trim().replace(/^smb:/i, '').replace(/\//g, '\\').replace(/\\+$/, '');
  const m = /^\\\\([^\\:*?"<>|\s]+)\\([^\\:*?"<>|]+)((?:\\[^\\:*?"<>|]+)*)$/.exec(s);
  if (!m || m[1] === '.' || m[1] === '?' || m[3].split('\\').includes('..')) throw new Error('Enter a share as \\\\server\\share or \\\\server\\share\\folder.');
  return { root: `\\\\${m[1]}\\${m[2]}`, path: s };
}

// The sign-in goes in over stdin, so the password never shows up in a command line.
const MAP = `$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.Encoding]::UTF8
$i=[Console]::In.ReadToEnd()|ConvertFrom-Json
try { New-SmbMapping -RemotePath $i.share -UserName $i.user -Password $i.password -Persistent $false | Out-Null } catch { [Console]::Error.Write($_.Exception.Message); exit 1 }`;

/** Signs in to a share for this Windows session. */
function signIn(share, user, password) {
  return new Promise((resolve, reject) => {
    const child = cp.spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', MAP], { windowsHide: true });
    let err = '';
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Could not sign in to ${share}: ${err.trim() || 'Windows gave no reason'}`))));
    child.stdin.on('error', () => { /* it ended early; reported on close */ });
    child.stdin.end(JSON.stringify({ share, user, password }));
  });
}

/** Opens a share, signing in first when a user is given. Resolves with the folder's path. */
async function openShare({ share, user, password }) {
  const target = normalizeShare(share);
  if (user) await signIn(target.root, String(user), String(password || ''));
  try { await fs.promises.readdir(target.path); } catch (err) {
    throw new Error(err.code === 'EPERM' || err.code === 'EACCES' ? `Windows was refused access to ${target.path}. Enter a user name and password for it.`
      : `Cannot open ${target.path}. Check the server and share name, and whether a user name is needed.`);
  }
  return target.path;
}

/** A Remote Desktop file. `drive` (e.g. "C:") is shared with the server for the session; nothing else is. */
function rdpFile({ host, port = 3389, user = '', drive = '' }) {
  const h = String(host || '').trim();
  const p = Number(port) || 3389;
  if (!h || /[\s\\/"]/.test(h)) throw new Error('Enter the computer\'s name or address.');
  if (p < 1 || p > 65535) throw new Error('The port must be a number from 1 to 65535.');
  if (/[\r\n]/.test(user)) throw new Error('Enter a valid user name.');
  if (drive && !/^[A-Z]:$/i.test(drive)) throw new Error('Choose a drive such as C:');
  return [`full address:s:${h}:${p}`, `username:s:${String(user).trim()}`, 'prompt for credentials:i:1', 'authentication level:i:2',
    `drivestoredirect:s:${drive ? `${drive.toUpperCase()}\\;` : ''}`, 'redirectclipboard:i:1', 'redirectprinters:i:0', ''].join('\r\n');
}

const run = (file, args) => new Promise((resolve, reject) => {
  cp.execFile(file, args, { windowsHide: true }, (err, stdout) => (err ? reject(new Error(String(stdout).trim() || err.message)) : resolve(stdout)));
});
/** Drive letters that stand for a folder, from what `subst` prints. */
const parseSubst = (text) => new Map([...String(text).matchAll(/^([A-Z]):\\: => (.+?)\r?$/gm)].map((m) => [`${m[1]}:`, m[2]]));

const sessions = new Map(); // drive letter -> Remote Desktop windows using it
/**
 * Gives `folder` a drive letter. Remote Desktop shares only whole drives, so this is
 * how a session gets this one folder and nothing else of the computer.
 */
async function letterFor(folder) {
  const now = parseSubst(await run('subst.exe', []));
  for (const [letter, to] of now) if (path.resolve(to).toLowerCase() === path.resolve(folder).toLowerCase()) return letter;
  for (const c of 'ZYXWVUTSRQPONMLKJIHGFED') {
    const letter = `${c}:`;
    if (now.has(letter) || fs.existsSync(`${letter}\\`)) continue;
    try { await run('subst.exe', [letter, folder]); return letter; } catch { /* taken by a drive that is offline */ }
  }
  throw new Error('No drive letter is free for the transfer folder.');
}
const freeLetter = (letter) => run('subst.exe', [letter, '/D']).catch(() => { /* already gone */ });

/** The folder on this computer whose files a session with `host` can see. */
function transferFolder(base, host) {
  const folder = path.join(base, String(host).trim().replace(/[^\w.-]/g, '_').replace(/^\.+|\.+$/g, '') || 'server');
  fs.mkdirSync(folder, { recursive: true });
  return folder;
}
/** Starts Remote Desktop with `folder` shared. Resolves with the drive letter it has in the session. */
async function startRdpWithFolder(options, dir, folder) {
  const letter = await letterFor(folder);
  const done = () => { const n = (sessions.get(letter) || 1) - 1; sessions.set(letter, n); if (!n) freeLetter(letter); };
  sessions.set(letter, (sessions.get(letter) || 0) + 1);
  try { await startRdp({ ...options, drive: letter }, dir, done); } catch (err) { done(); throw err; }
  return letter;
}

function startRdp(options, dir, onExit = () => {}) {
  const file = path.join(dir, 'remote-desktop.rdp');
  fs.writeFileSync(file, `\ufeff${rdpFile(options)}`, 'utf16le');
  return new Promise((resolve, reject) => {
    const child = cp.spawn('mstsc.exe', [file], { detached: true, stdio: 'ignore' });
    child.on('error', () => reject(new Error('Windows Remote Desktop (mstsc) could not be started.')));
    child.on('spawn', () => { child.on('exit', onExit); child.unref(); resolve(); });
  });
}

module.exports = { normalizeShare, openShare, rdpFile, startRdp, startRdpWithFolder, transferFolder, letterFor, freeLetter, parseSubst };
