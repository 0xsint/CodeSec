'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { findExtensions, bundle, createStore } = require('../vscode-import');

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-vscode-'));
function extension(folder, files, place = '.vscode') {
  const dir = path.join(home, place, 'extensions', folder);
  for (const [name, body] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), typeof body === 'string' ? body : JSON.stringify(body)); }
  return dir;
}
const manifest = (version, more) => ({ publisher: 'Acme', name: 'gd', displayName: '%name%', version, main: './x.js', contributes: {
  languages: [{ id: 'gd', extensions: ['.gd'], configuration: './lang.json' }], grammars: [{ language: 'gd', scopeName: 'source.gd', path: './gd.json' }],
  snippets: [{ language: 'gd', path: './snip.json' }], themes: [{ label: 'Night', uiTheme: 'vs-dark', path: './themes/night.json' }],
}, ...more });
const files = {
  'package.json': manifest('1.10.0'), 'package.nls.json': { name: 'GD tools' },
  'lang.json': '{ // comment\n "comments": { "lineComment": "#" }, }',
  'gd.json': { scopeName: 'source.gd', patterns: [] },
  'snip.json': { loop: { prefix: ['for', 'loop'], body: ['for $1:', '\t$0'], description: 'a loop' } },
  'themes/night.json': { include: './base.json', colors: { 'editor.background': '#000000' }, tokenColors: [{ scope: 'keyword', settings: { foreground: '#ff0000' } }] },
  'themes/base.json': { colors: { 'editor.foreground': '#ffffff' }, tokenColors: [{ scope: 'comment', settings: { foreground: '#00ff00' } }] },
};
extension('acme.gd-1.9.0', { ...files, 'package.json': manifest('1.9.0') });
const dir = extension('acme.gd-1.10.0', files);
extension('acme.gone-1.0.0', { 'package.json': { publisher: 'acme', name: 'gone', version: '1.0.0' } });
fs.writeFileSync(path.join(home, '.vscode/extensions/.obsolete'), '{"acme.gone-1.0.0":true}');
extension('acme.code-1.0.0', { 'package.json': { publisher: 'acme', name: 'code', version: '1.0.0', main: 'x.js' } }, '.cursor');

test('lists the newest installed version of each extension and what it offers', () => {
  const list = findExtensions({ home, env: {} });
  assert.deepStrictEqual(list.map((e) => [e.id, e.name, e.version, e.editor, e.usable]), [['acme.code', 'code', '1.0.0', 'Cursor', false], ['acme.gd', 'GD tools', '1.10.0', 'VS Code', true]]);
});
test('a bundle holds everything, with includes, comments and prefixes resolved', () => {
  const b = bundle(dir);
  assert.deepStrictEqual(b.problems, []);
  assert.strictEqual(b.languages[0].configuration.comments.lineComment, '#');
  assert.deepStrictEqual(b.snippets[0].items.map((s) => [s.prefix, s.body]), [['for', 'for $1:\n\t$0'], ['loop', 'for $1:\n\t$0']]);
  assert.deepStrictEqual(b.themes[0].tokenColors.map((t) => t.scope), ['comment', 'keyword']);
  assert.deepStrictEqual(b.themes[0].colors, { 'editor.foreground': '#ffffff', 'editor.background': '#000000' });
});
test('one broken part does not stop the rest, and nothing outside the extension is read', () => {
  fs.writeFileSync(path.join(home, 'secret.json'), '{"scopeName":"x","patterns":[]}');
  const m = manifest('1.0.0');
  m.name = 'bad';
  m.contributes.grammars[0].path = '../../../secret.json';
  const b = bundle(extension('acme.bad-1.0.0', { ...files, 'package.json': m, 'snip.json': '{ nope' }));
  assert.strictEqual(b.grammars.length, 0);
  assert.strictEqual(b.problems.length, 2);
  assert.strictEqual(b.themes.length, 1);
});
test('UTF-16 files are read too', () => {
  const d = extension('acme.wide-1.0.0', { ...files, 'package.json': { ...manifest('1.0.0'), name: 'wide' } });
  fs.writeFileSync(path.join(d, 'snip.json'), Buffer.from('\ufeff{"a":{"prefix":"b","body":"c"}}', 'utf16le'));
  assert.deepStrictEqual(bundle(d).snippets[0].items.map((s) => s.prefix), ['b']);
});
test('the store keeps imports and forgets removed ones', () => {
  const store = createStore(path.join(home, 'store'));
  store.import(dir);
  assert.deepStrictEqual(store.versions(), { 'acme.gd': '1.10.0' });
  assert.throws(() => store.remove('../../x'), /Unexpected/);
  store.remove('acme.gd');
  assert.deepStrictEqual(store.all(), []);
});
