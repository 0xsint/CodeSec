'use strict';
// Folders that a cloud drive's own desktop program keeps in step with the cloud. CodeSec
// needs no sign-in of its own for them: a file saved there is uploaded by that program.
const fs = require('fs');
const os = require('os');
const path = require('path');

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const names = (p) => { try { return fs.readdirSync(p); } catch { return []; } };

/** The Google Drive folders on this computer: [{ name, path }]. "My Drive" is called differently in other languages. */
function googleDrives({ platform = process.platform, home = os.homedir(), letters = [...'DEFGHIJKLMNOPQRSTUVWXYZ'].map((c) => `${c}:\\`) } = {}) {
  const roots = [];
  if (platform === 'win32') {
    // Drive for desktop makes a drive of its own, with these hidden folders beside "My Drive".
    for (const root of letters) if (names(root).some((n) => /^\.shortcut-targets-by-id$/.test(n))) roots.push(root);
  } else if (platform === 'darwin') {
    const base = path.join(home, 'Library', 'CloudStorage');
    for (const n of names(base)) if (n.startsWith('GoogleDrive-')) roots.push(path.join(base, n));
  }
  const found = [];
  for (const root of roots) {
    for (const n of names(root)) if (!/^[.$]/.test(n) && n !== 'System Volume Information' && isDir(path.join(root, n))) found.push({ name: n, path: path.join(root, n) });
  }
  // Mirrored instead of streamed, it is an ordinary folder.
  for (const n of ['My Drive', 'Google Drive', 'GoogleDrive']) if (isDir(path.join(home, n))) found.push({ name: n, path: path.join(home, n) });
  return found;
}

module.exports = { googleDrives };
