using Acornima.Ast;

namespace CodeSec.Core.Extensions;

/// <summary>A name that a file defines, and where it is used.</summary>
internal sealed class Variable(string name, Scope scope)
{
    public string Name => name;
    public Scope Scope => scope;
    /// <summary>What it is called in C#, or the expression that stands for it.</summary>
    public string Code = "";
    public bool Lexical, Assigned, Captured, InPlace;
    public int Declared; // how many times
    public int End; // of its declaration, after which it may be used
    public readonly List<int> Uses = [];
    public readonly List<string> Exports = [];
}
internal sealed class Scope(Scope? parent, Node node, FunctionInfo function)
{
    public Scope? Parent => parent;
    public Node Node => node;
    public FunctionInfo Function => function;
    public readonly Dictionary<string, Variable> Names = [];
}
internal sealed class FunctionInfo(FunctionInfo? parent, Node node)
{
    public FunctionInfo? Parent => parent;
    public Node Node => node;
    public bool IsArrow => node is ArrowFunctionExpression;
    public bool UsesArguments;
}

/// <summary>Finds out what every name in a file means. Needed because C# has other rules for where a name may be used.</summary>
internal sealed class Names
{
    public readonly Dictionary<Node, Scope> Scopes = new(ReferenceEqualityComparer.Instance);
    public readonly Dictionary<Node, Variable> Of = new(ReferenceEqualityComparer.Instance);
    public readonly Dictionary<Node, FunctionInfo> Functions = new(ReferenceEqualityComparer.Instance);
    public readonly HashSet<string> Globals = [];
    private readonly HashSet<string> taken = [.. ("V Steps steps ResultOf args self arguments true false Js System Exception IEnumerable Task "
        + "abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null "
        + "object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw try typeof uint ulong unchecked unsafe ushort using virtual void volatile while await yield var async dynamic nameof when record field scoped required file "
        + "Undefined Null Yes No Iterator AsyncIterator Bridge Fn Arrow Async Generator Class At Rest Arr Regex Obj Merge Getter Setter Without List Args Spread Str Seq Do Void Let Is True Has Got Pow Loose TypeOf InstanceOf In Delete Tag Freeze Keys Iter IterAsync Throw NotConverted Caught Fail Global Each Pass Await Promise Ready Begin Import Default Primitive ParseNumber NumberText TypeError Run").Split(' ')];

    public string Unique(string name)
    {
        var s = string.Concat(name.Select(c => char.IsLetterOrDigit(c) || c == '_' ? c.ToString() : "S"));
        if (s == "" || char.IsDigit(s[0])) s = "_" + s;
        if (s.All(c => c == '_')) s = "it"; // "_" means "not needed" in C#
        var made = s;
        for (var i = 2; !taken.Add(made); i++) made = $"{s}{(char.IsDigit(s[^1]) ? "_" : "")}{i}";
        return made;
    }

    public Names(Program program, params string[] given)
    {
        var f = Functions[program] = new(null, program);
        var top = Scopes[program] = new(null, program, f);
        foreach (var g in given) top.Names[g] = new(g, top) { Code = Unique(g.Trim('_')) };
        Vars(program, top);
        Lexical(program.Body, top);
        foreach (var s in program.Body) Visit(s, top);
    }

    private Variable Define(Scope s, string name, int end = 0, bool lexical = false)
    {
        if (!s.Names.TryGetValue(name, out var v)) v = s.Names[name] = new(name, s) { Code = Unique(name), Lexical = lexical };
        v.Declared++;
        v.End = Math.Max(v.End, end);
        return v;
    }
    public static IEnumerable<Identifier> Bound(Node? p) => p switch
    {
        Identifier i => [i],
        ObjectPattern o => o.Properties.SelectMany(q => Bound(q is RestElement r ? r.Argument : ((AssignmentProperty)q).Value)),
        ArrayPattern a => a.Elements.SelectMany(Bound),
        AssignmentPattern d => Bound(d.Left),
        RestElement r => Bound(r.Argument),
        _ => [],
    };
    /// <summary>"var" belongs to the whole function, however deep it is.</summary>
    private void Vars(Node n, Scope s)
    {
        foreach (var c in n.ChildNodes)
        {
            if (c is IFunction or IClass or Expression) continue;
            if (c is VariableDeclaration { Kind: VariableDeclarationKind.Var } d) foreach (var one in d.Declarations) foreach (var i in Bound(one.Id)) Define(s, i.Name, one.End);
            Vars(c, s);
        }
    }
    private void Lexical(IEnumerable<Node> body, Scope s)
    {
        foreach (var n in body)
            switch (n is ExportNamedDeclaration { Declaration: { } d } ? d : n is ExportDefaultDeclaration { Declaration: Declaration e } ? e : n)
            {
                case VariableDeclaration { Kind: not VariableDeclarationKind.Var } v: foreach (var one in v.Declarations) foreach (var i in Bound(one.Id)) Define(s, i.Name, one.End, true); break;
                case FunctionDeclaration { Id: { } id } f: Define(s, id.Name, f.End, true); break;
                case ClassDeclaration { Id: { } id } c: Define(s, id.Name, c.End, true); break;
                case ImportDeclaration m: foreach (var i in m.Specifiers) Define(s, i.Local.Name, 0, true); break;
            }
    }
    private Scope Inner(Node n, Scope s) => Scopes[n] = new(s, n, s.Function);

    private void Use(Identifier i, Scope s, bool assigned)
    {
        for (var at = s; at is not null; at = at.Parent)
        {
            if (at.Names.TryGetValue(i.Name, out var v))
            {
                v.Uses.Add(i.Start);
                v.Assigned |= assigned;
                v.Captured |= v.Scope.Function != s.Function;
                Of[i] = v;
                return;
            }
            if (i.Name == "arguments" && at.Node is IFunction and not ArrowFunctionExpression) { at.Function.UsesArguments = true; return; }
        }
        Globals.Add(i.Name);
    }

    private void Function(IFunction f, Scope s)
    {
        var node = (Node)f;
        if (f is FunctionExpression { Id: { } own }) { s = Scopes[f.Id!] = new(s, own, s.Function); Define(s, own.Name).Captured = true; }
        var info = Functions[node] = new(s.Function, node);
        var mine = Scopes[node] = new(s, node, info);
        foreach (var p in f.Params) foreach (var i in Bound(p)) Define(mine, i.Name);
        if (f.Body is BlockStatement b) { Vars(b, mine); Lexical(b.Body, mine); }
        foreach (var p in f.Params) Visit(p, mine);
        if (f.Body is BlockStatement body) foreach (var c in body.Body) Visit(c, mine); else Visit(f.Body, mine);
    }

    private void Visit(Node? n, Scope s)
    {
        switch (n)
        {
            case null: return;
            case Identifier i: Use(i, s, false); return;
            case IFunction f:
                if (f is FunctionDeclaration { Id: { } name }) Use(name, s, false);
                Function(f, s);
                return;
            case IClass c:
                if (c is ClassDeclaration { Id: { } outer }) Use(outer, s, false);
                Visit(c.SuperClass, s);
                var k = Inner(n, s);
                if (c.Id is { } id) Define(k, id.Name);
                foreach (var m in c.Body.Body)
                {
                    if (m is StaticBlock st) { var inside = Inner(st, k); Vars(st, inside); Lexical(st.Body, inside); foreach (var x in st.Body) Visit(x, inside); continue; }
                    var p = (ClassProperty)m;
                    if (p.Computed) Visit(p.Key, k);
                    Visit(p switch { MethodDefinition x => x.Value, PropertyDefinition x => x.Value, _ => ((AccessorProperty)p).Value }, k);
                }
                return;
            case MemberExpression m: Visit(m.Object, s); if (m.Computed) Visit(m.Property, s); return;
            case Property p: if (p.Computed) Visit(p.Key, s); Visit(p.Value, s); return;
            case AssignmentExpression a: Target(a.Left, s); Visit(a.Right, s); return;
            case UpdateExpression u: Target(u.Argument, s); return;
            case BlockStatement b:
                var block = Inner(b, s);
                Lexical(b.Body, block);
                foreach (var x in b.Body) Visit(x, block);
                return;
            case ForStatement f:
                var loop = Inner(f, s);
                if (f.Init is VariableDeclaration d) Lexical([d], loop);
                foreach (var x in new Node?[] { f.Init, f.Test, f.Update, f.Body }) Visit(x, loop);
                return;
            case ForInStatement or ForOfStatement:
                var (left, right, inner) = n is ForInStatement fi ? (fi.Left, fi.Right, fi.Body) : (((ForOfStatement)n).Left, ((ForOfStatement)n).Right, ((ForOfStatement)n).Body);
                Visit(right, s);
                var each = Inner(n, s);
                if (left is VariableDeclaration l) { Lexical([l], each); Visit(l, each); } else Target(left, each);
                Visit(inner, each);
                return;
            case SwitchStatement w:
                Visit(w.Discriminant, s);
                var cases = Inner(w, s);
                Lexical(w.Cases.SelectMany(c => c.Consequent), cases);
                foreach (var c in w.Cases) { Visit(c.Test, cases); foreach (var x in c.Consequent) Visit(x, cases); }
                return;
            case CatchClause c:
                var caught = Inner(c, s);
                foreach (var i in Bound(c.Param)) Define(caught, i.Name);
                Visit(c.Param, caught);
                Visit(c.Body, caught);
                return;
            case VariableDeclarator v:
                foreach (var i in Bound(v.Id)) if (v.Init is not null) Use(i, s, true);
                Visit(v.Id, s); Visit(v.Init, s);
                return;
            case LabeledStatement w: Visit(w.Body, s); return;
            case BreakStatement or ContinueStatement or MetaProperty: return;
            case ImportDeclaration m: foreach (var i in m.Specifiers) Use(i.Local, s, false); return;
            case ExportNamedDeclaration e:
                Visit(e.Declaration, s);
                if (e.Source is null) foreach (var x in e.Specifiers) Visit(x.Local, s);
                return;
            case ExportAllDeclaration: return;
            default: foreach (var c in n.ChildNodes) Visit(c, s); return;
        }
    }
    private void Target(Node p, Scope s)
    {
        foreach (var i in Bound(p)) Use(i, s, true);
        if (p is not Identifier) Visit(p, s);
    }
}
