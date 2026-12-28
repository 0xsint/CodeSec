'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { register } = require('../explorer-menu');

function place(t, chosen = true) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-menu-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const resources = path.join(root, 'resources');
  fs.mkdirSync(path.join(resources, 'explorer'), { recursive: true });
  for (const f of ['menu.msix', 'codesec-menu.dll']) fs.writeFileSync(path.join(resources, 'explorer', f), f);
  fs.writeFileSync(path.join(resources, 'features.json'), JSON.stringify({ ssh: true, explorerMenu: chosen }));
  const ran = [];
  return { resources, data: path.join(root, 'data'), exe: 'C:\\Programs\\CodeSec.exe', ran, run: async (exe, args, env) => { ran.push([exe, args, env]); } };
}

test('the Windows 11 entry is registered once, from a copy, and replaces the old ones', async (t) => {
  const p = place(t);
  assert.equal(await register(p), 'registered');
  const dir = p.ran[0][2].CODESEC_MENU;
  assert.equal(path.dirname(dir), p.data);
  assert.equal(fs.readFileSync(path.join(dir, 'app.txt'), 'utf8'), p.exe);
  assert.equal(p.ran.filter(([exe]) => exe === 'reg.exe').length, 3);
  assert.equal(await register(p), 'done before');
  assert.equal(p.ran.length, 4);
  fs.writeFileSync(path.join(p.resources, 'explorer', 'menu.msix'), 'newer');
  assert.equal(await register(p), 'registered');
  assert.equal(fs.readdirSync(p.data).length, 2, 'the older copy is gone');
});

test('if Windows refuses, the old entries stay and it is not tried at every start', async (t) => {
  const p = place(t);
  const run = async (exe) => { p.ran.push([exe]); throw new Error('0x800B0109'); };
  await assert.rejects(register({ ...p, run }), /800B0109/);
  assert.deepEqual(p.ran, [['powershell.exe']]);
  assert.equal(await register({ ...p, run }), 'done before');
});

test('nothing happens if it was not chosen, or for an older installer', async (t) => {
  assert.equal(await register(place(t, false)), 'not chosen');
  assert.equal(await register(place(t, null)), 'not chosen');
  const p = place(t);
  fs.rmSync(path.join(p.resources, 'features.json'));
  assert.equal(await register(p), 'not there');
  assert.equal(p.ran.length, 0);
});
