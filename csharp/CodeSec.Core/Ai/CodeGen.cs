using CodeSec.Core.Engine;

namespace CodeSec.Core.Ai;

public sealed record MadeFile(string Path, string Lang, string Code);

/// <summary>Writes new code. The model gets the examples that are most like the request (engine/codegen-examples.json).</summary>
public static class CodeGen
{
    private sealed record Example(string Prompt, string Code);
    private sealed record Examples(string Source, Dictionary<string, List<Example>> ByLang);
    private static readonly Lazy<Examples> Known = new(() => Resources.Json<Examples>("codegen-examples.json"));
    private static readonly HashSet<string> Common = [.. "the a an to of and or in on for with that this is it as are be by from at you your i want need please write create make function code using use should would like can will not into".Split(' ')];
    private const string Secure = "Security is part of correctness, not an afterthought: never hardcode secrets, use parameterized queries, avoid shell=True/eval/unsafe deserialization, validate untrusted input, and use a CSPRNG where randomness matters. Prefer the secure option by default even if the request does not mention security.";

    private static List<string> Words(string text) => [.. JsRegex.Get("[a-z0-9_]+").Matches(text.ToLowerInvariant()).Select(m => m.Value).Where(w => w.Length > 2 && !Common.Contains(w))];

    private static List<Example> Find(string request, string lang, int most)
    {
        var wanted = Words(request);
        if (wanted.Count == 0 || most == 0) return [];
        var pool = Known.Value.ByLang.TryGetValue(lang, out var own) && own.Count >= most ? own : Known.Value.ByLang.Values.SelectMany(l => l);
        double Score(Example x) { var words = Words(x.Prompt); if (words.Count == 0) return 0; var set = words.ToHashSet(); return wanted.Count(set.Contains) / Math.Sqrt(words.Count); }
        return [.. pool.Select(x => (x, Score: Score(x))).Where(s => s.Score > 0).OrderByDescending(s => s.Score).Take(most).Select(s => s.x)];
    }
    private static IEnumerable<string> Shown(List<Example> examples, string idea) => examples.Count == 0 ? [] :
        ["", $"Reference examples of the style/quality expected (from {Known.Value.Source}; do not copy verbatim, adapt the ideas{idea}):",
         .. examples.SelectMany(x => (string[])["", $"### Example: {x.Prompt.Slice(0, 200)}", "```", x.Code.Replace("```", "'''"), "```"])];

    public static List<Turn> Messages(string prompt, string lang, string? file, string? current, string training, bool actions, int maxCode = 4000, int examples = 3)
    {
        if (current is { } c && c.Length > maxCode) current = $"{c[..maxCode]}\n... (truncated)";
        var system = string.Join(' ',
            "You are CodeSec's code-generation assistant, running on-device.",
            "Write complete, correct, idiomatic, production-quality code for the request below.",
            Secure,
            "Reply with exactly one fenced code block containing the complete code, then a short \"Notes\" section (2-4 bullet points) explaining key decisions or anything the caller must still configure (e.g. \"set DATABASE_URL in your environment\"). Do not include a fenced block for anything but the final code.",
            actions ? $"\n\n{Actions.Instructions}" : "");
        List<string> parts = [$"Write this in {(lang.TrimJs().ToLowerInvariant() is { Length: > 0 } l ? l : "the most suitable language for the task")}:", "", prompt.TrimJs()];
        if (!string.IsNullOrEmpty(file)) parts.AddRange(["", $"Target file: {file}"]);
        if (!string.IsNullOrEmpty(current)) parts.AddRange(["", "The file currently contains (extend/modify it coherently, do not discard unrelated parts unless asked):", $"```{lang}", current.Replace("```", "'''"), "```"]);
        parts.AddRange(Shown(Find(prompt, lang, examples), " to the actual request"));
        if (training != "") parts.AddRange(["", training]);
        return [new("system", system), new("user", string.Join('\n', parts))];
    }

    /// <summary>Asks for several files.</summary>
    public static List<Turn> Scaffold(string prompt, string lang, string training, int maxFiles = 12, int examples = 2)
    {
        var system = string.Join('\n',
            "You are CodeSec's project-scaffolding assistant, running on-device.",
            $"Design a minimal, working set of files for the request below (at most {maxFiles} files — fewer is fine, prefer the smallest set that actually works).",
            Secure,
            "Reply with one block per file, in exactly this form, and nothing else before, between or after the blocks except the final Notes section:",
            "### FILE: relative/path/to/file.ext", "```<language>", "<complete file contents>", "```",
            "Use relative paths (no leading \"/\" or drive letter). Every file must be complete and consistent with the others (matching imports, names, ports). After the last file, add \"## Notes\" with 2-5 bullets on what to install or run to use it.");
        List<string> parts = [.. lang != "" ? new[] { $"Stack/language: {lang}" } : [], "", prompt.TrimJs(), .. Shown(Find(prompt, lang, examples), "")];
        if (training != "") parts.AddRange(["", training]);
        return [new("system", system), new("user", string.Join('\n', parts))];
    }

    /// <summary>The first block of code in an answer, or all of it if there is none.</summary>
    public static (string Code, string Lang) Extract(string text) => JsRegex.Get(@"```([^\n`]*)\n([\s\S]*?)```").Match(text) is { Success: true } m
        ? (m.Groups[2].Value.TrimEndJs(), m.Groups[1].Value.TrimJs()) : (text.TrimJs(), "");

    /// <summary>What the model says besides the code. An action it proposes is shown by itself.</summary>
    public static string Notes(string text) => JsRegex.Get(@"```action\s*\n[\s\S]*?```").Replace(JsRegex.Get(@"```[\s\S]*?```").Replace(text, "", 1), "", 1).TrimJs();

    public static (List<MadeFile> Files, string Notes) ExtractFiles(string text)
    {
        var found = JsRegex.Get(@"###\s*FILE:\s*([^\n`]+?)\s*\n```([^\n`]*)\n([\s\S]*?)```").Matches(text);
        if (found.Count == 0) return !text.Contains("```") || Extract(text) is not { Code: not "" } only ? ([], "") : ([new("", only.Lang, only.Code)], "");
        return ([.. found.Select(m => new MadeFile(m.Groups[1].Value.TrimJs().Swap(@"^\.?\/+", "", _ => ""), m.Groups[2].Value.TrimJs(), m.Groups[3].Value.TrimEndJs()))], text[(found[^1].Index + found[^1].Length)..].TrimJs());
    }
}
