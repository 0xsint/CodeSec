'use strict';
// Uses the Claude tab of the C# version's chat screen as a person would. With --shots <folder>, it leaves pictures there.
//   dotnet build csharp/CodeSec.App -c Release && node csharp/claude-gui-test.js
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { inWindow, pause, until } = require('./gui-help');

inWindow(async ({ dir, js, cdp, shot, press, write, click, shown, status, shots }) => {
  await js("showWindow('claude')");
  await until(() => js("document.getElementById('win-claude').checkVisibility()"), 'the Claude screen');
  await until(() => shown('Add an API key'), 'the way to add a key');
  await shot('1-no-key');
  await click('Add an API key');
  await write('sk-test');
  await click('save key');
  await until(() => js("document.querySelectorAll('.cg-ideas button').length === 4"), 'the ideas');
  await shot('2-start');

  // A file named with @.
  await js("document.getElementById('claude-text').focus()");
  await write('show @pag');
  await until(() => js("!document.getElementById('claude-files').hidden"), 'the list of files');
  await shot('3-files');
  await press('Enter', 13);
  assert.equal(await js("document.getElementById('claude-text').value"), 'show @"src/a page.js" ');
  await press('Enter', 13);

  await until(() => js("!!document.querySelector('.cg-writing')"), 'text while it is written');
  await until(() => shown('Allow once'), 'the approval of the edit');
  assert.equal(await js("document.querySelectorAll('#claude-log img').length"), 0, 'text from Claude is never HTML');
  assert.equal(await status(), 'waiting for your answer');
  assert.deepEqual(await js("[...document.querySelectorAll('.cg-wants .cg-diff span')].map((s) => s.textContent)"), [' start\n', '-eval(location.hash);\n', '+const page = location.hash.slice(1);\n', '+show(page);\n', ' end\n']);
  assert.equal(await js("document.querySelector('.cg-kids .cg-what').textContent"), 'eval\\(');
  await shot('4-edit');
  await click('Allow once');
  await until(() => shown('Allow similar in this conversation'), 'the approval of the command');
  assert.equal(await js("document.querySelector('#claude-view-panel .cg-changed summary').textContent"), '1 file edited by Claude');
  await shot('5-command');
  await click('Deny');
  await until(() => shown('Answer'), 'the question');
  await js("document.querySelector('.cg-ask input[value=Yes]').click()");
  await shot('6-question');
  await click('Answer');
  await until(async () => /^done/.test(await status()), 'the end');
  assert.equal(await status(), 'done · 4.2 s · about $0.13 (estimate)');
  const usage = (what) => js(`document.querySelector('#claude-view-panel .cg-usage ${what}').innerText.replace(/\\s+/g, ' ')`);
  assert.equal(await usage('summary'), 'Usage today $0.13 context 25%');
  await js("document.querySelector('#claude-view-panel .cg-usage summary').click()");
  assert.equal(await usage('dl'), 'This conversation about $0.13 Today about $0.13 Last 30 days about $0.13 Context 25% full, 50k tokens in a window of 200k Tokens, this conversation 50k read, 1k written');
  await shot('7-usage');
  await js("document.querySelector('#claude-view-panel .cg-usage summary').click()");
  assert.deepEqual(await js("[...document.querySelectorAll('#claude-log .cg-mark')].map((m) => m.title)"), ['done', 'done', 'done', 'done', 'failed', 'done']);
  await shot('7-done');

  const told = fs.readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((m) => !m.listed);
  assert.ok(told[0].args.includes('--include-partial-messages'));
  assert.deepEqual(told.filter((m) => m.type === 'control_response').map((m) => m.response.response.behavior), ['allow', 'deny', 'allow']);
  assert.deepEqual(told.findLast((m) => m.type === 'control_response').response.response.updatedInput.answers, { 'Fix the test too?': 'Yes' });

  // Commands: the list after a /, those of CodeSec's own, and those that Claude Code gets.
  const list = () => js("document.getElementById('claude-files').hidden ? [] : [...document.querySelectorAll('#claude-files strong')].map((n) => n.textContent)");
  await js("showWindow('claude'); document.getElementById('claude-text').value = ''; document.getElementById('claude-text').focus()");
  await write('/');
  await until(async () => (await list()).length, 'the list of commands');
  assert.deepEqual(await list(), ['/new', '/model', '/usage', '/compact', '/code-review', '/forget']);
  await shot('8-commands');
  await write('com');
  await until(async () => (await list()).length === 1, 'the one that fits');
  await press('Enter', 13);
  assert.equal(await js("document.getElementById('claude-text').value"), '/compact ');
  assert.deepEqual(await list(), []);
  await js("document.getElementById('claude-text').value = ''");
  await write('/model haiku');
  await press('Enter', 13);
  await until(() => js("document.getElementById('claude-model').value === 'haiku'"), 'the model');
  await write('/model none');
  await press('Enter', 13);
  await until(async () => /there is no model "none"/.test(await status()), 'that there is no such model');
  assert.equal(await js("document.getElementById('claude-text').value"), '/model none');
  await js("document.getElementById('claude-text').value = ''");
  await write('/usage');
  await press('Enter', 13);
  await until(() => js("document.querySelector('#claude-view-panel .cg-usage').open"), 'the meter to open');
  assert.equal(fs.readFileSync(path.join(dir, 'log'), 'utf8').match(/"type":"user"/g).length, 1, 'none of these was sent');
  await js("document.querySelector('#claude-view-panel .cg-usage summary').click()");

  // Its file opens in the editor.
  await js("document.querySelector('.cg-tool .cg-path').click()");
  await until(() => js("activeRel === 'app.js'"), 'the file in the editor');

  // The model, stopping, an error, and a new conversation.
  await js("(() => { const m = document.getElementById('claude-model'); m.value = 'opus'; m.onchange(); })()");
  await until(() => js("settings.claude.model === 'opus'"), 'the model in the settings');
  // Not typed: the editor takes the focus some time after it opened the file.
  const send = (text) => js(`document.getElementById('claude-text').value = '${text}'; document.getElementById('claude-ask').requestSubmit()`);
  await send('hold');
  await until(() => shown('Allow once'), 'an approval');
  await click('stop');
  await until(async () => (await status()) === 'stopped.', 'stopped');
  assert.ok(!await shown('Allow once'));
  await send('limit');
  await until(() => js("!!document.querySelector('.cg-failed')"), 'the error');
  if (shots) { await cdp('Emulation.setDeviceMetricsOverride', { width: 700, height: 700, deviceScaleFactor: 1, mobile: false }); await pause(700); await js("document.getElementById('claude-log').scrollTop = 250"); await shot('8-narrow'); await cdp('Emulation.clearDeviceMetricsOverride'); }

  await send('/clear');
  await until(async () => await status() === 'new conversation.', 'a new conversation, by its other name');

  // The page is loaded again.
  await js('window.before = true');
  await cdp('Page.reload');
  await until(() => js("!window.before && typeof wb === 'function' && wb()").catch(() => false), 'the editor again', 60000);
  await js("showWindow('claude')");
  await until(() => shown('+ new conversation'), 'the Claude screen again');
  await click('+ new conversation');
  await until(() => js("document.querySelectorAll('.cg-ideas button').length === 4"), 'the start again');
  if (shots) { await js("setAppearance('light')"); await pause(1200); await shot('9-light'); }
  console.log('the Claude screen works');
}).catch((e) => { console.error(e); process.exit(1); });
