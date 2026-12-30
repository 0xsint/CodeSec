using System.Collections.Concurrent;
using System.Text;
using System.Text.RegularExpressions;

namespace CodeSec.Core;

/// <summary>
/// Regular expressions as JavaScript reads them. In .NET, \w \d \b also match letters and digits of other alphabets,
/// \s knows other characters, and $ also fits before a last line end. The rules were written and tested for the former.
/// </summary>
public static class JsRegex
{
    private const string Space = @"\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
    private const string Word = "a-zA-Z0-9_";
    private const string LineEnd = @"\n\r\u2028\u2029";
    private static readonly ConcurrentDictionary<(string, string), Regex> Known = new();

    /// <summary>Whether expressions are turned into machine code: worth the time it takes for a large project only. Set it before the first use.</summary>
    public static bool Compile { get; set; }

    /// <summary>The expression for a JavaScript pattern and its flags. Each one is made once.</summary>
    public static Regex Get(string source, string flags = "") => Known.GetOrAdd((source, flags), static key =>
    {
        var options = RegexOptions.CultureInvariant | (Compile ? RegexOptions.Compiled : 0);
        if (key.Item2.Contains('i')) options |= RegexOptions.IgnoreCase;
        return new Regex(Translate(key.Item1, key.Item2.Contains('m')), options);
    });

    public static string Translate(string source, bool multiline)
    {
        var o = new StringBuilder();
        var inClass = false;
        for (var i = 0; i < source.Length; i++)
        {
            var c = source[i];
            if (c == '\\' && i + 1 < source.Length)
            {
                var n = source[++i];
                o.Append((n, inClass) switch
                {
                    ('w', true) => Word,
                    ('d', true) => "0-9",
                    ('s', true) => Space,
                    ('w', false) => $"[{Word}]",
                    ('W', false) => $"[^{Word}]",
                    ('d', false) => "[0-9]",
                    ('D', false) => "[^0-9]",
                    ('s', false) => $"[{Space}]",
                    ('S', false) => $"[^{Space}]",
                    ('b', false) => $"(?:(?<=[{Word}])(?![{Word}])|(?<![{Word}])(?=[{Word}]))",
                    ('B', false) => $"(?:(?<=[{Word}])(?=[{Word}])|(?<![{Word}])(?![{Word}]))",
                    ('/', _) => "/",
                    _ => $"\\{n}",
                });
                // Beside "\w" and the like, "-" is no range but itself.
                if (inClass && "wdsWDS".Contains(n) && i + 2 < source.Length && source[i + 1] == '-' && source[i + 2] != ']') { o.Append("\\-"); i++; }
            }
            else if (inClass)
            {
                if (c == ']') inClass = false;
                if (c == '-' && i + 2 < source.Length && source[i + 1] == '\\' && "wdsWDS".Contains(source[i + 2])) { o.Append("\\-"); continue; }
                o.Append(c == '[' ? "\\[" : c.ToString());
            }
            else if (c == '[')
            {
                if (string.CompareOrdinal(source, i, "[^]", 0, 3) == 0) { o.Append(@"[\s\S]"); i += 2; continue; }
                inClass = true;
                o.Append(c);
            }
            else if (c == '.') o.Append($"[^{LineEnd}]");
            else if (c == '^') o.Append(multiline ? $@"(?:\A|(?<=[{LineEnd}]))" : @"\A");
            else if (c == '$') o.Append(multiline ? $@"(?=[{LineEnd}]|\z)" : @"\z");
            else o.Append(c);
        }
        return o.ToString();
    }

    public static bool IsSpace(char c) => c is ' ' or (>= '\t' and <= '\r') or '\u00a0' or '\u1680' or (>= '\u2000' and <= '\u200a') or '\u2028' or '\u2029' or '\u202f' or '\u205f' or '\u3000' or '\ufeff';
    public static string TrimJs(this string s) => s.TrimStartJs().TrimEndJs();
    public static string TrimStartJs(this string s) { var i = 0; while (i < s.Length && IsSpace(s[i])) i++; return s[i..]; }
    public static string TrimEndJs(this string s) { var i = s.Length; while (i > 0 && IsSpace(s[i - 1])) i--; return s[..i]; }

    /// <summary>The text from <paramref name="start"/> up to <paramref name="end"/>, as much of it as there is.</summary>
    public static string Slice(this string s, int start, int end = int.MaxValue)
    {
        start = Math.Clamp(start, 0, s.Length);
        end = Math.Clamp(end, start, s.Length);
        return s[start..end];
    }

    /// <summary>The end of a text, at most <paramref name="count"/> long.</summary>
    public static string Last(this string s, int count) => s[Math.Max(0, s.Length - count)..];

    public static bool Has(this string s, string pattern, string flags = "") => Get(pattern, flags).IsMatch(s);
    public static string Swap(this string s, string pattern, string flags, MatchEvaluator with) => Get(pattern, flags).Replace(s, with);
}
