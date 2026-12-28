'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { matcher, toggled, createRules } = require('../upload-rules');

const FILES = ['a.log', 'src/a.js', 'src/b.log', 'src/deep/c.js', 'src2/a.js', 'docs/src/x.md', 'we[i]rd (1).txt', '!odd.txt'];
const left = (rules) => FILES.filter(matcher(rules));

test('rules: names anywhere, paths, folders, and exceptions', () => {
  assert.deepEqual(left([]), []);
  assert.deepEqual(left('*.LOG'), ['a.log', 'src/b.log']);
  assert.deepEqual(left('/*.log'), ['a.log']);
  assert.deepEqual(left('src'), ['src/a.js', 'src/b.log', 'src/deep/c.js', 'docs/src/x.md']);
  assert.deepEqual(left('/src/'), ['src/a.js', 'src/b.log', 'src/deep/c.js']);
  assert.deepEqual(left('src\\deep\r\n\n  \n'), ['src/deep/c.js']);
  assert.deepEqual(left('/src\n!/src/deep\n'), ['src/a.js', 'src/b.log']);
  assert.deepEqual(left('/\n!\n!/'), []); // says nothing
});

test('ticking and unticking does what the box shows, whatever the rules were', () => {
  const paths = [...FILES, 'src', 'src/deep', 'docs', 'docs/src'];
  const under = (p) => FILES.filter((f) => f === p || f.startsWith(`${p}/`));
  for (const start of [[], ['*.log'], ['src'], ['/src', '!/src/deep'], ['!*.log', '*.js'], ['*.js', '!a.js'], ['*', '!/docs']]) {
    for (const p of paths) for (const on of [true, false]) {
      const rules = toggled(start, p, on);
      const now = left(rules);
      for (const f of under(p)) assert.equal(now.includes(f), !on, `${start} ${p} ${on}: ${f} with ${rules}`);
      const others = (l) => l.filter((f) => !under(p).includes(f));
      assert.deepEqual(others(now), others(left(start)), `${start} ${p} ${on} changed others: ${rules}`);
    }
  }
  assert.deepEqual(toggled(toggled([], 'src/a.js', false), 'src/a.js', true), []); // no trace is left
});

test('each project has its own list, and a damaged one is not taken for an empty one', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rules-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'r.json');
  const rules = createRules(file);
  assert.deepEqual(rules.get('/a'), []);
  rules.set('/a', ' *.log \n*.log\n');
  rules.set('/b', ['x']);
  assert.deepEqual([createRules(file).get('/a'), rules.get('/b')], [['*.log'], ['x']]);
  rules.set('/b', '');
  assert.deepEqual([rules.get('/a'), rules.get('/b')], [['*.log'], []]);
  fs.writeFileSync(file, '{"cut');
  assert.throws(() => rules.get('/a'), /damaged/);
  assert.throws(() => rules.set('/a', 'x'), /damaged/);
  assert.ok(require('../package.json').build.files.includes('upload-rules.js'));
});
