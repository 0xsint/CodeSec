// The way to Node.js, where VS Code and the npm packages are. Written by CodeSec beside each converted extension.
// Only one side runs at a time: who asks waits for the answer, and answers what it is asked meanwhile. So everything
// happens in the same order as in JavaScript, and there are no threads to think of.
#nullable disable
using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading;
using System.Threading.Tasks;

namespace CodeSec.Js;

/// <summary>An object, function, promise or symbol that lives in Node.</summary>
public sealed class Remote : Obj
{
    public readonly Bridge Bridge;
    public readonly int Id;
    /// <summary>a: array, f: function, p: promise, b: bigint, s: symbol, o: any other object.</summary>
    public readonly string Kind;
    public Remote(Bridge bridge, int id, string kind) { (Bridge, Id, Kind, Proto) = (bridge, id, kind, null); }
    ~Remote() => Bridge.Free.Enqueue(Id);
    public override V Get(object key, V self) => Bridge.Ask(new { op = "get", t = Bridge.Pack(this), k = Bridge.Pack(new V(key)) });
    public override void Put(object key, V value, V self) => Bridge.Ask(new { op = "put", t = Bridge.Pack(this), k = Bridge.Pack(new V(key)), v = Bridge.Pack(value) });
    public override bool Has(object key) => Bridge.Ask(new { op = "has", t = Bridge.Pack(this), k = Bridge.Pack(new V(key)) }).Truthy;
}

public sealed class Bridge(TextReader from, TextWriter to, Func<string, V> run) : SynchronizationContext
{
    private sealed class Known { public Obj O; public int Sent; public bool Told; }
    private static readonly JsonSerializerOptions Json = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping, MaxDepth = 1000 };
    internal readonly ConcurrentQueue<int> Free = new();
    private readonly Queue<(SendOrPostCallback, object)> later = new();
    private readonly Dictionary<int, Known> mine = []; // what Node has of this side
    private readonly System.Runtime.CompilerServices.ConditionalWeakTable<Obj, object> ids = [];
    private readonly Dictionary<int, WeakReference<Obj>> extends = []; // Node's objects that are the base of one of this side
    private readonly Dictionary<int, TaskCompletionSource<V>> waiting = [];
    private readonly Dictionary<string, V> globals = [];
    private readonly Dictionary<int, Symbol> symbols = [];
    private int lastId, depth;

    public override void Post(SendOrPostCallback d, object state) => later.Enqueue((d, state));
    public override void Send(SendOrPostCallback d, object state) => d(state);

    /* ---------------- values on their way ---------------- */
    public JsonNode Pack(V v) => Pack(v, []);
    public JsonArray Pack(V[] list) { var seen = new HashSet<Obj>(); return new([.. list.Select(v => Pack(v, seen))]); }
    private JsonNode Pack(V v, HashSet<Obj> seen)
    {
        switch (v.O)
        {
            case null: return new JsonObject { ["u"] = 1 };
            case DBNull: return null;
            case bool b: return JsonValue.Create(b);
            case string s: return JsonValue.Create(s);
            case double d: return double.IsFinite(d) ? JsonValue.Create(d) : new JsonObject { ["n"] = Js.NumberText(d) };
            case Symbol { Far: { } far }: return new JsonObject { ["h"] = far.Id };
            case Symbol s: return new JsonObject { ["s"] = s.Known(), ["d"] = s.Name };
            case Remote r: return new JsonObject { ["h"] = r.Id };
            case Obj { Builtin: true, Base: { } own }: return new JsonObject { ["h"] = own.Id };
            case Rx r: return new JsonObject { ["r"] = new JsonArray(r.Source, r.Flags) };
            case Steps s: return new JsonObject { ["g"] = new JsonArray([.. Js.Iter(v).Select(x => Pack(x, seen))]) };
        }
        var o = (Obj)v.O;
        if (!ids.TryGetValue(o, out var known)) ids.Add(o, known = ++lastId);
        var id = (int)known;
        if (!mine.TryGetValue(id, out var k)) k = mine[id] = new() { O = o };
        var made = new JsonObject { ["c"] = id };
        if (!seen.Add(o)) return made; // it is in this message already
        k.Sent++;
        switch (o)
        {
            case Fn f: made["f"] = f.Name; return made;
            case Arr a: made["a"] = new JsonArray([.. a.L.Select(x => Pack(x, seen))]); return made;
            case Table { Set: true } t: made["e"] = new JsonArray([.. t.D.Keys.Select(x => Pack(x, seen))]); return made;
            case Table t: made["m"] = new JsonArray([.. t.D.Select(x => (JsonNode)new JsonArray(Pack(x.Key, seen), Pack(x.Value, seen)))]); return made;
            case Later p:
                var task = p.Source.Task;
                made["p"] = task.IsCompletedSuccessfully ? 1 : task.IsCompleted ? 2 : 0;
                if (task.IsCompletedSuccessfully) made["v"] = Pack(task.Result, seen);
                else if (task.IsCompleted) made["v"] = Pack(((JsError)task.Exception.InnerException).Value, seen);
                else if (!k.Told) { k.Told = true; Follow(id, task); }
                return made;
        }
        if (o.Base is { } above) { made["b"] = above.Id; if (!extends.ContainsKey(above.Id)) extends[above.Id] = new(o); }
        if (Js.IsError(o)) made["x"] = 1;
        var (shown, hidden, read) = (new JsonArray(), new JsonArray(), new JsonArray());
        var names = new HashSet<object>();
        for (var at = o; at is not null && at != Js.ObjectProto; at = at.Proto)
            foreach (var (key, p) in at.Own)
            {
                if (key is "constructor" || (key is string t && t.StartsWith('\0')) || !names.Add(key)) continue;
                var name = Pack(new V(key), seen);
                if (p.Get is not null) read.Add(new JsonArray(name, Pack(p.Get, seen), at == o && !p.Hidden));
                else if (p.Set is null) (at == o && !p.Hidden ? shown : hidden).Add(new JsonArray(name, Pack(p.Value, seen)));
            }
        made["o"] = shown;
        if (hidden.Count > 0) made["i"] = hidden;
        if (read.Count > 0) made["l"] = read;
        return made;
    }
    private async void Follow(int id, Task<V> task)
    {
        V v; var ok = true;
        try { v = await task; } catch (JsError e) { (v, ok) = (e.Value, false); }
        Ask(new { op = "settle", p = id, ok, v = Pack(v) });
    }
    private V Unpack(JsonNode n)
    {
        switch (n)
        {
            case null: return Js.Null;
            case JsonValue x: return x.GetValueKind() switch { JsonValueKind.String => (string)x, JsonValueKind.Number => (double)x, var kind => kind == JsonValueKind.True };
            case JsonObject o when o.ContainsKey("h"):
                var id = (int)o["h"];
                if ((string)o["k"] == "s") return new(symbols.TryGetValue(id, out var symbol) ? symbol : symbols[id] = new((string)o["d"]) { Far = new(this, id, "s") });
                var r = new Remote(this, id, (string)o["k"]);
                return extends.TryGetValue(id, out var e) && e.TryGetTarget(out var own) ? own : r;
            case JsonObject o when o["c"] is { } c: return mine[(int)c].O;
            case JsonObject o when o["n"] is { } d: return Js.ParseNumber((string)d);
            case JsonObject o when o["s"] is { } s: return new(Symbol.Of((int)s));
            default: return Js.Undefined;
        }
    }

    /* ---------------- talking ---------------- */
    private void Say(JsonObject message)
    {
        if (!Free.IsEmpty)
        {
            var free = new JsonArray();
            while (Free.TryDequeue(out var id)) free.Add(id);
            message["free"] = free;
        }
        to.Write(message.ToJsonString(Json));
        to.Write('\n');
        to.Flush();
    }
    private JsonNode Hear()
    {
        if (from.ReadLine() is not { } line) { Environment.Exit(0); return null; } // Node has ended
        var m = JsonNode.Parse(line, null, new() { MaxDepth = 1000 });
        foreach (var gone in m["free"]?.AsArray() ?? [])
            if (mine.TryGetValue((int)gone[0], out var k) && (k.Sent -= (int)gone[1]) <= 0) mine.Remove((int)gone[0]);
        return m;
    }
    /// <summary>Has Node do something, and gives its result. What Node threw is thrown here.</summary>
    public V Ask(object what)
    {
        Say(JsonSerializer.SerializeToNode(what, Json).AsObject());
        while (true)
        {
            var m = Hear();
            if (m["i"] is not null) { Answer(m); continue; }
            var v = Unpack(m["v"]);
            return (bool)m["ok"] ? v : throw new JsError(v);
        }
    }
    private void Answer(JsonNode m)
    {
        V result; var ok = true;
        depth++;
        try
        {
            result = (string)m["i"] switch
            {
                "run" => run((string)m["m"]),
                "done" => Done(m),
                "new" => Unpack(m["f"]).New(List(m["a"])),
                _ => Unpack(m["f"]).CallOn(Unpack(m["t"]), List(m["a"])),
            };
        }
        catch (Exception e) { (result, ok) = (Js.Caught(e), false); }
        if (depth == 1) while (later.TryDequeue(out var next)) next.Item1(next.Item2); // as JavaScript does when nothing else is left to do
        depth--;
        Say(new() { ["ok"] = ok, ["v"] = Pack(result) });
    }
    private V[] List(JsonNode a) => [.. a.AsArray().Select(Unpack)];
    private V Done(JsonNode m)
    {
        waiting.Remove((int)m["w"], out var source);
        var v = Unpack(m["v"]);
        if ((bool)m["ok2"]) source.SetResult(v); else source.SetException(new JsError(v));
        return Js.Undefined;
    }
    public Task<V> Wait(V promise)
    {
        var source = waiting[++lastId] = new(TaskCreationOptions.RunContinuationsAsynchronously);
        Ask(new { op = "then", t = Pack(promise), w = lastId });
        return source.Task;
    }
    public List<V> List(V v)
    {
        Say(JsonSerializer.SerializeToNode(new { op = "list", t = Pack(v) }, Json).AsObject());
        while (true)
        {
            var m = Hear();
            if (m["i"] is not null) { Answer(m); continue; }
            return (bool)m["ok"] ? [.. m["l"].AsArray().Select(Unpack)] : throw new JsError(Unpack(m["v"]));
        }
    }
    /// <summary>A global of Node's.</summary>
    public V Node(string name) => globals.TryGetValue(name, out var v) ? v : globals[name] = Ask(new { op = "global", k = name });
    public V Require(string file, string name) => Ask(new { op = "require", f = file, k = name });

    public void Loop()
    {
        SetSynchronizationContext(this);
        while (true) Answer(Hear());
    }
}

/// <summary>The extension's own files, each of them one method.</summary>
public static class Modules
{
    public delegate void Body(V module, V exports, V require, V filename, V dirname);
    public static readonly Dictionary<string, Body> All = [];
    private static readonly Dictionary<string, V> loaded = [];
    private static string root;

    /// <summary>The extension's folder, and then nothing but talking to Node until it ends.</summary>
    public static void Start(string folder)
    {
        root = folder;
        var utf8 = new UTF8Encoding(false);
        Js.Begin(new Bridge(new StreamReader(Console.OpenStandardInput(), utf8, false, 1 << 16), new StreamWriter(Console.OpenStandardOutput(), utf8, 1 << 16), Load));
        // Deeply nested code needs more room than the first thread has.
        var thread = new Thread(Js.Bridge.Loop, 256 << 20);
        thread.Start();
        thread.Join();
    }
    private static V Load(string file)
    {
        Js.Ready();
        if (loaded.TryGetValue(file, out var known)) return known["exports"];
        var full = Path.Combine(root, file.Replace('/', Path.DirectorySeparatorChar));
        var module = loaded[file] = Js.Obj(("exports", Js.Obj()), ("id", full), ("filename", full));
        var require = Js.Arrow("require", (_, a) => Require(file, a.At(0).ToString()));
        require["import"] = Js.Async("import", async (_, a) => Local(file, a.At(0).ToString()) is { } mine ? Load(mine) : await Js.Await(Js.Bridge.Ask(new { op = "import", f = file, k = a.At(0).ToString() })));
        try { All[file](module, module["exports"], require, full, Path.GetDirectoryName(full)); }
        catch { loaded.Remove(file); throw; }
        return module["exports"];
    }
    private static V Require(string from, string name) => Local(from, name) is { } mine ? Load(mine) : Js.Bridge.Require(from, name);
    /// <summary>Which of the converted files is meant, if it is one of them.</summary>
    private static string Local(string from, string name)
    {
        if (name.StartsWith('.'))
        {
            var parts = new List<string>(from.Split('/')[..^1]);
            foreach (var p in name.Split('/')) if (p == "..") { if (parts.Count > 0) parts.RemoveAt(parts.Count - 1); } else if (p is not ("." or "")) parts.Add(p);
            var path = string.Join('/', parts);
            foreach (var end in new[] { "", ".js", ".cjs", ".mjs", "/index.js" }) if (All.ContainsKey((path + end).TrimStart('/'))) return (path + end).TrimStart('/');
        }
        return null;
    }
}
