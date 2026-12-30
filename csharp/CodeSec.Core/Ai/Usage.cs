using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;

namespace CodeSec.Core.Ai;

/// <summary>
/// What the meters in the chat screen show (CodeSec.App/look/claude-log.js), as each program itself reports it:
/// usage { limits: [{ name, used (percent), resets (seconds since 1970), extra }], context: { percent, used, window }, tokens: { in, out }, costs: { conversation, turn, today, month }, credits }.
/// What is not known is left out, and never guessed.
/// </summary>
public static class Usage
{
    internal static double? Number(JsonNode? n) => n is JsonValue v && v.GetValueKind() == JsonValueKind.Number ? v.GetValue<JsonElement>().GetDouble() : null;
    // A value made here, and not read, holds its own type.
    internal static double? Any(JsonNode? n) => n is null ? null : Number(JsonNode.Parse(n.ToJsonString()));

    public static JsonObject Limit(string name, double used, double? resets, bool extra = false) => new() { ["name"] = name, ["used"] = Math.Clamp(used, 0, 100), ["resets"] = resets, ["extra"] = extra };
    public static JsonObject? Context(double? used, double? window) => used is > 0 && window is > 0 ? new() { ["percent"] = Math.Clamp(used.Value / window.Value * 100, 0, 100), ["used"] = used, ["window"] = window } : null;

    /// <summary>What Claude Code tells a status line. Limits are only there with a Claude subscription, after the first answer.</summary>
    public static JsonObject OfStatus(JsonNode? s)
    {
        var limits = new JsonArray();
        foreach (var (key, name) in new[] { ("five_hour", "5 h"), ("seven_day", "week") })
            if (Any(s?["rate_limits"]?[key]?["used_percentage"]) is { } used) limits.Add((JsonNode)Limit(name, used, Any(s!["rate_limits"]![key]!["resets_at"])));
        var c = s?["context_window"];
        var context = Any(c?["used_percentage"]) is { } p ? new JsonObject { ["percent"] = Math.Clamp(p, 0, 100), ["used"] = Any(c!["total_input_tokens"]), ["window"] = Any(c["context_window_size"]) } : null; // its own percentage: it sums up before the window is full
        var cost = Any(s?["cost"]?["total_cost_usd"]);
        return new() { ["type"] = "usage", ["limits"] = limits, ["context"] = context, ["costs"] = limits.Count == 0 && cost > 0 ? new JsonObject { ["conversation"] = cost } : null }; // a subscription is not billed by use
    }

    /// <summary>How long a limit of Codex lasts, in words.</summary>
    public static string Span(double? minutes) => minutes switch
    {
        null or <= 0 => "limit", 10080 => "week", 1440 => "day", >= 40320 and <= 44640 => "month",
        _ when minutes % 1440 == 0 => $"{minutes / 1440} d", _ when minutes % 60 == 0 => $"{minutes / 60} h", _ => $"{minutes} min",
    };
}

/// <summary>What the conversations with an API key cost, by day and by conversation. An API key has no limits to measure against.</summary>
public sealed class ClaudeCosts(string file, Func<DateTime>? now = null)
{
    private const int MostSessions = 200, Days = 30;
    private readonly Lock gate = new();
    private static string Day(DateTime d) => d.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture);
    private DateTime Today => (now?.Invoke() ?? DateTime.Now).Date;

    private JsonObject Read()
    {
        JsonObject? o = null;
        try { o = JsonNode.Parse(File.ReadAllText(file)) as JsonObject; } catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { /* nothing yet */ }
        o ??= [];
        if (o["days"] is not JsonObject) o["days"] = new JsonObject();
        if (o["sessions"] is not JsonObject) o["sessions"] = new JsonObject();
        return o;
    }

    /// <summary>Takes what a turn reported (ClaudeLive's 'spent').</summary>
    public JsonObject Add(JsonObject spent)
    {
        lock (gate)
        {
            var all = Read();
            var (id, days, sessions) = (Claude.Of(spent, "session"), (JsonObject)all["days"]!, (JsonObject)all["sessions"]!);
            var before = sessions[id] as JsonObject;
            // Since 2.1.277 what is reported for a conversation that goes on counts what it cost before, too.
            var running = Claude.Of(spent, "running") == "true";
            double Total(string what) => running ? Usage.Any(spent[what]) ?? 0 : (Usage.Any(before?[what]) ?? 0) + (Usage.Any(spent[what]) ?? 0);
            var (cost, earlier) = (Total("cost"), Usage.Any(before?["cost"]) ?? 0);
            var turn = cost >= earlier ? cost - earlier : cost; // it started to count anew
            var today = Day(Today);
            days[today] = (Usage.Any(days[today]) ?? 0) + turn;
            foreach (var old in days.Select(d => d.Key).Where(d => string.CompareOrdinal(d, Day(Today.AddDays(1 - Days))) < 0).ToList()) days.Remove(old);
            sessions.Remove(id); // the latest is last
            sessions[id] = new JsonObject { ["cost"] = cost, ["in"] = Total("in"), ["out"] = Total("out"), ["used"] = Usage.Any(spent["used"]) ?? Usage.Any(before?["used"]), ["window"] = Usage.Any(spent["window"]) ?? Usage.Any(before?["window"]) };
            foreach (var old in sessions.Select(s => s.Key).Take(Math.Max(0, sessions.Count - MostSessions)).ToList()) sessions.Remove(old);
            try { File.WriteAllText(file, all.ToJsonString(Report.Line)); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* then it is not counted */ }
            return Of(all, id, turn);
        }
    }
    /// <summary>For the meter: of a conversation, or of none.</summary>
    public JsonObject Get(string? id) { lock (gate) return Of(Read(), id, null); }

    private JsonObject Of(JsonObject all, string? id, double? turn)
    {
        var (days, s) = ((JsonObject)all["days"]!, id is null ? null : all["sessions"]![id] as JsonObject);
        double? N(string what) => Usage.Any(s?[what]);
        var from = Day(Today.AddDays(1 - Days));
        return new()
        {
            ["type"] = "usage", ["limits"] = new JsonArray(), ["context"] = Usage.Context(N("used"), N("window")),
            ["tokens"] = s is null ? null : new JsonObject { ["in"] = N("in"), ["out"] = N("out") },
            ["costs"] = new JsonObject { ["conversation"] = N("cost") ?? 0, ["turn"] = turn, ["today"] = Usage.Any(days[Day(Today)]) ?? 0, ["month"] = days.Where(d => string.CompareOrdinal(d.Key, from) >= 0).Sum(d => Usage.Any(d.Value) ?? 0) },
        };
    }
}

/// <summary>
/// What Claude Code in the terminal tells about its use. It gives that to a "status line" command of the user's; the one here only
/// writes it to a file. It is set for this one start, on the command line, and nothing is changed in Claude Code's settings.
/// </summary>
public sealed class ClaudeStatus : IDisposable
{
    private const string Script = "$to = Join-Path $PSScriptRoot \"$($args[0]).json\"\n$new = \"$to.$PID\"\n$file = [IO.File]::Create($new)\n[Console]::OpenStandardInput().CopyTo($file)\n$file.Close()\nMove-Item -LiteralPath $new -Destination $to -Force\n";
    private readonly CancellationTokenSource stop = new();
    private readonly string file;
    /// <summary>For Claude Code's command line.</summary>
    public string[] Args { get; }

    private ClaudeStatus(string folder, Action<JsonObject, string> onUsage)
    {
        Directory.CreateDirectory(folder);
        foreach (var old in new DirectoryInfo(folder).GetFiles("*.json*").Where(f => f.LastWriteTimeUtc < DateTime.UtcNow.AddDays(-1))) try { old.Delete(); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* in use */ }
        var name = Guid.NewGuid().ToString("N"); // several windows may be open
        file = Path.Combine(folder, $"{name}.json");
        string command;
        if (OperatingSystem.IsWindows())
        {
            var script = Path.Combine(folder, "status.ps1");
            if (!File.Exists(script) || File.ReadAllText(script) != Script) File.WriteAllText(script, Script);
            command = $"powershell -NoProfile -ExecutionPolicy Bypass -File \"{script.Replace('\\', '/')}\" {name}"; // the same for Git Bash and for PowerShell, which Claude Code runs it in
        }
        else
        {
            var to = $"'{file.Replace("'", @"'\''")}'";
            command = $"cat > {to}.$$ && mv {to}.$$ {to}";
        }
        Args = ["--settings", new JsonObject { ["statusLine"] = new JsonObject { ["type"] = "command", ["command"] = command } }.ToJsonString(Report.Line)];
        _ = Task.Run(async () =>
        {
            var last = DateTime.MinValue;
            while (!stop.IsCancellationRequested)
            {
                try
                {
                    var at = File.GetLastWriteTimeUtc(file);
                    if (File.Exists(file) && at != last)
                    {
                        var said = JsonNode.Parse(await File.ReadAllTextAsync(file, stop.Token));
                        last = at;
                        if (!stop.IsCancellationRequested) onUsage(Usage.OfStatus(said), Claude.Of(said, "session_id"));
                    }
                }
                catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* it is being written */ }
                catch (Exception e) when (e is JsonException or InvalidOperationException) { last = File.GetLastWriteTimeUtc(file); /* not what is known here */ }
                catch (OperationCanceledException) { return; }
                try { await Task.Delay(400, stop.Token); } catch (OperationCanceledException) { return; }
            }
        });
    }

    /// <param name="onUsage">Also gets the conversation's id, which another one takes the place of after /clear or /resume.</param>
    /// <summary>Null if there is a status line of the user's or the project's own, which stays as it is.</summary>
    public static ClaudeStatus? Start(string folder, string root, Action<JsonObject, string> onUsage)
    {
        var home = Environment.GetEnvironmentVariable("CLAUDE_CONFIG_DIR") is { Length: > 0 } own ? own : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".claude");
        foreach (var settings in new[] { Path.Combine(home, "settings.json"), Path.Combine(root, ".claude", "settings.json"), Path.Combine(root, ".claude", "settings.local.json") })
        {
            try { if (File.Exists(settings) && JsonNode.Parse(File.ReadAllText(settings), null, new() { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true })?["statusLine"] is not null) return null; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException) { /* Claude Code cannot use it either */ }
        }
        if (OperatingSystem.IsWindows() && folder.IndexOfAny(['$', '`', '"']) >= 0) return null; // it would mean something to a shell
        try { return new(folder, onUsage); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }
    public void Dispose()
    {
        stop.Cancel();
        try { File.Delete(file); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* deleted later */ }
    }
}
