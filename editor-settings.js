'use strict';
// The settings and keyboard shortcuts of the editor (vscode-ui/), and so also those of extensions.
// The editor keeps them in its page's storage, which is separate for each CodeSec window; these
// files are what the windows have in common. Texts as in VS Code: JSON that may have comments.
const fs = require('fs');
const path = require('path');
const { replaceFile } = require('./files');

const NAMES = ['settings', 'keybindings'];
const MAX = 2 * 1024 * 1024;

function makeEditorSettings(dir) {
  const fileOf = (name) => path.join(dir, `${name}.json`);
  const known = {}; // what this window last read or wrote
  const load = (name) => { try { return fs.readFileSync(fileOf(name), 'utf8'); } catch { return null; } };
  return {
    /** { settings, keybindings }, null for what no window has saved yet. */
    read() {
      for (const name of NAMES) known[name] = load(name);
      return { ...known };
    },
    write(name, text) {
      if (!NAMES.includes(name) || typeof text !== 'string' || text.length > MAX) throw new Error('These editor settings cannot be saved.');
      if (text === known[name]) return;
      fs.mkdirSync(dir, { recursive: true });
      replaceFile(fileOf(name), text);
      known[name] = text;
    },
    /** Calls onChange(name, text) when another window changed one. */
    watch(onChange, interval = 500) {
      const looks = NAMES.map((name) => {
        const look = () => {
          const text = load(name);
          if (text === null || text === known[name]) return;
          known[name] = text;
          onChange(name, text);
        };
        fs.watchFile(fileOf(name), { interval, persistent: false }, look);
        return () => fs.unwatchFile(fileOf(name), look);
      });
      return () => looks.forEach((stop) => stop());
    },
  };
}

module.exports = { makeEditorSettings };
