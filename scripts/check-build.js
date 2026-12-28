'use strict';
// electron-builder runs this on the finished folder, before it makes the installer. It leaves out some
// folders by itself, such as a node_modules at the top of extraResources, without saying so.
const fs = require('fs');
const path = require('path');

const files = (root, rel = '') => fs.readdirSync(path.join(root, rel), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(root, path.join(rel, e.name)) : [path.join(rel, e.name)]));

module.exports = async ({ appOutDir }) => {
  const from = path.join(__dirname, '..', 'vscode-server');
  const to = path.join(appOutDir, 'resources', 'vscode-server');
  const missing = files(from).filter((f) => !fs.existsSync(path.join(to, f)));
  if (missing.length) throw new Error(`${missing.length} files of the editor's server are missing in the build, such as ${missing[0]}`);
};
