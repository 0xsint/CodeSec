'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { terminalFor } = require('../console-window');

test('terminalFor uses the terminal that is installed, each in its own way', () => {
  const only = (name) => (n) => (n === name ? `/usr/bin/${n}` : null);
  const last = 'gh auth login\nexec "${SHELL:-sh}"';
  assert.deepEqual(terminalFor('gh auth login', only('gnome-terminal')), { bin: '/usr/bin/gnome-terminal', args: ['--', 'sh', '-c', last] });
  assert.deepEqual(terminalFor('gh auth login', only('kitty')), { bin: '/usr/bin/kitty', args: ['sh', '-c', last] });
  assert.equal(terminalFor('x', () => null), null);
});
