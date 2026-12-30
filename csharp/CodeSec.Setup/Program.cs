using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using Photino.NET;

namespace CodeSec.Setup;

/// <summary>
/// The installer and, as Uninstall.exe in the app's folder, the uninstaller. Without a window:
///   CodeSec-Setup.exe --quiet [--folder C:\…] [--without ssh,server,network,gitExclude,containers,claude,menu,menu11,links,cli] [--desktop]
///   Uninstall.exe --uninstall --quiet [--data]
/// </summary>
public static partial class Program
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static PhotinoWindow window = null!;
    private static CancellationTokenSource? working;

    [LibraryImport("user32.dll", EntryPoint = "MessageBoxW", StringMarshalling = StringMarshalling.Utf16)] private static partial int MessageBox(nint owner, string text, string title, uint type);
    [LibraryImport("dwmapi.dll")] private static partial int DwmSetWindowAttribute(nint window, int attribute, in int value, int size);

    [STAThread]
    public static int Main(string[] args)
    {
        string? After(string name) => Array.IndexOf(args, name) is >= 0 and var i ? args.ElementAtOrDefault(i + 1) : null;
        var quiet = args.Contains("--quiet");
        try
        {
            if (After("--pack") is { } from) { Payload.Pack(from, args[^1]); return 0; }
            Account.Check();
            if (args.Contains("--uninstall")) return FromElsewhere(args);
            if (After("--remove") is { } folder)
            {
                WaitFor(After("--after"));
                try { if (quiet) Installer.Uninstall(folder, args.Contains("--data"), (_, _) => { }); else Show(folder); }
                finally { DeleteSelf(); }
                return 0;
            }
            if (quiet)
            {
                var without = (After("--without") ?? "").Split(',');
                bool With(string n) => !without.Contains(n, StringComparer.OrdinalIgnoreCase);
                var note = Installer.Install(new(After("--folder") ?? Installer.Start().Choices.Folder, With("ssh"), With("server"), With("network"), With("gitExclude"), With("containers"), With("claude"), With("menu"), With("links"), args.Contains("--desktop"), With("menu11"), With("cli")), (_, _) => { }, default);
                if (note is not null) Console.Error.WriteLine(note);
                return 0;
            }
            Show(null);
            return 0;
        }
        catch (Exception e)
        {
            Console.Error.WriteLine(e.Message);
            if (!quiet) MessageBox(0, e is DllNotFoundException or ApplicationException ? $"The window could not be opened. It needs Microsoft Edge WebView2, which you can get from https://go.microsoft.com/fwlink/p/?LinkId=2124703\n\n{e.Message}" : e.Message, "CodeSec Setup", 0x10);
            return 1;
        }
    }

    /// <summary>Goes on from a copy, as a program cannot delete itself while it runs.</summary>
    private static int FromElsewhere(string[] args)
    {
        var copy = Path.Combine(Path.GetTempPath(), $"codesec-uninstall-{Guid.NewGuid():N}.exe");
        File.Copy(Environment.ProcessPath!, copy);
        string[] with = ["--remove", Path.GetDirectoryName(Environment.ProcessPath!)!, "--after", $"{Environment.ProcessId}", .. args.Where(a => a is "--quiet" or "--data")];
        using var p = Process.Start(new ProcessStartInfo(copy, with) { UseShellExecute = false, WorkingDirectory = Path.GetTempPath() });
        return 0;
    }
    private static void WaitFor(string? id)
    {
        try { if (int.TryParse(id, out var n)) using (var p = Process.GetProcessById(n)) p.WaitForExit(10_000); } catch (ArgumentException) { /* it has ended */ }
    }
    private static void DeleteSelf()
    {
        var self = Environment.ProcessPath!;
        if (!Path.GetFileName(self).StartsWith("codesec-uninstall-", StringComparison.Ordinal)) return;
        Process.Start(new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"), $"/d /c ping -n 4 127.0.0.1 >nul & del \"{self}\" & rd /s /q \"{self}.view\"") { UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = Path.GetTempPath() })?.Dispose();
    }

    [LibraryImport("user32.dll")] private static partial uint GetDpiForSystem();
    [LibraryImport("user32.dll")] private static partial int GetSystemMetrics(int what);
    /// <summary>In pixels of the screen, at the size that Windows shows text, and no more than the screen has.</summary>
    private static int Size(int wanted, int metric) => Math.Min((int)(wanted * GetDpiForSystem() / 96), GetSystemMetrics(metric) * 9 / 10);
    // Photino 4.0.16 ends with a damaged heap when it is given the page as text.
    private static string PageFile(string view) { var f = Path.Combine(view, "setup.html"); File.WriteAllText(f, FontUrl().Replace(Resource("setup.html"), m => $"url(data:font/woff2;base64,{Convert.ToBase64String(Bytes(m.Groups[1].Value))})")); return f; }
    // In the page: one that is a file may not load others as fonts.
    [System.Text.RegularExpressions.GeneratedRegex(@"url\(([\w-]+\.woff2)\)")] private static partial System.Text.RegularExpressions.Regex FontUrl();
    private static byte[] Bytes(string name) { using var s = typeof(Program).Assembly.GetManifestResourceStream(name)!; var all = new byte[s.Length]; s.ReadExactly(all); return all; }
    private static string Resource(string name) { using var s = new StreamReader(typeof(Program).Assembly.GetManifestResourceStream(name)!); return s.ReadToEnd(); }

    /// <param name="removing">The folder of the CodeSec to uninstall, or null to install.</param>
    private static void Show(string? removing)
    {
        var view = removing is null ? Path.Combine(Path.GetTempPath(), $"codesec-setup-{Guid.NewGuid():N}") : $"{Environment.ProcessPath}.view";
        Directory.CreateDirectory(view);
        var icon = Path.Combine(view, "icon.ico");
        using (var s = typeof(Program).Assembly.GetManifestResourceStream("icon.ico")!) using (var f = File.Create(icon)) s.CopyTo(f);
        // Notifications would leave a Start menu shortcut to this program, which Windows then takes the icon of the taskbar from.
        window = new PhotinoWindow().SetLogVerbosity(0).SetNotificationsEnabled(false).SetTitle(removing is null ? "CodeSec Setup" : "Uninstall CodeSec").SetUseOsDefaultSize(false).SetSize(Size(940, 0), Size(720, 1)).SetResizable(false).Center().SetTemporaryFilesPath(view).SetIconFile(icon)
            .SetContextMenuEnabled(false).SetDevToolsEnabled(false)
            .RegisterWindowCreatedHandler((_, _) => _ = DwmSetWindowAttribute(window.WindowHandle, 20, 1, sizeof(int)))
            .RegisterWebMessageReceivedHandler((_, text) => _ = Task.Run(() => Receive(text, removing)))
            .RegisterWindowClosingHandler((_, _) => { working?.Cancel(); return working is not null; }) // stopping puts back what was there; the page then says so
            .Load(new Uri(PageFile(view)));
        window.WaitForClose();
        try { if (removing is null) Directory.Delete(view, true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* the web view still ends; it is in the temporary folder */ }
    }

    private static void Tell(object message) { var text = JsonSerializer.Serialize(message, Json); window.Invoke(() => window.SendWebMessage(text)); }

    private static void Receive(string text, string? removing)
    {
        var m = JsonNode.Parse(text)!;
        try
        {
            switch ((string?)m["do"])
            {
                case "start":
                    if (removing is not null) { Tell(new { show = "remove", folder = removing, data = Directory.Exists(Installer.Data) ? Installer.Data : null }); return; }
                    var (choices, now) = Installer.Start();
                    var (all, claude, kits, cli) = Installer.Sizes();
                    Tell(new { show = "choose", version = Installer.Version, now, choices, sizes = new { all, claude, kits, cli }, links = Installer.LinksOwner(choices.Folder), windows11 = ExplorerMenu.Possible });
                    return;
                case "folder":
                    string[] picked = [];
                    window.Invoke(() => picked = window.ShowOpenFolder("Where should CodeSec go?"));
                    if (picked.FirstOrDefault() is { } p) Tell(new { folder = Installer.FolderFor(p) });
                    return;
                case "install":
                    Work(stop => Installer.Install(m["choices"].Deserialize<Choices>(Json)!, Progress, stop));
                    return;
                case "remove":
                    Work(_ => { Installer.Uninstall(removing!, (bool?)m["data"] ?? false, Progress); return null; });
                    return;
                case "stop": working?.Cancel(); return;
                case "open":
                    // Through Explorer, as the app must not get the administrator's rights of this program.
                    using (Process.Start(new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"), [Path.Combine(Installer.Start().Choices.Folder, "CodeSec.exe")]) { UseShellExecute = false })) { }
                    window.Invoke(window.Close);
                    return;
                case "close": window.Invoke(window.Close); return;
            }
        }
        catch (Exception e) { Tell(new { problem = e.Message }); }
    }

    private static readonly Stopwatch sinceTold = Stopwatch.StartNew();
    private static void Progress(int percent, string file)
    {
        lock (sinceTold)
        {
            if (percent < 97 && sinceTold.ElapsedMilliseconds < 40) return; // the window needs no more than that
            sinceTold.Restart();
        }
        Tell(new { percent, file });
    }
    private static void Work(Func<CancellationToken, string?> what)
    {
        using var mine = new CancellationTokenSource();
        if (Interlocked.CompareExchange(ref working, mine, null) is not null) return;
        object end;
        try { end = new { done = true, note = what(mine.Token) }; }
        catch (OperationCanceledException) { end = new { stopped = true }; }
        catch (Exception e) { end = new { problem = e.Message }; }
        working = null;
        Tell(end);
    }
}
