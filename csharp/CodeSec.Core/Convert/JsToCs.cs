using System.Globalization;
using System.Text;
using Acornima;
using Acornima.Ast;

namespace CodeSec.Core.Extensions;

/// <summary>Something that C# cannot do in the same way. The file it is in stays JavaScript.</summary>
public sealed class NotConvertedException(string reason, int line) : Exception(reason) { public int Line => line; }

/// <summary>
/// Turns one JavaScript file into C#. Every value is a "V", which behaves as in JavaScript (see Runtime/Js.cs), and the
/// code keeps its shape, names and comments. What it does must be the same: if that is not sure, it is not converted.
/// </summary>
public sealed class JsToCs
{
    private enum T { V, Bool, Text, Number }
    /// <summary>A C# expression. Level is how tightly it holds together, as in C#: 0 for one that needs no brackets.</summary>
    private readonly record struct X(string C, T Type = T.V, int Level = 0);
    /// <summary>Where functions go that cannot be written inside an expression.</summary>
    private sealed class Frame { public readonly List<string> Functions = [], Variables = []; }
    private sealed record Around(bool Async, bool Generator, string Self, string? Class, bool Module = false);

    private readonly Names names;
    private readonly string source;
    private readonly List<Comment> comments = [];
    private readonly bool isModule;
    private readonly Stack<Frame> frames = new();
    private Around around = new(false, false, "Undefined", null, true);
    private StringBuilder o = new();
    private List<string>? guards; // of the "?." around
    private int indent = 2;
    private string? label;
    private readonly HashSet<string> labels = [];
    private bool inFinally;

    /// <summary>The body of a method for the file's code. Throws <see cref="NotConvertedException"/> or, for JavaScript with mistakes, <see cref="ParseErrorException"/>.</summary>
    public static string Convert(string source, bool? module = null) => new JsToCs(source, module).o.ToString();

    /// <summary>The files that a file loads, as they are written there.</summary>
    public static IEnumerable<string> Loads(string source, bool? module = null)
    {
        foreach (var n in Parse(source, module, null).DescendantNodesAndSelf())
            if (n is CallExpression { Callee: Identifier { Name: "require" }, Arguments: [StringLiteral s, ..] }) yield return s.Value;
            else if ((n is ImportDeclaration i ? i.Source : n is ExportNamedDeclaration e ? e.Source : n is ExportAllDeclaration a ? a.Source : (n as ImportExpression)?.Source as StringLiteral) is { } from) yield return from.Value;
    }
    private static Program Parse(string source, bool? module, OnCommentHandler? onComment)
    {
        var options = new ParserOptions { AllowReturnOutsideFunction = true, AllowHashBang = true, OnComment = onComment };
        if (module == true) return new Parser(options).ParseModule(source);
        try { return new Parser(options).ParseScript(source); }
        catch (ParseErrorException) when (module is null) { return new Parser(options with { AllowReturnOutsideFunction = false }).ParseModule(source); }
    }

    private JsToCs(string source, bool? module)
    {
        this.source = source;
        var program = Parse(source, module, (in Comment c) => comments.Add(c));
        comments = [.. comments.DistinctBy(c => c.Start).OrderBy(c => c.Start)];
        isModule = program is Module;
        names = new(program, "module", "exports", "require", "__filename", "__dirname");
        if (isModule) Line("exports[\"__esModule\"] = true;");
        frames.Push(new());
        var body = Body(program.Body, names.Scopes[program], 0);
        Finish(body);
    }

    /* ---------------- writing ---------------- */
    private static NotConvertedException No(string reason, Node at) => new(reason, at.Location.Start.Line);
    private void Line(string s) => o.Append(' ', indent * 4).Append(s).Append('\n');
    private string Temp(string name = "t") => names.Unique(name);
    /// <summary>What is written meanwhile, instead of adding it to the file.</summary>
    private string Aside(Action write)
    {
        var before = o;
        o = new();
        try { write(); return o.ToString(); } finally { o = before; }
    }
    private void Finish(string body)
    {
        var f = frames.Pop();
        if (f.Variables.Count > 0) Line($"V {string.Join(", ", f.Variables.Select(v => $"{v} = Undefined"))};");
        o.Append(body);
        foreach (var g in f.Functions) o.Append(g);
    }
    /// <summary>A block with its own names. "before" is written first in it.</summary>
    private void Block(IEnumerable<Node> body, Scope scope, int start, Action? before = null, Action? after = null)
    {
        Line("{");
        indent++;
        frames.Push(new());
        Finish(Aside(() => before?.Invoke()) + Body(body, scope, start) + Aside(() => after?.Invoke()));
        indent--;
        Line("}");
    }
    private void Block(Statement s, Action? before = null, Action? after = null)
    {
        if (s is BlockStatement b) Block(b.Body, names.Scopes[b], b.Start, before, after);
        else Block([s], new(null, s, null!), s.Start, before, after);
    }

    private string Body(IEnumerable<Node> list, Scope scope, int start) => Aside(() =>
    {
        // Functions can be called before the line they are written in, so they come first.
        var all = list.ToList();
        static bool Early(Node n) => n is FunctionDeclaration or ExportNamedDeclaration { Declaration: FunctionDeclaration } or ExportDefaultDeclaration { Declaration: FunctionDeclaration } or ImportDeclaration;
        List<Node> order = [.. all.Where(n => n is ImportDeclaration), .. all.Where(n => Early(n) && n is not ImportDeclaration), .. all.Where(n => !Early(n))];
        var place = order.Select((n, i) => (n, i)).OrderBy(x => x.n.Start).ToList();
        int At(int pos) { var i = place.FindLastIndex(x => x.n.Start <= pos); return i < 0 ? -1 : place[i].i; }
        var direct = order.Select(n => n is ExportNamedDeclaration { Declaration: { } d } ? d : n is ExportDefaultDeclaration { Declaration: Declaration e } ? e : n)
            .SelectMany(n => n switch { VariableDeclaration v => v.Declarations.SelectMany(d => Names.Bound(d.Id)), FunctionDeclaration { Id: { } id } => [id], ClassDeclaration { Id: { } id } => [id], _ => Enumerable.Empty<Identifier>() }).ToList();
        var here = direct.Select(i => names.Of.GetValueOrDefault(i) ?? Find(scope, i.Name)).Where(v => v is not null && v.Scope == scope).ToHashSet();
        foreach (var v in scope.Names.Values)
        {
            if (v.Declared == 0 || v.End == 0) continue; // parameters and the like
            var mine = At(v.End - 1);
            v.InPlace = here.Contains(v) && v.Declared == 1 && order[mine].End >= v.End && v.Uses.All(u => At(u) is var at && (at > mine || (at == mine && (u >= v.End || direct.Any(d => d.Start == u)))));
            if (!v.InPlace) frames.Peek().Variables.Add(v.Code);
        }
        foreach (var n in order)
        {
            var before = all.Where(x => x.End <= n.Start).Select(x => x.End).Append(start).Max();
            foreach (var c in comments.Where(c => c.Start >= before && c.End <= n.Start)) Note(c);
            Statement(n);
        }
    });
    private static Variable? Find(Scope s, string name) => s.Names.GetValueOrDefault(name);
    private void Note(Comment c)
    {
        var text = source[c.Start..c.End];
        if (text.StartsWith("//#", StringComparison.Ordinal) || c.Kind == CommentKind.HashBang) return;
        foreach (var line in text.Split('\n')) Line(line.Trim() is var t && t.StartsWith('*') ? " " + t : t);
    }

    /* ---------------- statements ---------------- */
    private void Statement(Node n)
    {
        var mine = label;
        label = null;
        switch (n)
        {
            case Directive or EmptyStatement or DebuggerStatement: return;
            case ExpressionStatement e: Effect(e.Expression); return;
            case VariableDeclaration d: Declare(d); return;
            case FunctionDeclaration f: Assign(f.Id!, Function(f, f.Id!.Name).C, true); return;
            case ClassDeclaration c: Assign(c.Id!, Class(c, c.Id!.Name).C, true); return;
            case BlockStatement b: Block(b); return;
            case ReturnStatement r: Return(r); return;
            case IfStatement i:
                Line($"if ({Test(i.Test)})");
                Block(i.Consequent);
                if (i.Alternate is null) return;
                Line("else");
                Block(i.Alternate);
                return;
            case ThrowStatement t: Line($"throw Throw({A(E(t.Argument))});"); return;
            case TryStatement t: Try(t); return;
            case LabeledStatement l:
                var name = names.Unique(l.Label.Name);
                labelNames.Push((l.Label.Name, name, l.Body is ForStatement or ForInStatement or ForOfStatement or WhileStatement or DoWhileStatement));
                label = name;
                Statement(l.Body);
                labelNames.Pop();
                if (labels.Contains($"{name}_break")) Line($"{name}_break: ;");
                return;
            case BreakStatement { Label: { } to }: Line($"goto {To(to, "break")};"); return;
            case ContinueStatement { Label: { } to }: Line($"goto {To(to, "continue")};"); return;
            case BreakStatement: Line("break;"); return;
            case ContinueStatement: Line("continue;"); return;
            case WhileStatement w: Line($"while ({Test(w.Test)})"); Block(w.Body, after: End(mine)); return;
            case DoWhileStatement w:
                Line("do");
                Block(w.Body, after: End(mine));
                Line($"while ({Test(w.Test)});");
                return;
            case ForStatement f: For(f, mine); return;
            case ForInStatement f: Each(f, f.Left, $"Keys({A(E(f.Right))})", f.Body, false, mine); return;
            case ForOfStatement f:
                if (f.Await && !around.Async) throw No("\"for await\" outside of an async function", f);
                Each(f, f.Left, f.Await ? $"IterAsync({A(E(f.Right))})" : $"Iter({A(E(f.Right))})", f.Body, f.Await, mine);
                return;
            case SwitchStatement s: Switch(s); return;
            case ImportDeclaration i: ImportFrom(i); return;
            case ExportNamedDeclaration e: Export(e); return;
            case ExportDefaultDeclaration e:
                if (e.Declaration is Declaration d2 && d2 is FunctionDeclaration { Id: { } } or ClassDeclaration { Id: { } }) { Statement((Statement)e.Declaration); var id = d2 is FunctionDeclaration fd ? fd.Id! : ((ClassDeclaration)d2).Id!; Line($"exports[\"default\"] = {names.Of[id].Code};"); }
                else Line($"exports[\"default\"] = {A(e.Declaration is IFunction df ? Function(df, "default") : e.Declaration is IClass dc ? Class(dc, "default") : E(e.Declaration))};");
                return;
            case ExportAllDeclaration e:
                var all = Temp("all");
                Line($"V {all} = require.Invoke({Text(e.Source.Value)});");
                if (e.Exported is { } called) Line($"exports[{Text(NameOf(called))}] = {all};");
                else Line($"foreach (V key in Keys({all})) if (key != \"default\") exports[key] = {all}[key];");
                return;
            case WithStatement: throw No("\"with\"", n);
            default: throw No(n.TypeText, n);
        }
    }
    private readonly Stack<(string Js, string Cs, bool Loop)> labelNames = new();
    private string To(Identifier l, string what)
    {
        var to = $"{labelNames.First(x => x.Js == l.Name).Cs}_{what}";
        labels.Add(to);
        return to;
    }
    /// <summary>Where "continue label" goes.</summary>
    private Action? End(string? of) => of is null ? null : () => { if (labels.Contains($"{of}_continue")) Line($"{of}_continue: ;"); };

    private void Return(ReturnStatement r)
    {
        if (inFinally) throw No("\"return\" in \"finally\"", r);
        if (around.Generator)
        {
            if (r.Argument is not null) Line($"steps.Result = {C(E(r.Argument))};");
            Line("yield break;");
        }
        else if (around.Module) { if (r.Argument is not null) Effect(r.Argument); Line("return;"); }
        else Line($"return {(r.Argument is null ? "Undefined" : C(E(r.Argument)))};");
    }

    private void Try(TryStatement t)
    {
        if (around.Generator && t.Handler is not null && Within(t.Block).Any(n => n is YieldExpression)) throw No("\"yield\" in \"try\"", t);
        if (around.Generator && Within(t.Handler).Concat(Within(t.Finalizer)).Any(n => n is YieldExpression)) throw No("\"yield\" in \"catch\"", t);
        Line("try");
        Block(t.Block);
        if (t.Handler is { } h)
        {
            var e = h.Param is null ? "" : Temp("error");
            Line(e == "" ? "catch (Exception)" : $"catch (Exception {e})");
            Block(h.Body, h.Param is null ? null : () => Pattern(h.Param, $"Caught({e})", true));
        }
        if (t.Finalizer is null) return;
        Line("finally");
        var before = inFinally;
        inFinally = true;
        if (Within(t.Finalizer).Any(n => n is BreakStatement or ContinueStatement)) throw No("a jump out of \"finally\"", t.Finalizer);
        Block(t.Finalizer);
        inFinally = before;
    }
    /// <summary>Everything inside, without other functions.</summary>
    private static IEnumerable<Node> Within(Node? n) => n is null ? [] : n.ChildNodes.Where(c => c is not IFunction).SelectMany(c => Within(c).Prepend(c));

    private void For(ForStatement f, string? mine)
    {
        var scope = names.Scopes[f];
        var after = End(mine);
        // In JavaScript each turn of the loop has variables of its own, which matters for functions made in it.
        var own = f.Init is VariableDeclaration { Kind: not VariableDeclarationKind.Var } ? scope.Names.Values.Where(v => v.Captured).ToList() : [];
        if (own.Count > 0 && own.Any(v => v.Uses.Any(u => u >= f.Body.Start) && ChangedIn(f.Body, v))) throw No("a loop variable that is changed in the loop and used by a function in it", f);
        var plain = f.Init is null or Expression || (f.Init is VariableDeclaration d && d.Declarations.All(x => x.Id is Identifier));
        string init;
        if (f.Init is VariableDeclaration { Kind: not VariableDeclarationKind.Var } let && plain) init = $"V {string.Join(", ", let.Declarations.Select(x => $"{names.Of.GetValueOrDefault(x.Id, scope.Names[((Identifier)x.Id).Name]).Code} = {(x.Init is null ? "Undefined" : A(E(x.Init)))}"))}";
        else
        {
            if (f.Init is VariableDeclaration { Kind: not VariableDeclarationKind.Var }) foreach (var v in scope.Names.Values) v.InPlace = true;
            if (f.Init is VariableDeclaration any) Declare(any); else if (f.Init is Expression e) Effect(e);
            init = "";
        }
        var test = f.Test is null ? "" : Test(f.Test);
        var update = f.Update is null ? "" : string.Join(", ", (f.Update is SequenceExpression s ? s.Expressions.AsEnumerable() : [f.Update]).Select(Short));
        Line($"for ({init}; {test}; {update})");
        Action? before = null;
        if (own.Count > 0)
        {
            var copies = own.Select(v => (v, v.Code, Copy: names.Unique(v.Name))).ToList();
            before = () => { foreach (var (v, was, copy) in copies) { Line($"V {copy} = {was};"); v.Code = copy; } };
        }
        Block(f.Body, before, after);
    }
    private bool ChangedIn(Node n, Variable v) => n.DescendantNodesAndSelf().Any(c => (c is AssignmentExpression a && Names.Bound(a.Left).Any(i => names.Of.GetValueOrDefault(i) == v)) || (c is UpdateExpression u && u.Argument is Identifier j && names.Of.GetValueOrDefault(j) == v));
    /// <summary>An expression as C# allows it where nothing uses its value.</summary>
    private string Short(Expression e) => e is UpdateExpression or CallExpression or AssignmentExpression { Left: Identifier or MemberExpression } && E(e) is { C: var c } && c[0] != '(' ? c : $"Do({A(E(e))})";

    private void Each(Node f, Node left, string list, Statement body, bool wait, string? mine)
    {
        var scope = names.Scopes[f];
        var loop = $"{(wait ? "await " : "")}foreach (V ";
        if (left is VariableDeclaration { Kind: not VariableDeclarationKind.Var } d && d.Declarations[0].Id is Identifier i && scope.Names[i.Name] is { Assigned: false } v)
        {
            Line($"{loop}{v.Code} in {list})");
            Block(body, after: End(mine));
            return;
        }
        var item = Temp("item");
        Line($"{loop}{item} in {list})");
        var declared = left is VariableDeclaration { Kind: not VariableDeclarationKind.Var };
        if (declared) foreach (var x in scope.Names.Values) x.InPlace = true;
        Block(body, () => Pattern(left is VariableDeclaration l ? l.Declarations[0].Id : left, item, declared, scope), End(mine));
    }

    private void Switch(SwitchStatement s)
    {
        var scope = names.Scopes[s];
        foreach (var v in scope.Names.Values) frames.Peek().Variables.Add(v.Code);
        var tests = s.Cases.Where(c => c.Test is not null).Select(c => c.Test!).ToList();
        var plain = tests.All(t => t is StringLiteral or NumericLiteral) && tests.Select(t => t is StringLiteral x ? x.Value : (object)((NumericLiteral)t).Value).Distinct().Count() == tests.Count;
        string Name(int i) => s.Cases[i].Test is not { } t ? "default" : plain ? $"case {(t is StringLiteral x ? Text(x.Value) : ((NumericLiteral)t).Value.ToString("R", CultureInfo.InvariantCulture) + "d")}" : $"case {i}";
        if (plain) Line($"switch ({P(E(s.Discriminant))}.O)");
        else
        {
            var value = Temp("value");
            Line($"V {value} = {A(E(s.Discriminant))};");
            Line($"switch ({string.Concat(s.Cases.Select((c, i) => c.Test is null ? "" : $"{value} == {Under(E(c.Test), 5)} ? {i} : "))}-1)");
        }
        Line("{");
        indent++;
        for (var i = 0; i < s.Cases.Count; i++)
        {
            var c = s.Cases[i];
            Line($"{Name(i)}:{(plain || c.Test is null ? "" : $" // {source[c.Test.Start..Math.Min(c.Test.End, c.Test.Start + 60)].Split('\n')[0]}")}");
            if (c.Consequent.Count == 0 && i + 1 < s.Cases.Count) continue;
            indent++;
            foreach (var x in c.Consequent) Statement(x);
            if (c.Consequent.LastOrDefault() is not (BreakStatement or ReturnStatement or ThrowStatement or ContinueStatement)) Line(i + 1 < s.Cases.Count ? $"goto {Name(i + 1)};" : "break;");
            indent--;
        }
        indent--;
        Line("}");
    }

    private void Declare(VariableDeclaration d)
    {
        if (d.Kind is VariableDeclarationKind.Using or VariableDeclarationKind.AwaitUsing) throw No("\"using\"", d);
        foreach (var x in d.Declarations)
        {
            if (around.Generator && x.Init is YieldExpression y) { Pattern(x.Id, Yield(y), true); continue; }
            if (x.Id is Identifier id)
            {
                if (x.Init is null && names.Of.GetValueOrDefault(id) is { InPlace: false, Lexical: false }) continue; // "var x;" alone changes nothing
                Assign(id, x.Init is null ? "Undefined" : C(E(x.Init, id.Name)), true);
            }
            else Pattern(x.Id, C(E(x.Init!)), true);
        }
    }
    private Variable? Of(Identifier i, Scope? scope = null) => names.Of.GetValueOrDefault(i) ?? (scope is null ? null : Find(scope, i.Name));
    private void Assign(Identifier i, string value, bool declares, Scope? scope = null)
    {
        var v = Of(i, scope);
        if (v is null) { Line($"Global(\"globalThis\")[{Text(i.Name)}] = {value};"); return; }
        // Parameters and what was caught have no place of their own.
        Line($"{(declares && (v.InPlace || v.End == 0) ? "V " : "")}{v.Code} = {value};");
        foreach (var e in v.Exports) Line($"exports[{Text(e)}] = {v.Code};");
    }
    /// <summary>"const { a, b: [c] } = value" and the same without "const", as lines.</summary>
    private void Pattern(Node p, string value, bool declares, Scope? scope = null) => Take(p, value, (to, from) =>
    {
        if (to is Identifier i) Assign(i, from, declares, scope); else Line($"{E(to).C} = {from};");
    }, (name, from) => Line($"V {name} = {from};"));
    private void Take(Node p, string value, Action<Node, string> give, Action<string, string> hold)
    {
        switch (p)
        {
            case AssignmentPattern d:
                var or = Temp();
                Take(d.Left, $"Got({value}, out var {or}) ? {or} : {Under(E(d.Right, (d.Left as Identifier)?.Name), 11)}", give, hold);
                return;
            case ObjectPattern obj:
                var from = Temp("from");
                hold(from, value);
                var keys = new List<string>();
                foreach (var q in obj.Properties)
                {
                    if (q is RestElement r) { Take(r.Argument, $"Without({string.Join(", ", keys.Prepend(from))})", give, hold); continue; }
                    var prop = (Property)q;
                    var key = Key(prop.Key, prop.Computed);
                    keys.Add(key);
                    Take(prop.Value, $"{from}[{key}]", give, hold);
                }
                return;
            case ArrayPattern list:
                var items = Temp("items");
                hold(items, $"List({value}{(list.Elements.Any(e => e is RestElement) ? "" : $", {list.Elements.Count}")})");
                for (var i = 0; i < list.Elements.Count; i++)
                    if (list.Elements[i] is RestElement rest) Take(rest.Argument, $"{items}.Call(\"slice\", {i})", give, hold);
                    else if (list.Elements[i] is { } e) Take(e, $"{items}[{i}]", give, hold);
                return;
            default: give(p, value); return;
        }
    }

    private void ImportFrom(ImportDeclaration d)
    {
        var from = Temp(d.Specifiers.OfType<ImportNamespaceSpecifier>().FirstOrDefault()?.Local.Name ?? $"from_{Path.GetFileNameWithoutExtension(d.Source.Value)}");
        Line($"V {from} = require.Invoke({Text(d.Source.Value)});");
        foreach (var s in d.Specifiers)
            names.Of[s.Local].Code = s switch { ImportNamespaceSpecifier => from, ImportDefaultSpecifier => $"Default({from})", ImportSpecifier { Imported: var i } => $"{from}[{Text(NameOf(i))}]", _ => throw No(s.TypeText, s) };
    }
    private static string NameOf(Node n) => n is Identifier i ? i.Name : ((StringLiteral)n).Value;
    private void Export(ExportNamedDeclaration e)
    {
        if (e.Declaration is { } d)
        {
            var ids = d is VariableDeclaration v ? v.Declarations.SelectMany(x => Names.Bound(x.Id)).ToList() : [d is FunctionDeclaration f ? f.Id! : ((ClassDeclaration)d).Id!];
            foreach (var i in ids) Find(names.Scopes.Values.First(), i.Name)!.Exports.Add(i.Name);
            Statement(d);
        }
        var from = e.Source is null ? "" : Temp("from");
        if (e.Source is not null) Line($"V {from} = require.Invoke({Text(e.Source.Value)});");
        foreach (var s in e.Specifiers)
        {
            var called = Text(NameOf(s.Exported));
            if (e.Source is not null) { Line($"exports[{called}] = {(NameOf(s.Local) == "default" ? $"Default({from})" : $"{from}[{Text(NameOf(s.Local))}]")};"); continue; }
            var mine = names.Of[s.Local];
            mine.Exports.Add(NameOf(s.Exported));
            // It may get its value, or another one, after this.
            Line($"exports[{called}] = {mine.Code};");
        }
    }

    /// <summary>An expression of which only the effect matters.</summary>
    private void Effect(Expression e)
    {
        switch (e)
        {
            case ParenthesizedExpression p: Effect(p.Expression); return;
            case SequenceExpression s: foreach (var x in s.Expressions) Effect(x); return;
            case Literal or ThisExpression: return;
            case NonUpdateUnaryExpression { Operator: Operator.Void } u: Effect(u.Argument); return;
            case NonUpdateUnaryExpression { Operator: Operator.LogicalNot, Argument: CallExpression } u: Effect(u.Argument); return; // !function () {}()
            case LogicalExpression { Operator: Operator.LogicalAnd or Operator.LogicalOr } l:
                Line(l.Operator == Operator.LogicalAnd ? $"if ({Test(l.Left)})" : $"if (!{Under(Bool(l.Left), 1)})");
                Inside(() => Effect(l.Right));
                return;
            case ConditionalExpression c:
                Line($"if ({Test(c.Test)})");
                Inside(() => Effect(c.Consequent));
                Line("else");
                Inside(() => Effect(c.Alternate));
                return;
            case YieldExpression y:
                if (around.Async) { Line($"await Await({(y.Argument is null ? "Undefined" : A(E(y.Argument)))});"); return; }
                if (!around.Generator) throw No("\"yield\" here", y);
                Yield(y);
                return;
            case AssignmentExpression { Operator: Operator.Assignment, Right: YieldExpression y, Left: Identifier or DestructuringPattern } a when around.Generator:
                Pattern(a.Left, Yield(y), false);
                return;
            case AssignmentExpression { Operator: Operator.Assignment, Left: DestructuringPattern p } a: Pattern(p, C(E(a.Right)), false); return;
            case AssignmentExpression { Operator: Operator.Assignment, Left: Identifier i } a: Assign(i, C(E(a.Right, i.Name)), false); return;
            case ChainExpression c:
                var outer = guards;
                guards = [];
                var made = E(c.Expression);
                var when = string.Join(" && ", guards);
                guards = outer;
                Line($"if ({when})");
                Inside(() => Line(c.Expression is CallExpression && made.C[0] != '(' ? $"{made.C};" : $"Do({made.C});"));
                return;
            case AwaitExpression w when around.Async: Line($"await Await({A(E(w.Argument))});"); return;
        }
        var x2 = E(e);
        Line(e is CallExpression or NewExpression or UpdateExpression or AssignmentExpression && x2.Level is 0 or 1 or 13 && x2.C[0] != '(' ? $"{x2.C};" : $"Do({A(x2)});");
    }
    /// <summary>Hands out a value. Returns what the generator gets for it.</summary>
    private string Yield(YieldExpression y)
    {
        if (!y.Delegate) { Line($"yield return {(y.Argument is null ? "Undefined" : C(E(y.Argument)))};"); return "steps.Sent"; }
        var (item, inner) = (Temp("item"), Temp("inner"));
        Line($"V {inner} = Each({A(E(y.Argument!))});");
        Line($"foreach (V {item} in Iter({inner}))");
        Inside(() => { Line($"yield return {item};"); Line($"Pass({inner}, steps.Sent);"); });
        return $"ResultOf({inner})";
    }
    private void Inside(Action write) { Line("{"); indent++; write(); indent--; Line("}"); }

    /* ---------------- expressions ---------------- */
    /// <summary>With brackets if it holds less tightly than "level" needs.</summary>
    private static string Under(X x, int level) => x.Level > level ? $"({x.C})" : x.C;
    /// <summary>As a V that something can be done with: "x.Call(...)".</summary>
    private static string P(X x) => x.Type == T.V ? Under(x, 0) : $"((V){Under(x, 0)})";
    /// <summary>As a V beside an operator.</summary>
    private static string Side(X x, int level) => x.Type == T.V ? Under(x, level) : $"(V){Under(x, 0)}";
    /// <summary>As an argument. "f(a < b, c > (d))" would mean something else in C#.</summary>
    private static string A(X x) => x.Level is 5 or 12 ? $"({C(x)})" : C(x);
    private static string C(X x) => x.C;
    private string Test(Node n) { var x = Bool(n, true); return x.C; }
    /// <summary>As a bool. In "if (x)" the V itself will do.</summary>
    private X Bool(Node n, bool alone = false)
    {
        while (n is ParenthesizedExpression p) n = p.Expression;
        if (n is LogicalExpression { Operator: Operator.LogicalAnd or Operator.LogicalOr } l)
        {
            var (sign, level) = l.Operator == Operator.LogicalAnd ? ("&&", 10) : ("||", 11);
            return new($"{Under(Bool(l.Left), level)} {sign} {Under(Bool(l.Right), level)}", T.Bool, level);
        }
        if (n is NonUpdateUnaryExpression { Operator: Operator.LogicalNot } u) return new($"!{Under(Bool(u.Argument), 1)}", T.Bool, 1);
        var x = E(n);
        return x.Type == T.Bool || (alone && x.Type == T.V) ? x : new($"True({A(x)})", T.Bool);
    }

    private static string Text(string s)
    {
        var made = new StringBuilder("\"");
        foreach (var c in s) made.Append(c switch { '"' => "\\\"", '\\' => "\\\\", '\n' => "\\n", '\r' => "\\r", '\t' => "\\t", _ when c < ' ' || c is '\u007f' or '\u0085' or '\u2028' or '\u2029' or '\ufeff' || char.IsSurrogate(c) || char.GetUnicodeCategory(c) == UnicodeCategory.Format => $"\\u{(int)c:x4}", _ => c.ToString() });
        return made.Append('"').ToString();
    }
    private static X Number(double d) => d == Math.Floor(d) && Math.Abs(d) <= int.MaxValue ? new(((int)d).ToString(CultureInfo.InvariantCulture), T.Number) : double.IsInfinity(d) ? new("double.PositiveInfinity", T.Number) : new($"{d.ToString("R", CultureInfo.InvariantCulture)}d", T.Number);
    private string Key(Node key, bool computed) => computed ? C(E(key)) : key switch
    {
        Identifier i => Text(i.Name), PrivateIdentifier p => $"\"\\0#{p.Name}\"", StringLiteral s => Text(s.Value), NumericLiteral n => C(Number(n.Value)), BigIntLiteral b => Text(b.BigInt), _ => throw No(key.TypeText, key),
    };
    private string Arguments(in NodeList<Expression> list) => list.Any(a => a is SpreadElement)
        ? $"Args({string.Join(", ", list.Select(a => a is SpreadElement s ? $"Spread({A(E(s.Argument))})" : A(E(a))))})"
        : string.Join(", ", list.Select(a => A(E(a))));

    /// <param name="n">The expression.</param>
    /// <param name="name">What a function or class without a name is called: the variable it goes into.</param>
    private X E(Node n, string? name = null)
    {
        switch (n)
        {
            case ParenthesizedExpression p: return E(p.Expression, name);
            case Identifier i:
                if (names.Of.TryGetValue(i, out var v)) return new(v.Code);
                return i.Name switch { "undefined" => new("Undefined"), "arguments" when names.Functions.Count > 0 && !around.Module => new("arguments"), _ => new($"Global({Text(i.Name)})") };
            case StringLiteral s: return new(Text(s.Value), T.Text);
            case NumericLiteral d: return Number(d.Value);
            case BooleanLiteral b: return new(b.Value ? "true" : "false", T.Bool);
            case NullLiteral: return new("Null");
            case RegExpLiteral r: return new($"Regex({Text(r.RegExp.Pattern)}, {Text(r.RegExp.Flags)})");
            case BigIntLiteral b: return new($"Global(\"BigInt\").Invoke({Text(b.BigInt)})");
            case ThisExpression: return new(around.Self == "Undefined" && around.Module && !isModule ? "exports" : around.Self);
            case TemplateLiteral t: return Template(t);
            case TaggedTemplateExpression t:
                var parts = string.Join(", ", new[] { $"Tag([{string.Join(", ", t.Quasi.Quasis.Select(q => q.Value.Cooked is { } c ? Text(c) : "Undefined"))}], [{string.Join(", ", t.Quasi.Quasis.Select(q => Text(q.Value.Raw)))}])" }.Concat(t.Quasi.Expressions.Select(e => A(E(e)))));
                return t.Tag is MemberExpression { Object: not Super } m0 ? new($"{P(E(m0.Object))}.Call({Key(m0.Property, m0.Computed)}, {parts})") : new($"{P(E(t.Tag))}.Invoke({parts})");
            case ArrayExpression a:
                if (a.Elements.Any(e => e is SpreadElement)) return new($"Arr(Args({string.Join(", ", a.Elements.Select(e => e is SpreadElement s ? $"Spread({A(E(s.Argument))})" : e is null ? "Undefined" : A(E(e))))}))");
                return new($"Arr({Many(a.Elements.Select(e => e is null ? (Func<string>)(() => "Undefined") : () => A(E(e))), a)})");
            case ObjectExpression ob: return Object(ob);
            case IFunction f: return Function(f, (f.Id as Identifier)?.Name ?? name ?? "");
            case IClass c: return Class(c, c.Id?.Name ?? name ?? "");
            case MemberExpression m: return Member(m);
            case ChainExpression c: return Guarded(() => E(c.Expression), "Undefined");
            case CallExpression c: return Call(c);
            case NewExpression w: return new($"{P(E(w.Callee))}.New({Arguments(w.Arguments)})");
            case ImportExpression i: return new($"Import(require, {A(E(i.Source))})");
            case MetaProperty { Meta.Name: "import" }: return new("Obj((\"url\", Global(\"require\").Invoke(\"url\").Call(\"pathToFileURL\", filename)[\"href\"]), (\"filename\", filename), (\"dirname\", dirname))");
            case MetaProperty: throw No("\"new.target\"", n);
            case SequenceExpression s: return new($"Seq({string.Join(", ", s.Expressions.Select(e => A(E(e))))})");
            case AwaitExpression w: return around.Async ? new($"(await Await({A(E(w.Argument))}))") : throw No("\"await\" outside of a function", w);
            case YieldExpression y: return around.Async && !around.Generator ? new($"(await Await({(y.Argument is null ? "Undefined" : A(E(y.Argument)))}))") : throw No("\"yield\" inside an expression", y);
            case ConditionalExpression c:
                var (test, yes, no) = (Bool(c.Test, true), E(c.Consequent), E(c.Alternate));
                return yes.Type == no.Type && yes.Type != T.Number ? new($"{Under(test, 11)} ? {Under(yes, 11)} : {Under(no, 12)}", yes.Type, 12)
                    : new($"{Under(test, 11)} ? {Side(yes, 11)} : {Under(no, 12)}", T.V, 12);
            case LogicalExpression l: return Logical(l);
            case BinaryExpression b: return Binary(b);
            case UpdateExpression u:
                if (Exported(u.Argument)) return Counted(u);
                return Target(u.Argument) is var t2 && u.Operator == Operator.Increment ? new(u.Prefix ? $"++{t2}" : $"{t2}++", T.V, 1) : new(u.Prefix ? $"--{t2}" : $"{t2}--", T.V, 1);
            case UnaryExpression u: return Unary(u);
            case AssignmentExpression a: return Set(a);
            case Super: throw No("\"super\" here", n);
            default: throw No(n.TypeText, n);
        }
    }
    private bool Exported(Node n) => n is Identifier i && names.Of.GetValueOrDefault(i) is { Exports.Count: > 0 };
    private X Counted(UpdateExpression u)
    {
        var v = names.Of[u.Argument];
        var next = $"{v.Code} = {v.Code} {(u.Operator == Operator.Increment ? "-" : "+")} -1";
        return new($"({string.Concat(v.Exports.Select(e => $"exports[{Text(e)}] = "))}{next}){(u.Prefix ? "" : u.Operator == Operator.Increment ? " - 1" : " + 1")}", T.V, 3);
    }

    /// <summary>A list, on lines of its own if it was so in JavaScript.</summary>
    private string Many(IEnumerable<Func<string>> items, Node n)
    {
        if (n.Location.Start.Line == n.Location.End.Line) return string.Join(", ", items.Select(i => i()));
        indent++;
        var made = items.Select(i => $"\n{new string(' ', indent * 4)}{i()}").ToList();
        indent--;
        return made.Count == 0 ? "" : $"{string.Join(",", made)}\n{new string(' ', indent * 4)}";
    }

    private X Template(TemplateLiteral t)
    {
        if (t.Expressions.Count == 0) return new(Text(t.Quasis[0].Value.Cooked!), T.Text);
        var made = new StringBuilder("$\"");
        for (var i = 0; i < t.Quasis.Count; i++)
        {
            made.Append(Text(t.Quasis[i].Value.Cooked!)[1..^1].Replace("{", "{{").Replace("}", "}}"));
            if (i >= t.Expressions.Count) continue;
            var x = E(t.Expressions[i]);
            var c = x.Type is T.V or T.Text ? x.C : P(x);
            made.Append('{').Append(c.All(ch => char.IsLetterOrDigit(ch) || ch is '_' or '.') ? c : $"({c})").Append('}');
        }
        return new(made.Append('"').ToString(), T.Text);
    }

    private X Object(ObjectExpression ob)
    {
        var parts = new List<string>();
        var group = new List<Func<string>>();
        var accessors = new List<(string How, string Key, string Function)>();
        Node? above = null;
        void Close() { if (group.Count > 0) { var g = group.ToList(); parts.Add($"Obj({Many(g, ob)})"); group.Clear(); } }
        foreach (var q in ob.Properties)
        {
            if (q is SpreadElement s) { Close(); parts.Add(A(E(s.Argument))); continue; }
            var p = (Property)q;
            if (!p.Computed && p.Key is Identifier { Name: "__proto__" } or StringLiteral { Value: "__proto__" } && p is ObjectProperty { Method: false, Shorthand: false }) { above = p.Value; continue; }
            var called = p.Computed ? "" : p.Key is Identifier i ? i.Name : p.Key is StringLiteral l ? l.Value : "";
            if (p.Kind is PropertyKind.Get or PropertyKind.Set) { accessors.Add((p.Kind == PropertyKind.Get ? "Getter" : "Setter", Key(p.Key, p.Computed), C(Method((IFunction)p.Value, called, null)))); continue; }
            group.Add(() => $"({Key(p.Key, p.Computed)}, {A(p is ObjectProperty { Method: true } ? Method((IFunction)p.Value, called, null) : E(p.Value, called))})");
        }
        Close();
        var made = parts.Count == 0 ? "Obj()" : parts.Count == 1 && ob.Properties[0] is not SpreadElement ? parts[0] : $"Merge({string.Join(", ", parts)})";
        foreach (var (how, key, function) in accessors) made = $"{how}({made}, {key}, {function})";
        if (above is not null) made = $"Global(\"Object\").Call(\"setPrototypeOf\", {made}, {A(E(above))})";
        return new(made);
    }

    private X Guarded(Func<X> inside, string or)
    {
        var outer = guards;
        guards = [];
        try
        {
            var x = inside();
            return guards.Count == 0 ? x : new($"{string.Join(" && ", guards)} ? {Side(x, 11)} : {or}", T.V, 12);
        }
        finally { guards = outer; }
    }
    /// <summary>What "?." is asked of: the rest is only done if it is there.</summary>
    private string Held(X x, bool optional)
    {
        if (!optional) return P(x);
        var t = Temp();
        guards!.Add($"Has({A(x)}, out var {t})");
        return t;
    }
    private X Member(MemberExpression m) => m.Object is Super
        ? around.Class is { } c ? new($"{c}.SuperGet({around.Self}, {Key(m.Property, m.Computed)})") : throw No("\"super\" in an object", m)
        : new($"{Held(E(m.Object), m.Optional)}[{Key(m.Property, m.Computed)}]");

    private X Call(CallExpression c)
    {
        var callee = c.Callee;
        while (callee is ParenthesizedExpression p) callee = p.Expression;
        string Args() => Arguments(c.Arguments);
        string More() => c.Arguments.Count == 0 ? "" : $", {Args()}";
        switch (callee)
        {
            case Super: return new($"{around.Class}.SuperNew({around.Self}{More()})");
            case MemberExpression { Object: Super } s: return around.Class is { } k ? new($"{k}.SuperCall({around.Self}, {Key(s.Property, s.Computed)}{More()})") : throw No("\"super\" in an object", c);
            case Identifier { Name: "eval" } i when !names.Of.ContainsKey(i): throw No("\"eval\"", c);
            // What TypeScript makes of async functions for older versions of JavaScript: __awaiter(this, void 0, void 0, function* () { ... }).
            // Packed files have another name for it, but nothing else looks like this.
            case Identifier or MemberExpression when c.Arguments is [var self, NonUpdateUnaryExpression { Operator: Operator.Void } or Identifier { Name: "arguments" }, NonUpdateUnaryExpression { Operator: Operator.Void } or Identifier, FunctionExpression { Generator: true, Params.Count: 0 } body]:
                return new($"{C(Function(body, "", asAsync: true))}.CallOn({A(E(self))})");
            case SequenceExpression { Expressions: [NumericLiteral, var only] }: return new($"{P(E(only))}.Invoke({Args()})");
            case MemberExpression m when c.Optional:
                var (at, f) = (Temp(), Temp());
                var from = Held(E(m.Object), m.Optional);
                guards!.Add($"Has(Let(out var {at}, {from})[{Key(m.Property, m.Computed)}], out var {f})");
                return new($"{f}.CallOn({at}{(c.Arguments.Any(a => a is SpreadElement) ? $", {Args()}" : More())})");
            case MemberExpression m:
                var target = Held(E(m.Object), m.Optional);
                return new($"{target}.Call({Key(m.Property, m.Computed)}{More()})");
            default: return new($"{Held(E(callee), c.Optional)}.Invoke({Args()})");
        }
    }

    private X Logical(LogicalExpression l)
    {
        var (a, b) = (E(l.Left), E(l.Right));
        var (and, level) = l.Operator == Operator.LogicalAnd ? (true, 10) : (false, 11);
        if (a.Type == T.Bool && b.Type == T.Bool && l.Operator != Operator.NullishCoalescing) return new($"{Under(a, level)} {(and ? "&&" : "||")} {Under(b, level)}", T.Bool, level);
        var t = Temp();
        var test = $"{(l.Operator == Operator.NullishCoalescing ? "Has" : "Is")}({A(a)}, out var {t})";
        return new(and ? $"{test} ? {Side(b, 11)} : {t}" : $"{test} ? {t} : {Under(b, 11)}", T.V, 12);
    }

    private static readonly Dictionary<Operator, (string Sign, int Level)> Signs = new()
    {
        [Operator.Multiplication] = ("*", 2), [Operator.Division] = ("/", 2), [Operator.Remainder] = ("%", 2), [Operator.Addition] = ("+", 3), [Operator.Subtraction] = ("-", 3),
        [Operator.LeftShift] = ("<<", 4), [Operator.RightShift] = (">>", 4), [Operator.UnsignedRightShift] = (">>>", 4),
        [Operator.LessThan] = ("<", 5), [Operator.LessThanOrEqual] = ("<=", 5), [Operator.GreaterThan] = (">", 5), [Operator.GreaterThanOrEqual] = (">=", 5),
        [Operator.BitwiseAnd] = ("&", 7), [Operator.BitwiseXor] = ("^", 8), [Operator.BitwiseOr] = ("|", 9),
    };
    private X Binary(BinaryExpression b)
    {
        if (b.Operator == Operator.In && b.Left is PrivateIdentifier own) return new($"In({Key(own, false)}, {A(E(b.Right))})", T.Bool);
        var (l, r) = (E(b.Left), E(b.Right));
        switch (b.Operator)
        {
            case Operator.StrictEquality or Operator.StrictInequality:
                var sign = b.Operator == Operator.StrictEquality ? "==" : "!=";
                return new($"{(r.Type == T.V ? Under(l, 5) : Side(l, 5))} {sign} {Under(r, 5)}", T.Bool, 6);
            case Operator.Equality or Operator.Inequality:
                var not = b.Operator == Operator.Equality ? "" : "!";
                if (b.Right is NullLiteral || r.C == "Undefined") return new($"{not}{P(l)}.Nullish", T.Bool, not == "" ? 0 : 1);
                return new($"{not}Loose({A(l)}, {A(r)})", T.Bool, not == "" ? 0 : 1);
            case Operator.Exponentiation: return new($"Pow({A(l)}, {A(r)})");
            case Operator.In: return new($"In({A(l)}, {A(r)})", T.Bool);
            case Operator.InstanceOf: return new($"InstanceOf({A(l)}, {A(r)})", T.Bool);
        }
        var (s, level) = Signs[b.Operator];
        var type = level == 5 ? T.Bool : T.V;
        if (s == "+" && l.Type == T.Text && r.Type == T.Text) return new($"{Under(l, 3)} + {Under(r, 2)}", T.Text, 3);
        return new($"{(r.Type == T.V && level != 4 ? Under(l, level) : Side(l, level))} {s} {Under(r, level - 1)}", type, level);
    }

    private X Unary(UnaryExpression u)
    {
        switch (u.Operator)
        {
            case Operator.LogicalNot: return new($"!{Under(Bool(u.Argument), 1)}", T.Bool, 1);
            case Operator.TypeOf: return new($"TypeOf({A(E(u.Argument))})", T.Text);
            case Operator.Void: return u.Argument is Literal ? new("Undefined") : new($"Void({A(E(u.Argument))})");
            case Operator.Delete:
                var what = u.Argument is ChainExpression c ? c.Expression : u.Argument;
                return what is MemberExpression { Object: not Super } m ? Guarded(() => new($"Delete({Held(E(m.Object), m.Optional)}, {Key(m.Property, m.Computed)})", T.Bool), "true") : throw No("\"delete\" of a variable", u);
        }
        var x = E(u.Argument);
        var sign = u.Operator switch { Operator.UnaryNegation => "-", Operator.UnaryPlus => "+", _ => "~" };
        return x.Type == T.Number && sign == "-" && x.Level == 0 ? x.C == "0" ? new("-0d", T.Number, 1) : new($"-{x.C}", T.Number, 1) : new($"{sign}{(x.Type == T.V ? Under(x, 0) : P(x))}", T.V, 1);
    }

    private string Target(Node n) => n is ParenthesizedExpression p ? Target(p.Expression)
        : n is Identifier i && !names.Of.ContainsKey(i) ? $"Global(\"globalThis\")[{Text(i.Name)}]"
        : n is MemberExpression { Object: Super } ? throw No("a value set on \"super\"", n) : E(n).C;
    private X Set(AssignmentExpression a)
    {
        var kept = Exported(a.Left) ? string.Concat(names.Of[a.Left].Exports.Select(e => $"exports[{Text(e)}] = ")) : "";
        if (a.Left is DestructuringPattern p)
        {
            var steps = new List<string>();
            var all = Temp("all");
            steps.Add($"Let(out V {all}, {A(E(a.Right))})");
            Take(p, all, (to, from) => steps.Add($"{(Exported(to) ? string.Concat(names.Of[to].Exports.Select(e => $"exports[{Text(e)}] = ")) : "")}{Target(to)} = {from}"), (name, from) => steps.Add($"Let(out V {name}, {from})"));
            return new($"Seq({string.Join(", ", steps)}, {all})");
        }
        var name = (a.Left as Identifier)?.Name;
        if (a.Operator == Operator.Assignment)
        {
            if (name is null && a.Left is MemberExpression { Computed: false, Property: Identifier i }) name = i.Name;
            var left = Target(a.Left);
            return new($"{kept}{left} = {C(E(a.Right, name))}", T.V, 13);
        }
        var sign = a.Operator switch
        {
            Operator.AdditionAssignment => "+=", Operator.SubtractionAssignment => "-=", Operator.MultiplicationAssignment => "*=", Operator.DivisionAssignment => "/=", Operator.RemainderAssignment => "%=",
            Operator.BitwiseAndAssignment => "&=", Operator.BitwiseOrAssignment => "|=", Operator.BitwiseXorAssignment => "^=", Operator.LeftShiftAssignment => "<<=", Operator.RightShiftAssignment => ">>=", Operator.UnsignedRightShiftAssignment => ">>>=", _ => "",
        };
        if (sign != "") return new($"{kept}{Target(a.Left)} {sign} {C(E(a.Right))}", T.V, 13);
        // The others only set it at times, and what it belongs to must be looked up once.
        string first, again;
        if (a.Left is MemberExpression { Object: not Super } m)
        {
            var (at, key) = (Temp(), m.Computed ? Temp() : Key(m.Property, false));
            first = $"Let(out var {at}, {A(E(m.Object))})[{(m.Computed ? $"Let(out var {key}, {A(E(m.Property))})" : key)}]";
            again = $"{at}[{key}]";
        }
        else first = again = Target(a.Left);
        var (t, right) = (Temp(), E(a.Right, name));
        return a.Operator switch
        {
            Operator.LogicalAndAssignment => new($"Is({first}, out var {t}) ? {kept}{again} = {C(right)} : {t}", T.V, 12),
            Operator.LogicalOrAssignment => new($"Is({first}, out var {t}) ? {t} : {kept}{again} = {C(right)}", T.V, 12),
            Operator.NullishCoalescingAssignment => new($"Has({first}, out var {t}) ? {t} : {kept}{again} = {C(right)}", T.V, 12),
            Operator.ExponentiationAssignment => new($"{again} = Pow({first}, {A(right)})", T.V, 13),
            _ => throw No(a.Operator.ToString(), a),
        };
    }

    /* ---------------- functions and classes ---------------- */
    private X Method(IFunction f, string name, string? inClass) => Function(f, name, inClass, true);
    private X Function(IFunction f, string name, string? inClass = null, bool method = false, bool asAsync = false)
    {
        var node = (Node)f;
        var arrow = f is ArrowFunctionExpression;
        var (isAsync, generator) = (f.Async || asAsync, f.Generator && !asAsync);
        if (isAsync && generator) throw No("an async generator", node);
        var info = names.Functions[node];
        var before = (around, inFinally, guards, label);
        around = new(isAsync, generator, arrow ? around.Self == "Undefined" && around.Module && !isModule ? "exports" : around.Self : "self", arrow ? around.Class : inClass);
        (inFinally, guards, label) = (false, null, null);
        var labelsBefore = labelNames.ToList();
        labelNames.Clear();
        string made;
        var own = f is FunctionExpression { Id: { } id } && names.Scopes[id].Names[id.Name] is { Uses.Count: > 0 } self ? self : null;
        try
        {
            var parameters = arrow ? "(_, args)" : "(self, args)";
            var scope = names.Scopes[node];
            frames.Push(new());
            string code;
            if (f.Body is Expression short_ && f.Params.All(p => p is Identifier) && f.Params.All(p => scope.Names[((Identifier)p).Name] is { Assigned: false, Uses.Count: <= 2 }))
            {
                for (var i = 0; i < f.Params.Count; i++) scope.Names[((Identifier)f.Params[i]).Name].Code = $"args.At({i})";
                // Its functions inside have "args" of their own.
                var nested = scope.Names.Values.Any(v => v.Captured);
                if (nested) { for (var i = 0; i < f.Params.Count; i++) scope.Names[((Identifier)f.Params[i]).Name].Code = names.Unique(((Identifier)f.Params[i]).Name); code = Full(); }
                else
                {
                    var x = E(short_);
                    var frame = frames.Peek();
                    if (frame.Functions.Count + frame.Variables.Count == 0) { frames.Pop(); code = x.Level == 13 ? $"({x.C})" : x.C; }
                    else { indent++; code = $"{{\n{Aside(() => Finish(Aside(() => Line($"return {x.C};"))))}{new string(' ', --indent * 4)}}}"; }
                }
            }
            else code = Full();

            if (generator)
            {
                var local = names.Unique(name == "" ? "all" : $"{name}_all");
                made = $"Generator({Text(name)}, {local})";
                frames.Peek().Functions.Add($"{new string(' ', indent * 4)}IEnumerable<V> {local}(Steps steps, V self, V[] args)\n{new string(' ', indent * 4)}{code}\n");
            }
            else made = $"{(isAsync ? "Async" : arrow || method ? "Arrow" : "Fn")}({Text(name)}, {(isAsync ? "async " : "")}{parameters} => {code})";

            string Full()
            {
                indent++;
                var text = Aside(() => Finish(Aside(() =>
                {
                    if (info.UsesArguments) Line("V arguments = args.Rest(0);");
                    for (var i = 0; i < f.Params.Count; i++) Pattern(f.Params[i] is RestElement r ? r.Argument : f.Params[i], f.Params[i] is RestElement ? $"args.Rest({i})" : $"args.At({i})", true, scope);
                    if (f.Body is Expression e) Line($"return {C(E(e))};");
                    else
                    {
                        var b = (BlockStatement)f.Body;
                        o.Append(Body(b.Body, scope, b.Start));
                        if (!generator && b.Body.LastOrDefault() is not (ReturnStatement or ThrowStatement)) Line("return Undefined;");
                        else if (generator && !Within(b).Any(n => n is YieldExpression)) Line("yield break;");
                    }
                })));
                indent--;
                return $"{{\n{text}{new string(' ', indent * 4)}}}";
            }
        }
        finally
        {
            (around, inFinally, guards, label) = before;
            labelNames.Clear();
            foreach (var l in Enumerable.Reverse(labelsBefore)) labelNames.Push(l);
        }
        if (own is null) return new(made);
        frames.Peek().Variables.Add(own.Code); // it calls itself by its own name
        return new($"({own.Code} = {made})");
    }

    private static readonly HashSet<string> Special = ["Map", "Set", "WeakMap", "WeakSet", "Array", "Promise", "Function", "RegExp", "Object", "String", "Number", "Symbol"];
    private X Class(IClass k, string name)
    {
        var node = (Node)k;
        if (k.SuperClass is Identifier { Name: var above } p && Special.Contains(above) && !names.Of.ContainsKey(p)) throw No($"a class that extends {above}", node);
        if (k.SuperClass is NullLiteral) throw No("a class that extends null", node);
        if (k.Decorators.Count > 0) throw No("a decorator", node);
        var parent = k.SuperClass is null ? "null" : P(E(k.SuperClass));
        var c = names.Unique("c");
        if (k.Id is { } id) names.Scopes[node].Names[id.Name].Code = $"{c}.Value";
        var before = (around, guards);
        guards = null;
        frames.Push(new());
        indent++;
        var made = Aside(() => Finish(Aside(() =>
        {
            foreach (var m in k.Body.Body)
            {
                if (m is not MethodDefinition d) continue;
                if (d.Decorators.Count > 0) throw No("a decorator", d);
                var called = d.Key is Identifier i && !d.Computed ? i.Name : d.Key is PrivateIdentifier h ? $"#{h.Name}" : "";
                var f = Method(d.Value, called, c);
                if (d.Kind == PropertyKind.Constructor) { var text = f.C; Line($"{c}.Constructor({text[(text.IndexOf(", ", StringComparison.Ordinal) + 2)..^1]});"); continue; }
                Line($"{c}.{(d.Kind == PropertyKind.Get ? "Get" : d.Kind == PropertyKind.Set ? "Set" : "Method")}({Key(d.Key, d.Computed)}, {f.C}{(d.Static ? ", true" : "")});");
            }
            foreach (var m in k.Body.Body)
                switch (m)
                {
                    case PropertyDefinition d:
                        if (d.Decorators.Count > 0) throw No("a decorator", d);
                        around = new(false, false, d.Static ? $"{c}.Value" : "self", c);
                        var key = Key(d.Key, d.Computed);
                        frames.Push(new());
                        if (d.Static) { frames.Pop(); Line($"{c}.Value[{key}] = {(d.Value is null ? "Undefined" : C(E(d.Value, NameHint(d.Key))))};"); }
                        else
                        {
                            indent++;
                            var value = d.Value is null ? "Undefined" : C(E(d.Value, NameHint(d.Key)));
                            var frame = frames.Peek();
                            if (frame.Functions.Count + frame.Variables.Count == 0) { frames.Pop(); indent--; value = d.Value is null ? "Undefined" : value.Replace("\n    ", "\n"); Line($"{c}.Field(self => self[{key}] = {value});"); }
                            else { var all = Aside(() => Finish(Aside(() => Line($"self[{key}] = {value};")))); indent--; Line($"{c}.Field(self =>"); Line("{"); o.Append(all); Line("});"); }
                        }
                        around = before.around;
                        break;
                    case StaticBlock s:
                        around = new(false, false, $"{c}.Value", c);
                        Block(s.Body, names.Scopes[s], s.Start);
                        around = before.around;
                        break;
                    case AccessorProperty: throw No("\"accessor\"", m);
                }
        })));
        indent--;
        (around, guards) = before;
        return new($"Class({Text(name)}, {parent}, {c} =>\n{new string(' ', indent * 4)}{{\n{made}{new string(' ', indent * 4)}}})");
    }
    private static string? NameHint(Node key) => key is Identifier i ? i.Name : (key as PrivateIdentifier)?.Name;
}
