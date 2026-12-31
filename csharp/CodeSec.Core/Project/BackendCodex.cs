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

    private void Codexes()
    {
        codexConversations = new(Path.Combine(window.Data, "codex-memory"));
        codex = new(e =>
        {
            if (codexProject is not { } project) return;
            var type = (string?)e["type"];
            if (type == "session") { codexConversations.Update(project, k => k with { Panel = (string?)e["id"] }); return; }
            if (type is "text" or "tool") codexConversations.Add(project, type, S(e["text"]));
            window.Send("codex-gui", ForWindow(e));
        }, StartCodex);

        Ai("codex", "codex-state", async _ =>
        {
            var on = remote;
            if (!await HasCodex()) return new { missing = true, server = on?.Id };
            var (ready, account, models) = await codex.State();
            return new { ready, account, models, server = on?.Id, model = settings.Text("codex", "model") };
        });
        Ai("codex", "codex-sign-in", async a =>
        {
            var on = remote;
            if (!await HasCodex()) { window.Open("https://developers.openai.com/codex/cli"); return null; }
            if (S(a.ElementAtOrDefault(0)) is { Length: > 0 } key) { await codex.UseKey(key); return null; }
            if (on is null) { window.Open(await codex.SignIn()); return null; }
            var (page, code) = await codex.SignInThere();
            window.Open(page);
            return new { code, page };
        });
        Ai("codex", "codex-send", async a => await SendToCodex(S(a[0]!["text"]), (string?)a[0]!["mode"], Attachment.Many(a[0]!["files"]), (string?)a[0]!["command"]));
        Ai("codex", "codex-skills", async _ => await HasCodex() ? await codex.Skills(remote?.Root ?? Current.Root) : null);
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
        if (mode == "auto" && !AutoAllowed("codex", "Codex", on is null && OperatingSystem.IsWindows() ? Unlimited : "Its sandbox keeps its commands to the project, without the network. It asks when it needs more.")) return new { cancelled = true };
        var attached = Attachment.ForCodex(files, on is null ? Path.Combine(window.Data, "attachments") : null);
        codexConversations.Add(project, "you", command is not null ? $"/{command} {text}".Trim() : files.Count == 0 ? text : $"{text}\n[attached: {string.Join(", ", files.Select(f => f.Name))}]".Trim());
        try { return new { stopped = await codex.Send(root, text, mode, settings.Text("codex", "model"), attached, command) }; }
        finally { if (mode is "ask" or "auto" && remote == on && (on is not null || open?.Root == root)) Rescan(); }
    }
}
