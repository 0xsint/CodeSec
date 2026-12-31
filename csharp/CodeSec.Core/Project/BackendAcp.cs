using System.Text;
using System.Text.Json.Nodes;
using CodeSec.Core.Ai;
using CodeSec.Core.Engine;
using CodeSec.Core.Remote;

namespace CodeSec.Core.Project;

/// <summary>opencode and GitHub Copilot, for the chat screen of the C# version (CodeSec.App/look/codex.js). Each runs where the project is, with its own sign-in there.</summary>
public sealed partial class Backend
{
    /* ---- Which chats there are ---- */
    /// <summary>Whether the user kept this one in Settings: claude, claudeCode, codex, opencode, copilot, local or generate.</summary>
    private bool ChatOn(string which) => (bool?)settings.Now["chats"]?[which] ?? true;
    private void NeedChat(string which) { if (!ChatOn(which)) throw new CodeSecException("This chat is turned off in Settings."); }
    /// <summary>An AI request of one of the chats.</summary>
    private void Ai(string which, string name, Func<JsonArray, Task<object?>> what) => Ai(name, a => { NeedChat(which); return what(a); });
    /// <summary>Ends what belongs to chats that were turned off.</summary>
    private void StopChats()
    {
        if (!ChatOn("claude")) claude.Stop();
        if (!ChatOn("claudeCode")) StopClaudeTerminal();
        if (!ChatOn("codex")) codex.Dispose();
        foreach (var (id, c) in acps) if (!ChatOn(id)) c.Acp.Dispose();
        if (!ChatOn("local")) chatting?.Cancel();
        if (!ChatOn("generate")) generating?.Cancel();
        foreach (var (who, ai) in guestAis) if (!ChatOn(ChatOf(who))) ai.Rest();
        GuestAiChanged();
    }
    private static string ChatOf(string guestAi) => guestAi == "claude" ? "claudeCode" : guestAi; // for guests, "claude" is Claude Code

    /// <summary>Before an assistant works without asking for the first time.</summary>
    /// <param name="limits">What still holds it back.</param>
    private bool AutoAllowed(string id, string name, string limits)
    {
        if (settings.On(id, "auto")) return true;
        if (!window.Ask($"Let {name} work by itself?", $"In the mode \"auto\", {name} changes files and runs commands in the open project without asking you first. {limits}\n\nIt can be wrong, and text in a file or on a page can mislead it. Use this for projects that you trust and have in Git.\n\nYou can go back to \"ask first\" at any time, and stop it while it works.", "Let it")) return false;
        settings.Set(id, "auto", true);
        return true;
    }
    private const string Unlimited = "Its commands can do anything that you can do on this computer, also outside the project.";

    /* ---- opencode and Copilot ---- */
    private sealed class AcpChat(Acp acp, AcpProgram program, ClaudeMemory kept)
    {
        public Acp Acp => acp;
        public AcpProgram Program => program;
        public ClaudeMemory Kept => kept;
        public RemoteProject? On;
        public string? Project;
        public RemoteProcess? SigningIn;
    }
    private readonly Dictionary<string, AcpChat> acps = [];
    private static (string File, string[] Before)? AcpProgramHere(AcpProgram p) => Environment.GetEnvironmentVariable($"CODESEC_{p.Id.ToUpperInvariant()}") is { Length: > 0 } other
        ? (other.EndsWith(".js", StringComparison.Ordinal) ? ("node", [other]) : (other, [])) : p.Find() is { } file ? (file, []) : null; // another one is only for tests

    private async Task<(RemoteProcess, string)?> StartAcp(AcpProgram p, string root)
    {
        if (remote is { } on) return await on.StartAcp(p);
        if (AcpProgramHere(p) is not var (file, before)) return null;
        var folder = p.Apart ? EmptyFolder($"{p.Id}-empty") : root;
        return (p.Here(file, [.. before, .. p.Args(root)], folder, p.Environment), folder);
    }
    /// <summary>A folder with nothing in it, see AcpProgram.Args.</summary>
    private string EmptyFolder(string name)
    {
        var folder = Path.Combine(window.Data, name);
        Directory.CreateDirectory(folder);
        if (!Directory.EnumerateFileSystemEntries(folder).Any()) return folder;
        // A command that forgot to change to the project left something here. It is kept, beside it.
        try { Directory.Move(folder, $"{folder}-{DateTime.Now:yyyyMMdd-HHmmss}"); Directory.CreateDirectory(folder); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { throw new CodeSecException($"This folder has to be empty: {folder}"); }
        return folder;
    }

    private void AcpsOpened(string project)
    {
        foreach (var (id, c) in acps)
        {
            c.Project = project;
            c.Acp.Dispose(); // it was given access to the last project
            c.On = remote;
            var kept = c.Kept.Get(project);
            c.Acp.Resume(kept.Panel);
            window.Send($"{id}-gui", new { type = "reset", log = kept.Log.OfType<JsonObject>().Select(ForWindow) });
        }
    }

    private void Acps() { foreach (var p in AcpProgram.All) AcpRequests(p); }
    private void AcpRequests(AcpProgram p)
    {
        var id = p.Id;
        AcpChat c = null!;
        var acp = new Acp(p, e =>
        {
            if (c?.Project is not { } project) return;
            var type = (string?)e["type"];
            if (type == "session") { c.Kept.Update(project, k => k with { Panel = (string?)e["id"] }); return; }
            if (type is "text" or "tool") c.Kept.Add(project, type, S(e["text"]));
            window.Send($"{id}-gui", ForWindow(e));
        }, root => StartAcp(p, root));
        c = acps[id] = new(acp, p, new(Path.Combine(window.Data, $"{id}-memory")));
        string Root() => remote?.Root ?? Current.Root;
        async Task<bool> Has() => remote is { } r ? await r.Has(id) : AcpProgramHere(p) is not null;

        Ai(id, $"{id}-state", async _ =>
        {
            var on = remote;
            if (!await Has()) return new { missing = true, server = on?.Id };
            var (ready, models, usual) = await acp.Look(Root());
            return new { ready, account = "", models, usual, server = on?.Id, model = settings.Text(id, "model") };
        });
        Ai(id, $"{id}-sign-in", async _ =>
        {
            if (!await Has()) { window.Open(id == "copilot" ? "https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli" : "https://opencode.ai/docs/"); return null; }
            return id == "copilot" ? await SignInToCopilot(c) : throw new CodeSecException("Run \"opencode auth login\" in a terminal.");
        });
        Ai(id, $"{id}-send", async a => await SendToAcp(c, S(a[0]!["text"]), (string?)a[0]!["mode"], Attachment.Many(a[0]!["files"])));
        Ai(id, $"{id}-commands", async _ => { await Task.CompletedTask; return acp.Commands; });
        Do($"{id}-answer", a => acp.Answer((int)a[0]!, a.ElementAtOrDefault(1) ?? new JsonObject()));
        Do($"{id}-stop", _ => acp.Stop());
        Do($"{id}-reset", _ => { acp.Resume(null); if (c.Project is { } now) c.Kept.Update(now, k => k with { Panel = null, Log = [] }); });
        On($"{id}-forget", async _ =>
        {
            if (c.Project is not { } project) return null;
            var thread = c.Kept.Get(project).Panel;
            acp.Resume(null);
            var gone = thread is null || await acp.Forget(Root(), thread); // first: if it fails, the id is still known for another try
            c.Kept.Update(project, k => k with { Panel = null, Log = [] });
            return new { gone };
        });
    }

    private async Task<object?> SendToAcp(AcpChat c, string text, string? mode, List<Attachment> files)
    {
        var (on, id, name) = (remote, c.Program.Id, c.Program.Name);
        var (root, project) = (on?.Root ?? Current.Root, c.Project!);
        if (c.Acp.Busy) throw new CodeSecException($"{name} is still working.");
        if (!settings.On(id, "enable"))
        {
            var to = id == "copilot" ? "GitHub, and to the company whose model you choose. It counts towards your Copilot plan" : "the company whose model you choose. With a free model that may be one that learns from what you send; a model on this computer sends nothing. A paid one is billed to your account there";
            if (!window.Ask($"Turn on {name}?", $"Unlike the on-device chat, this sends your messages, and the project files {name} reads, over the internet to {to}.\n\n{name} asks before it changes a file, and before commands that it does not know to be harmless. You can turn this off again in Settings.", "Turn on")) return new { cancelled = true };
            settings.Set(id, "enable", true);
        }
        if (mode == "auto" && !AutoAllowed(id, name, $"{Unlimited} It still asks before it opens files elsewhere.")) return new { cancelled = true };
        var attached = Attachment.ForAcp(files, on is null ? Path.Combine(window.Data, "attachments") : null);
        c.Kept.Add(project, "you", files.Count == 0 ? text : $"{text}\n[attached: {string.Join(", ", files.Select(f => f.Name))}]".Trim());
        try { return new { stopped = await c.Acp.Send(root, text, mode, settings.Text(id, "model"), attached) }; }
        finally { if (mode is "ask" or "auto" && remote == on && (on is not null || open?.Root == root)) Rescan(); }
    }

    /// <summary>Copilot's own sign-in. Here it opens the page itself; on a server it says a code to enter on a page.</summary>
    private async Task<object?> SignInToCopilot(AcpChat c)
    {
        c.SigningIn?.Kill();
        var on = remote;
        var p = c.SigningIn = on is not null ? await on.SignInCopilot() : AcpProgramHere(c.Program) is var (file, before) ? c.Program.Here(file, [.. before, "login"], EmptyFolder("copilot-empty"), c.Program.Environment) : null;
        if (p is null) throw new CodeSecException(c.Program.Missing);
        var (said, code) = (new StringBuilder(), new TaskCompletionSource<(string Page, string Code)?>(TaskCreationOptions.RunContinuationsAsynchronously));
        async Task Read(Stream from)
        {
            using var r = new StreamReader(from, new UTF8Encoding(false));
            try
            {
                while (await r.ReadLineAsync() is { } l)
                    lock (said)
                    {
                        if (said.Length < 8000) said.Append(l).Append('\n');
                        var all = said.ToString();
                        if (JsRegex.Get(@"https://[\w.-]+/login/device\b").Match(all) is { Success: true } page && JsRegex.Get(@"\b[A-Z0-9]{4}-[A-Z0-9]{4}\b").Match(all) is { Success: true } m) code.TrySetResult((page.Value, m.Value));
                    }
            }
            catch (Exception e) when (e is IOException or ObjectDisposedException or Renci.SshNet.Common.SshException) { /* it was ended */ }
        }
        var reading = Task.WhenAll(Read(p.Out), Read(p.Err));
        _ = Task.Run(async () =>
        {
            var late = await Task.WhenAny(p.Done, Task.Delay(TimeSpan.FromMinutes(15))) != p.Done;
            if (late) p.Kill();
            var well = !late && await p.Done == 0;
            await Task.WhenAny(reading, Task.Delay(1000));
            code.TrySetResult(null);
            if (c.SigningIn != p) return; // another one was started
            c.SigningIn = null;
            if (well && !c.Acp.Busy) c.Acp.Dispose(); // it looks who is signed in when it starts
            window.Send("copilot-gui", new { type = "account", error = well ? "" : "The sign-in was not completed." });
        });
        if (on is null) return null;
        if (await Task.WhenAny(code.Task, Task.Delay(30_000)) != code.Task || await code.Task is not var (url, enter)) throw new CodeSecException("Copilot gave no code to sign in with. Run \"copilot login\" in a terminal on the server.");
        window.Open(url);
        return new { code = enter, page = url };
    }
}
