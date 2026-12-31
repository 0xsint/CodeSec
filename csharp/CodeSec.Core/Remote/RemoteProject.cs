using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Ai;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Remote;

/// <summary>What the project on a server needs of the window here.</summary>
/// <param name="Send">Tells the window something.</param>
/// <param name="Ask">message, detail, yes, no.</param>
/// <param name="Code">GitHub's sign-in code, to enter in the browser here.</param>
/// <param name="Opened">A scan started. True if it is another folder than before.</param>
/// <param name="Lost">The connection ended without being asked to.</param>
public sealed record RemoteUi(Action<string, JsonNode?> Send, Func<string, string, string, string, bool> Ask, Action<string> Code, Action<bool> Opened, Action Lost);

/// <summary>
/// A project that stays on a server, in a container or in WSL. It passes every call to `codesec agent` over there. If the connection drops,
/// the next call starts the agent again.
/// </summary>
public sealed class RemoteProject(string id, string root, string bin, Func<Place> connection, Settings settings, object features, RemoteUi ui) : IAsyncDisposable
{
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(30);
    // What the agent may tell the window. The server is not trusted with anything else.
    private static readonly HashSet<string> Events = ["scanning", "scanned", "checked", "problem", "run-line", "run-exit", "debug-paused", "debug-console", "debug-exited",
        "terminal-data", "terminal-state", "fuzz-line", "git-line", "git-ignore-changed", "path-renamed", "path-deleted", "collab-live", "collab-guests", "ai-far"];

    private readonly Dictionary<int, TaskCompletionSource<JsonNode?>> waiting = [];
    private readonly SemaphoreSlim starting = new(1);
    private readonly Lock writing = new();
    private RemoteProcess? agent;
    private StreamWriter? to;
    private JsonObject state = [];
    private int nextId, asking;
    private volatile bool closed;
    private bool running, debugging, sharing; // what the window believes is going on

    public string Id => id;
    public string Bin => bin;
    /// <summary>The folder over there.</summary>
    public string Root { get; private set; } = root;
    /// <summary>The window tells projects apart by their folder, so it gets a name that no other server or this computer can have.</summary>
    public string Label => $"{id}:{Root}";
    public ScanResult? Scan { get; private set; }
    public bool? PortLive => (bool?)state["portLive"];
    public Place Connection => connection();
    public IClaudeSessions ClaudeSessions { get; } = new RemoteClaudeSessions(async script => (await connection().Exec(Place.Login(script))).Code);

    /// <summary>The settings that matter over there; never tokens, keys, or programs of this computer.</summary>
    public static JsonObject SettingsFor(JsonObject all)
    {
        var some = new JsonObject();
        foreach (var name in (string[])["noAi", "minimumSeverity", "disabledRules", "exclude", "cve", "lint", "build", "test", "fuzz", "agent"]) if (all[name] is { } v) some[name] = v.DeepClone();
        some["collab"] = new JsonObject { ["secrets"] = all["collab"]?["secrets"]?.DeepClone(), ["approve"] = all["collab"]?["approve"]?.DeepClone() };
        return some;
    }

    private void Tell(JsonObject message)
    {
        lock (writing)
            try { to?.Write(message.ToJsonString(Report.Line) + "\n"); } catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException or Renci.SshNet.Common.SshException) { /* its end follows */ }
    }

    private void Answer(JsonObject m)
    {
        var value = false;
        Interlocked.Increment(ref asking);
        try
        {
            static string Cut(JsonNode? n, int most) => (n?.ToString() ?? "").Slice(0, most);
            var args = m["args"] as JsonArray ?? [];
            if ((string?)m["what"] == "ask" && args[0] is { } q)
                value = ui.Ask(Cut(q["message"], 500), $"On {id}:\n{Cut(q["detail"], 5000)}", Cut(q["buttons"]?[0], 40), q["buttons"]?.AsArray().ElementAtOrDefault(1) is { } no ? Cut(no, 40) : "Cancel");
            else if ((string?)m["what"] == "saveShared" && args[0] is JsonArray files) value = ui.Ask("Save the unsaved shared edits before sharing stops?", $"On {id}:\n{string.Join('\n', files.Take(20).Select(f => Cut(f, 300)))}", "Save", "Discard");
        }
        finally { Interlocked.Decrement(ref asking); }
        Tell(new() { ["answer"] = m["ask"]!.DeepClone(), ["value"] = value });
    }

    private void Event(string name, JsonNode? data)
    {
        if (name == "github-code") { if ((string?)data is { } code && JsRegex.Get("^[0-9A-Z]{4}-[0-9A-Z]{4}$", "").IsMatch(code)) ui.Code(code); return; }
        if (name == "project-state") { state = data as JsonObject ?? []; return; }
        if (!Events.Contains(name)) return;
        if (name == "scanning" && (int?)data?["count"] == 0)
        {
            var changed = (string?)data["root"] != Root;
            (Root, Scan) = ((string)data["root"]!, null);
            ui.Opened(changed);
        }
        if (name == "scanned") Scan = Result(data!);
        if (name == "run-exit") running = false;
        if (name == "debug-exited") debugging = false;
        if (name == "collab-live" && (string?)data?["type"] is var what && what is ("started" or "stopped")) sharing = what == "started";
        if (data?["root"] is JsonValue at) { data = data.DeepClone(); data["root"] = $"{id}:{at}"; }
        ui.Send(name, data);
    }
    private ScanResult? Result(JsonNode scanned)
    {
        try
        {
            return state["info"].Deserialize<ProjectInfo>(Report.Line) is not { } info ? null
                : new(scanned["results"].Deserialize<List<FileFindings>>(Report.Line) ?? [], (int?)scanned["count"] ?? 0, [], [], (int?)state["godot"], info, (string?)state["summary"] ?? "");
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException or NotSupportedException or FormatException) { return null; } // another version of CodeSec over there
    }

    private void Receive(JsonObject m)
    {
        if (m["id"] is { } n)
        {
            TaskCompletionSource<JsonNode?>? w;
            lock (waiting) waiting.Remove((int)n, out w);
            if (m["error"] is { } error) w?.TrySetException(new CodeSecException(error.ToString())); else w?.TrySetResult(m["value"]);
        }
        else if (m["ask"] is not null) _ = Task.Run(() => Answer(m));
        else if ((string?)m["event"] is { } name) Event(name, m["data"]);
    }

    private void RejectAll(string why)
    {
        List<TaskCompletionSource<JsonNode?>> all;
        lock (waiting) { all = [.. waiting.Values]; waiting.Clear(); }
        foreach (var w in all) w.TrySetException(new CodeSecException(why));
    }
    private void Ended(string why)
    {
        (agent, to) = (null, null);
        RejectAll(why);
        if (closed) return;
        if (running) Event("run-exit", new JsonObject { ["code"] = null, ["error"] = why, ["problems"] = new JsonArray() });
        if (debugging) Event("debug-exited", null);
        if (sharing) Event("collab-live", new JsonObject { ["type"] = "stopped" });
        ui.Send("problem", why);
        ui.Lost();
    }

    private async Task Begin()
    {
        var process = await connection().Start(Place.Login($"exec {Place.Quote(bin)} agent"));
        var complaints = new StringBuilder();
        _ = Place.Follow(process.Err, d => { lock (complaints) { complaints.Append(d); if (complaints.Length > 2000) complaints.Remove(0, complaints.Length - 2000); } });
        var ready = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _ = Task.Run(async () =>
        {
            var from = new StreamReader(process.Out, new UTF8Encoding(false));
            var told = false;
            try
            {
                while (await from.ReadLineAsync() is { } line)
                {
                    // A login script may print something first.
                    if (!told) { if (line.Trim() == "{\"ready\":\"codesec-agent\"}") { told = true; (agent, to) = (process, new(process.In, new UTF8Encoding(false)) { AutoFlush = true }); ready.TrySetResult(); } continue; }
                    if (line != "" && JsonNode.Parse(line) is JsonObject m) Receive(m);
                }
            }
            catch (Exception e) when (e is IOException or ObjectDisposedException or JsonException or InvalidOperationException or OperationCanceledException or Renci.SshNet.Common.SshException) { process.Kill(); }
            await Task.WhenAny(process.Done, Task.Delay(1000));
            string why;
            lock (complaints) why = complaints.ToString().Trim();
            if (!ready.TrySetException(new CodeSecException($"CodeSec could not start on the server: {(why != "" ? why : "no reason was given")}")) && agent == process) Ended($"The connection to {id} was lost. It is made again when you go on.");
        });
        try { await ready.Task.WaitAsync(Patience); }
        catch (TimeoutException) { ready.TrySetCanceled(); process.Kill(); throw new CodeSecException("CodeSec on the server did not answer in time."); }
        Tell(new() { ["start"] = new JsonObject { ["root"] = Root, ["settings"] = SettingsFor(settings.Now), ["features"] = JsonSerializer.SerializeToNode(features, Report.Line) } });
    }

    public async Task Start()
    {
        await starting.WaitAsync();
        try
        {
            if (closed) throw new CodeSecException("This project was closed.");
            if (agent is null) await Begin();
        }
        finally { starting.Release(); }
    }

    public async Task<JsonNode?> Invoke(string name, params JsonNode?[] args)
    {
        await Start();
        if (name == "run-start") running = true;
        if (name == "debug-start") debugging = true;
        var call = Interlocked.Increment(ref nextId);
        var done = new TaskCompletionSource<JsonNode?>(TaskCreationOptions.RunContinuationsAsynchronously);
        lock (waiting) waiting[call] = done;
        if (agent is null) { RejectAll($"The connection to {id} was lost."); }
        Tell(new() { ["id"] = call, ["call"] = name, ["args"] = new JsonArray([.. args.Select(a => a?.DeepClone())]) });
        return await done.Task;
    }

    public void SettingsChanged() => Tell(new() { ["settings"] = SettingsFor(settings.Now) });

    /// <summary>Ends the agent, after it has asked about unsaved shared edits.</summary>
    public async ValueTask DisposeAsync()
    {
        if (closed) return;
        if (agent is not null)
        {
            var done = Invoke("close");
            // A dead connection must not hold things up, but a question on screen may.
            for (var i = 0; !done.IsCompleted && (i < 50 || asking > 0); i++) await Task.WhenAny(done, Task.Delay(100));
            _ = done.ContinueWith(t => t.Exception, TaskScheduler.Default); // gone already
        }
        closed = true;
        var (last, old) = (to, agent);
        (agent, to) = (null, null);
        RejectAll("This project was closed.");
        try { last?.Dispose(); } catch (Exception e) when (e is IOException or InvalidOperationException or Renci.SshNet.Common.SshException) { /* it was gone */ }
        if (old is not null) _ = Task.Run(async () => { if (await Task.WhenAny(old.Done, Task.Delay(3000)) != old.Done) old.Kill(); });
    }

    /* ---- Claude Code and Codex over there ---- */
    private readonly Dictionary<string, string> found = [];
    /// <summary>
    /// The folder that has a program, also when only the user's own shell would find it: nvm, npm and others set the PATH in files
    /// that a login shell without a terminal does not read. Null if it is nowhere.
    /// </summary>
    private async Task<string?> Where(string name)
    {
        lock (found) if (found.TryGetValue(name, out var known)) return known;
        var r = await connection().Exec(Place.Login($$"""
            p=$(command -v {{name}})
            [ -n "$p" ] || for d in "$HOME/.local/bin" "$HOME/.claude/local" "$HOME/.npm-global/bin" "$HOME/.volta/bin" "$HOME/.bun/bin" /usr/local/bin /opt/homebrew/bin "$HOME"/.nvm/versions/node/*/bin "$HOME"/.local/share/fnm/node-versions/*/installation/bin; do [ -x "$d/{{name}}" ] && p="$d/{{name}}"; done
            [ -n "$p" ] || p=$("${SHELL:-sh}" -ic 'command -v {{name}}' </dev/null 2>/dev/null | tail -n 1)
            case "$p" in /*) printf '\n%s\n' "${p%/*}";; esac
            """.Replace("\r", "")));
        var folder = r.Stdout.TrimEnd().Split('\n')[^1].Trim();
        if (!folder.StartsWith('/')) return null;
        lock (found) return found[name] = folder;
    }
    private static string With(string? folder) => folder is null ? "" : $"PATH={Place.Quote(folder)}:\"$PATH\"; export PATH; ";

    public async Task<bool> HasCodex() => await Where("codex") is not null;
    /// <summary>Codex's app-server there, with the sign-in that Codex has there. Null if it is not installed.</summary>
    public async Task<RemoteProcess?> StartCodex() => await Where("codex") is { } folder ? await connection().Start(Place.Login($"{With(folder)}cd; exec codex app-server")) : null;

    public async Task<bool> Has(string program) => await Where(program) is not null;
    /// <summary>opencode or Copilot there, with the sign-in that it has there, and the folder it starts in. Null if it is not installed.</summary>
    public async Task<(RemoteProcess, string)?> StartAcp(AcpProgram program)
    {
        if (await Where(program.Id) is not { } folder) return null;
        var at = Root;
        if (program.Apart)
        {
            // An empty folder, see AcpProgram.Args. What a command left in it is kept beside it.
            var r = await connection().Exec(Place.Login("umask 077; d=\"$HOME/.codesec/empty\"; mkdir -p \"$d\" && { [ -z \"$(ls -A \"$d\")\" ] || { mv \"$d\" \"$d.$(date +%s)\" && mkdir \"$d\"; }; } && printf '\\n%s\\n' \"$d\""));
            at = r.Stdout.TrimEnd().Split('\n')[^1].Trim();
            if (r.Code != 0 || !at.StartsWith('/')) throw new CodeSecException($"There is no empty folder on {id} to start {program.Name} in. Look at ~/.codesec/empty there.");
        }
        var settings = string.Concat(program.Environment.Select(e => e.Value is null ? $"unset {e.Key}; " : $"export {e.Key}={Place.Quote(e.Value)}; "));
        return (await connection().Start(Place.Login($"{With(folder)}{settings}cd {Place.Quote(at)} && exec {program.Id} {string.Join(' ', program.Args(Root).Select(Place.Quote))}")), at);
    }
    /// <summary>Signs Copilot in there. It says a page and a code to enter on it.</summary>
    public async Task<RemoteProcess?> SignInCopilot() => await Where("copilot") is { } folder ? await connection().Start(Place.Login($"{With(folder)}cd; exec copilot login --device-code")) : null;

    private string Claude(params string[] args) => $"{Place.Quote(bin)} claude {string.Join(' ', args.Prepend(Root).Select(Place.Quote))}";

    /// <summary>The key goes in over stdin, so it is on no command line and in no file.</summary>
    public async Task<RemoteProcess> StartClaude(string? key, string[] args)
    {
        var folder = await Where("claude");
        var p = await connection().Start(Place.Login($"{With(folder)}IFS= read -r k; if [ -n \"$k\" ]; then export ANTHROPIC_API_KEY=\"$k\"; fi; exec {Claude(args)}"));
        await p.In.WriteAsync(Encoding.UTF8.GetBytes($"{(key ?? "").Replace("\r", "").Replace("\n", "")}\n"));
        await p.In.FlushAsync();
        return p;
    }
    public async Task NeedClaude()
    {
        if (await Where("claude") is not { } folder) throw new CodeSecException($"Claude Code is not installed on {id}. Sign in there in a terminal and run: curl -fsSL https://claude.ai/install.sh | bash");
        var r = await connection().Exec(Place.Login(With(folder) + Claude("--version")));
        if (r.Code != 0) throw new CodeSecException($"Claude Code does not run on {id}. {r.Stderr.Trim().Last(300)}");
    }
    public async Task<IRemoteShell> ClaudeTerminal(int cols, int rows, string[] args, Action<string> onData, Action<int> onExit) => await connection().Shell(cols, rows, Place.Login($"{With(await Where("claude"))}exec {Claude(args)}"), onData, onExit);

    /// <summary>Makes a port of the server reachable at one here (0: any free one), on this computer or its whole network.</summary>
    public Task<PortForward> Forward(int port, int here, bool network) => PortForward.Open(() => connection().Tunnel(port, bin), here, network);
}

/// <summary>A port here that leads to one over there.</summary>
public sealed class PortForward : IDisposable
{
    private readonly TcpListener listener;
    private readonly HashSet<TcpClient> all = [];
    public int Port => ((IPEndPoint)listener.LocalEndpoint).Port;
    private PortForward(TcpListener l) => listener = l;

    /// <summary>There is a web server at the other end. This finds out whether the way to it is open.</summary>
    private static async Task Probe(Func<Task<(Stream In, Stream Out)>> tunnel)
    {
        var (to, from) = await tunnel();
        using var limit = new CancellationTokenSource(10_000);
        try
        {
            await to.WriteAsync("GET /codesec-probe HTTP/1.0\r\n\r\n"u8.ToArray(), limit.Token);
            await to.FlushAsync(limit.Token);
            if (await from.ReadAsync(new byte[16], limit.Token) > 0) return;
        }
        catch (Exception e) when (e is IOException or OperationCanceledException or ObjectDisposedException) { /* told below */ }
        finally { await to.DisposeAsync(); }
        throw new CodeSecException("The server does not allow SSH tunnels.");
    }

    /// <param name="probe">Finds out first whether the way is open. Only for a web server.</param>
    public static async Task<PortForward> Open(Func<Task<(Stream In, Stream Out)>> tunnel, int here, bool network, bool probe = true)
    {
        if (probe) await Probe(tunnel);
        var listener = network ? TcpListener.Create(here) : new TcpListener(IPAddress.Loopback, here);
        try { listener.Start(); }
        catch (SocketException e)
        {
            listener.Dispose();
            throw new CodeSecException(e.SocketErrorCode == SocketError.AccessDenied ? $"This computer does not allow using port {here}. Pick another one, or 0 for any free one." : $"Port {here} is already in use by another program. Pick another one, or 0 for any free one.");
        }
        var mine = new PortForward(listener);
        _ = Task.Run(async () =>
        {
            while (true)
            {
                TcpClient client;
                try { client = await listener.AcceptTcpClientAsync(); } catch (Exception e) when (e is SocketException or ObjectDisposedException or InvalidOperationException) { return; }
                lock (mine.all) mine.all.Add(client);
                _ = Task.Run(async () =>
                {
                    try
                    {
                        client.NoDelay = true;
                        var (to, from) = await tunnel();
                        var here = client.GetStream();
                        // When one side is done, so is the other: what goes through here is HTTP and WebSockets.
                        await Task.WhenAny(Copy(here, to), Copy(from, here));
                        await to.DisposeAsync();
                    }
                    catch (Exception e) when (e is CodeSecException or IOException or ObjectDisposedException or InvalidOperationException) { /* the browser sees that it ended */ }
                    finally { lock (mine.all) mine.all.Remove(client); client.Dispose(); }
                });
            }
        });
        return mine;
    }
    private static async Task Copy(Stream from, Stream to)
    {
        var buffer = new byte[65536];
        while (await from.ReadAsync(buffer) is > 0 and var n) { await to.WriteAsync(buffer.AsMemory(0, n)); await to.FlushAsync(); }
    }
    public void Dispose()
    {
        listener.Dispose();
        lock (all) foreach (var c in all) c.Dispose();
    }
}
