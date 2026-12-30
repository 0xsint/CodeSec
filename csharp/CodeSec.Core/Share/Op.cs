using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace CodeSec.Core.Share;

/// <summary>
/// A change to a text that can be merged with others when two people type at once, the same as in ui/live-ot.js. It covers the
/// whole text: a positive number keeps that many characters, a negative one deletes them, a text is inserted.
/// </summary>
[JsonConverter(typeof(Json))]
public sealed class Op
{
    private readonly record struct Part(int Count, string? Text) { public bool Keeps => Text is null && Count > 0; public bool Deletes => Count < 0; }
    private readonly List<Part> parts = [];

    private Op Push(int count)
    {
        if (count == 0) return this;
        if (parts.Count > 0 && parts[^1] is { Text: null } last && last.Count > 0 == count > 0) parts[^1] = new(last.Count + count, null);
        else parts.Add(new(count, null));
        return this;
    }
    private Op Push(string text)
    {
        if (text == "") return this;
        var at = parts.Count - 1;
        if (at >= 0 && parts[at].Text is { } t) parts[at] = new(0, t + text);
        else if (at >= 0 && parts[at].Deletes) // always insert before deleting, so equal edits look equal
        {
            if (at > 0 && parts[at - 1].Text is { } before) parts[at - 1] = new(0, before + text); else parts.Insert(at, new(0, text));
        }
        else parts.Add(new(0, text));
        return this;
    }
    private Op Push(Part p) => p.Text is { } t ? Push(t) : Push(p.Count);

    public string Apply(string text)
    {
        var (o, at) = (new StringBuilder(text.Length), 0L);
        foreach (var p in parts)
        {
            if (p.Text is { } t) { o.Append(t); continue; }
            var end = at + Math.Abs((long)p.Count);
            if (end > text.Length) throw new InvalidOperationException("operation does not fit the text");
            if (p.Keeps) o.Append(text, (int)at, p.Count);
            at = end;
        }
        return at == text.Length ? o.ToString() : throw new InvalidOperationException("operation does not fit the text");
    }

    /// <summary>What turns one text into the other (one replaced stretch), or null if they are equal.</summary>
    public static Op? Diff(string a, string b)
    {
        if (a == b) return null;
        var (max, start, end) = (Math.Min(a.Length, b.Length), 0, 0);
        while (start < max && a[start] == b[start]) start++;
        if (start > 0 && char.IsHighSurrogate(a[start - 1])) start--; // never split an emoji in half
        while (end < max - start && a[^(1 + end)] == b[^(1 + end)]) end++;
        if (end > 0 && char.IsLowSurrogate(a[^end])) end--;
        return new Op().Push(start).Push(b[start..^end]).Push(-(a.Length - end - start)).Push(end);
    }

    private static List<string> Lines(string text)
    {
        var o = new List<string>();
        for (var at = 0; at < text.Length;) { var end = text.IndexOf('\n', at) is >= 0 and var i ? i + 1 : text.Length; o.Add(text[at..end]); at = end; }
        return o;
    }

    /// <summary>The same line by line, so that separate changes stay separate and what lies between them, such as a cursor, does not move.</summary>
    public static Op? DiffLines(string a, string b)
    {
        if (a == b) return null;
        var (x0, y0) = (Lines(a), Lines(b));
        var (start, end) = (0, 0);
        while (start < x0.Count && start < y0.Count && x0[start] == y0[start]) start++;
        while (end < x0.Count - start && end < y0.Count - start && x0[^(1 + end)] == y0[^(1 + end)]) end++;
        var (n, m) = (x0.Count - start - end, y0.Count - start - end);
        // Myers' algorithm; two mostly different texts are not worth the time.
        var limit = Math.Min(n + m, 400);
        var trace = new List<Dictionary<int, int>>();
        var v = new Dictionary<int, int> { [1] = 0 };
        bool Down(int k, int d) => k == -d || (k != d && v.GetValueOrDefault(k - 1, -1) < v.GetValueOrDefault(k + 1, -1));
        var found = -1;
        for (var d = 0; d <= limit && found < 0; d++)
        {
            trace.Add(new(v));
            for (var k = -d; k <= d; k += 2)
            {
                var i = Down(k, d) ? v[k + 1] : v[k - 1] + 1;
                while (i < n && i - k < m && x0[start + i] == y0[start + i - k]) i++;
                v[k] = i;
                if (i >= n && i - k >= m) { found = d; break; }
            }
        }
        if (found < 0) return Diff(a, b);
        var steps = new List<Part>(); // backwards
        var (x, y) = (n, m);
        for (var d = found; d > 0; d--)
        {
            v = trace[d];
            var k = x - y;
            var down = Down(k, d);
            var px = v[down ? k + 1 : k - 1];
            var py = px - (down ? k + 1 : k - 1);
            while (x > (down ? px : px + 1)) steps.Add(new(x0[start + --x].Length, null));
            steps.Add(down ? new(0, y0[start + py]) : new(-x0[start + px].Length, null));
            (x, y) = (px, py);
        }
        while (x > 0) steps.Add(new(x0[start + --x].Length, null));
        var op = new Op();
        for (var i = 0; i < start; i++) op.Push(x0[i].Length);
        for (var i = steps.Count - 1; i >= 0; i--) op.Push(steps[i]);
        for (var i = x0.Count - end; i < x0.Count; i++) op.Push(x0[i].Length);
        return op;
    }

    /// <summary>For two changes to the same text: what each becomes after the other. The first goes first when both insert at one spot.</summary>
    public static (Op, Op) Transform(Op a, Op b)
    {
        var (a2, b2, i, j) = (new Op(), new Op(), 0, 0);
        Part? Next(Op from, ref int at) => at < from.parts.Count ? from.parts[at++] : null;
        static Part? Rest(Part p, int n) => p.Count > 0 ? p.Count - n is var l && l > 0 ? new(l, null) : null : p.Count + n is var r && r < 0 ? new(r, null) : null;
        var (x, y) = (Next(a, ref i), Next(b, ref j));
        while (x is not null || y is not null)
        {
            if (x is { Text: { } s }) { a2.Push(s); b2.Push(s.Length); x = Next(a, ref i); continue; }
            if (y is { Text: { } t }) { a2.Push(t.Length); b2.Push(t); y = Next(b, ref j); continue; }
            if (x is not { } p || y is not { } q) throw new InvalidOperationException("operations were made on different texts");
            var n = Math.Min(Math.Abs(p.Count), Math.Abs(q.Count));
            if (p.Keeps && q.Keeps) { a2.Push(n); b2.Push(n); } else if (p.Deletes && q.Keeps) a2.Push(-n); else if (p.Keeps && q.Deletes) b2.Push(-n);
            (x, y) = (Rest(p, n) ?? Next(a, ref i), Rest(q, n) ?? Next(b, ref j));
        }
        return (a2, b2);
    }

    /// <summary>Where a cursor ends up after this.</summary>
    public int Move(int index)
    {
        var (at, o) = (0L, (long)index);
        foreach (var p in parts)
        {
            if (at > index || (at == index && p.Text is not null)) break;
            if (p.Text is { } t) o += t.Length;
            else if (p.Keeps) at += p.Count;
            else { o -= Math.Min(-(long)p.Count, index - at); at -= p.Count; }
        }
        return (int)o;
    }

    /// <summary>The line a position is in, from 0.</summary>
    public static int LineOf(string text, int index) => text.AsSpan(0, Math.Min(index, text.Length)).Count('\n');

    private sealed class Json : JsonConverter<Op>
    {
        public override Op Read(ref Utf8JsonReader r, Type type, JsonSerializerOptions options)
        {
            if (r.TokenType != JsonTokenType.StartArray) throw new JsonException();
            var op = new Op();
            while (r.Read() && r.TokenType != JsonTokenType.EndArray)
            {
                // As it was sent, not joined: transform must see the same parts as the sender.
                if (r.TokenType == JsonTokenType.String && r.GetString() is { Length: > 0 } s && !s.Contains('\r')) op.parts.Add(new(0, s));
                else if (r.TokenType == JsonTokenType.Number && r.TryGetInt32(out var n) && n is not (0 or int.MinValue)) op.parts.Add(new(n, null));
                else throw new JsonException();
            }
            return op;
        }
        public override void Write(Utf8JsonWriter w, Op op, JsonSerializerOptions options)
        {
            w.WriteStartArray();
            foreach (var p in op.parts) if (p.Text is { } t) w.WriteStringValue(t); else w.WriteNumberValue(p.Count);
            w.WriteEndArray();
        }
    }
}
