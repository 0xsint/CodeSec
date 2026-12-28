'use strict';
// Every colour of the interface exists for dark and light, and text stays readable in both.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const css = fs.readFileSync(path.join(__dirname, '../ui/style.css'), 'utf8');
const page = fs.readFileSync(path.join(__dirname, '../ui/guest.html'), 'utf8');
const sets = (text) => [...text.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => Object.fromEntries([...m[1].matchAll(/--([\w-]+):\s*(#\w+)/g)].map((v) => [v[1], v[2]])));
const { uiColors } = require('../ui/theme-colors');
const light = (h) => [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

for (const [name, text] of [['the app', css], ['the guest page', page]]) {
  test(`${name}: both sets have every colour that is used`, () => {
    const [dark, bright, ...more] = sets(text);
    assert.equal(more.length, 0);
    const names = (set) => Object.keys(set).filter((n) => !/^bar/.test(n));
    assert.deepEqual(names(dark), names(bright));
    for (const [, used] of text.matchAll(/var\(--([\w-]+)\)/g)) if (used !== 'gutter') assert.ok(dark[used], used); // the gutter is a width
  });
}

test('light mode: text is readable on what it is shown on', () => {
  const c = sets(css)[1];
  for (const text of ['text', 'strong', 'soft', 'log', 'tab', 'muted', 'faint', 'accent', 'accent-soft', 'blue', 'yellow', 'red', 'orange', 'green', 'danger']) {
    for (const on of ['bg', 'deep', 'raised']) assert.ok(contrast(c[text], c[on]) >= 4.5, `${text} on ${on}: ${contrast(c[text], c[on]).toFixed(2)}`);
  }
  for (const [text, on] of [['card-text', 'card-bg'], ['alert-text', 'alert-bg'], ['strong', 'ask-bg'], ['strong', 'selected'], ['strong', 'edge']]) assert.ok(contrast(c[text], c[on]) >= 4.5, `${text} on ${on}`);
});

test('the guest page: text and code are readable in both modes', () => {
  for (const c of sets(page)) {
    for (const text of ['text', 'strong', 'muted', 'faint', 'accent', 'dirty', 'error', 'k', 's', 'n', 'c', 'f', 't', 'p']) {
      for (const on of ['bg', 'side']) assert.ok(contrast(c[text], c[on]) >= 4.5, `${text} on ${on}: ${contrast(c[text], c[on]).toFixed(2)}`);
    }
    for (const [text, on] of [['faint', 'raised'], ['muted', 'bar'], ['strong', 'chosen'], ['on-accent', 'accent'], ['alert-text', 'alert-bg']]) assert.ok(contrast(c[text], c[on]) >= 4.5, `${text} on ${on}`);
  }
});

/** What has to hold for whatever theme people import. */
function check(theme, label) {
  const { vars: v } = uiColors(theme);
  assert.deepEqual(Object.keys(v).sort(), Object.keys(sets(css)[0]).sort(), 'every colour is replaced, none is made up');
  for (const c of Object.values(v)) assert.match(c, /^#[0-9a-f]{6}([0-9a-f]{2})?$/, label);
  for (const text of ['text', 'strong', 'soft', 'log', 'tab', 'muted', 'accent', 'accent-soft', 'blue', 'yellow', 'red', 'orange', 'green', 'danger']) {
    for (const on of ['bg', 'deep', 'raised', 'raised-hover', 'float']) assert.ok(contrast(v[text], v[on]) >= 4.49, `${label}: ${text} on ${on} ${contrast(v[text], v[on]).toFixed(2)}`);
  }
  for (const [text, on, least = 4.49] of [['faint', 'bg', 3.49], ['strong', 'selected'], ['strong', 'edge'], ['bar-text', 'bar'], ['card-text', 'card-bg'], ['alert-text', 'alert-bg']]) assert.ok(contrast(v[text], v[on]) >= least, `${label}: ${text} on ${on} ${contrast(v[text], v[on]).toFixed(2)}`);
  assert.ok(contrast(v.raised, v.bg) > 1.03 && contrast(v.line, v.bg) > 1.1, `${label}: panels and lines can be seen`);
}
module.exports = { check };

test('a VS Code theme colours everything, readably, however little or oddly it says', () => {
  check({ uiTheme: 'vs-dark', colors: {} }, 'empty dark');
  check({ uiTheme: 'vs', colors: {} }, 'empty light');
  check({ uiTheme: 'vs-dark', colors: { 'editor.background': '#fff', 'editor.foreground': '#eee' } }, 'says dark, is light, unreadable');
  check({ uiTheme: 'vs-dark', colors: { 'editor.background': '#000000', 'editor.foreground': '#00ff00', 'input.background': '#ffffff', 'list.activeSelectionBackground': '#ffffff80', 'statusBar.background': '#777777', 'statusBar.foreground': '#888888' } }, 'clashing');
  check({ uiTheme: 'vs-dark', colors: { 'editor.background': 'red', 'editor.foreground': 7, 'terminal.ansiRed': null } }, 'not colours');
  const dracula = uiColors({ uiTheme: 'vs-dark', colors: { 'editor.background': '#282A36', 'editor.foreground': '#F8F8F2', 'statusBar.background': '#191A21', 'terminal.ansiRed': '#FF5555' } });
  assert.deepEqual([dracula.light, dracula.vars.bg, dracula.vars.text, dracula.vars.bar, dracula.terminal.red], [false, '#282a36', '#f8f8f2', '#191a21', '#ff5555']);
});

test('the editor is drawn in colours that exist', () => {
  const source = fs.readFileSync(path.join(__dirname, '../ui/extensions.js'), 'utf8');
  const uses = new Function(`return ${/const EDITOR_COLORS = (\{[\s\S]*?\n\});/.exec(source)[1]}`)();
  const known = sets(css)[0];
  for (const [name, use] of Object.entries(uses)) {
    assert.match(use, /^[\w-]+( [0-9a-f]{2})?$/, name);
    assert.ok(known[use.split(' ')[0]], `${name}: ${use}`);
  }
  assert.equal(uses['editor.background'], 'bg');
});
