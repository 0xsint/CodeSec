'use strict';
// Links that open CodeSec from a web page or a chat: codesec://open shows it, and
// codesec://join?link=<a share's address> opens that shared project in it (joined.js).
// Any page can make such a link, so it only ever leads to a question. Kept free of Electron.
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { readSecret } = require('./discord');

const SCHEME = 'codesec';

/** The link that opens a share in CodeSec. The page of the share makes the same one (ui/guest.html). */
const joinWith = (link) => `${SCHEME}://join?link=${encodeURIComponent(link)}`;

/** What a link asks for: { open } or { join: the share's address }, with { bad } if that cannot be one. Null for anything else. */
function readLink(text) {
  if (!new RegExp(`^${SCHEME}:`, 'i').test(String(text))) return null;
  let url;
  try { url = new URL(String(text)); } catch { return { open: true }; }
  if (url.hostname.toLowerCase() !== 'join') return { open: true };
  const join = readSecret(url.searchParams.get('link'));
  return join ? { join } : { bad: true };
}
/** The link CodeSec was started with, if any. */
function linkFrom(argv) {
  for (const arg of argv.slice(1)) { const link = readLink(arg); if (link) return link; }
  return null;
}
/** What somebody typed or pasted: the share's own address, or the link made from it. */
function shareFrom(typed) {
  const text = String(typed || '').trim();
  const link = readLink(text);
  return link ? link.join || null : readSecret(text);
}

/** Linux: tells the desktop that this program opens such links. On Windows the installer does. */
function registerOnLinux({ exe, home, run = (args) => cp.execFile('xdg-mime', args, () => { /* not on every desktop */ }) }) {
  const dir = path.join(home, '.local', 'share', 'applications');
  const file = path.join(dir, 'codesec-link.desktop');
  const quoted = `"${exe.replace(/(["`$\\])/g, '\\$1').replace(/\\/g, '\\\\').replace(/%/g, '%%')}"`;
  const text = `[Desktop Entry]\nType=Application\nName=CodeSec\nExec=${quoted} %u\nNoDisplay=true\nMimeType=x-scheme-handler/${SCHEME};\n`;
  try { if (fs.readFileSync(file, 'utf8') === text) return; } catch { /* not there yet */ }
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, text);
  run(['default', path.basename(file), `x-scheme-handler/${SCHEME}`]);
}

module.exports = { joinWith, readLink, linkFrom, shareFrom, registerOnLinux };
