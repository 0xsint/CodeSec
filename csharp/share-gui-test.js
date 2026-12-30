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
    await js("document.getElementById('cloud-share').click()");
    await until(() => js("document.getElementById('cloud-share').textContent === 'start sharing'"), 'the end of it');
  }
  console.log(`sharing works, on port ${port} and on any free one`);
}).catch((e) => { console.error(e); process.exit(1); });
