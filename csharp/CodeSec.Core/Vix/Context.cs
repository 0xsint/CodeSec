using System.Text;
using System.Text.RegularExpressions;

namespace CodeSec.Core.Vix;

/// <summary>
/// What Vix is shown of a file or a project. Her model can hold only a small part of it at once, so all of it is
/// searched here and she gets the parts that fit the question, with their line numbers.
/// </summary>
public static class Context
{
    private const int MaxFile = 2 * 1024 * 1024, ProjectLarge = 8 * 1024 * 1024, Usual = 200000, Lines = 40, Chars = 1600;
    public static readonly HashSet<string> SkipDirs = ["__pycache__", ".git", ".venv", "venv", "node_modules", "dist", "build", "target", "vendor", ".next", ".idea", ".vs", "bin", "obj"];
    private const string Secret = @"^(\.env.*|.*\.(pem|key|pfx|p12|kdbx)|id_(rsa|dsa|ecdsa|ed25519).*|credentials.*|secrets?\..*|\.npmrc|\.netrc|\.pypirc)$";
    private const string Noise = @"(\.min\.(js|css)|\.map|\.lock|-lock\.json|\.svg)$";
    private const string Defines = @"^\s*(?:(?:export|default|public|private|protected|static|async|pub|abstract|final)\s+)*(?:def|class|function|func|fn|interface|struct|enum|trait|impl|module|namespace|type|sub|CREATE\s+TABLE)\b[^\n]{0,90}|^#{1,4}\s[^\n]{1,90}";
    private static readonly HashSet<string> Common = [.. ("the and for you can this that with what how does make please add fix file code from into not are was use "
        + "should would could have has why when where all any get set new").Split(' ')];

    public sealed class Part(int first, int last, string text, string name = "")
    {
        public int First => first;
        public int Last => last;
        public string Text => text;
        public string Name => name;
        public List<KeyValuePair<string, int>> Bag { get; set; } = [];
        public double Score { get; set; }
    }

    public static string Cut(string s, int most) => s[..Math.Clamp(most, 0, s.Length)];
    private static IEnumerable<string> Found(string text, string pattern, string flags = "") => JsRegex.Get(pattern, flags).Matches(text).Select(m => m.Value);

    /// <summary>Lowercase words, also the parts of camelCase and snake_case names.</summary>
    public static List<string> Words(string text) => [.. Found(text, "[A-Za-z][a-z]+|[A-Z]{2,}").Concat(Regex.Matches(text, @"[\p{L}\p{N}_]{3,}").Select(m => m.Value))
        .Select(w => w.ToLowerInvariant()).Where(w => w.Length > 2 && !Common.Contains(w))];

    /// <summary>Whether a file probably holds passwords or keys, by its name.</summary>
    public static bool IsSecret(string path) => Files.BaseName(path).Has(Secret, "i");

    /// <summary>The text of a file, or null if it is too big, not text, or probably holds secrets.</summary>
    public static string? ReadText(string full)
    {
        try
        {
            if (IsSecret(full) || new FileInfo(full).Length > MaxFile) return null;
            var data = File.ReadAllBytes(full);
            return data.AsSpan(0, Math.Min(4096, data.Length)).Contains((byte)0) ? null : Encoding.UTF8.GetString(data).Replace("\r\n", "\n");
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return null; }
    }

    /// <summary>The parts of a text. A very long line is cut into several.</summary>
    public static List<Part> Split(string body, string name = "")
    {
        var parts = new List<Part>();
        var lines = body.Split('\n');
        var held = new List<string>();
        var (size, first) = (0, 1);
        for (var i = 0; i < lines.Length; i++)
        {
            var (line, n) = (lines[i], i + 1);
            if (held.Count > 0 && (held.Count >= Lines || size + line.Length > Chars))
            {
                parts.Add(new(first, n - 1, string.Join('\n', held), name));
                held.Clear();
                (size, first) = (0, n);
            }
            for (; line.Length > Chars; line = line[Chars..]) parts.Add(new(n, n, line[..Chars], name));
            held.Add(line);
            size += line.Length + 1;
        }
        parts.Add(new(first, lines.Length, string.Join('\n', held), name));
        return parts;
    }

    /// <summary>Gives every part a score: how well it fits the question. Rare words count for more.</summary>
    private static HashSet<string> Rate(List<Part> parts, string question)
    {
        var ask = Words(question).ToHashSet();
        var seen = new Dictionary<string, int>();
        foreach (var p in parts)
        {
            // In the order in which they come, so that the sums are the same to the last digit.
            p.Bag = [.. Words(p.Text).Where(ask.Contains).GroupBy(w => w).Select(g => KeyValuePair.Create(g.Key, g.Count()))];
            foreach (var (w, n) in p.Bag) seen[w] = seen.GetValueOrDefault(w) + n;
        }
        double Rare(string w) => Math.Log(1 + (double)parts.Count / seen[w]);
        foreach (var p in parts)
        {
            p.Score = 0;
            foreach (var (w, n) in p.Bag) p.Score += Rare(w) * Math.Sqrt(Math.Min(n, 3));
            if (p.Bag.Count == 0) continue;
            // Where something is defined matters more than where it is used.
            foreach (var line in p.Text.Split('\n')) if (line.Has(Defines, "i")) foreach (var w in Words(line).Distinct()) if (p.Bag.Any(b => b.Key == w)) p.Score += 2 * Rare(w);
        }
        return ask;
    }

    /// <summary>The parts of one file that fit the question best, in the order of the file.</summary>
    private static List<Part> Pick(string body, string question, int room)
    {
        var parts = Split(body);
        Rate(parts, question);
        var asked = JsRegex.Get(@"\blines?\s+([0-9]{1,7})", "i").Matches(question).Select(m => int.Parse(m.Groups[1].Value)).ToList();
        foreach (var p in parts) if (asked.Any(n => p.First <= n && n <= p.Last)) p.Score += 1000;
        var top = parts.Max(p => p.Score);
        // Common words match nearly everywhere; parts with no more than those would only distract her.
        var best = Enumerable.Range(0, parts.Count).Where(i => parts[i].Score > top * 0.3).OrderByDescending(i => parts[i].Score).ToList();
        // What comes right after a good part often belongs to it, and what a file starts with explains it.
        var near = best.Take(2).SelectMany(i => new[] { i, i + 1 }).Where(i => i < parts.Count);
        var chosen = new List<int>();
        foreach (var i in (best.Count > 0 ? near.Append(0).Concat(best) : new[] { 0, parts.Count - 1 }.Concat(Enumerable.Range(0, parts.Count))).Distinct())
        {
            room -= parts[i].Text.Length + 40;
            if (room < 0) break;
            chosen.Add(i);
        }
        return [.. chosen.Order().Select(i => parts[i])];
    }

    /// <summary>The lines that define something. Those that fit the question are the last to be left out.</summary>
    private static string Outline(string body, string question, double room)
    {
        var ask = Words(question).ToHashSet();
        var kept = new List<(int N, string Text)>();
        foreach (var f in body.Split('\n').Select((line, i) => (N: i + 1, Line: line)).Where(l => Cut(l.Line, 300).Has(Defines, "i"))
            .Select(l => (l.N, Text: Cut(l.Line.TrimJs(), 100))).Select(l => (l.N, l.Text, Hits: Words(l.Text).Count(ask.Contains))).OrderByDescending(l => l.Hits).ThenBy(l => l.N))
        {
            room -= f.Text.Length + 9;
            if (room < 0) break;
            kept.Add((f.N, f.Text));
        }
        return string.Join('\n', kept.OrderBy(f => f.N).Select(f => $"{f.N}: {f.Text}"));
    }

    private static string Spans(List<Part> parts)
    {
        var o = new List<(int From, int To)>();
        foreach (var p in parts) if (o.Count > 0 && p.First <= o[^1].To + 1) o[^1] = (o[^1].From, Math.Max(p.Last, o[^1].To)); else o.Add((p.First, p.Last));
        return string.Join(", ", o.Select(s => s.From == s.To ? $"{s.From}" : $"{s.From}-{s.To}"));
    }

    /// <summary>What she is given of a file, and a note for the user if that is not all of it.</summary>
    public static (string Text, string? Note) Describe(string name, string body, string question, double room)
    {
        if (body.Length <= room) return ($"File {name}:\n```\n{body.TrimEndJs()}\n```", null);
        var count = body.Split('\n').Length;
        var listing = Outline(body, question, room / 8);
        var parts = Pick(body, question, (int)room - listing.Length - 300);
        List<string> o = [$"File {name} has {count} lines, too many to show. These are the parts that fit the request best; the rest is left out."];
        if (listing != "") o.Add($"Some of what it defines, by line:\n{listing}");
        o.AddRange(parts.Select(p => $"{name}, lines {p.First} to {p.Last}:\n```\n{p.Text.TrimEndJs()}\n```"));
        return (string.Join("\n\n", o), $"{name} is long ({count} lines), so Vix searched it and read the parts that fit your question: lines {Spans(parts)}.");
    }

    /// <summary>The project's files, without secrets and without following links. Folders come last.</summary>
    public static List<string> ProjectFiles(string root, int limit = 3000, List<string>? secret = null)
    {
        var o = new List<string>();
        void Walk(string dir)
        {
            List<FileSystemInfo> entries;
            try { entries = [.. new DirectoryInfo(Path.Combine(root, dir)).EnumerateFileSystemInfos().OrderBy(e => e is DirectoryInfo && e.LinkTarget is null).ThenBy(e => e.Name, StringComparer.Ordinal)]; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return; }
            foreach (var e in entries)
            {
                if (o.Count >= limit) return;
                if (e.LinkTarget is not null) continue;
                var rel = dir == "" ? e.Name : $"{dir}/{e.Name}";
                if (e is DirectoryInfo) { if (!SkipDirs.Contains(e.Name)) Walk(rel); }
                else if (!IsSecret(e.Name)) o.Add(rel); else secret?.Add(rel);
            }
        }
        Walk("");
        return o;
    }

    /// <summary>A list of the project's files, and the parts of them that fit the question best.</summary>
    public static string Project(string root, string question, double room)
    {
        var names = ProjectFiles(root);
        if (names.Count == 0) return "";
        var listing = Cut($"{string.Join('\n', names.Take(70))}{(names.Count > 70 ? $"\n(and {names.Count - 70} more)" : "")}", (int)(room / 3));
        List<string> o = [$"Project {Files.BaseName(root)} has these files:\n{listing}"];
        var parts = new List<Part>();
        long large = ProjectLarge;
        foreach (var name in names.Take(1500).Where(n => !n.Has(Noise, "i")))
        {
            var full = Path.Combine(root, name);
            long size;
            try { size = new FileInfo(full).Length; } catch (IOException) { continue; }
            if (size > Usual) { if (size > large) continue; large -= size; }
            if (ReadText(full) is { Length: > 0 } body) parts.AddRange(Split(body, name));
        }
        var ask = Rate(parts, question);
        var low = question.ToLowerInvariant();
        foreach (var p in parts)
        {
            p.Score += 2.5 * Words(p.Name).Where(ask.Contains).Distinct().Count();
            if (low.Contains(Files.BaseName(p.Name).ToLowerInvariant(), StringComparison.Ordinal)) p.Score += 30 - Math.Min(29, (double)p.First / Lines);
            if (p.First == 1 && p.Name.StartsWith("readme", StringComparison.OrdinalIgnoreCase)) p.Score += 1.5; // a useful introduction when nothing else fits
        }
        var left = room - o[0].Length;
        foreach (var p in parts.OrderByDescending(p => p.Score).Take(6))
        {
            if (p.Score <= 0 || left < 300) break;
            o.Add($"From {p.Name}, starting at line {p.First}:\n```\n{Cut(p.Text, (int)left)}\n```");
            left -= p.Text.Length;
        }
        return string.Join("\n\n", o);
    }
}
