'use strict';
// Shares a project with the button of the Cloud tab, in the app's real window, and presses Yes in the question of Windows. Windows only.
//   dotnet build csharp/CodeSec.App -c Release && node csharp/share-gui-test.js [--port 3001] [--shots folder]     CODESEC_EXE: another CodeSec.exe
const assert = require('node:assert');
const cp = require('child_process');
const net = require('net');
const { inWindow, until } = require('./gui-help');

const given = process.argv.includes('--port') ? process.argv[process.argv.indexOf('--port') + 1] : null;
/** Presses Yes in a message box of that process, and says what it asked. */
const yes = (pid) => new Promise((done) => cp.execFile('powershell', ['-NoProfile', '-Command', `
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class W {
  delegate bool Each(IntPtr w, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr p);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint id);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetDlgItemText(IntPtr w, int id, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr w, uint m, IntPtr a, IntPtr b);
  public static string Yes(uint pid) {
    string said = null;
    EnumWindows((w, p) => { uint id; GetWindowThreadProcessId(w, out id); var c = new StringBuilder(64); GetClassName(w, c, 64);
      if (id != pid || c.ToString() != "#32770") return true;
      var s = new StringBuilder(4000); GetDlgItemText(w, 0xFFFF, s, 4000); if (s.Length == 0) return true; said = s.ToString(); PostMessage(w, 0x111, (IntPtr)6, IntPtr.Zero); return false; }, IntPtr.Zero);
    return said;
  }
}
'@
for ($i = 0; $i -lt 60; $i++) { $s = [W]::Yes(${pid}); if ($s) { $s; break }; Start-Sleep -Milliseconds 200 }`], { encoding: 'utf8' }, (_e, out) => done(out)));

inWindow(async ({ js, shot, app, project }) => {
  const port = given || String(await new Promise((r) => { const n = net.createServer().listen(0, () => { const { port: p } = n.address(); n.close(() => r(p)); }); }));
  const status = () => js("document.getElementById('cloud-status').textContent");
  for (const [typed, name] of [[port, 'typed'], ['', 'empty']]) {
    await js("showWindow('cloud')");
    await until(() => js("!!document.getElementById('cloud-port')"), 'the Cloud tab', 20000);
    await js(`document.getElementById('cloud-port').value = '${typed}'; document.getElementById('cloud-share').click()`);
    const asked = await yes(app.pid);
    assert.match(asked, /Start sharing this project\?/, `${name}: ${await status()}`);
    assert.ok(asked.includes(project));
    await until(() => js("document.getElementById('cloud-share').textContent === 'stop sharing'"), 'sharing', 10000).catch(async (e) => { throw new Error(`${e.message}: ${await status()}`); });
    const now = await js('api.collabStatus()');
    if (typed) assert.equal(String(now.port), typed); else assert.ok(now.port > 0);
    const page = await fetch(`http://127.0.0.1:${now.port}/?token=${now.token}`);
    assert.ok(page.status === 200 && (await page.text()).includes('cursorColour'));
    await shot(`s-${name}`);
    if (typed) {
      // The other addresses of the tunnel, with the question of Windows; and a port of a server, as the backend would tell of it.
      await js("document.getElementById('cloud-routes').open = true; (() => { const [h, s] = document.querySelectorAll('#cloud-routes input'); h.value = 'App.example.com'; s.value = '5173'; document.querySelector('#cloud-routes form').requestSubmit(); })()");
      const about = await yes(app.pid);
      assert.match(about, /Put http:\/\/localhost:5173 on the internet\?[^]*https:\/\/app\.example\.com/);
      await until(() => js("/app.example.com → http:..localhost:5173/.test(document.getElementById('cloud-routes').textContent)"), 'the address');
      await js("showPorts({ on: true, known: true, server: 'me@there', list: [{ port: 5173, command: 'node vite', web: true, here: 5173, url: 'http://localhost:5173', problem: null }, { port: 5432, command: '/usr/bin/postgres -D x', web: false, here: null, url: null, problem: null }] })");
      assert.match(await js("document.getElementById('cloud-ports').textContent"), /5173 → localhost:5173node *openclose5432postgres *forward/);
      assert.ok(await js("!!document.getElementById('cloud-codex')"));
      // What Codex wants to run for a guest, as the backend would ask.
      assert.ok(await js("document.getElementById('cloud-codex-runs').hidden && !document.getElementById('cloud-codex-commands').checked"));
      await js("showRunAsk({ id: 5, name: 'Kim', command: 'npm test\\n<b>x</b>', folder: 'C:/work/site' }); showGuests({ list: [] })");
      assert.match(await js("document.getElementById('run-ask-5').textContent"), /guest "Kim", Codex wants to run this on your computer:npm test\n<b>x<\/b>In C:\/work\/site/);
      await js("document.querySelector('#run-ask-5 button:last-of-type').click(); showRunAsk({ id: 6, name: 'Kim', command: 'npm test', folder: '/srv/app', server: 'me@there' }, 'claude')");
      assert.match(await js("document.getElementById('run-ask-6').textContent"), /Claude Code wants to run this on the server me@there:npm test[^]*to the guest and to Anthropic/);
      await js("document.querySelector('#run-ask-6 button:last-of-type').click(); showRunAsk({ id: 5, name: 'Kim', command: 'npm test', folder: 'C:/work/site' })");
      assert.ok(await js("!document.getElementById('run-ask-6') && document.getElementById('cloud-claude-limit-row').style.display === 'none'"));
      await js("showGuestAi('claude', { on: true, ready: false, error: '', spent: 0.5 })");
      assert.match(await js("document.getElementById('cloud-claude-limit-row').textContent + document.getElementById('cloud-claude-note').textContent"), /about \$0\.50 used this month[^]*Finish signing in to Claude Code[^]*sign in/);
      await shot('s-run');
      await js("[...document.querySelectorAll('#run-ask-5 button')].find((b) => b.textContent === \"don't run\").click()");
      assert.ok(await js("!document.getElementById('run-ask-5')"));
      await shot('s-more');
      await js("document.getElementById('cloud-routes').scrollIntoView()"); await shot('s-routes');
      await js("showPorts(null); [...document.querySelectorAll('#cloud-routes button')].find((b) => b.textContent === 'remove').click()");
      await until(() => js("!document.querySelector('#cloud-routes .route')"), 'the end of the address');
    }
    await js("document.getElementById('cloud-share').click()");
    await until(() => js("document.getElementById('cloud-share').textContent === 'start sharing'"), 'the end of it');
  }
  console.log(`sharing works, on port ${port} and on any free one`);
}).catch((e) => { console.error(e); process.exit(1); });
