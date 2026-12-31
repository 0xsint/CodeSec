'use strict';
// The one chat screen of the C# version: its tabs, Claude Code with its terminal, Codex, files attached in every chat, and
// "Include in Context". Codex is the real one, with the model of codex-test.js.
//   dotnet build csharp/CodeSec.App -c Release && node csharp/chats-gui-test.js [--shots <folder>]
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { inWindow, pause, until } = require('./gui-help');
const { fakeOllama } = require('./backend-help');
const codex = require('./codex-test');

const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
(async () => {
  const home = fs.mkdtempSync(path.join(require('os').tmpdir(), 'codesec-codex-'));
  const openai = await codex.model([[codex.patch(codex.EDIT.replace('eval(x)', 'eval(location.hash)'))], [codex.say('Now it is **safe**.')]]);
  codex.settle(home, openai.port);
  const ollama = await fakeOllama(['Local answer.', 'Second answer.', 'Third answer.', '```js\nmade();\n```']);
  await inWindow(async ({ dir, data, project, js, shot, click, shown, inEditor, mouse, press, cdp }) => {
    const told = () => { try { return fs.readFileSync(path.join(dir, 'log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)); } catch { return []; } };
    const paste = (id, name, type, base64) => js(`(() => { const d = new DataTransfer(); d.items.add(new File([Uint8Array.from(atob('${base64}'), (c) => c.charCodeAt(0))], '${name}', { type: '${type}' })); document.getElementById('${id}').dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true })); })()`);
    const drop = (id, name, text) => js(`(() => { const d = new DataTransfer(); d.items.add(new File(['${text}'], '${name}', { type: 'text/plain' })); document.getElementById('${id}').dispatchEvent(new DragEvent('drop', { dataTransfer: d, bubbles: true, cancelable: true })); })()`);
    const chips = (form) => js(`document.querySelectorAll('#${form} > .cg-chips .cg-chip').length`);
    const send = (field, form, text) => js(`document.getElementById('${field}').value = ${JSON.stringify(text)}; document.getElementById('${form}').requestSubmit()`);
    const text = (id) => js(`document.getElementById('${id}').innerText`);

    // Who made it, in the middle of the status bar.
    await until(() => inEditor("document.querySelector('.part.statusbar > #credit img')?.naturalWidth > 0"), 'the credit with its picture');
    assert.ok(await inEditor("(() => { const b = (s) => document.querySelector('.part.statusbar > ' + s).getBoundingClientRect(); const c = b('#credit'); return c.left >= b('.left-items').right && c.right <= b('.right-items').left && c.width > 150; })()"), 'it covers nothing');

    // One screen, and one icon for it in the side bar.
    await js("showWindow('generate')");
    await until(() => js("document.getElementById('win-generate').checkVisibility()"), 'generate, in the chat screen');
    assert.deepEqual(await js("[...document.querySelectorAll('.cg-kinds button')].map((b) => b.textContent)"), ['Claude', 'Claude Code', 'Codex', 'opencode', 'Copilot', 'Local model', 'Generate']);
    assert.ok(await js("WINDOWS.includes('chat') && !WINDOWS.includes('claude') && !WINDOWS.includes('generate')"));

    // The local model gets a dropped file, also with the next question.
    await click('Local model');
    await until(() => js("document.getElementById('model').value !== ''"), 'the models');
    await drop('log', 'notes.txt', 'the secret word is plum');
    await until(async () => await chips('ask') === 1, 'the file in the local chat');
    await shot('c1-local');
    await send('text', 'ask', 'What is the word?');
    await until(async () => /Local answer/.test(await text('log')), 'the answer');
    await send('text', 'ask', 'And again?');
    await until(async () => /Second answer/.test(await text('log')), 'the second answer');
    const asked = ollama.seen.filter(([url]) => url === '/api/chat').map(([, q]) => q.messages.at(-1).content);
    assert.ok(asked.length === 2 && asked.every((q) => /notes\.txt[^]*plum/.test(q)));

    const rows = (id) => js(`(() => { const l = document.getElementById('${id}-files'); return !l || l.hidden ? [] : [...l.children].map((r) => r.innerText.replace(/\\s+/g, ' ').trim()); })()`);
    const type = async (id, words) => { await js(`document.getElementById('${id}').value = ''; document.getElementById('${id}').focus()`); await cdp('Input.insertText', { text: words }); };
    await type('text', '/ex');
    await until(async () => (await rows('text')).length, 'the commands of the local chat');
    assert.deepEqual(await rows('text'), ['/explain Explain what the code does']);
    await press('Enter', 13);
    assert.equal(await js("document.getElementById('text').value"), '/explain ');
    await press('Enter', 13);
    await until(async () => /Third answer/.test(await text('log')), 'the answer to a command');
    assert.match(ollama.seen.filter(([url]) => url === '/api/chat').at(-1)[1].messages.at(-1).content, /Explain what this code does/);
    await type('text', '/new');
    await press('Enter', 13);
    await until(async () => !/answer/.test(await text('log')), 'a new conversation');
    await js("$('vix-pane').hidden = false");
    await type('vix-text', '/');
    await until(async () => (await rows('vix')).length > 5, "Vix's commands");
    await shot('c1-vix-commands');
    await js("document.getElementById('vix-text').value = ''; document.getElementById('vix-text').blur()");

    await click('Generate');
    await until(() => js("document.getElementById('gen-model').value !== ''"), 'the models of generate');
    await paste('gen-text', 'like.js', 'text/javascript', Buffer.from('function like() {}').toString('base64'));
    await until(async () => await chips('gen-ask') === 1, 'the file in generate');
    await send('gen-text', 'gen-ask', 'one like this');
    await until(async () => /made\(\)/.test(await text('gen-log')), 'the code');
    assert.match(JSON.stringify(ollama.seen.at(-1)), /function like/);
    await shot('c2-generate');

    // Claude: a picture alone, and a large one.
    await click('Claude');
    await js("api.claudeSetKey('k')");
    await paste('claude-text', 'dot.png', 'image/png', PNG);
    await until(async () => await chips('claude-ask') === 1, 'the picture');
    await js("(async () => { const c = document.createElement('canvas'); c.width = c.height = 2600; const x = c.getContext('2d'); const d = x.createImageData(2600, 2600); for (let i = 0; i < d.data.length; i++) d.data[i] = Math.random() * 255; x.putImageData(d, 0, 0); const b = await new Promise((r) => c.toBlob(r)); const t = new DataTransfer(); t.items.add(new File([b], 'large.png', { type: 'image/png' })); document.getElementById('claude-text').dispatchEvent(new ClipboardEvent('paste', { clipboardData: t, bubbles: true, cancelable: true })); })()");
    await until(async () => await chips('claude-ask') === 2, 'the large picture');
    await shot('c3-claude');
    await send('claude-text', 'claude-ask', 'hello');
    await until(async () => /^done/.test(await text('claude-status')), 'the end');
    const content = told().find((m) => m.type === 'user').message.content;
    assert.deepEqual(content.map((c) => c.source?.media_type || c.text), ['image/png', 'image/jpeg', 'hello']);
    assert.equal(content[0].source.data, PNG);
    // The mode "auto" is Claude Code's own.
    await js("(async () => { settings = await api.settingsSet({ ...await api.settingsGet(), claude: { ...settings.claude, auto: true } }); $('claude-mode').value = 'auto'; })()");
    await send('claude-text', 'claude-ask', 'hello');
    await until(() => told().some((m) => m.args?.includes('--permission-mode=auto')), 'the mode');
    await until(async () => /^done/.test(await text('claude-status')), 'the end of that');
    await js("$('claude-mode').value = 'ask'");

    // Claude Code: its own questions in its terminal, all else as cards.
    await click('Claude Code');
    await shot('c4-code');
    await click('Start Claude Code');
    await until(() => shown('Yes, I trust this folder'), 'its question about the folder');
    await shot('c5-trust');
    await send('claude-term-text', 'claude-term-ask', 'too early');
    await pause(300);
    assert.ok(!told().some((m) => m.unexpected || m.said), 'nothing is typed while it asks something');
    await click('Yes, I trust this folder');
    await until(async () => !await shown('Yes, I trust this folder'), 'the answer to it');
    assert.equal(told().find((m) => m.trust).trust, '2');
    const terminal = () => js("document.querySelector('.cg-screen').checkVisibility()");
    await until(async () => !await terminal(), 'the terminal to go once Claude Code is ready');
    await shot('c5-ready');
    await paste('claude-term', 'my shot.png', 'image/png', PNG);
    await until(async () => await chips('claude-term-ask') === 1, 'the picture pasted into the terminal');
    await send('claude-term-text', 'claude-term-ask', 'fix it\nplease');
    await until(() => shown('Yes, allow all edits'), 'its approval');
    await until(() => js("!!document.querySelector('#claude-view-terminal .cg-diff')"), 'the edit as a card');
    const said = told().find((m) => m.said).said;
    const saved = /^@"([^"]+)" fix it\nplease$/.exec(said);
    assert.ok(saved && fs.readFileSync(saved[1]).toString('base64') === PNG, said);
    assert.ok(saved[1].startsWith(data.replace(/\\/g, '/')), 'not in the project');
    assert.ok(!await terminal(), 'its question is a card');
    assert.match(await js("document.querySelector('.cg-menu .cg-screen-text').textContent"), /Do you want to make this edit to app\.js\?/);
    // The terminal can be seen meanwhile, and be put away again.
    await click('show terminal'); assert.ok(await terminal() && await shown('Yes, allow all edits'));
    await click('show conversation'); assert.ok(!await terminal() && await shown('Yes, allow all edits'));
    assert.ok(!/not to be seen/.test(await text('claude-view-terminal')));
    await shot('c6-approve');
    await click('Yes');
    await until(async () => /Finished\./.test(await text('claude-view-terminal')), 'the end of it');
    assert.ok(!await terminal());
    assert.deepEqual(await js("[...document.querySelectorAll('#claude-view-terminal .you')].map((n) => n.textContent)"), ['📎 my shot.png fix it\nplease']);
    const usage = (where, what) => js(`document.querySelector('${where} .cg-usage ${what}').innerText.replace(/\\s+/g, ' ')`);
    await until(async () => await usage('#claude-view-terminal', 'summary') === 'Usage 5 h 42% week 83% context 31%', 'what is used of the plan', 15000);
    await js("document.querySelector('#claude-view-terminal .cg-usage summary').click()");
    assert.match(await usage('#claude-view-terminal', 'dl'), /^5-hour limit 42% used, resets [^(]+\(in 2 h \d+ min\) Weekly limit 83% used, resets .+ Context 31% full, 48k tokens in a window of 200k$/);
    await shot('c7-done');
    await js("document.querySelector('#claude-view-terminal .cg-usage summary').click()");
    // Commands: their menus are cards, their answers come from the record, and the terminal stays away.
    await js("window.sawTerminal = 0; window.watchTerminal = setInterval(() => { if (document.querySelector('.cg-screen').checkVisibility()) window.sawTerminal++; }, 20)");
    const option = (label) => `[...document.querySelectorAll('.cg-menu .cg-options button')].find((b) => b.querySelector('strong').textContent === '${label}')`;
    await click('/model');
    await until(() => js(`!!${option('Haiku')}`), 'all its models in a card');
    assert.deepEqual(await js("[...document.querySelectorAll('.cg-menu .cg-options button')].map((b) => b.innerText.replace(/\\s+/g, ' '))"), ['Default (recommended) ✓ now Use the default model', 'Opus Opus 5.6', 'Fable Fable 5.2', 'Sonnet Sonnet 5.6', 'Haiku Haiku 5.5']);
    await shot('c8-model');
    await js(`${option('Sonnet')}.click()`);
    await until(() => told().some((m) => m.model === '4'), 'the choice');
    await until(async () => /Set model to Opus 5\.6/.test(await text('claude-view-terminal')), 'its answer');
    assert.ok(await js("!document.querySelector('.cg-menu')"));
    await click('/model');
    await until(() => js(`!!${option('Haiku')}`), 'the card again');
    await click('cancel');
    await until(async () => /Kept model/.test(await text('claude-view-terminal')), 'that nothing changed');
    await click('/compact');
    await until(async () => /compacting/.test(await text('claude-term-status')), 'that it compacts');
    await until(async () => /Compacted/.test(await text('claude-view-terminal')), 'the end of that');
    assert.ok(!/ctrl\+o|not to be seen/.test(await text('claude-view-terminal')));
    await pause(500);
    assert.equal(await js('clearInterval(window.watchTerminal), window.sawTerminal'), 0, 'the terminal was never seen');
    await shot('c8-compacted');
    await type('claude-term-text', '/');
    await until(async () => (await rows('claude-term')).length, "Claude Code's commands");
    const all = await rows('claude-term');
    assert.equal(all[0], '/team:deploy <where> Put it <b>online</b>');
    for (const c of ['/model <model>', '/permissions What', '/resume [session]', '/forget CodeSec']) assert.ok(all.some((r) => r.startsWith(c)), c);
    assert.ok(!/removed|__inside/.test(all.join()));
    await shot('c8-commands');
    await type('claude-term-text', '/cle');
    await until(async () => (await rows('claude-term')).length === 1, 'the one that fits');
    await press('Enter', 13); await press('Enter', 13);
    await until(async () => !/Finished/.test(await text('claude-view-terminal')), 'the new conversation');
    assert.ok(!await terminal());
    await send('claude-term-text', 'claude-term-ask', 'and now this');
    await until(() => shown('Yes, allow all edits'), 'its approval');
    await click('Yes');
    await until(async () => /and now this[^]*Finished\./.test(await text('claude-view-terminal')), 'what is said in the new conversation');
    await send('claude-term-text', 'claude-term-ask', '/cost'); // has a screen of its own
    await until(terminal, 'the terminal, for a command that needs it');
    await js("api.claudeTermWrite('\\x1b')");
    await until(async () => !await terminal(), 'the terminal to go with that screen');
    await send('claude-term-text', 'claude-term-ask', '/cost');
    await until(terminal, 'the terminal again');
    await click('show conversation'); // closes that screen too
    assert.ok(!await terminal());
    await pause(2500);
    assert.ok(!await terminal(), 'and it stays away');
    // Another mode starts it again, with the conversation.
    await js("(async () => { settings = await api.settingsSet({ ...await api.settingsGet(), claude: { ...settings.claude, auto: true } }); const m = $('claude-term-mode'); m.value = 'auto'; await m.onchange(); })()");
    await until(() => shown('Yes, I trust this folder'), 'its question after that');
    const args = told().filter((m) => m.args).at(-1).args;
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'auto'); assert.ok(args.includes('--resume'));
    await click('Yes, I trust this folder');
    await until(async () => !await terminal() && await shown('/model'), 'it to be ready again');
    await click('show terminal');
    await shot('c8-terminal');
    await click('stop');
    await until(() => shown('start Claude Code'), 'the way to start it again');
    await click('start Claude Code'); // goes on with the conversation
    await until(() => shown('Yes, I trust this folder'), 'its question again');
    await until(async () => /Finished\./.test(await js("document.querySelector('.cg-log').textContent")), 'the conversation from before');

    // Codex.
    if (codex.installed) {
      await click('Codex');
      await until(() => js("document.getElementById('codex-ask').checkVisibility()"), 'Codex to be ready', 20000);
      await type('codex-text', '/');
      await until(async () => (await rows('codex')).length > 7, "Codex's commands and skills");
      const its = await rows('codex');
      assert.deepEqual(its.slice(0, 7).map((r) => r.split(' ')[0]), ['/new', '/model', '/review', '/compact', '/init', '/usage', '/forget']);
      assert.ok(its.slice(7).every((r) => r.startsWith('$')), its.join('\n'));
      await js("document.getElementById('codex-text').value = ''");
      await shot('d1-codex');
      await paste('codex-text', 'dot.png', 'image/png', PNG);
      await until(async () => await chips('codex-ask') === 1, 'the picture for Codex');
      await send('codex-text', 'codex-ask', 'make it safe');
      await until(() => shown('Allow once'), 'its approval', 20000);
      assert.match(await text('codex-log'), /Codex wants to change these 2 files/);
      await shot('d2-approve');
      await click('Allow once');
      await until(async () => /^done/.test(await text('codex-status')), 'the end of it', 20000);
      assert.match(fs.readFileSync(path.join(project, 'app.js'), 'utf8'), /show\(x\)/);
      assert.match(JSON.stringify(openai.seen[0].input), /data:image\/png/);
      assert.equal(await js("document.querySelector('#win-codex .cg-changed summary').textContent"), '2 files edited by Codex');
      assert.match(await usage('#win-codex', 'summary'), /^Usage context <1%$/); // no plan here, so no limits
      await shot('d3-done');
    }

    // "Include in Context": a file from the explorer's menu, and lines from the editor's.
    const deep = `(() => { const all = [document, ...[...document.querySelectorAll('*')].filter((n) => n.shadowRoot).map((n) => n.shadowRoot)]; for (const d of all) { const f = [...d.querySelectorAll('.action-label')].find((n) => n.textContent.trim() === 'Include in Context'); if (f) return f; } return null; })()`;
    await js("vsRun('workbench.view.explorer')");
    const row = `[...document.querySelectorAll('.explorer-folders-view .monaco-list-row')].find((n) => n.textContent.trim() === 'app.js')`;
    await until(() => inEditor(`!!${row}`), 'the explorer');
    await pause(300);
    await mouse(row, 'right');
    await until(() => inEditor(`!!${deep}`), 'the menu of a file');
    await shot('e1-menu');
    await pause(300); // a menu takes no click in its first moment
    await mouse(deep);
    const [field, form] = codex.installed ? ['codex-text', 'codex-ask'] : ['claude-term-text', 'claude-term-ask'];
    await until(() => js(`document.getElementById('${field}').value.includes('@app.js ')`), 'the file in the message');
    await js("openFile('app.js')");
    await until(() => inEditor("!!document.querySelector('#editors .view-line')"), 'the file in the editor');
    await pause(500);
    await mouse("document.querySelector('#editors .view-line')");
    await js("vsRun('expandLineSelection')");
    await pause(300);
    await mouse("document.querySelector('#editors .view-line')", 'right');
    await until(() => inEditor(`!!${deep}`), 'the menu of the editor');
    await shot('e2-editor-menu');
    await pause(300); // a menu takes no click in its first moment
    await mouse(deep);
    await until(async () => await chips(form) === 1, 'the lines as a file');
    assert.match(await js(`document.querySelector('#${form} .cg-chip span').textContent`), /^app\.js line 1$/);
    await shot('e3-included');
    await click('Local model');
    await js("vsSays.include({ files: ['src/a page.js'] })");
    await until(async () => await chips('ask') === 1, 'the file itself, for a model that cannot read files');

    // Vix.
    await drop('vix-log', 'v.txt', 'for vix');
    await until(async () => await chips('vix-ask') === 1, 'the file for Vix');
    // She was used last, so she gets what is included; and the chat screen again, once that is used.
    await js("vsSays.include({ files: ['app.js'], selection: null })");
    await until(async () => await chips('vix-ask') === 2, 'the included file for Vix');
    await js("vsSays.include({ selection: { file: 'app.js', from: 1, to: 2, text: 'start' } })");
    await until(async () => await chips('vix-ask') === 3, 'the included lines for Vix');
    assert.equal(await chips('ask'), 1);
    await shot('c9-vix');
    await js("document.getElementById('text').focus()");
    await js("vsSays.include({ files: ['app.js'] })");
    await until(async () => await chips('ask') === 2, 'the file in the chat screen again');
    assert.equal(await chips('vix-ask'), 3);

    // Sharing gets the port as it was typed.
    await js("showWindow('cloud')");
    await until(() => js("!!document.getElementById('cloud-port')"), 'the Cloud tab');
    await js("document.getElementById('cloud-port').value = '99999'; document.getElementById('cloud-share').click()");
    await until(async () => /from 1 to 65535/.test(await text('cloud-status')), 'what is wrong with that port');

    // The colour of one's own cursor, in the Cloud tab.
    await js("showWindow('cloud')");
    await until(() => js("!!document.getElementById('cloud-colour')"), 'the colour');
    await js("(() => { const c = document.getElementById('cloud-colour'); c.value = '#12ab9f'; c.onchange(); })()");
    await until(() => js("settings.collab.colour === '#12ab9f'"), 'the colour to be kept');
    await shot('f1-cloud');
    console.log('the chat screen works');
  }, { env: { FAKE_TUI: '1', CODEX_HOME: home }, settings: { ai: { endpoint: ollama.at, provider: 'ollama' }, codex: { enable: true, model: '' } } }).finally(() => { ollama.close(); openai.close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }); });
})().catch((e) => { console.error(e); process.exit(1); });
