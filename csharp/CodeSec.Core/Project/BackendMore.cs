using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;

namespace CodeSec.Core.Project;

/// <summary>A line of a menu. Without a label it is a line between others.</summary>
public sealed record MenuItem(string? Label, Action? Click = null, bool Enabled = true);

/// <summary>Fuzzing, language servers, the terminal's suggestions, other people's pentest tools, the file menu, and settings that another window changed.</summary>
public sealed partial class Backend : LanguageServers.IHost
{
    /* ---------------- fuzzing ---------------- */
    private CancellationTokenSource? fuzzing;
    private FuzzHow How => new(settings.Text("fuzz", "delivery"), settings.Text("fuzz", "command").TrimJs(), settings.Text("fuzz", "url"), (int?)settings.Now["fuzz"]?["timeoutMs"] ?? 5000);

    /// <summary>Runs the program under test once.</summary>
    private static async Task<FuzzResult> RunCase(string[] command, FuzzHow how, string data, CancellationToken stop)
    {
        var args = command.Skip(1);
        if (how.Delivery == "arg") args = how.Command.Contains("{}") ? args.Select(a => a.Replace("{}", data)) : args.Append(data);
        var all = args.ToList();
        if (all.Exists(a => a.Contains('\0'))) return new(null, "", "This input cannot be an argument.");
        // Their arguments go through cmd.exe, which would run what is in them.
        if (Files.Extension(command[0]).ToLowerInvariant() is ".bat" or ".cmd") return new(null, "", "Batch files cannot be fuzzed. Name the program itself.");
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop);
        limit.CancelAfter(how.TimeoutMs);
        var info = new ProcessStartInfo(command[0], all) { CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.Latin1, StandardErrorEncoding = Encoding.Latin1 };
        using var p = new Process { StartInfo = info };
        try { p.Start(); } catch (System.ComponentModel.Win32Exception e) { throw new CodeSecException($"{command[0]} could not be started: {e.Message}"); }
        static async Task Read(StreamReader from, StringBuilder to)
        {
            var part = new char[8192];
            try { while (await from.ReadAsync(part) is > 0 and var n) if (to.Length < 65536) to.Append(part, 0, n); } catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException) { /* it was ended */ }
        }
        var (stdout, stderr) = (new StringBuilder(), new StringBuilder());
        var reading = Task.WhenAll(Read(p.StandardOutput, stdout), Read(p.StandardError, stderr));
        try
        {
            try
            {
                if (how.Delivery != "arg") await p.StandardInput.BaseStream.WriteAsync(data.Select(c => (byte)c).ToArray(), limit.Token);
                p.StandardInput.Close();
            }
            catch (IOException) { /* it does not read it */ }
            await p.WaitForExitAsync(limit.Token);
            await reading.WaitAsync(TimeSpan.FromSeconds(1), CancellationToken.None);
            return new(p.ExitCode, stdout.ToString(), stderr.ToString());
        }
        catch (TimeoutException) { return new(p.ExitCode, "", ""); } // something it started still has its output open
        catch (OperationCanceledException)
        {
            try { p.Kill(true); } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ }
            return new(null, "", "", !stop.IsCancellationRequested);
        }
    }
    private static readonly HttpClient Local = new(new SocketsHttpHandler { AllowAutoRedirect = false, UseProxy = false }) { Timeout = Timeout.InfiniteTimeSpan };
    private static async Task<FuzzResult> AskCase(FuzzHow how, string data, CancellationToken stop)
    {
        var url = how.Url.Replace("{}", Uri.EscapeDataString(data));
        if (!Core.Ai.Llm.IsLoopback(url)) return new(null, "", "This input would lead to another computer.");
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop);
        limit.CancelAfter(how.TimeoutMs);
        try
        {
            using var r = await Local.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, limit.Token);
            var (part, n) = (new char[65536], 0);
            using var from = new StreamReader(await r.Content.ReadAsStreamAsync(limit.Token), Encoding.Latin1);
            n = await from.ReadBlockAsync(part, limit.Token);
            return new((int)r.StatusCode < 500 ? 0 : (int)r.StatusCode, new(part, 0, n), ""); // it refuses most of these, as it should
        }
        catch (OperationCanceledException) { return new(null, "", "", !stop.IsCancellationRequested); }
        catch (Exception e) when (e is HttpRequestException or IOException) { return new(null, "", e.Message); }
    }

    private void Fuzzing()
    {
        On("fuzz-build", async a =>
        {
            var (rel, f) = (S(a[0]!["rel"]), a[0]!["finding"]!);
            var finding = new FuzzTarget(S(f["ruleId"]), S(f["title"]), (int?)f["cwe"] ?? 0, (int)f["line"]!);
            var lines = (await ReadAny(rel)).Replace("\r\n", "\n").Split('\n');
            var most = (int?)settings.Now["fuzz"]?["maxCases"] ?? 60;
            var cases = Fuzz.Corpus(finding.Cwe);
            var aiNote = "deterministic corpus only";
            if (settings.On("ai", "enable") && !settings.NoAi)
            {
                try
                {
                    var said = await Core.Ai.Llm.Chat(Llm(settings.Text("ai", "model")), Fuzz.Messages(finding, lines, Scanner.LanguageFor(rel) ?? "text"), default, (int?)settings.Now["ai"]?["maxTokens"] ?? 0, 1000 * ((int?)settings.Now["ai"]?["timeoutSeconds"] ?? 90));
                    var more = Fuzz.Inputs(said);
                    cases = Fuzz.Merge(cases, more, most);
                    aiNote = $"{more.Count} model input(s) added";
                }
                catch (CodeSecException e) { aiNote = $"model skipped: {e.Message.Slice(0, 100)}"; }
            }
            cases = [.. cases.Take(most)];
            return new { harness = Fuzz.Script(finding, rel, cases, How), cases, aiNote, category = Fuzz.Category(finding.Cwe) };
        });
        On("fuzz-save", async a =>
        {
            var (script, name) = (S(a[0]), Path.GetFileName(S(a.ElementAtOrDefault(1))) is { Length: > 0 } n ? n : "codesec_fuzz.py");
            // It tests a program on the server, so that is where it belongs.
            if (remote is { } r) return (await r.Invoke("write-files", new JsonObject { [name] = script }, true))?[0];
            if (window.PickSave(Path.Combine(Current.Root, name)) is not { } to) return null;
            File.WriteAllText(to, script, new UTF8Encoding(false));
            return to;
        });
        On("fuzz-run", async a =>
        {
            var cases = a[0]!["cases"]!.AsArray().Select(c => new FuzzCase(S(c!["name"]), S(c["data"]))).ToList();
            var how = How;
            var http = how.Delivery == "http";
            if (http && !Core.Ai.Llm.IsLoopback(how.Url.Replace("{}", ""))) throw new CodeSecException("On-device fuzzing only targets a loopback URL. Set Fuzzing → URL to a localhost address.");
            if (!http && how.Command == "") throw new CodeSecException("Set Fuzzing → command to the program to fuzz.");
            var place = server ? "the server" : "this computer";
            if (!window.Ask($"Run {cases.Count} fuzz case(s) on {place} against this target?", $"{(http ? how.Url : how.Command)}\n\nDelivery: {how.Delivery}. This executes commands or requests on {place}, using your configured target.{(server ? "" : " Nothing is sent off-device.")}", "Run")) return new { cancelled = true };
            var stop = (fuzzing = new()).Token;
            int[] fine = settings.Now["fuzz"]?["okExitCodes"] is JsonArray ok ? [.. ok.Select(c => (int)c!)] : [0];
            var words = Fuzz.Words(how.Command);
            var interesting = 0;
            foreach (var c in cases)
            {
                var r = stop.IsCancellationRequested ? null : http ? await AskCase(how, c.Data, stop) : await RunCase(words, how, c.Data, stop);
                if (stop.IsCancellationRequested) { window.Send("fuzz-line", "(stopped)"); break; }
                var (verdict, reason) = Fuzz.Judge(r!, fine);
                if (verdict != "ok") interesting++;
                window.Send("fuzz-line", verdict == "ok" ? $"[ ok ] {c.Name}" : $"[ !! ] {c.Name}: {verdict} — {reason}  input={System.Text.Json.JsonSerializer.Serialize(c.Data.Slice(0, 80), Report.Line)}");
            }
            return new { interesting, total = cases.Count };
        });
        Do("fuzz-stop", _ => fuzzing?.Cancel());
    }

    /* ---------------- PentAGI and HexStrike ---------------- */
    private void Handing()
    {
        Ai("export-targets", async _ =>
        {
            var o = open;
            var made = Handoff.Build(Scanned.Info, o!.PortLive, settings.Text("integrations", "baseUrl"), DateTime.UtcNow);
            var files = new Dictionary<string, string> { ["codesec-targets.json"] = made.Json, ["codesec-hexstrike.md"] = made.Hexstrike, ["codesec-pentagi.md"] = made.Pentagi };
            if (remote is { } r) await r.Invoke("write-files", new JsonObject([.. files.Select(f => KeyValuePair.Create(f.Key, (JsonNode?)f.Value))]));
            else
            {
                foreach (var (name, text) in files) File.WriteAllText(ProjectFiles.ResolveNew(o.Root, name), text, new UTF8Encoding(false));
                window.Open(o.Root);
            }
            return new { html = Explain.Html(made.Markdown), written = files.Keys };
        });
        void Tool(string channel, string name, string which, string hint, string blurb) => Ai(channel, _ =>
        {
            var (command, folder) = (settings.Text("integrations", $"{which}Command").TrimJs(), settings.Text("integrations", $"{which}Path").TrimJs());
            if (command == "") window.Send("problem", $"Set {hint} in Settings before launching {name}.");
            else if (folder != "" && !Directory.Exists(folder)) window.Send("problem", $"{name} path is not a folder: {folder}");
            else if (window.Ask($"Start {name}?", $"Runs: {command}{(folder != "" ? $"\nIn: {folder}" : "")}\n\n{blurb}\n\n{name} is a separate autonomous pentest tool you installed and configure. Only point it at systems you are authorized to test. This starts it in its own console window — you drive it from there.", "Start"))
                try { Terminal.Run(name, command, folder); } catch (Exception e) when (e is CodeSecException or System.ComponentModel.Win32Exception) { window.Send("problem", e.Message); }
            return Task.FromResult<object?>(null);
        });
        Tool("launch-pentagi", "PentAGI", "pentagi", "Integrations → PentAGI command / path", "PentAGI runs as its own Docker stack with a web UI. To use a local model, configure its Ollama provider; it expects a strong tool-calling model (32B-class).");
        Tool("launch-hexstrike", "HexStrike AI", "hexstrike", "Integrations → HexStrike command / path", "HexStrike AI is an MCP server that drives offensive tools. Start it here, then connect it to your MCP client and paste the exported HexStrike briefing.");
    }

    /* ---------------- the menu of the file tree ---------------- */
    private (string Rel, bool Move)? clipboard;
    private void FileMenus()
    {
        Do("paste", a =>
        {
            var (rel, move, folder) = (S(a[0]!["rel"]), S(a[0]!["mode"]) == "move", S(a[1]));
            var to = ProjectFiles.Unique(Current.Root, folder == "" ? Files.BaseName(rel) : $"{folder}/{Files.BaseName(rel)}");
            if (move) { ProjectFiles.Move(Current.Root, rel, to); window.Send("path-renamed", new { from = rel, to }); } else ProjectFiles.Copy(Current.Root, rel, to);
            Rescan();
        });
        Do("delete", a => { ProjectFiles.Delete(Current.Root, S(a[0])); window.Send("path-deleted", new { rel = S(a[0]) }); Rescan(); });
        On("explorer-context-menu", async a =>
        {
            if (open is not { } o) return null;
            var (rel, isFolder) = (S(a[0]!["rel"]), (bool?)a[0]!["isDir"] ?? false);
            void Ask(string name, params JsonNode?[] args) => _ = Task.Run(async () => { try { await Invoke(name, [.. args]); } catch (Exception e) { window.Send("problem", e.Message); } });
            var folder = rel == "" || isFolder ? rel : rel.Contains('/') ? rel[..rel.LastIndexOf('/')] : "";
            var isRepo = rel != "" && features.GitExclude && (remote is { } r ? (bool?)await r.Invoke("is-repo") ?? false : Git.IsRepo(o.Root));
            List<MenuItem> items = [new("New File", () => window.Send("explorer-new-start", new { parent = folder, kind = "file" })), new("New Folder", () => window.Send("explorer-new-start", new { parent = folder, kind = "folder" }))];
            if (rel != "") items.AddRange([new(null), new("Rename", () => window.Send("explorer-rename-start", new { rel })), new("Cut", () => clipboard = (rel, true)), new("Copy", () => clipboard = (rel, false))]);
            items.Add(new("Paste", () =>
            {
                if (clipboard is not { } c) return;
                if (c.Move) clipboard = null;
                Ask("paste", new JsonObject { ["rel"] = c.Rel, ["mode"] = c.Move ? "move" : "copy" }, folder);
            }, clipboard is not null));
            if (rel != "")
            {
                items.Add(new(null));
                if (isRepo) items.AddRange([new("Exclude from GitHub", () => Ask("git-exclude", rel)), new("Include in GitHub", () => Ask("git-include", rel)), new(null)]);
                if (!o.There) items.Add(new(OperatingSystem.IsWindows() ? "Reveal in File Explorer" : "Show in Folder", () => window.Open(Path.GetDirectoryName(Path.Combine(o.Root, rel))!)));
                items.Add(new("Delete", () =>
                {
                    if (window.Ask($"Delete {rel}?", $"{(isFolder ? "This permanently deletes this folder and everything in it." : "This permanently deletes this file.")} This cannot be undone.", "Delete")) Ask("delete", rel);
                }));
            }
            if (rel != "" && !settings.NoAi) items.InsertRange(0, [new("Include in Context", () => window.Send("context-include", new { files = new[] { rel } })), new(null)]);
            window.Menu(items);
            return null;
        });
    }

    /* ---------------- language servers ---------------- */
    private LanguageServers lsp = null!;
    private readonly HashSet<string> named = []; // files outside the project that "go to definition" led to
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, string> loose = new(StringComparer.OrdinalIgnoreCase); // where servers believe files are that are not on this computer -> their tab names

    bool LanguageServers.IHost.Enabled => settings.On("editor", "languageServers");
    string LanguageServers.IHost.Home => window.Home;
    string? LanguageServers.IHost.Node => Node;
    (string? Root, bool Single)? LanguageServers.IHost.Where => open is not { } o ? null : o.There ? (null, false) : (o.Root, o.Only is not null);
    string? LanguageServers.IHost.FileOf(string rel)
    {
        if (outside.Contains(rel)) return Path.GetFullPath(rel);
        if (open is not { } o) return null;
        if (o.There || IsServerFile(rel)) // its text is known, just not the files around it
        {
            var full = Path.GetFullPath(Path.Combine(window.Data, "not-on-this-computer", rel.Swap(@"[^\w./-]", "", _ => "_").Replace("..", "_").TrimStart('/'))); // never made
            loose[full] = rel;
            return full;
        }
        try { return ProjectFiles.Resolve(o.Root, rel); } catch (Exception e) when (e is CodeSecException or IOException or UnauthorizedAccessException) { return null; }
    }
    (string? Rel, string? Outside) LanguageServers.IHost.RelOf(string full)
    {
        if (loose.TryGetValue(full, out var tab)) return (tab, null);
        if (open is { There: false } o) try { return (ProjectFiles.Slashes(Path.GetRelativePath(ProjectFiles.Real(o.Root), ProjectFiles.Resolve(o.Root, full))), null); } catch (Exception e) when (e is CodeSecException or IOException or UnauthorizedAccessException) { /* not in it */ }
        lock (named) named.Add(full);
        return (null, full);
    }
    List<string> LanguageServers.IHost.Files(Func<string, bool> filter, int most)
    {
        var found = new List<string>();
        if (open is not { There: false } o) return found;
        var since = Stopwatch.StartNew(); // a very large project: what was found by then has to do
        foreach (var full in Files.Walk(o.Root, o.Root, Excluded))
        {
            var rel = ProjectFiles.Slashes(Path.GetRelativePath(o.Root, full));
            if (filter(rel)) found.Add(rel);
            if (found.Count >= most || since.ElapsedMilliseconds > 1000) break;
        }
        return found;
    }
    void LanguageServers.IHost.Problems(string rel, string id, string name, JsonArray list) => window.Send("lsp-problems", new { rel, id, name, list });
    void LanguageServers.IHost.State(object state) => window.Send("lsp-state", state);
    private void ResetLanguages()
    {
        lsp.Stop();
        lock (named) named.Clear();
        loose.Clear();
        if (!server) window.Send("lsp-reset", open?.Root);
    }
    private void Languages()
    {
        lsp = new(this);
        On("lsp-sync", a => lsp.Sync(S(a[0]), S(a[1]), S(a[2])));
        Do("lsp-close", a => lsp.Close(S(a[0])));
        On("lsp-ask", async a => await lsp.Ask(S(a[0]), S(a[1]), a.ElementAtOrDefault(2) as JsonObject));
        On("lsp-hover-named", async a => S(a[1]).Has(@"^[\w$]{2,100}$") ? await lsp.HoverNamed(S(a[0]), S(a[1])) : null);
        On("lsp-place", a => lsp.PlaceOf(S(a[0])) is { Rel: { } rel } ? new { rel } : null); // a link in a docstring may only lead into the project
        Do("lsp-allow", a =>
        {
            if (LanguageServers.NameOf(S(a[0])) is { } name && window.Ask($"Start {name} for this project?", $"{name} runs build tools that the project can choose itself, so a hostile project could run its own programs on this computer. Only start it for a project you trust.", "Start")) lsp.Allow(S(a[0]));
        });
        On("lsp-outside", a =>
        {
            lock (named) if (!named.Contains(S(a[0]))) throw new CodeSecException("That file is outside the open project.");
            var key = ProjectFiles.Slashes(Path.GetFullPath(S(a[0])));
            outside.Add(key);
            return key;
        });
    }

    /* ---------------- settings ---------------- */
    private Timer? watching;
    /// <summary>What has to follow from new settings.</summary>
    private void SettingsApplied(string rulesBefore, bool serversBefore)
    {
        window.Colours();
        if (settings.On("editor", "languageServers") != serversBefore) ResetLanguages();
        SharingSettings(rulesBefore);
        remote?.SettingsChanged();
        if (settings.NoAi) StopAi(); else StopChats();
        if (!settings.On("vix", "show")) asking?.Cancel();
    }
    /// <summary>Looks whether another CodeSec window changed the settings.</summary>
    private void WatchSettings() => watching = new(_ =>
    {
        var (rules, servers) = (SecretRules, settings.On("editor", "languageServers"));
        if (!settings.Reread()) return;
        window.Send("settings-changed", settings.Now);
        SettingsApplied(rules, servers);
    }, null, 1000, 1000);
}
