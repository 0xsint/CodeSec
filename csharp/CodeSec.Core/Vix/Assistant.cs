using System.Net.Http.Json;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Ai;
using CodeSec.Core.Project;

namespace CodeSec.Core.Vix;

/// <summary>The few things that are needed of Ollama, which runs the model.</summary>
public sealed class Ollama(string endpoint)
{
    private static readonly HttpClient Http = new() { Timeout = Timeout.InfiniteTimeSpan };
    private string At(string path) => $"{endpoint.TrimEnd('/')}/api/{path}";

    private static async Task<HttpResponseMessage> Send(HttpRequestMessage request, CancellationToken stop)
    {
        var r = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, stop);
        if (r.IsSuccessStatusCode) return r;
        using (r)
        {
            var text = await r.Content.ReadAsStringAsync(stop);
            try { text = (string?)JsonNode.Parse(text)?["error"] ?? text; } catch (JsonException) { /* it is not JSON */ }
            throw new CodeSecException($"Vix: {text}");
        }
    }
    /// <summary>The texts at which a model has to stop, by its own recipe. Asking for others would replace them.</summary>
    public async Task<string[]> Stops(string model, CancellationToken stop)
    {
        using var r = await Send(new(HttpMethod.Post, At("show")) { Content = JsonContent.Create(new { model }) }, stop);
        var recipe = (string?)(await r.Content.ReadFromJsonAsync<JsonNode>(stop))?["parameters"] ?? "";
        return [.. JsRegex.Get(@"^stop\s+(""(?:[^""\\]|\\.)*"")\s*$", "m").Matches(recipe).Select(m => { try { return JsonSerializer.Deserialize<string>(m.Groups[1].Value) ?? ""; } catch (JsonException) { return ""; } }).Where(s => s != "")];
    }
    /// <summary>"tags" are the models that are installed, "ps" those in memory.</summary>
    public async Task<List<JsonNode>> Models(string which, CancellationToken stop)
    {
        using var r = await Send(new(HttpMethod.Get, At(which)), stop);
        return [.. (await r.Content.ReadFromJsonAsync<JsonNode>(stop))?["models"]?.AsArray().OfType<JsonNode>() ?? []];
    }
    /// <summary>Loads a model, or with 0 takes it out of memory.</summary>
    public async Task Load(string model, object keep, object? options, CancellationToken stop)
    {
        using var r = await Send(new(HttpMethod.Post, At("generate")) { Content = JsonContent.Create(new { model, prompt = "", stream = false, keep_alive = keep, options }) }, stop);
    }
    /// <param name="ended">Gets the last message, which has the numbers.</param>
    public async IAsyncEnumerable<(string Text, bool Cut)> Chat(object request, [EnumeratorCancellation] CancellationToken stop, Action<JsonNode>? ended = null)
    {
        using var r = await Send(new(HttpMethod.Post, At("chat")) { Content = JsonContent.Create(request) }, stop);
        using var from = new StreamReader(await r.Content.ReadAsStreamAsync(stop));
        while (await from.ReadLineAsync(stop) is { } line)
        {
            if (line == "") continue;
            var part = JsonNode.Parse(line)!;
            if ((string?)part["error"] is { } error) throw new CodeSecException($"Vix: {error}");
            if ((bool?)part["done"] == true) ended?.Invoke(part);
            yield return ((string?)part["message"]?["content"] ?? "", (string?)part["done_reason"] == "length");
        }
    }
}

public sealed record Question(string Text, string? Root, string? Path = null, bool Project = false, (string Name, string Text)? File = null);

/// <summary>What happens while she answers. Type: state, loaded, reply, text, tool, question, result or note.</summary>
public sealed record Event(int Id, string Type, string? Text = null, string? State = null, Call? Call = null, bool Needs = false, bool Error = false);

/// <summary>
/// Vix, the coding assistant beside the editor. She is Qwen2.5-Coder 7B as it is, run by Ollama under the name "vix", or another
/// model in Ollama that the user chose for her.
/// This is the rest of her: what she is told, and the loop in which she uses her tools. She asks before she changes or runs anything.
/// </summary>
/// <param name="model">The name of the user's choice, or "" for her own.</param>
/// <param name="datasets">Carries out one of <see cref="Workspace.DatasetTools"/>.</param>
/// <param name="training">What the user's training data has for a request, in a language (a file extension, or "").</param>
public sealed class Assistant(Func<string?> endpoint, Action<string> trash, Func<string, INotes> notesOf, Func<bool>? webOn = null, Action<string, string?>? log = null,
    Func<string>? model = null, Func<string, string, string>? training = null, Func<Call, CancellationToken, Task<string>>? datasets = null)
{
    public sealed class Message(string role, string text, string? shown = null, bool result = false)
    {
        public string Role => role;
        public string Text => text;
        /// <summary>Code that goes with it.</summary>
        public string? Shown => shown;
        public bool Result => result;
    }
    private const string Name = "vix";
    public const int Window = 8192;
    private const int Answer = 2400, MaxSteps = 20; // tokens she can hold, and those kept free for what she writes
    private const double PerToken = 3.2; // characters, rather too few than too many
    private static readonly int ExampleLength = Prompts.Data.Example.Sum(m => m.Content.Length);
    /// <summary>Only told when the user speaks of datasets: the room is small.</summary>
    private const string DatasetHelp = """


        You can also use datasets, which are examples for you to learn from. These tools are for them:
        - find_datasets(query, site): Search for datasets. query is one to three words. site is huggingface, github or kaggle.
        - look_in_dataset(name, query): Show some rows of a dataset. With query, only rows that contain it.
        - import_dataset(name, query): Import a dataset as examples for yourself. With query, only rows that contain it.
        When the user wants you to find or import a dataset, use these and not run_command or web_search. Write names exactly as find_datasets shows them. Only import one when the user asked for that.
        If the user is writing code that works with a dataset of their own, these tools are not for that.
        """;
    private static string T(string name) => Prompts.Data.Texts[name];

    private readonly List<Message> talk = [];
    private readonly SemaphoreSlim one = new(1);
    private Workspace? workspace;
    private int reading = 9000, lastId;
    private string asked = "";
    private TaskCompletionSource<object?>? answer;
    private string? used;
    private string name = Name; // the model that answers now
    private string[] stops = [];
    private string given = ""; // training data that she has seen in this conversation

    public static bool Sexual(string text) => Prompts.Fits("SEXUAL", text.Swap(@"```[\s\S]*?(?:```|$)|`[^`\n]*`", "", _ => " ").Swap(Prompts.Data.Patterns["NOT_SEXUAL"].Source, "i", _ => " "));

    /// <summary>What she wrote, without a tool call; and the call, if there is one. Broken: it cannot be read.</summary>
    public static (string Text, Call? Call, bool Broken) Parse(string reply)
    {
        if (JsRegex.Get(@"(?:```\w*\s*)?<tool\b").Match(reply) is not { Success: true } start) return (reply.TrimJs(), null, false);
        var text = reply[..start.Index].TrimJs();
        if (JsRegex.Get(@"<tool\s+name=""([\w-]+)""\s*>([\s\S]*)").Match(reply[start.Index..]) is not { Success: true } m) return (text, null, true);
        var input = new Dictionary<string, string>();
        // The end of one argument is where the next one, or nothing more, follows: code may contain "</arg>". She leaves
        // out the last "</arg>" at times, and then the argument goes on to the end of the call.
        const string arg = @"<arg\s+name=""([\w-]+)""\s*>([\s\S]*?)(?:<\/arg>(?=\s*(?:<arg\s+name=""|$|```))|(?=\n<arg\s+name=""(?:content|old_text|new_text|new_path)""\s*>)|(?:\n```\s*)?$)";
        foreach (System.Text.RegularExpressions.Match a in JsRegex.Get(arg).Matches(m.Groups[2].Value.Split("</tool>")[0]))
        {
            var (key, value) = (a.Groups[1].Value, a.Groups[2].Value);
            var fenced = key == "content" ? JsRegex.Get(@"^\s*```[\w+-]*\n([\s\S]*?)\n?```\s*$").Match(value) : null;
            input[key] = fenced is { Success: true } ? $"{fenced.Groups[1].Value}\n" : key is "content" or "old_text" or "new_text" ? value.StartsWith('\n') ? value[1..] : value : value.TrimJs();
        }
        return (text, new(m.Groups[1].Value, input), false);
    }
    private static string Written(Call c) => $"<tool name=\"{c.Name}\">\n{string.Concat(c.Input.Select(a => $"<arg name=\"{a.Key}\">{a.Value}</arg>\n"))}</tool>";
    /// <summary>What may be shown of an answer that is still being written.</summary>
    public static string Visible(string reply) => (JsRegex.Get(@"(?:```\w*\s*)?<t(?:ool?)?\b").Match(reply) is { Success: true } m ? reply[..m.Index] : reply).TrimEndJs();

    /// <summary>An answer without what a reasoning model writes to itself first, which some do even when told not to.</summary>
    public static string Thought(string reply) => reply.TrimStart().StartsWith("<think>", StringComparison.Ordinal) ? reply.IndexOf("</think>", StringComparison.Ordinal) is >= 0 and var end ? reply[(end + 8)..] : "" : reply;

    /// <summary>The conversation as it is sent: the newest part that fits.</summary>
    public static List<Prompts.Message> MessagesFor(string system, IReadOnlyList<Message> talk, bool example)
    {
        List<Prompts.Message> o = [new("system", system), .. example ? Prompts.Data.Example : []];
        var left = (Window - Answer) * PerToken - system.Length - (example ? ExampleLength : 0);
        var all = talk.ToList();
        var newest = all.FindLastIndex(m => !string.IsNullOrEmpty(m.Shown)); // only this one keeps its code
        var texts = all.Select((m, i) => i == newest ? $"{m.Shown}\n\nThe text above is what the user has open, so answer from it when you can.\n\nMy request: {m.Text}" : m.Text).ToList();
        var from = all.Count;
        while (from > 0 && (left -= texts[from - 1].Length + 20) >= 0) from--;
        var question = all.FindLastIndex(m => m.Role == "user" && !m.Result);
        while (from < question && (all[from].Role != "user" || all[from].Result)) from++; // begin with a question
        if (from > question)
        {
            // A long task: what was asked, then the newest steps.
            if (from < all.Count && all[from].Role == "user") from++;
            o.Add(new("user", Context.Cut(texts[question], 12000)));
        }
        o.AddRange(all.Skip(from).Select((m, i) => new Prompts.Message(m.Role, texts[from + i])));
        return o;
    }

    private string Chosen => model?.Invoke() is { Length: > 0 } own && Ai.Models.Full(own) != "vix:latest" ? own : Name;
    private static bool Is(JsonNode m, string wanted) => Ai.Models.Full((string?)m["name"] ?? "").Equals(Ai.Models.Full(wanted), StringComparison.OrdinalIgnoreCase);
    public async Task<(bool Running, bool Ready, string Packed)> Status()
    {
        if (endpoint() is not { } at) return (false, false, "");
        using var limit = new CancellationTokenSource(3000);
        try
        {
            var mine = (await new Ollama(at).Models("tags", limit.Token)).Find(m => Chosen == Name ? Ai.Models.IsVix(m) : Is(m, Chosen) && Ai.Models.NotForVix(m) is null);
            return (true, mine is not null, (string?)mine?["details"]?["quantization_level"] ?? "");
        }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException or CodeSecException or JsonException) { return (false, false, ""); }
    }

    private async Task<int> Wake(Ollama ollama, Action<Event> tell, CancellationToken stop)
    {
        async Task<JsonNode?> Find() => (await ollama.Models("ps", stop)).Find(m => Is(m, name));
        var mine = await Find();
        if (mine is null)
        {
            tell(new(0, "state", State: "loading"));
            await ollama.Load(name, "10m", new { num_ctx = Window }, stop);
            mine = await Find();
        }
        var part = (double?)mine?["size"] is > 0 and var size ? (double)mine!["size_vram"]! / size : 0;
        var (where, characters) = part > 0.98 ? ("on your graphics card", 9000) : part > 0.4 ? ("partly on your graphics card", 7500) : ("on your processor (slower)", 4500);
        tell(new(0, "loaded", where));
        return characters;
    }

    /// <summary>One answer of the model, shown as it is written. After errors in a row it may vary more, or it would only do the same once more.</summary>
    private async Task<(string Raw, bool Cut)> Generate(Ollama ollama, Action<Event> tell, string system, bool example, int errors, CancellationToken stop)
    {
        var (raw, shown, cut) = (new System.Text.StringBuilder(), "", false);
        var messages = MessagesFor(system, talk, example);
        log?.Invoke($"request, {messages.Count} messages, {errors} errors in a row", AiLog.Talk(messages.Select(m => (m.Role, m.Content))));
        var (clock, numbers) = (System.Diagnostics.Stopwatch.StartNew(), "");
        var request = new { model = name, stream = true, think = false, keep_alive = "10m", messages = messages.Select(m => new { role = m.Role, content = m.Content }), options = new { temperature = Math.Min(0.6, errors * 0.3), num_ctx = Window, num_predict = Answer, stop = new[] { "</tool>", "<|im_end|>" }.Union(stops) } };
        try
        {
            await foreach (var (text, over) in ollama.Chat(request, stop, end => numbers = AiLog.Numbers(end)))
            {
                raw.Append(text);
                cut |= over;
                var now = Visible(Thought(raw.ToString()));
                if (now != shown) tell(new(0, "text", shown = now)); else if (raw.ToString().Contains("<tool")) tell(new(0, "state", State: "working"));
            }
        }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { /* what there is, is kept */ }
        log?.Invoke($"answer after {clock.ElapsedMilliseconds} ms, {raw.Length} characters{(cut ? ", cut off at the length limit" : "")}{(stop.IsCancellationRequested ? ", stopped" : "")}. {numbers}", raw.ToString());
        return (Thought(raw.ToString()), cut);
    }

    private void Say(Action<Event> tell, string text) { talk.Add(new("assistant", text)); tell(new(0, "text", text)); }
    private void Tell(string text) => talk.Add(new("user", $"<result>\n{text}\n</result>", null, true));

    /// <summary>Without any tools: whatever the model writes, nothing is opened, changed or run.</summary>
    private async Task AnswerOnly(Ollama ollama, Question q, Action<Event> tell, int room, CancellationToken stop)
    {
        string? shown = null;
        if (q.File is { } f) { (shown, var note) = Context.Describe(f.Name, f.Text, q.Text, room); if (note is not null) tell(new(0, "note", note)); }
        talk.Add(new("user", q.Text + Taught(q.Text, q.File?.Name), shown));
        tell(new(0, "state", State: "thinking"));
        tell(new(0, "reply"));
        if (Sexual(q.Text)) { Say(tell, T("NO_SEXUAL")); return; }
        var text = Visible((await Generate(ollama, tell, T("TALK"), false, 0, stop)).Raw).TrimJs();
        Say(tell, Sexual(text) ? T("NO_SEXUAL") : text != "" ? text : stop.IsCancellationRequested ? "(stopped)" : "I can only talk here, not open or run files. Could you paste the code you mean?");
    }

    private async Task<object?> Wait(Action<Event> tell, Event question, CancellationToken stop)
    {
        var mine = answer = new(TaskCreationOptions.RunContinuationsAsynchronously);
        tell(question);
        tell(new(0, "state", State: "asking"));
        if (stop.IsCancellationRequested) mine.TrySetResult(false); // it was stopped just before
        try { return await mine.Task; } finally { answer = null; }
    }

    /// <summary>Her usual turn: she may read the project, and asks before she changes or runs anything.</summary>
    private async Task Work(Ollama ollama, Question q, Action<Event> tell, int room, CancellationToken stop)
    {
        var (text, root) = (q.Text, q.Root!);
        (reading, asked) = (room, text);
        var notes = notesOf(root);
        if (workspace?.Root != root) { workspace?.Stop(); workspace = new(root, () => reading, () => asked, trash, notes, webOn ?? (() => false), datasets); }
        workspace.Begin();
        if (Sexual(text)) { talk.Add(new("user", text)); tell(new(0, "reply")); Say(tell, T("NO_SEXUAL")); return; }
        var parts = new List<string>();
        if (q.Path is { } open)
        {
            var name = ProjectFiles.Slashes(Path.GetRelativePath(ProjectFiles.Real(root), open));
            if (Context.ReadText(open) is not { } body) tell(new(0, "note", $"{name} was left out: it is over 2 MB, not text, or looks like it holds secrets."));
            else
            {
                var (d, note) = Context.Describe(name, body, text, q.Project ? room * 0.6 : room);
                parts.Add($"{d}\n{Prompts.Data.How[body.Length <= Workspace.Short ? "short" : "long"]}");
                if (note is not null) tell(new(0, "note", note));
            }
        }
        if (q.Project) parts.Add(Context.Project(root, text, parts.Count > 0 ? room * 0.4 : room * 0.7));
        // The same code once more is not sent again: it stays where it was, and Ollama has read it already.
        var shown = string.Join("\n\n", parts.Where(p => p != ""));
        var before = talk.FindLast(m => !string.IsNullOrEmpty(m.Shown));
        var noTask = Prompts.Fits("NO_TASK", text);
        var task = Prompts.Fits("TASK", text) && !noTask;
        var known = notes.Read();
        var system = Prompts.Data.Kinds[string.Join(' ', new[] { text.Has(@"\b(?:sounds?|sfx|wav|audio)\b", "i") ? "sound" : "", webOn?.Invoke() == true ? "web" : "", known.Count > 0 ? "notes" : "" }.Where(k => k != ""))].Replace("- {notes}", string.Join('\n', known.Select(n => $"- {n}")));
        if (!OperatingSystem.IsWindows()) system = system.Replace("Run a PowerShell command", "Run a shell command");
        if (datasets is not null && talk.Where(m => m.Role == "user" && !m.Result).TakeLast(3).Select(m => m.Text.Split("\n\n# ")[0]).Append(text).Any(t => t.Has(@"\bdata\s?sets?\b|\bkaggle\b|\bhugging\s?face\b", "i"))) system += DatasetHelp;
        talk.Add(new("user", text + Taught(text, q.Path) + (Prompts.Fits("NOTE", text) ? T("NOTE_IT") : !task && noTask ? T("QUESTION") : "") + (shown != "" || before is not null ? "" : T("UNSEEN")), before is not null && before.Shown == shown ? null : shown));

        var (failed, acted, reminded, warned, errors) = (false, false, false, false, 0);
        var (reviewed, draft, enough) = (false, (string?)null, false); // draft: her answer, while she checks her work
        var checking = 0; // where that check begins in the conversation
        var seen = new Dictionary<string, int>();
        for (var step = 0; step < MaxSteps; step++)
        {
            tell(new(0, "state", State: "thinking"));
            if (draft is null) tell(new(0, "reply"));
            var (raw, cut) = await Generate(ollama, draft is null ? tell : _ => { }, system, true, errors, stop);
            var (said, call, broken) = Parse(raw);
            if (stop.IsCancellationRequested) { talk.Add(new("assistant", said != "" ? said : "(stopped)")); return; }
            if (Sexual(said)) { Say(tell, T("NO_SEXUAL")); return; }
            if (draft is not null)
            {
                if (call is null && !broken && said.Contains("MISSING", StringComparison.Ordinal) && talk[^1].Text != T("MISSING")) { talk.Add(new("assistant", said)); talk.Add(new("user", T("MISSING"), null, true)); continue; }
                talk.RemoveRange(checking, talk.Count - checking); // it is long, and of no use later
                if (call is null || cut) (said, call, broken, cut) = (draft, null, false, false); // nothing to correct
                else
                {
                    talk.Add(new("assistant", draft));
                    talk.Add(new("user", $"<result>\nSomething is still missing:\n{Context.Cut(said, 1500)}\n</result>", null, true));
                    said = "";
                    tell(new(0, "reply"));
                }
                draft = null;
            }
            if (call is null && !broken)
            {
                if (!acted && !reminded && !cut && task) { reminded = true; Say(tell, said); talk.Add(new("user", T("REMINDER"), null, true)); continue; }
                var wrong = workspace.Wrong();
                if (wrong.Count > 0 && !warned && !cut) { warned = true; Say(tell, said); Tell($"It is not finished. {string.Join('\n', wrong)}\nCorrect that now, with one tool call."); continue; }
                if (!reviewed && !cut && wrong.Count == 0 && workspace.Changed(6000) is { Length: > 0 } files)
                {
                    // Her first version often misses a part of the request, which she sees when she reads it again.
                    (reviewed, draft) = (true, said);
                    checking = talk.Count;
                    talk.Add(new("assistant", said));
                    talk.Add(new("user", T("REVIEW").Replace("{request}", text).Replace("{files}", files), null, true));
                    continue;
                }
                Say(tell, said != "" ? said : "I have nothing to add.");
                if (cut) tell(new(0, "note", "Her answer was too long and was cut off. Ask her to go on."));
                if (wrong.Count > 0) tell(new(0, "note", $"Heads up, this still needs a look. {string.Join(' ', wrong)}"));
                if (failed && Prompts.Fits("CLAIMS", said)) tell(new(0, "note", "Heads up: the last program she ran ended with an error, so this isn't working yet, whatever she says."));
                return;
            }
            if (call is null || cut) // half a file must not be written
            {
                talk.Add(new("assistant", said != "" ? said : "(an unfinished tool call)"));
                Tell($"Error: {(cut ? "your message was too long and was cut off, so nothing was done. Work in smaller steps" : "the tool call was not written as described, so nothing was done")}");
                if (cut) tell(new(0, "result", "That was too long to write at once, so nothing was done. She tries smaller steps.", Error: true));
                continue;
            }
            call = workspace.Prepare(call);
            talk.Add(new("assistant", $"{said}\n{Written(call)}".TrimJs()));
            if (call.Name == "ask_user" && call.Input.GetValueOrDefault("question") is { Length: > 0 } asks)
            {
                var reply = await Wait(tell, new(0, "question", asks), stop);
                if (stop.IsCancellationRequested) { Tell("The user stopped you."); return; }
                Tell(reply is string s && s.TrimJs() != "" ? $"The user says: {s.TrimJs()}" : "The user did not answer. Go on with what seems best, or stop.");
                continue;
            }
            // Her searches go to another computer, for which the user has agreed with "web", or is asked each time.
            var ofDatasets = Workspace.DatasetTools.Contains(call.Name);
            var needs = Workspace.NeedsApproval.Contains(call.Name) || (ofDatasets && webOn?.Invoke() != true);
            var action = new Event(0, "tool", Call: call, Needs: needs);
            var yes = true;
            if (needs) yes = await Wait(tell, action, stop) is true; else tell(action);
            if (!yes || stop.IsCancellationRequested)
            {
                Tell("The user declined this action.");
                tell(new(0, "result", "Declined", Error: true));
                tell(new(0, "reply"));
                Say(tell, "Okay, I won't do that. What would you like instead?");
                return;
            }
            tell(new(0, "state", State: "working"));
            var result = await workspace.Execute(call, stop);
            if (Workspace.Changes.Contains(call.Name) && !result.Error) seen.Clear();
            var same = JsonSerializer.Serialize(new { call, result.Text });
            seen[same] = seen.GetValueOrDefault(same) + 1;
            Tell(result.Text + (!needs && !result.Error && seen[same] > 1 && call.Name is not ("app_output" or "check_url") ? T("AGAIN") : ""));
            acted |= needs || ofDatasets;
            tell(new(0, "result", result.Text, Error: result.Error));
            if (Workspace.Runs.Contains(call.Name)) failed = result.Error;
            errors = result.Error ? errors + 1 : 0;
            if (seen[same] < 3 && errors < 5) continue;
            if (!needs && !result.Error && !enough)
            {
                enough = true;
                seen.Clear();
                Tell($"{result.Text}{T("ENOUGH").Replace("{request}", text)}");
                talk.RemoveAt(talk.Count - 2); // the same without that
                continue;
            }
            tell(new(0, "reply"));
            Say(tell, "I'm going round in circles on this one, so I've stopped. It isn't finished yet. Could you tell me more exactly what should happen?");
            return;
        }
        tell(new(0, "note", "She took a lot of steps without finishing, so she is pausing here. Try a smaller request."));
    }

    /// <summary>Logs what happens, but not her text as it grows: Generate logs it whole.</summary>
    private void Note(Event e)
    {
        if (log is null || e.Type is "text" or "reply") return;
        if (e.Call is { } c) log($"tool {c.Name}{(e.Needs ? ", waiting for approval" : "")}", string.Join('\n', c.Input.Select(a => $"{a.Key}: {a.Value}")));
        else if (e.Type == "state") { if (e.State == "loading") log("loading the model", null); }
        else log($"{e.Type}{(e.Error ? " (error)" : "")}", e.Text);
    }

    /// <summary>Asks her something. With a folder she may use her tools there.</summary>
    public async Task Ask(Question q, Action<Event> onEvent, CancellationToken stop)
    {
        if (!await one.WaitAsync(0, CancellationToken.None)) throw new CodeSecException("Vix is still answering.");
        var id = ++lastId;
        var (keep, had) = (talk.Count, given);
        var clock = System.Diagnostics.Stopwatch.StartNew();
        log?.Invoke($"question {id}: folder {q.Root ?? "none, so without tools"}, file {q.Path ?? q.File?.Name ?? "none"}{(q.Project ? ", with the project" : "")}", q.Text);
        using var ended = stop.Register(() => answer?.TrySetResult(false));
        try
        {
            var at = used = endpoint() ?? throw new CodeSecException("Vix runs in Ollama on this computer. Another computer has to be allowed in Settings first.");
            void Tell(Event e) { Note(e); onEvent(e with { Id = id }); }
            log?.Invoke($"Ollama at {AiLog.Address(at)}", null);
            // Also so that another model called "vix" does not answer in her place.
            if (await Status() is { Running: true, Ready: false }) throw new CodeSecException("Vix's model is not downloaded yet. The Vix tab offers it.");
            var ollama = new Ollama(at);
            if (Chosen is var now && now != name)
            {
                // Few graphics cards hold two models.
                try { if ((await ollama.Models("ps", stop)).Exists(m => Is(m, name))) await ollama.Load(name, 0, null, stop); } catch (CodeSecException) { /* it was removed */ }
                (name, stops) = (now, now == Name ? [] : await ollama.Stops(now, stop));
            }
            log?.Invoke($"model {name}", null);
            var room = await Wake(ollama, Tell, stop);
            if (q.Root is null) await AnswerOnly(ollama, q, Tell, room, stop); else await Work(ollama, q, Tell, room, stop);
            log?.Invoke($"question {id} {(stop.IsCancellationRequested ? "stopped" : "done")} after {clock.ElapsedMilliseconds} ms", null);
        }
        catch (Exception e)
        {
            log?.Invoke($"question {id} {(stop.IsCancellationRequested ? "stopped" : "failed")} after {clock.ElapsedMilliseconds} ms", stop.IsCancellationRequested ? null : e.ToString());
            given = had;
            talk.RemoveRange(keep, talk.Count - keep); // as if it had not been asked
            if (stop.IsCancellationRequested) return;
            if (e is HttpRequestException) throw new CodeSecException("Vix runs in Ollama, which does not answer. Start Ollama, then ask again.");
            throw;
        }
        finally { one.Release(); }
    }

    /// <summary>true or false for a tool that needs approval, a text for a question of hers.</summary>
    public void Reply(int id, object? reply) 
    {
        if (id != lastId || answer?.TrySetResult(reply) != true) return;
        log?.Invoke(reply is string ? "the user answered" : reply is true ? "the user approved" : "the user declined", reply as string);
    }
    public void Forget() { if (one.CurrentCount > 0) { talk.Clear(); given = ""; } }
    /// <summary>What the user's training data has for a request, unless she was just given the same.</summary>
    private string Taught(string text, string? file)
    {
        var fits = training?.Invoke(text, Files.Extension(file ?? "").TrimStart('.')) ?? "";
        if (fits == "" || fits == given) return "";
        given = fits;
        return $"\n\n{fits}";
    }

    /// <summary>Ends the programs she started, and gives the memory back.</summary>
    public async Task Stop()
    {
        workspace?.Stop();
        workspace = null;
        if (used is not { } at) return;
        used = null;
        using var limit = new CancellationTokenSource(3000);
        try { await new Ollama(at).Load(name, 0, null, limit.Token); } catch (Exception e) when (e is HttpRequestException or OperationCanceledException or CodeSecException) { /* Ollama ended before */ }
    }
}
