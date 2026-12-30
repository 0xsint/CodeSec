'use strict';
// The look of the C# version (CodeSec.App/look): it replaces the colours of ui/style.css, and text stays readable in both modes.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { contrast } = require('../ui/theme-colors');

const read = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8');
/** The colours of the dark and the light set: in each file, the first :root with a --bg, and the one for light. */
const sets = (css) => [...css.matchAll(/:root\s*\{([^}]*)\}/g)].map((m) => Object.fromEntries([...m[1].matchAll(/--([\w-]+):\s*(#\w+);/g)].map((v) => [v[1], v[2]]))).filter((s) => s.bg);
const least = (a, b, n, what) => assert.ok(contrast(a, b) >= n, `${what}: ${contrast(a, b).toFixed(2)}`);

test('every colour of the page is replaced, for dark and for light', () => {
  const [usual] = sets(read('../ui/style.css'));
  const mine = sets(read('CodeSec.App/look/app.css'));
  assert.equal(mine.length, 2);
  for (const set of mine) assert.deepEqual(Object.keys(set).sort(), Object.keys(usual).filter((n) => !/^bar/.test(n)).sort());
});

test('text is readable on what it is shown on', () => {
  sets(read('CodeSec.App/look/app.css')).forEach((c, i) => {
    for (const text of ['text', 'strong', 'soft', 'log', 'tab', 'muted', 'faint', 'accent', 'accent-soft', 'blue', 'yellow', 'red', 'orange', 'green', 'danger']) {
      for (const on of ['bg', 'deep', 'raised', 'float']) least(c[text], c[on], 4.5, `${i ? 'light' : 'dark'}: ${text} on ${on}`);
    }
    for (const [text, on] of [['text', 'raised-hover'], ['strong', 'selected'], ['strong', 'edge'], ['muted', 'raised-hover'], ['card-text', 'card-bg'], ['alert-text', 'alert-bg'], ['strong', 'ask-bg'], ['yellow', 'ask-bg']]) least(c[text], c[on], 4.5, `${i ? 'light' : 'dark'}: ${text} on ${on}`);
  });
  for (const end of ['#9a35ea', '#6a4df5']) least('#ffffff', end, 4.5, `the main button at ${end}`);
});

test("the workbench's colours are readable, and those of the page", () => {
  const look = JSON.parse(read('CodeSec.App/look/editor.json'));
  const pages = sets(read('CodeSec.App/look/app.css'));
  assert.equal(pages.length, 2);
  ['dark', 'light'].forEach((mode, i) => {
    const { parts: [accent, on, , bg, bar, side, raised, chosen, text], colors, tokens } = look[mode];
    assert.equal(bg, pages[i].bg);
    for (const [name, c] of Object.entries(tokens)) least(c, bg, 4.5, `${mode}: ${name}`);
    for (const b of [bg, bar, side, raised, chosen]) least(text, b, 4.5, `${mode}: text on ${b}`);
    least(on, colors['button.background'], 4.5, `${mode}: button`);
    least(accent, bg, 3, `${mode}: the accent's lines`);
    for (const [name, where] of [['foreground', bg], ['descriptionForeground', bg], ['statusBar.foreground', bar], ['tab.inactiveForeground', bar], ['textLink.foreground', bg]]) least(colors[name], where, 4.5, `${mode}: ${name}`);
  });
});
