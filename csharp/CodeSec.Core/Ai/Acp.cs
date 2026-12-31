using System.Collections.Concurrent;
using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;
using CodeSec.Core.Remote;

namespace CodeSec.Core.Ai;

/// <summary>A coding program that speaks the Agent Client Protocol (agentclientprotocol.com) over its input and output.</summary>
/// <param name="Id">As in the settings, the requests of the window and a shell.</param>
/// <param name="Oldest">The first version that CodeSec trusts: what earlier ones do with a project's own settings was not looked at.</param>
/// <param name="Apart">Whether it starts in an empty folder and only gets access to the project. See Args.</param>
public sealed record AcpProgram(string Id, string Name, Version Oldest, bool Apart, string Missing)
{
    /// <summary>
    /// A project can hold settings for these programs, with commands that then run by themselves (seen with opencode 2.7.0 and Copilot 1.0.105:
    /// plugins, hooks, and permissions that ask nothing). A project may be somebody else's, so they must not be used:
    ///  - opencode has a switch for that.
    ///  - Copilot has none that holds, so it starts in an empty folder, where there are none, and is given access to the project.
    /// </summary>
    public string[] Args(string root) => Id == "copilot" ? ["--acp", "--add-dir", root, "--disallow-temp-dir"] : ["acp"];
    public IReadOnlyDictionary<string, string?> Environment => Id == "copilot" ? new Dictionary<string, string?> { ["COPILOT_ALLOW_ALL"] = null } : new Dictionary<string, string?>
    {
        ["OPENCODE_CONFIG_PROJECT_DISABLE"] = "1", ["OPENCODE_DISABLE_PROJECT_CONFIG"] = "1", ["OPENCODE_PERMISSION"] = null, ["OPENCODE_CONFIG_CONTENT"] = Asks,
    };
    /// <summary>opencode allows everything unless told otherwise. Each is named, as a name wins over "*" in the user's own settings.</summary>
    public const string Asks = """{"permission":{"*":"ask","edit":"ask","write":"ask","patch":"ask","shell":"ask","bash":"ask","execute":"ask","task":"ask","subagent":"ask","skill":"ask","webfetch":"ask","websearch":"ask","external_directory":"ask","question":"deny","glob":"allow","grep":"allow","list":"allow","read":{"*":"allow","*.env":"ask","*.env.*":"ask"}}}""";

    public static readonly AcpProgram OpenCode = new("opencode", "opencode", new(2, 0), false, "The opencode program was not found. Install it, then try again.");
    public static readonly AcpProgram Copilot = new("copilot", "GitHub Copilot", new(1, 0, 100), true, "The GitHub Copilot CLI was not found. Install it, then try again.");
    public static readonly AcpProgram[] All = [OpenCode, Copilot];

    /// <summary>Where its installer, npm or the PATH has it.</summary>
    public string? Find()
    {
        static string In(System.Environment.SpecialFolder f, params string[] rest) => Path.Combine([System.Environment.GetFolderPath(f), .. rest]);
        const System.Environment.SpecialFolder home = System.Environment.SpecialFolder.UserProfile, local = System.Environment.SpecialFolder.LocalApplicationData, roaming = System.Environment.SpecialFolder.ApplicationData;
        string[] places = (Id, OperatingSystem.IsWindows()) switch
        {
            ("copilot", true) => [In(local, "GitHubCopilotCLI", "copilot.exe")],
            ("copilot", false) => [In(home, ".local", "bin", "copilot")],
            (_, true) => [In(roaming, "npm", "node_modules", "@opencode", "cli", "bin", "opencode.exe"), In(roaming, "npm", "node_modules", "opencode-ai", "bin", "opencode.exe"), In(home, ".opencode", "bin", "opencode.exe")],
            _ => [In(home, ".opencode", "bin", "opencode")],
        };
        return places.FirstOrDefault(File.Exists) ?? (Running.Which(Id) is { } found && !found.Contains("copilot-shim", StringComparison.OrdinalIgnoreCase) ? found : null); // that of VS Code asks whether to install it
    }

    /// <summary>Starts it on this computer.</summary>
    public RemoteProcess Here(string file, string[] args, string folder, IReadOnlyDictionary<string, string?> environment)
    {
        var info = new ProcessStartInfo(file, args) { CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, WorkingDirectory = folder };
        foreach (var (name, value) in environment) if (value is null) info.Environment.Remove(name); else info.Environment[name] = value;
        Process p;
        try { p = Process.Start(info)!; } catch (System.ComponentModel.Win32Exception e) { throw new CodeSecException($"Could not start {Name}: {e.Message}"); }
        async Task<int> Done() { await p.WaitForExitAsync(); return p.ExitCode; }
        return new(p.StandardInput.BaseStream, p.StandardOutput.BaseStream, p.StandardError.BaseStream, Done(),
            () => { try { p.Kill(true); } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ } });
    }

    internal async Task Greet(Codex.Line l)
    {
        var hello = await l.Ask("initialize", new()
        {
            ["protocolVersion"] = 1,
            ["clientCapabilities"] = new JsonObject { ["fs"] = new JsonObject { ["readTextFile"] = false, ["writeTextFile"] = false }, ["terminal"] = false },
            ["clientInfo"] = new JsonObject { ["name"] = "code-editor", ["title"] = "Code editor", ["version"] = typeof(AcpProgram).Assembly.GetName().Version?.ToString(3) ?? "1" },
        });
        var version = JsRegex.Get(@"^(\d+\.\d+(\.\d+)?)").Match(Claude.Of(hello?["agentInfo"], "version")) is { Success: true } m ? Version.Parse(m.Groups[1].Value) : new(0, 0);
        if (version < Oldest) throw new CodeSecException($"This {Name} is too old for CodeSec. Update it to {Oldest} or later.");
    }
}

/// <summary>
/// opencode or GitHub Copilot, working on the open project with its own sign-in. What it does without asking is to read in the project; the
/// rest it asks for, and the user answers here. In the mode "auto" CodeSec says yes by itself to edits in the project and to commands.
/// </summary>
/// <param name="onEvent">The events of Codex.cs: session, stream, text, state, tool, tool-done, plan, ask, ask-closed, result, usage.</param>
/// <param name="start">Starts it for a project's folder: the program, and the folder that a conversation is in. Null if it is missing.</param>
public sealed class Acp(AcpProgram program, Action<JsonObject> onEvent, Func<string, Task<(RemoteProcess Process, string Folder)?>> start) : IDisposable
{
    private const int MaxOutput = 20000, Around = 3;
    private static readonly TimeSpan Pause = TimeSpan.FromMilliseconds(60);
    private readonly SemaphoreSlim connecting = new(1, 1);
    private readonly ConcurrentDictionary<int, Action<JsonNode?>> pending = new();
    private readonly ConcurrentDictionary<string, JsonObject> calls = new(); // what is known of each
    private readonly ConcurrentDictionary<string, bool> shown = new(); // whether it is over
    private readonly HashSet<string> remembered = []; // what the user allowed for the conversation
    private Codex.Line? line;
    private string root = "", folder = "", mode = "ask";
    private string? thread, loaded;
    private bool loading;
    private JsonArray options = [];
    private JsonArray commands = [];
    private CancellationTokenSource? current;
    private readonly StringBuilder writing = new();
    private long last;
    private int asked;
    private (double In, double Out) tokens;
    private JsonNode? used;

    private string Name => program.Name;
    public bool Busy => current is not null;

    private async Task<Codex.Line> Connect(string project)
    {
        await connecting.WaitAsync();
        try
        {
            if (line is { Ended: false } now && root == project) return now;
            line?.End();
            line = null;
            var (process, at) = await start(project) ?? throw new CodeSecException(program.Missing);
            (root, folder, loaded) = (project, at, null);
            var l = line = new(process, Took, (which, _) => { if (which == line) CloseAsks(); }, Name, true);
            try { await program.Greet(l); } catch { l.End(); line = null; throw; }
            return l;
        }
        finally { connecting.Release(); }
    }

    private sealed class SignedOut() : CodeSecException("It is not signed in.");
    /// <summary>Opens the conversation, or a new one, in the program.</summary>
    private async Task<Codex.Line> Open(string project)
    {
        var l = await Connect(project);
        if (thread is not null && loaded == thread) return l;
        JsonObject In() => new() { ["cwd"] = folder, ["mcpServers"] = new JsonArray() };
        try
        {
            if (thread is { } earlier)
            {
                var again = In();
                again["sessionId"] = earlier;
                loading = true; // it tells all that was said once more
                try { options = (await l.Ask("session/load", again))?["configOptions"]?.DeepClone() as JsonArray ?? options; loaded = earlier; return l; }
                catch (Codex.Refused e) when (!NeedsAccount(e))
                {
                    if (thread == earlier) thread = null;
                    onEvent(new() { ["type"] = "tool", ["text"] = $"{Name} no longer has the earlier conversation, so this starts a new one." });
                }
                finally { loading = false; }
            }
            var s = await l.Ask("session/new", In());
            options = s?["configOptions"]?.DeepClone() as JsonArray ?? [];
            thread = loaded = Claude.Of(s, "sessionId");
            onEvent(new() { ["type"] = "session", ["id"] = thread });
            return l;
        }
        catch (Codex.Refused e) when (NeedsAccount(e)) { throw new SignedOut(); }
    }
    private static bool NeedsAccount(CodeSecException e) => e.Message.Contains("auth", StringComparison.OrdinalIgnoreCase) || e.Message.Contains("log in", StringComparison.OrdinalIgnoreCase);

    private JsonObject? Option(string category) => options.OfType<JsonObject>().FirstOrDefault(o => Claude.Of(o, "category") == category || Claude.Of(o, "id") == category);
    /// <summary>Whether it is signed in, and which models there are.</summary>
    public async Task<(bool Ready, JsonArray Models, string Usual)> Look(string project)
    {
        if (Busy) return (true, Models(), Claude.Of(Option("model"), "currentValue"));
        try { await Open(project); } catch (SignedOut) { return (false, [], ""); }
        return (true, Models(), Claude.Of(Option("model"), "currentValue"));
    }
    private JsonArray Models() => new([.. (Option("model")?["options"] as JsonArray ?? []).SelectMany(o => o?["options"] as JsonArray ?? [o?.DeepClone()]).Select(o => (JsonNode)new JsonObject { ["id"] = Claude.Of(o, "value"), ["name"] = Claude.Of(o, "name") })]);
    /// <summary>What it takes after a slash.</summary>
    public JsonArray Commands => new([.. commands.Select(c => (JsonNode)new JsonObject { ["name"] = Claude.Of(c, "name"), ["about"] = ClaudeCommands.Short(Claude.Of(c, "description")), ["hint"] = c?["input"] is JsonObject i ? Claude.Of(i, "hint") : "" })]);

    /* ---------------- The conversation ---------------- */

    public void Answer(int id, JsonNode? reply) { if (pending.TryGetValue(id, out var with)) with(reply); }
    public void Stop() { try { current?.Cancel(); } catch (ObjectDisposedException) { /* it has just ended */ } }
    /// <summary>Goes on with an earlier conversation, or with none.</summary>
    public void Resume(string? id) { Stop(); thread = string.IsNullOrEmpty(id) ? null : id; (tokens, used) = ((0, 0), null); lock (remembered) remembered.Clear(); ShowUsage(); }
    /// <summary>Ends the program. It starts again when it is needed.</summary>
    public void Dispose() { Stop(); var l = line; line = null; l?.End(); CloseAsks(); }

    /// <summary>Deletes a conversation where the program keeps it. False if it has no way to.</summary>
    public async Task<bool> Forget(string project, string id)
    {
        try { await (await Connect(project)).Ask("session/delete", new() { ["sessionId"] = id }); return true; }
        catch (Codex.Refused e) { return e.Message.Contains("not found", StringComparison.OrdinalIgnoreCase); }
        finally { if (loaded == id) loaded = null; }
    }

    /// <summary>Runs one turn, continuing the conversation. Whether it was stopped.</summary>
    /// <param name="how">ask, auto, or read; anything else is read.</param>
    /// <param name="attached">Parts of the message that go before the text.</param>
    public async Task<bool> Send(string project, string text, string? how, string model, JsonArray attached)
    {
        using var stop = new CancellationTokenSource();
        if (Interlocked.CompareExchange(ref current, stop, null) is not null) throw new CodeSecException($"{Name} is still working.");
        var began = Stopwatch.GetTimestamp();
        try
        {
            mode = how is "ask" or "auto" ? how : "read";
            calls.Clear(); shown.Clear(); writing.Clear();
            Codex.Line l;
            try { l = await Open(project); } catch (SignedOut) { throw new CodeSecException($"{Name} is not signed in."); }
            stop.Token.ThrowIfCancellationRequested();
            var mine = thread!;
            if (model != "" && Option("model") is { } o && Claude.Of(o, "currentValue") != model)
                options = (await l.Ask("session/set_config_option", new() { ["sessionId"] = mine, ["configId"] = Claude.Of(o, "id"), ["value"] = model }))?["configOptions"]?.DeepClone() as JsonArray ?? options;
            var prompt = new JsonArray();
            // A command has to be all there is.
            var command = text.StartsWith('/') && attached.Count == 0;
            var about = $"{(program.Apart ? $"The project is in the folder {project}, not in the current one: use full paths, and begin each command with a change to that folder." : "")}{(mode == "read" ? " For this message you may only read. Do not try to change files or run commands." : "")}".Trim();
            if (!command && about != "") prompt.Add((JsonNode)Said($"<editor_note>{about}</editor_note>"));
            foreach (var part in attached) prompt.Add(part!.DeepClone());
            if (text.Trim() != "") prompt.Add((JsonNode)Said(text));
            State("waiting");
            var turn = l.Ask("session/prompt", new() { ["sessionId"] = mine, ["prompt"] = prompt }, 24 * 3600);
            using var stopping = stop.Token.Register(() => _ = Interrupt(l, mine, turn));
            JsonNode? end;
            try { end = await turn; }
            catch (Codex.Refused e) when (!stop.IsCancellationRequested) { throw new CodeSecException(NeedsAccount(e) ? $"{Name} is not signed in." : $"{Name}: {e.Message}"); }
            Written(true);
            if (end?["usage"] is { } u) tokens = (tokens.In + (Usage.Any(u["inputTokens"]) ?? 0), tokens.Out + (Usage.Any(u["outputTokens"]) ?? 0));
            ShowUsage();
            if (stop.IsCancellationRequested) return true;
            if (Claude.Of(end, "stopReason") is ("refusal" or "max_tokens" or "max_turn_requests") and var why) throw new CodeSecException($"{Name} stopped: {why.Replace('_', ' ')}.");
            onEvent(new() { ["type"] = "result", ["ms"] = Stopwatch.GetElapsedTime(began).TotalMilliseconds });
            return false;
        }
        catch (Exception) when (stop.IsCancellationRequested) { return true; }
        finally
        {
            CloseAsks();
            Interlocked.CompareExchange(ref current, null, stop);
        }
    }
    public static JsonObject Said(string text) => new() { ["type"] = "text", ["text"] = text };

    private async Task Interrupt(Codex.Line l, string where, Task turn)
    {
        CloseAsks();
        l.Tell("session/cancel", new() { ["sessionId"] = where });
        if (await Task.WhenAny(turn, Task.Delay(5000)) != turn) l.End(); // so that nothing of it changes files after this
    }

    /* ---------------- What it tells ---------------- */

    private void State(string state) => onEvent(new() { ["type"] = "state", ["state"] = state });
    private void Written(bool finished)
    {
        if (writing.Length == 0) return;
        if (!finished && Stopwatch.GetElapsedTime(last) < Pause) return; // what is left out now is in the next, or in the finished text
        last = Stopwatch.GetTimestamp();
        var text = writing.ToString();
        if (finished) writing.Clear();
        if (text.Trim() != "") onEvent(new() { ["type"] = finished ? "text" : "stream", ["text"] = text });
    }

    private void Took(Codex.Line l, JsonObject m)
    {
        var (method, p) = (Claude.Of(m, "method"), m["params"] as JsonObject ?? []);
        if (m["id"] is { } id)
        {
            if (l != line || method != "session/request_permission") l.Refuse(id, "This is not supported here."); else Asked(l, id, p);
            return;
        }
        if (l != line || method != "session/update" || p["update"] is not JsonObject u) return;
        var (type, ours) = (Claude.Of(u, "sessionUpdate"), thread is null || Claude.Of(p, "sessionId") == thread);
        if (type == "available_commands_update") { if (ours) commands = u["availableCommands"]?.DeepClone() as JsonArray ?? []; return; }
        if (type == "config_option_update") { if (ours) options = u["configOptions"]?.DeepClone() as JsonArray ?? options; return; }
        if (type == "usage_update" && ours) { used = u.DeepClone(); ShowUsage(); return; }
        if (loading || current is not { IsCancellationRequested: false }) return;
        switch (type)
        {
            case "agent_message_chunk" when ours && Claude.Of(u["content"], "type") == "text":
                if (writing.Length == 0) State("writing");
                writing.Append(Claude.Of(u["content"], "text"));
                Written(false);
                break;
            case "agent_thought_chunk" when ours: Written(true); State("thinking"); break;
            case "plan" when ours:
                onEvent(new() { ["type"] = "plan", ["steps"] = new JsonArray([.. (u["entries"] as JsonArray ?? []).Select(s => (JsonNode)new JsonObject { ["text"] = Claude.Of(s, "content"), ["status"] = Claude.Of(s, "status").Replace("in_progress", "inProgress") })]) });
                break;
            case "tool_call" or "tool_call_update": if (ours) Written(true); Call(u); break;
        }
    }
    private void ShowUsage()
    {
        var cost = Usage.Any(used?["cost"]?["amount"]);
        onEvent(new()
        {
            ["type"] = "usage", ["limits"] = new JsonArray(), ["context"] = Usage.Context(Usage.Any(used?["used"]), Usage.Any(used?["size"])),
            ["tokens"] = tokens.In > 0 ? new JsonObject { ["in"] = tokens.In, ["out"] = tokens.Out } : null, ["costs"] = cost > 0 && Claude.Of(used!["cost"], "currency") == "USD" ? new JsonObject { ["conversation"] = cost } : null,
        });
    }

    /// <summary>Takes what is new about a call, and shows it once it says what it is about.</summary>
    private void Call(JsonObject u)
    {
        var id = Claude.Of(u, "toolCallId");
        var call = calls.GetOrAdd(id, _ => []);
        lock (call)
        {
            foreach (var (name, value) in u) if (value is not null && !(name == "rawInput" && value is JsonObject { Count: 0 })) call[name] = value.DeepClone();
            var status = Claude.Of(call, "status");
            var over = status is "completed" or "failed";
            if (status != "pending" || Edits(call).Count > 0 || Claude.Of(call["rawInput"], "command") != "") Show(id, call);
            if (!over || !shown.TryUpdate(id, true, false)) return;
            var text = string.Join('\n', (call["content"] as JsonArray ?? []).Where(c => Claude.Of(c, "type") == "content").Select(c => Claude.Of(c!["content"], "text")).Where(t => t != ""));
            if (text == "" && call["rawOutput"] is { } raw) text = Claude.Of(raw, "content") is { Length: > 0 } said ? said : Claude.Of(raw, "message");
            onEvent(new() { ["type"] = "tool-done", ["id"] = id, ["error"] = status == "failed", ["output"] = text.Length > MaxOutput ? $"{text.Slice(0, MaxOutput)}\n… ({text.Length - MaxOutput} more characters)" : text });
        }
    }
    private static List<JsonNode> Edits(JsonObject call) => [.. (call["content"] as JsonArray ?? []).Where(c => Claude.Of(c, "type") == "diff").Select(c => c!)];

    /// <summary>What a call does, in full, as this is also what the user approves.</summary>
    private JsonObject Describe(JsonObject call)
    {
        var (kind, input, edits) = (Claude.Of(call, "kind"), call["rawInput"], Edits(call));
        var file = edits.Count > 0 ? Claude.Of(edits[0], "path") : Claude.Of((call["locations"] as JsonArray)?.FirstOrDefault(), "path");
        var command = Claude.Of(input, "command");
        var e = new JsonObject { ["tool"] = kind switch { "edit" => edits.Count > 0 && edits.TrueForAll(d => d["oldText"] is null || Claude.Of(d, "oldText") == "") ? "Write" : "Edit", "delete" => "Delete", "read" => "Read", "search" => "Grep", "fetch" => "WebFetch", "execute" => "Bash", _ => "" } };
        if ((string)e["tool"]! == "") e["tool"] = Claude.Of(call, "name") is { Length: > 0 } n ? n : "Tool";
        var title = Claude.Of(call, "title");
        if (command != "") (e["what"], e["detail"]) = (command.Split('\n')[0].Slice(0, 300), command);
        else if (kind is "edit" or "delete" or "read" && file != "")
        {
            (e["path"], e["what"]) = (ClaudeLive.Inside(root, file), file);
            var lines = new JsonArray();
            foreach (var d in edits)
            {
                if (edits.Count > 1) lines.Add((JsonNode)$"@@ {Claude.Of(d, "path")}");
                foreach (var l in Near(ClaudeLive.Compare(d["oldText"] is null ? "" : Claude.Of(d, "oldText"), Claude.Of(d, "newText")))) lines.Add((JsonNode)l);
            }
            // Without the texts there may still be a diff; or else all that it says.
            if (lines.Count == 0 && kind == "edit" && Claude.Of(input, "diff") is { Length: > 0 } diff) 
            {
                var all = diff.Trim('\n').Split('\n');
                var one = all.Count(l => l.StartsWith("diff --git", StringComparison.Ordinal)) == 1; // then its head only repeats the path
                foreach (var l in one ? all.SkipWhile(l => !l.StartsWith("@@", StringComparison.Ordinal)).DefaultIfEmpty(diff) : all) lines.Add((JsonNode)l);
            }
            // opencode sends the difference only once it asks.
            if (lines.Count == 0 && kind == "edit" && (Claude.Of(input, "newString") is { Length: > 0 } || Claude.Of(input, "oldString") is { Length: > 0 }))
                foreach (var l in ClaudeLive.Compare(Claude.Of(input, "oldString"), Claude.Of(input, "newString"))) lines.Add(l!.DeepClone());
            if (lines.Count > 0) e["lines"] = lines;
            e["detail"] = lines.Count > 0 || kind == "read" ? "" : input?.ToJsonString(Report.Json) ?? "";
        }
        else (e["what"], e["detail"]) = (title.Split('\n')[0].Slice(0, 300), input is JsonObject { Count: > 0 } ? input.ToJsonString(Report.Json) : title);
        e["text"] = $"{(string)e["tool"]!} {((string?)e["path"] ?? (string)e["what"]!).Slice(0, 160)}".Trim();
        return e;
    }
    /// <summary>The changed lines with a few around them.</summary>
    private static IEnumerable<string> Near(JsonArray all)
    {
        var lines = all.Select(l => (string)l!).ToList();
        var keep = new bool[lines.Count];
        for (var i = 0; i < lines.Count; i++) if (lines[i][0] != ' ') for (var j = Math.Max(0, i - Around); j <= Math.Min(lines.Count - 1, i + Around); j++) keep[j] = true;
        for (var i = 0; i < lines.Count; i++) if (keep[i]) yield return lines[i]; else if (i == 0 || keep[i - 1]) yield return " …";
    }
    private void Show(string id, JsonObject call)
    {
        if (!shown.TryAdd(id, false)) return;
        var e = Describe(call);
        (e["type"], e["id"]) = ("tool", id);
        onEvent(e);
    }

    /* ---------------- What it asks ---------------- */

    private void CloseAsks() { foreach (var (_, with) in pending) with(null); }

    private bool InProject(JsonObject call) => (call["locations"] as JsonArray ?? []).Select(p => Claude.Of(p, "path")).Concat(Edits(call).Select(d => Claude.Of(d, "path"))).All(p => ClaudeLive.Inside(root, $"{p}/x") is not null);

    private void Asked(Codex.Line l, JsonNode id, JsonObject p)
    {
        var tool = p["toolCall"] as JsonObject ?? [];
        var choices = p["options"] as JsonArray ?? [];
        void Reply(bool yes)
        {
            // Never "always": they would keep that beyond this conversation.
            var chosen = choices.FirstOrDefault(o => Claude.Of(o, "kind") == (yes ? "allow_once" : "reject_once"));
            l.Reply(id, new JsonObject { ["outcome"] = chosen is null ? new JsonObject { ["outcome"] = "cancelled" } : new JsonObject { ["outcome"] = "selected", ["optionId"] = Claude.Of(chosen, "optionId") } });
        }
        if (loading || current is not { IsCancellationRequested: false }) { l.Reply(id, new JsonObject { ["outcome"] = new JsonObject { ["outcome"] = "cancelled" } }); return; }
        var call = Claude.Of(tool, "toolCallId");
        var known = calls.GetOrAdd(call, _ => []);
        JsonObject asks; // what is asked now counts, and not what was said about the call before
        lock (known)
        {
            asks = (JsonObject)known.DeepClone();
            foreach (var (name, value) in tool) if (value is not null) asks[name] = value.DeepClone();
            if (Edits(tool).Count == 0 && Claude.Of(tool["rawInput"], "diff") != "") asks.Remove("content");
            Show(call, asks);
        }
        var (kind, shownNow, inside) = (Claude.Of(asks, "kind"), Describe(asks), InProject(asks));
        if (mode == "read" && kind is not ("read" or "search" or "fetch")) { Reply(false); return; }
        var similar = kind switch { "edit" when inside => "edit", "execute" when Claude.Of(asks["rawInput"], "command") is { Length: > 0 } c => $"run {c}", _ => "" };
        bool before;
        lock (remembered) before = similar != "" && remembered.Contains(similar);
        var usual = kind is "edit" or "delete" or "move" or "read" or "search" or "fetch" or "execute";
        if (before || (mode == "auto" && inside && usual)) { Reply(true); return; }

        var n = Interlocked.Increment(ref asked);
        pending[n] = reply =>
        {
            if (!pending.TryRemove(n, out _)) return;
            onEvent(new() { ["type"] = "ask-closed", ["id"] = n });
            var decision = (reply as JsonObject)?["decision"] is JsonValue v && v.TryGetValue<string>(out var d) ? d : "";
            if (decision == "session" && similar != "") lock (remembered) remembered.Add(similar);
            Reply(decision is "allow" or "session");
        };
        var lines = shownNow["lines"] as JsonArray;
        (shownNow["type"], shownNow["id"], shownNow["call"], shownNow["show"], shownNow["canRemember"]) = ("ask", n, call, true, similar != "");
        shownNow["reason"] = inside ? "" : "this is outside the project";
        if (lines is not null) shownNow["detail"] = string.Join('\n', lines.Select(x => (string)x!));
        else if ((string?)shownNow["detail"] == "") shownNow["detail"] = (string?)shownNow["what"];
        onEvent(shownNow);
        if (current is not { IsCancellationRequested: false }) CloseAsks(); // nobody is there to answer
    }
}
