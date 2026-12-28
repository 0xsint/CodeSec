'use strict';
// Puts "Open with CodeSec" into the first right-click menu of Windows 11 for the user who runs CodeSec.
// The installer has asked, and made Windows trust the package (build/installer.nsh); registering it is
// for each user, without administrator rights. If it cannot be done, the entry that the installer
// makes under "Show more options" stays. Kept free of Electron so it is testable.
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const OLD_KEYS = ['*', 'Directory', 'Directory\\Background'].map((k) => `HKCU\\Software\\Classes\\${k}\\shell\\CodeSec`);
const run = (exe, args, env = {}) => new Promise((resolve, reject) => {
  // PowerShell 7 leaves a module path behind with which the older one cannot load Add-AppxPackage.
  const { PSModulePath: _drop, ...clean } = process.env;
  cp.execFile(exe, args, { windowsHide: true, timeout: 60000, env: { ...clean, ...env } }, (err, stdout, stderr) => (err ? reject(new Error(String(stderr || err.message).trim().slice(0, 600))) : resolve(stdout)));
});
const ADD = `$ErrorActionPreference = 'Stop'
Get-AppxPackage CodeSec.ExplorerMenu | Remove-AppxPackage
Add-AppxPackage -Path "$env:CODESEC_MENU\\menu.msix" -ExternalLocation $env:CODESEC_MENU`;

/**
 * resources: the app's resources folder. data: a folder of this user for a copy, as Explorer keeps the
 * DLL open and an update could not replace it in the app's own folder. Resolves with what it did.
 */
async function register({ resources, data, exe, run: go = run }) {
  const from = path.join(resources, 'explorer');
  const wanted = path.join(resources, 'features.json');
  let pack; let chosen;
  try {
    pack = fs.readFileSync(path.join(from, 'menu.msix'));
    if (JSON.parse(fs.readFileSync(wanted, 'utf8')).explorerMenu !== true) return 'not chosen';
    chosen = fs.statSync(wanted).mtimeMs; // installing again makes the old entries again
  } catch { return 'not there'; }
  const id = crypto.createHash('sha256').update(pack).update(exe).update(String(chosen)).digest('hex').slice(0, 16);
  const marker = path.join(data, 'registered');
  try { if (fs.readFileSync(marker, 'utf8') === id) return 'done before'; } catch { /* the first time */ }
  const dir = path.join(data, id);
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ['codesec-menu.dll', 'menu.msix']) fs.copyFileSync(path.join(from, name), path.join(dir, name));
  fs.writeFileSync(path.join(dir, 'app.txt'), exe);
  fs.writeFileSync(marker, id); // before trying: what fails once would fail at every start
  await go('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ADD], { CODESEC_MENU: dir });
  for (const key of OLD_KEYS) await go('reg.exe', ['delete', key, '/f']).catch(() => { /* was not there */ }); // or it would be in the long menu twice
  for (const name of fs.readdirSync(data)) if (name !== id && name !== 'registered') { try { fs.rmSync(path.join(data, name), { recursive: true, force: true }); } catch { /* still open, next time */ } }
  return 'registered';
}

module.exports = { register };
