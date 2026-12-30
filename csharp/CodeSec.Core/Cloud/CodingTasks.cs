using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using CodeSec.Core.Ai;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Cloud;

public sealed record FoundIn(string Path, string RuleId, string Title, string Severity, string Why, string Advice, int Line);
/// <summary>What the scanner says of a task's files. Verdict: serious, review, passed or unchecked.</summary>
public sealed record Gate(string Verdict, List<FoundIn> Findings, List<string> Unchecked);
public sealed record Changed(string Path);
public sealed class TaskTurn
{
    public string Prompt { get; set; } = "";
    public string Mode { get; set; } = "code";
    public string Status { get; set; } = "queued";
    public string Text { get; set; } = "";
    public List<Changed> Changes { get; set; } = [];
    public Gate? Gate { get; set; }
}
public sealed class CodingTask
{
    public string Id { get; set; } = "";
    public string Title { get; set; } = "";
    public double Created { get; set; }
    public string Status { get; set; } = "queued";
    public string Model { get; set; } = "";
    public string Language { get; set; } = "";
    public int Pid { get; set; }
    public List<TaskTurn> Turns { get; set; } = [];
    public List<CodeFile> Contents { get; set; } = [];
    [System.Text.Json.Serialization.JsonIgnore] public bool Ended => Status is "done" or "failed" or "stopped";
}

/// <summary>
/// Coding tasks, done by a model on this computer: a request makes files, and more messages change them. A task is kept in CodeSec's
/// own data until the user deletes it, and nothing of it is in the project before the user puts it there. One task works at a time,
/// as each needs the whole model.
/// </summary>
public sealed class CodingTasks(string folder, CodingTasks.Ask ask, Func<IReadOnlyList<CodeFile>, Gate> scan, Func<string, int> room, Action<string, object> onEvent)
{
    /// <summary>One answer of a model here, and whether it reached the length limit. onText gets all of it so far.</summary>
    public delegate Task<(string Text, bool Cut)> Ask(IReadOnlyList<Turn> messages, string model, Action<string> onText, CancellationToken stop);

    private const int MostPrompt = 8000;
    private static bool IsKey(string key) => key.Has("^[0-9a-f]{16}$");

    /* ---------------- what the model is told, and what it says ---------------- */
    private const string Rules = """
        You write code for the user. Your answer is saved as files by a program, so its form matters.
        For each file that you make or change, write a line "### FILE: relative/path.ext", and below it one fenced code block with the complete file. Never shorten a file with "..." or "rest of the code".
        Make as few files as work. Leave out files that stay as they are. Write relative paths with their folder. The files must fit together: imports, names, ports.
        After the last file, say in one to three sentences what you made and how to run it. No other code blocks.
        Write secure code: no secrets in it, no shell commands or SQL built from text, checked input.
        """;
    private const string Answer = "You answer questions about code. Answer briefly and correctly, in Markdown. Do not make or change files.";

    /// <summary>What does not fit is named but not shown; Shown has the paths of the files the model sees whole.</summary>
    public static (List<Turn> Messages, HashSet<string> Shown) MessagesFor(CodingTask task, int room)
    {
        var now = task.Turns[^1];
        var asks = now.Mode == "ask";
        var shown = new HashSet<string>();
        var left = room - now.Prompt.Length - 1500;
        var parts = new List<string>();
        foreach (var f in task.Contents.OrderByDescending(f => now.Prompt.Contains(Files.BaseName(f.Path), StringComparison.OrdinalIgnoreCase)).ThenBy(f => f.Code.Length))
        {
            var size = f.Code.Length + f.Path.Length + 30;
            if (size > left) continue;
            left -= size;
            shown.Add(f.Path);
            var fence = new string('`', JsRegex.Get("`+").Matches(f.Code).Select(m => m.Length + 1).Append(3).Max());
            parts.Add($"### FILE: {f.Path}\n{fence}\n{f.Code}\n{fence}");
        }
        var hidden = task.Contents.Select(f => f.Path).Where(p => !shown.Contains(p)).ToList();
        var before = new List<string>();
        foreach (var t in task.Turns.SkipLast(1).Reverse()) // the newest first, as far as they fit
        {
            var text = $"User: {t.Prompt}\nYou: {(t.Text == "" ? "(files)" : t.Text.Slice(0, 600))}";
            if (text.Length > Math.Min(left, 3000)) break;
            left -= text.Length;
            before.Insert(0, text);
        }
        var user = new[]
        {
            before.Count > 0 ? $"Earlier in this conversation:\n{string.Join('\n', before)}" : null,
            parts.Count > 0 ? $"The files as they are now:\n\n{string.Join("\n\n", parts)}" : null,
            hidden.Count > 0 ? $"These files exist too, but are too long to show. Do not write them: {string.Join(", ", hidden)}" : null,
            task.Language != "" && !asks ? $"Language: {task.Language}" : null,
            $"{(asks ? "Question" : "Request")}: {now.Prompt}",
        }.OfType<string>();
        return ([new("system", asks ? Answer : Rules.Replace("\r\n", "\n")), new("user", string.Join("\n\n", user))], shown);
    }

    private static readonly Dictionary<string, string> Usual = new()
    {
        ["python"] = "main.py", ["py"] = "main.py", ["javascript"] = "main.js", ["js"] = "main.js", ["typescript"] = "main.ts", ["ts"] = "main.ts", ["html"] = "index.html", ["css"] = "style.css", ["c"] = "main.c",
        ["cpp"] = "main.cpp", ["c++"] = "main.cpp", ["csharp"] = "Program.cs", ["cs"] = "Program.cs", ["java"] = "Main.java", ["go"] = "main.go", ["rust"] = "main.rs", ["rs"] = "main.rs", ["php"] = "index.php",
        ["ruby"] = "main.rb", ["rb"] = "main.rb", ["sql"] = "main.sql", ["lua"] = "main.lua", ["kotlin"] = "Main.kt", ["swift"] = "main.swift", ["bash"] = "main.sh", ["sh"] = "main.sh", ["shell"] = "main.sh",
        ["powershell"] = "main.ps1", ["json"] = "data.json", ["yaml"] = "config.yaml", ["markdown"] = "README.md", ["md"] = "README.md",
    };
    /// <summary>The file name in the line above a block, however the model wrote it, or "".</summary>
    private static string NameIn(string line)
    {
        if (JsRegex.Get(@"\bFILE(?:NAME)?\s*:\s*[*`""]*([^*`""]+)", "i").Match(line) is { Success: true } marked) return marked.Groups[1].Value.TrimJs();
        var bare = JsRegex.Get(@"^\s*(?:[#>*-]+\s*|\d+[.)]\s+)?[*`""]*([\w@.()[\]\\/ -]*\w\.\w{1,10}|(?:[\w./-]*\/)?(?:Dockerfile|Makefile|\.\w[\w.-]*))[*`""]*\s*:?\s*[*`]*\s*$").Match(line);
        return bare.Success && !bare.Groups[1].Value.Has(@"\s\w+\s") ? bare.Groups[1].Value.TrimJs() : "";
    }
    /// <summary>A path that stays in the project, or "".</summary>
    public static string SafePath(string name)
    {
        var folder = name.EndsWith('/') || name.EndsWith('\\');
        var parts = new List<string>();
        foreach (var x in name.Replace('\\', '/').Swap(@"^(?:\.?\/)+", "", _ => "").Split('/'))
            if (x is "" or ".") continue; else if (x == ".." && parts.Count > 0 && parts[^1] != "..") parts.RemoveAt(parts.Count - 1); else parts.Add(x);
        var p = string.Join('/', parts);
        return p == "" || folder || p.Length > 200 || p.Has(@"[:*?""<>|\x00-\x1f]") || parts.Exists(x => x == ".." || x[^1] is '.' or ' ' || x.Equals(".git", StringComparison.OrdinalIgnoreCase)) ? "" : p;
    }

    private sealed record Block(string Name, string Lang, string Code, bool Closed, string Raw);
    /// <summary>The answer's files, the text without them, the name of a file that has no end, and names that are no paths in a project.</summary>
    public sealed record Parsed(List<CodeFile> Files, string Text, string Cut, List<string> Refused);
    public static Parsed Parse(string answer, string language, IReadOnlyList<CodeFile> contents)
    {
        var lines = answer.Swap(@"<think>[\s\S]*?(?:<\/think>|$)", "", _ => "").Replace("\r\n", "\n").Split('\n');
        var blocks = new List<Block>();
        var text = new List<(string Line, int Block)>(); // Block: -1, or the one that was here
        for (var i = 0; i < lines.Length; i++)
        {
            var open = JsRegex.Get(@"^\s{0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$").Match(lines[i]);
            if (!open.Success) { text.Add((lines[i], -1)); continue; }
            var (fence, lang) = (open.Groups[1].Value, open.Groups[2].Value);
            var above = text.FindLastIndex(t => t.Block >= 0 || t.Line.TrimJs() != "");
            var name = above >= 0 && text[above].Block < 0 ? NameIn(text[above].Line) : "";
            var (code, depth, closed) = (new List<string>(), 0, false); // depth: a README has blocks of its own
            for (i++; i < lines.Length; i++)
            {
                var inner = JsRegex.Get("^(`{3,}|~{3,})(.*)$").Match(lines[i].TrimJs());
                if (inner.Success && inner.Value[0] == fence[0] && inner.Groups[1].Length >= fence.Length)
                {
                    if (inner.Groups[2].Value.TrimJs() != "") depth++; else if (depth > 0) depth--; else { closed = true; break; }
                }
                code.Add(lines[i]);
            }
            if (name != "") text.RemoveRange(above, text.Count - above); else text.Add(("", blocks.Count));
            var all = string.Join('\n', code);
            blocks.Add(new(name, lang.ToLowerInvariant(), all.TrimEndJs(), closed, $"{fence}{lang}\n{all}\n{fence}"));
        }
        if (!blocks.Exists(b => b.Name != "")) // no names at all: the longest block that is not a command to type
        {
            static bool Typed(string lang) => lang is "bash" or "sh" or "shell" or "console" or "cmd" or "powershell" or "text" or "txt" or "plaintext";
            var own = language.ToLowerInvariant();
            if (blocks.Where(b => b.Code != "" && (!Typed(b.Lang) || Typed(own))).MaxBy(b => b.Code.Length) is { } best)
            {
                var usual = Usual.GetValueOrDefault(best.Lang) ?? Usual.GetValueOrDefault(own) ?? "main.txt";
                blocks[blocks.IndexOf(best)] = best with { Name = contents.Count == 1 && (best.Lang == "" || Files.Extension(contents[0].Path) == Files.Extension(usual)) ? contents[0].Path : usual };
            }
        }
        var (files, refused, cut) = (new List<CodeFile>(), new List<string>(), "");
        foreach (var b in blocks.Where(b => b.Name != ""))
        {
            if (!b.Closed) { cut = b.Name; continue; }
            if (SafePath(b.Name) is not { Length: > 0 } p) { refused.Add(b.Name); continue; }
            if (b.Code == "") continue;
            var made = new CodeFile(p, $"{b.Code}\n");
            if (files.FindIndex(f => f.Path == p) is >= 0 and var at) files[at] = made; else files.Add(made);
        }
        var rest = string.Join('\n', text.Select(t => t.Block < 0 ? t.Line : blocks[t.Block].Name != "" ? "" : blocks[t.Block].Raw)).Swap(@"\n{3,}", "", _ => "\n\n").TrimJs();
        return new(files, rest, cut, refused);
    }

    /* ---------------- the tasks ---------------- */
    private sealed class Working(CodingTask task) { public CodingTask Task => task; public CancellationTokenSource Stop { get; } = new(); public bool Gone; }
    private readonly Lock gate = new();
    private readonly Dictionary<string, Working> live = []; // those that wait or work in this window
    private Task line = Task.CompletedTask;

    private string FileOf(string key) => IsKey(key) ? Path.Combine(folder, $"{key}.json") : throw new CodeSecException("That is not a valid task.");
    private void Save(CodingTask task) => ProjectFiles.Replace(FileOf(task.Id), JsonSerializer.Serialize(task, Report.Line));
    /// <summary>Whether another CodeSec window works on it.</summary>
    private static bool Elsewhere(int pid)
    {
        if (pid == 0 || pid == Environment.ProcessId) return false;
        try { using var p = Process.GetProcessById(pid); using var me = Process.GetCurrentProcess(); return p.ProcessName == me.ProcessName; } catch (Exception e) when (e is ArgumentException or InvalidOperationException) { return false; }
    }
    public CodingTask Get(string key)
    {
        var file = FileOf(key);
        lock (gate) if (live.TryGetValue(key, out var w)) return w.Task;
        CodingTask? task = null;
        try { task = JsonSerializer.Deserialize<CodingTask>(File.ReadAllText(file), Report.Line); } catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException) { /* below */ }
        if (task is not { Turns.Count: > 0 }) throw new CodeSecException("This task does not exist any more.");
        if (!task.Ended && !Elsewhere(task.Pid)) task.Status = task.Turns[^1].Status = "stopped"; // CodeSec was closed while it worked
        return task;
    }
    /// <summary>The newest first, without what is in them.</summary>
    public List<object> List()
    {
        if (!Directory.Exists(folder)) return [];
        var all = new List<CodingTask>();
        foreach (var file in Directory.EnumerateFiles(folder, "*.json"))
            if (Path.GetFileNameWithoutExtension(file) is var key && IsKey(key)) try { all.Add(Get(key)); } catch (CodeSecException) { /* damaged or just deleted */ }
        return [.. all.OrderByDescending(t => t.Created).Select(t => new { t.Id, t.Title, t.Created, t.Status, t.Model })];
    }

    private async Task Work(Working w)
    {
        var (task, turn, stop) = (w.Task, w.Task.Turns[^1], w.Stop.Token);
        void Step(string step) => onEvent("step", new { type = "step", key = task.Id, step });
        void Finish(string status) => task.Status = turn.Status = status;
        try
        {
            stop.ThrowIfCancellationRequested();
            Finish("running");
            Save(task);
            onEvent("task", task);
            Step("the model is starting…");
            var (messages, shown) = MessagesFor(task, room(task.Model));
            var first = true;
            var (said, cut) = await ask(messages, task.Model, text =>
            {
                if (stop.IsCancellationRequested) return;
                if (first) { first = false; Step(turn.Mode == "ask" ? "answering…" : "writing…"); }
                turn.Text = text;
                onEvent("text", (task.Id, text));
            }, stop);
            stop.ThrowIfCancellationRequested();
            if (turn.Mode == "ask") { turn.Text = said + (cut ? "\n\n(Cut off: the answer reached the length limit.)" : ""); Finish("done"); return; }
            var got = Parse(said, task.Language, task.Contents);
            var notes = new List<string>();
            if (got.Cut != "" || cut) notes.Add($"The answer reached the length limit{(got.Cut != "" ? $", so {got.Cut} is not finished and was left out" : "")}. Ask for less at once, or for one file at a time.");
            if (got.Refused.Count > 0) notes.Add($"Left out, because it is no path in a project: {string.Join(", ", got.Refused)}");
            var had = task.Contents.ToDictionary(f => f.Path);
            var blind = got.Files.Where(f => had.ContainsKey(f.Path) && !shown.Contains(f.Path)).ToList();
            if (blind.Count > 0) notes.Add($"{string.Join(", ", blind.Select(f => f.Path))} stayed as it was: it is too long for the model to see, so it would have lost what is in it.");
            var changed = got.Files.Except(blind).Where(f => had.GetValueOrDefault(f.Path)?.Code != f.Code).ToList();
            foreach (var f in changed) had[f.Path] = f;
            task.Contents = [.. had.Values.OrderBy(f => f.Path, StringComparer.Ordinal)];
            turn.Changes = changed.ConvertAll(f => new Changed(f.Path));
            if (changed.Count == 0 && notes.Count == 0) notes.Add("No file was changed.");
            turn.Text = string.Join("\n\n", notes.Select(n => $"*{n}*").Prepend(got.Text).Where(t => t != ""));
            if (changed.Count > 0) turn.Gate = scan(task.Contents);
            Finish(changed.Count == 0 && (got.Cut != "" || cut) ? "failed" : "done");
        }
        catch (Exception e)
        {
            if (stop.IsCancellationRequested) Finish("stopped");
            else { Finish("failed"); turn.Text = $"{(turn.Text != "" ? $"{turn.Text}\n\n" : "")}*{e.Message}*"; }
        }
        finally
        {
            lock (gate)
            {
                if (!w.Gone) try { Save(task); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { turn.Text += $"\n\n*This task could not be saved: {e.Message}*"; }
                live.Remove(task.Id);
            }
            onEvent("task", task);
        }
    }

    private object Add(CodingTask task, string? prompt, string? mode)
    {
        var text = (prompt ?? "").TrimJs();
        if (text == "") throw new CodeSecException("Say what it should do.");
        if (text.Length > MostPrompt) throw new CodeSecException($"That is too long. Up to {MostPrompt} characters fit.");
        if (task.Model == "") throw new CodeSecException("Choose a model first. You can download one in the list.");
        (task.Status, task.Pid) = ("queued", Environment.ProcessId);
        task.Turns.Add(new() { Prompt = text, Mode = mode == "ask" ? "ask" : "code" });
        lock (gate)
        {
            if (live.ContainsKey(task.Id)) throw new CodeSecException("This task is still working.");
            Save(task);
            var w = live[task.Id] = new(task);
            line = line.ContinueWith(_ => Work(w), TaskScheduler.Default).Unwrap();
        }
        return new { id = task.Id };
    }
    private CodingTask Idle(string key) => Get(key) is { Ended: true } t ? t : throw new CodeSecException("This task is still working.");
    public object Start(string? prompt, string? model, string? mode, string? language)
    {
        var title = (prompt ?? "").TrimJs().Split('\n')[0];
        return Add(new()
        {
            Id = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(8)), Title = title.Length > 70 ? $"{title[..69]}…" : title, Created = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() / 1000.0,
            Model = model ?? "", Language = (language ?? "").Slice(0, 30),
        }, prompt, mode);
    }
    public object Message(string key, string? prompt, string? model, string? mode)
    {
        var task = Idle(key);
        if (!string.IsNullOrEmpty(model)) task.Model = model;
        return Add(task, prompt, mode);
    }
    /// <summary>Has it fix what the scanner found in the files.</summary>
    public object Fix(string key, string? model)
    {
        var found = scan(Idle(key).Contents).Findings;
        if (found.Count == 0) throw new CodeSecException("Nothing was found that needs a fix.");
        return Message(key, $"Fix these security problems, and change nothing else:\n{string.Join('\n', found.Take(20).Select(f => $"- {f.Path}, line {f.Line + 1}: {f.Title}. {f.Advice}"))}".Slice(0, MostPrompt), model, "code");
    }
    public void Stop(string key)
    {
        Working? at;
        lock (gate) at = live.GetValueOrDefault(key);
        if (at is not null) at.Stop.Cancel(); else if (!Get(key).Ended) throw new CodeSecException("This task works in another CodeSec window. Stop it there.");
    }
    public void Remove(string key)
    {
        var file = FileOf(key);
        lock (gate)
        {
            if (live.TryGetValue(key, out var at)) { at.Gone = true; at.Stop.Cancel(); }
            else if (File.Exists(file) && !Get(key).Ended) throw new CodeSecException("This task works in another CodeSec window. Stop it there.");
            File.Delete(file);
        }
    }
    public void StopAll() { lock (gate) foreach (var w in live.Values) w.Stop.Cancel(); }
}
