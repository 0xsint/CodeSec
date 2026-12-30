using System.Diagnostics;
using System.Text;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;

namespace CodeSec.Core.Ai;

/// <summary>
/// What the C# version's Claude screen (CodeSec.App/look/claude.js) shows beyond the plain panel: text while it is written, what
/// each tool did, and edits line by line. Only for turns that ask for it, so that all others stay as in the JavaScript version.
/// </summary>
/// <param name="onEvent">state {state, tool}, stream {text} (all of the paragraph so far), tool-done {id, error, output}, result {ms}, spent {session, running, cost, in, out, used, window} (for ClaudeCosts).</param>
public sealed class ClaudeLive(string root, Action<JsonObject> onEvent)
{
    private const int MaxOutput = 20000;
    private const long MaxCompared = 1_000_000;
    private static readonly TimeSpan Pause = TimeSpan.FromMilliseconds(60);
    private readonly StringBuilder writing = new();
    private long last;
    private string version = "", model = "";
    private double? used; // tokens in the conversation's window

    public void Take(JsonObject m)
    {
        switch (Claude.Of(m, "type"))
        {
            case "stream_event" when m["parent_tool_use_id"] is null: Written(m["event"]); break;
            case "user": foreach (var block in m["message"]?["content"] as JsonArray ?? []) if (Claude.Of(block, "type") == "tool_result") Done(block!); break;
            case "system" when Claude.Of(m, "subtype") == "status" && Claude.Of(m, "status") == "compacting": onEvent(new() { ["type"] = "state", ["state"] = "compacting" }); break;
            case "system" when Claude.Of(m, "subtype") == "compact_boundary":
                used = Usage.Any(m["compact_metadata"]?["post_tokens"]) ?? used;
                onEvent(new() { ["type"] = "tool", ["text"] = "Claude summed up the conversation so far, to make room." });
                break;
            case "system" when Claude.Of(m, "subtype") == "init": version = Claude.Of(m, "claude_code_version"); break;
            case "assistant" when m["parent_tool_use_id"] is null && Claude.Of(m["message"], "usage") != "":
                var u = m["message"]!["usage"]!;
                var sum = new[] { "input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens" }.Sum(n => Usage.Any(u[n]) ?? 0);
                if (sum > 0) (used, model) = (sum, Claude.Of(m["message"], "model"));
                break;
            case "result":
                onEvent(new() { ["type"] = "result", ["ms"] = m["duration_ms"]?.DeepClone() });
                Spent(m);
                break;
        }
    }

    private void Spent(JsonObject m)
    {
        if (Usage.Any(m["total_cost_usd"]) is not { } cost || Claude.Of(m, "session_id") is not { Length: > 0 } session) return;
        var models = (m["modelUsage"] as JsonObject ?? []).ToList();
        double Sum(params string[] names) => models.Sum(x => names.Sum(n => Usage.Any(x.Value?[n]) ?? 0));
        var mine = models.FirstOrDefault(x => model != "" && x.Key.StartsWith(model, StringComparison.Ordinal)).Value; // the others are its helpers'
        onEvent(new()
        {
            ["type"] = "spent", ["session"] = session, ["running"] = Version.TryParse(version, out var v) && v >= new Version(2, 1, 277), ["cost"] = cost,
            ["in"] = Sum("inputTokens", "cacheReadInputTokens", "cacheCreationInputTokens"), ["out"] = Sum("outputTokens"), ["used"] = used, ["window"] = Usage.Any(mine?["contextWindow"]),
        });
    }

    private void Written(JsonNode? e)
    {
        switch (Claude.Of(e, "type"))
        {
            case "message_start": onEvent(new() { ["type"] = "state", ["state"] = "waiting" }); break;
            case "content_block_start":
                writing.Clear();
                var block = e!["content_block"];
                var state = Claude.Of(block, "type") switch { "text" => "writing", "thinking" or "redacted_thinking" => "thinking", "tool_use" => "preparing", _ => "" };
                if (state != "") onEvent(new() { ["type"] = "state", ["state"] = state, ["tool"] = Claude.Of(block, "name") });
                break;
            case "content_block_delta" when Claude.Of(e!["delta"], "type") == "text_delta":
                writing.Append(Claude.Of(e["delta"], "text"));
                if (Stopwatch.GetElapsedTime(last) < Pause) break; // what is left out now is in the next, or in the finished text
                last = Stopwatch.GetTimestamp();
                onEvent(new() { ["type"] = "stream", ["text"] = writing.ToString() });
                break;
        }
    }

    private void Done(JsonNode block)
    {
        var content = block["content"];
        var text = content is JsonArray parts ? string.Join('\n', parts.Select(p => Claude.Of(p, "type") == "text" ? Claude.Of(p, "text") : $"[{Claude.Of(p, "type")}]")) : Claude.Of(block, "content");
        onEvent(new() { ["type"] = "tool-done", ["id"] = Claude.Of(block, "tool_use_id"), ["error"] = Claude.Of(block, "is_error") == "true", ["output"] = text.Length > MaxOutput ? $"{text.Slice(0, MaxOutput)}\n… ({text.Length - MaxOutput} more characters)" : text });
    }

    /// <summary>Adds to an event what a tool is about to do, in full, as this is also what the user approves.</summary>
    public JsonObject Describe(JsonObject e, string tool, JsonNode? input)
    {
        e["tool"] = tool;
        var file = Claude.Of(input, "file_path") is { Length: > 0 } f ? f : Claude.Of(input, "notebook_path");
        e["path"] = file == "" ? null : Inside(root, file);
        e["what"] = (string?)e["path"] ?? (file != "" ? file : new[] { "command", "pattern", "url", "query", "description" }.Select(n => Claude.Of(input, n)).FirstOrDefault(v => v != "") ?? "").Split('\n')[0].Slice(0, 300);
        e["lines"] = tool switch
        {
            "Edit" => Compare(Claude.Of(input, "old_string"), Claude.Of(input, "new_string")),
            "Write" => new JsonArray([.. Claude.Of(input, "content").Split('\n').Select(l => (JsonNode)$"+{l}")]),
            _ => null,
        };
        e["everywhere"] = Claude.Of(input, "replace_all") == "true";
        e["detail"] = e["lines"] is null ? Claude.Describe(tool, input) : "";
        return e;
    }

    /// <summary>A file's path from the project's folder, or null if it is not in it.</summary>
    public static string? Inside(string root, string file)
    {
        var windows = JsRegex.Get(@"^([a-z]:|\\\\)", "i").IsMatch(root);
        string Plain(string p) => windows ? p.Replace('\\', '/') : p;
        var (r, f) = ($"{Plain(root).TrimEnd('/')}/", Plain(file));
        if (f.StartsWith(r, windows ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal)) f = f[r.Length..];
        else if (f.StartsWith('/') || JsRegex.Get("^[a-z]:", "i").IsMatch(f)) return null;
        return f == "" || f.Split('/').Contains("..") ? null : f;
    }

    /// <summary>Every line of both texts, after "-", "+", or a space where they agree.</summary>
    public static JsonArray Compare(string before, string after)
    {
        var (a, b) = (before == "" ? [] : before.Split('\n'), after == "" ? [] : after.Split('\n'));
        var (start, end) = (0, 0);
        while (start < a.Length && start < b.Length && a[start] == b[start]) start++;
        while (end < a.Length - start && end < b.Length - start && a[^(1 + end)] == b[^(1 + end)]) end++;
        var (n, m) = (a.Length - start - end, b.Length - start - end);
        var o = new JsonArray();
        void Add(char sign, string line) => o.Add((JsonNode)$"{sign}{line}");
        foreach (var line in a[..start]) Add(' ', line);
        var (i, j) = (0, 0);
        if ((long)n * m <= MaxCompared)
        {
            var same = new int[n + 1, m + 1]; // the most lines that can stay, from here to the end
            for (var x = n - 1; x >= 0; x--) for (var y = m - 1; y >= 0; y--) same[x, y] = a[start + x] == b[start + y] ? same[x + 1, y + 1] + 1 : Math.Max(same[x + 1, y], same[x, y + 1]);
            while (i < n && j < m)
            {
                if (a[start + i] == b[start + j]) { Add(' ', a[start + i]); i++; j++; }
                else if (same[i + 1, j] >= same[i, j + 1]) Add('-', a[start + i++]);
                else Add('+', b[start + j++]);
            }
        }
        while (i < n) Add('-', a[start + i++]);
        while (j < m) Add('+', b[start + j++]);
        foreach (var line in a[(a.Length - end)..]) Add(' ', line);
        return o;
    }
}
