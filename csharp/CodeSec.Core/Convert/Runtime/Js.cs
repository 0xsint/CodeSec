// The part of JavaScript that converted extensions need: its values, and what its operators and built-in objects do.
// Written by CodeSec beside each converted extension. What is not here is asked of Node.js, see Bridge.cs.
#nullable disable
using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;
using CodeSec.Core;
using Array = CodeSec.Js.Arr;
using Function = CodeSec.Js.Fn;
using Object = CodeSec.Js.Obj;

namespace CodeSec.Js;

/// <summary>Something that was thrown in JavaScript.</summary>
public sealed class JsError(V value) : Exception(Text(value))
{
    public V Value => value;
    private static string Text(V v) { try { return v.O is Obj ? $"{v["name"]}: {v["message"]}" : v.ToString(); } catch (JsError) { return "error"; } }
}
public sealed class Symbol(string name)
{
    private static readonly List<Symbol> all = [null];
    public string Name => name;
    /// <summary>Set for one of Node's.</summary>
    public Remote Far;
    public int Id;
    public int Known() { if (Id == 0) { Id = all.Count; all.Add(this); } return Id; }
    public static Symbol Of(int id) => all[id];
}
public delegate V Code(V self, V[] args);
public sealed class Prop { public V Value, Get, Set; public bool Hidden; }

public class Obj
{
    public readonly OrderedDictionary<object, Prop> Own = new();
    public Obj Proto = Js.ObjectProto;
    /// <summary>For an object of a class that extends one of Node's or VS Code's: that one.</summary>
    public Remote Base;
    public bool Frozen;
    /// <summary>One of JavaScript's own, which Node has as well: its Base.</summary>
    public bool Builtin;
    public virtual IEnumerable<object> Keys() => Own.Where(p => !p.Value.Hidden && p.Key is string s && !s.StartsWith('\0')).Select(p => p.Key);
    public virtual V Get(object key, V self)
    {
        for (var o = this; o is not null; o = o.Proto)
        {
            if (o.Own.TryGetValue(key, out var p)) return p.Get is not null ? p.Get.CallOn(self) : p.Set is not null ? Js.Undefined : p.Value;
        }
        return Base is not null ? Base.Get(key, self) : Js.Undefined;
    }
    public virtual void Put(object key, V value, V self)
    {
        for (var o = this; o is not null; o = o.Proto) if (o.Own.TryGetValue(key, out var p) && (p.Set ?? p.Get) is not null) { if (p.Set is not null) p.Set.CallOn(self, value); return; }
        if (Frozen) return;
        if (Own.TryGetValue(key, out var mine)) mine.Value = value; else Own[key] = new() { Value = value };
        if (Base is not null && !Builtin && key is string s && !s.StartsWith('\0')) Base.Put(key, value, Base);
    }
    public virtual bool Has(object key) { for (var o = this; o is not null; o = o.Proto) if (o.Own.ContainsKey(key)) return true; return Base is not null && Base.Has(key); }
    public void Hide(string key, V value) => Own[key] = new() { Value = value, Hidden = true };
}
public sealed class Arr : Obj
{
    public readonly List<V> L;
    public Arr(IEnumerable<V> list) { L = [.. list]; Proto = Js.ArrayProto; }
    private static bool Index(object key, out int i) { i = -1; return key is string s && s.Length > 0 && char.IsAsciiDigit(s[0]) && int.TryParse(s, NumberStyles.None, CultureInfo.InvariantCulture, out i); }
    public override IEnumerable<object> Keys() => Enumerable.Range(0, L.Count).Select(i => (object)i.ToString()).Concat(base.Keys());
    public V At(int i) => i >= 0 && i < L.Count ? L[i] : Js.Undefined;
    public override V Get(object key, V self) => Index(key, out var i) ? At(i) : key is "length" ? L.Count : base.Get(key, self);
    public override void Put(object key, V value, V self)
    {
        if (Frozen) return;
        if (Index(key, out var i)) { while (L.Count <= i) L.Add(Js.Undefined); L[i] = value; }
        else if (key is "length") { var n = (int)value.Number; if (n < L.Count) L.RemoveRange(n, L.Count - n); while (L.Count < n) L.Add(Js.Undefined); }
        else base.Put(key, value, self);
    }
    public override bool Has(object key) => Index(key, out var i) ? i < L.Count : key is "length" || base.Has(key);
}
public sealed class Fn : Obj
{
    public readonly string Name;
    public readonly Code Run;
    /// <summary>Set for classes and for functions that make objects in their own way, such as Map.</summary>
    public Func<V[], V> Make;
    public Class Class;
    public Fn(string name, Code run, bool constructs = false)
    {
        (Name, Run, Proto) = (name, run, Js.FunctionProto);
        Hide("name", name);
        if (!constructs) return;
        var proto = new Obj();
        proto.Hide("constructor", this);
        Hide("prototype", proto);
    }
}
public sealed class Rx : Obj
{
    public readonly string Source, Flags;
    public readonly Regex R;
    public int Last;
    public bool Global => Flags.Contains('g') || Flags.Contains('y');
    public Rx(string source, string flags) { (Source, Flags, R, Proto) = (source, flags, JsRegex.Get(source, flags), Js.RegexProto); }
    public override V Get(object key, V self) => key switch { "lastIndex" => Last, "source" => Source, "flags" => Flags, "global" => Flags.Contains('g'), "ignoreCase" => Flags.Contains('i'), "multiline" => Flags.Contains('m'), _ => base.Get(key, self) };
    public override void Put(object key, V value, V self) { if (key is "lastIndex") Last = (int)value.Number; else base.Put(key, value, self); }
}
/// <summary>A Map or a Set.</summary>
public sealed class Table : Obj { public readonly OrderedDictionary<V, V> D = new(Same.One);
    private sealed class Same : IEqualityComparer<V> { public static readonly Same One = new(); public bool Equals(V a, V b) => a.Equals((object)b); public int GetHashCode(V v) => v.GetHashCode(); }
    public bool Set; public override V Get(object key, V self) => key is "size" ? D.Count : base.Get(key, self); }
public sealed class Later : Obj
{
    public readonly TaskCompletionSource<V> Source = new(TaskCreationOptions.RunContinuationsAsynchronously);
    public Later() => Proto = Js.PromiseProto;
}
/// <summary>What C# makes of "async" here: a promise that is settled in the same order as in JavaScript.</summary>
[AsyncMethodBuilder(typeof(PromisedBuilder<>))]
public sealed class Promised<T> { public readonly Later Later = new(); }
public struct PromisedBuilder<T>
{
    private AsyncTaskMethodBuilder steps;
    public Promised<T> Task { get; private set; }
    public static PromisedBuilder<T> Create() => new() { steps = AsyncTaskMethodBuilder.Create(), Task = new() };
    public void Start<S>(ref S machine) where S : IAsyncStateMachine => steps.Start(ref machine);
    public void SetStateMachine(IAsyncStateMachine machine) => steps.SetStateMachine(machine);
    public void AwaitOnCompleted<A, S>(ref A awaiter, ref S machine) where A : INotifyCompletion where S : IAsyncStateMachine => steps.AwaitOnCompleted(ref awaiter, ref machine);
    public void AwaitUnsafeOnCompleted<A, S>(ref A awaiter, ref S machine) where A : ICriticalNotifyCompletion where S : IAsyncStateMachine => steps.AwaitUnsafeOnCompleted(ref awaiter, ref machine);
    public void SetResult(T v) { Js.Settle(Task.Later, (V)(object)v); steps.SetResult(); }
    public void SetException(Exception e) { Js.Fails(Task.Later, e); steps.SetResult(); }
}
public readonly struct Turn(Task<V> task) : INotifyCompletion
{
    public Turn GetAwaiter() => this;
    public bool IsCompleted => false;
    public V GetResult() => task.GetAwaiter().GetResult();
    public void OnCompleted(Action next) { if (task.IsCompleted) Js.Bridge.Post(_ => next(), null); else task.GetAwaiter().OnCompleted(next); }
}
/// <summary>What a generator function returns.</summary>
public sealed class Steps : Obj
{
    public IEnumerator<V> E;
    /// <summary>What "next(value)" was called with, and what the function returned at its end.</summary>
    public V Sent = Js.Undefined, Result = Js.Undefined;
    public Steps(IEnumerable<V> e) { (E, Proto) = (e?.GetEnumerator(), Js.StepsProto); }
}

/// <summary>Any value of JavaScript.</summary>
public sealed class V : IEquatable<V>
{
    /// <summary>null for undefined, DBNull for null, or a bool, double, string, Symbol or Obj.</summary>
    public readonly object O;
    public V(object o) => O = o;
    public static implicit operator V(string s) => new(s);
    public static implicit operator V(double n) => new(n);
    public static implicit operator V(int n) => new((double)n);
    public static implicit operator V(bool b) => b ? Js.Yes : Js.No;
    public static implicit operator V(Obj o) => new(o);

    public bool Nullish => O is null or DBNull;
    public bool Truthy => O switch { null or DBNull => false, bool b => b, double d => d != 0 && !double.IsNaN(d), string s => s != "", _ => true };
    public double Number => O switch
    {
        double d => d, null => double.NaN, DBNull => 0, bool b => b ? 1 : 0, string s => Js.ParseNumber(s),
        Symbol => throw Js.TypeError("Cannot convert a Symbol value to a number"), _ => Js.Primitive(this, "number").Number,
    };
    public int Int { get { var d = Number; return double.IsFinite(d) ? unchecked((int)(uint)(long)(Math.Truncate(d) % 4294967296.0)) : 0; } }
    public override string ToString() => O switch
    {
        null => "undefined", DBNull => "null", bool b => b ? "true" : "false", double d => Js.NumberText(d), string s => s,
        Symbol => throw Js.TypeError("Cannot convert a Symbol value to a string"), _ => Js.Primitive(this, "string").ToString(),
    };
    /// <summary>What it is called as a property.</summary>
    public object Key => O is Symbol s ? s : ToString();

    public static bool operator true(V v) => v.Truthy;
    public static bool operator false(V v) => !v.Truthy;
    public static bool operator !(V v) => !v.Truthy;
    public bool Equals(V b) => b is not null && (O, b.O) switch { (double x, double y) => x == y, (Remote x, Remote y) => x.Id == y.Id, var (x, y) => x is Obj || y is Obj ? ReferenceEquals(x, y) : Equals(x, y) };
    public override bool Equals(object o) => o is V v && (Equals(v) || (O is double.NaN && v.O is double.NaN));
    public override int GetHashCode() => O switch { Remote r => r.Id, null => 0, var o => o.GetHashCode() };
    public static bool operator ==(V a, V b) => a is null ? b is null : a.Equals(b);
    public static bool operator !=(V a, V b) => !(a == b);
    public static V operator +(V a, V b)
    {
        if (a.O is double x && b.O is double y) return x + y;
        var (p, q) = (Js.Primitive(a, "default"), Js.Primitive(b, "default"));
        return p.O is string || q.O is string ? string.Concat(p.ToString(), q.ToString()) : p.Number + q.Number;
    }
    public static V operator +(V a) => a.Number;
    public static V operator -(V a) => -a.Number;
    public static V operator ~(V a) => ~a.Int;
    public static V operator ++(V a) => a.Number + 1;
    public static V operator --(V a) => a.Number - 1;
    public static V operator -(V a, V b) => a.Number - b.Number;
    public static V operator *(V a, V b) => a.Number * b.Number;
    public static V operator /(V a, V b) => a.Number / b.Number;
    public static V operator %(V a, V b) => a.Number % b.Number;
    public static V operator &(V a, V b) => a.Int & b.Int;
    public static V operator |(V a, V b) => a.Int | b.Int;
    public static V operator ^(V a, V b) => a.Int ^ b.Int;
    public static V operator <<(V a, V b) => a.Int << (b.Int & 31);
    public static V operator >>(V a, V b) => a.Int >> (b.Int & 31);
    public static V operator >>>(V a, V b) => (double)((uint)a.Int >> (b.Int & 31));
    private static bool Compare(V a, V b, Func<int, bool> texts, Func<double, double, bool> numbers)
    {
        var (p, q) = (Js.Primitive(a, "number"), Js.Primitive(b, "number"));
        return p.O is string s && q.O is string t ? texts(string.CompareOrdinal(s, t)) : numbers(p.Number, q.Number);
    }
    public static bool operator <(V a, V b) => Compare(a, b, c => c < 0, (x, y) => x < y);
    public static bool operator >(V a, V b) => Compare(a, b, c => c > 0, (x, y) => x > y);
    public static bool operator <=(V a, V b) => Compare(a, b, c => c <= 0, (x, y) => x <= y);
    public static bool operator >=(V a, V b) => Compare(a, b, c => c >= 0, (x, y) => x >= y);

    public V this[V key]
    {
        get
        {
            if (O is Arr a && key.O is double i && i == (int)i) return a.At((int)i);
            if (O is string s)
            {
                if (key.O is "length") return s.Length;
                if (key.Number is var n && n >= 0 && n < s.Length && n == (int)n && key.O is not Symbol) return s[(int)n].ToString();
                return Js.StringProto.Own.TryGetValue(key.Key, out var p) ? p.Value : Js.OfNode(this, key);
            }
            return O switch
            {
                null or DBNull => throw Js.TypeError($"Cannot read properties of {this} (reading '{key.O}')"),
                Obj o => o.Get(key.Key, this),
                Symbol y when key.O is "description" => y.Name,
                _ => Js.OfNode(this, key),
            };
        }
        set
        {
            if (Nullish) throw Js.TypeError($"Cannot set properties of {this} (setting '{key.O}')");
            if (O is Arr { Frozen: false } a && key.O is double i && i >= 0 && i < a.L.Count && i == (int)i) a.L[(int)i] = value;
            else if (O is Obj o) o.Put(key.Key, value, this);
        }
    }
    public V CallOn(V self, params V[] args) => O switch
    {
        Fn { Class: not null } f => throw Js.TypeError($"Class constructor {f.Name} cannot be invoked without 'new'"),
        Fn f => f.Run(self, args),
        Remote r => r.Bridge.Ask(new { op = "apply", f = r.Bridge.Pack(this), t = r.Bridge.Pack(self), a = r.Bridge.Pack(args) }),
        _ => throw Js.TypeError($"{(O is Obj ? "object" : ToString())} is not a function"),
    };
    /// <summary>Calls it as a function.</summary>
    public V Invoke(params V[] args) => CallOn(Js.Undefined, args);
    /// <summary>Calls one of its methods.</summary>
    public V Call(V name, params V[] args)
    {
        if (O is Remote r)
        {
            return r.Bridge.Ask(new { op = "call", t = r.Bridge.Pack(this), k = r.Bridge.Pack(name), a = r.Bridge.Pack(args) });
        }
        if (O is double or bool && name.O is "toString" && args.Length == 0) return ToString();
        if (O is not (Obj or string or null or DBNull) || (O is string && (!Js.StringProto.Own.ContainsKey(name.Key) || args.Any(a => a.O is Remote)))) return Js.Bridge.Ask(new { op = "call", t = Js.Bridge.Pack(this), k = Js.Bridge.Pack(name), a = Js.Bridge.Pack(args) });
        var f = this[name];
        if (f.O is null && O is Obj { Base: { } b }) return b.Bridge.Ask(new { op = "call", t = b.Bridge.Pack(b), k = b.Bridge.Pack(name), a = b.Bridge.Pack(args) });
        return f.O is Fn or Remote ? f.CallOn(this, args) : throw Js.TypeError($"{name.O} is not a function");
    }
    public V New(params V[] args)
    {
        if (O is Remote r) return r.Bridge.Ask(new { op = "new", f = r.Bridge.Pack(this), a = r.Bridge.Pack(args) });
        if (O is not Fn f) throw Js.TypeError($"{(O is Obj ? "object" : ToString())} is not a constructor");
        if (f.Make is not null) return f.Make(args);
        var made = new Obj { Proto = f.Get("prototype", f).O as Obj ?? Js.ObjectProto };
        var result = f.Class is { } c ? c.Construct(made, args) : f.Run(made, args);
        return result.O is Obj ? result : made;
    }
}

/// <summary>A class of JavaScript while it is described, and afterwards what "super" leads to.</summary>
public sealed class Class
{
    private readonly V parent;
    private readonly Fn own;
    private readonly Obj proto = new();
    private readonly List<Action<V>> fields = [];
    private Code constructor;
    public V Value => own;
    public Class(string name, V parent)
    {
        this.parent = parent;
        own = new(name, (_, _) => Js.Undefined) { Class = this };
        proto.Hide("constructor", own);
        own.Hide("prototype", proto);
        if (parent is null) return;
        if (parent.O is Fn f) { own.Proto = f; proto.Proto = f.Get("prototype", f).O as Obj; }
        else if (parent.O is Remote r) own.Base = r;
        else throw Js.TypeError("Class extends value is not a constructor");
    }
    public void Constructor(Code c) => constructor = c;
    /// <summary>What each new object starts with.</summary>
    public void Field(Action<V> set) => fields.Add(set);
    public void Method(V name, V f, bool isStatic = false) => (isStatic ? own : proto).Own[name.Key] = new() { Value = f, Hidden = true };
    public void Get(V name, V f, bool isStatic = false) => Accessor(name, isStatic).Get = f;
    public void Set(V name, V f, bool isStatic = false) => Accessor(name, isStatic).Set = f;
    private Prop Accessor(V name, bool isStatic) { var o = (isStatic ? own : proto).Own; return o.TryGetValue(name.Key, out var p) ? p : o[name.Key] = new() { Hidden = true }; }

    internal V Construct(V self, V[] args)
    {
        if (constructor is null) { if (parent is null) Begin(self); else SuperNew(self, args); return self; }
        if (parent is null) Begin(self);
        return constructor(self, args);
    }
    private void Begin(V self) { foreach (var f in fields) f(self); }
    public V SuperNew(V self, params V[] args)
    {
        var me = (Obj)self.O;
        if (parent.O is Remote) me.Base = (Remote)parent.New(args).O;
        else if (parent.O is Fn { Class: { } c }) c.Construct(self, args);
        else if (parent.O is Fn { Make: not null } f) foreach (var (k, p) in ((Obj)f.Make(args).O).Own) me.Own[k] = p; // Error and the like
        else ((Fn)parent.O).Run(self, args);
        Begin(self);
        return self;
    }
    private V Above(V self) => self.O == own ? parent : proto.Proto is { } p && parent.O is Fn ? new V(p) : ((Obj)self.O).Base;
    public V SuperGet(V self, V name) => ((Obj)Above(self).O).Get(name.Key, self);
    public V SuperCall(V self, V name, params V[] args) => Above(self) is { O: Remote } far ? far.Call(name, args) : SuperGet(self, name).CallOn(self, args);
}

public static partial class Js
{
    public static readonly V Undefined = new(null), Null = new(DBNull.Value), Yes = new(true), No = new(false);
    public static readonly Obj ObjectProto = new() { Proto = null };
    public static readonly Obj FunctionProto = new(), ArrayProto = new(), StringProto = new(), RegexProto = new(), PromiseProto = new(), StepsProto = new(), TableProto = new(), ErrorProto = new();
    public static readonly Symbol Iterator = new("Symbol.iterator"), AsyncIterator = new("Symbol.asyncIterator");
    private static readonly int first = Iterator.Known() + AsyncIterator.Known(); // Node counts on these being 1 and 2
    public static Bridge Bridge;

    /* ---------------- what converted code is made of ---------------- */
    public static V Fn(string name, Code f) => new Fn(name, f, true);
    public static V Arrow(string name, Code f) => new Fn(name, f);
    public static V Async(string name, Func<V, V[], Promised<V>> f) => new Fn(name, (self, args) => Promise(f(self, args)));
    public static V Generator(string name, Func<Steps, V, V[], IEnumerable<V>> f) => new Fn(name, (self, args) => { var s = new Steps(null); s.E = f(s, self, args).GetEnumerator(); return s; });
    /// <summary>For "yield*": generators as they are, and lists.</summary>
    public static V Each(V v) => v.O is Steps ? v : new Steps(Iter(v));
    /// <summary>What was sent while "yield*" goes through another generator is for that one.</summary>
    public static void Pass(V to, V sent) => ((Steps)to.O).Sent = sent;
    public static V ResultOf(V v) => ((Steps)v.O).Result;
    public static V Class(string name, V parent, Action<Class> describe) { var c = new Class(name, parent); describe(c); return c.Value; }
    public static V At(this V[] args, int i) => i < args.Length ? args[i] : Undefined;
    public static V Rest(this V[] args, int from) => new Arr(args.Skip(from));
    public static V Arr(params V[] items) => new Arr(items);
    /// <summary>What .NET understands in another way is left to Node.</summary>
    public static V Regex(string source, string flags) => flags.All(c => c is 'g' or 'i' or 'm') && !source.Contains("(?<") && !source.Contains("\\p") && !source.Contains("\\P") && !source.Contains("\\k") && !source.Contains("\\c") && !source.Contains("\\u{") && !source.Contains("[]") ? new Rx(source, flags) : Bridge.Node("RegExp").New(source, flags);
    public static V Obj(params (V Key, V Value)[] items) { var o = new Obj(); foreach (var (k, v) in items) o.Own[k.Key] = new() { Value = v }; return o; }
    /// <summary>One object with everything in these, for "{ ...a, b }".</summary>
    public static V Merge(params V[] parts) { var o = new Obj(); foreach (var p in parts) foreach (var k in KeysOf(p)) o.Own[k] = new() { Value = p[(V)(string)k] }; return o; }
    public static V Getter(V o, V key, V f) { Accessor(o, key).Get = f; return o; }
    public static V Setter(V o, V key, V f) { Accessor(o, key).Set = f; return o; }
    private static Prop Accessor(V o, V key) { var own = ((Obj)o.O).Own; return own.TryGetValue(key.Key, out var p) && p.Value is null ? p : own[key.Key] = new(); }
    /// <summary>A copy without some of its properties, for "{ a, ...rest }".</summary>
    public static V Without(V v, params V[] keys) { var gone = keys.Select(k => k.Key).ToHashSet(); var o = new Obj(); foreach (var k in KeysOf(v)) if (!gone.Contains(k)) o.Own[k] = new() { Value = v[(V)(string)k] }; return o; }
    /// <summary>What "import x from" gives.</summary>
    public static V Default(V module) => module.O is Object && (In("default", module) && (module.O is not Remote || module["__esModule"].Truthy)) ? module["default"] : module;
    /// <summary>"import(name)"</summary>
    public static V Import(V require, V name) => require.Call("import", name);
    public static V List(V v) => v.O is Array ? v : new Arr(Iter(v));
    /// <summary>For "[a, b] = v", which takes no more than it needs.</summary>
    public static V List(V v, int first) => v.O is Array ? v : new Arr(Iter(v).Take(first));
    internal static void Copy(Obj to, V from) { if (!from.Nullish) foreach (var k in KeysOf(from)) to.Put(k, from[(V)(string)k], to); }
    /// <summary>The arguments of a call that has "...list" in it.</summary>
    public static V[] Args(params object[] parts) => [.. parts.SelectMany(p => p is Spreading s ? s.List : [p as V ?? From(p)])];
    public sealed record Spreading(IEnumerable<V> List);
    public static Spreading Spread(V list) => new(Iter(list));
    private static V From(object o) => o switch { string s => s, double d => d, int i => i, bool b => b, _ => new(o) };
    public static V Str(params V[] parts) => string.Concat(parts.Select(p => p.ToString()));
    public static V Seq(params V[] parts) => parts[^1];
    public static void Do(V _) { }
    public static V Void(V _) => Undefined;
    public static V Let(out V name, V value) => name = value;
    /// <summary>Whether a value counts as true, and the value.</summary>
    public static bool Is(V v, out V same) => (same = v).Truthy;
    public static bool True(V v) => v.Truthy;
    /// <summary>Whether it is neither null nor undefined, and the value.</summary>
    public static bool Has(V v, out V same) => !(same = v).Nullish;
    /// <summary>Whether it is not undefined, and the value.</summary>
    public static bool Got(V v, out V same) => (same = v).O is not null;
    public static V Pow(V a, V b) => Math.Pow(a.Number, b.Number);
    public static bool Loose(V a, V b)
    {
        if (a.Nullish || b.Nullish) return a.Nullish && b.Nullish;
        if (a == b) return true;
        var (p, q) = (Primitive(a, "default"), Primitive(b, "default"));
        if (a.O is Object && b.O is Object) return false;
        return p.O.GetType() == q.O.GetType() ? p == q : p.O is not Symbol && q.O is not Symbol && p.Number == q.Number;
    }
    public static string TypeOf(V v) => v.O switch { null => "undefined", bool => "boolean", double => "number", string => "string", Symbol => "symbol", Function => "function", Remote { Kind: "f" } => "function", Remote { Kind: "b" } => "bigint", _ => "object" };
    public static bool InstanceOf(V v, V type)
    {
        if (v.O is not Object o) return false;
        if (type.O is Remote r) return (o as Remote ?? o.Base) is { } mine && r.Bridge.Ask(new { op = "is", v = r.Bridge.Pack(mine), f = r.Bridge.Pack(type) }).Truthy;
        if (type.O is not Function f) throw TypeError("Right-hand side of 'instanceof' is not callable");
        if (o is Remote far) return Bridge.Ask(new { op = "isa", v = Bridge.Pack(far), k = f.Name }).Truthy; // Node's own Error, Map and so on
        var proto = f.Get("prototype", f).O;
        for (o = o.Proto; o is not null; o = o.Proto) if (ReferenceEquals(o, proto)) return true;
        return false;
    }
    public static bool In(V key, V o) => o.O is Object x ? x.Has(key.Key) : throw TypeError("Cannot use 'in' operator here");
    public static bool Delete(V o, V key)
    {
        if (o.O is Remote r) return r.Bridge.Ask(new { op = "delete", t = r.Bridge.Pack(o), k = r.Bridge.Pack(key) }).Truthy;
        if (o.O is Array a && int.TryParse(key.ToString(), out var i) && i >= 0 && i < a.L.Count) a.L[i] = Undefined;
        else if (o.O is Object x && !x.Frozen) x.Own.Remove(key.Key);
        return true;
    }
    public static V Tag(V[] cooked, V[] raw) { var a = new Arr(cooked); a.Hide("raw", new Arr(raw)); return a; }
    public static V Freeze(V v) { if (v.O is Object o) o.Frozen = true; return v; }

    /// <summary>The keys that "for in" goes through.</summary>
    public static IEnumerable<V> Keys(V v)
    {
        if (v.Nullish) return [];
        var all = KeysOf(v).ToList();
        for (var o = (v.O as Obj)?.Proto; o is not null; o = o.Proto) all.AddRange(o.Keys());
        return [.. all.Distinct().Select(k => (V)(string)k)];
    }
    internal static IEnumerable<object> KeysOf(V v) => v.O switch
    {
        Remote r => [.. Iter(r.Bridge.Ask(new { op = "keys", t = r.Bridge.Pack(v) })).Select(k => (object)k.ToString())],
        string s => Enumerable.Range(0, s.Length).Select(i => (object)i.ToString()),
        Obj o => [.. o.Keys()],
        _ => [],
    };
    /// <summary>What "for of" goes through.</summary>
    public static IEnumerable<V> Iter(V v)
    {
        switch (v.O)
        {
            case Array a: return Live(a);
            case string s: return [.. s.EnumerateRunes().Select(r => (V)r.ToString())];
            case Table t: return t.Set ? t.D.Keys.ToList() : t.D.Select(p => Arr(p.Key, p.Value)).ToList();
            case Steps s: return Rest(s);
            case Remote r: return r.Bridge.List(v);
            case Object { Base: { } b } o when o.Get(Iterator, v).O is not Function: return b.Bridge.List(b);
            case Obj o when o.Get(Iterator, v) is { O: Function or Remote } start: return Walk(start.CallOn(v));
            default: throw TypeError($"{(v.O is Object ? "object" : v.ToString())} is not iterable");
        }
        static IEnumerable<V> Live(Arr a) { for (var i = 0; i < a.L.Count; i++) yield return a.L[i]; }
        static IEnumerable<V> Rest(Steps s) { try { while (s.E.MoveNext()) yield return s.E.Current; } finally { s.E.Dispose(); } }
        static IEnumerable<V> Walk(V it)
        {
            var done = false;
            try
            {
                while (true)
                {
                    done = true; // also if it throws
                    var n = it.Call("next");
                    if (n["done"].Truthy) yield break;
                    done = false;
                    yield return n["value"];
                }
            }
            finally { if (!done && !it["return"].Nullish) it.Call("return"); }
        }
    }

    /* ---------------- values ---------------- */
    public static JsError Throw(V v) => new(v);
    public static JsError TypeError(string text) => new(Fail("TypeError", text));
    public static JsError NotConverted(string what) => new(Fail("Error", $"This was not converted to C#: {what}"));
    /// <summary>What a catch block gets.</summary>
    public static V Caught(Exception e) => e is JsError j ? j.Value : Fail("Error", e.Message);
    public static V Fail(string type, string text) => Global(type).New(text);

    public static V Primitive(V v, string kind)
    {
        if (v.O is not Object o) return v;
        if (o is Remote r) return r.Bridge.Ask(new { op = "primitive", v = r.Bridge.Pack(v), k = kind });
        foreach (var name in kind == "string" ? new[] { "toString", "valueOf" } : ["valueOf", "toString"])
            if (o.Get(name, v) is { O: Function or Remote } f && f.CallOn(v) is { O: not Object } p) return p;
        throw TypeError("Cannot convert object to primitive value");
    }
    public static double ParseNumber(string s)
    {
        s = s.TrimJs();
        if (s == "") return 0;
        if (s.Length > 2 && s[0] == '0' && "xXbBoO".Contains(s[1])) try { return Convert.ToUInt64(s[2..], s[1] is 'x' or 'X' ? 16 : s[1] is 'b' or 'B' ? 2 : 8); } catch (Exception e) when (e is FormatException or OverflowException or ArgumentException) { return double.NaN; }
        if (s.TrimStart('+', '-') == "Infinity") return s[0] == '-' ? double.NegativeInfinity : double.PositiveInfinity;
        return !s.Any(char.IsAsciiLetter) || s.All(c => char.IsAsciiDigit(c) || "+-.eE".Contains(c)) ? double.TryParse(s, NumberStyles.AllowLeadingSign | NumberStyles.AllowDecimalPoint | NumberStyles.AllowExponent, CultureInfo.InvariantCulture, out var d) ? d : double.NaN : double.NaN;
    }
    public static string NumberText(double d)
    {
        if (double.IsNaN(d)) return "NaN";
        if (double.IsInfinity(d)) return d > 0 ? "Infinity" : "-Infinity";
        if (d == 0) return "0";
        if (d == Math.Floor(d) && Math.Abs(d) < 1e15) return ((long)d).ToString(CultureInfo.InvariantCulture);
        var exact = Math.Abs(d).ToString("R", CultureInfo.InvariantCulture); // the shortest digits that mean this number
        var at = exact.IndexOf('E');
        var (plain, power) = at < 0 ? (exact, 0) : (exact[..at], int.Parse(exact[(at + 1)..], CultureInfo.InvariantCulture));
        var point = plain.IndexOf('.') is >= 0 and var dot ? dot : plain.Length;
        var all = plain.Replace(".", "");
        var digits = all.TrimStart('0');
        var n = point - (all.Length - digits.Length) + power; // where the point is
        digits = digits.TrimEnd('0');
        var text = n is > 0 and <= 21 ? digits.Length <= n ? digits.PadRight(n, '0') : $"{digits[..n]}.{digits[n..]}"
            : n is > -6 and <= 0 ? $"0.{new string('0', -n)}{digits}"
            : $"{digits[0]}{(digits.Length > 1 ? "." + digits[1..] : "")}e{(n > 0 ? "+" : "-")}{Math.Abs(n - 1)}";
        return d < 0 ? "-" + text : text;
    }
    /// <summary>A property that only Node knows, of a text or number.</summary>
    internal static V OfNode(V v, V key) => Bridge is null ? Undefined : Bridge.Ask(new { op = "get", t = Bridge.Pack(v), k = Bridge.Pack(key) });

    /* ---------------- promises ---------------- */
    public static V Promise(Promised<V> p) => p.Later;
    internal static async void Settle(Later p, V v)
    {
        if (v.O is not (Later or Remote { Kind: "p" }) && !(v.O is Object and not Remote && v["then"].O is Function)) { p.Source.TrySetResult(v); return; }
        try { await Await(Undefined); p.Source.TrySetResult(await Await(v)); } catch (Exception e) { Fails(p, e); }
    }
    /// <summary>Nobody has to look at it: Node says so when nothing handles a failure.</summary>
    internal static void Fails(Later p, Exception e) { p.Source.TrySetException(e as JsError ?? new JsError(Caught(e))); _ = p.Source.Task.Exception; }
    /// <summary>"await", which always lets what waits already go first.</summary>
    public static Turn Await(V v) => new(TaskOf(v));
    private static Task<V> TaskOf(V v)
    {
        if (v.O is Later p) return p.Source.Task;
        if (v.O is Remote { Kind: "p" } r) return r.Bridge.Wait(v);
        if (v.O is not Object o || o is Remote || o.Get("then", v) is not { O: Function } then) return Task.FromResult(v);
        var mine = new Later();
        then.CallOn(v, Arrow("", (_, a) => { Settle(mine, a.At(0)); return Undefined; }), Arrow("", (_, a) => { Fails(mine, new JsError(a.At(0))); return Undefined; }));
        return mine.Source.Task;
    }
    private static async Promised<V> Then(V p, V ok, V no)
    {
        V v;
        try { v = await Await(p); } catch (JsError e) when (no.O is Function or Remote) { return no.Invoke(e.Value); }
        return ok.O is Function or Remote ? ok.Invoke(v) : v;
    }

    /// <summary>What "for await" goes through.</summary>
    public static async IAsyncEnumerable<V> IterAsync(V v)
    {
        var start = v.O is Remote r ? r.Bridge.Ask(new { op = "waits", t = r.Bridge.Pack(v) }) : v.O is Object o ? o.Get(AsyncIterator, v) : Undefined;
        if (start.Nullish) { foreach (var x in Iter(v)) yield return await Await(x); yield break; }
        var it = start.O is Function ? start.CallOn(v) : start;
        var done = false;
        try
        {
            while (true)
            {
                var n = await Await(it.Call("next"));
                if (done = n["done"].Truthy) yield break;
                yield return n["value"];
            }
        }
        finally { if (!done && !it["return"].Nullish) await Await(it.Call("return")); }
    }
}
