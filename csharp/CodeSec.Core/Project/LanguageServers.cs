using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;

namespace CodeSec.Core.Project;

/// <summary>
/// Runs language servers for the editor and talks the Language Server Protocol with them: completion with automatic imports,
/// hover, signatures, go to definition, quick fixes, problems. Each starts when a file of its language is first opened, and
/// ends with the project.
/// </summary>
/// <remarks>
/// The open project may be hostile. Servers must not run its code just because a file was opened: they are started by full path
/// from a folder outside the project, get options that turn off whatever would run project code, and one that cannot do without
/// (RunsProject) waits until the user agrees.
/// </remarks>
public sealed class LanguageServers(LanguageServers.IHost host) : IDisposable
{
    public interface IHost
    {
        bool Enabled { get; }
        /// <summary>CodeSec's own files, and its Node.js.</summary>
        string Home { get; }
        string? Node { get; }
        /// <summary>Whether a project is open, its folder if it is on this computer, and whether it is just one file of it.</summary>
        (string? Root, bool Single)? Where { get; }
        /// <summary>The full path of a file shown in a tab, or null when it is not on this computer.</summary>
        string? FileOf(string rel);
        /// <summary>The tab of a file that a server names, or else its path.</summary>
        (string? Rel, string? Outside) RelOf(string full);
        /// <summary>The project's files that fit.</summary>
        List<string> Files(Func<string, bool> filter, int most);
        void Problems(string rel, string id, string name, JsonArray list);
        void State(object state);
    }

    private static readonly bool Windows = OperatingSystem.IsWindows();
    private static string Exe(string name) => Windows ? $"{name}.exe" : name;
    private static readonly string UserHome = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    /* ---------------- the servers ---------------- */
    private sealed record Found(string File, string[] Args);
    private sealed record Spec(string Id, string Name, string[] Languages, Func<IHost, Found?> Find, string Hint = "")
    {
        public bool RunsProject { get; init; }
        /// <summary>By their endings, the languages that the editor does not tell apart. Also: whether it only knows the files that are open.</summary>
        public Dictionary<string, string>? Opens { get; init; }
        public Func<IHost, string?, JsonObject> Config { get; init; } = (_, _) => [];
        public string Init { get; init; } = "{}";
        public Dictionary<string, string> Env { get; init; } = [];
    }

    private static string? Existing(params string?[] files) => files.FirstOrDefault(File.Exists);
    private static Found? Native(string? file, params string[] args) => file is null ? null : new(file, args);
    private static Found? Script(IHost h, string? file, params string[] args) => file is not null && (h.Node ?? Running.Which("node")) is { } node ? new(node, [file, .. args]) : null;
    /// <summary>A script of a package installed with `npm install -g`.</summary>
    private static string? NpmGlobal(params string[] script) => (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator).Where(Path.IsPathFullyQualified)
        .SelectMany(d => new[] { Path.Combine(d, "node_modules"), Path.Combine(d, "..", "lib", "node_modules") }).Select(d => Path.Combine([d, .. script])).FirstOrDefault(File.Exists);
    /// <summary>A file of an extension installed in VS Code; the newest version of it.</summary>
    private static string? FromVsCode(string extension, params string[] file)
    {
        var all = Path.Combine(UserHome, ".vscode", "extensions");
        if (!Directory.Exists(all)) return null;
        static Version VersionOf(string name) => Version.TryParse(JsRegex.Get(@"-(\d+(?:\.\d+){1,3})").Match(name).Groups[1].Value, out var v) ? v : new();
        return Directory.EnumerateDirectories(all, $"{extension}-*").OrderByDescending(d => VersionOf(Path.GetFileName(d))).Select(d => Path.Combine([d, .. file])).FirstOrDefault(File.Exists);
    }
    /// <summary>The packages of the project's virtual environment. Its own python is not run to find them.</summary>
    private static List<string> SitePackages(string root)
    {
        var found = new List<string>();
        foreach (var venv in new[] { ".venv", "venv", "env" })
        {
            found.Add(Path.Combine(root, venv, "Lib", "site-packages"));
            var lib = Path.Combine(root, venv, "lib");
            try { if (Directory.Exists(lib)) found.AddRange(Directory.EnumerateDirectories(lib).Select(v => Path.Combine(v, "site-packages"))); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* none */ }
        }
        return [.. found.Where(Directory.Exists).Distinct()];
    }

    private const int PythonFiles = 1000;
    private static readonly string Machine = $"{(Windows ? "win32" : "linux")}-{System.Runtime.InteropServices.RuntimeInformation.ProcessArchitecture.ToString().ToLowerInvariant()}";
    private static readonly Spec[] Specs =
    [
        new("typescript", "TypeScript", ["javascript", "typescript", "javascriptreact", "typescriptreact"],
            h => Native(Existing(Path.Combine(h.Home, "node_modules", "@typescript", $"typescript-{Machine}", "lib", Exe("tsc"))), "--lsp", "--stdio"))
        {
            Opens = new()
            {
                [".js"] = "javascript", [".mjs"] = "javascript", [".cjs"] = "javascript", [".jsx"] = "javascriptreact", [".ts"] = "typescript", [".mts"] = "typescript", [".cts"] = "typescript", [".tsx"] = "typescriptreact",
            },
            // By itself it would download type packages, and so tell npm what the project uses.
            Config = (_, _) => new() { ["js/ts"] = new JsonObject { ["tsserver"] = new JsonObject { ["automaticTypeAcquisition"] = new JsonObject { ["enabled"] = false } } } },
            Init = """{"runExternalCode":false,"disableAutomaticTypeAcquisition":true}""",
        },
        new("python", "Pyright", ["python"], h => Script(h, Existing(Path.Combine(h.Home, "node_modules", "pyright", "langserver.index.js")), "--stdio"))
        {
            Config = (h, root) =>
            {
                var python = new JsonObject
                {
                    ["analysis"] = new JsonObject
                    {
                        ["autoImportCompletions"] = true, ["autoSearchPaths"] = true, ["useLibraryCodeForTypes"] = true, ["typeCheckingMode"] = "off",
                        // It offers imports only from files it went through, so let it, unless there are very many.
                        ["diagnosticMode"] = root is not null && h.Files(rel => rel.EndsWith(".py", StringComparison.OrdinalIgnoreCase), PythonFiles + 1).Count <= PythonFiles ? "workspace" : "openFilesOnly",
                        ["diagnosticSeverityOverrides"] = new JsonObject { ["reportMissingModuleSource"] = "none", ["reportMissingImports"] = "warning" },
                        ["extraPaths"] = new JsonArray([.. (root is null ? [] : SitePackages(root)).Select(p => (JsonNode)p)]),
                    },
                };
                if ((Running.Which("python3") ?? Running.Which("python")) is { } own) python["pythonPath"] = own;
                return new() { ["python"] = python, ["pyright"] = new JsonObject { ["disableOrganizeImports"] = true } };
            },
        },
        new("cpp", "clangd", ["c", "cpp"], _ => Native(Running.Which("clangd")), "install clangd (clangd.llvm.org)"),
        new("go", "gopls", ["go"], _ => Native(Running.Which("gopls") ?? Existing(Path.Combine(UserHome, "go", "bin", Exe("gopls")))), "run: go install golang.org/x/tools/gopls@latest")
        {
            Env = new() { ["GOTOOLCHAIN"] = "local", ["GOPROXY"] = "off" },
        },
        new("php", "Intelephense", ["php"], h => Script(h, NpmGlobal("intelephense", "lib", "intelephense.js") ?? FromVsCode("bmewburn.vscode-intelephense-client", "node_modules", "intelephense", "lib", "intelephense.js"), "--stdio"), "run: npm install -g intelephense"),
        new("lua", "Lua", ["lua"], _ => Native(Running.Which("lua-language-server") ?? FromVsCode("sumneko.lua", "server", "bin", Exe("lua-language-server"))), "install lua-language-server (luals.github.io)"),
        new("shell", "Bash", ["shell", "shellscript"], h => Script(h, NpmGlobal("bash-language-server", "out", "cli.js"), "start"), "run: npm install -g bash-language-server"),
        // cargo runs the compiler and toolchain that the project names
        new("rust", "rust-analyzer", ["rust"], _ => Native(Running.Which("rust-analyzer") ?? FromVsCode("rust-lang.rust-analyzer", "server", Exe("rust-analyzer"))), "run: rustup component add rust-analyzer")
        {
            RunsProject = true, Init = """{"cargo":{"buildScripts":{"enable":false}},"procMacro":{"enable":false},"checkOnSave":false}""",
        },
    ];
    public static string? NameOf(string id) => Specs.FirstOrDefault(s => s.Id == id)?.Name;

    /* ---------------- one connection ---------------- */
    // No file watching, so that the servers do it themselves.
    private const string Capabilities = """
        {"general":{"positionEncodings":["utf-16"]},
         "workspace":{"diagnostics":{"refreshSupport":true},"configuration":true,"workspaceFolders":true,"didChangeConfiguration":{}},
         "textDocument":{
          "synchronization":{"didSave":true},
          "completion":{"contextSupport":true,
           "completionItem":{"snippetSupport":true,"commitCharactersSupport":true,"documentationFormat":["markdown","plaintext"],"deprecatedSupport":true,"insertReplaceSupport":true,"labelDetailsSupport":true,"resolveSupport":{"properties":["documentation","detail","additionalTextEdits"]}},
           "completionList":{"itemDefaults":["commitCharacters","editRange","insertTextFormat","data"]}},
          "hover":{"contentFormat":["markdown","plaintext"]},
          "signatureHelp":{"contextSupport":true,"signatureInformation":{"documentationFormat":["markdown","plaintext"],"activeParameterSupport":true,"parameterInformation":{"labelOffsetSupport":true}}},
          "definition":{"linkSupport":true},
          "codeAction":{"isPreferredSupport":true,"dataSupport":true,"resolveSupport":{"properties":["edit"]},"codeActionLiteralSupport":{"codeActionKind":{"valueSet":["quickfix"]}}},
          "publishDiagnostics":{"tagSupport":{"valueSet":[1,2]},"codeDescriptionSupport":false}}}
        """;
    private static readonly Dictionary<string, string> Requests = new()
    {
        ["completion"] = "textDocument/completion", ["resolveCompletion"] = "completionItem/resolve", ["hover"] = "textDocument/hover", ["signature"] = "textDocument/signatureHelp",
        ["definition"] = "textDocument/definition", ["codeAction"] = "textDocument/codeAction", ["resolveCodeAction"] = "codeAction/resolve",
    };
    private static string Uri(string full)
    {
        // As VS Code writes them: with every part escaped, and forward slashes.
        var parts = ProjectFiles.Slashes(full).Split('/').Select(System.Uri.EscapeDataString);
        var path = string.Join('/', parts).Replace("%3A", ":");
        return path.StartsWith("//", StringComparison.Ordinal) ? $"file:{path}" : path.StartsWith('/') ? $"file://{path}" : $"file:///{path}";
    }
    private static string? PathOf(string uri)
    {
        if (!uri.StartsWith("file:", StringComparison.Ordinal)) return null;
        try { var path = System.Uri.UnescapeDataString(uri["file://".Length..]); return Windows ? path.StartsWith('/') ? Path.GetFullPath(path[1..]) : $@"\\{path.Replace('/', '\\')}" : path; } catch (Exception e) when (e is ArgumentException or NotSupportedException) { return null; }
    }
    /// <summary>Windows paths come back with other letter case or escaping than they were sent.</summary>
    private static string Same(string uri) => PathOf(uri) is { } p ? Windows ? p.ToLowerInvariant() : p : uri;
    private static JsonObject Doc(string uri) => new() { ["uri"] = uri };

    private sealed class Link
    {
        private readonly Process process;
        private readonly System.Collections.Concurrent.ConcurrentDictionary<int, TaskCompletionSource<JsonNode?>> waiting = new();
        private readonly System.Threading.Channels.Channel<JsonObject> outgoing = System.Threading.Channels.Channel.CreateUnbounded<JsonObject>(new() { SingleReader = true });
        private readonly JsonObject config;
        private readonly JsonArray? folders;
        private readonly Action<JsonNode> onProblems;
        private readonly Action onStale, onExit;
        private int next, ended;
        public JsonObject Can { get; private set; } = [];
        public Task Ready { get; }

        public Link(Spec spec, Found program, IHost host, string? root, Action<JsonNode> onProblems, Action onStale, Action onExit)
        {
            (this.onProblems, this.onStale, this.onExit) = (onProblems, onStale, onExit);
            var info = new ProcessStartInfo(program.File, program.Args) { WorkingDirectory = Path.GetTempPath(), CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
            foreach (var (k, v) in spec.Env) info.Environment[k] = v;
            config = spec.Config(host, root);
            folders = root is null ? null : [new JsonObject { ["uri"] = Uri(root), ["name"] = Path.GetFileName(root) is { Length: > 0 } n ? n : root }];
            process = Process.Start(info)!;
            process.ErrorDataReceived += (_, _) => { };
            process.BeginErrorReadLine();
            _ = Task.Run(Write);
            _ = Task.Run(Read);
            Ready = Begin(spec);
        }
        private async Task Begin(Spec spec)
        {
            var result = await Request("initialize", new()
            {
                ["processId"] = Environment.ProcessId, ["clientInfo"] = new JsonObject { ["name"] = "editor" }, ["rootUri"] = folders?[0]!["uri"]!.DeepClone(), ["workspaceFolders"] = folders?.DeepClone(),
                ["capabilities"] = JsonNode.Parse(Capabilities), ["initializationOptions"] = JsonNode.Parse(spec.Init),
            });
            Can = result?["capabilities"] as JsonObject ?? [];
            Notify("initialized", []);
            Notify("workspace/didChangeConfiguration", new() { ["settings"] = config.DeepClone() });
        }
        private async Task Write()
        {
            try
            {
                var to = process.StandardInput.BaseStream;
                await foreach (var m in outgoing.Reader.ReadAllAsync())
                {
                    m["jsonrpc"] = "2.0";
                    var body = JsonSerializer.SerializeToUtf8Bytes(m, Report.Line);
                    await to.WriteAsync(Encoding.ASCII.GetBytes($"Content-Length: {body.Length}\r\n\r\n"));
                    await to.WriteAsync(body);
                    if (!outgoing.Reader.TryPeek(out _)) await to.FlushAsync();
                }
            }
            catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException) { /* it has ended, which Read tells */ }
        }
        private async Task Read()
        {
            try
            {
                using var from = new BufferedStream(process.StandardOutput.BaseStream, 65536);
                while (true)
                {
                    var size = -1;
                    while (Line(from) is var line && line != "") if (line is null) return; else if (line.StartsWith("content-length:", StringComparison.OrdinalIgnoreCase)) size = int.Parse(line.AsSpan(15), System.Globalization.CultureInfo.InvariantCulture);
                    if (size < 0) return; // not a language server
                    var body = new byte[size];
                    await from.ReadExactlyAsync(body);
                    if (JsonNode.Parse(body) is JsonObject m) Take(m);
                }
            }
            catch (Exception e) when (e is IOException or ObjectDisposedException or FormatException or OverflowException or JsonException or InvalidOperationException) { /* below */ }
            finally
            {
                if (Interlocked.Exchange(ref ended, 1) == 0) { Close(new CodeSecException("The language server stopped.")); onExit(); }
            }
        }
        private static string? Line(Stream from)
        {
            var line = new StringBuilder();
            for (int b; (b = from.ReadByte()) >= 0 && line.Length < 1000;) if (b == '\n') return line.ToString().TrimEnd('\r'); else line.Append((char)b);
            return null;
        }
        private void Take(JsonObject m)
        {
            if ((string?)m["method"] is { } method)
            {
                if (m["id"] is { } id) outgoing.Writer.TryWrite(new() { ["id"] = id.DeepClone(), ["result"] = Reply(method, m["params"]) });
                else if (method == "textDocument/publishDiagnostics" && m["params"] is { } p) onProblems(p);
            }
            else if (m["id"] is JsonValue v && v.TryGetValue<int>(out var id) && waiting.TryRemove(id, out var w))
            {
                if (m["error"] is { } error) w.TrySetException(new CodeSecException((string?)error["message"] ?? "The language server refused that.")); else w.TrySetResult(m["result"]);
            }
        }
        /// <summary>What a server may ask of the editor. Nothing here changes files or answers questions for the user.</summary>
        private JsonNode? Reply(string method, JsonNode? p)
        {
            if (method == "workspace/diagnostic/refresh") onStale();
            return method switch
            {
                "workspace/configuration" => new JsonArray([.. (p?["items"] as JsonArray ?? []).Select(i => ((string?)i?["section"] is { Length: > 0 } s ? s.Split('.').Aggregate((JsonNode?)config, (o, k) => (o as JsonObject)?[k]) : config)?.DeepClone())]),
                "workspace/applyEdit" => new JsonObject { ["applied"] = false },
                "workspace/workspaceFolders" => folders?.DeepClone(),
                _ => null,
            };
        }

        public void Notify(string method, JsonObject p) => outgoing.Writer.TryWrite(new() { ["method"] = method, ["params"] = p });
        /// <summary>null if it was given up on.</summary>
        public async Task<JsonNode?> Request(string method, JsonObject p, CancellationToken stop = default)
        {
            var id = Interlocked.Increment(ref next);
            var done = waiting[id] = new(TaskCreationOptions.RunContinuationsAsynchronously);
            if (ended != 0) { waiting.TryRemove(id, out _); throw new CodeSecException("The language server stopped."); }
            outgoing.Writer.TryWrite(new() { ["id"] = id, ["method"] = method, ["params"] = p });
            using var registered = stop.Register(() => { if (waiting.TryRemove(id, out var w)) { Notify("$/cancelRequest", new() { ["id"] = id }); w.TrySetResult(null); } });
            return await done.Task;
        }
        private void Close(Exception? why)
        {
            outgoing.Writer.TryComplete();
            foreach (var id in waiting.Keys) if (waiting.TryRemove(id, out var w)) if (why is null) w.TrySetResult(null); else w.TrySetException(why);
            try { process.Kill(true); } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ }
            process.Dispose();
        }
        public void Stop() { if (Interlocked.Exchange(ref ended, 1) == 0) Close(null); }
    }

    /* ---------------- all of them, for one project ---------------- */
    private const int MaxText = 2_000_000; // characters; longer files get no language server
    private const int OtherFiles = 400, OtherSize = 200_000, OtherTotal = 8_000_000; // see Fill

    private sealed class Entry(Spec spec)
    {
        public Spec Spec => spec;
        public Link? Link;
        public string State = "missing";
        public int Crashes;
        public readonly Dictionary<string, (string Uri, DateTime At)> Others = [];
        public object? Filling;
        public readonly Dictionary<string, CancellationTokenSource> Pulls = [];
    }
    private sealed record Open(string Uri, Spec Spec, string Language) { public int Version = 1; public string Text = ""; }

    private readonly Lock gate = new(); // for all below
    private readonly Dictionary<string, Entry> running = [];
    private readonly Dictionary<string, Open> docs = [];
    private readonly HashSet<string> agreed = [];
    private readonly Dictionary<string, CancellationTokenSource> asking = []; // kind of request -> the last one; a newer one makes it pointless

    private static object StateOf(Spec s, string state) => new { s.Id, s.Name, s.Languages, state, hint = state == "missing" ? s.Hint : "" };
    private static string? LanguageBy(Spec s, string rel) => s.Opens?.GetValueOrDefault(Files.Extension(rel).ToLowerInvariant());
    private static void DidOpen(Link link, string uri, string language, int version, string text) => link.Notify("textDocument/didOpen", new() { ["textDocument"] = new JsonObject { ["uri"] = uri, ["languageId"] = language, ["version"] = version, ["text"] = text } });
    private static void DidClose(Link link, string uri) => link.Notify("textDocument/didClose", new() { ["textDocument"] = Doc(uri) });
    private static void Opened(Entry entry, string rel, Open d)
    {
        if (entry.Others.Remove(rel)) DidClose(entry.Link!, d.Uri); // it was open as one of the project's other files
        DidOpen(entry.Link!, d.Uri, d.Language, d.Version, d.Text);
    }

    private Entry Start(Spec spec)
    {
        if (running.TryGetValue(spec.Id, out var now)) return now;
        var entry = running[spec.Id] = new(spec);
        if (spec.RunsProject && !agreed.Contains(spec.Id)) entry.State = spec.Find(host) is null ? "missing" : "ask"; else Launch(entry);
        host.State(StateOf(spec, entry.State));
        return entry;
    }
    private void Launch(Entry entry)
    {
        var spec = entry.Spec;
        entry.Others.Clear();
        if (host.Where is not { } where || spec.Find(host) is not { } program) { entry.State = "missing"; return; }
        entry.State = "starting";
        Link link = null!;
        try
        {
            // For a single file no root: then it must not go through the folder around it.
            link = new(spec, program, host, where.Single ? null : where.Root,
                p => { lock (gate) if (entry.Link == link && RelFor((string?)p["uri"] ?? "") is { } rel) host.Problems(rel, spec.Id, spec.Name, p["diagnostics"]?.DeepClone() as JsonArray ?? []); },
                () => { lock (gate) if (entry.Link == link) PullAll(entry); },
                () => Ended(entry, link));
        }
        catch (System.ComponentModel.Win32Exception) { entry.State = "failed"; return; }
        entry.Link = link;
        _ = link.Ready.ContinueWith(_ =>
        {
            lock (gate)
            {
                if (entry.Link != link) return;
                entry.State = "ready";
                foreach (var (rel, d) in docs) if (d.Spec == spec) Opened(entry, rel, d);
                PullAll(entry);
                Fill(entry);
                host.State(StateOf(spec, "ready"));
            }
        }, CancellationToken.None, TaskContinuationOptions.OnlyOnRanToCompletion, TaskScheduler.Default);
        _ = link.Ready.ContinueWith(t => t.Exception, TaskContinuationOptions.OnlyOnFaulted); // Ended tells it
    }
    private void Ended(Entry entry, Link link)
    {
        lock (gate)
        {
            if (entry.Link != link) return;
            var spec = entry.Spec;
            (entry.Link, entry.State) = (null, "failed");
            foreach (var (rel, d) in docs) if (d.Spec == spec) host.Problems(rel, spec.Id, spec.Name, []);
            // Again, in case it was a hiccup; a server that keeps ending stays off.
            if (entry.Crashes++ < 2) _ = Task.Delay(1000 * entry.Crashes).ContinueWith(_ =>
            {
                lock (gate) if (running.GetValueOrDefault(spec.Id) == entry && entry.Link is null && host.Enabled) { Launch(entry); host.State(StateOf(spec, entry.State)); }
            }, TaskScheduler.Default);
            host.State(StateOf(spec, entry.State));
        }
    }
    private string? RelFor(string uri) { var key = Same(uri); return docs.FirstOrDefault(d => Same(d.Value.Uri) == key).Key; }

    /// <summary>TypeScript's server only tells a file's problems when asked.</summary>
    private void Pull(Entry entry, string rel)
    {
        if (!docs.TryGetValue(rel, out var d) || entry.Link is not { } link || link.Can["diagnosticProvider"] is null) return;
        if (entry.Pulls.Remove(rel, out var old)) old.Cancel();
        var (mine, version) = (entry.Pulls[rel] = new(), d.Version);
        _ = Task.Run(async () =>
        {
            JsonNode? report = null;
            try { report = await link.Request("textDocument/diagnostic", new() { ["textDocument"] = Doc(d.Uri) }, mine.Token); } catch (CodeSecException) { /* then none are known */ }
            lock (gate)
            {
                if (entry.Pulls.GetValueOrDefault(rel) == mine) entry.Pulls.Remove(rel);
                if (report?["items"] is JsonArray items && docs.GetValueOrDefault(rel) == d && d.Version == version && entry.Link == link) host.Problems(rel, entry.Spec.Id, entry.Spec.Name, items);
            }
        });
    }
    private void PullAll(Entry entry) { foreach (var (rel, d) in docs) if (d.Spec == entry.Spec) Pull(entry, rel); }

    /// <summary>Tells the server what a tab holds now. Gives the state of its language's server, or null when there is none to have.</summary>
    public object? Sync(string rel, string language, string text)
    {
        lock (gate)
        {
            var spec = Specs.FirstOrDefault(s => s.Languages.Contains(language));
            var full = spec is not null && host.Enabled && host.Where is not null && text.Length <= MaxText ? host.FileOf(rel) : null;
            if (spec is null || full is null) { CloseIt(rel); return null; }
            language = LanguageBy(spec, rel) ?? language; // the editor does not tell .tsx from .ts
            var d = docs.GetValueOrDefault(rel);
            if (d is not null && (d.Spec != spec || d.Language != language)) { CloseIt(rel); d = null; }
            var entry = Start(spec);
            var live = entry.State == "ready";
            if (d is null)
            {
                d = docs[rel] = new(Uri(full), spec, language) { Text = text };
                if (live) Opened(entry, rel, d);
            }
            else if (d.Text != text)
            {
                (d.Text, d.Version) = (text, d.Version + 1);
                if (live) entry.Link!.Notify("textDocument/didChange", new() { ["textDocument"] = new JsonObject { ["uri"] = d.Uri, ["version"] = d.Version }, ["contentChanges"] = new JsonArray(new JsonObject { ["text"] = text }) });
            }
            else return StateOf(spec, entry.State);
            if (live) Pull(entry, rel);
            return StateOf(spec, entry.State);
        }
    }
    public void Close(string rel) { lock (gate) CloseIt(rel); }
    private void CloseIt(string rel)
    {
        if (docs.Remove(rel, out var d) && running.GetValueOrDefault(d.Spec.Id) is { State: "ready" } entry) { DidClose(entry.Link!, d.Uri); Fill(entry); }
    }

    /// <summary>
    /// TypeScript only offers imports from files it knows. Without a tsconfig.json or jsconfig.json that is just the open ones,
    /// so the project's other files are opened here as well.
    /// </summary>
    private void Fill(Entry entry)
    {
        var (spec, link) = (entry.Spec, entry.Link!);
        if (spec.Opens is null || host.Where is not { Root: { } root, Single: false } || File.Exists(Path.Combine(root, "tsconfig.json")) || File.Exists(Path.Combine(root, "jsconfig.json"))) return;
        var mine = entry.Filling = new(); // a newer call takes over
        bool Current() => entry.Filling == mine && entry.Link == link && entry.State == "ready";
        _ = Task.Run(() =>
        {
            var names = host.Files(rel => LanguageBy(spec, rel) is not null && !rel.EndsWith(".min.js", StringComparison.OrdinalIgnoreCase), OtherFiles);
            HashSet<string> left;
            lock (gate) left = [.. entry.Others.Keys];
            long total = 0;
            foreach (var rel in names)
            {
                left.Remove(rel);
                try
                {
                    var file = new FileInfo(Path.Combine(root, rel));
                    if (file.Length > OtherSize || (total += file.Length) > OtherTotal) continue;
                    lock (gate) if (docs.ContainsKey(rel) || (entry.Others.TryGetValue(rel, out var known) && known.At == file.LastWriteTimeUtc)) continue;
                    var text = Files.Read(file.FullName);
                    lock (gate)
                    {
                        if (!Current()) return;
                        if (docs.ContainsKey(rel)) continue;
                        var uri = Uri(file.FullName);
                        if (entry.Others.ContainsKey(rel)) DidClose(link, uri);
                        DidOpen(link, uri, LanguageBy(spec, rel)!, 1, text);
                        entry.Others[rel] = (uri, file.LastWriteTimeUtc);
                    }
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* deleted meanwhile, or not readable */ }
            }
            lock (gate) if (Current()) foreach (var rel in left) if (entry.Others.Remove(rel, out var o)) DidClose(link, o.Uri);
        });
    }
    /// <summary>After the project was scanned again: its files may have changed.</summary>
    public void Refresh() { lock (gate) foreach (var e in running.Values) if (e.State == "ready") { PullAll(e); Fill(e); } }

    private (Open Doc, Link Link)? Live(string rel) { lock (gate) return docs.TryGetValue(rel, out var d) && running.GetValueOrDefault(d.Spec.Id) is { State: "ready", Link: { } link } ? (d, link) : null; }
    public async Task<object?> Ask(string rel, string kind, JsonObject? p)
    {
        if (Live(rel) is not var (d, link) || !Requests.TryGetValue(kind, out var method)) return null;
        var mine = new CancellationTokenSource();
        var latest = kind is "completion" or "hover" or "signature";
        if (latest) lock (gate) { if (asking.Remove(kind, out var old)) old.Cancel(); asking[kind] = mine; }
        var body = kind.StartsWith("resolve", StringComparison.Ordinal) ? p?["item"]?.DeepClone() as JsonObject ?? [] : p?.DeepClone().AsObject() ?? [];
        if (!kind.StartsWith("resolve", StringComparison.Ordinal)) body["textDocument"] = Doc(d.Uri);
        JsonNode? result = null;
        try { result = await link.Request(method, body, mine.Token); } catch (CodeSecException) { /* no answer is one too */ }
        if (latest) lock (gate) if (asking.GetValueOrDefault(kind) == mine) asking.Remove(kind);
        return kind switch
        {
            "definition" => Places(result),
            "codeAction" => (result as JsonArray ?? []).OfType<JsonObject>().Select(ForWindow).ToList(),
            "resolveCodeAction" => result is JsonObject a ? ForWindow(a) : null,
            "completion" => CompletionList(result, link.Can["completionProvider"]),
            _ => result,
        };
    }

    /// <summary>The hover of something in the project, found by its name: for names that a docstring mentions.</summary>
    public async Task<object?> HoverNamed(string rel, string name)
    {
        if (Live(rel) is not var (_, link) || (link.Can["workspaceSymbolProvider"]?.GetValueKind() ?? JsonValueKind.Null) is JsonValueKind.Null or JsonValueKind.False) return null;
        try
        {
            var found = (await link.Request("workspace/symbol", new() { ["query"] = name }) as JsonArray ?? []).Where(s => ((string?)s?["name"] ?? "").Swap(@"\(.*$", "", _ => "") == name && s!["location"]?["range"] is not null).Take(5);
            foreach (var s in found)
            {
                var uri = (string)s!["location"]!["uri"]!;
                if (PlaceOf(uri) is not { Rel: { } at }) continue; // only the project's own
                // What is named may start before its name, as in "export function name".
                var start = s["location"]!["range"]!["start"]!;
                var (row, column) = ((int)start["line"]!, (int)start["character"]!);
                string? text;
                lock (gate) text = docs.GetValueOrDefault(at)?.Text;
                text ??= host.FileOf(at) is { } full ? Files.Read(full) : "";
                var m = JsRegex.Get($@"(?<![\w$]){name.Replace("$", @"\$")}(?![\w$])").Match((text.Split('\n').ElementAtOrDefault(row) ?? "").Slice(column));
                if (m.Success && await link.Request("textDocument/hover", new() { ["textDocument"] = Doc(uri), ["position"] = new JsonObject { ["line"] = row, ["character"] = column + m.Index } }) is { } hover)
                    return new { contents = hover["contents"] };
            }
        }
        catch (Exception e) when (e is CodeSecException or IOException or UnauthorizedAccessException) { /* gone meanwhile */ }
        return null;
    }

    public (string? Rel, string? Outside)? PlaceOf(string uri) => PathOf(uri) is { } p ? host.RelOf(p) : null;
    private List<object> Places(JsonNode? result)
    {
        var all = new List<object>();
        foreach (var l in result switch { JsonArray a => a.OfType<JsonObject>(), JsonObject o => [o], _ => [] })
        {
            var (at, range) = (PlaceOf((string?)l["targetUri"] ?? (string?)l["uri"] ?? ""), l["targetSelectionRange"] ?? l["range"]);
            if (at is { Rel: { } rel }) all.Add(new { rel, range }); else if (at is { Outside: { } outside }) all.Add(new { outside, range });
        }
        return all;
    }
    /// <summary>A code action with its edits listed by tab name; null edits when it still has to be resolved.</summary>
    private object ForWindow(JsonObject action)
    {
        var title = (string?)action["title"];
        List<object>? edits = null;
        if (action["edit"] is JsonObject edit)
        {
            edits = [];
            var all = (edit["changes"] as JsonObject ?? []).Select(c => (Uri: (string?)c.Key, Edits: c.Value)).Concat((edit["documentChanges"] as JsonArray ?? []).Select(c => ((string?)c?["textDocument"]?["uri"], c?["edits"])));
            foreach (var (uri, list) in all)
            {
                if (uri is null || list is null || PlaceOf(uri) is not { Rel: { } rel }) return new { title, unusable = true };
                edits.Add(new { rel, edits = list });
            }
        }
        return new { title, isPreferred = (bool?)action["isPreferred"] ?? false, diagnostics = action["diagnostics"], edits, item = action, unusable = action["command"] is not null && edits is null };
    }

    /// <summary>One shape for the shapes a server may answer in: every item complete, without shared defaults.</summary>
    public static object? CompletionList(JsonNode? result, JsonNode? provider)
    {
        if (result is null) return null;
        var shared = (result as JsonObject)?["itemDefaults"] as JsonObject ?? [];
        var items = (result as JsonArray ?? result["items"] as JsonArray ?? []).OfType<JsonObject>().Select(i =>
        {
            var item = i.DeepClone().AsObject();
            foreach (var k in new[] { "commitCharacters", "insertTextFormat", "data" }) if (!item.ContainsKey(k) && shared[k] is { } v) item[k] = v.DeepClone();
            if (item["textEdit"] is null && shared["editRange"] is JsonObject range)
            {
                var edit = range["insert"] is null ? new JsonObject { ["range"] = range.DeepClone() } : range.DeepClone().AsObject();
                edit["newText"] = (string?)item["textEditText"] ?? (string?)item["insertText"] ?? (string?)item["label"];
                item["textEdit"] = edit;
            }
            return item;
        }).ToList();
        return new { incomplete = result is JsonObject o && ((bool?)o["isIncomplete"] ?? false), resolves = (bool?)(provider as JsonObject)?["resolveProvider"] ?? false, items };
    }

    public void Stop()
    {
        lock (gate)
        {
            foreach (var e in running.Values) { var link = e.Link; e.Link = null; link?.Stop(); }
            running.Clear();
            docs.Clear();
            agreed.Clear();
        }
    }
    /// <summary>The user agreed that this server may run the project's own build tools.</summary>
    public void Allow(string id)
    {
        lock (gate)
        {
            if (running.GetValueOrDefault(id) is not { State: "ask" } entry) return;
            agreed.Add(id);
            Launch(entry);
            host.State(StateOf(entry.Spec, entry.State));
        }
    }
    public void Dispose() => Stop();
}
