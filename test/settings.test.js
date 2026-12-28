'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeStore } = require('../settings');
const { makeEditorSettings } = require('../editor-settings');

test('AI is off on a new install, and as it was for everyone else', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-settings-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const store = makeStore(dir);
  assert.equal(store.read().noAi, true);
  fs.writeFileSync(store.file, '{"minimumSeverity":"high"}'); // from before the setting existed
  assert.equal(store.read().noAi, false);
  for (const noAi of [true, false]) {
    store.write({ ...store.read(), noAi });
    assert.equal(store.read().noAi, noAi);
  }
});

test('two windows share the settings of the editor and its extensions', async (t) => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-editor-')), 'editor');
  const [a, b] = [makeEditorSettings(dir), makeEditorSettings(dir)];
  const [seenA, seenB] = [[], []];
  const stops = [a.watch((...x) => seenA.push(x), 20), b.watch((...x) => seenB.push(x), 20)];
  t.after(() => { stops.forEach((s) => s()); fs.rmSync(path.dirname(dir), { recursive: true, force: true }); });
  assert.deepEqual(a.read(), { settings: null, keybindings: null });
  a.write('settings', '{ "demo.on": true } // mine');
  for (let i = 0; i < 100 && !seenB.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(seenB, [['settings', '{ "demo.on": true } // mine']]);
  assert.equal(b.read().settings, '{ "demo.on": true } // mine');
  assert.deepEqual(seenA, []); // not told of its own
  for (const [name, text] of [['../../evil', '{}'], ['settings', { a: 1 }], ['settings', 'x'.repeat(3e6)]]) assert.throws(() => a.write(name, text), /cannot be saved/);
});
