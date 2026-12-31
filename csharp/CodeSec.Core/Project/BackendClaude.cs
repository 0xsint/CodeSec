using System.Text.Json.Nodes;
using CodeSec.Core.Ai;
using CodeSec.Core.Engine;
using CodeSec.Core.Remote;

namespace CodeSec.Core.Project;

/// <summary>Claude: the panel, where edits and commands are approved one by one, and Claude Code itself in a terminal.</summary>
public sealed partial class Backend
{
    private const string KeyName = "claude-key";
    private Claude claude = null!;
    private ClaudeMemory conversations = null!;
    private Vault vault = null!;
    private PtyTerminal claudeTerminal = null!;
    private ForgetTyped forgetTyped = new();
    private string? claudeProject; // whose conversation Claude is in
    private readonly LocalClaudeSessions sessionsHere = new();
    private IClaudeSessions claudeSessions => remote?.ClaudeSessions ?? sessionsHere;
    private IRemoteShell? claudeThere;
    private ClaudeTranscript? transcript; // of the conversation in the terminal
    private ClaudeStatus? claudeStatus;
    private ClaudeCosts claudeCosts = null!;
    private void ShowCosts() => window.Send("claude-gui", claudeCosts.Get(claudeProject is { } p ? conversations.Get(p).Panel : null));
    private void StopClaudeTerminal() { transcript?.Dispose(); transcript = null; claudeStatus?.Dispose(); claudeStatus = null; var t = claudeThere; claudeThere = null; t?.End(); claudeTerminal.Stop(); }

    /// <summary>Claude Code. Another program in its place is only for tests.</summary>
    private (string, string[])? ClaudeProgram() => Environment.GetEnvironmentVariable("CODESEC_CLAUDE") is { Length: > 0 } other
        ? (other.EndsWith(".js", StringComparison.Ordinal) ? ("node", [other]) : (other, [])) : Claude.Find(window.Home) is { } file ? (file, []) : null;

    private string claudeEvents = "claude-event"; // or "claude-gui", for a turn started by the C# version's own screen (CodeSec.App/look/claude.js)
    private static JsonObject ForWindow(JsonNode e) => (string?)e["type"] is "text" or "stream" ? new() { ["type"] = e["type"]!.DeepClone(), ["html"] = Explain.Html(S(e["text"])) } : (JsonObject)e.DeepClone();

    /// <summary>A conversation belongs to one project. The last one's is saved already, as it went along; this one's comes back.</summary>
    private void ClaudeOpened(string project)
    {
        StopClaudeTerminal();
        claudeProject = project;
        var kept = conversations.Get(project);
        claude.Resume(kept.Panel);
        foreach (var to in (string[])["claude-event", "claude-gui"]) window.Send(to, new { type = "reset", log = kept.Log.OfType<JsonObject>().Select(ForWindow) });
        ShowCosts();
    }

    private void Claudes()
    {
        conversations = new(Path.Combine(window.Data, "claude-memory"));
        vault = new(window.Data);
        claudeCosts = new(Path.Combine(window.Data, "claude-costs.json"));
        claude = new(async () => await RunTool("scan_project", []), e =>
        {
            var type = (string?)e["type"];
            if (type == "spent") { var usage = claudeCosts.Add(e); window.Send("claude-gui", usage); return; }
            if (claudeProject is not { } project) return;
            if (type == "session") { conversations.Update(project, k => k with { Panel = (string?)e["id"] }); return; }
            if (type is "text" or "tool") conversations.Add(project, type, S(e["text"]));
            window.Send(claudeEvents, ForWindow(e));
        }, ClaudeProgram);
        claudeTerminal = new(d => window.Send("claude-term-data", d), code => window.Send("claude-term-exit", code));

        Ai("claude", "claude-send", async a => await SendToClaude(S(a[0]!["text"]), (string?)a[0]!["mode"], (bool?)a[0]!["live"] ?? false, Attachment.Many(a[0]!["files"])));
        Do("claude-answer", a => claude.Answer((int)a[0]!, a.ElementAtOrDefault(1)));
        Do("claude-stop", _ => claude.Stop());
        Do("claude-reset", _ => { claude.Reset(); if (claudeProject is { } p) conversations.Update(p, k => k with { Panel = null, Log = [] }); ShowCosts(); });
        On("claude-forget", async _ => { await ForgetClaude(false); ShowCosts(); return null; });
        On("claude-has-key", _ => vault.Has(KeyName));
        On("claude-gui-state", _ => new { key = vault.Has(KeyName) ? "saved" : KeyAround ? "environment" : "", model = settings.Text("claude", "model"), busy = claude.Busy });
        Do("claude-set-key", a =>
        {
            try { vault.Write(KeyName, (string?)a.ElementAtOrDefault(0)); }
            catch (CodeSecException e) { throw new CodeSecException($"{e.Message} Set the ANTHROPIC_API_KEY environment variable instead."); }
        });

        // Claude Code itself, exactly as Anthropic ships it: it has its own sign-in, folder trust prompt and approvals, and CodeSec
        // never sees those credentials. Keep it that way. Anthropic's terms allow running it inside another product only if it is
        // unmodified and none of its sign-in methods are removed or restricted, so give it nothing that changes signing in:
        // https://code.claude.com/docs/en/legal-and-compliance
        // How much it may do by itself, in Claude Code's own terms; "" as it is set there. It starts again with it, and goes on with the conversation.
        Ai("claudeCode", "claude-term-mode", async a =>
        {
            var mode = S(a[0]);
            if (mode is not ("" or "acceptEdits" or "auto")) throw new CodeSecException("There is no such mode.");
            if (mode == "auto" && !AutoAllowed("claude", "Claude Code", "Claude Code itself checks each step in this mode, and still asks about what looks dangerous. It may not be there for each plan and model; then Claude Code says so, and asks as usual.")) return settings.Text("claude", "codeMode");
            settings.Set("claude", "codeMode", mode);
            await Task.CompletedTask;
            return mode;
        });
        Ai("claudeCode", "claude-term-start", async a => { await StartClaudeTerminal((int?)a[0]!["cols"], (int?)a[0]!["rows"]); return null; });
        // true when the user typed /forget, after which the terminal has to be started again.
        On("claude-term-write", async a =>
        {
            if (forgetTyped.Take(S(a[0]))) { await ForgetClaude(true); return true; }
            if (claudeThere is { } t) t.Write(S(a[0])); else claudeTerminal.Write(S(a[0]));
            return false;
        });
        Do("claude-term-resize", a => { if (claudeThere is { } t) t.Resize((int?)a[0]!["cols"] ?? 100, (int?)a[0]!["rows"] ?? 30); else claudeTerminal.Resize((int?)a[0]!["cols"], (int?)a[0]!["rows"]); });
        // For the terminal, attached files become paths, as Claude Code takes them. In CodeSec's data: they are not part of the project.
        On("claude-term-attach", a => remote is null ? Attachment.Save(Attachment.Many(a[0]), Path.Combine(window.Data, "attachments")) : throw new CodeSecException("Claude Code runs on the server here, where your files are not. Upload them to the project first."));
        // For Claude Code only while it runs: then the user has told it to trust the project.
        Ai("claude-commands", async a =>
        {
            var terminal = (bool?)a[0]!["terminal"] ?? false;
            return remote is not null || (terminal && claudeStatus is null && transcript is null) || ClaudeProgram() is not { } program ? null : await ClaudeCommands.List(program, Current.Root, terminal);
        });
        Do("claude-term-stop", _ => StopClaudeTerminal());
    }

    private static bool KeyAround => !string.IsNullOrEmpty(Environment.GetEnvironmentVariable("ANTHROPIC_API_KEY"));

    /// <param name="live">For the C# version's own screen, which shows more.</param>
    private async Task<object?> SendToClaude(string text, string? mode, bool live, List<Attachment> files)
    {
        var on = remote;
        var (root, project) = (on?.Root ?? Current.Root, claudeProject!);
        var attached = Attachment.ForClaude(files);
        var key = vault.Read(KeyName) ?? "";
        // Anthropic does not let an app like this one run its own Claude features on other people's Claude plans, so this needs a key.
        // Claude accounts work in the Claude Code terminal instead.
        if (key == "" && !KeyAround) throw new CodeSecException("This panel needs an Anthropic API key. To use your Claude account instead, switch to the Claude Code terminal above.");
        if (!settings.On("claude", "enable"))
        {
            if (!window.Ask("Turn on Claude?", "Unlike the on-device chat, this sends your messages, and the project files Claude reads, to Anthropic over the internet. Usage is billed to your Anthropic account.\n\nClaude asks before it changes a file or runs a command. You can turn this off again in Settings.", "Turn on")) return new { cancelled = true };
            settings.Set("claude", "enable", true);
        }
        if (claude.Busy) throw new CodeSecException("Claude is still working.");
        if (on is not null && !claudeAllowed.Contains(on))
        {
            await on.NeedClaude();
            if (!window.Ask($"Run Claude on {on.Id}?", "Claude works directly on the server, with the Claude Code program installed there.\n\nYour Anthropic API key is passed to it for each message. It is not saved there, but an administrator of that server could read it while Claude runs.", "Run there")) return new { cancelled = true };
            claudeAllowed.Add(on);
        }
        if (mode == "auto" && !AutoAllowed("claude", "Claude", $"Claude Code, which this uses, checks each step and still asks about what looks dangerous. {Unlimited}")) return new { cancelled = true };
        claudeEvents = live ? "claude-gui" : "claude-event";
        if (conversations.Get(project).Panel is { } panel && !await claudeSessions.Exists(panel)) // Claude Code deletes old ones by itself
        {
            claude.Resume(null);
            conversations.Update(project, k => k with { Panel = null });
            window.Send(claudeEvents, new { type = "tool", text = "Claude no longer has the earlier conversation, so this starts a new one." });
        }
        conversations.Add(project, "you", files.Count == 0 ? text : $"{text}\n[attached: {string.Join(", ", files.Select(f => f.Name))}]".Trim());
        try
        {
            var (stopped, costUsd) = await claude.Send(root, text, mode, settings.Text("claude", "model"), key,
                on is null ? null : args => on.StartClaude(key != "" ? key : Environment.GetEnvironmentVariable("ANTHROPIC_API_KEY"), args), live, attached);
            return new { stopped, costUsd };
        }
        finally { if (mode is "ask" or "auto" && remote == on && (on is not null || open?.Root == root)) Rescan(); } // whatever it changed, even in a turn that failed or was stopped
    }

    private async Task StartClaudeTerminal(int? cols, int? rows)
    {
        var on = remote;
        var (root, project) = (on?.Root ?? Current.Root, claudeProject!);
        StopClaudeTerminal();
        forgetTyped = new();
        if (on is not null) await on.NeedClaude();
        var (file, args) = on is not null ? ("", []) : ClaudeProgram() ?? throw new CodeSecException("The Claude Code program is missing. Reinstall CodeSec, or install the Claude Code extension for VS Code.");
        var last = conversations.Get(project).Terminal;
        var goOn = last is not null && await claudeSessions.Exists(last);
        var id = goOn ? last! : Guid.NewGuid().ToString();
        if (project != claudeProject) throw new CodeSecException("Another project was opened.");
        conversations.Update(project, k => k with { Terminal = id });
        window.Send("claude-term-gui", new { type = "start", clean = on is null });
        if (on is null) Follow(root, id);
        string[] how = [goOn ? "--resume" : "--session-id", id, .. settings.Text("claude", "codeMode") is ("acceptEdits" or "auto") and var by && (by != "auto" || settings.On("claude", "auto")) ? ["--permission-mode", by] : Array.Empty<string>()];
        if (on is not null)
        {
            IRemoteShell? mine = null;
            mine = claudeThere = await on.ClaudeTerminal(cols ?? 100, rows ?? 30, how, d => window.Send("claude-term-data", d), code => { if (mine is not null && claudeThere == mine) claudeThere = null; window.Send("claude-term-exit", code); });
            return;
        }
        claudeStatus = ClaudeStatus.Start(Path.Combine(window.Data, "claude-status"), root, (usage, now) =>
        {
            // After /clear or /resume it is in another conversation, which is the one to show and to go on with next time.
            if (now != id && ClaudeMemory.IsId(now) && project == claudeProject)
            {
                id = now;
                conversations.Update(project, k => k with { Terminal = now });
                window.Send("claude-term-gui", new { type = "switched" });
                Follow(root, now);
            }
            window.Send("claude-term-gui", usage);
        });
        if (claudeStatus is null) window.Send("claude-term-gui", new { type = "usage", own = true });
        try { await claudeTerminal.Start(file, [.. args, .. how, .. claudeStatus?.Args ?? []], root, cols, rows); }
        catch (Exception e) when (e is not CodeSecException) { throw new CodeSecException($"Could not start Claude Code: {e.Message}"); }
    }

    private void Follow(string root, string id)
    {
        transcript?.Dispose();
        transcript = new(root, () => sessionsHere.FileOf(id), (events, first) => window.Send("claude-term-gui", new { type = "events", first, events = events.Select(ForWindow) }));
    }

    /// <summary>Deletes the open project's conversation, both CodeSec's record of it and Claude Code's.</summary>
    private async Task ForgetClaude(bool terminal)
    {
        if (claudeProject is not { } project) return;
        var kept = conversations.Get(project);
        if (terminal)
        {
            StopClaudeTerminal();
            await Task.Delay(1000); // what is ending may still write to it
        }
        else claude.Reset();
        if ((terminal ? kept.Terminal : kept.Panel) is { } id) await claudeSessions.Forget(id); // first: if it fails, the id is still known for another try
        conversations.Update(project, k => terminal ? k with { Terminal = null } : k with { Panel = null, Log = [] });
    }
}
