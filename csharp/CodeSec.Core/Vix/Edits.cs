using System.Text;
using System.Text.RegularExpressions;

namespace CodeSec.Core.Vix;

/// <summary>What she wrote cannot be carried out. She is told the message, and may be shown the text around <see cref="Wanted"/>.</summary>
public sealed class ToolException(string message, string? wanted = null) : Exception(message) { public string? Wanted => wanted; }

/// <summary>Changes to a text as Vix describes them: not always exactly, but in ways that are clear.</summary>
public static class Edits
{
    private const string Sets = @"^(?:module\.exports\s*=|export\s+default\b|export\s*\{)";
    private const string Named = @"^\s*(?:(?:export|default|static|async|pub|public|private)\s+)*(?:(?:def|function|func|fn|fun)\s+)?([\w$]+)\s*\([^\n]*[{:]\s*$";
    private const string NoName = "^(?:if|for|while|switch|catch|with|elif)$";
    private const string Starts = @"^\s*(?:(?:export|default|public|private|protected|internal|static|async|override|virtual|pub|final)\s+)*(?:def|function|func|fn|fun)\b"
        + @"|^\s*(?:(?:public|private|protected|internal|static|async|override|virtual)\s+)+[\w<>[\], ]+\(|^\s*(?!(?:if|for|while|switch|catch)\b)(?:async\s+)?[\w$]+\s*\([^;]*\)\s*\{\s*$"
        + @"|^\s*(?:const|let|var)\s+\w+\s*=\s*(?:async\s*)?(?:\([^)]*\)|\w+)\s*=>";

    private static bool Blank(string s) => s.TrimJs() == "";
    private static string Indent(string l) => l[..(l.Length - l.TrimStart(' ', '\t').Length)];
    private static int Count(string text, string part) { var n = 0; for (var i = text.IndexOf(part, StringComparison.Ordinal); i >= 0; i = text.IndexOf(part, i + part.Length, StringComparison.Ordinal)) n++; return n; }
    private static string Put(string text, string old, string next) { var at = text.IndexOf(old, StringComparison.Ordinal); return string.Concat(text.AsSpan(0, at), next, text.AsSpan(at + old.Length)); }
    /// <summary>Without empty lines before it and white space behind it.</summary>
    private static string Core(string s) => s.TrimStart('\n').TrimEndJs();
    private static string? NameOf(string line) => JsRegex.Get(Named).Match(line) is { Success: true } m ? m.Groups[1].Value : null;

    /// <summary>
    /// She often names one line to replace, and writes what stands below it once more as well, which would then be there twice.
    /// Returns the old text with those lines added, where the file goes on just like that.
    /// </summary>
    private static string WithRepeated(string text, int at, string old, string next)
    {
        var end = old.TrimEndJs();
        if (next == old || !next.StartsWith(end, StringComparison.Ordinal)) return old;
        var (below, more) = (text[(at + end.Length)..].Split('\n'), next[end.Length..].Split('\n'));
        if (!Blank(below[0]) || !Blank(more[0])) return old; // it ends inside a line
        var n = 1;
        while (n < below.Length && n < more.Length && below[n].TrimEndJs() == more[n].TrimEndJs()) n++;
        if (!below[1..n].Any(l => l.Has(@"\w"))) return old; // only brackets and empty lines: that can be chance
        // What a file exports is set once, and stands last: hers is the new one.
        var last = more.LastOrDefault(l => !Blank(l)) ?? "undefined";
        var e = n;
        while (e < below.Length && Blank(below[e])) e++;
        if (e < below.Length && last.Has(Sets) && below[e].Has(Sets) && below[e].Has(@"[;})\w]\s*$") && !below[e].Has(@"\{\s*$") && JsRegex.Get(Sets).Match(last).Value == JsRegex.Get(Sets).Match(below[e]).Value) n = e + 1;
        return end + string.Join('\n', below[..n]);
    }

    /// <summary>The lines of a long file that look most like the ones she wanted to change, so that she can copy them.</summary>
    public static string Nearest(string text, string old)
    {
        static List<string> Bag(string l) => [.. JsRegex.Get(@"\w+").Matches(l.ToLowerInvariant()).Select(m => m.Value).Distinct()];
        var want = old.Split('\n').Select(Bag).Where(b => b.Count > 0).ToList();
        if (want.Count == 0) return "";
        var plain = text.Split('\n');
        var lines = plain.Select(l => Bag(l).ToHashSet()).ToList();
        var (best, at) = (0.0, -1);
        for (var i = 0; i < lines.Count; i++)
        {
            var score = 0.0;
            for (var j = 0; j < Math.Min(12, want.Count) && i + j < lines.Count; j++) foreach (var w in want[j]) if (lines[i + j].Contains(w)) score += 1.0 / want[j].Count;
            if (score > best) (best, at) = (score, i);
        }
        if (at < 0 || best < Math.Min(want.Count, 12) * 0.4) return "";
        var from = Math.Max(0, at - 4);
        return $"The closest lines, from line {from + 1}, are:\n{Context.Cut(string.Join('\n', plain.Skip(from).Take(at + Math.Min(want.Count, 20) + 5 - from)), 1500)}";
    }

    /// <summary>The function that a line (from 1) is in, as it stands in the file, if that is short. "" if there is none.</summary>
    public static string FunctionAt(string text, int n)
    {
        var lines = text.Split('\n');
        var from = Math.Min(n, lines.Length) - 1;
        if (from < 0) return "";
        var inner = Blank(lines[from]) ? int.MaxValue : Indent(lines[from]).Length;
        while (from >= 0 && !(lines[from].Has(Starts) && (from == n - 1 || Indent(lines[from]).Length < inner))) from--;
        if (from < 0) return "";
        var to = from + 1;
        while (to < lines.Length && (Blank(lines[to]) || Indent(lines[to]).Length > Indent(lines[from]).Length)) to++;
        if (to < lines.Length && lines[to].Has(@"^\s*[})]")) to++;
        return to < n || to - from > 40 ? "" : string.Join('\n', lines[from..to]).TrimEndJs();
    }

    /// <summary>
    /// She names a line of a function to replace, and writes the whole function in its place. Then all of it is meant:
    /// the function as it is in the file, and the new one with the same indentation.
    /// </summary>
    private static (string Now, string Next)? AllOfIt(string text, string old, string next)
    {
        var fresh = Core(next).Split('\n');
        var name = fresh.Length > 1 ? NameOf(fresh[0]) : null;
        var at = text.IndexOf(old, StringComparison.Ordinal);
        if (name is null || FunctionAt(string.Join('\n', fresh), 1) != string.Join('\n', fresh)) return null; // there is more in it than that function
        if (name.Has(NoName) || at < 0 || text.IndexOf(old, at + 1, StringComparison.Ordinal) >= 0) return null;
        var now = FunctionAt(text, text[..(at + old.Length - old.TrimStartJs().Length)].Split('\n').Length);
        if (now == "" || NameOf(now.Split('\n')[0]) != name || old.TrimJs().Length >= now.TrimJs().Length || !now.Contains(old.TrimJs(), StringComparison.Ordinal) || Count(text, now) != 1) return null;
        var (there, given) = (Indent(now), Indent(fresh[0]));
        static int Size(IEnumerable<string> list) => list.Skip(1).Where(l => !Blank(l) && !l.Has(@"^\s*[})]")).Select(l => Indent(l).Length).DefaultIfEmpty(int.MaxValue).Min();
        // Only the first line may stand at the margin while the others are indented as in the file.
        var placed = given == "" && there != "" && Size(fresh) >= Size(now.Split('\n'));
        return (now, string.Join('\n', fresh.Select((l, i) => Blank(l) ? "" : placed && i > 0 ? l : l.StartsWith(given, StringComparison.Ordinal) ? there + l[given.Length..] : l)));
    }

    /// <summary>
    /// She writes a long file as only the part she means, such as one class. Returns the one function in it that differs from
    /// the file's, before and after, or null: then it is not clear what to do with it.
    /// </summary>
    public static (string Old, string New)? PartOf(string text, string content)
    {
        content = content.Replace("\r\n", "\n");
        var (lines, all) = (content.Split('\n'), text.Split('\n'));
        var changes = new List<(string, string)>();
        for (var i = 0; i < lines.Length; i++)
        {
            if (NameOf(lines[i]) is not { } name || name.Has(NoName)) continue;
            var mine = FunctionAt(content, i + 1);
            if (mine == "" || !mine.StartsWith(lines[i], StringComparison.Ordinal)) continue;
            i += mine.Split('\n').Length - 1;
            if (text.Contains(mine, StringComparison.Ordinal)) continue; // as it is in the file
            var there = Enumerable.Range(0, all.Length).Where(n => NameOf(all[n]) == name).ToList();
            var now = there.Count == 1 ? FunctionAt(text, there[0] + 1) : "";
            if (now == "" || Count(text, now) != 1) return null;
            changes.Add((now, mine));
        }
        return changes.Count == 1 ? changes[0] : null;
    }

    /// <summary>How to go on after a small edit that did not work: with all of the function, which she does far better.</summary>
    public static string Whole(string text, int line) => line > 0 && FunctionAt(text, line) is { Length: > 0 } f
        ? $"\nThe function is now:\n{f}\nWrite all of it again, with the correction in it: call edit_file with old_text \"{f.Split('\n')[0].TrimJs()}\" and new_text the whole corrected function, every line of it." : "";

    /// <summary>The text with a part of it replaced, which must be there once. Where only the spaces around lines differ, the file's own indentation is kept.</summary>
    public static string ReplaceOnce(string text, string old, string next)
    {
        if (Blank(old)) throw new ToolException("old_text is empty. Copy the lines to change from the file");
        if (old == next) throw new ToolException("new_text is the same as old_text, so nothing changed");
        if (AllOfIt(text, old, next) is { } all) return Put(text, all.Now, all.Next);
        var n = Count(text, old);
        if (n == 1)
        {
            old = WithRepeated(text, text.IndexOf(old, StringComparison.Ordinal), old, next);
            if (old == next) throw new ToolException("new_text is what the file already holds there, so nothing changed");
            // Several lines in place of a part of one, whose first line stands after the file's own spaces: the others need those too, unless she wrote them.
            var lead = Regex.Match(text[..text.IndexOf(old, StringComparison.Ordinal)], @"(?:^|\n)([ \t]+)\z").Groups[1].Value;
            var parts = next.Split('\n');
            if (lead != "" && !old.Contains('\n') && parts.Skip(1).Any(l => !Blank(l) && !l.StartsWith(lead, StringComparison.Ordinal))) next = string.Join('\n', parts.Select((l, i) => i == 0 || Blank(l) ? l : lead + l));
            return Put(text, old, next);
        }
        if (n > 1) throw new ToolException($"old_text occurs {n} times. Add the lines around it, so that it fits one place only");
        var lines = text.Split('\n').ToList();
        var want = Core(old).Split('\n').Select(l => l.TrimJs()).ToList();
        var at = Enumerable.Range(0, lines.Count).Where(i => i + want.Count <= lines.Count && want.Select((w, j) => lines[i + j].TrimJs() == w).All(x => x)).ToList();
        if (at.Count != 1) throw new ToolException($"old_text {(at.Count > 0 ? $"fits {at.Count} places" : "is not in the file")}. Copy the lines exactly as they are in the file");
        var (there, given) = (Indent(lines[at[0]]), Indent(old.TrimStart('\n')));
        var fresh = Core(next);
        lines.RemoveRange(at[0], want.Count);
        if (fresh != "") lines.InsertRange(at[0], fresh.Split('\n').Select(l => Blank(l) ? "" : l.StartsWith(given, StringComparison.Ordinal) ? there + l[given.Length..] : l));
        return string.Join('\n', lines);
    }

    /// <summary>Line ends that were written as \n, on one line, where no string is: never meant as they are.</summary>
    public static string RealLines(string value)
    {
        if (value.Contains('\n') || !value.Contains("\\n")) return value;
        var quote = '\0';
        var o = new StringBuilder();
        for (var i = 0; i < value.Length; i++)
        {
            var c = value[i];
            if (c == '\\')
            {
                if (quote == '\0' && i + 1 < value.Length && value[i + 1] == 'n') o.Append('\n'); else o.Append(value, i, Math.Min(2, value.Length - i));
                i++;
                continue;
            }
            if (quote != '\0' ? c == quote : c is '"' or '\'' or '`') quote = quote != '\0' ? '\0' : c;
            o.Append(c);
        }
        return o.ToString();
    }

    /// <summary>The lines that differ now, with a few around them, so that she sees what she made.</summary>
    public static string Changed(string before, string after)
    {
        var (a, b) = (before.Split('\n'), after.Split('\n'));
        var (top, end) = (0, 0);
        while (top < b.Length && top < a.Length && a[top] == b[top]) top++;
        while (end < b.Length - top && end < a.Length - top && a[^(1 + end)] == b[^(1 + end)]) end++;
        var (from, to) = (Math.Max(0, top - 4), Math.Min(b.Length, b.Length - end + 4));
        return $"lines {from + 1} to {to} are now:\n{Context.Cut(string.Join('\n', b[from..to]), 1500)}";
    }

    /// <summary>Whether a file name fits a pattern, where * is any text. Without one, the pattern can be anywhere in it.</summary>
    public static bool NameFits(string name, string pattern)
    {
        var low = name.ToLowerInvariant();
        var parts = Regex.Split(Regex.Replace(pattern.ToLowerInvariant().Replace('\\', '/'), @"^\./", ""), @"\*+/?");
        if (parts.Length == 1) return low.Contains(parts[0], StringComparison.Ordinal);
        var own = pattern.Contains('/') ? low : Files.BaseName(low);
        if (!own.StartsWith(parts[0], StringComparison.Ordinal)) return false;
        var at = parts[0].Length;
        foreach (var p in parts[1..^1]) { var i = own.IndexOf(p, at, StringComparison.Ordinal); if (i < 0) return false; at = i + p.Length; }
        return own.Length - parts[^1].Length >= at && own.EndsWith(parts[^1], StringComparison.Ordinal);
    }
}
