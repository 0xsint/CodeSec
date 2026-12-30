using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Ai;

/// <summary>
/// Remembers, for each project, its conversations with Claude: the one in the panel and the one in the Claude Code terminal. Opening
/// another project puts them aside, opening the first one again brings them back, and /forget deletes them. Claude Code keeps the
/// conversations themselves (~/.claude/projects, on the computer it runs on); this keeps their ids and what the panel showed, in
/// CodeSec's own data and never in the project.
/// </summary>
/// <remarks>A project is its folder, or for one on a server the label that names both.</remarks>
public sealed class ClaudeMemory(string folder)
{
    private const int MaxEntries = 200, MaxText = 20000;
    private readonly Lock gate = new();
    public sealed record Kept(string? Panel, string? Terminal, JsonArray Log);

    public static bool IsId(string? id) => id is not null && JsRegex.Get("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$", "i").IsMatch(id);
    private static string? Id(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var id) && IsId(id) ? id : null;
    private string FileOf(string project)
    {
        var name = OperatingSystem.IsWindows() && JsRegex.Get(@"^([a-z]:|\\\\)", "i").IsMatch(project) ? project.ToLowerInvariant() : project;
        return Path.Combine(folder, $"{Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(name)))[..24]}.json");
    }

    public Kept Get(string project)
    {
        lock (gate)
        {
            JsonObject? saved = null;
            try { saved = JsonNode.Parse(File.ReadAllText(FileOf(project))) as JsonObject; } catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { /* nothing yet */ }
            return new(Id(saved?["panel"]), Id(saved?["terminal"]), saved?["log"] is JsonArray log ? (JsonArray)log.DeepClone() : []);
        }
    }
    public void Update(string project, Func<Kept, Kept> change)
    {
        lock (gate)
        {
            var next = change(Get(project));
            var file = FileOf(project);
            if (next is { Panel: null, Terminal: null, Log.Count: 0 }) { File.Delete(file); return; }
            ProjectFiles.Replace(file, new JsonObject { ["project"] = project, ["panel"] = next.Panel, ["terminal"] = next.Terminal, ["log"] = next.Log }.ToJsonString(Report.Line));
        }
    }
    /// <summary>Adds what the panel showed. Type: you, text or tool.</summary>
    public void Add(string project, string type, string text) => Update(project, k =>
    {
        k.Log.Add((JsonNode)new JsonObject { ["type"] = type, ["text"] = text.Slice(0, MaxText) });
        while (k.Log.Count > MaxEntries) k.Log.RemoveAt(0);
        return k;
    });
}

/// <summary>Claude Code's own copy of the conversations, where it runs.</summary>
public interface IClaudeSessions
{
    Task<bool> Exists(string id);
    Task Forget(string id);
}

public sealed class LocalClaudeSessions(string? home = null) : IClaudeSessions
{
    private string Projects => Path.Combine(home ?? (Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR") is { Length: > 0 } own ? own : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude")), "projects");
    private List<string> Files(string id) => !ClaudeMemory.IsId(id) || !Directory.Exists(Projects) ? [] : [.. Directory.GetDirectories(Projects).Select(d => Path.Combine(d, $"{id}.jsonl")).Where(File.Exists)];

    public Task<bool> Exists(string id) => Task.FromResult(Files(id).Count > 0);
    /// <summary>The record of one, or null while there is none.</summary>
    public string? FileOf(string id) => Files(id).FirstOrDefault();
    public Task Forget(string id)
    {
        foreach (var file in Files(id))
        {
            File.Delete(file);
            if (Path.ChangeExtension(file, null) is var more && Directory.Exists(more)) Directory.Delete(more, true); // its subagents and long outputs
        }
        return Task.CompletedTask;
    }
}

/// <summary>The same on a server.</summary>
/// <param name="run">Runs a script there and gives its exit code.</param>
public sealed class RemoteClaudeSessions(Func<string, Task<int?>> run) : IClaudeSessions
{
    private Task<int?> Each(string id, string what) => run($"for f in \"${{CLAUDE_CONFIG_DIR:-$HOME/.claude}}\"/projects/*/{id}.jsonl; do [ -f \"$f\" ] && {what}; done");
    public async Task<bool> Exists(string id) => ClaudeMemory.IsId(id) && await Each(id, "exit 7") == 7;
    public async Task Forget(string id) { if (ClaudeMemory.IsId(id)) await Each(id, "rm -rf -- \"$f\" \"${f%.jsonl}\""); }
}

/// <summary>Notices "/forget" typed into the Claude Code terminal, which has no such command.</summary>
public sealed class ForgetTyped
{
    private string? line = ""; // null: edited in a way not followed here

    /// <summary>Takes what was typed and says whether Enter was just pressed on it.</summary>
    public bool Take(string data)
    {
        if (data.StartsWith('\x1b'))
        {
            if (JsRegex.Get(@"^\x1b(\[|O)([\d;]*[ABCDHF~]|200~)", "").IsMatch(data)) line = null; // moved around or pasted; other codes come from the terminal itself
            return false;
        }
        foreach (var c in data)
        {
            if (c == '\r') { var hit = line is not null && line.TrimJs() == "/forget"; line = ""; if (hit) return true; }
            else if (c is '\x03' or '\x15') line = "";
            else if (c == '\x7f') { if (line is { Length: > 0 }) line = line[..^1]; }
            else if (c < ' ') line = null;
            else if (line is not null) line += c;
        }
        return false;
    }
}
