using System.Text.Json;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Cloud;

/// <summary>
/// Which files of a project the user keeps out of uploads to VixCode. One list of rules for each project, and the last one that
/// fits a file decides: *.log is every file or folder with such a name, docs/old a path from the project's folder, /notes.txt only
/// the one in the project's folder, and !keep.log is not left out after all.
/// </summary>
public sealed class UploadRules(string file)
{
    public static List<string> Clean(IEnumerable<string> rules) => [.. rules.Select(r => r.TrimJs().Replace('\\', '/')).Where(r => r.Trim('!', '/') != "").Distinct()];

    /// <summary>Whether a path of the project is left out by the rules.</summary>
    public static Func<string, bool> Matcher(IEnumerable<string> rules)
    {
        var list = Clean(rules).ConvertAll(r =>
        {
            var glob = (r[0] == '!' ? r[1..] : r).Swap(@"^\.\/", "", _ => "/").TrimEnd('/');
            return (Keep: r[0] == '!', Whole: glob.Contains('/'), Fits: Files.Glob(glob.TrimStart('/').ToLowerInvariant()));
        });
        return rel =>
        {
            var parts = rel.ToLowerInvariant().Split('/');
            var paths = parts.Select((_, i) => string.Join('/', parts.Take(i + 1))).ToArray(); // a rule for a folder is one for all that is in it
            var left = false;
            foreach (var (keep, whole, fits) in list) if ((whole ? paths : parts).Any(fits.IsMatch)) left = !keep;
            return left;
        };
    }

    /// <summary>The rules after the user has ticked (on) or unticked a file or folder.</summary>
    public static List<string> Toggled(IEnumerable<string> rules, string rel, bool on)
    {
        var name = $"/{rel}".ToLowerInvariant();
        // What was said about it and what is in it before no longer counts.
        var rest = Clean(rules).Where(r => (r[0] == '!' ? r[1..] : r).TrimEnd('/').ToLowerInvariant() is var p && p != name && !p.StartsWith($"{name}/", StringComparison.Ordinal)).ToList();
        if (!on) return [.. rest, $"/{rel}"];
        // Rules for one path elsewhere cannot leave it out, nor something in it.
        return rest.Any(r => r[0] != '!' && (r.Contains('*') || r.Contains('?') || r[0] != '/' || Matcher([r])(rel))) ? [.. rest, $"!/{rel}"] : rest;
    }

    /// <summary>If the file cannot be read that is an error: files must not be uploaded because of it.</summary>
    private Dictionary<string, List<string>> All()
    {
        if (!File.Exists(file)) return [];
        try { if (JsonSerializer.Deserialize<Dictionary<string, List<string>>>(File.ReadAllText(file)) is { } all) return all; } catch (JsonException) { /* below */ }
        throw new CodeSecException($"The list of files to leave out of uploads is damaged, so nothing is uploaded. Repair or delete {file}");
    }
    private static string Key(string root) => OperatingSystem.IsWindows() ? Path.GetFullPath(root).ToLowerInvariant() : Path.GetFullPath(root);
    public List<string> Get(string root) => All().TryGetValue(Key(root), out var rules) ? Clean(rules) : [];
    public void Set(string root, IEnumerable<string> rules)
    {
        var all = All();
        if (Clean(rules) is { Count: > 0 } list) all[Key(root)] = list; else all.Remove(Key(root));
        ProjectFiles.Replace(file, JsonSerializer.Serialize(all, Report.Json));
    }
}
