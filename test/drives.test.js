'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { googleDrives } = require('../drives');

test('finds streamed and mirrored Google Drive folders, and nothing else', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-drive-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  for (const d of ['g/.shortcut-targets-by-id', 'g/Meine Ablage', 'g/Shared drives', 'g/$RECYCLE.BIN', 'usb/My Drive', 'home']) fs.mkdirSync(path.join(base, d), { recursive: true });
  const at = (p) => path.join(base, p);
  const find = () => googleDrives({ platform: 'win32', home: at('home'), letters: [at('g'), at('usb'), at('missing')] }).map((d) => d.name).sort();
  assert.deepEqual(find(), ['Meine Ablage', 'Shared drives']);
  fs.mkdirSync(at('home/My Drive'));
  assert.deepEqual(find(), ['Meine Ablage', 'My Drive', 'Shared drives']);
});
