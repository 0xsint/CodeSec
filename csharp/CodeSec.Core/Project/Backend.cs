using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;

namespace CodeSec.Core.Project;

/// <summary>What only a window can do.</summary>
public interface IWindow
{
    void Send(string channel, object? data);
    /// <summary>Puts a file in the recycle bin.</summary>
    void Trash(string file);
    /// <summary>The folder with CodeSec's own data.</summary>
    string Data { get; }
    /// <summary>The folder with CodeSec's own files.</summary>
    string Home { get; }
    /// <summary>Installs a .vsix in the editor.</summary>
    Task InstallExtension(string file);
    /// <summary>Whether the user agreed.</summary>
    bool Ask(string message, string detail, string yes, string no = "Cancel");
    /// <summary>Opens a web page or a folder outside the window.</summary>
    void Open(string target);
    /// <summary>Asks for a look, when the user is in another program.</summary>
    void Attention();
    /// <summary>The window's title.</summary>
    void Title(string text);
    /// <summary>Whether links of this type open CodeSec.</summary>
    void Links(string scheme, bool on);
    /// <summary>Light or dark changed.</summary>
    void Colours();
    /// <summary>The files of a folder that have unsaved edits in the window.</summary>
    Task<string[]> Unsaved(string root) => Task.FromResult(Array.Empty<string>());
    /// <summary>Brings the window to the front.</summary>
    void Focus() { }
    /// <summary>Opens the window that shows servers. `answer` takes what its page asks for.</summary>
    ISecondWindow OpenRemote(Func<string, JsonArray, Task<object?>> answer, Action closed);
    /// <param name="from">The folder to start in; null for the one the system remembers.</param>
    string? PickFolder(string title, string? from = null);
    string? PickFile(string? from = null);
    string? PickSave(string suggested);
    /// <summary>Shows a menu where the mouse is.</summary>
    void Menu(IReadOnlyList<MenuItem> items) { }
}

/// <summary>Everything the window can ask for, by the names in preload.js. It knows nothing about the window itself.</summary>
public sealed partial class Backend : IDisposable
{
    /// <summary>There: on a server. Its Root is then the name of both.</summary>
    private sealed record Project(string Root, string? Only, bool There = false) { public ScanResult? Scan { get; set; } public bool? PortLive { get; set; } public List<FileFindings> Results => Scan?.Results ?? []; }

    private readonly Dictionary<string, Func<JsonArray, Task<object?>>> handlers = [];
    private readonly IWindow window;
    private readonly Settings settings;
    private readonly Git git;
    private readonly Terminals terminals;
    private readonly Completion suggest = new();
    private readonly HashSet<string> outside = [];
    private Project? open;
    private CancellationTokenSource scan = new();
    private CancellationTokenSource? run;
    private readonly LintTools.Checker checker = new();
    /// <summary>The Node.js that comes with the editor, or null to look on the PATH.</summary>
    private string? Node => Path.Combine(window.Home, "vscode-server", OperatingSystem.IsWindows() ? "node.exe" : "node") is var n && File.Exists(n) ? n : null;

    private Debugger? debugging;
    private void StopDebugging() { debugging?.Stop(); debugging = null; }

    private Project Current => open is { There: true } ? throw new CodeSecException("This is not possible for a project on a server.") : open ?? throw new CodeSecException("Open a project first.");
    private Func<string, bool> Excluded => Files.Excluder(settings.List("exclude"));
    /// <summary>The open project's folder, and the only file of it that is open, if it is one.</summary>
    public (string Root, string? Only)? OpenPlace => open is { There: false } o ? (o.Root, o.Only) : null;
    /// <summary>The names in preload.js that work.</summary>
    public IReadOnlyCollection<string> Names => handlers.Keys;

    private static string S(JsonNode? n) => (string?)n ?? "";
    private static string[] Many(JsonNode? n) => [.. n!.AsArray().Select(S)];

    /// <summary>Adds what the window's own part can do.</summary>
    public void On(string name, Func<JsonArray, Task<object?>> what) => handlers.Add(name, what);
    private string? lastFolder;
    /// <summary>The open project's folder, or for one on a server, the last that was open on this computer.</summary>
    private string? WorkingFolder => (open is { There: false } o ? o.Root : lastFolder) is { } f && Directory.Exists(f) ? Path.GetFullPath(f) : null;
    private void On(string name, Func<JsonArray, object?> what) => handlers.Add(name, a => Task.FromResult(what(a)));
    private void Do(string name, Action<JsonArray> what) => handlers.Add(name, a => { what(a); return Task.FromResult<object?>(null); });

    /// <param name="server">Whether this is the agent on a server, whose window is elsewhere.</param>
    public Backend(IWindow window, Settings settings, string? start, bool server = false)
    {
        (this.window, this.settings, this.server) = (window, settings, server);
        log = new(window.Data, () => settings.On("log", "verbose"));
        git = new((line, stream) => window.Send("git-line", new { line, stream }));
        terminals = new(window.Send, () => open is { There: false } o ? o.Root : null);

        On("ready", _ => { if (start is not null) OpenPath(start); return settings.Now; });
        On("settings-get", _ => settings.Now);
        On("settings-set", a =>
        {
            var (next, before, rules, servers) = (a[0]!.AsObject(), settings.Now, SecretRules, settings.On("editor", "languageServers"));
            if ((string?)next["appearance"] != (string?)before["appearance"] && (string?)next["extensions"]?["theme"] == (string?)before["extensions"]?["theme"] && next["extensions"] is JsonObject x) x["theme"] = ""; // light or dark was chosen instead
            settings.Write(next);
            SettingsApplied(rules, servers);
            return settings.Now;
        });
        Do("open-path", a => OpenPath(S(a[0])));
        Do("open-folder", _ => { if (window.PickFolder("Open folder", WorkingFolder) is { } p) OpenPath(p); });
        Do("open-file", _ => { if (window.PickFile(WorkingFolder) is { } p) OpenPath(p); });
        Do("rescan", _ => Rescan());
        Do("export", _ => Export());
        On("explain", a => Explain.Html(Explain.Rule(S(a[0]))));

        On("file-tree", _ => open is { } o ? ProjectFiles.Tree(o.Root, Excluded) : null);
        On("read", a => ProjectFiles.ReadText(FileOf(S(a[0]))));
        Do("write-file", a =>
        {
            if (outside.Contains(S(a[0]))) { File.WriteAllText(FileOf(S(a[0])), S(a[1])); return; }
            ProjectFiles.Write(Current.Root, S(a[0]), S(a[1]));
            Rescan();
        });
        Do("create-file", a => { ProjectFiles.CreateFile(Current.Root, S(a[0])); Rescan(); });
        Do("create-folder", a => { ProjectFiles.CreateFolder(Current.Root, S(a[0])); Rescan(); });
        Do("fs-rename", a =>
        {
            var (from, to) = (S(a[0]!["from"]), S(a[0]!["to"]));
            ProjectFiles.Move(Current.Root, from, to);
            window.Send("path-renamed", new { from, to });
            Rescan();
        });
        On("fix", a =>
        {
            var (rel, f) = (S(a[0]), a[1]!);
            var line = (int)f["line"]!;
            if (!window.Ask($"{S(a[2])}?", $"This changes {rel} (line {line + 1}) on disk.", "Apply fix")) return false;
            ProjectFiles.ApplyFix(Current.Root, rel, S(f["ruleId"]), line, (int)f["col"]!, settings.List("disabledRules"), settings.MinSeverity);
            Rescan();
            return true;
        });
        Do("suppress", a => { ProjectFiles.Suppress(Current.Root, S(a[0]), S(a[1]!["ruleId"]), (int)a[1]!["line"]!); Rescan(); });
        On("fixes", a => open is null || Excluded(S(a[0])) ? Array.Empty<object>() : ProjectFiles.FixesFor(S(a[0]), S(a[1]), settings.List("disabledRules"), settings.MinSeverity));

        Do("run-start", a => _ = Run(FileOf(S(a[0]))));
        Do("run-stop", _ => run?.Cancel());
        On("debuggable", a => Debugger.Fits(FileOf(S(a[0]))));
        On("debug-start", async a =>
        {
            StopDebugging();
            Debugger? mine = null;
            try
            {
                debugging = mine = await Debugger.Start(Node ?? "node", FileOf(S(a[0])), a[1]?.AsArray().Select(l => (int)l!) ?? [], p => window.Send("debug-paused", p), line => window.Send("debug-console", line),
                    code => { window.Send("debug-exited", code); if (debugging == mine) debugging = null; });
            }
            catch (CodeSecException e) { window.Send("debug-console", $"Could not start the debugger: {e.Message}"); window.Send("debug-exited", null); }
            return null;
        });
        On("debug-set-breakpoints", async a => { if (debugging is { } d) await d.SetBreakpoints([.. a[0]!.AsArray().Select(l => (int)l!)]); return null; });
        foreach (var (name, how) in new[] { ("resume", "resume"), ("step-over", "stepOver"), ("step-into", "stepInto"), ("step-out", "stepOut") })
            On($"debug-{name}", async _ => { if (debugging is { } d) await d.Go(how); return null; });
        On("debug-evaluate", async a => debugging is { } d ? await d.Evaluate(S(a[0]), (string?)a.ElementAtOrDefault(1)) : "Not debugging.");
        Do("debug-stop", _ => StopDebugging());

        On("terminal-start", _ => terminals.List());
        On("terminal-open", a => { terminals.List(false); var o = a.ElementAtOrDefault(0); return terminals.Open((string?)o?["name"], (string?)o?["command"], (string?)o?["cwd"]); });
        Do("terminal-input", a => terminals.Input(S(a[0]!["id"]), S(a[0]!["line"])));
        On("terminal-interrupt", async a => { await terminals.Interrupt(S(a[0])); return null; });
        Do("terminal-close", a => terminals.Close(S(a[0])));
        On("terminal-complete", a => new { items = suggest.For(S(a[0]!["line"]), (int?)a[0]!["cursor"], terminals.FolderOf(S(a[0]!["id"])), a[0]!["history"] is JsonArray h ? Many(h) : []) });
        On("terminal-tasks", _ => Completion.Tasks(open is { There: false } o ? o.Root : null));

        Gits();
        Vixen();
        Extending();
        Mapping();
        Talking();
        Claudes();
        Codexes();
        Acps();
        GuestAis();
        Sharing();
        Ports();
        GitHubs();
        Remotes();
        Fuzzing();
        Handing();
        FileMenus();
        Languages();
        VixCodes();
        if (server) { Serving(); return; }
        ApplyDiscord();
        WatchSettings();
    }

    private void Gits()
    {
        On("git-available", async _ => await Git.Available());
        On("git-status", async _ => open is not { } o ? new { noProject = true } : !Git.IsRepo(o.Root) ? new { noRepo = true } : await Git.Status(o.Root));
        On("git-excluded", async _ => await Git.Excluded(Current.Root));
        On("git-exclude", a => Ignore(S(a[0]), true));
        On("git-include", a => Ignore(S(a[0]), false));
        On("git-normalize-url", a => { var (url, branch) = Git.Normalize(S(a[0])); return new { url, branch }; });
        Do("git-cancel", _ => git.Cancel());
        On("git-stage", async a => await git.Run(Current.Root, ["add", "--", .. Many(a[0])]));
        On("git-unstage", async a => await git.Run(Current.Root, ["reset", "--", .. Many(a[0])])); // "restore --staged" fails before the first commit
        On("git-discard", async a =>
        {
            var paths = Many(a[0]);
            if (!window.Ask("Discard changes?", $"This permanently reverts {(paths.Length == 1 ? paths[0] : $"{paths.Length} files")} to the last commit. This cannot be undone.", "Discard")) return null;
            await git.Run(Current.Root, ["checkout", "--", .. paths]);
            Rescan();
            return null;
        });
        void Then(string name, Func<JsonArray, string, Task<Outcome>> what) => On(name, async a => { var r = await what(a, Current.Root); Rescan(); return r; });
        static string Branch(JsonNode? n) => S(n) is var b && b.StartsWith('-') ? throw new CodeSecException($"\"{b}\" is not a branch name.") : b; // git would take it for an option
        Then("git-init", (_, root) => git.Run(root, "init"));
        Then("git-commit", (a, root) => git.Must("Commit", root, "commit", "-m", S(a[0])));
        Then("git-conclude-merge", (_, root) => git.Run(root, "commit", "--no-edit"));
        Then("git-checkout", (a, root) => git.Run(root, "checkout", Branch(a[0])));
        Then("git-new-branch", (a, root) => git.Run(root, "checkout", "-b", Branch(a[0])));
        Then("git-merge", (a, root) => git.Run(root, "merge", Branch(a[0])));
        Then("git-pull", (_, root) => git.Must("Pull", root, "pull"));
        Then("git-sync", async (_, root) => { await git.Must("Sync", root, "pull"); return await git.Push(root, "Sync"); });
        On("git-push", async _ => await git.Push(Current.Root));
        On("git-fetch", async _ => await git.Must("Fetch", Current.Root, "fetch"));
        On("git-clone", async a =>
        {
            var (url, branch) = Git.Normalize(S(a[0]));
            var name = url.Split('/')[^1];
            if (name.EndsWith(".git", StringComparison.Ordinal)) name = name[..^4];
            if (name is "" or "." or ".." || !name.All(c => char.IsAsciiLetterOrDigit(c) || c is '_' or '.' or '-')) throw new CodeSecException("That URL does not name a repository.");
            // On a server there is no folder dialog; it goes next to the open project.
            if ((server ? Path.GetDirectoryName(Current.Root) : window.PickFolder("Choose where to clone it (a new folder is created inside)")) is not { } parent) return new { cancelled = true };
            var to = Path.Combine(parent, name);
            if (ProjectFiles.Exists(to)) throw new CodeSecException($"{to} already exists.");
            if (server && !window.Ask("Clone this repository on the server?", $"{url}\ninto {to}", "Clone")) return new { cancelled = true };
            var r = await git.Run(parent, "clone", "--", url, to);
            if (r.Code == 0)
            {
                if (branch is not null && !branch.StartsWith('-')) await git.Run(to, "checkout", branch);
                OpenPath(to);
            }
            return r;
        });
    }

    private async Task<object?> Ignore(string rel, bool exclude)
    {
        var root = Current.Root;
        try
        {
            if (!exclude) await Git.Include(root, rel);
            else if (await Git.Exclude(root, rel)) window.Send("problem", $"{rel} was in the repository before. Your next commit removes it from the current files, but it stays in the history. If it held a password or key, replace that.");
            else window.Send("problem", $"{rel} is excluded from GitHub");
            if (!exclude) window.Send("problem", $"{rel} is included in GitHub");
        }
        catch (CodeSecException e) { window.Send("problem", e.Message); }
        window.Send("git-ignore-changed", new { });
        return null;
    }

    /// <summary>The file a tab stands for: one of the project, or one that the user opened from elsewhere.</summary>
    private string FileOf(string rel) => outside.Contains(rel) ? Path.GetFullPath(rel) : ProjectFiles.Resolve(Current.Root, rel);

    /// <summary>A folder becomes the project. A file gets a tab; with no project open, it is scanned alone.</summary>
    public void OpenPath(string target)
    {
        if (target == "" || !ProjectFiles.Exists(target)) { window.Send("problem", $"Cannot open {target}"); return; }
        var full = Path.GetFullPath(target);
        if (Directory.Exists(full) && remote is not null) { _ = Task.Run(async () => { await LeaveRemote(); OpenPath(full); }); return; }
        if (Directory.Exists(full)) { if (open?.Root != full) StopCompile(); OpenTarget(full, null); return; }
        if (open is null) OpenTarget(Path.GetDirectoryName(full)!, full);
        try { window.Send("file-opened", new { rel = open!.There ? throw new CodeSecException("") : ProjectFiles.Slashes(Path.GetRelativePath(ProjectFiles.Real(open!.Root), ProjectFiles.Resolve(open.Root, full))) }); }
        catch (CodeSecException)
        {
            var key = ProjectFiles.Slashes(full);
            outside.Add(key);
            window.Send("file-opened", new { rel = key, outside = new { } });
        }
    }
    private void Rescan()
    {
        if (remote is { } r) _ = Task.Run(async () => { try { await r.Invoke("rescan"); } catch (CodeSecException) { /* reported by itself */ } });
        else if (open is { } o) OpenTarget(o.Root, o.Only);
    }

    /// <summary>fromCollab: because a guest changed something, of which the others already know.</summary>
    private void OpenTarget(string root, string? only, bool fromCollab = false)
    {
        if (joined is { } j && j.Root != root) LeaveJoined();
        if (sharing is { } s)
        {
            if (s.Root != root) _ = Task.Run(() => StopSharing(false));
            else if (!fromCollab) _ = Task.Run(() => s.Server?.Changed()); // the files on the disk moved
        }
        scan.Cancel();
        run?.Cancel();
        StopDebugging();
        if (open?.Root != root) window.Title($"{(Path.GetFileName(root) is { Length: > 0 } name ? name : root)} - CodeSec"); // tells the windows apart
        scan = new();
        var cancel = scan.Token;
        var changed = open?.Root != root;
        var mine = open = new(root, only);
        lastFolder = root;
        if (changed) { ClaudeOpened(root); CodexOpened(root); AcpsOpened(root); Announce(); ResetLanguages(); } else lsp.Refresh();
        ShowOnDiscord();
        window.Send("scanning", new { root, only, count = 0 });
        _ = Task.Run(async () =>
        {
            try
            {
                var lint = settings.On("lint", "enable");
                var r = mine.Scan = await ProjectScan.Full(root, only, settings.List("exclude"), settings.List("disabledRules"), settings.MinSeverity, lint, Node, count => window.Send("scanning", new { root, only, count }), cancel);
                if (r.Info.Server is { IsServer: true, Port: { } port }) mine.PortLive = await IsPortOpen(port);
                if (cancel.IsCancellationRequested) return;
                if (server) window.Send("project-state", new { r.Summary, r.Info, r.Godot, mine.PortLive }); // the app has its own copy to work with
                window.Send("scanned", new { root, only = only is null ? null : Path.GetFileName(only), r.Count, r.Results, hasInfo = true, mine.PortLive, fromCollab, r.Problems });
                var found = lint && settings.On("lint", "compilers") ? await checker.Check(root, r.ToCheck, cancel) : [];
                if (!cancel.IsCancellationRequested) window.Send("checked", new { root, results = found });
            }
            catch (OperationCanceledException) { /* scanned again, or another project */ }
            catch (Exception e) { window.Send("problem", $"Scan failed: {(e is AggregateException { InnerException: { } inner } ? inner : e).Message}"); }
        }, CancellationToken.None);
    }

    private static async Task<bool> IsPortOpen(int port)
    {
        using var client = new System.Net.Sockets.TcpClient();
        using var limit = new CancellationTokenSource(600);
        try { await client.ConnectAsync("127.0.0.1", port, limit.Token); return true; } catch (Exception e) when (e is System.Net.Sockets.SocketException or OperationCanceledException or ArgumentOutOfRangeException) { return false; }
    }

    private void Export()
    {
        if (open is not { } o || window.PickSave(Path.Combine(o.There ? Environment.GetFolderPath(Environment.SpecialFolder.MyDocuments) : o.Root, "codesec-report.md")) is not { } to) return;
        File.WriteAllText(to, to.EndsWith(".sarif", StringComparison.OrdinalIgnoreCase) ? Report.ToSarif(o.Results, typeof(Backend).Assembly.GetName().Version!.ToString(3)) : Report.ToMarkdown(o.Results));
    }

    private async Task Run(string file)
    {
        run?.Cancel();
        var mine = run = new();
        int? code = null;
        string? error = null;
        var lines = new Queue<string>();
        void Line(string line, string stream) { window.Send("run-line", new { line, stream }); lock (lines) { lines.Enqueue(line); if (lines.Count > 4000) lines.Dequeue(); } }
        try { code = await Runner.Run(file, Line, child => mine.Token.Register(child.Stop), mine.Token); }
        catch (OperationCanceledException) { /* stopped */ }
        catch (Exception e) { error = e.Message; }
        // A clean end means that whatever looks like an error was just output.
        string text;
        lock (lines) text = string.Join('\n', lines);
        var folder = Path.GetDirectoryName(file)!;
        window.Send("run-exit", new { code, error, problems = code is null or 0 ? [] : LintTools.ByFile(LintTools.Parse(text, ProjectFiles.Real(open is { There: false } o ? o.Root : folder), folder, "run")) });
    }

    public void Dispose()
    {
        watching?.Dispose();
        lsp.Dispose();
        fuzzing?.Cancel();
        uploading?.Cancel();
        tasks.StopAll();
        StopDebugging();
        EndRemotes();
        EndSharing();
        scan.Cancel();
        run?.Cancel();
        git.Cancel();
        terminals.CloseAll();
        StopAi();
        StopCompile();
        converting?.Cancel();
        vix.Stop().Wait(4000);
    }
}
