// The built-in objects of JavaScript that are used most. All others are Node's own. Written by CodeSec beside each converted extension.
#nullable disable
using System;
using System.Collections.Generic;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using CodeSec.Core;
using Array = CodeSec.Js.Arr;
using Function = CodeSec.Js.Fn;
using Object = CodeSec.Js.Obj;

namespace CodeSec.Js;

public static partial class Js
{
    private static readonly Dictionary<string, V> own = [];
    /// <summary>A global that the file itself does not define.</summary>
    public static V Global(string name) => own.TryGetValue(name, out var v) ? v : Bridge.Node(name);
    internal static bool IsError(Obj o) { for (; o is not null; o = o.Proto) if (o == ErrorProto) return true; return false; }

    private static void Def(Obj o, string name, Code f) => o.Hide(name, new Fn(name, f));
    private static Fn Type(string name, Obj proto, Func<V[], V> make, Code call = null)
    {
        var f = new Fn(name, call ?? ((_, a) => make(a))) { Make = make, Builtin = true, Base = Bridge.Node(name).O as Remote };
        f.Hide("prototype", proto);
        proto.Hide("constructor", f);
        own[name] = f;
        return f;
    }
    private static V Num(V[] a, int i, double or = 0) => a.At(i).O is null ? or : a.At(i).Number;
    private static int Clamp(double d, int length) => double.IsNaN(d) ? 0 : (int)(d < 0 ? Math.Max(0, Math.Ceiling(d) + length) : Math.Min(Math.Floor(d), length));

    internal static void Begin(Bridge bridge) { Bridge = bridge; Started = false; }
    private static bool Started = true;
    /// <summary>Has to run where Node can be asked.</summary>
    public static void Ready()
    {
        if (Started) return;
        Started = true;
        own["undefined"] = Undefined; own["NaN"] = double.NaN; own["Infinity"] = double.PositiveInfinity;
        Objects(); Functions(); Arrays(); Strings(); Numbers(); Tables(); Promises(); Errors();
    }

    private static void Objects()
    {
        Def(ObjectProto, "hasOwnProperty", (t, a) => HasOwn(t, a.At(0)));
        Def(ObjectProto, "propertyIsEnumerable", (t, a) => t.O is Object o && o.Keys().Contains(a.At(0).Key));
        Def(ObjectProto, "isPrototypeOf", (t, a) => { for (var o = (a.At(0).O as Obj)?.Proto; o is not null; o = o.Proto) if (o == t.O) return true; return false; });
        Def(ObjectProto, "toString", (t, _) => t.O switch { null => "[object Undefined]", DBNull => "[object Null]", Array => "[object Array]", Function => "[object Function]", string => "[object String]", double => "[object Number]", bool => "[object Boolean]", Rx => "[object RegExp]",
            Table x => x.Set ? "[object Set]" : "[object Map]", Later => "[object Promise]", Remote => Bridge.Node("Object")["prototype"]["toString"].CallOn(t), Obj o when IsError(o) => "[object Error]", _ => "[object Object]" });
        Def(ObjectProto, "toLocaleString", (t, _) => t.Call("toString"));
        Def(ObjectProto, "valueOf", (t, _) => t);
        var f = Type("Object", ObjectProto, a => a.At(0).Nullish ? new Obj() : a.At(0));
        // Objects of this side only: what is Node's, Node does.
        void On(string name, Code code) => Def(f, name, (t, a) => a.At(0).O is Remote ? Bridge.Node("Object").Call(name, a) : code(t, a));
        static V Own(V v) => v.Nullish ? throw TypeError("Cannot convert undefined or null to object") : v;
        On("keys", (_, a) => new Arr(KeysOf(Own(a.At(0))).Select(k => (V)(string)k)));
        On("values", (_, a) => new Arr(KeysOf(Own(a.At(0))).Select(k => a[0][(V)(string)k])));
        On("entries", (_, a) => new Arr(KeysOf(Own(a.At(0))).Select(k => Arr((string)k, a[0][(V)(string)k]))));
        On("assign", (_, a) => { foreach (var from in a.Skip(1)) if (!from.Nullish) foreach (var k in KeysOf(from)) a[0][(V)(string)k] = from[(V)(string)k]; return a[0]; });
        On("freeze", (_, a) => Freeze(a.At(0)));
        On("isFrozen", (_, a) => a.At(0).O is not Object { Frozen: false });
        Def(f, "fromEntries", (_, a) => { var o = new Obj(); foreach (var p in Iter(a.At(0))) o.Own[p[0].Key] = new() { Value = p[1] }; return o; });
        Def(f, "is", (_, a) => a.At(0).Equals((object)a.At(1)));
        On("hasOwn", (_, a) => HasOwn(a.At(0), a.At(1)));
        On("getOwnPropertyNames", (_, a) => new Arr((a.At(0).O is Array l ? l.Keys().Append("length") : a.At(0).O is Object o ? o.Own.Keys.Where(k => k is string s && !s.StartsWith('\0')) : KeysOf(a.At(0))).Select(k => (V)(string)k)));
        On("getOwnPropertySymbols", (_, a) => new Arr(a.At(0).O is Object o ? o.Own.Keys.OfType<Symbol>().Select(s => new V(s)) : []));
        On("getPrototypeOf", (_, a) => a.At(0).O switch { Obj { Proto: { } p } => p, Object => Null, string => StringProto, _ => Bridge.Node("Object").Call("getPrototypeOf", a) });
        On("setPrototypeOf", (_, a) => { if (a[0].O is Object o) o.Proto = a.At(1).O as Obj; return a[0]; });
        Def(f, "create", (_, a) =>
        {
            if (a.At(0).O is Remote) return Bridge.Node("Object").Call("create", a);
            var o = new Obj { Proto = a.At(0).O as Obj };
            foreach (var k in KeysOf(a.At(1))) Define(o, k, a[1][(V)(string)k]);
            return o;
        });
        On("defineProperty", (_, a) => { Define((Obj)a[0].O, a.At(1).Key, a.At(2)); return a[0]; });
        On("defineProperties", (_, a) => { foreach (var k in KeysOf(a.At(1))) Define((Obj)a[0].O, k, a[1][(V)(string)k]); return a[0]; });
        On("getOwnPropertyDescriptor", (_, a) => a.At(0).O is Array l && l.Has(a.At(1).Key) ? Obj(("value", l.Get(a[1].Key, l)), ("writable", true), ("enumerable", true), ("configurable", true))
            : a.At(0).O is Object o && o.Own.TryGetValue(a.At(1).Key, out var p) ? p.Get is null && p.Set is null ? Obj(("value", p.Value), ("writable", !o.Frozen), ("enumerable", !p.Hidden), ("configurable", !o.Frozen))
            : Obj(("get", p.Get ?? Undefined), ("set", p.Set ?? Undefined), ("enumerable", !p.Hidden), ("configurable", true)) : Undefined);
        static bool HasOwn(V v, V key) => v.O switch { Remote => Bridge.Node("Object").Call("hasOwn", v, key).Truthy, Arr a => a.Own.ContainsKey(key.Key) || (key.Key is not Symbol && a.Has(key.Key) && (key.O is "length" || char.IsAsciiDigit(key.ToString()[0]))), Obj o => o.Own.ContainsKey(key.Key), string => KeysOf(v).Contains(key.Key), _ => false };
        static void Define(Obj o, object key, V d)
        {
            var had = o.Own.TryGetValue(key, out var p);
            if (!had) p = new() { Hidden = true, Value = Undefined };
            if (In("enumerable", d)) p.Hidden = !d["enumerable"].Truthy;
            if (d["get"].O is Function or Remote || d["set"].O is Function or Remote) (p.Get, p.Set) = (d["get"].Nullish ? null : d["get"], d["set"].Nullish ? null : d["set"]);
            else if (In("value", d)) (p.Value, p.Get, p.Set) = (d["value"], null, null);
            if (o is Array && key is string s && s.All(char.IsAsciiDigit)) o.Put(key, p.Value, o); else o.Own[key] = p;
        }
    }

    private static void Functions()
    {
        Def(FunctionProto, "call", (t, a) => t.CallOn(a.At(0), a.Length > 1 ? a[1..] : []));
        Def(FunctionProto, "apply", (t, a) => t.CallOn(a.At(0), a.At(1).Nullish ? [] : [.. Iter(a[1])]));
        Def(FunctionProto, "bind", (t, a) => new Fn($"bound {t["name"]}", (_, more) => t.CallOn(a.At(0), [.. a.Skip(1), .. more])) { Make = more => t.New([.. a.Skip(1), .. more]) });
        Def(FunctionProto, "toString", (t, _) => $"function {t["name"]}() {{ [native code] }}");
        Type("Function", FunctionProto, a => Bridge.Node("Function").New(a));
    }

    private static void Arrays()
    {
        void On(string name, Func<Arr, V[], V> f) => Def(ArrayProto, name, (t, a) => t.O is Array l ? f(l, a) : t.O is Remote ? Bridge.Node("Array")["prototype"][name].CallOn(t, a)
            : f(t.O is string ? new Arr(t.ToString().Select(c => (V)c.ToString())) : new Arr(Enumerable.Range(0, (int)Math.Max(0, t["length"].Number is var n && double.IsNaN(n) ? 0 : n)).Select(i => t[i])), a));
        static V Made(IEnumerable<V> l) => new Arr(l);
        // The list may change while the function runs.
        static IEnumerable<(V, int)> Each(Arr l) { for (int i = 0, n = l.L.Count; i < n && i < l.L.Count; i++) yield return (l.L[i], i); }
        static IEnumerable<(V, int)> Back(Arr l) { for (var i = l.L.Count - 1; i >= 0; i--) if (i < l.L.Count) yield return (l.L[i], i); }
        static bool Yes(V[] a, V v, int i, Arr l) => a.At(0).CallOn(a.At(1), v, i, l).Truthy;
        On("push", (l, a) => { if (l.Frozen) throw TypeError("Cannot add property, object is not extensible"); l.L.AddRange(a); return l.L.Count; });
        On("pop", (l, _) => { if (l.L.Count == 0) return Undefined; var v = l.L[^1]; l.L.RemoveAt(l.L.Count - 1); return v; });
        On("shift", (l, _) => { if (l.L.Count == 0) return Undefined; var v = l.L[0]; l.L.RemoveAt(0); return v; });
        On("unshift", (l, a) => { l.L.InsertRange(0, a); return l.L.Count; });
        On("slice", (l, a) => { var (from, to) = (Clamp(Num(a, 0).Number, l.L.Count), Clamp(Num(a, 1, l.L.Count).Number, l.L.Count)); return Made(l.L.Skip(from).Take(Math.Max(0, to - from))); });
        On("splice", (l, a) =>
        {
            var from = Clamp(Num(a, 0).Number, l.L.Count);
            var count = a.Length == 0 ? 0 : a.Length == 1 ? l.L.Count - from : (int)Math.Clamp(Num(a, 1).Number, 0, l.L.Count - from);
            var gone = Made(l.L.GetRange(from, count));
            l.L.RemoveRange(from, count);
            l.L.InsertRange(from, a.Skip(2));
            return gone;
        });
        On("concat", (l, a) => Made(l.L.Concat(a.SelectMany(x => x.O is Array or Remote { Kind: "a" } ? Iter(x) : [x]))));
        On("join", (l, a) => string.Join(a.At(0).O is null ? "," : a[0].ToString(), l.L.Select(x => x.Nullish ? "" : x.ToString())));
        On("toString", (l, _) => string.Join(",", l.L.Select(x => x.Nullish ? "" : x.ToString())));
        On("reverse", (l, _) => { l.L.Reverse(); return l; });
        On("toReversed", (l, _) => Made(Enumerable.Reverse(l.L)));
        On("indexOf", (l, a) => l.L.FindIndex(Clamp(Num(a, 1).Number, l.L.Count), x => x == a.At(0)));
        On("lastIndexOf", (l, a) => l.L.FindLastIndex(x => x == a.At(0)));
        On("includes", (l, a) => l.L.Any(x => x.Equals((object)a.At(0))));
        On("find", (l, a) => { foreach (var (v, i) in Each(l)) if (Yes(a, v, i, l)) return v; return Undefined; });
        On("findIndex", (l, a) => { foreach (var (v, i) in Each(l)) if (Yes(a, v, i, l)) return i; return -1; });
        On("findLast", (l, a) => { foreach (var (v, i) in Back(l)) if (Yes(a, v, i, l)) return v; return Undefined; });
        On("findLastIndex", (l, a) => { foreach (var (v, i) in Back(l)) if (Yes(a, v, i, l)) return i; return -1; });
        On("filter", (l, a) => Made([.. Each(l).Where(x => Yes(a, x.Item1, x.Item2, l)).Select(x => x.Item1)]));
        On("map", (l, a) => Made([.. Each(l).Select(x => a.At(0).CallOn(a.At(1), x.Item1, x.Item2, l))]));
        On("forEach", (l, a) => { foreach (var (v, i) in Each(l)) a.At(0).CallOn(a.At(1), v, i, l); return Undefined; });
        On("some", (l, a) => { foreach (var (v, i) in Each(l)) if (Yes(a, v, i, l)) return true; return false; });
        On("every", (l, a) => { foreach (var (v, i) in Each(l)) if (!Yes(a, v, i, l)) return false; return true; });
        static V Fold(IEnumerable<(V, int)> each, Arr l, V[] a)
        {
            var (sum, has) = (a.At(1), a.Length > 1);
            foreach (var (v, i) in each) (sum, has) = (has ? a.At(0).Invoke(sum, v, i, l) : v, true);
            return has ? sum : throw TypeError("Reduce of empty array with no initial value");
        }
        On("reduce", (l, a) => Fold(Each(l), l, a));
        On("reduceRight", (l, a) => Fold(Back(l), l, a));
        static List<V> Sorted(Arr l, V[] a)
        {
            var by = a.At(0);
            var order = Comparer<V>.Create(by.O is null ? (x, y) => string.CompareOrdinal(x.ToString(), y.ToString()) : (x, y) => by.Invoke(x, y).Number is var n && n < 0 ? -1 : n > 0 ? 1 : 0);
            return [.. l.L.Where(x => x.O is not null).OrderBy(x => x, order), .. l.L.Where(x => x.O is null)]; // keeps equal ones in order, as JavaScript does
        }
        On("sort", (l, a) => { var s = Sorted(l, a); l.L.Clear(); l.L.AddRange(s); return l; });
        On("toSorted", (l, a) => Made(Sorted(l, a)));
        static IEnumerable<V> Flat(IEnumerable<V> l, double depth) => l.SelectMany(x => depth > 0 && x.O is Array or Remote { Kind: "a" } && depth > 0 ? Flat(Iter(x), depth - 1) : [x]);
        On("flat", (l, a) => Made([.. Flat(l.L, Num(a, 0, 1).Number)]));
        On("flatMap", (l, a) => Made([.. Flat([.. Each(l).Select(x => a.At(0).CallOn(a.At(1), x.Item1, x.Item2, l))], 1)]));
        On("fill", (l, a) => { for (int i = Clamp(Num(a, 1).Number, l.L.Count), to = Clamp(Num(a, 2, l.L.Count).Number, l.L.Count); i < to; i++) l.L[i] = a.At(0); return l; });
        On("at", (l, a) => (int)Num(a, 0).Number is var i && i < 0 ? l.At(i + l.L.Count) : l.At(i));
        On("keys", (l, _) => new Steps(Each(l).Select(x => (V)x.Item2)));
        On("values", (l, _) => new Steps(Iter(l)));
        On("entries", (l, _) => new Steps(Each(l).Select(x => Arr(x.Item2, x.Item1))));
        ArrayProto.Own[Iterator] = ArrayProto.Own["values"];
        var f = Type("Array", ArrayProto, a => a.Length == 1 && a[0].O is double n ? Made(Enumerable.Repeat(Undefined, (int)n)) : Made(a));
        Def(f, "isArray", (_, a) => a.At(0).O is Array or Remote { Kind: "a" });
        Def(f, "of", (_, a) => Made(a));
        Def(f, "from", (_, a) =>
        {
            var v = a.At(0);
            var list = v.O is string or Array or Table or Steps || (v.O is Object o && !(v.O is Remote r ? r.Bridge.Ask(new { op = "each", t = r.Bridge.Pack(v) }) : o.Get(Iterator, v)).Nullish) ? Iter(v) : v.O is Object ? Enumerable.Range(0, Math.Max(0, v["length"].Int)).Select(i => v[i]) : [];
            return Made([.. a.At(1).O is null ? list : list.Select((x, i) => a[1].Invoke(x, i))]);
        });
        Def(StepsProto, "next", (t, a) =>
        {
            var s = (Steps)t.O;
            s.Sent = a.At(0);
            if (s.E.MoveNext()) return Obj(("value", s.E.Current), ("done", false));
            var last = s.Result;
            s.Result = Undefined;
            return Obj(("value", last), ("done", true));
        });
        // A generator with "yield" in a "try" that catches is not converted, so none here could catch it.
        Def(StepsProto, "throw", (t, a) => { ((Steps)t.O).E.Dispose(); throw new JsError(a.At(0)); });
        Def(StepsProto, "return", (t, a) => { ((Steps)t.O).E.Dispose(); return Obj(("value", a.At(0)), ("done", true)); });
        StepsProto.Own[Iterator] = new() { Hidden = true, Value = new Fn("[Symbol.iterator]", (t, _) => t) };
        foreach (var name in new[] { "map", "filter", "forEach", "some", "every", "find", "reduce" }) Def(StepsProto, name, (t, a) => List(t).Call(name, a));
        Def(StepsProto, "toArray", (t, _) => List(t));
    }

    private static V Groups(System.Text.RegularExpressions.Match m, string input)
    {
        var a = new Arr(m.Groups.Values.Select(g => g.Success ? g.Value : Undefined));
        a.Hide("index", m.Index); a.Hide("input", input); a.Hide("groups", Undefined);
        return a;
    }
    private static V Exec(Rx r, string s)
    {
        var from = r.Global ? r.Last : 0;
        var m = from <= s.Length ? r.R.Match(s, from) : null;
        if (m is not { Success: true }) { if (r.Global) r.Last = 0; return Null; }
        if (r.Global) r.Last = m.Index + m.Length;
        return Groups(m, s);
    }
    private static string Swapped(string with, string s, int at, string found, IList<V> groups) => !with.Contains('$') ? with : JsRegex.Get(@"\$(?:(\$)|(&)|(`)|(')|(\d\d?))").Replace(with, m =>
    {
        if (m.Groups[1].Success) return "$";
        if (m.Groups[2].Success) return found;
        if (m.Groups[3].Success) return s[..at];
        if (m.Groups[4].Success) return s[(at + found.Length)..];
        var d = m.Groups[5].Value;
        if (int.Parse(d) is var n && n >= 1 && n <= groups.Count) return groups[n - 1].Nullish ? "" : groups[n - 1].ToString();
        return d.Length == 2 && d[0] != '0' && d[0] - '0' <= groups.Count ? (groups[d[0] - '1'].Nullish ? "" : groups[d[0] - '1'].ToString()) + d[1] : m.Value;
    });
    private static V Replace(string s, V what, V with, bool all)
    {
        var how = with.O is Function or Remote ? null : with.ToString();
        if (what.O is Rx r)
        {
            r.Last = 0;
            return r.R.Replace(s, m =>
            {
                List<V> groups = [.. m.Groups.Values.Skip(1).Select(g => g.Success ? g.Value : Undefined)];
                return how is null ? with.Invoke([m.Value, .. groups, m.Index, s]).ToString() : Swapped(how, s, m.Index, m.Value, groups);
            }, r.Global ? -1 : 1);
        }
        var (find, made, from) = (what.ToString(), new StringBuilder(), 0);
        for (var at = s.IndexOf(find, StringComparison.Ordinal); at >= 0; at = s.IndexOf(find, at + Math.Max(1, find.Length), StringComparison.Ordinal))
        {
            made.Append(s, from, at - from).Append(how is null ? with.Invoke(find, at, s).ToString() : Swapped(how, s, at, find, []));
            from = at + find.Length;
            if (!all || at + Math.Max(1, find.Length) > s.Length) break;
        }
        return made.Append(s, from, s.Length - from).ToString();
    }
    private static void Strings()
    {
        void On(string name, Func<string, V[], V> f) => Def(StringProto, name, (t, a) => t.Nullish ? throw TypeError($"String.prototype.{name} called on null or undefined") : f(t.ToString(), a));
        static V Cut(string s, double from, double to) => from < to ? s[(int)from..(int)to] : "";
        On("toString", (s, _) => s); On("valueOf", (s, _) => s);
        On("charAt", (s, a) => (int)Num(a, 0).Number is var i && i >= 0 && i < s.Length ? s[i].ToString() : "");
        On("charCodeAt", (s, a) => (int)Num(a, 0).Number is var i && i >= 0 && i < s.Length ? s[i] : double.NaN);
        On("codePointAt", (s, a) => (int)Num(a, 0).Number is var i && i >= 0 && i < s.Length ? char.IsHighSurrogate(s[i]) && i + 1 < s.Length && char.IsLowSurrogate(s[i + 1]) ? char.ConvertToUtf32(s[i], s[i + 1]) : s[i] : Undefined);
        On("at", (s, a) => { var i = (int)Num(a, 0).Number; if (i < 0) i += s.Length; return i >= 0 && i < s.Length ? s[i].ToString() : Undefined; });
        On("indexOf", (s, a) => s.IndexOf(a.At(0).ToString(), (int)Math.Clamp(Num(a, 1).Number, 0, s.Length), StringComparison.Ordinal));
        On("lastIndexOf", (s, a) => { var find = a.At(0).ToString(); for (var i = (int)Math.Min(Num(a, 1, s.Length).Number, s.Length - find.Length); i >= 0; i--) if (string.CompareOrdinal(s, i, find, 0, find.Length) == 0) return i; return -1; });
        On("includes", (s, a) => s.IndexOf(a.At(0).ToString(), (int)Math.Clamp(Num(a, 1).Number, 0, s.Length), StringComparison.Ordinal) >= 0);
        On("startsWith", (s, a) => s[(int)Math.Clamp(Num(a, 1).Number, 0, s.Length)..].StartsWith(a.At(0).ToString(), StringComparison.Ordinal));
        On("endsWith", (s, a) => s[..(int)Math.Clamp(Num(a, 1, s.Length).Number, 0, s.Length)].EndsWith(a.At(0).ToString(), StringComparison.Ordinal));
        On("slice", (s, a) => Cut(s, Clamp(Num(a, 0).Number, s.Length), Clamp(Num(a, 1, s.Length).Number, s.Length)));
        On("substring", (s, a) => { static double In(double d, int n) => double.IsNaN(d) ? 0 : Math.Clamp(Math.Truncate(d), 0, n); var (x, y) = (In(Num(a, 0).Number, s.Length), In(Num(a, 1, s.Length).Number, s.Length)); return Cut(s, Math.Min(x, y), Math.Max(x, y)); });
        On("substr", (s, a) => { var from = Clamp(Num(a, 0).Number, s.Length); return Cut(s, from, Math.Min(s.Length, from + Math.Max(0, Num(a, 1, s.Length).Number))); });
        On("trim", (s, _) => s.TrimJs()); On("trimStart", (s, _) => s.TrimStartJs()); On("trimEnd", (s, _) => s.TrimEndJs());
        On("toLowerCase", (s, _) => s.ToLowerInvariant()); On("toUpperCase", (s, _) => s.Contains('ß') ? s.Replace("ß", "SS").ToUpperInvariant() : s.ToUpperInvariant());
        On("concat", (s, a) => s + string.Concat(a.Select(x => x.ToString())));
        On("repeat", (s, a) => Num(a, 0).Number is var n && n >= 0 ? string.Concat(Enumerable.Repeat(s, (int)n)) : throw new JsError(Fail("RangeError", $"Invalid count value: {a.At(0)}")));
        static string Pad(string s, V[] a) { var (n, with) = ((int)Num(a, 0).Number - s.Length, a.At(1).O is null ? " " : a[1].ToString()); return n <= 0 || with == "" ? "" : string.Concat(Enumerable.Repeat(with, n / with.Length + 1))[..n]; }
        On("padStart", (s, a) => Pad(s, a) + s); On("padEnd", (s, a) => s + Pad(s, a));
        On("replace", (s, a) => Replace(s, a.At(0), a.At(1), false)); On("replaceAll", (s, a) => Replace(s, a.At(0), a.At(1), true));
        On("search", (s, a) => (a.At(0).O is Rx r ? r : (Rx)Regex(a.At(0).ToString(), "").O).R.Match(s) is { Success: true } m ? m.Index : -1);
        On("match", (s, a) =>
        {
            var r = a.At(0).O as Rx ?? new Rx(a.At(0).O is null ? "(?:)" : a[0].ToString(), "");
            if (!r.Global) return Exec(r, s);
            r.Last = 0;
            return r.R.Matches(s) is { Count: > 0 } all ? new Arr(all.Select(m => (V)m.Value)) : Null;
        });
        On("matchAll", (s, a) => new Steps((a.At(0).O as Rx ?? new Rx(a.At(0).ToString(), "g")).R.Matches(s).Select(m => Groups(m, s))));
        On("split", (s, a) =>
        {
            var most = a.At(1).O is null ? int.MaxValue : (int)a[1].Number;
            if (a.At(0).O is null) return Arr(s);
            var parts = new List<V>();
            if (a[0].O is Rx r)
            {
                if (s == "") return r.R.Match("") is { Success: true } ? Arr() : Arr("");
                var from = 0;
                foreach (System.Text.RegularExpressions.Match m in r.R.Matches(s))
                {
                    if (m.Length == 0 && (m.Index == from || m.Index >= s.Length)) continue;
                    parts.Add(s[from..m.Index]);
                    parts.AddRange(m.Groups.Values.Skip(1).Select(g => g.Success ? g.Value : Undefined));
                    from = m.Index + m.Length;
                }
                parts.Add(s[from..]);
            }
            else if (a[0].ToString() is { Length: > 0 } by) parts.AddRange(s.Split(by).Select(x => (V)x));
            else parts.AddRange(s.Select(c => (V)c.ToString()));
            return new Arr(parts.Take(most));
        });
        StringProto.Own[Iterator] = new() { Hidden = true, Value = new Fn("[Symbol.iterator]", (t, _) => new Steps(Iter(t))) };
        var f = Type("String", StringProto, a => a.Length == 0 ? "" : a[0].O is Symbol s ? $"Symbol({s.Name})" : a[0].ToString());
        Def(f, "fromCharCode", (_, a) => string.Concat(a.Select(x => (char)x.Int)));
        Def(f, "raw", (_, a) => { var raw = a[0]["raw"]; return string.Concat(Iter(raw).Select((x, i) => (i > 0 && i < a.Length ? a[i].ToString() : "") + x)); });

        Def(RegexProto, "exec", (t, a) => Exec((Rx)t.O, a.At(0).ToString()));
        Def(RegexProto, "test", (t, a) => !Exec((Rx)t.O, a.At(0).ToString()).Nullish);
        Def(RegexProto, "toString", (t, _) => $"/{((Rx)t.O).Source}/{((Rx)t.O).Flags}");
        Type("RegExp", RegexProto, a => a.At(0) switch { { O: Rx r } => Regex(r.Source, a.At(1).O is null ? r.Flags : a[1].ToString()), { O: Remote } => Bridge.Node("RegExp").New(a), var s => Regex(s.O is null || s.ToString() == "" ? "(?:)" : s.ToString(), a.At(1).O is null ? "" : a[1].ToString()) });
    }

    private static void Numbers()
    {
        var number = Type("Number", new Obj(), a => a.Length == 0 ? 0 : a[0].O is Remote { Kind: "b" } ? Bridge.Node("Number").Invoke(a) : a[0].Number);
        Type("Boolean", new Obj(), a => a.At(0).Truthy);
        static V Float(V[] a) => JsRegex.Get(@"^\s*([+-]?(?:Infinity|(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?))").Match(a.At(0).ToString()) is { Success: true } m ? ParseNumber(m.Groups[1].Value) : double.NaN;
        static V Whole(V[] a)
        {
            var s = a.At(0).ToString().TrimJs();
            var minus = s.StartsWith('-');
            if (minus || s.StartsWith('+')) s = s[1..];
            var by = (int)Num(a, 1).Number;
            if (by is 0 or 16 && s.StartsWith("0x", StringComparison.OrdinalIgnoreCase)) (s, by) = (s[2..], 16);
            if (by == 0) by = 10;
            var (sum, n) = (0.0, 0);
            foreach (var c in s) { var d = char.IsAsciiDigit(c) ? c - '0' : char.IsAsciiLetter(c) ? char.ToLowerInvariant(c) - 'a' + 10 : 99; if (d >= by) break; sum = sum * by + d; n++; }
            if (by == 10 && n > 15) sum = double.Parse(s[..n], System.Globalization.CultureInfo.InvariantCulture);
            return n == 0 ? double.NaN : minus ? -sum : sum;
        }
        void Both(string name, Code f) { Def(number, name, f); own[name] = number.Own[name].Value; }
        Both("parseFloat", (_, a) => Float(a)); Both("parseInt", (_, a) => Whole(a));
        own["isNaN"] = Arrow("isNaN", (_, a) => double.IsNaN(a.At(0).Number)); own["isFinite"] = Arrow("isFinite", (_, a) => double.IsFinite(a.At(0).Number));
        Def(number, "isNaN", (_, a) => a.At(0).O is double.NaN); Def(number, "isFinite", (_, a) => a.At(0).O is double d && double.IsFinite(d));
        Def(number, "isInteger", (_, a) => a.At(0).O is double d && d == Math.Floor(d) && double.IsFinite(d));
        Def(number, "isSafeInteger", (_, a) => a.At(0).O is double d && d == Math.Floor(d) && Math.Abs(d) <= 9007199254740991);
        var math = new Obj { Base = (Remote)Bridge.Node("Math").O, Builtin = true };
        void One(string name, Func<double, double> f) => Def(math, name, (_, a) => f(a.At(0).Number));
        One("floor", Math.Floor); One("ceil", Math.Ceiling); One("round", d => Math.Floor(d + 0.5)); One("trunc", Math.Truncate); One("abs", Math.Abs); One("sqrt", Math.Sqrt); One("sign", d => double.IsNaN(d) ? d : Math.Sign(d));
        Def(math, "random", (_, _) => Random.Shared.NextDouble());
        Def(math, "max", (_, a) => a.Aggregate(double.NegativeInfinity, (m, x) => Math.Max(m, x.Number))); Def(math, "min", (_, a) => a.Aggregate(double.PositiveInfinity, (m, x) => Math.Min(m, x.Number)));
        Def(math, "pow", (_, a) => Math.Pow(a.At(0).Number, a.At(1).Number));
        own["Math"] = math;
        var json = new Obj { Base = (Remote)Bridge.Node("JSON").O, Builtin = true };
        Def(json, "parse", (_, a) =>
        {
            if (a.At(1).O is null && a.At(0).O is string s) try { return Read(JsonNode.Parse(s, null, new() { MaxDepth = 1000 })); } catch (Exception e) when (e is JsonException or ArgumentException) { /* Node says what is wrong with it */ }
            return Bridge.Node("JSON").Call("parse", a);
        });
        own["JSON"] = json;
        static V Read(JsonNode n) => n switch
        {
            null => Null,
            JsonArray a => new Arr(a.Select(Read)),
            JsonObject o => Obj([.. o.Select(p => ((V)p.Key, Read(p.Value)))]),
            _ => n.GetValueKind() switch { JsonValueKind.String => (string)n, JsonValueKind.Number => (double)n, var k => k == JsonValueKind.True },
        };
        var symbols = new Dictionary<string, V>();
        var symbol = Type("Symbol", new Obj(), _ => throw TypeError("Symbol is not a constructor"), (_, a) => new V(new Symbol(a.At(0).O is null ? "" : a[0].ToString())));
        symbol.Hide("iterator", new(Iterator)); symbol.Hide("asyncIterator", new(AsyncIterator));
        Def(symbol, "for", (_, a) => symbols.TryGetValue(a.At(0).ToString(), out var v) ? v : symbols[a.At(0).ToString()] = new(new Symbol(a.At(0).ToString())));
    }

    private static void Tables()
    {
        static Table T(V v) => v.O as Table ?? throw TypeError("Method called on an incompatible object");
        // Remote maps answer for themselves, so these are only for the ones made here.
        void Both(Obj p)
        {
            Def(p, "has", (t, a) => T(t).D.ContainsKey(a.At(0)));
            Def(p, "delete", (t, a) => T(t).D.Remove(a.At(0)));
            Def(p, "clear", (t, _) => { T(t).D.Clear(); return Undefined; });
            Def(p, "forEach", (t, a) => { foreach (var (k, v) in Live(T(t))) a.At(0).CallOn(a.At(1), v, k, t); return Undefined; });
            Def(p, "keys", (t, _) => new Steps(Live(T(t)).Select(x => x.Item1)));
            Def(p, "values", (t, _) => new Steps(Live(T(t)).Select(x => x.Item2)));
            Def(p, "entries", (t, _) => new Steps(Live(T(t)).Select(x => Arr(x.Item1, x.Item2))));
        }
        static IEnumerable<(V, V)> Live(Table t) => t.D.Select(p => (p.Key, p.Value)).ToList();
        foreach (var name in new[] { "Map", "WeakMap" })
        {
            var p = new Obj();
            Both(p);
            Def(p, "get", (t, a) => T(t).D.TryGetValue(a.At(0), out var v) ? v : Undefined);
            Def(p, "set", (t, a) => { T(t).D[a.At(0)] = a.At(1); return t; });
            p.Own[Iterator] = p.Own["entries"];
            Type(name, p, a => { var t = new Table { Proto = p }; if (!a.At(0).Nullish) foreach (var x in Iter(a[0])) t.D[x[0]] = x[1]; return t; });
        }
        foreach (var name in new[] { "Set", "WeakSet" })
        {
            var p = new Obj();
            Both(p);
            Def(p, "add", (t, a) => { T(t).D[a.At(0)] = a.At(0); return t; });
            p.Own[Iterator] = p.Own["values"];
            Type(name, p, a => { var t = new Table { Proto = p, Set = true }; if (!a.At(0).Nullish) foreach (var x in Iter(a[0])) t.D[x] = x; return t; });
        }
    }

    private static void Promises()
    {
        Def(PromiseProto, "then", (t, a) => Promise(Then(t, a.At(0), a.At(1))));
        Def(PromiseProto, "catch", (t, a) => Promise(Then(t, Undefined, a.At(0))));
        Def(PromiseProto, "finally", (t, a) => Promise(Finally(t, a.At(0))));
        static async Promised<V> Finally(V p, V f) { try { return await Await(p); } finally { await Await(f.Invoke()); } }
        var type = Type("Promise", PromiseProto, a =>
        {
            var p = new Later();
            try { a.At(0).Invoke(Arrow("resolve", (_, x) => { Settle(p, x.At(0)); return Undefined; }), Arrow("reject", (_, x) => { Fails(p, new JsError(x.At(0))); return Undefined; })); }
            catch (Exception e) { Fails(p, new JsError(Caught(e))); }
            return p;
        }, (_, _) => throw TypeError("Promise constructor cannot be invoked without 'new'"));
        Def(type, "resolve", (_, a) => { if (a.At(0).O is Later or Remote { Kind: "p" }) return a[0]; var p = new Later(); Settle(p, a.At(0)); return p; });
        Def(type, "reject", (_, a) => { var p = new Later(); Fails(p, new JsError(a.At(0))); return p; });
        static Task<V>[] All(V[] a) => [.. Iter(a.At(0)).Select(TaskOf)];
        static async Promised<V> Every(Task<V>[] all)
        {
            var (left, failed) = (all.Length, new TaskCompletionSource<V>(TaskCreationOptions.RunContinuationsAsynchronously));
            if (left == 0) return new Arr([]);
            foreach (var t in all) Follow(t);
            await failed.Task;
            return new Arr(all.Select(t => t.Result));
            async void Follow(Task<V> t) { try { await t; if (--left == 0) failed.TrySetResult(Undefined); } catch (Exception e) { failed.TrySetException(e); } }
        }
        Def(type, "all", (_, a) => Promise(Every(All(a))));
        Def(type, "allSettled", (_, a) => Promise(Every([.. All(a).Select(async t => { try { return Obj(("status", "fulfilled"), ("value", await t)); } catch (JsError e) { return Obj(("status", "rejected"), ("reason", e.Value)); } })])));
        // Not Task.WhenAny, which goes on in another thread.
        static async Promised<V> First(Task<V>[] all)
        {
            var one = new TaskCompletionSource<V>(TaskCreationOptions.RunContinuationsAsynchronously);
            foreach (var t in all) Follow(t);
            return await one.Task;
            async void Follow(Task<V> t) { try { one.TrySetResult(await t); } catch (Exception e) { one.TrySetException(e); } }
        }
        Def(type, "race", (_, a) => Promise(First(All(a))));
        static async Promised<V> Any(Task<V>[] all) { var (left, one) = (all.Length, new TaskCompletionSource<V>(TaskCreationOptions.RunContinuationsAsynchronously)); foreach (var t in all) Follow(t); return await one.Task; async void Follow(Task<V> t) { try { one.TrySetResult(await t); } catch (JsError) { if (--left == 0) one.TrySetException(new JsError(Fail("Error", "All promises were rejected"))); } } }
        Def(type, "any", (_, a) => Promise(Any(All(a))));
    }

    private static void Errors()
    {
        static V Make(Obj proto, V[] a)
        {
            var o = new Obj { Proto = proto };
            if (a.At(0).O is not null) o.Hide("message", a[0].ToString());
            if (a.At(1).O is Object && In("cause", a[1])) o.Hide("cause", a[1]["cause"]);
            o.Hide("stack", $"{proto.Get("name", proto)}: {o.Get("message", o)}\n{Environment.StackTrace}");
            return o;
        }
        ErrorProto.Hide("name", "Error"); ErrorProto.Hide("message", "");
        Def(ErrorProto, "toString", (t, _) => t["message"].ToString() == "" ? t["name"] : $"{t["name"]}: {t["message"]}");
        Type("Error", ErrorProto, a => Make(ErrorProto, a));
        foreach (var name in new[] { "TypeError", "RangeError", "SyntaxError", "ReferenceError", "EvalError", "URIError" })
        {
            var p = new Obj { Proto = ErrorProto };
            p.Hide("name", name); p.Hide("message", "");
            Type(name, p, a => Make(p, a));
        }
    }
}
