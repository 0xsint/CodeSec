using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Ai;
using CodeSec.Core.Engine;
using CodeSec.Core.Remote;
using CodeSec.Core.Share;

namespace CodeSec.Core.Project;

/// <summary>
/// Codex, Claude Code, opencode and Copilot, for the guests of a share. If the project is on a server, the guests are connected to that, but these still run on the user's own
/// computer: so the sign-in never leaves it, and the user is asked there. The agent on the server passes on what guests write, over the
/// connection that is there anyway, and runs a command that the user allowed, since that is where the project is.
/// </summary>
public sealed partial class Backend
{
    /* ---- For the guests of a share ---- */
    private Dictionary<string, GuestTalks> guestAis = [];
    private static int guestCommands; // counts them, for all
    private void RestGuestAis() { foreach (var ai in guestAis.Values) ai.Rest(); }
    /// <summary>All guests wait in one line. It costs the user something, so there is a limit for all of them together.</summary>
    private sealed class GuestTalks : IGuestAi
    {
        private const int MaxWaiting = 10, MaxAnHour = 60;
        private readonly Backend b;
        private readonly string who, name; // as in the settings, and for people
        private readonly IGuestProgram program;
        private readonly SemaphoreSlim line = new(1);
        private readonly Queue<long> asked = new();
        private int waiting;
        private bool ready;
        private Task? looking;
        public GuestTalks(Backend b, string who, string name, Func<Action<string>, IGuestProgram> make)
        {
            (this.b, this.who, this.name) = (b, who, name);
            program = make(error =>
            {
                if (error == "") ready = true;
                b.GuestAiChanged();
                b.window.Send($"{who}-guests", State(true, ready, error));
            });
        }
        /// <summary>For the Cloud tab.</summary>
        public object State(bool on, bool ready, string error) => program is GuestClaude c ? new { on, ready, error, spent = Math.Round(c.Spent, 2), limit = b.GuestLimit } : new { on, ready, error };
        private bool On => !b.server && !b.settings.NoAi && b.ChatOn(ChatOf(who)) && b.settings.On(who, "guests");
        public bool Enabled { get { if (!On) return false; if (!ready) looking ??= Task.Run(async () => { try { if (await Look()) b.GuestAiChanged(); } catch (CodeSecException) { /* it stays off; the Cloud tab says why */ } }); return ready; } }
        /// <summary>Whether it may ask the host to run something.</summary>
        private bool Commands => b.settings.On(who, "guestCommands");
        public async Task<bool> Look() => ready = await program.Ready();
        public Task<string?> SignIn() => program.SignIn();
        /// <summary>Nobody needs it now.</summary>
        public void Rest() { program.Dispose(); looking = null; }

        public Task<string> Ask(GuestAsker by, string session, string text, (string Name, string Text)? file, Action<string, string> tell, CancellationToken stop) => Ask(by, session, text, file, tell, stop, null);
        /// <param name="far">Where the project is, if not on this computer.</param>
        public async Task<string> Ask(GuestAsker by, string session, string text, (string Name, string Text)? file, Action<string, string> tell, CancellationToken stop, Elsewhere? far)
        {
            lock (asked)
            {
                while (asked.TryPeek(out var first) && Environment.TickCount64 - first > 3_600_000) asked.Dequeue();
                if (asked.Count >= MaxAnHour) throw new GuestAiException($"Guests have asked {name} as much as they can for now. Try again later.");
                asked.Enqueue(Environment.TickCount64);
            }
            if (Interlocked.Increment(ref waiting) > MaxWaiting) { Interlocked.Decrement(ref waiting); throw new GuestAiException($"{name} has too many questions waiting. Try again in a moment."); }
            try
            {
                if (line.CurrentCount == 0) tell("state", "waiting");
                await line.WaitAsync(stop);
                try { tell("state", "thinking"); return await program.Ask(session, text, file, said => tell("text", said), Commands && by.MayEdit() ? (command, over) => Run(by, command, tell, far, over) : null, far is null && OperatingSystem.IsWindows(), stop); }
                finally { line.Release(); }
            }
            finally { Interlocked.Decrement(ref waiting); }
        }
        public void Forget(string session) => program.Forget(session);

        private const int MaxCommand = 4000, AnswerSeconds = 180;
        private readonly ConcurrentDictionary<int, TaskCompletionSource<bool>> open = [];
        /// <summary>The host's answer about a command.</summary>
        public void Answer(int id, bool yes) { if (open.TryRemove(id, out var a)) a.TrySetResult(yes); }
        /// <summary>Shows a command to the host and, only after a yes, runs that very text.</summary>
        private async Task<(bool Ran, string Text)> Run(GuestAsker by, string command, Action<string, string> tell, Elsewhere? far, CancellationToken over)
        {
            // What the host reads has to be what runs: nothing that hides, or turns around, a part of it.
            if (command.Length is 0 or > MaxCommand || command.Any(c => c is not ('\n' or '\t' or '\r') && char.GetUnicodeCategory(c) is System.Globalization.UnicodeCategory.Control or System.Globalization.UnicodeCategory.Format or System.Globalization.UnicodeCategory.LineSeparator or System.Globalization.UnicodeCategory.ParagraphSeparator))
                return (false, $"A command has to be plain text of at most {MaxCommand} characters.");
            if ((far?.Folder ?? b.sharing?.Root) is not { } root) return (false, "The project is no longer shared.");
            bool Allowed() => On && Commands && by.MayEdit() && (far?.Still() ?? b.sharing?.Root == root);
            var (id, answer) = (Interlocked.Increment(ref guestCommands), new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously));
            open[id] = answer;
            bool yes;
            try
            {
                tell("state", "asking");
                b.window.Send($"{who}-guests-ask", new { id, name = by.Name, command, folder = root, server = far?.Server });
                yes = await answer.Task.WaitAsync(TimeSpan.FromSeconds(AnswerSeconds), over);
            }
            catch (TimeoutException) { yes = false; }
            finally { open.TryRemove(id, out var _); b.window.Send($"{who}-guests-ask", new { id, gone = true }); }
            if (!yes || !Allowed()) { tell("note", $"The host did not let {name} run: {command}"); tell("state", "thinking"); return (false, "The host said no. Do not ask for another command now."); }
            over.ThrowIfCancellationRequested();
            tell("note", $"{name} runs: {command}");
            tell("state", "running");
            var done = far is null ? (Ran: true, Text: await RunAllowed(b.ShellName, command, root, over)) : await far.Run(command, over);
            tell("state", "thinking");
            return done;
        }
    }

    /// <summary>Dollars a month that Claude Code may cost for guests.</summary>
    private double GuestLimit => settings.Now["claude"]?["guestLimit"] is JsonValue v && v.TryGetValue<double>(out var usd) && usd is >= 1 and <= 1000 ? usd : 5;
    private void GuestAis()
    {
        guestAis = new()
        {
            ["codex"] = new(this, "codex", "Codex", onAccount => new GuestCodex(Path.Combine(window.Data, "codex-guests"), profile => CodexProgram() is var (file, before) ? Codex.Here(file, before, profile) : null, () => settings.Text("codex", "model"), () => settings.On("codex", "guestCommands"), onAccount)),
            ["claude"] = new(this, "claude", "Claude Code", onAccount => new GuestClaude(Path.Combine(window.Data, "claude-guests"), ClaudeProgram, () => settings.Text("claude", "model"), () => GuestLimit, onAccount)),
        };
        foreach (var p in AcpProgram.All)
        {
            var id = p.Id;
            guestAis[id] = new(this, id, p.Name, _ => new GuestAcp(p, Path.Combine(window.Data, $"{id}-guests"), () => AcpProgramHere(p), () => new(settings.Text(id, "guestAddress").Trim(), settings.Text(id, "guestModel").Trim(), vault.Read(GuestKey(id)))));
            Ai(id, $"{id}-guests-model", async a =>
            {
                var (address, model, key) = (S(a[0]).Trim(), S(a[1]).Trim(), (string?)a.ElementAtOrDefault(2));
                // A key belongs to the address it was given for.
                if (key is not null || address != settings.Text(id, "guestAddress")) vault.Write(GuestKey(id), string.IsNullOrWhiteSpace(key) ? null : key.Trim());
                settings.Set(id, "guestAddress", address);
                settings.Set(id, "guestModel", model);
                var ai = guestAis[id];
                ai.Rest();
                if (!settings.On(id, "guests")) return ai.State(false, false, "");
                try { return ai.State(true, await ai.Look(), ""); } catch (CodeSecException e) { return ai.State(true, false, e.Message); } finally { GuestAiChanged(); }
            });
        }
        foreach (var (who, ai) in guestAis) GuestAiRequests(who, ai);
        Ai("claude-guests-limit", async a =>
        {
            if (a[0] is not JsonValue v || !v.TryGetValue<double>(out var usd) || usd is not (>= 1 and <= 1000)) throw new CodeSecException("The limit has to be between 1 and 1000 dollars.");
            settings.Set("claude", "guestLimit", Math.Round(usd, 2));
            await Task.CompletedTask;
            return GuestLimit;
        });
    }
    private static string GuestKey(string who) => $"{who}-guests-key";
    private static readonly Dictionary<string, string> GuestAiNames = new() { ["codex"] = "Codex", ["claude"] = "Claude Code", ["opencode"] = "opencode", ["copilot"] = "GitHub Copilot" };
    private void GuestAiRequests(string who, GuestTalks ai)
    {
        var (codex, name, acp) = (who == "codex", GuestAiNames[who], AcpProgram.All.FirstOrDefault(p => p.Id == who));
        On($"{who}-guests-state", async _ =>
        {
            if (!settings.On(who, "guests") || settings.NoAi || !ChatOn(ChatOf(who))) return ai.State(false, false, "");
            try { return ai.State(true, await ai.Look(), ""); } catch (CodeSecException e) { return ai.State(true, false, e.Message); }
        });
        Do($"{who}-guests-answer", a => ai.Answer((int?)a[0] ?? 0, a[1]?.GetValueKind() == JsonValueKind.True));
        Ai($"{who}-guests-commands", async a =>
        {
            var on = a[0]?.GetValueKind() == JsonValueKind.True;
            if (on == settings.On(who, "guestCommands")) return on;
            if (on && !window.Ask($"Let {name} ask to run commands for guests?", $"Guests who can edit may then have {name} look at, change, build or test the project with commands on this computer, or on the server if the project is on one.\n\nYou see every command first, and it only runs if you click \"run it\". Read it before you do: a command can do anything that you can do there, also outside the project, and what it prints goes to the guest and to {(acp is not null ? "the company whose model answers" : codex ? "OpenAI" : "Anthropic")}. Files such as .env are not kept secret from a command.", "Let it ask")) return false;
            settings.Set(who, "guestCommands", on);
            ai.Rest(); // it starts again with the tool, or without
            await Task.CompletedTask;
            return on;
        });
        Ai($"{who}-guests", async a =>
        {
            if (a[0]?.GetValueKind() != JsonValueKind.True)
            {
                settings.Set(who, "guests", false);
                GuestAiChanged();
                ai.Rest();
                return ai.State(false, false, "");
            }
            NeedChat(ChatOf(who));
            if (acp is not null && AcpProgramHere(acp) is null) throw new CodeSecException(acp.Missing);
            if (acp is null && (codex ? CodexProgram() : ClaudeProgram()) is null) throw new CodeSecException(codex ? Codex.Missing : "The Claude Code program is missing. Reinstall CodeSec, or install the Claude Code extension for VS Code.");
            if (!settings.On(who, "guests"))
            {
                if (!window.Ask($"Let guests chat with {name}?", acp is not null
                    ? $"What guests write, and the file they have open if they send it along, goes to the model that you name next: up to 60 messages an hour, for all guests together. {(who == "copilot" ? "Your GitHub sign-in is not used, as GitHub lets a login be used by one person only." : "Your own sign-ins in opencode are not used. Without an address it uses a free model of opencode's list, which may learn from what is sent.")} With a paid model, you pay for what guests ask, so set a limit there.\n\n{name} can only talk there. It cannot open, change or run anything on this computer, unless you turn on commands below that."
                    : codex
                    ? "What guests write, and the file they have open if they send it along, goes to OpenAI. It counts towards your ChatGPT plan: up to 60 messages an hour, for all guests together.\n\nCodex can only talk there. It cannot open, change or run anything on this computer, unless you turn on commands below that. It is kept apart from your own Codex, so you sign in once more for it."
                    : $"What guests write, and the file they have open if they send it along, goes to Anthropic. It is billed by use to the Claude Console account that you sign in with next. Your Claude plan is not used: Anthropic does not allow that for other people.\n\nCodeSec stops at about ${GuestLimit:0.##} a month, for all guests together, which you can change. That goes by Claude Code's own estimate, so set a limit in the Console too.\n\nClaude Code can only talk there. It cannot open, change or run anything on this computer, unless you also let it ask you to run commands.", "Let them")) return ai.State(false, false, "");
                settings.Set(who, "guests", true);
            }
            bool ready;
            try { ready = await ai.Look(); } catch (CodeSecException e) when (acp is not null) { return ai.State(true, false, e.Message); } // a model may have to be named first
            if (!ready && await ai.SignIn() is { } page) window.Open(page);
            GuestAiChanged();
            return ai.State(true, ready, "");
        });
    }

    private const int CommandSeconds = 120, MaxOutput = 30_000;
    /// <summary>Runs a command that the host has allowed, and says what came of it. Throws if it was stopped.</summary>
    private static async Task<string> RunAllowed(string shell, string command, string root, CancellationToken over)
    {
        over.ThrowIfCancellationRequested();
        var child = Shell.Run(shell, command, root);
        using var ending = over.Register(child.Stop);
        var late = await Task.WhenAny(child.Done, Task.Delay(CommandSeconds * 1000, CancellationToken.None)) != child.Done;
        if (late) child.Stop();
        var r = await child.Done;
        over.ThrowIfCancellationRequested();
        static string Short(string text) => text.Length <= MaxOutput ? text : $"{text[..(MaxOutput / 2)]}\n[… {text.Length - MaxOutput} characters left out …]\n{text[^(MaxOutput / 2)..]}";
        return $"exit code: {(late ? $"stopped after {CommandSeconds} seconds" : r.Code?.ToString() ?? "none")}\n--- stdout ---\n{Short(r.Stdout)}\n--- stderr ---\n{Short(r.Stderr)}";
    }
    private string ShellName => settings.Text("agent", "shell") is { Length: > 0 } s ? s : "powershell";

    /* ---- On the server ---- */
    private sealed class FarAi(Backend b, string who, string name) : IGuestAi
    {
        private sealed record One(GuestAsker By, Action<string, string> Tell, TaskCompletionSource<string> Done, CancellationToken Over);
        private readonly ConcurrentDictionary<int, One> asks = [];
        /// <summary>Whether the user's computer says that it is there.</summary>
        public bool There { get; set; }
        public bool Enabled => There && !b.settings.NoAi;

        public async Task<string> Ask(GuestAsker by, string session, string text, (string Name, string Text)? file, Action<string, string> tell, CancellationToken stop)
        {
            using var over = CancellationTokenSource.CreateLinkedTokenSource(stop); // a command does not outlive the answer it is for
            var id = Interlocked.Increment(ref guestCommands);
            var one = asks[id] = new(by, tell, new(TaskCreationOptions.RunContinuationsAsynchronously), over.Token);
            try
            {
                b.window.Send("ai-far", new { who, ask = id, name = by.Name, mayEdit = by.MayEdit(), session, text, fileName = file?.Name, file = file?.Text });
                return await one.Done.Task.WaitAsync(stop);
            }
            finally
            {
                asks.TryRemove(id, out _);
                over.Cancel();
                if (stop.IsCancellationRequested) b.window.Send("ai-far", new { who, stop = id });
            }
        }
        public void Forget(string session) => b.window.Send("ai-far", new { who, forget = session });

        public void Tell(int id, string kind, string text) { if (kind is "text" or "state" or "note" && asks.TryGetValue(id, out var one)) one.Tell(kind, text); }
        /// <param name="error">What the guest may read about what went wrong; "" if nothing of it; null if it went well.</param>
        public void End(int id, string text, string? error)
        {
            if (!asks.TryGetValue(id, out var one)) return;
            if (error is null) one.Done.TrySetResult(text); else one.Done.TrySetException(error == "" ? new CodeSecException($"{name} could not answer.") : new GuestAiException(error));
        }
        /// <summary>The user has seen this command and said yes. The guest may have lost the right to edit since.</summary>
        public async Task<object> Run(int id, string command)
        {
            if (!Enabled || !asks.TryGetValue(id, out var one) || !one.By.MayEdit() || b.sharing?.Root is not { } root) return new { ran = false, text = "It is no longer allowed." };
            return new { ran = true, text = await RunAllowed(b.ShellName, command, root, one.Over) };
        }
    }
    private Dictionary<string, FarAi>? farAis;
    private void ServeFarAis()
    {
        farAis = GuestAiNames.ToDictionary(n => n.Key, n => new FarAi(this, n.Key, n.Value));
        Do("ai-far-on", a =>
        {
            var (far, on) = (farAis[S(a[0])], a[1]?.GetValueKind() == JsonValueKind.True);
            if (far.There != on) { far.There = on; sharing?.Server?.AiChanged(); }
        });
        Do("ai-far-tell", a => farAis[S(a[0])].Tell((int)a[1]!, S(a[2]), S(a[3])));
        Do("ai-far-done", a => farAis[S(a[0])].End((int)a[1]!, S(a[2]), (string?)a[3]));
        On("ai-far-run", async a => await farAis[S(a[0])].Run((int)a[1]!, S(a[2])));
    }
    private IGuestAi GuestAi(string who) => farAis?[who] ?? (IGuestAi)guestAis[who];

    /* ---- On the user's computer ---- */
    /// <summary>Where a guest's command runs, if not here.</summary>
    private sealed record Elsewhere(string Server, string Folder, Func<bool> Still, Func<string, CancellationToken, Task<(bool Ran, string Text)>> Run);
    private const int MaxFar = 50;
    private readonly ConcurrentDictionary<int, CancellationTokenSource> farAsks = [];
    private bool SharedFrom(RemoteProject r) => remote == r && sharing is { Way: not null };

    /// <summary>Tells the guests, wherever they are connected, which of them are there.</summary>
    private void GuestAiChanged()
    {
        sharing?.Server?.AiChanged();
        if (remote is { } r && SharedFrom(r)) _ = TellFar(r);
    }
    private async Task TellFar(RemoteProject r)
    {
        try { foreach (var (who, ai) in guestAis) await r.Invoke("ai-far-on", who, ai.Enabled); } catch (CodeSecException) { /* the connection ended, and the share with it */ }
    }
    private void EndFar() { foreach (var (id, _) in farAsks) StopFar(id); }
    private void StopFar(int id) { if (farAsks.TryGetValue(id, out var c)) try { c.Cancel(); } catch (ObjectDisposedException) { /* it has just ended */ } }

    /// <summary>What the agent passes on. It is not trusted: it gets no more than a guest does here.</summary>
    private void FromFar(RemoteProject r, JsonNode? m)
    {
        static int? Number(JsonNode? n) => n is JsonValue v && v.TryGetValue<int>(out var i) ? i : null;
        if (Number(m?["stop"]) is { } stopped) StopFar(stopped);
        else if (m?["who"] is not JsonValue w || !w.TryGetValue<string>(out var who) || !guestAis.TryGetValue(who, out var ai)) return;
        else if (m["forget"] is JsonValue f && f.TryGetValue<string>(out var session)) ai.Forget($"{r.Id} {session}");
        else if (Number(m["ask"]) is { } id) _ = Task.Run(() => AnswerFar(r, who, ai, id, m));
    }
    private async Task AnswerFar(RemoteProject r, string who, GuestTalks ai, int id, JsonNode m)
    {
        static string Text(JsonNode? n, int most) => n is JsonValue v && v.TryGetValue<string>(out var s) ? Vix.Context.Cut(s, most) : "";
        using var stop = new CancellationTokenSource();
        if (!farAsks.TryAdd(id, stop)) return;
        var news = new News(async (kind, text) => { if (SharedFrom(r)) await r.Invoke("ai-far-tell", who, id, kind, text); });
        var (said, error) = ("", (string?)null);
        try
        {
            if (!SharedFrom(r) || !ai.Enabled) throw new GuestAiException("It is not available here.");
            if (farAsks.Count > MaxFar) throw new GuestAiException("There are too many questions waiting. Try again in a moment.");
            var mayEdit = m["mayEdit"]?.GetValueKind() == JsonValueKind.True;
            var file = m["file"] is JsonValue ? (Text(m["fileName"], 300), Text(m["file"], (int)Files.MaxBytes)) : ((string, string)?)null;
            async Task<(bool, string)> Run(string command, CancellationToken over)
            {
                var done = await r.Invoke("ai-far-run", who, id, command).WaitAsync(over);
                return (done?["ran"]?.GetValueKind() == JsonValueKind.True, Text(done?["text"], 3 * MaxOutput));
            }
            said = await ai.Ask(new(Text(m["name"], 60), () => mayEdit), $"{r.Id} {Text(m["session"], 100)}", Text(m["text"], 4000), file, news.Add, stop.Token, new(r.Id, r.Root, () => SharedFrom(r), Run));
        }
        catch (GuestAiException e) { error = e.Message; }
        catch (Exception) { error = ""; } // the guest only learns that it went wrong
        finally { farAsks.TryRemove(id, out _); }
        await news.Sent();
        if (SharedFrom(r)) try { await r.Invoke("ai-far-done", who, id, said, error); } catch (CodeSecException) { /* the connection ended */ }
    }
    /// <summary>Sends what happens in order, one after the other. A text that a longer one has replaced meanwhile is left out.</summary>
    private sealed class News(Func<string, string, Task> send)
    {
        private readonly List<(string Kind, string Text)> waiting = [];
        private Task going = Task.CompletedTask;
        public void Add(string kind, string text)
        {
            lock (waiting)
            {
                if (kind == "text" && waiting is [.., { Kind: "text" }]) waiting[^1] = (kind, text); else waiting.Add((kind, text));
                if (going.IsCompleted) going = Task.Run(Send);
            }
        }
        private async Task Send()
        {
            while (true)
            {
                (string Kind, string Text) next;
                lock (waiting) { if (waiting.Count == 0) { going = Task.CompletedTask; return; } next = waiting[0]; waiting.RemoveAt(0); }
                try { await send(next.Kind, next.Text); } catch (CodeSecException) { /* the connection ended */ }
            }
        }
        public Task Sent() { lock (waiting) return going; }
    }
}
