using System.Collections.Concurrent;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Ai;
using CodeSec.Core.Engine;
using CodeSec.Core.Remote;
using CodeSec.Core.Share;

namespace CodeSec.Core.Project;

/// <summary>Codex, in the chat screen of the C# version (CodeSec.App/look/codex.js).</summary>
public sealed partial class Backend
{
    private Codex codex = null!;
    private ClaudeMemory codexConversations = null!; // the same record as for Claude's panel: an id, and what was shown
    private string? codexProject;
    private RemoteProject? codexOn; // where it runs; null for this computer

    private async Task<RemoteProcess?> StartCodex() => remote is { } on ? await on.StartCodex() : CodexProgram() is var (file, before) ? Codex.Here(file, before) : null;
    private async Task<bool> HasCodex() => remote is { } on ? await on.HasCodex() : CodexProgram() is not null;

    private static (string, string[])? CodexProgram() => Environment.GetEnvironmentVariable("CODESEC_CODEX") is { Length: > 0 } other
        ? (other.EndsWith(".js", StringComparison.Ordinal) ? ("node", [other]) : (other, [])) : Codex.Find() is { } file ? (file, []) : null; // another program is only for tests

    private void CodexOpened(string project)
    {
        codexProject = project;
        if (codexOn != remote) { codex.Dispose(); codexOn = remote; } // another one takes its place when it is needed
        var kept = codexConversations.Get(project);
        codex.Resume(kept.Panel);
        window.Send("codex-gui", new { type = "reset", log = kept.Log.OfType<JsonObject>().Select(ForWindow) });
    }

    /* ---- For the guests of a share ---- */
    private GuestTalks guestCodex = null!;
    /// <summary>All guests wait in one line. They use up the user's plan, so there is a limit for all of them together.</summary>
    private sealed class GuestTalks : IGuestAi
    {
        private const int MaxWaiting = 10, MaxAnHour = 60;
        private readonly Backend b;
        private readonly GuestCodex codex;
        private readonly SemaphoreSlim line = new(1);
        private readonly Queue<long> asked = new();
        private int waiting;
        private bool ready;
        private Task? looking;
        public GuestTalks(Backend b)
        {
            this.b = b;
            codex = new(Path.Combine(b.window.Data, "codex-guests"), profile => CodexProgram() is var (file, before) ? Codex.Here(file, before, profile) : null, () => b.settings.Text("codex", "model"), () => Commands, error =>
            {
                if (error == "") ready = true;
                b.sharing?.Server?.AiChanged();
                b.window.Send("codex-guests", new { on = true, ready, error });
            });
        }
        private bool On => !b.server && !b.settings.NoAi && b.settings.On("codex", "guests");
        public bool Enabled { get { if (!On) return false; if (!ready) looking ??= Task.Run(async () => { try { if (await Look()) b.sharing?.Server?.AiChanged(); } catch (CodeSecException) { /* it stays off; the Cloud tab says why */ } }); return ready; } }
        /// <summary>Whether it may ask the host to run something.</summary>
        private bool Commands => b.settings.On("codex", "guestCommands");
        public async Task<bool> Look() => ready = await codex.Ready();
        public Task<string> SignIn() => codex.SignIn();
        /// <summary>Nobody needs it now.</summary>
        public void Rest() { codex.Dispose(); looking = null; }

        public async Task<string> Ask(GuestAsker by, string session, string text, (string Name, string Text)? file, Action<string, string> tell, CancellationToken stop)
        {
            lock (asked)
            {
                while (asked.TryPeek(out var first) && Environment.TickCount64 - first > 3_600_000) asked.Dequeue();
                if (asked.Count >= MaxAnHour) throw new GuestAiException("Guests have asked Codex as much as they can for now. Try again later.");
                asked.Enqueue(Environment.TickCount64);
            }
            if (Interlocked.Increment(ref waiting) > MaxWaiting) { Interlocked.Decrement(ref waiting); throw new GuestAiException("Codex has too many questions waiting. Try again in a moment."); }
            try
            {
                if (line.CurrentCount == 0) tell("state", "waiting");
                await line.WaitAsync(stop);
                try { tell("state", "thinking"); return await codex.Ask(session, text, file, said => tell("text", said), Commands && by.MayEdit() ? (command, over) => Run(by, command, tell, over) : null, stop); }
                finally { line.Release(); }
            }
            finally { Interlocked.Decrement(ref waiting); }
        }
        public void Forget(string session) => codex.Forget(session);

        private const int MaxCommand = 4000, MaxOutput = 30_000, AnswerSeconds = 180, RunSeconds = 120;
        private readonly ConcurrentDictionary<int, TaskCompletionSource<bool>> open = [];
        private int count;
        /// <summary>The host's answer about a command.</summary>
        public void Answer(int id, bool yes) { if (open.TryRemove(id, out var a)) a.TrySetResult(yes); }
        /// <summary>Shows a command to the host and, only after a yes, runs that very text.</summary>
        private async Task<(bool Ran, string Text)> Run(GuestAsker by, string command, Action<string, string> tell, CancellationToken over)
        {
            // What the host reads has to be what runs: nothing that hides, or turns around, a part of it.
            if (command.Length is 0 or > MaxCommand || command.Any(c => c is not ('\n' or '\t' or '\r') && char.GetUnicodeCategory(c) is System.Globalization.UnicodeCategory.Control or System.Globalization.UnicodeCategory.Format or System.Globalization.UnicodeCategory.LineSeparator or System.Globalization.UnicodeCategory.ParagraphSeparator))
                return (false, $"A command has to be plain text of at most {MaxCommand} characters.");
            if (b.sharing?.Root is not { } root) return (false, "The project is no longer shared.");
            bool Allowed() => On && Commands && by.MayEdit() && b.sharing?.Root == root;
            var (id, answer) = (Interlocked.Increment(ref count), new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously));
            open[id] = answer;
            bool yes;
            try
            {
                tell("state", "asking");
                b.window.Send("codex-guests-ask", new { id, name = by.Name, command, folder = root });
                yes = await answer.Task.WaitAsync(TimeSpan.FromSeconds(AnswerSeconds), over);
            }
            catch (TimeoutException) { yes = false; }
            finally { open.TryRemove(id, out var _); b.window.Send("codex-guests-ask", new { id, gone = true }); }
            if (!yes || !Allowed()) { tell("note", $"The host did not let Codex run: {command}"); tell("state", "thinking"); return (false, "The host said no. Do not ask for another command now."); }
            over.ThrowIfCancellationRequested();
            tell("note", $"Codex runs: {command}");
            tell("state", "running");
            var child = Shell.Run(b.settings.Text("agent", "shell") is { Length: > 0 } s ? s : "powershell", command, root);
            using var ending = over.Register(child.Stop);
            var late = await Task.WhenAny(child.Done, Task.Delay(RunSeconds * 1000, CancellationToken.None)) != child.Done;
            if (late) child.Stop();
            var r = await child.Done;
            over.ThrowIfCancellationRequested();
            tell("state", "thinking");
            static string Short(string text) => text.Length <= MaxOutput ? text : $"{text[..(MaxOutput / 2)]}\n[… {text.Length - MaxOutput} characters left out …]\n{text[^(MaxOutput / 2)..]}";
            return (true, $"exit code: {(late ? $"stopped after {RunSeconds} seconds" : r.Code?.ToString() ?? "none")}\n--- stdout ---\n{Short(r.Stdout)}\n--- stderr ---\n{Short(r.Stderr)}");
        }
    }

    private void Codexes()
    {
        guestCodex = new(this);
        On("codex-guests-state", async _ =>
        {
            if (!settings.On("codex", "guests") || settings.NoAi) return new { on = false, ready = false, error = "" };
            try { return new { on = true, ready = await guestCodex.Look(), error = "" }; } catch (CodeSecException e) { return new { on = true, ready = false, error = e.Message }; }
        });
        Do("codex-guests-answer", a => guestCodex.Answer((int?)a[0] ?? 0, a[1]?.GetValueKind() == JsonValueKind.True));
        Ai("codex-guests-commands", async a =>
        {
            var on = a[0]?.GetValueKind() == JsonValueKind.True;
            if (on == settings.On("codex", "guestCommands")) return on;
            if (on && !window.Ask("Let Codex ask to run commands for guests?", "Guests who can edit may then have Codex look at, change, build or test the project with commands on this computer.\n\nYou see every command first, and it only runs if you click \"run it\". Read it before you do: a command can do anything that you can do here, also outside the project, and what it prints goes to the guest and to OpenAI. Files such as .env are not kept secret from a command.", "Let it ask")) return false;
            settings.Set("codex", "guestCommands", on);
            guestCodex.Rest(); // it starts again with the tool, or without
            await Task.CompletedTask;
            return on;
        });
        Ai("codex-guests", async a =>
        {
            if (a[0]?.GetValueKind() != JsonValueKind.True)
            {
                settings.Set("codex", "guests", false);
                sharing?.Server?.AiChanged();
                guestCodex.Rest();
                return new { on = false, ready = false, error = "" };
            }
            if (CodexProgram() is null) throw new CodeSecException(Codex.Missing);
            if (!settings.On("codex", "guests"))
            {
                if (!window.Ask("Let guests chat with Codex?", "What guests write, and the file they have open if they send it along, goes to OpenAI. It counts towards your ChatGPT plan: up to 60 messages an hour, for all guests together.\n\nCodex can only talk there. It cannot open, change or run anything on this computer, unless you turn on commands below that. It is kept apart from your own Codex, so you sign in once more for it.", "Let them")) return new { on = false, ready = false, error = "" };
                settings.Set("codex", "guests", true);
            }
            var ready = await guestCodex.Look();
            if (!ready) window.Open(await guestCodex.SignIn());
            sharing?.Server?.AiChanged();
            return new { on = true, ready, error = "" };
        });
        codexConversations = new(Path.Combine(window.Data, "codex-memory"));
        codex = new(e =>
        {
            if (codexProject is not { } project) return;
            var type = (string?)e["type"];
            if (type == "session") { codexConversations.Update(project, k => k with { Panel = (string?)e["id"] }); return; }
            if (type is "text" or "tool") codexConversations.Add(project, type, S(e["text"]));
            window.Send("codex-gui", ForWindow(e));
        }, StartCodex);

        Ai("codex-state", async _ =>
        {
            var on = remote;
            if (!await HasCodex()) return new { missing = true, server = on?.Id };
            var (ready, account, models) = await codex.State();
            return new { ready, account, models, server = on?.Id, model = settings.Text("codex", "model") };
        });
        Ai("codex-sign-in", async a =>
        {
            var on = remote;
            if (!await HasCodex()) { window.Open("https://developers.openai.com/codex/cli"); return null; }
            if (S(a.ElementAtOrDefault(0)) is { Length: > 0 } key) { await codex.UseKey(key); return null; }
            if (on is null) { window.Open(await codex.SignIn()); return null; }
            var (page, code) = await codex.SignInThere();
            window.Open(page);
            return new { code, page };
        });
        Ai("codex-send", async a => await SendToCodex(S(a[0]!["text"]), (string?)a[0]!["mode"], Attachment.Many(a[0]!["files"]), (string?)a[0]!["command"]));
        Ai("codex-skills", async _ => await HasCodex() ? await codex.Skills(remote?.Root ?? Current.Root) : null);
        Do("codex-answer", a => codex.Answer((int)a[0]!, a.ElementAtOrDefault(1) ?? new JsonObject()));
        Do("codex-stop", _ => codex.Stop());
        Do("codex-reset", _ => { codex.Resume(null); if (codexProject is { } p) codexConversations.Update(p, k => k with { Panel = null, Log = [] }); });
        On("codex-forget", async _ =>
        {
            if (codexProject is not { } project) return null;
            var id = codexConversations.Get(project).Panel;
            codex.Resume(null);
            if (id is not null) await codex.Forget(id); // first: if it fails, the id is still known for another try
            codexConversations.Update(project, k => k with { Panel = null, Log = [] });
            return null;
        });
    }

    private async Task<object?> SendToCodex(string text, string? mode, List<Attachment> files, string? command)
    {
        var on = remote;
        var (root, project) = (on?.Root ?? Current.Root, codexProject!);
        if (codex.Busy) throw new CodeSecException("Codex is still working.");
        if (!settings.On("codex", "enable"))
        {
            if (!window.Ask("Turn on Codex?", "Unlike the on-device chat, this sends your messages, and the project files Codex reads, to OpenAI over the internet. It counts towards your ChatGPT plan, or is billed to your API key.\n\nCodex asks before it changes a file, and before commands that it does not know to be harmless. You can turn this off again in Settings.", "Turn on")) return new { cancelled = true };
            settings.Set("codex", "enable", true);
        }
        var attached = Attachment.ForCodex(files, on is null ? Path.Combine(window.Data, "attachments") : null);
        codexConversations.Add(project, "you", command is not null ? $"/{command} {text}".Trim() : files.Count == 0 ? text : $"{text}\n[attached: {string.Join(", ", files.Select(f => f.Name))}]".Trim());
        try { return new { stopped = await codex.Send(root, text, mode, settings.Text("codex", "model"), attached, command) }; }
        finally { if (mode == "ask" && remote == on && (on is not null || open?.Root == root)) Rescan(); }
    }
}
