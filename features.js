'use strict';
// The optional parts chosen in the installer, which writes resources/features.json.
// Without that file (running from source, or an older install) everything is on.
const fs = require('fs');
const path = require('path');

const ALL = { ssh: true, server: true, network: true, gitExclude: true, containers: true };

function read(dir) {
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'features.json'), 'utf8'));
    const f = Object.fromEntries(Object.keys(ALL).map((k) => [k, saved[k] !== false]));
    return { ...f, server: f.server && f.ssh }; // the server part is reached over SSH
  } catch { return { ...ALL }; }
}

module.exports = { read, ALL };
