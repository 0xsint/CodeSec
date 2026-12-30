using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Runtime.InteropServices;
using CodeSec.Core;
using CodeSec.Core.Project;
using CodeSec.Core.Share;
using Microsoft.VisualBasic.FileIO;
using Photino.NET;

namespace CodeSec.App;

/// <summary>CodeSec's window: the page in ui/ in the system's own web view, and the C# backend that answers it.</summary>
public static class Program
{
    /// <summary>Stands in for Electron, so that preload.js, which names everything the page can use, is the same for both.</summary>
    private const string Shim = """
        'use strict';
        // The key says that a message is from this page: on Linux, frames in it could send some too.
        const { key } = document.querySelector('meta[name=codesec-key]').dataset;
        const waiting = new Map();
        const listeners = new Map();
        let next = 1;
        window.external.receiveMessage((text) => {
          const m = JSON.parse(text);
          if (m.channel === 'page-asked') { // the program wants to know something that only the page does
            let value = null;
            try { value = window[m.data.name](...m.data.args); } catch { /* it is still loading */ }
            window.external.sendMessage(JSON.stringify({ key, id: 0, channel: 'page-answer', args: [m.data.id, value] }));
            return;
          }
          if (m.channel) { for (const fn of listeners.get(m.channel) || []) fn({}, m.data); return; }
          const w = waiting.get(m.id);
          waiting.delete(m.id);
          if (w) { if (m.error === undefined) w.resolve(m.value); else w.reject(new Error(m.error)); }
        });
        const electron = {
          contextBridge: { exposeInMainWorld: (name, what) => { window[name] = what; } },
          ipcRenderer: {
            invoke: (channel, ...args) => new Promise((resolve, reject) => {
              const id = next++;
              waiting.set(id, { resolve, reject });
              window.external.sendMessage(JSON.stringify({ key, id, channel, args }));
            }),
            on: (channel, fn) => { if (!listeners.has(channel)) listeners.set(channel, []); listeners.get(channel).push(fn); },
          },
          webUtils: { getPathForFile: () => '' },
        };
        const require = () => electron;

        // Light or dark, as chosen in the settings. The web view only knows what the computer uses, so the page's question
        // for that is answered here, and the rules for light colours are turned on or off.
        const LIGHT = '(prefers-color-scheme: light)';
        const own = window.matchMedia.bind(window);
        const computer = own(LIGHT);
        const asked = new EventTarget();
        let light = computer.matches;
        const query = Object.assign(asked, { media: LIGHT, onchange: null, addListener: (fn) => asked.addEventListener('change', fn), removeListener: (fn) => asked.removeEventListener('change', fn) });
        Object.defineProperty(query, 'matches', { get: () => light });
        window.matchMedia = (q) => (q.replace(/\s/g, '') === LIGHT.replace(/\s/g, '') ? query : own(q));
        const rules = new Set();
        function colours() {
          for (const sheet of document.styleSheets) {
            let all = [];
            try { all = sheet.cssRules; } catch { /* from elsewhere */ }
            for (const rule of all) if (rule.media && /prefers-color-scheme:\s*light/.test(rule.media.mediaText)) rules.add(rule);
          }
          const now = appearance === 'system' ? computer.matches : appearance === 'light';
          for (const rule of rules) rule.media.mediaText = now ? 'all' : 'not all';
          if (now === light) return;
          light = now;
          const e = Object.assign(new Event('change'), { matches: light, media: LIGHT });
          asked.dispatchEvent(e);
          if (query.onchange) query.onchange(e);
        }
        computer.addEventListener('change', colours);
        document.addEventListener('DOMContentLoaded', colours);
        listeners.set('colours', [(_e, next) => { appearance = next; colours(); }]);
        colours();

        // A menu at the mouse, as the program asks for it.
        let mouse = [0, 0];
        document.addEventListener('contextmenu', (e) => { mouse = [e.clientX, e.clientY]; }, true);
        listeners.set('menu', [(_e, items) => {
          const old = document.activeElement;
          const back = document.createElement('div');
          back.style.cssText = 'position:fixed;inset:0;z-index:99999';
          const box = document.createElement('div');
          box.setAttribute('role', 'menu');
          box.style.cssText = 'position:absolute;min-width:180px;padding:4px;background:var(--float);color:var(--text);border:1px solid var(--edge);border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,.35);font-size:13px';
          const close = () => { back.remove(); document.removeEventListener('keydown', keys, true); window.removeEventListener('blur', close); if (old && old.focus) old.focus(); };
          const rows = [];
          const show = (row) => { for (const r of rows) r.style.background = r === row ? 'var(--selected)' : 'none'; if (row) row.focus(); };
          items.forEach((item, i) => {
            if (!item.label) { const line = document.createElement('div'); line.style.cssText = 'height:1px;margin:4px 6px;background:var(--line)'; box.append(line); return; }
            const row = document.createElement('button');
            row.type = 'button';
            row.setAttribute('role', 'menuitem');
            row.textContent = item.label;
            row.disabled = !item.enabled;
            row.style.cssText = `display:block;width:100%;padding:5px 12px;border:0;border-radius:4px;background:none;font:inherit;text-align:left;color:${item.enabled ? 'inherit' : 'var(--faint)'}`;
            row.onclick = () => { close(); electron.ipcRenderer.invoke('menu-chosen', i); };
            row.onmouseenter = () => show(item.enabled ? row : null);
            if (item.enabled) rows.push(row);
            box.append(row);
          });
          const keys = (e) => {
            e.stopImmediatePropagation();
            const at = rows.indexOf(document.activeElement);
            if (e.key === 'Escape' || e.key === 'Tab') close();
            else if (e.key === 'ArrowDown') show(rows[(at + 1) % rows.length]);
            else if (e.key === 'ArrowUp') show(rows[(Math.max(at, 0) + rows.length - 1) % rows.length]);
            else if (e.key === 'Enter' || e.key === ' ') return;
            e.preventDefault();
          };
          back.onmousedown = (e) => { if (e.target === back) close(); };
          back.oncontextmenu = (e) => { e.preventDefault(); close(); };
          document.addEventListener('keydown', keys, true);
          window.addEventListener('blur', close);
          back.append(box);
          document.body.append(back);
          box.style.left = `${Math.max(0, Math.min(mouse[0], innerWidth - box.offsetWidth - 4))}px`;
          box.style.top = `${Math.max(0, Math.min(mouse[1], innerHeight - box.offsetHeight - 4))}px`;
        }]);

        // The keys that the first CodeSec has in its menu bar. Without this F5 would load the page again.
        const KEYS = { 'ctrl+shift+n': 'new-window', 'ctrl+o': 'open-folder', 'ctrl+shift+o': 'ssh-window', f5: 'rescan', 'ctrl+e': 'export' };
        document.addEventListener('keydown', (e) => {
          const name = `${e.ctrlKey ? 'ctrl+' : ''}${e.shiftKey ? 'shift+' : ''}${e.key.toLowerCase()}`;
          if (name === 'ctrl+r' || name === 'ctrl+f5' || name === 'ctrl+shift+r') { e.preventDefault(); return; }
          if (e.altKey || !Object.hasOwn(KEYS, name) || !location.pathname.endsWith('/index.html')) return;
          e.preventDefault();
          e.stopImmediatePropagation();
          if (!e.repeat) electron.ipcRenderer.invoke(KEYS[name]).catch(() => { /* told by the program */ });
        }, true);
        // The editor is in a frame, which gets the keys while it is used, and passes on those it has no use for.
        window.addEventListener('message', (e) => {
          const name = e.data && e.data.codesecKey;
          if (typeof name !== 'string' || !Object.hasOwn(KEYS, name) || ![...document.querySelectorAll('iframe')].some((f) => f.contentWindow === e.source)) return;
          e.stopImmediatePropagation();
          electron.ipcRenderer.invoke(KEYS[name]).catch(() => { /* told by the program */ });
        });

        """;
    /// <summary>In the editor's page. What listens last sees whether the editor used the key, so it is added anew for each.</summary>
    private const string EditorKeys = """
        (() => {
          const ours = ['ctrl+shift+n', 'ctrl+o', 'ctrl+shift+o', 'f5', 'ctrl+e'];
          const never = ['ctrl+r', 'ctrl+f5', 'ctrl+shift+r'];
          const last = (e) => {
            const name = `${e.ctrlKey ? 'ctrl+' : ''}${e.shiftKey ? 'shift+' : ''}${e.key.toLowerCase()}`;
            if (e.defaultPrevented || e.altKey || !(ours.includes(name) || never.includes(name))) return;
            e.preventDefault();
            if (!e.repeat && ours.includes(name)) parent.postMessage({ codesecKey: name }, '*');
          };
          window.addEventListener('keydown', () => { window.removeEventListener('keydown', last); window.addEventListener('keydown', last); }, true);
        })();
        """;
    private static readonly string[] Appearances = ["dark", "light", "system"];

    [STAThread]
    public static int Main(string[] args)
    {
        if (args.Select(a => JsRegex.Get(@"^discord-(\d{17,20}):").Match(a)).FirstOrDefault(m => m.Success) is { } invite) return OnlyInvite(invite.Groups[1].Value);
        var home = FindHome();
        if (home is null) { Console.Error.WriteLine("The folder with CodeSec's page (ui/) was not found."); return 1; }
        var data = Environment.GetEnvironmentVariable("CODESEC_DATA") is { Length: > 0 } own ? own : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData, Environment.SpecialFolderOption.Create), "CodeSec-cs");
        Directory.CreateDirectory(data);
        var settings = new Settings(data);
        settings.Read();
        var editor = new EditorSettings(Path.Combine(data, "editor"));

        var key = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24));
        var index = File.ReadAllText(Path.Combine(home, "ui", "index.html"));
        // In a function: what preload.js declares must not get in the way of the page's own names.
        var preload = File.ReadAllText(Path.Combine(home, "preload.js"));
        string Appearance() => (string?)settings.Now["appearance"] is { } a && Appearances.Contains(a) ? a : "dark";
        string Bridge(string more) => $"(() => {{\nlet appearance = '{Appearance()}';\n{Shim}\n{more}\n}})();\n";
        // The window for servers has a key of its own: what it may ask for is something else.
        var remoteKey = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24));
        var remotePreload = File.ReadAllText(Path.Combine(home, "ssh-preload.js"));
        var remotePage = File.ReadAllText(Path.Combine(home, "ui", "ssh.html"));
        // The colours of an extension's theme are kept by the main window, in storage that both pages have.
        string WithKey(string page, string key, string bridge) => page.IndexOf("<script", StringComparison.Ordinal) is var at ? $"{page[..at]}<meta name=\"codesec-key\" data-key=\"{key}\">\n  <script src=\"{bridge}\"></script>\n  {page[at..]}" : page;
        index = Look.Index(index);
        remotePage = Look.Page(remotePage);
        using var pages = new PageServer(home, 47811, ["ui/", "node_modules/@xterm/", "node_modules/vscode-textmate/", "node_modules/vscode-oniguruma/", "node_modules/monaco-editor/min/", "build/icon"], new()
        {
            ["ui/index.html"] = WithKey(index, key, "codesec-bridge.js"),
            ["ui/codesec-bridge.js"] = Bridge(preload),
            ["ui/ssh.html"] = WithKey(remotePage, remoteKey, "codesec-remote-bridge.js"),
            ["ui/codesec-remote-bridge.js"] = Bridge(remotePreload),
        }) { Inside = Look.Files("ui/") };
        var editorIndex = File.ReadAllText(Path.Combine(home, "vscode-ui-dist", "index.html"));
        using var editorPage = new PageServer(Path.Combine(home, "vscode-ui-dist"), 47821, [""], new()
        {
            ["index.html"] = Look.Editor(editorIndex).Replace("<title>", "<script src=\"./codesec-keys.js\"></script>\n<title>"),
            ["codesec-keys.js"] = EditorKeys,
        }) { FramedBy = pages.Origin, Inside = Look.Files("") };

        var link = args.Select(AppLink.Read).FirstOrDefault(l => l is not null);
        var icon = OperatingSystem.IsWindows() ? new[] { Path.Combine(home, "build", "icon.ico"), Path.Combine(home, "csharp", "CodeSec.App", "icon.ico") }.First(p => File.Exists(p) || p.Contains("csharp")) : Path.Combine(home, "build", "icon.png");
        var window = new Window(key, data, home)
        {
            Appearance = Appearance, OnColours = () => { pages.Make("ui/codesec-bridge.js", Bridge(preload)); pages.Make("ui/codesec-remote-bridge.js", Bridge(remotePreload)); },
            RemoteKey = remoteKey, RemotePage = $"{pages.Origin}/ui/ssh.html", Icon = icon,
        };
        using var backend = new Backend(window, settings, args.FirstOrDefault(a => !a.StartsWith('-') && ProjectFiles.Exists(a)));
        if (link is { Open: false } l) backend.AskToJoin(l.Join);
        window.Answer = backend.Invoke;
        window.Closing = backend.Closing;
        backend.On("menu-chosen", a => { window.Chosen((int)a[0]!); return Task.FromResult<object?>(null); });
        backend.On("new-window", _ => { NewWindow(); return Task.FromResult<object?>(null); });

        Task<EditorHost>? host = null;
        var far = new EditorThere(home, data, window);
        backend.StopThere = far.Stop;
        backend.On("vscode-files", _ => Task.FromResult<object?>(editor.Read().Where(f => f.Value is not null).Select(f => new { name = f.Key, text = f.Value })));
        backend.On("vscode-file-set", a => { editor.Write((string)a[0]!, (string)a[1]!); return Task.FromResult<object?>(null); });
        backend.On("vscode-start", async a =>
        {
            if (backend.There is { } there) return await far.Start(there, a.ElementAtOrDefault(0), editorPage.Origin, editor.Read());
            if (host is null || host.IsFaulted || (host.IsCompletedSuccessfully && host.Result.HasEnded))
                host = EditorHost.Start(Path.Combine(home, "vscode-server"), Path.Combine(data, "vscode-server"), () => window.Send("vscode-stopped", new { }));
            var running = await host;
            var place = backend.OpenPlace;
            bool Set(string name) => (bool?)a.ElementAtOrDefault(0)?[name] ?? false;
            var extra = new Dictionary<string, object?> { ["light"] = Set("light"), ["ai"] = Set("ai"), ["vix"] = Set("vix"), ["shared"] = editor.Read(), ["look"] = Look.Colours, ["hide"] = Look.Merged, ["context"] = true };
            if (place is { Only: { } only }) extra["file"] = ProjectFiles.Slashes(Path.GetRelativePath(place.Value.Root, only));
            return new { url = running.Url(editorPage.Origin, place?.Root, extra), origin = editorPage.Origin, root = place?.Root };
        });

        // The editor's settings, when another CodeSec window changed them.
        using var watching = new Timer(_ => { foreach (var (name, text) in editor.Changes()) window.Send("vscode-file", new { name, text }); }, null, 0, 1000);
        // Linux: what we started does not end with us when we are told to end. On Windows the job does that.
        void Ended(System.Runtime.InteropServices.PosixSignalContext c) { c.Cancel = true; if (host is { IsCompletedSuccessfully: true }) host.Result.Dispose(); Environment.Exit(143); }
        using var term = OperatingSystem.IsWindows() ? null : System.Runtime.InteropServices.PosixSignalRegistration.Create(System.Runtime.InteropServices.PosixSignal.SIGTERM, Ended);
        using var hup = OperatingSystem.IsWindows() ? null : System.Runtime.InteropServices.PosixSignalRegistration.Create(System.Runtime.InteropServices.PosixSignal.SIGHUP, Ended);
        window.Show($"{pages.Origin}/ui/index.html", icon);
        far.Stop();
        if (host is { IsCompletedSuccessfully: true }) host.Result.Dispose();
        return 0;
    }

    /// <summary>Another CodeSec, which has its own project, terminals and sharing.</summary>
    private static void NewWindow() => System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(Environment.GetEnvironmentVariable("APPIMAGE") ?? Environment.ProcessPath!) { WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), UseShellExecute = false })?.Dispose();

    /// <summary>Discord started CodeSec for an accepted game invite: that opens in the browser, and no window of CodeSec does.</summary>
    private static int OnlyInvite(string id)
    {
        using var done = new ManualResetEventSlim();
        var discord = new Discord(secret =>
        {
            if (AppLink.Share(secret) is { } link) System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(link) { UseShellExecute = true })?.Dispose();
            done.Set();
        }) { RetryMs = 1000 };
        discord.SetApp(id);
        discord.Start();
        done.Wait(60_000);
        discord.Stop();
        return 0;
    }

    /// <summary>Beside the program once it is installed, or above it in the source.</summary>
    private static string? FindHome()
    {
        for (var d = new DirectoryInfo(Path.TrimEndingDirectorySeparator(AppContext.BaseDirectory)); d is not null; d = d.Parent) if (File.Exists(Path.Combine(d.FullName, "ui", "index.html")) && File.Exists(Path.Combine(d.FullName, "preload.js"))) return d.FullName;
        return null;
    }
}

