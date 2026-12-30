'use strict';
// "Open file" and "open folder" start in the folder of the open project: looks at the real dialogs of Windows, and cancels them. Windows only.
//   dotnet build csharp/CodeSec.App -c Release && node csharp/open-gui-test.js     CODESEC_EXE: another CodeSec.exe
const assert = require('node:assert');
const cp = require('child_process');
const fs = require('fs');
const path = require('path');
const { inWindow, until } = require('./gui-help');

/** Where the dialog of that process is, once it says so. It is cancelled then. */
const place = (pid) => new Promise((done) => cp.execFile('powershell', ['-NoProfile', '-Command', `
Add-Type @'
using System; using System.Text; using System.Runtime.InteropServices;
public static class W {
  delegate bool Each(IntPtr w, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumWindows(Each e, IntPtr p);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr w, Each e, IntPtr p);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr w, out uint id);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr w, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr w, uint m, IntPtr a, IntPtr b);
  public static string At(uint pid) {
    string at = null;
    EnumWindows((w, p) => { uint id; GetWindowThreadProcessId(w, out id); var c = new StringBuilder(64); GetClassName(w, c, 64);
      if (id != pid || c.ToString() != "#32770") return true;
      EnumChildWindows(w, (x, q) => { var k = new StringBuilder(64); GetClassName(x, k, 64); var t = new StringBuilder(1000); GetWindowText(x, t, 1000);
        var i = t.ToString().IndexOf(":\\\\"); if (k.ToString() == "ToolbarWindow32" && i > 0) { at = t.ToString().Substring(i - 1); return false; } return true; }, IntPtr.Zero);
      if (at != null) PostMessage(w, 0x111, (IntPtr)2, IntPtr.Zero);
      return at == null; }, IntPtr.Zero);
    return at;
  }
}
'@
[Console]::OutputEncoding = [Text.Encoding]::UTF8
for ($i = 0; $i -lt 60; $i++) { $s = [W]::At(${pid}); if ($s) { $s; break }; Start-Sleep -Milliseconds 200 }`], { encoding: 'utf8' }, (_e, out) => done(out.trim())));

inWindow(async ({ js, app, project }) => {
  const same = (a, b) => assert.equal(fs.realpathSync.native(a || '.').toLowerCase(), fs.realpathSync.native(b).toLowerCase());
  for (const what of ['openFolder', 'openFile']) {
    await js(`void api.${what}().then(() => { window.${what}Done = true; })`);
    same(await place(app.pid), project);
    await until(() => js(`!!window.${what}Done`), 'the dialog to close');
  }
  assert.ok(path.isAbsolute(project) && await js("!!projectRoot"), 'the project is still open');
  console.log('both start in the project');
}).catch((e) => { console.error(e); process.exit(1); });
