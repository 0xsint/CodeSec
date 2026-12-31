using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Remote;

namespace CodeSec.Core.Project;

/// <summary>The window that signs in to servers and shows their files.</summary>
public interface ISecondWindow
{
    void Send(string channel, object? data);
    bool Ask(string message, string detail, string yes, string no = "Cancel");
    string? PickFolder(string title, string? from = null);
    string? PickFile(string title, string folder);
    string[] PickFiles(string title);
    void Close();
}

/// <summary>
/// Servers, containers and shares. A folder there is edited where it is, by CodeSec's own backend on that machine (RemoteProject), or on
/// request as a local copy linked to it.
/// </summary>
public sealed partial class Backend
{
    private const int ManyFiles = 1000, ManyBytes = 50 * 1024 * 1024;

    /// <summary>What the project's backend does, wherever it runs. Everything else is for the app itself.</summary>
    private static readonly HashSet<string> OverThere = ["rescan", "fix", "suppress", "fuzz-run", "fuzz-stop", "agent-run-action", "generate-insert", "file-tree", "create-file", "create-folder", "fs-rename",
        "compile-start", "compile-stop", "terminal-start", "terminal-open", "terminal-input", "terminal-interrupt", "terminal-complete", "terminal-close", "terminal-tasks", "paste", "delete",
        "git-available", "git-init", "git-status", "git-excluded", "git-exclude", "git-include", "git-stage", "git-unstage", "git-discard", "git-commit", "git-conclude-merge", "git-checkout", "git-new-branch",
        "git-merge", "git-pull", "git-push", "git-fetch", "git-sync", "git-cancel", "git-clone", "gh-status", "gh-login", "gh-publish",
        "collab-set-readonly", "collab-guest", "collab-guest-readonly", "collab-stop", "collab-live-send", "collab-live-sync",
        "read", "write-file", "run-start", "run-stop", "debuggable", "debug-start", "debug-set-breakpoints", "debug-resume", "debug-step-over", "debug-step-into", "debug-step-out", "debug-evaluate", "debug-stop"];
    private static readonly HashSet<string> OfFile = ["read", "write-file", "run-start", "debuggable", "debug-start"];
    /// <summary>What only the app asks its agent for.</summary>
    private static readonly HashSet<string> ForApp = ["tool", "write-files", "ghost-context", "is-repo", "collab-status", "collab-start", "close", "ai-far-on", "ai-far-tell", "ai-far-done", "ai-far-run"];

    private sealed class ServerFile(string place, string path) { public string Place => place; public string Path => path; public RemoteStat? Seen { get; set; } }
    private sealed class HostKeys(Backend b, ISecondWindow asker, SshProfile p) : IHostKeys
    {
        private sealed record Seen(string Type, string Fingerprint);
        private static readonly Lock gate = new();
        private readonly string file = Path.Combine(b.window.Data, "ssh-hosts.json"), name = $"{p.Host}:{p.Port}";
        private Dictionary<string, Seen> All() { try { return JsonSerializer.Deserialize<Dictionary<string, Seen>>(File.ReadAllText(file), Report.Json) ?? []; } catch (Exception e) when (e is IOException or JsonException) { return []; } }
        public bool Known(string type, string print) { lock (gate) return All().GetValueOrDefault(name)?.Fingerprint == print; }
        /// <summary>Asks about a server seen for the first time, and warns loudly when a known one has a different key.</summary>
        public bool Ask(string type, string print)
        {
            Seen? before;
            lock (gate) before = All().GetValueOrDefault(name);
            var ok = before is not null
                ? asker.Ask($"The identity of {name} has changed", $"Someone may be intercepting the connection, or the server was reinstalled. Only continue if you know why it changed.\n\nNow:    {type} {print}\nBefore: {before.Type} {before.Fingerprint}", "Trust the new key")
                : asker.Ask($"First connection to {name}", $"Check that this is the fingerprint of your server's key:\n\n{type}\n{print}\n\nIt is remembered, and you are warned if it ever changes.", "Connect");
            if (ok) lock (gate) { var all = All(); all[name] = new(type, print); ProjectFiles.Replace(file, JsonSerializer.Serialize(all, Report.Json)); }
            return ok;
        }
    }

    private readonly bool server; // this is the agent
    private RemoteProject? remote;
    private bool runsHere, debugsHere; // what was started last, though the project is not here
    private readonly Dictionary<string, Place> places = [];
    private readonly Dictionary<string, ServerFile> serverFiles = []; // single files edited on a server, by their name in the editor
    private readonly HashSet<ISecondWindow> remoteWindows = [];
    private readonly HashSet<RemoteProject> claudeAllowed = [];
    private Links links = null!;
    private Kit kit = null!;
    private Features features = new();
    private static string Copies => Environment.GetEnvironmentVariable("CODESEC_COPIES") is { Length: > 0 } own ? own : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "CodeSec-SSH");

    /// <summary>The optional parts chosen in the installer, which writes features.json. Without that file everything is on.</summary>
    public sealed record Features(bool Ssh = true, bool Server = true, bool Network = true, bool GitExclude = true, bool Containers = true)
    {
        public static Features Read(string home)
        {
            try { var f = JsonNode.Parse(File.ReadAllText(Path.Combine(home, "features.json")))!; bool On(string n) => (bool?)f[n] ?? true; return new(On("ssh"), On("server") && On("ssh"), On("network"), On("gitExclude"), On("containers")); } // the server part is reached over SSH
            catch (Exception e) when (e is IOException or JsonException or InvalidOperationException or NullReferenceException) { return new(); }
        }
    }

    private static string Some(IReadOnlyCollection<string> list, int n = 15) => string.Join('\n', list.Take(n)) + (list.Count > n ? $"\n… and {list.Count - n} more" : "");
    private Place PlaceOf(string id) { lock (places) return places.GetValueOrDefault(id) ?? throw new CodeSecException("Not connected to this server."); }
    private bool IsConnected(string id) { lock (places) return places.ContainsKey(id); }
    /// <summary>Remembers a connection; the one before it with that name ends.</summary>
    private void Keep(Place p) { Place? old; lock (places) { old = places.GetValueOrDefault(p.Id); places[p.Id] = p; } if (old != p) old?.Dispose(); }

    /// <summary>The server's part of an answer from anywhere: which backend a call goes to.</summary>
    public Task<object?> Invoke(string name, JsonArray args)
    {
        if (!handlers.TryGetValue(name, out var here)) throw new CodeSecException($"This part of CodeSec is not in the C# version yet ({name}).");
        var rel = OfFile.Contains(name) && args.ElementAtOrDefault(0) is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;
        if (rel is not null && IsServerFile(rel))
        {
            if (name == "read") return AsObject(ReadServerFile(rel, true));
            if (name == "write-file") return AsObject(WriteServerFile(rel, S(args[1])));
            if (name == "run-start") window.Send("run-exit", new { code = (int?)null, error = "To run this file, open its folder in the SSH window.", problems = Array.Empty<object>() });
            return Task.FromResult<object?>(name == "debuggable" ? false : null);
        }
        if (remote is not { } r || !OverThere.Contains(name)) return here(args);
        var outsider = rel is not null && outside.Contains(rel);
        if (name == "run-start") runsHere = outsider;
        if (name == "debug-start") debugsHere = outsider;
        if (outsider || (runsHere && name == "run-stop") || (debugsHere && name != "debug-start" && name.StartsWith("debug-", StringComparison.Ordinal))) return here(args);
        return AsObject(r.Invoke(name, [.. args]));
    }
    private static async Task<object?> AsObject<T>(Task<T> t) => await t;
    /// <summary>The same for the agent, which has no other backend and only takes what is meant for it.</summary>
    public Task<object?> InvokeHere(string name, JsonArray args) => (OverThere.Contains(name) || ForApp.Contains(name)) && handlers.TryGetValue(name, out var here) ? here(args) : throw new CodeSecException($"Unknown request: {name}");
    /// <summary>The app that this agent works for changed its settings.</summary>
    public void SettingsUsed() { if (sharing?.Server is { } s) { s.SetApprove(settings.On("collab", "approve")); s.SecretsChanged(); } }

    /// <summary>For the agent.</summary>
    private void Serving()
    {
        On("tool", async a => await tools.Run(S(a[0]), a.ElementAtOrDefault(1) as JsonObject ?? []));
        On("is-repo", _ => open is { } o && Git.IsRepo(o.Root));
        On("ghost-context", a => open is { } o ? CodeSec.Core.Ai.GhostContext.Related(o.Root, S(a[0]), S(a[1]!["before"]), S(a[1]!["after"]), a[1]!["recent"] is JsonArray r ? Many(r) : [], Excluded) : []);
        On("write-files", a => a[0]!.AsObject().Select(f =>
        {
            var full = ProjectFiles.ResolveNew(Current.Root, (bool?)a.ElementAtOrDefault(1) ?? false ? ProjectFiles.Unique(Current.Root, f.Key) : f.Key);
            File.WriteAllText(full, S(f.Value), new UTF8Encoding(false));
            return full;
        }).ToList());
        On("close", async _ => { Closing(); await StopSharing(false); return null; });
        ServeFarAis();
    }
    private async Task<object> RunTool(string name, JsonObject args) => remote is { } r ? (object?)await r.Invoke("tool", name, args) ?? "" : await tools.Run(name, args);

    /* ---------------- single files on a server ---------------- */
    private bool IsServerFile(string name) { lock (serverFiles) return serverFiles.ContainsKey(name); }
    private async Task<string> ReadServerFile(string name, bool forTab)
    {
        ServerFile f;
        lock (serverFiles) f = serverFiles[name];
        var at = PlaceOf(f.Place);
        var st = await at.Stat(f.Path) ?? throw new CodeSecException($"{name} is no longer there.");
        if (st.Type != "file") throw new CodeSecException($"{name} is not a regular file.");
        if (st.Size > Files.MaxBytes) throw new CodeSecException("File is too large to show.");
        var bytes = await at.Read(f.Path);
        if (bytes.Contains((byte)0)) throw new CodeSecException($"{Place.Name(f.Path)} is not a text file.");
        if (forTab) f.Seen = st; // what the user edits from; the chat reading the file does not count
        return Encoding.UTF8.GetString(bytes);
    }
    private async Task<object?> WriteServerFile(string name, string text)
    {
        ServerFile f;
        lock (serverFiles) f = serverFiles[name];
        var at = PlaceOf(f.Place);
        var st = await at.Stat(f.Path);
        if (st is not null && f.Seen is { } seen && (st.Mtime != seen.Mtime || st.Size != seen.Size) && !window.Ask($"{name} was changed there since you opened it", "Overwriting replaces that version with yours.", "Overwrite")) throw new CodeSecException($"{Place.Name(f.Path)} was not saved.");
        f.Seen = await at.Write(f.Path, Encoding.UTF8.GetBytes(text));
        return null;
    }
    /// <summary>The text of any file a tab can show: of the project, opened from elsewhere, or a single one on a server.</summary>
    private async Task<string> ReadAny(string rel) => IsServerFile(rel) ? await ReadServerFile(rel, false) : remote is { } r && !outside.Contains(rel) ? S(await r.Invoke("read", rel)) : ProjectFiles.ReadText(FileOf(rel));
    private string FullName(string rel) => outside.Contains(rel) || IsServerFile(rel) ? rel : remote is { } r ? $"{r.Label}/{rel}" : FileOf(rel);

    /* ---------------- the ports of a server ---------------- */
    private RemotePorts? ports;
    private object? ShowPorts() => remote is not { } r ? null : new
    {
        on = settings.On("remote", "forwardPorts"), known = ports?.Known ?? true, server = r.Id,
        list = (ports?.State ?? []).Select(p => new { port = p.Number, command = p.Command, web = p.Web, here = p.Here, url = p.Web && p.Here is { } h ? $"http://localhost:{h}" : null, problem = p.Problem }),
    };
    private void TellPorts() => window.Send("remote-ports", ShowPorts());
    private void Ports()
    {
        On("ports-state", _ => ShowPorts());
        On("ports-auto", a => { settings.Set("remote", "forwardPorts", a[0]?.GetValueKind() == JsonValueKind.True); ports?.Apply(); return ShowPorts(); });
        On("ports-forward", async a => { if (ports is { } p) await p.Forward((int)a[0]!); return ShowPorts(); });
        On("ports-close", a => { ports?.Close((int)a[0]!); return ShowPorts(); });
        Do("ports-open", a => { if (ports?.State.Find(p => p.Number == (int)a[0]!) is { Web: true, Here: { } here }) window.Open($"http://localhost:{here}"); });
    }

    /* ---------------- a project on a server ---------------- */
    private async Task OpenRemote(string id, string root, string bin)
    {
        RemoteProject next = null!;
        next = new(id, root, bin, () => PlaceOf(id), settings, features, new(
            (channel, data) => { if (remote == next) FromRemote(next, channel, data); }, (message, detail, yes, no) => window.Ask(message, detail, yes, no), GitHubCode,
            changed => { if (remote == next) RemoteScans(next, changed); }, () => { if (remote == next) { EndRemoteShare(); Announce(); } }));
        var before = open;
        await LeaveRemote();
        if (sharing is not null) { Closing(); await StopSharing(false); }
        LeaveJoined();
        CloseProject();
        remote = next;
        try { await next.Start(); }
        catch
        {
            (remote, open) = (null, null);
            if (before is { There: false }) OpenPath(before.Only ?? before.Root); // back to what was open
            throw;
        }
        RemoteScans(next, true);
        ports?.Dispose();
        RemotePorts mine = null!;
        mine = ports = new(() => next.Connection, next.Bin, () => settings.On("remote", "forwardPorts"), () => { if (ports == mine && remote == next) TellPorts(); });
        mine.Apply();
    }
    private void RemoteScans(RemoteProject r, bool changed)
    {
        if (open is { There: true } same && same.Root == r.Label) { same.PortLive = null; if (!changed) return; }
        open = new(r.Label, null, true);
        window.Title($"{r.Label} - CodeSec");
        ClaudeOpened(r.Label);
        CodexOpened(r.Label);
        AcpsOpened(r.Label);
        ResetLanguages();
        ShowOnDiscord();
        Announce();
    }
    private void FromRemote(RemoteProject r, string channel, JsonNode? data)
    {
        if (channel == "ai-far") { FromFar(r, data); return; }
        if (channel == "scanned" && open is { There: true } o) (o.Scan, o.PortLive) = (r.Scan, r.PortLive);
        if (channel == "collab-live" && (string?)data?["type"] == "stopped") EndRemoteShare();
        window.Send(channel, data);
        if (channel == "collab-guests" && data?["list"] is JsonArray list) { if (sharing is { } s) s.Guests = list.Count(g => (string?)g?["state"] != "waiting"); Notice(list.Where(g => (string?)g?["state"] == "waiting").Select(g => S(g!["id"]))); }
    }
    private async Task LeaveRemote()
    {
        if (remote is not { } old) return;
        ports?.Dispose();
        ports = null;
        StopThere();
        await old.DisposeAsync();
        EndRemoteShare();
        if (remote == old) (remote, open) = (null, null);
        TellPorts();
    }
    /// <summary>Ends all that belongs to the open project of this computer.</summary>
    private void CloseProject()
    {
        scan.Cancel();
        run?.Cancel();
        StopDebugging();
        StopCompile();
        terminals.CloseAll();
        git.Cancel();
        open = null;
    }
    /// <summary>For the editor that runs where the project is; the app sets it.</summary>
    public Action StopThere { get; set; } = () => { };
    public (string Id, string Label, string Root, string Bin, Place Place, object Same)? There => remote is { } r ? (r.Id, r.Label, r.Root, r.Bin, r.Connection, r) : null;

    /* ---------------- the link of the open project, if it has one ---------------- */
    private Link? OpenLink => open is { There: false } o && !server ? links.Get(o.Root) : null;
    private object? LinkState() => remote is { } r ? new { root = r.Label, label = r.Label, inPlace = true, auto = false, connected = IsConnected(r.Id) }
        : OpenLink is { } l ? new { root = l.Root, label = $"{l.ProfileId}:{l.RemoteDir}", auto = l.Auto, connected = IsConnected(l.ProfileId) } : null;
    private void Announce() { if (!server) window.Send("ssh-link", LinkState()); }
    private async Task<HashSet<string>> Editing(Link l) => [.. await window.Unsaved(l.Root)];

    private Link LinkFor(string id, string folder)
    {
        // The open project may itself be linked to this place (a local project sent there earlier).
        if (OpenLink is { } now && now.ProfileId == id && now.RemoteDir == folder) return now;
        var root = Transfer.FolderFor(Copies, id, folder);
        Directory.CreateDirectory(root);
        return links.Set(root, id, folder);
    }
    private async Task ShowInEditor(string root, string? rel)
    {
        await LeaveRemote();
        OpenPath(root);
        window.Send("ssh-opened", new { rel });
        Announce();
        window.Focus();
    }

    /// <summary>The codesec command on a server or in a container, put there or updated first if needed; null when the user says no.</summary>
    private async Task<string?> KitOn(Place at, ISecondWindow asker, bool always = false)
    {
        if (!(at.Container ? features.Containers : features.Server)) throw new CodeSecException("This part was not chosen when CodeSec was installed.");
        var there = await kit.Installed(at);
        if (there is { Current: true, Bin: var bin } && !always) return bin;
        if ((there is null || always) && !asker.Ask($"Set up CodeSec on {at.Id}?", "Copies CodeSec without its window, and your scan settings, into ~/.codesec there. With it, the files are edited where they are, and scans, runs, builds, the terminal and Git work there too. API keys, tokens and passwords are not copied.", "Set up")) return null;
        return await kit.Install(at, settings, line => asker.Send("ssh-progress", new { line }));
    }

    /// <summary>Uploads several files, asking once about those that changed on the server.</summary>
    private static async Task<(int Uploaded, int Left)> PushMany(Func<string, string, string, string, bool> ask, Place at, Link link, IReadOnlyList<string> files, Progress progress)
    {
        var (conflicts, uploaded, done) = (new List<string>(), 0, 0);
        foreach (var rel in files)
        {
            var r = await Transfer.Push(at, link, rel);
            if (r == Transfer.Sent.Conflict) conflicts.Add(rel); else if (r == Transfer.Sent.Uploaded) uploaded++;
            progress(++done, files.Count);
        }
        if (conflicts.Count > 0 && ask($"{conflicts.Count} file(s) on the server are different and were not last changed from here. Overwrite them?", Some(conflicts), "Overwrite on server", "Leave them"))
        {
            foreach (var rel in conflicts) { await Transfer.Push(at, link, rel, true); uploaded++; }
            conflicts.Clear();
        }
        return (uploaded, conflicts.Count);
    }

    private void Remotes()
    {
        features = Features.Read(window.Home);
        links = new(Path.Combine(window.Data, "ssh-links"));
        kit = new(Environment.GetEnvironmentVariable("CODESEC_KIT") is { Length: > 0 } own ? own : Path.Combine(window.Home, "server-kit"));
        On("features", _ => new { features.Ssh, features.Server, network = features.Network && OperatingSystem.IsWindows(), features.GitExclude, features.Containers });

        Do("ssh-window", _ => OpenRemoteWindow());
        On("ssh-link", _ => LinkState());
        Do("ssh-auto", a => { if (OpenLink is { } l) { l.Auto = (bool?)a[0] ?? false; l.Save(); } Announce(); });
        On("ssh-push", async a =>
        {
            var link = links.Get(S(a[0])) ?? throw new CodeSecException("This project is not linked to a server.");
            if (!IsConnected(link.ProfileId)) return new { offline = true };
            var (at, rel) = (PlaceOf(link.ProfileId), S(a[1]));
            var r = await Transfer.Push(at, link, rel);
            if (r == Transfer.Sent.Conflict && window.Ask($"{rel} is different on the server", "It was not last changed from here. Overwriting replaces the server's version with yours. Your version is saved on this computer either way.", "Overwrite on server")) r = await Transfer.Push(at, link, rel, true);
            return r == Transfer.Sent.Conflict ? new { conflict = true } : new { uploaded = r == Transfer.Sent.Uploaded };
        });
        On("ssh-push-all", async _ =>
        {
            var link = OpenLink ?? throw new CodeSecException("This project is not linked to a server.");
            if (!IsConnected(link.ProfileId)) return new { offline = true };
            var (changed, _) = Transfer.Changes(link.Root, link);
            if (changed.Count == 0) return new { uploaded = 0, left = 0 };
            if (!window.Ask($"Upload {changed.Count} changed file(s) to {link.ProfileId}:{link.RemoteDir}?", Some(changed), "Upload")) return new { cancelled = true };
            var (uploaded, left) = await PushMany(window.Ask, PlaceOf(link.ProfileId), link, changed, (_, _) => { });
            return new { uploaded, left };
        });
    }

    /* ---------------- the "Remote" window ---------------- */
    private void OpenRemoteWindow()
    {
        var mine = new RemoteSession(this);
        mine.Window = window.OpenRemote(mine.Answer, () => { mine.End(); lock (remoteWindows) remoteWindows.Remove(mine.Window); });
        lock (remoteWindows) remoteWindows.Add(mine.Window);
    }
    private List<SshProfile> Profiles()
    {
        try { return JsonNode.Parse(File.ReadAllText(Path.Combine(window.Data, "ssh-connections.json"))) is JsonArray a ? [.. a.Select(SshProfile.From)] : []; }
        catch (Exception e) when (e is IOException or JsonException or CodeSecException) { return []; }
    }
    private void SaveProfiles(IEnumerable<SshProfile> all) => ProjectFiles.Replace(Path.Combine(window.Data, "ssh-connections.json"), JsonSerializer.Serialize(all, Report.Json));

    private void EndRemotes()
    {
        ISecondWindow[] all;
        lock (remoteWindows) all = [.. remoteWindows];
        foreach (var w in all) w.Close();
        if (remote is not null) Task.Run(LeaveRemote).Wait(8000);
        lock (places) { foreach (var p in places.Values) p.Dispose(); places.Clear(); }
    }

    /// <summary>What one such window asks for, by the names in ssh-preload.js.</summary>
    private sealed class RemoteSession(Backend b)
    {
        public ISecondWindow Window { get; set; } = null!;
        private IRemoteShell? shell;
        private bool ended;

        private static string Plain(JsonNode? n) => S(n).TrimJs() is var name && Place.SafeName(name, false) ? name : throw new CodeSecException("Enter a name without slashes.");
        private static object Shown(string id, Listing l, bool direct = false, bool container = false) => new { id, direct, container, l.Dir, l.Entries };
        private void Counted(int done, int total) => Window.Send("ssh-progress", new { done, total });
        private bool Ask(string message, string detail, string yes, string no = "Cancel") => Window.Ask(message, detail, yes, no);
        private static CodeSecException NotChosen() => new("This part was not chosen when CodeSec was installed.");

        public void End() { ended = true; EndShell(); }
        private void EndShell() { var s = shell; shell = null; s?.End(); }

        public async Task<object?> Answer(string name, JsonArray a)
        {
            Place At() => b.PlaceOf(S(a[0]));
            switch (name)
            {
                case "ssh-profiles": return b.Profiles().Select(p => new { p.Id, p.Host, p.Port, p.User, p.Auth, p.KeyPath, connected = b.IsConnected(p.Id) });
                case "ssh-forget": b.SaveProfiles(b.Profiles().Where(p => p.Id != S(a[0]))); return null;
                case "ssh-pick-key": return Window.PickFile("Choose a private key", Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".ssh"));
                case "ssh-connect": return await Connect(a[0]!);
                case "ssh-disconnect":
                    EndShell();
                    Place? gone;
                    lock (b.places) b.places.Remove(S(a[0]), out gone);
                    gone?.Dispose();
                    b.Announce();
                    return null;
                case "ssh-list": return await At().List(S(a[1]));
                case "ssh-open-folder": return await OpenFolder(At(), S(a[1]), (bool?)a.ElementAtOrDefault(2) ?? false);
                case "ssh-open-file": return await OpenFile(At(), S(a[1]));
                case "ssh-send-project": return await SendProject(At(), S(a[1]));
                case "ssh-upload": return await Upload(At(), S(a[1]), S(a.ElementAtOrDefault(2)) == "folder");
                case "ssh-download":
                    var file = Place.Join(S(a[1]), Plain(a[2]));
                    if (Window.PickFolder($"Download {S(a[2])} into…") is not { } into) return null;
                    var (target, files, skipped) = await Transfer.Download(At(), file, into, Counted);
                    return new { target, files, skipped };
                case "ssh-mkdir": await At().MakeFolder(Place.Join(S(a[1]), Plain(a[2]))); return null;
                case "ssh-rename":
                    var to = Place.Join(S(a[1]), Plain(a[3]));
                    if (await At().Stat(to) is not null) throw new CodeSecException($"{S(a[3])} already exists on the server.");
                    await At().Rename(Place.Join(S(a[1]), Plain(a[2])), to);
                    return null;
                case "ssh-delete": return await Delete(At(), Place.Join(S(a[1]), Plain(a[2]!["name"])), S(a[2]!["type"]) == "dir" && (bool?)a[2]!["link"] != true);
                case "ssh-shell":
                    if (shell is not null) return null;
                    IRemoteShell? mine = null;
                    mine = await At().Shell((int?)a[1]?["cols"] ?? 80, (int?)a[1]?["rows"] ?? 24, null, d => Window.Send("ssh-shell-data", d), _ =>
                    {
                        if (shell == mine) shell = null;
                        Window.Send("ssh-shell-data", "\r\n[the terminal was closed]\r\n");
                        Window.Send("ssh-shell-end", null);
                    });
                    if (ended) mine.End(); else shell = mine;
                    return null;
                case "ssh-shell-write": shell?.Write(S(a[0])); return null;
                case "ssh-shell-resize": shell?.Resize((int)a[0]!["cols"]!, (int)a[0]!["rows"]!); return null;
                case "ssh-setup-server": return await b.KitOn(At(), Window, true) is { } bin ? new { bin } : null;
                case "ssh-server-ready":
                    var at = At();
                    if (at.Direct || !(at.Container ? b.features.Containers : b.features.Server)) return null;
                    return await b.kit.Installed(at) is { } there ? new { bin = there.Bin, current = there.Current } : null;

                case "ct-list":
                    if (!b.features.Containers) throw NotChosen();
                    var (items, notes) = await Containers.Discover();
                    return new { items, notes, folder = b.open is { Only: null, There: false } o && Containers.HasConfig(o.Root) ? o.Root : null };
                case "ct-connect":
                    if (!b.features.Containers) throw NotChosen();
                    var (place, start) = await Containers.Connect(S(a[0]!["kind"]), S(a[0]!["id"]), S(a[0]!["name"]));
                    return await Enter(place, start);
                case "ct-up":
                    if (!b.features.Containers) throw NotChosen();
                    if (b.open is not { Only: null, There: false } p || !Containers.HasConfig(p.Root)) throw new CodeSecException("Open a folder with a .devcontainer in the main window first.");
                    if (!Ask("Start the dev container of this project?", $"{p.Root}\n\nThis runs the Dev Containers tool (@devcontainers/cli, downloaded through npm if needed) with Docker. The project's configuration decides what is built, and its commands can also run on this computer, so only do this for projects you trust.", "Build and start")) return null;
                    var (up, home) = await Containers.Up(p.Root, line => Window.Send("ssh-progress", new { line = line.Slice(0, 300) }));
                    return await Enter(up, home);

                case "drive-list": return Network.GoogleDrives().Select(d => new { d.Name, d.Path });
                case "drive-open":
                    var folder = S(a[0]);
                    if (!Network.GoogleDrives().Exists(d => d.Path == folder)) throw new CodeSecException("That Google Drive folder is not there any more.");
                    if ((bool?)a.ElementAtOrDefault(1) ?? false) return await Browse(folder, $"Google Drive {Path.GetFileName(folder)}");
                    await b.ShowInEditor(folder, null);
                    return new { opened = folder };
                case "net-features":
                    return new { b.features.Ssh, b.features.Server, network = b.features.Network && OperatingSystem.IsWindows(), b.features.GitExclude, b.features.Containers, drives = OperatingSystem.IsWindows() ? DriveInfo.GetDrives().Select(d => d.Name[..2]) : [] };
                case "net-share":
                    if (!b.features.Network || !OperatingSystem.IsWindows()) throw NotChosen();
                    var share = await Network.OpenShare(S(a[0]!["share"]), S(a[0]!["user"]), S(a[0]!["password"]));
                    if ((bool?)a[0]!["browse"] ?? false) return await Browse(share, share);
                    await b.ShowInEditor(share, null);
                    return new { opened = share };
                case "net-rdp": return await RemoteDesktop(S(a[0]!["host"]), (int?)a[0]!["port"] ?? 0, S(a[0]!["user"]), S(a[0]!["drive"]));
                case "ui-theme": return null; // the page asks its own storage
                default: throw new CodeSecException($"Unknown request: {name}");
            }
        }

        private async Task<object?> Connect(JsonNode typed)
        {
            if (!b.features.Ssh) throw NotChosen();
            var profile = SshProfile.From(typed);
            var place = new SshPlace(profile, S(typed["password"]), S(typed["passphrase"]), new HostKeys(b, Window, profile));
            Listing home;
            try { home = await place.List("."); } catch { place.Dispose(); throw; }
            b.Keep(place);
            b.SaveProfiles(b.Profiles().Where(p => p.Id != profile.Id).Prepend(profile));
            b.Announce();
            return Shown(profile.Id, home);
        }
        private async Task<object?> Enter(ContainerPlace found, string start)
        {
            Place? old;
            lock (b.places) old = b.places.GetValueOrDefault(found.Id);
            var place = found.Same(old) ? old! : found;
            Listing home;
            // A folder that is not there (a WORKDIR never made, say) must not keep one out.
            try { home = await place.List(start); } catch (CodeSecException) { home = await place.List("."); }
            b.Keep(place);
            b.Announce();
            return Shown(place.Id, home, container: true);
        }
        /// <summary>Makes a folder of Windows' browsable here.</summary>
        private async Task<object?> Browse(string folder, string id)
        {
            var place = new FolderPlace(folder, id);
            var home = await place.List("/");
            b.Keep(place);
            return Shown(id, home, direct: true);
        }

        private async Task<object?> OpenFolder(Place at, string folder, bool copy)
        {
            if (at is FolderPlace f) { var there = f.At(folder); await b.ShowInEditor(there, null); return new { direct = true, root = there }; } // edited in place, so there is nothing to copy
            var dir = (await at.List(folder)).Dir;
            if (!copy)
            {
                if (b.remote is { } now && now.Id == at.Id && now.Root == dir) await now.Invoke("rescan");
                else
                {
                    if (await b.KitOn(at, Window) is not { } bin) return null;
                    await b.OpenRemote(at.Id, dir, bin);
                }
                b.window.Send("ssh-opened", new { rel = (string?)null });
                b.Announce();
                b.window.Focus();
                return new { inPlace = true, root = dir };
            }
            if (at.Container) throw new CodeSecException("A container's folder is edited in the container.");
            var link = b.LinkFor(at.Id, dir);
            var r = await Transfer.Pull(at, link, await b.Editing(link), (count, bytes) => (count <= ManyFiles && bytes <= ManyBytes)
                || Ask($"Download {count} files ({bytes / 1048576.0:0.0} MB)?", $"{dir} is copied to this computer for editing. A folder further down is quicker to open.", "Download"), Counted);
            if (r is null) return null;
            await b.ShowInEditor(link.Root, null);
            return new { r.Downloaded, r.Conflicts, r.Skipped, link.Root };
        }

        private async Task<object?> OpenFile(Place at, string file)
        {
            if (at is FolderPlace f) { b.OpenPath(f.At(file)); b.window.Focus(); return new { direct = true }; }
            if (b.remote is { } r && r.Id == at.Id && Place.Below(r.Root, file)) // a file of the open project
            {
                b.window.Send("file-opened", new { rel = file[r.Root.TrimEnd('/').Length..].TrimStart('/') });
                b.window.Focus();
                return new { inPlace = true };
            }
            if (b.OpenLink is not { } link || link.ProfileId != at.Id || !Place.Below(link.RemoteDir, file))
            {
                var name = $"{at.Id}:{file}";
                lock (b.serverFiles) b.serverFiles.TryAdd(name, new(at.Id, file));
                await b.ReadServerFile(name, false); // so that a problem shows here
                b.window.Send("file-opened", new { rel = name, outside = new { server = true } });
                b.window.Focus();
                return new { inPlace = true };
            }
            var rel = file[link.RemoteDir.TrimEnd('/').Length..].TrimStart('/');
            var conflict = await Transfer.PullFile(at, link, rel, await b.Editing(link));
            await b.ShowInEditor(link.Root, rel);
            return new { conflict };
        }

        private async Task<object?> SendProject(Place at, string folder)
        {
            if (b.remote is not null) throw new CodeSecException("The open project is on a server already. Open a folder of this computer in the main window first.");
            if (b.open is not { Only: null } o) throw new CodeSecException("Open a project folder in the main window first.");
            var name = Path.GetFileName(o.Root.TrimEnd('/', '\\')).Replace(":", "") is { Length: > 0 } n ? n : "project";
            var target = Place.Join((await at.List(folder)).Dir, name);
            if (at is FolderPlace share)
            {
                // It is not linked: saving goes on here only.
                var (all, left) = Transfer.Changes(o.Root, null);
                var there = await at.Stat(target) is not null;
                if (!Ask($"Copy {all.Count} file(s) to {share.At(target)}?", $"{(there ? "That folder is already there. Files of the same name are overwritten.\n\n" : "")}{Some(all)}{LeftOut(left)}", there ? "Overwrite" : "Send")) return null;
                foreach (var d in all.Select(Place.Parent).Append(".").Distinct()) await at.MakeFolders(Place.Join(target, d));
                var done = 0;
                await Place.Side(all, async rel => { await at.Upload(Path.Combine(o.Root, rel), Place.Join(target, rel)); Counted(Interlocked.Increment(ref done), all.Count); });
                return new { uploaded = done, left = 0, target, direct = true };
            }
            var old = b.links.Get(o.Root);
            var (changed, skipped) = Transfer.Changes(o.Root, old is not null && old.ProfileId == at.Id && old.RemoteDir == target ? old : null);
            if (!Ask($"Send {changed.Count} file(s) to {at.Id}:{target}?", $"{Some(changed)}{LeftOut(skipped)}\n\nFrom then on, saving a file of this project also uploads it there.{(old is not null && old.RemoteDir != target ? $"\nThis replaces its link to {old.ProfileId}:{old.RemoteDir}." : "")}", "Send")) return null;
            var link = b.links.Set(o.Root, at.Id, target);
            await at.MakeFolders(target);
            var (uploaded, stay) = await PushMany(Ask, at, link, changed, Counted);
            b.Announce();
            return new { uploaded, left = stay, target };
        }
        private static string LeftOut(List<string> skipped) => skipped.Count == 0 ? "" : $"\n\nLeft out (dependency and build folders, very large files):\n{Some(skipped, 8)}";

        private async Task<object?> Upload(Place at, string folder, bool folders)
        {
            var picked = folders ? Window.PickFolder($"Upload to {folder}") is { } one ? [one] : [] : Window.PickFiles($"Upload to {folder}");
            if (picked.Length == 0) return null;
            var there = (await at.List(folder)).Entries.Select(e => e.Name).ToHashSet();
            var clash = picked.Select(p => Path.GetFileName(p)).Where(there.Contains).ToList();
            if (clash.Count > 0 && !Ask("Already on the server. Overwrite files of the same name?", Some(clash), "Overwrite")) return null;
            var (files, skipped) = await Transfer.Upload(at, picked, folder, Counted);
            return new { files, skipped };
        }

        private async Task<object?> Delete(Place at, string target, bool folder)
        {
            if (!Ask($"Delete {target} from the server?", $"This cannot be undone.{(folder ? " Only an empty folder can be deleted." : "")}", "Delete")) return false;
            if (!folder) { await at.Remove(target); return true; }
            try { await at.RemoveFolder(target); } catch (CodeSecException) { throw new CodeSecException($"Could not delete {target}. Is it empty?"); }
            return true;
        }

        private async Task<object?> RemoteDesktop(string host, int port, string user, string drive)
        {
            if (!b.features.Network || !OperatingSystem.IsWindows()) throw NotChosen();
            Network.RdpFile(host, port, user, drive == "folder" ? "" : drive); // reports a mistyped field before anything is asked
            if (drive == "folder")
            {
                var folder = Network.TransferFolder(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), "CodeSec-RDP"), host);
                var letter = await Network.StartWithFolder(host, port, user, b.window.Data, folder);
                var shown = JsonSerializer.SerializeToNode(await Browse(folder, $"Remote Desktop {host.TrimJs()}"), Report.Line)!;
                (shown["folder"], shown["there"]) = (folder, $@"\\tsclient\{letter[0]}");
                return shown;
            }
            if (drive != "" && !Ask($"Let {host} read and write all of drive {drive}?", $@"While you are connected, programs on that computer can open, change and delete everything on {drive} that you can. It appears there as \\tsclient\{drive[0]}.", "Share the drive")) return false;
            Network.Start(host, port, user, drive, b.window.Data);
            return true;
        }
    }
}
