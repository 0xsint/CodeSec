using System.Runtime.InteropServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core;
using CodeSec.Core.Project;
using CodeSec.Core.Share;
using Microsoft.VisualBasic.FileIO;
using Photino.NET;

namespace CodeSec.App;

/// <summary>A window with a page, and the messages between them.</summary>
public abstract partial class Frame(string key)
{
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);
    private static readonly bool Log = Environment.GetEnvironmentVariable("CODESEC_LOG") == "1";
    protected PhotinoWindow? Shown { get; set; }
    public Func<string, JsonArray, Task<object?>> Answer { get; set; } = (_, _) => Task.FromResult<object?>(null);
    public Func<string> Appearance { get; init; } = () => "dark";

    protected PhotinoWindow Make(PhotinoWindow? parent, string title, int width, int height, string icon, string data, string url)
    {
        // With notifications, Photino makes a Start menu shortcut named after the title and Windows takes the icon of the taskbar from it, even when its program is gone.
        var w = new PhotinoWindow(parent).SetLogVerbosity(0).SetNotificationsEnabled(false).SetTitle(title).SetUseOsDefaultSize(false).SetSize(Scaled(width, 0), Scaled(height, 1)).Center().SetTemporaryFilesPath(Path.Combine(data, "webview"))
            .RegisterWindowCreatedHandler((_, _) => Bar())
            .RegisterWebMessageReceivedHandler((_, text) => _ = Task.Run(() => Receive(text)));
        if (File.Exists(icon)) w.SetIconFile(icon);
        w.Load(new Uri(url));
        return w;
    }

    [LibraryImport("user32.dll")] private static partial uint GetDpiForSystem();
    [LibraryImport("user32.dll")] private static partial int GetSystemMetrics(int what);
    /// <summary>In pixels of the screen, at the size that Windows shows text, and no more than the screen has.</summary>
    private static int Scaled(int wanted, int metric) => OperatingSystem.IsWindows() ? Math.Min((int)(wanted * GetDpiForSystem() / 96), GetSystemMetrics(metric) * 9 / 10) : wanted;

    /// <summary>What the page answers a question of the program with.</summary>
    protected virtual void Answered(int id, JsonNode? value) { }
    private async Task Receive(string text)
    {
        JsonNode? m;
        try { m = JsonNode.Parse(text); } catch (JsonException) { return; }
        if (m is not JsonObject || (string?)m["key"] != key) return;
        var (id, channel) = ((int)m["id"]!, (string)m["channel"]!);
        if (channel == "page-answer") { Answered((int)m["args"]![0]!, m["args"]![1]); return; }
        try
        {
            var value = await Answer(channel, m["args"]!.AsArray());
            Post(new { id, value });
            if (Log) Console.Error.WriteLine($"ok {channel}");
        }
        catch (Exception e)
        {
            Post(new { id, error = e.Message });
            if (Log) Console.Error.WriteLine($"no {channel}: {(e is CodeSecException ? e.Message : e)}");
        }
    }
    private void Post(object message)
    {
        var text = JsonSerializer.Serialize(message, Json);
        var w = Shown;
        try { w?.Invoke(() => w.SendWebMessage(text)); } catch (ApplicationException) { /* it is closing */ }
    }
    public void Send(string channel, object? data) => Post(new { channel, data });

    [LibraryImport("dwmapi.dll")] private static partial int DwmSetWindowAttribute(nint window, int attribute, in int value, int size);
    /// <summary>The bar with the title, light or dark like the page.</summary>
    protected void Bar()
    {
        if (!OperatingSystem.IsWindows() || Shown is not { } w) return;
        var appearance = Appearance();
        var dark = appearance == "dark" || (appearance == "system" && Microsoft.Win32.Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "AppsUseLightTheme", 1) is 0);
        _ = DwmSetWindowAttribute(w.WindowHandle, 20, dark ? 1 : 0, sizeof(int));
    }
    public void Recolour() { Send("colours", Appearance()); var w = Shown; w?.Invoke(Bar); }

    protected T On<T>(Func<PhotinoWindow, T> what)
    {
        T result = default!;
        var w = Shown ?? throw new CodeSecException("The window is closed.");
        w.Invoke(() => result = what(w));
        return result;
    }
    public bool Ask(string message, string detail, string yes, string no) => On(w => w.ShowMessage("CodeSec", $"{message}\n\n{detail}\n\nYes: {yes}\nNo: {no}", PhotinoDialogButtons.YesNo, PhotinoDialogIcon.Warning)) == PhotinoDialogResult.Yes;
    public string? PickFolder(string title, string? from = null) => On(w => w.ShowOpenFolder(title, from)).FirstOrDefault();
}

/// <summary>The window for servers, containers and shares.</summary>
public sealed class RemoteFrame(string key) : Frame(key), ISecondWindow
{
    public void Open(PhotinoWindow parent, string icon, string data, string url, Action closed)
    {
        Shown = Make(null, "CodeSec - Remote", 900, 640, icon, data, url);
        Shown.RegisterWindowClosingHandler((_, _) => { Shown = null; _ = Task.Run(closed); return false; });
        Shown.WaitForClose(); // comes back at once: the first window's loop serves this one too
    }
    public string? PickFile(string title, string folder) => On(w => w.ShowOpenFile(title, Directory.Exists(folder) ? folder : null)).FirstOrDefault();
    public string[] PickFiles(string title) => On(w => w.ShowOpenFile(title, null, true)) ?? [];
    public void Close() { var w = Shown; try { w?.Invoke(w.Close); } catch (ApplicationException) { /* it is closing */ } }
}

/// <summary>The main window.</summary>
public sealed partial class Window(string key, string data, string home) : Frame(key), IWindow
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<int, TaskCompletionSource<JsonNode?>> asked = new();
    private readonly List<RemoteFrame> others = [];
    private int next;
    public Action OnColours { get; init; } = () => { };
    public Action Closing { get; set; } = () => { };
    public required string RemoteKey { get; init; }
    public required string RemotePage { get; init; }
    public required string Icon { get; init; }

    public string Data => data;
    public string Home => home;
    public Task InstallExtension(string file) => EditorHost.Install(Path.Combine(home, "vscode-server"), Path.Combine(data, "vscode-server"), file);

    public void Show(string url, string icon)
    {
        Shown = Make(null, "CodeSec", 1500, 900, icon, data, url).RegisterWindowClosingHandler((_, _) =>
        {
            Closing();
            lock (others) foreach (var o in others.ToArray()) o.Close(); // they are of no use without this one
            return false;
        });
        Shown.WaitForClose();
        Shown = null;
    }
    public ISecondWindow OpenRemote(Func<string, JsonArray, Task<object?>> answer, Action closed)
    {
        var frame = new RemoteFrame(RemoteKey) { Appearance = Appearance, Answer = answer };
        lock (others) others.Add(frame);
        var w = Shown ?? throw new CodeSecException("The window is closed.");
        w.Invoke(() => frame.Open(w, Icon, data, RemotePage, () => { lock (others) others.Remove(frame); closed(); }));
        return frame;
    }

    protected override void Answered(int id, JsonNode? value) { if (asked.TryRemove(id, out var done)) done.TrySetResult(value); }
    public async Task<string[]> Unsaved(string root)
    {
        var (id, done) = (Interlocked.Increment(ref next), new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously));
        asked[id] = done;
        Send("page-asked", new { id, name = "unsavedFiles", args = new[] { root } });
        try { return await done.Task.WaitAsync(TimeSpan.FromSeconds(5)) is JsonArray a ? [.. a.Select(x => (string)x!)] : []; }
        catch (TimeoutException) { asked.TryRemove(id, out _); throw new CodeSecException("The main window does not answer, so its unsaved files are not known."); }
    }

    private IReadOnlyList<MenuItem> menu = [];
    /// <summary>The page draws it: a web view has no menus of the system's own to offer.</summary>
    public void Menu(IReadOnlyList<MenuItem> items) { menu = items; Send("menu", items.Select(i => new { i.Label, i.Enabled })); }
    public void Chosen(int which) { if (menu.ElementAtOrDefault(which) is { Enabled: true, Click: { } click }) click(); }

    /* ---- the window itself, as far as the web view does not do it ---- */
    [LibraryImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static partial bool FlashWindow(nint window, [MarshalAs(UnmanagedType.Bool)] bool invert);
    [LibraryImport("user32.dll")] private static partial nint GetForegroundWindow();
    [LibraryImport("user32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static partial bool SetForegroundWindow(nint window);

    public void Colours() { OnColours(); Recolour(); lock (others) foreach (var o in others) o.Recolour(); }
    public void Title(string text) { var w = Shown; w?.Invoke(() => w.SetTitle(text)); }
    public void Focus()
    {
        var w = Shown;
        w?.Invoke(() => { if (w.Minimized) w.SetMinimized(false); if (OperatingSystem.IsWindows()) SetForegroundWindow(w.WindowHandle); });
    }
    public void Attention() { if (!OperatingSystem.IsWindows()) return; var w = Shown; w?.Invoke(() => { if (GetForegroundWindow() != w.WindowHandle) FlashWindow(w.WindowHandle, true); }); }
    public void Links(string scheme, bool on) => AppLink.Register(scheme, on);

    public void Trash(string file)
    {
        if (OperatingSystem.IsWindows()) { FileSystem.DeleteFile(file, UIOption.OnlyErrorDialogs, RecycleOption.SendToRecycleBin); return; }
        var gio = Running.Which("gio") ?? throw new CodeSecException("There is no recycle bin here, so the file was not deleted.");
        var r = Running.Start(gio, ["trash", "--", file]).Done.GetAwaiter().GetResult();
        if (r.Code != 0) throw new CodeSecException(r.Stderr.Trim());
    }
    public void Open(string target) => System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(target) { UseShellExecute = true })?.Dispose();
    public string? PickFile(string? from = null) => On(w => w.ShowOpenFile("Open file", from)).FirstOrDefault();
    public string? PickSave(string suggested) => On(w => w.ShowSaveFile("Save", suggested, suggested.EndsWith(".py", StringComparison.Ordinal) ? [("Python", ["*.py"])] : [("Markdown", ["*.md"]), ("SARIF", ["*.sarif"])])) is { Length: > 0 } p ? p : null;
}
