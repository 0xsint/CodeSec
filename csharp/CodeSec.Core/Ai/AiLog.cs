using System.Text;
using System.Text.Json.Nodes;

namespace CodeSec.Core.Ai;

/// <summary>
/// What Chat, Generate and Vix do, in full: what is sent to the model, what it answers and how long that took. For finding out why
/// an answer is bad or missing. It holds the user's code and conversations, so it is off until they turn it on, and never leaves this computer.
/// </summary>
/// <param name="data">The folder with CodeSec's own data.</param>
public sealed class AiLog(string data, Func<bool> on, long most = 10_000_000)
{
    private readonly Lock one = new();
    public string Folder { get; } = Path.Combine(data, "logs");
    private string Full => Path.Combine(Folder, "ai.log");

    /// <summary>One entry. text: what goes with it, over any number of lines.</summary>
    public void Write(string who, string what, string? text = null)
    {
        if (!on()) return;
        var entry = new StringBuilder($"{DateTime.Now:yyyy-MM-dd HH:mm:ss.fff} {Environment.ProcessId} [{who}] {what}\n");
        if (!string.IsNullOrEmpty(text)) foreach (var line in text.ReplaceLineEndings("\n").Split('\n')) entry.Append("    ").Append(line).Append('\n');
        lock (one)
        {
            try
            {
                Directory.CreateDirectory(Folder);
                if (File.Exists(Full) && new FileInfo(Full).Length > most) File.Move(Full, Path.Combine(Folder, "ai.old.log"), true);
                using var to = new FileStream(Full, FileMode.Append, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete); // other windows write here too
                to.Write(Encoding.UTF8.GetBytes(entry.ToString()));
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* an answer matters more than its log */ }
        }
    }
    /// <summary>The same for one part of the app.</summary>
    public Action<string, string?> For(string who) => (what, text) => Write(who, what, text);

    public static string Talk(IEnumerable<(string Role, string Content)> messages) => string.Join('\n', messages.Select(m => $"--- {m.Role} ({m.Content.Length} characters)\n{m.Content}"));

    /// <summary>The numbers that Ollama, or a server like OpenAI's, gives with an answer.</summary>
    public static string Numbers(JsonNode? answer)
    {
        if (answer is not JsonObject o) return "";
        var parts = new List<string>();
        foreach (var (key, value) in o)
        {
            if (value is not JsonValue v) continue;
            if (key.EndsWith("_duration", StringComparison.Ordinal) && v.TryGetValue<double>(out var ns)) parts.Add(FormattableString.Invariant($"{key} {ns / 1e9:0.00}s"));
            else if (key is "prompt_eval_count" or "eval_count" or "done_reason") parts.Add($"{key} {v}");
        }
        if (o["usage"] is JsonObject usage) parts.Add($"usage {usage.ToJsonString()}");
        return string.Join(", ", parts);
    }

    /// <summary>An address without a name and password in it.</summary>
    public static string Address(string at) => Uri.TryCreate(at, UriKind.Absolute, out var u) ? u.GetComponents(UriComponents.SchemeAndServer | UriComponents.Path, UriFormat.UriEscaped) : "(not an address)";
}
