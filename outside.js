'use strict';
// Files opened with "open-file" that are not in the open project. Each gets its own tab
// next to the project's files, named by its full path; the project stays open.
const fs = require('fs');
const path = require('path');

/** `full` relative to `root` with forward slashes, or null when it is not in there. */
function relativeInside(root, full) {
  let back;
  try { back = path.relative(fs.realpathSync(root), fs.realpathSync(full)); } catch { return null; }
  return back && back !== '..' && !back.startsWith(`..${path.sep}`) && !path.isAbsolute(back) ? back.split(path.sep).join('/') : null;
}

function createOutside() {
  const known = new Set(); // only files the user picked can be read and written this way
  return {
    add(full) { const key = path.resolve(full).split(path.sep).join('/'); known.add(key); return key; },
    has: (key) => known.has(key),
    file: (key) => path.resolve(key),
    write(key, text) {
      if (!known.has(key)) throw new Error('That file is outside the open project.');
      fs.writeFileSync(path.resolve(key), String(text));
    },
  };
}

/** Text of a file for the editor; saving a binary file as text would destroy it. */
function readText(full, maxBytes) {
  if (fs.statSync(full).size > maxBytes) throw new Error('File is too large to show.');
  const bytes = fs.readFileSync(full);
  if (bytes.includes(0)) throw new Error(`${path.basename(full)} is not a text file.`);
  return bytes.toString('utf8');
}

module.exports = { createOutside, relativeInside, readText };
