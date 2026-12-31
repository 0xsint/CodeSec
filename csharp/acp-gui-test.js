'use strict';
// opencode and Copilot in the chat screen, their modes, and the settings that turn single chats off; with the real programs and the
// model of acp-test.js.
//   dotnet build csharp/CodeSec.App -c Release && node csharp/acp-gui-test.js [--shots <folder>]
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { inWindow, pause, until } = require('./gui-help');
const { program, model, around, edit } = require('./acp-test');

async function one(id, name, tab) {
  if (!program[id]) { console.log(`${name} is not installed`); return; }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'codesec-acp-'));
  let place;
  const change = (from, to) => () => { const [n, a] = edit(id, place); return [n, JSON.parse(JSON.stringify(a).replace('eval(x)', from).replace('show(x)', to))]; };
  const m = await model([change('eval(location.hash)', 'show(1)'), 'Now it is **safe**.', change('show(1)', 'show(2)'), 'Done again.']);
  await inWindow(async ({ project, js, shot, click, shown, press, cdp }) => {
    place = path.join(project, 'app.js');
    const text = (what) => js(`document.getElementById('${id}-${what}').innerText`);
    const send = (words) => js(`document.getElementById('${id}-text').value = ${JSON.stringify(words)}; document.getElementById('${id}-ask').requestSubmit()`);
    await js("showWindow('chat')");
    await until(() => shown(tab), 'the tabs', 20000);
    await click(tab);
    await until(() => js(`document.getElementById('${id}-ask').checkVisibility()`), `${name} to be ready`, 25000);
    await shot(`g1-${id}`);
    await js(`document.getElementById('${id}-text').focus()`);
    await cdp('Input.insertText', { text: '/' });
    await until(() => js(`document.getElementById('${id}-files').children.length > 4`), 'the commands');
    await shot(`g2-${id}-commands`);
    await press('Escape', 27);
    await send('make it safe');
    await until(() => shown('Allow once'), 'its question', 20000);
    assert.match(await text('log'), /-eval\(location\.hash\);[^]*\+show\(1\);/);
    await shot(`g3-${id}-ask`);
    await click('Allow once');
    await until(async () => /^done/.test(await text('status')), 'the end of it', 20000);
    assert.match(fs.readFileSync(place, 'utf8'), /show\(1\)/);
    await shot(`g4-${id}-done`);
    // The mode "auto" does not ask, once it is allowed in the settings; and it is still chosen after a new start.
    await js("(async () => { const s = await api.settingsGet(); settings = await api.settingsSet({ ...s, [" + JSON.stringify(id) + "]: { ...s[" + JSON.stringify(id) + "], auto: true } }); })()");
    await js(`(() => { const s = document.getElementById('${id}-mode'); s.value = 'auto'; s.dispatchEvent(new Event('change', { bubbles: true })); })()`);
    assert.equal(await js(`localStorage.getItem('mode-${id}')`), 'auto');
    await send('once more');
    await until(async () => /Done again/.test(await text('log')), 'the second answer', 20000);
    assert.match(fs.readFileSync(place, 'utf8'), /show\(2\)/);
    // Its switch.
    await js("showWindow('settings')");
    await until(() => js(`!!document.getElementById('chats.${id}')`), 'the switches of the chats');
    await js(`document.getElementById('chats.${id}').scrollIntoView()`);
    await shot(`g5-${id}-settings`);
    const tabs = () => js("[...document.querySelectorAll('.cg-kinds button')].filter((b) => !b.hidden).map((b) => b.textContent)");
    const set = (which) => js(`(async () => { const s = await api.settingsGet(); settings = await api.settingsSet({ ...s, chats: { ...s.chats, ...${JSON.stringify(which)} } }); applyNoAi(); })()`);
    await set({ [id]: false });
    assert.ok(!(await tabs()).includes(tab));
    await js("showWindow('chat')");
    assert.ok(!await js(`document.getElementById('win-${id}').checkVisibility()`));
    await set({ claude: false, claudeCode: false, codex: false, opencode: false, copilot: false, local: false, generate: false });
    assert.deepEqual(await tabs(), []);
    await until(async () => /All chats are turned off/.test(await js("document.getElementById('win-chat').innerText")), 'what to do then');
    await shot(`g6-${id}-off`);
    await set({ claude: true, claudeCode: true, codex: true, opencode: true, copilot: true, local: true, generate: true });
    assert.equal((await tabs()).length, 7);
    // The Cloud tab.
    await js("showWindow('cloud')");
    await until(() => js(`!!document.getElementById('cloud-${id}-model')`), 'the choice of a model for guests');
    await shot(`g7-${id}-cloud`);
    await pause(100);
    console.log(`${name} works in the window`);
  }, { env: around(id, home, m.at), settings: { [id]: { enable: true, model: '' } } }).finally(() => { m.close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }); });
}
Promise.all([one('opencode', 'opencode', 'opencode'), one('copilot', 'GitHub Copilot', 'Copilot')]).catch((e) => { console.error(e); process.exit(1); });
