'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { joinWith, readLink, linkFrom, shareFrom, registerOnLinux } = require('../app-link');

const share = 'https://a.example/?token=abcDEF_-123';

test('a link to a share leads to that share, also as Windows rewrites it', () => {
  assert.deepEqual(readLink(joinWith(share)), { join: share });
  assert.deepEqual(readLink(joinWith(share).replace('join?', 'join/?')), { join: share });
  assert.equal(shareFrom(joinWith(share)), share);
  assert.equal(shareFrom(` ${share} `), share);
});

test('a link can lead to nothing but a share or the open window', () => {
  assert.deepEqual(readLink('codesec://open'), { open: true });
  assert.deepEqual(readLink('codesec:'), { open: true });
  for (const bad of ['file:///C:/x?token=abcdef123', 'https://a.example/x?token=abcdef123', 'https://u:p@a.example/?token=abcdef123', 'https://a.example/', '', 'C:\\Windows']) {
    assert.deepEqual(readLink(joinWith(bad)), { bad: true }, bad);
    assert.equal(shareFrom(bad), null);
  }
  assert.equal(readLink('C:\\code\\codesec'), null);
  assert.equal(linkFrom(['CodeSec.exe', '--new-window', 'C:\\x']), null);
  assert.deepEqual(linkFrom(['electron', '.', joinWith(share)]), { join: share });
});

test('on Linux the desktop is told once', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-link-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const go = (exe) => registerOnLinux({ exe, home, run: (args) => calls.push(args) });
  go('/home/me/My Apps/CodeSec.AppImage');
  go('/home/me/My Apps/CodeSec.AppImage');
  assert.deepEqual(calls, [['default', 'codesec-link.desktop', 'x-scheme-handler/codesec']]);
  assert.match(fs.readFileSync(path.join(home, '.local/share/applications/codesec-link.desktop'), 'utf8'), /^Exec="\/home\/me\/My Apps\/CodeSec\.AppImage" %u$/m);
  go('/new/CodeSec.AppImage');
  assert.equal(calls.length, 2);
});
