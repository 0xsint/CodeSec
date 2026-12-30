using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Ai;
using CodeSec.Core.Engine;
using CodeSec.Core.Vix;

namespace CodeSec.Core.Project;

/// <summary>Vix, beside the editor.</summary>
public sealed partial class Backend
{
    private Assistant vix = null!;
    private CancellationTokenSource? asking;

    private sealed class Notes(string file, string root) : INotes
    {
        public List<string> Read()
        {
            try { return [.. JsonNode.Parse(File.ReadAllText(file))!["notes"]!.AsArray().Select(n => (string)n!)]; }
            catch (Exception e) when (e is IOException or JsonException or InvalidOperationException or NullReferenceException) { return []; }
        }
        public void Write(List<string> notes) { if (notes.Count == 0) File.Delete(file); else ProjectFiles.Replace(file, JsonSerializer.Serialize(new { project = root, notes }, Report.Json)); }
    }
    private Notes NotesOf(string root)
    {
        var key = OperatingSystem.IsWindows() ? root.ToLowerInvariant() : root;
        return new(Path.Combine(window.Data, "vix-notes", $"{Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(key)))[..24]}.json"), root);
    }

    /// <summary>Where Ollama is, or null if it may not be used: code goes to another computer only if the user allowed that.</summary>
    private string? OllamaAt()
    {
        var at = settings.Text("ai", "provider") == "ollama" && settings.Text("ai", "endpoint") is { Length: > 0 } own ? own : "http://localhost:11434";
        if (!Uri.TryCreate(at, UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https")) return null;
        if (!u.IsLoopback && !settings.On("ai", "allowRemoteEndpoint")) return null;
        return u.Host == "localhost" ? new UriBuilder(u) { Host = "127.0.0.1" }.Uri.ToString() : at; // Ollama listens there, and "localhost" may be tried as ::1 first
    }

    private static string Difference(string before, string after)
    {
        var (a, b) = (before.Replace("\r\n", "\n").Split('\n'), after.Replace("\r\n", "\n").Split('\n'));
        var (top, end) = (0, 0);
        while (top < a.Length && top < b.Length && a[top] == b[top]) top++;
        while (end < Math.Min(a.Length, b.Length) - top && a[^(1 + end)] == b[^(1 + end)]) end++;
        return string.Join('\n', [.. a[Math.Max(0, top - 3)..top].Select(l => $"  {l}"), .. a[top..^end].Select(l => $"- {l}"), .. b[top..^end].Select(l => $"+ {l}"), .. a[^end..].Take(3).Select(l => $"  {l}")]);
    }

    /// <summary>What she wants to do, for the question whether she may.</summary>
    private static (string Label, string Detail) Describe(Call c, string? root)
    {
        const string rights = "It runs on this computer with your rights, not in a sandbox.";
        string Of(string name) => c.Input.GetValueOrDefault(name) ?? "";
        var file = Of("path");
        switch (c.Name)
        {
            case "write_file":
                string? before = null;
                try { before = Files.Read(ProjectFiles.Resolve(root!, file)); } catch (Exception e) when (e is IOException or CodeSecException or ArgumentException or UnauthorizedAccessException) { /* it is new, or she is refused it as well */ }
                return before is null ? ($"create {file}", Of("content")) : ($"change {file}", Difference(before, Of("content")));
            case "edit_file": return ($"edit {file}", $"--- replace\n{Of("old_text")}\n--- with\n{Of("new_text")}");
            case "replace_all": return ($"replace every \"{Of("old_text")}\" with \"{Of("new_text")}\" in {file}", "");
            case "run_file": return ($"run {file}", rights);
            case "start_app": return ($"start {file} and leave it running", rights);
            case "run_command": return ("run this command", $"{Of("command")}\n\n{rights}");
            case "start_command": return ("start this command and leave it running", $"{Of("command")}\n\n{rights}");
            case "move_file": return ($"move {file} to {Of("new_path")}", "");
            case "delete_file": return ($"delete {file}", "It goes to the recycle bin.");
            case "find_datasets": return ($"search {DatasetSite(Of("site")) switch { "github" => "GitHub", "kaggle" => "Kaggle", _ => "Hugging Face" }} for datasets about \"{Of("query")}\"", "");
            case "look_in_dataset": return ($"look at rows of the dataset {Of("name")}{(Of("query") is { Length: > 0 } inside ? $" with \"{inside}\"" : "")}", Of("part"));
            case "import_dataset": return ($"import the dataset {Of("name")} as examples for herself", string.Join('\n', new[] { Of("part"), Of("query") is { Length: > 0 } only ? $"only rows with \"{only}\"" : "", "Other people wrote it. You can remove it again under \"teach her\", \"find datasets\"." }.Where(l => l != "")));
            case "remember": return ("remember this about the project", Of("note"));
            case "forget": return ($"forget what she noted with \"{Of("note")}\" in it", "");
            default: return ($"{c.Name.Replace('_', ' ')} {string.Join(", ", c.Input.Values)}".Trim(), "");
        }
    }

    private void Vixen()
    {
        vix = new(OllamaAt, window.Trash, NotesOf, () => settings.On("vix", "web"), log.For("vix"), () => settings.Text("vix", "model"), training.ForVix, DatasetTool);
        On("vix-status", async _ =>
        {
            if (settings.NoAi) return new { offer = false };
            var (running, ready, packed) = await vix.Status();
            var size = Models.VixSize(settings.Text("vix", "size"));
            var model = settings.Text("vix", "model");
            var own = model == "";
            var models = running && OllamaAt() is { } at ? await new Models(at).List() ?? [] : [];
            return new
            {
                running, ready, packed, offer = !ready || (own && settings.Text("vix", "size") != "auto" && packed != size.Packed), gb = own ? size.Gb : 0, downloading = downloading is not null, model,
                models = models.Where(m => Models.NotForVix(m) is null && Models.Full((string)m["name"]!) != "vix:latest").Select(m => new { name = (string)m["name"]!, info = (string?)m["details"]?["parameter_size"] ?? "" }),
            };
        });
        // The model that is behind her: "" for her own, or one that is in Ollama on this computer.
        Ai("vix-model", async a =>
        {
            if (asking is not null) throw new CodeSecException("Vix is still answering. Wait for her, or stop her, before you change her model.");
            var wanted = S(a[0]);
            if (wanted != "")
            {
                var all = await new Models(OllamaAt() ?? throw new CodeSecException("Vix runs in Ollama on this computer. Another computer has to be allowed in Settings first.")).List() ?? throw new CodeSecException("Ollama does not answer. Start it, then try again.");
                var one = all.Find(m => (string?)m["name"] == wanted) ?? throw new CodeSecException($"{wanted} is not in Ollama on this computer.");
                if (Models.NotForVix(one) is { } why) throw new CodeSecException(why);
                if (Models.Full(wanted) == "vix:latest") wanted = "";
            }
            settings.Set("vix", "model", wanted);
            return wanted;
        });
        On("vix-ask", async a =>
        {
            if (settings.NoAi) throw new CodeSecException("AI is turned off in Settings.");
            if (!settings.On("vix", "show")) throw new CodeSecException("Vix is hidden. You can show her again in Settings.");
            if (asking is not null) throw new CodeSecException("Vix is still answering.");
            var (rel, project) = (S(a[0]!["rel"]), (bool?)a[0]!["project"] ?? false);
            var (attached, pictures) = Attachment.ForLocal(Attachment.Many(a[0]!["files"]), 16000);
            if (pictures.Count > 0) throw new CodeSecException("Vix cannot see pictures. Attach text files, or ask Claude in the chat screen.");
            var root = open is { Only: null, There: false } o ? o.Root : null;
            var mine = asking = new();
            var (tool, changed) = ("", false);
            try
            {
                var inside = root is not null && rel != "" && !outside.Contains(rel);
                var question = root is not null ? new Question(S(a[0]!["text"]) + attached, root, inside ? ProjectFiles.Resolve(root, rel) : null, project)
                    : new Question(S(a[0]!["text"]) + attached, null, File: rel == "" ? null : (rel, Context.Cut(await ReadAny(rel), 20000)));
                if (root is not null && rel != "" && !inside) window.Send("vix-event", new { type = "note", text = $"{rel} is not part of this project, so Vix does not see it." });
                await vix.Ask(question, e =>
                {
                    if (e.Call is { } call)
                    {
                        tool = call.Name;
                        var (label, detail) = Describe(call, root);
                        window.Send("vix-event", new { type = "tool", id = e.Id, needs = e.Needs, label, detail });
                        return;
                    }
                    if (e.Type == "result" && (Workspace.Runs.Contains(tool) || (!e.Error && Workspace.Changes.Contains(tool)))) changed = true;
                    window.Send("vix-event", e.Type switch
                    {
                        "text" => new { type = "text", html = Explain.Html(e.Text ?? "") },
                        "loaded" => new { type = "loaded", id = e.Id, where = e.Text },
                        "state" => new { type = "state", id = e.Id, state = e.State },
                        _ => new { type = e.Type, id = e.Id, text = e.Text, error = e.Error },
                    });
                }, mine.Token);
                return new { stopped = mine.IsCancellationRequested, canWork = root is not null };
            }
            finally
            {
                asking = null;
                if (changed && remote is null && open?.Root == root) Rescan(); // not without need: it stops a program that is being run
            }
        });
        Do("vix-answer", a => vix.Reply((int)a[0]!, a[1]!.GetValueKind() == JsonValueKind.String ? Context.Cut(S(a[1]), 4000) : a[1]!.GetValueKind() == JsonValueKind.True));
        Do("vix-stop", _ => asking?.Cancel());
        Do("vix-reset", _ => { asking?.Cancel(); vix.Forget(); window.Send("vix-event", new { type = "reset" }); });
    }
}
