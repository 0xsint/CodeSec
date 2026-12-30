using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;

namespace CodeSec.Core.Ai;

/// <summary>
/// The slash commands that Claude Code has, by its own account: with the user's and the project's, and its skills. It is started for a
/// moment, says what there is, and is ended. Nothing is sent to Anthropic, and no hook or MCP server of the project is started.
/// </summary>
public static class ClaudeCommands
{
    private static readonly string[] NotForPeople = ["workflow-launch-exec", "heapdump"];

    /// <param name="own">Whether to look at settings, commands and skills of the user and the project. Only for a project that Claude Code trusts.</param>
    /// <returns>[{ name, about, hint, aliases }]; null if it did not say.</returns>
    public static async Task<JsonArray?> List((string File, string[] Args) program, string root, bool own)
    {
        var utf8 = new UTF8Encoding(false);
        var info = new ProcessStartInfo(program.File, [.. program.Args, "--input-format", "stream-json", "--output-format", "stream-json", "--verbose", "--strict-mcp-config", "--no-session-persistence", "--settings", "{\"disableAllHooks\":true}", .. own ? Array.Empty<string>() : ["--setting-sources="]])
        {
            WorkingDirectory = root, CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = utf8, StandardInputEncoding = utf8,
        };
        info.Environment["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"] = "1";
        Process? p = null;
        try
        {
            using var stop = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            p = Process.Start(info)!;
            p.ErrorDataReceived += (_, _) => { }; // read, so that it never waits
            p.BeginErrorReadLine();
            await p.StandardInput.WriteLineAsync("{\"type\":\"control_request\",\"request_id\":\"commands\",\"request\":{\"subtype\":\"initialize\"}}");
            await p.StandardInput.FlushAsync(stop.Token);
            while (await p.StandardOutput.ReadLineAsync(stop.Token) is { } line)
            {
                JsonNode? m;
                try { m = JsonNode.Parse(line); } catch (JsonException) { continue; }
                if (Claude.Of(m, "type") == "control_response") return Shown(m!["response"]?["response"]?["commands"] as JsonArray);
            }
            return null;
        }
        catch (Exception e) when (e is OperationCanceledException or IOException or InvalidOperationException or System.ComponentModel.Win32Exception) { return null; }
        finally
        {
            try { p?.Kill(true); } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ }
            p?.Dispose();
        }
    }

    private static JsonArray? Shown(JsonArray? all) => all is null ? null : new([.. all.OfType<JsonObject>()
        .Where(c => Claude.Of(c, "name") is { Length: > 0 } n && !n.StartsWith("__", StringComparison.Ordinal) && !NotForPeople.Contains(n) && !Claude.Of(c, "description").StartsWith("(removed)", StringComparison.Ordinal))
        .Select(c => (JsonNode)new JsonObject
        {
            ["name"] = Claude.Of(c, "name"), ["about"] = Short(Claude.Of(c, "menuDescription") is { Length: > 0 } brief ? brief : Claude.Of(c, "description")), ["hint"] = Short(Claude.Of(c, "argumentHint"), 60),
            ["aliases"] = c["aliases"] is JsonArray a ? a.DeepClone() : new JsonArray(),
        })]);

    /// <summary>The first sentence, as many descriptions are written for the model and are long.</summary>
    public static string Short(string text, int most = 120)
    {
        var line = text.Trim().Split('\n')[0].Trim();
        var end = line.IndexOf(". ", StringComparison.Ordinal);
        if (end > 0) line = line[..end];
        return line.Length > most ? $"{line.Slice(0, most - 1).TrimEnd()}…" : line;
    }
}
