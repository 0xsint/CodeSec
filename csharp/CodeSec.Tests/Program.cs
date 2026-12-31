using CodeSec.Core.Ai;
using CodeSec.Core.Cloud;
using CodeSec.App;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Extensions;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;
using CodeSec.Core.Share;
using CodeSec.Core.Vix;

// Answers csharp/parity.js, which compares it with the JavaScript version: one JSON array [function, arguments] per line.
// "vix <folder> [model]" instead asks the real model what comes in, and approves whatever she wants to do. Only for test folders.
Console.InputEncoding = Console.OutputEncoding = new UTF8Encoding(false);
var json = new JsonSerializerOptions(JsonSerializerDefaults.Web);
if (Environment.GetEnvironmentVariable("CODESEC_TEST_CLOUDFLARE") is { Length: > 0 } cf) DomainTunnel.UseForTests(cf);
if (Environment.GetEnvironmentVariable("CODESEC_TEST_CODEX") is { Length: > 0 } settle) GuestCodex.UseForTests(settle);
if (Environment.GetEnvironmentVariable("CODESEC_TEST_CLAUDE") is { Length: > 0 } anthropic) GuestClaude.UseForTests(anthropic);
if (Environment.GetEnvironmentVariable("CODESEC_TEST_HF") is { Length: > 0 } hf) { HuggingFace.Site = hf; Datasets.UseForTests(hf); }

if (args is ["vix", var root, ..])
{
    Assistant vix = null!;
    var notes = new Memory();
    vix = new(() => "http://127.0.0.1:11434", File.Delete, _ => notes, model: () => args.ElementAtOrDefault(2) ?? "");
    while (Console.ReadLine() is { } line)
    {
        var q = JsonNode.Parse(line)!;
        try
        {
            await vix.Ask(new((string)q["text"]!, root, (string?)q["path"], (bool?)q["project"] ?? false), e =>
            {
                Console.WriteLine(JsonSerializer.Serialize(new { e.Type, e.Text, e.State, name = e.Call?.Name, input = e.Call?.Input, e.Needs, e.Error }, json));
                if (e.Needs || e.Type == "question") _ = Task.Run(async () => { await Task.Delay(20); vix.Reply(e.Id, e.Needs ? true : null); });
            }, CancellationToken.None);
        }
        catch (Exception e) { Console.WriteLine(JsonSerializer.Serialize(new { type = "failed", text = e.Message }, json)); }
        Console.WriteLine("{\"type\":\"end\"}");
    }
    await vix.Stop();
    return;
}

// "window <data folder> <channel> <argument>" asks the backend for one thing, as the window would, and agrees to everything.
if (args is ["window", var data, var channel, ..])
{
    var window = new TestWindow(data);
    using var backend = new Backend(window, new Settings(data), null);
    try { Console.WriteLine(JsonSerializer.Serialize(await backend.Invoke(channel, [.. args.Skip(3).Select(x => (JsonNode)x)]), json)); }
    catch (Exception e) { Console.WriteLine($"failed: {e.Message}"); }
    return;
}

// "session <data folder> [folder to open]": the same for a line at a time, [id, channel, ...arguments].
if (args is ["session", var folder, ..])
{
    var settings = new Settings(folder);
    settings.Read();
    using var backend = new Backend(new TestWindow(folder), settings, args.ElementAtOrDefault(2));
    while (Console.ReadLine() is { } asked)
    {
        var a = JsonNode.Parse(asked)!.AsArray();
        _ = Task.Run(async () =>
        {
            string answer;
            try { answer = JsonSerializer.Serialize(new { id = (int)a[0]!, value = (string)a[1]! == "menu" ? Menu((string?)a.ElementAtOrDefault(2)) : await (((string)a[1]!).StartsWith("remote:") ? TestWindow.Remote! : backend.Invoke)(((string)a[1]!).Replace("remote:", ""), [.. a.Skip(2).Select(x => x?.DeepClone())]) }, json); }
            catch (Exception e) { answer = JsonSerializer.Serialize(new { id = (int)a[0]!, error = e.Message }, json); }
            Console.WriteLine($"= {answer}");
        });
    }
    return;
}

while (Console.ReadLine() is { } line)
{
    var a = JsonNode.Parse(line)!.AsArray();
    string S(int i) => (string)a[i]!;
    int N(int i) => (int)a[i]!;
    object? r;
    try
    {
        r = S(0) switch
        {
            "replaceOnce" => Edits.ReplaceOnce(S(1), S(2), S(3)),
            "nearest" => Edits.Nearest(S(1), S(2)),
            "functionAt" => Edits.FunctionAt(S(1), N(2)),
            "partOf" => Edits.PartOf(S(1), S(2)) is { } p ? new { old_text = p.Old, new_text = p.New } : null,
            "changed" => Edits.Changed(S(1), S(2)),
            "realLines" => Edits.RealLines(S(1)),
            "nameFits" => Edits.NameFits(S(1), S(2)),
            "parse" => Assistant.Parse(S(1)) is var (text, call, broken) ? new { text, call = broken ? new { broken = true } : call is null ? null : (object)call } : null,
            "describe" => Context.Describe(S(1), S(2), S(3), N(4)) is var (text, note) ? new { text, note } : null,
            "project" => Context.Project(S(1), S(2), N(3)),
            "undefinedInJs" => Check.JavaScript(S(1)) is { Broken: null } v ? v.Names : null,
            "messagesFor" => Assistant.MessagesFor(S(1), [.. a[2]!.AsArray().Select(m => new Assistant.Message((string)m!["role"]!, (string)m["text"]!, (string?)m["shown"], (bool?)m["result"] ?? false))], false),
            "html" => Explain.Html(S(1)),
            "lint" => Lint.Check(S(1), S(2), a.Count > 3 ? (int?)a[3] : null),
            "output" => LintTools.ByFile(LintTools.Parse(S(1), S(2))),
            "map" => Map(a[1]!.AsArray()),
            "osv" => Osv.Markdown(Osv.Query([new("a", "1.0.0", "npm", "package.json"), new("b", "2.0", "PyPI", "requirements.txt"), new("c", null, "npm", "package.json")], S(1)).GetAwaiter().GetResult(), 2),
            "chatMessages" => Llm.ChatMessages(a[1].Deserialize<Llm.About>(JsonSerializerOptions.Web)!, a[2].Deserialize<List<Turn>>(JsonSerializerOptions.Web)!, S(3)),
            "generateMessages" => CodeGen.Messages(S(1), S(2), S(3), S(4), S(5), (bool)a[6]!),
            "scaffoldMessages" => CodeGen.Scaffold(S(1), S(2), S(3)),
            "extractCode" => CodeGen.Extract(S(1)) is var (code, lang) ? new { code, lang, notes = CodeGen.Notes(S(1)) } : null,
            "extractFiles" => CodeGen.ExtractFiles(S(1)) is var (files, notes) ? new { files, notes } : null,
            "entries" => TrainingEntries(S(1), S(2)),
            "relevant" => Relevant(S(1), S(2), S(3)),
            "action" => Actions.Extract(S(1)) is { } act ? new { act, text = Actions.Describe(act, a.Count > 2 ? S(2) : null) } : null,
            "foundOllama" => ModelSearch.Ollama(S(1)),
            "foundHf" => ModelSearch.HuggingFace(a[1]),
            "thought" => Assistant.Thought(S(1)),
            "recipe" => Models.Parse(S(1)),
            "call" => Web.ExtractCall(S(1)) is var (name, value) ? new { name, value } : null,
            "urls" => Web.UrlsIn(S(1)),
            "publicUrl" => Web.PublicUrl(S(1)),
            "ghostClean" => Ghost.Split(S(2), S(3)) is var at ? new { at, text = Ghost.Clean(S(1), S(2), S(3), at.Space), finished = Ghost.Finished(S(1), S(2), S(3), at.Space) } : null,
            "ghostRequest" => Ghost.Request((bool)a[1]!, S(2), Ghost.Split(S(3), S(4), (bool)a[5]!), S(6), [new("x.js", "function a()")], 160, 0),
            "related" => GhostContext.Related(S(1), S(2), S(3), S(4), a[5]!.AsArray().Select(n => (string)n!), _ => false),
            "detect" => new { build = Shell.Detect(S(1), "build"), test = Shell.Detect(S(1), "test") },
            "knowledge" => Knowledge.For(a[1]!.AsArray().Select(n => (string)n!)) + Knowledge.Techniques,
            "diffLines" => Op.DiffLines(S(1), S(2)),
            "transform" => Op.Transform(a[1].Deserialize<Op>()!, a[2].Deserialize<Op>()!) is var (x, y) ? new[] { x, y } : null,
            "apply" => a[2].Deserialize<Op>()!.Apply(S(1)),
            "move" => Enumerable.Range(0, N(2) + 1).Select(a[1].Deserialize<Op>()!.Move),
            "line" => Op.LineOf(S(1), N(2)),
            "secret" => new Secrets(Path.GetTempPath(), () => [.. a[1]!.AsArray().Select(n => (string)n!)]).Named(S(2)),
            "safe" => Joined.Safe(S(1)),
            "share" => AppLink.ShareFrom(S(1)),
            "link" => AppLink.Read(S(1)) is { } l ? new { l.Open, l.Join } : null,
            "domain" => Domain(S(1)),
            "routed" => DomainTunnel.Routed(S(1)),
            "ngrok" => NgrokTunnel.AddressFor(a[1]!.AsArray(), N(2)),
            "embed" => ShareServer.Embed(S(1), S(2)),
            "activity" => Discord.Activity(5, S(1), S(2), a[3].Deserialize<Discord.Shared>(JsonSerializerOptions.Web), key => S(4) is var own && own != "" ? own : (string)Settings.Merge(CodeSec.Core.Engine.Resources.Json<JsonObject>("settings.json"), [])["discord"]![key]!),
            "extensions" => ImportedExtensions.Find(),
            "bundle" => ImportedExtensions.Bundle(S(1)),
            "status" => Git.Parse(S(1)),
            "corpus" => Fuzz.Corpus(N(1)),
            "fuzzMessages" => Fuzz.Messages(a[1].Deserialize<FuzzTarget>(JsonSerializerOptions.Web)!, S(2).Split('\n'), S(3)),
            "fuzzInputs" => Fuzz.Inputs(S(1)),
            "fuzzScript" => Fuzz.Script(a[1].Deserialize<FuzzTarget>(JsonSerializerOptions.Web)!, S(2), Fuzz.Corpus(N(3)), a[4].Deserialize<FuzzHow>(JsonSerializerOptions.Web)!),
            "judge" => Fuzz.Judge(a[1].Deserialize<FuzzResult>(JsonSerializerOptions.Web)!, [0]) is var (verdict, reason) ? new { verdict, reason } : null,
            "handoff" => Handoff.Build(ProjectMap.Read("/x", [.. a[1]!.AsArray().Select(f => new SourceText((string)f!["path"]!, (string)f["content"]!))], []), (bool)a[2]!, S(3), DateTime.UnixEpoch),
            "complete" => new Completion(S(2)).For(S(1), null, S(3), [.. a[4]!.AsArray().Select(n => (string)n!)]),
            "tasksOf" => Completion.Tasks(S(1)),
            "taskParse" => CodingTasks.Parse(S(1), S(2), a[3].Deserialize<List<CodeFile>>(JsonSerializerOptions.Web)!),
            "taskMessages" => CodingTasks.MessagesFor(a[1].Deserialize<CodingTask>(JsonSerializerOptions.Web)!, N(2)) is var (sent, shown) ? new { messages = sent, shown } : null,
            "leftOut" => a[2]!.AsArray().Select(n => UploadRules.Matcher(a[1]!.AsArray().Select(r => (string)r!))((string)n!)),
            "toggled" => UploadRules.Toggled(a[1]!.AsArray().Select(r => (string)r!), S(2), (bool)a[3]!),
            "together" => VixCode.Together(a[1]!.AsArray().Select(l => l!.AsObject())),
            "split" => VixCode.Split(a[1]!.AsArray().Select(f => new CodeFile((string)f![0]!, new string('x', (int)f[1]!)))) is var (parts, left) ? new { parts = parts.Select(p => p.Count), left } : null,
            var other => throw new InvalidOperationException(other),
        };
    }
    catch (ToolException e) { r = new { error = e.Message }; }
    Console.WriteLine(JsonSerializer.Serialize(r, json));
}

// What the menu offers, or without that chooses one of it.
static object? Menu(string? label)
{
    if (label is null) return TestWindow.Chosen.Where(i => i.Label is not null).Select(i => i.Enabled ? i.Label : $"({i.Label})").ToList();
    TestWindow.Chosen.First(i => i.Label == label).Click!();
    return null;
}
static string? Domain(string typed) { try { return DomainTunnel.Normalize(typed); } catch (CodeSecException) { return null; } }
static object TrainingEntries(string name, string text)
{
    try { return Training.Parse(name, text).Select(Training.ToEntry).OfType<Training.Entry>().ToList(); } catch (FormatException) { return "unreadable"; }
}
static string Relevant(string typed, string request, string lang) { var t = new Training(); t.SetTyped(typed); return t.Relevant(request, lang); }

static object Map(JsonArray files)
{
    var info = ProjectMap.Read("/x", [.. files.Select(f => new SourceText((string)f!["path"]!, (string)f["content"]!))], ["wp-content/plugins/other/a.php", "wp-content/themes/t2/x.css"]);
    return new { info, map = ProjectMap.Markdown(info, [], true), summary = ProjectMap.Summary(info) };
}

internal sealed class Memory : INotes
{
    private List<string> notes = [];
    public List<string> Read() => notes;
    public void Write(List<string> next) => notes = next;
}

internal sealed class TestWindow(string data) : IWindow
{
    public string Data => data;
    public string Home { get; } = Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "../../../../.."));
    public void Send(string channel, object? data) => Console.WriteLine($"{channel} {JsonSerializer.Serialize(data, JsonSerializerOptions.Web)}");
    public void Trash(string file) => File.Delete(file);
    public void Attention() => Console.WriteLine("attention");
    public void Title(string text) { }
    public void Links(string scheme, bool on) => Console.WriteLine($"links {scheme} {on}");
    public void Colours() { }
    public void Menu(IReadOnlyList<MenuItem> items) => Chosen = items;
    public static IReadOnlyList<MenuItem> Chosen { get; private set; } = [];
    public bool Ask(string message, string detail, string yes, string no) { Console.WriteLine(message); return Environment.GetEnvironmentVariable("CODESEC_NO") is not { Length: > 0 } no2 || !message.Contains(no2); }
    public Task InstallExtension(string file) => EditorHost.Install(Path.Combine(Home, "vscode-server"), Path.Combine(Data, "vscode-server"), file);
    public void Open(string target) => Console.WriteLine($"open {target}");
    public Task<string[]> Unsaved(string root) => Task.FromResult(Environment.GetEnvironmentVariable("CODESEC_UNSAVED") is { Length: > 0 } u ? u.Split(',') : []);
    public static Func<string, JsonArray, Task<object?>>? Remote { get; private set; }
    public ISecondWindow OpenRemote(Func<string, JsonArray, Task<object?>> answer, Action closed) { Remote = answer; return new Second(this); }
    /// <summary>Its events are named "remote:…". Folders and files it picks come from the environment.</summary>
    private sealed class Second(TestWindow w) : ISecondWindow
    {
        public void Send(string channel, object? data) => w.Send($"remote-{channel}", data);
        public bool Ask(string message, string detail, string yes, string no) => w.Ask(message, detail, yes, no);
        public string? PickFolder(string title, string? from = null) => Environment.GetEnvironmentVariable("CODESEC_PICK");
        public string? PickFile(string title, string folder) => null;
        public string[] PickFiles(string title) => PickFolder(title) is { } f ? Directory.GetFiles(f) : [];
        public void Close() { }
    }
    public string? PickFolder(string title, string? from = null) => Environment.GetEnvironmentVariable("CODESEC_PICK");
    public string? PickFile(string? from = null) => null;
    public string? PickSave(string suggested) => null;
}
