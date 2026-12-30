using System.Text.RegularExpressions;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Ai;

public sealed record Nearby(string Path, string Text);

/// <summary>
/// What ghost text is told about the project besides the text around the cursor: the functions of the files this one uses, those
/// further away in this file, and code like it in files looked at lately.
/// </summary>
public static class GhostContext
{
    private const int PerFile = 1200, Total = 3600, Near = 4000; // characters; Near is what the model sees of this file anyway
    private static readonly string[] Extensions = ["", ".js", ".ts", ".tsx", ".jsx", ".mjs", ".cjs", ".py", "/index.js", "/index.ts", "/index.tsx", "/__init__.py"];
    private const string Declares = @"^\s*(?:export\s+)?(?:default\s+)?(?:pub(?:\([^)]*\))?\s+|public\s+|protected\s+|static\s+|abstract\s+|final\s+)*(?:async\s+)?(?:(?:function\*?|class|interface|type|enum|def|func|fn|struct|trait|impl|module)\s+\S|(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[\w$]+\s*=>))";

    private static HashSet<string> Words(string text) => [.. JsRegex.Get(@"[A-Za-z_$][\w$]{2,}").Matches(text).Select(m => m.Value)];
    private static string[] Lines(string text) => JsRegex.Get(@"\r?\n").Split(text);

    /// <summary>Joins parts of a path as they are written in a project, with "/".</summary>
    private static string Join(params string[] parts)
    {
        var o = new List<string>();
        foreach (var p in string.Join('/', parts.Where(p => p != "")).Split('/'))
        {
            if (p is "" or ".") continue;
            if (p == ".." && o.Count > 0 && o[^1] != "..") o.RemoveAt(o.Count - 1); else o.Add(p);
        }
        return o.Count > 0 ? string.Join('/', o) : ".";
    }

    /// <summary>The files of the project that a text loads.</summary>
    public static List<string> Uses(string text, string rel)
    {
        var here = rel.LastIndexOf('/') is >= 0 and var i ? rel[..i] : ".";
        var o = new List<string>();
        foreach (Match m in JsRegex.Get(@"(?:\bfrom\s+|\brequire\(\s*|\bimport\(?\s*|#include\s+)[""']([^""'\n]+)[""']").Matches(text)) if (m.Groups[1].Value[0] == '.' || m.Value[0] == '#') o.Add(Join(here, m.Groups[1].Value));
        if (rel.EndsWith(".py", StringComparison.Ordinal))
            foreach (Match m in JsRegex.Get(@"^[ \t]*(?:from[ \t]+(\.*)([\w.]*)[ \t]+import|import[ \t]+()([\w.]+))", "m").Matches(text))
            {
                var dots = m.Groups[1].Value;
                var name = (m.Groups[2].Value != "" ? m.Groups[2].Value : m.Groups[4].Value).Replace('.', '/');
                if (name == "") continue;
                o.Add(Join([here, .. Enumerable.Repeat("..", Math.Max(0, dots.Length - 1)), name]));
                if (dots == "") o.Add(name);
            }
        return [.. o.Distinct()];
    }

    /// <summary>What is being typed belongs to this: "git" in "git.sta" and in "git.status(ro".</summary>
    public static string FocusOf(string before) => JsRegex.Get(@"([\w$]+)(?:\.[\w$]*)?(?:\([^()]*)?$").Match(before[(before.LastIndexOf('\n') + 1)..]).Groups[1].Value;

    private static string Offers(string text) => JsRegex.Get(@"^module\.exports\s*=\s*\{[^{}]*\}", "m").Match(text) is { Success: true } m ? $"{m.Value.Swap(@"\s+", "g", _ => " ").Slice(0, 900)}\n" : "";

    /// <summary>The lines that declare something; those with a known word come first when there is too much.</summary>
    public static string Outline(string text, HashSet<string> known, int max = PerFile)
    {
        var lines = Lines(text);
        var found = new List<(int At, string Text, bool Hit)>();
        for (var i = 0; i < lines.Length; i++)
        {
            if (lines[i].Length > 240 || !lines[i].Has(Declares)) continue;
            var about = i > 0 && lines[i - 1].Length < 200 && lines[i - 1].Has(@"^\s*(?:\/\/|\/\*\*.*\*\/|#(?!include))") ? $"{lines[i - 1]}\n" : "";
            found.Add((i, about + lines[i].Swap(@"\s*\{?\s*$", "", _ => ""), Words(lines[i]).Overlaps(known)));
        }
        var left = max;
        return string.Join('\n', found.OrderByDescending(f => f.Hit).ThenBy(f => f.At).Where(f => (left -= f.Text.Length + 1) >= 0).ToList().OrderBy(f => f.At).Select(f => f.Text));
    }

    /// <summary>The part of a text that is most like what is being written.</summary>
    public static (double Score, string Text)? Similar(string text, HashSet<string> near, int size = 16)
    {
        if (near.Count < 4) return null;
        var lines = Lines(text);
        (double Score, string Text)? best = null;
        for (var at = 0; at < lines.Length; at += size / 2)
        {
            var part = string.Join('\n', lines.Skip(at).Take(size));
            var mine = Words(part);
            var both = mine.Count(near.Contains);
            var score = (double)both / Math.Max(1, mine.Count + near.Count - both);
            if (score > 0.2 && (best is null || score > best.Value.Score)) best = (score, part.TrimJs().Slice(0, PerFile));
        }
        return best;
    }

    /// <summary>The most useful last, as that is nearest to the cursor.</summary>
    public static List<Nearby> Related(string root, string rel, string before, string after, IEnumerable<string> recent, Func<string, bool> excluded)
    {
        string? Read(string name)
        {
            try { return Files.Wanted(name) && !excluded(name) && ProjectFiles.Resolve(root, name) is var full && new FileInfo(full) is { Exists: true, Length: <= Files.MaxBytes } ? File.ReadAllText(full) : null; }
            catch (Exception e) when (e is CodeSecException or IOException or UnauthorizedAccessException or ArgumentException) { return null; }
        }
        var known = Words(before.Last(Near) + after.Slice(0, 1000));
        var near = Words(string.Join('\n', before.Split('\n').TakeLast(12)));
        var own = Read(rel) is { Length: > 0 } text ? text : before + after;
        var (o, seen, left) = (new List<Nearby>(), new HashSet<string> { rel }, Total);
        void Add(string name, string part) { if (part != "" && part.Length <= left) { o.Insert(0, new(name, part)); left -= part.Length; } }
        if (own.Length > Near)
        {
            var shown = before.Last(Near) + after.Slice(0, 1000);
            Add(rel, string.Join('\n', Outline(own, known).Split('\n').Where(l => !shown.Contains(l))));
        }
        // The file that what is being typed comes from goes first, and gets the most room.
        var focus = FocusOf(before);
        var from = focus == "" ? null : own.Split('\n').FirstOrDefault(l => l.Has($@"\b{focus.Replace("$", "\\$")}\b") && Uses(l, rel).Count > 0);
        var first = from is null ? [] : Uses(from, rel);
        foreach (var target in first.Concat(Uses(own, rel).Take(30)))
        {
            if (Extensions.Select(e => target + e).FirstOrDefault(n => !seen.Contains(n) && Read(n) is not null) is not { } name) continue;
            seen.Add(name);
            var body = Read(name)!;
            Add(name, Offers(body) + Outline(body, known, first.Contains(target) ? 1800 : 500));
        }
        var like = recent.Where(n => !seen.Contains(n)).Take(6).Select(n => (Name: n, Best: Similar(Read(n) ?? "", near))).Where(f => f.Best is not null).OrderByDescending(f => f.Best!.Value.Score).FirstOrDefault();
        if (like.Best is { } best) Add(like.Name, best.Text);
        return o;
    }
}
