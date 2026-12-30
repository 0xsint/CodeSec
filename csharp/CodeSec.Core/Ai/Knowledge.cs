using CodeSec.Core.Engine;

namespace CodeSec.Core.Ai;

/// <summary>What the model is told about security: the scanner's own rules, so that both say the same.</summary>
public static class Knowledge
{
    private static readonly Dictionary<string, Rule> ById = Rules.All.ToDictionary(r => r.Id);
    /// <summary>Longer texts for the model (Data/texts.json).</summary>
    internal static readonly Dictionary<string, string> Texts = Resources.Json<Dictionary<string, string>>("texts.json");
    public static string Techniques => Texts["techniques"];

    public static string For(IEnumerable<string> ids) => string.Join("\n\n", ids.Distinct().Where(ById.ContainsKey).Select(id => ById[id]).Select(r => string.Join('\n', new[]
    {
        $"### {r.Id} — {r.Title} (CWE-{r.Cwe}, {r.Severity})", r.Why != "" ? $"Why it is a risk: {r.Why}" : "", r.Fix != "" ? $"How to fix: {r.Fix}" : "", r.Exploit is { Length: > 0 } x ? $"How it is exploited: {x}" : "",
    }.Where(l => l != ""))));
}
