using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace CodeSec.Core.Ai;

/// <summary>
/// Follows the record that Claude Code itself keeps of a conversation (~/.claude/projects), so that CodeSec can show beside the
/// terminal what is said in it. It only reads: Claude Code runs as Anthropic ships it, with its own sign-in and approvals, and
/// what the user writes goes to its terminal. The format is Claude Code's own and may change; what is not known here is left out.
/// </summary>
/// <param name="file">Where the record is; null while there is none.</param>
/// <param name="onEvents">What was added: you {text}, text {text}, command {text}, output {text}, and tool and tool-done as in ClaudeLive. The first time, all that was there.</param>
public sealed partial class ClaudeTranscript : IDisposable
{
    private const int MostBefore = 4_000_000, MostEvents = 300;
    private static readonly string[] NotSaid = ["<command-", "<local-command", "<task-notification", "<system-reminder", "<bash-", "Caveat: "];
    private readonly CancellationTokenSource stop = new();
    private readonly List<JsonObject> found = [];
    private readonly ClaudeLive live;

    public ClaudeTranscript(string root, Func<string?> file, Action<IReadOnlyList<JsonObject>, bool> onEvents)
    {
        live = new(root, found.Add);
        _ = Task.Run(async () =>
        {
            var (at, first) = (0L, true);
            while (!stop.IsCancellationRequested)
            {
                try
                {
                    if (file() is { } path && Read(path, ref at))
                    {
                        if (first && found.Count > MostEvents) found.RemoveRange(0, found.Count - MostEvents);
                        if (found.Count > 0 && !stop.IsCancellationRequested) onEvents([.. found], first);
                        found.Clear();
                        first = false;
                    }
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* it is being written */ }
                try { await Task.Delay(250, stop.Token); } catch (OperationCanceledException) { return; }
            }
        });
    }
    public void Dispose() => stop.Cancel();

    /// <summary>Takes the lines that are complete and not read yet. Whether there were any.</summary>
    private bool Read(string path, ref long at)
    {
        using var f = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        if (f.Length < at) at = 0;
        if (f.Length == at) return false;
        var skip = at == 0 && f.Length > MostBefore; // only the end of a very long one, without the line it begins in
        f.Position = skip ? f.Length - MostBefore : at;
        var bytes = new byte[f.Length - f.Position];
        var n = f.ReadAtLeast(bytes, bytes.Length, false);
        var end = Array.LastIndexOf(bytes, (byte)'\n', Math.Max(0, n - 1), n);
        if (end < 0) return false;
        at = f.Position - n + end + 1;
        foreach (var line in Encoding.UTF8.GetString(bytes, 0, end).Split('\n').Skip(skip ? 1 : 0))
        {
            try { if (JsonNode.Parse(line) is JsonObject m) Take(m); }
            catch (Exception e) when (e is JsonException or InvalidOperationException) { /* not an entry known here */ }
        }
        return true;
    }

    [GeneratedRegex(@"<command-name>\s*(.*?)\s*</command-name>", RegexOptions.Singleline)] private static partial Regex Named();
    [GeneratedRegex(@"<command-args>\s*(.*?)\s*</command-args>", RegexOptions.Singleline)] private static partial Regex WithArgs();
    [GeneratedRegex(@"<local-command-(?:stdout|stderr)>(.*?)</local-command-(?:stdout|stderr)>", RegexOptions.Singleline)] private static partial Regex Answered();
    [GeneratedRegex(@"\x1b\[[0-9;?]*[ -/]*[@-~]|\(ctrl\+o [^)]*\)")] private static partial Regex ForTerminal(); // colours, and keys that only work there
    /// <summary>A command such as /model, or what it answered.</summary>
    private bool Command(string text)
    {
        void Add(string type, string what) { if (what.Trim() is { Length: > 0 } t) found.Add(new() { ["type"] = type, ["text"] = t }); }
        if (!text.TrimStart().StartsWith('<')) return false;
        if (Named().Match(text) is { Success: true } name) { Add("command", $"{name.Groups[1].Value} {WithArgs().Match(text).Groups[1].Value}"); return true; }
        if (Answered().Match(text) is not { Success: true } said) return false;
        Add("output", ForTerminal().Replace(said.Groups[1].Value, "").Replace("`", ""));
        return true;
    }

    private void Take(JsonObject m)
    {
        if (Claude.Of(m, "type") == "system" && Claude.Of(m, "subtype") == "local_command") { Command(Claude.Of(m, "content")); return; }
        if (Claude.Of(m, "isCompactSummary") == "true") return; // written by Claude for itself
        if (Claude.Of(m, "isSidechain") == "true" || Claude.Of(m, "isMeta") == "true" || m["message"] is not JsonObject message) return;
        void Said(string type, string text) { if (text.Trim() != "") found.Add(new() { ["type"] = type, ["text"] = text }); }
        void You(string text) { if (!Command(text) && !NotSaid.Any(n => text.TrimStart().StartsWith(n, StringComparison.Ordinal))) Said("you", text); }
        var blocks = message["content"] as JsonArray;
        switch (Claude.Of(m, "type"))
        {
            case "user":
                if (blocks is null) You(Claude.Of(message, "content"));
                foreach (var b in blocks ?? []) if (Claude.Of(b, "type") == "text") You(Claude.Of(b, "text"));
                live.Take(m); // results of tools
                break;
            case "assistant":
                foreach (var b in blocks ?? [])
                {
                    if (Claude.Of(b, "type") == "text") Said("text", Claude.Of(b, "text"));
                    else if (Claude.Of(b, "type") == "tool_use") found.Add(live.Describe(new() { ["type"] = "tool", ["id"] = Claude.Of(b, "id") }, Claude.Of(b, "name"), b!["input"]));
                }
                break;
        }
    }
}
