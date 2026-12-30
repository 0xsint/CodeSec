'use strict';
// A slow start: the page's later scripts come after the editor's own. Nothing may use them before that.
//   dotnet build csharp/CodeSec.App -c Release && node csharp/start-gui-test.js     CODESEC_EXE: another CodeSec.exe
const assert = require('node:assert');
const { inWindow, until } = require('./gui-help');

inWindow(async ({ js, errors }) => {
  await until(() => js('!!editor && !!editor.getDomNode()'), 'the editor of CodeSec').catch((e) => { throw new Error(`${e.message}\n${errors.join('\n')}`); });
  assert.deepEqual(errors.filter((e) => /ReferenceError|TypeError/.test(e)), []);
  console.log('a slow start works');
}, { late: ['ui/extensions.js', 'ui/workbench.js'] }).catch((e) => { console.error(e); process.exit(1); });
