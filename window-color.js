'use strict';
// What a window shows before its page is drawn: the --bg colour of ui/style.css.
const { nativeTheme } = require('electron');

module.exports = { windowColor: () => (nativeTheme.shouldUseDarkColors ? '#0b0e14' : '#f8f9fc') };
