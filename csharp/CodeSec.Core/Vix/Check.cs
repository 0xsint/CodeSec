using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using Acornima;
using Acornima.Ast;
using Acornima.Jsx;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Vix;

public sealed record Problem(int Line, string Message);
public sealed record Unknown(string Name, int Line);
public sealed record Verdict(Problem? Broken, List<Unknown> Names, Unknown? Lost = null);

/// <summary>
/// Looks at a file right after Vix changed it, so that her mistakes come back to her at once instead of to the user:
/// code that no longer parses, and names that nothing defines.
/// </summary>
public static class Check
{
    private static readonly HashSet<string> Globals = [.. Prompts.Data.Globals];

    /// <summary>What a JavaScript text has wrong, or the names it uses that it never defines, wherever that would be.</summary>
    public static Verdict JavaScript(string text)
    {
        Program? tree = null;
        Problem? wrong = null;
        foreach (var module in new[] { true, false })
        {
            var parser = new JsxParser(new JsxParserOptions { AllowReturnOutsideFunction = true, AllowAwaitOutsideFunction = module });
            try { tree = module ? parser.ParseModule(text) : parser.ParseScript(text); break; }
            catch (ParseErrorException e) { wrong = new(e.LineNumber, e.Description ?? e.Message); } // perhaps the other kind
        }
        if (tree is null) return new(wrong, []);
        var bound = new HashSet<string>();
        var used = new Dictionary<string, int>();
        void Bind(Node? p)
        {
            switch (p)
            {
                case Identifier i: bound.Add(i.Name); break;
                case ObjectPattern o: foreach (var q in o.Properties) Bind(q is RestElement r ? r.Argument : ((AssignmentProperty)q).Value); break;
                case ArrayPattern a: foreach (var q in a.Elements) Bind(q); break;
                case AssignmentPattern d: Bind(d.Left); break;
                case RestElement r: Bind(r.Argument); break;
            }
        }
        void Walk(Node node, Node? parent)
        {
            switch (node)
            {
                case VariableDeclarator v: Bind(v.Id); break;
                case IFunction f: Bind(f.Id); foreach (var p in f.Params) Bind(p); break;
                case IClass c: Bind(c.Id); break;
                case ImportDeclarationSpecifier s: Bind(s.Local); return;
                case CatchClause c: Bind(c.Param); break;
                case AssignmentExpression { Left: Identifier left }: bound.Add(left.Name); break; // makes a global in old scripts
            }
            if (node is Identifier id)
            {
                var onlyName = parent switch
                {
                    MemberExpression m => m.Property == node && !m.Computed,
                    IProperty p => p.Key == node && !p.Computed && !(parent is Property { Shorthand: true }),
                    LabeledStatement or BreakStatement or ContinueStatement or MetaProperty or ExportSpecifier or ExportAllDeclaration => true,
                    UnaryExpression u => u.Operator == Operator.TypeOf,
                    _ => false,
                };
                if (!onlyName) used.TryAdd(id.Name, id.Location.Start.Line);
            }
            foreach (var child in node.ChildNodes) Walk(child, node);
        }
        Walk(tree, null);
        return new(null, [.. used.Where(u => !bound.Contains(u.Key) && !Globals.Contains(u.Key)).Select(u => new Unknown(u.Key, u.Value))]);
    }

    /// <summary>What Python itself says. null without Python.</summary>
    private static async Task<Verdict?> Python(string text)
    {
        if ((Running.Which("python") ?? Running.Which("python3")) is not { } bin) return null;
        using var p = new Process { StartInfo = new(bin, ["-I", "-c", Prompts.Data.Python]) { CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardInputEncoding = new UTF8Encoding(false), StandardOutputEncoding = Encoding.UTF8 } };
        using var limit = new CancellationTokenSource(5000);
        try
        {
            p.Start();
            var said = p.StandardOutput.ReadToEndAsync(limit.Token);
            _ = p.StandardError.ReadToEndAsync(limit.Token).ContinueWith(t => t.Exception, TaskScheduler.Default);
            await p.StandardInput.WriteAsync(text.AsMemory(), limit.Token);
            p.StandardInput.Close();
            using var json = JsonDocument.Parse(await said);
            var r = json.RootElement;
            if (r.TryGetProperty("message", out var message)) return new(new(r.GetProperty("line").GetInt32(), message.GetString() ?? ""), []);
            var lines = text.Split('\n');
            return new(null, [.. r.GetProperty("names").EnumerateArray().Select(n => n.GetString()!).Select(n => new Unknown(n, Array.FindIndex(lines, l => l.Has($@"(?<![\w.]){Regex.Escape(n)}(?!\w)")) + 1))]);
        }
        catch (Exception e) when (e is IOException or JsonException or OperationCanceledException or System.ComponentModel.Win32Exception)
        {
            try { p.Kill(true); } catch (InvalidOperationException) { /* it had ended, or never began */ }
            return null;
        }
    }

    public static async Task<Verdict> Look(string file, string text)
    {
        if (file.Has(@"\.pyw?$", "i") && await Python(text) is { } said) return said;
        if (file.Has(@"\.[cm]?jsx?$", "i")) return JavaScript(text);
        if (file.EndsWith(".json", StringComparison.OrdinalIgnoreCase))
            try { using var _ = JsonDocument.Parse(text, new() { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true }); }
            catch (JsonException e) { return new(new((int)(e.LineNumber ?? 0) + 1, "this is not valid JSON"), []); }
        return new(null, []);
    }

    /// <summary>What is wrong with the text after a change and was not before it (null for a new file).</summary>
    public static async Task<Verdict> Compare(string file, string? before, string after)
    {
        var now = await Look(file, after);
        if (now.Broken is null && now.Names.Count == 0) return now;
        var then = string.IsNullOrEmpty(before) ? new(null, []) : await Look(file, before);
        if (then.Broken is not null) return new(null, now.Names); // it may take several steps to mend
        var names = now.Names.Where(n => then.Names.All(o => o.Name != n.Name)).ToList();
        // The file used and defined this name before, and now only uses it: the change took away the line that it came from.
        var lost = string.IsNullOrEmpty(before) ? null : names.Find(n => before.Has($@"(?<![\w$.]){Regex.Escape(n.Name)}(?![\w$])"));
        return new(now.Broken, names, lost);
    }
}

/// <summary>What Vix is told, from Data/vix.json, which scripts/rules-json.js writes.</summary>
public sealed record Prompts(Dictionary<string, string> Texts, [property: System.Text.Json.Serialization.JsonPropertyName("prompts")] Dictionary<string, string> Kinds, List<Prompts.Message> Example, Dictionary<string, string> How,
    List<string> Sounds, Dictionary<string, List<string>> Needed, string Python, List<string> Globals, Dictionary<string, Pattern> Patterns)
{
    public sealed record Message(string Role, string Content);
    public static readonly Prompts Data = Resources.Json<Prompts>("vix.json");
    public static bool Fits(string pattern, string text) => text.Has(Data.Patterns[pattern].Source, Data.Patterns[pattern].Flags);
}
