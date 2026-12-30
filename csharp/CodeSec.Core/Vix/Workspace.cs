using System.Text;
using System.Text.RegularExpressions;
using CodeSec.Core.Ai;
using CodeSec.Core.Project;

namespace CodeSec.Core.Vix;

public sealed record Call(string Name, Dictionary<string, string> Input);
public sealed record Result(string Text, bool Error = false);

/// <summary>What Vix was told to remember about a project. It is kept with the settings, never in the project.</summary>
public interface INotes { List<string> Read(); void Write(List<string> notes); }

/// <summary>Her tools in one folder. The user is asked before anything in <see cref="NeedsApproval"/>.</summary>
/// <param name="room">How many characters of a file she is shown at most.</param>
/// <param name="request">What the user asked.</param>
/// <param name="trash">Puts a file in the recycle bin.</param>
public sealed class Workspace(string root, Func<int> room, Func<string> request, Action<string> trash, INotes? notes, Func<bool> webOn, Func<Call, CancellationToken, Task<string>>? datasets = null)
{
    public static readonly HashSet<string> Changes = ["write_file", "edit_file", "replace_all", "make_sound", "move_file", "delete_file"];
    public static readonly HashSet<string> Runs = ["run_file", "run_command", "start_app", "start_command"];
    public static readonly HashSet<string> NeedsApproval = [.. Changes, .. Runs, "remember", "forget", "import_dataset"];
    /// <summary>Only the C# version has them.</summary>
    public static readonly HashSet<string> DatasetTools = ["find_datasets", "look_in_dataset", "import_dataset"];
    public const int Short = 4000; // characters: a file she can write again as a whole, which she does far better than small edits
    private const int MaxFound = 40, MaxNotes = 12, MaxNote = 200;
    private const string NoMain = @"\bCS5001\b|undefined reference to [`'""]?(?:main|WinMain)|LNK1561|LNK2019[^\n]*\bmain\b|undefined symbol: main|\bE0601\b|is not a main package|function main is undeclared|does not contain a main method|main method not found|no main method";
    private const string Page = "This is a web page: the user opens it in a browser, so there is nothing to run or start, and no server to make. Say in one sentence what you did.";
    private static readonly HttpClient Http = new(new SocketsHttpHandler { AllowAutoRedirect = false, UseProxy = false });

    private readonly Dictionary<string, App> apps = [];
    private readonly Dictionary<string, string> wrong = []; // path -> what is wrong with a file since she changed it

    private readonly HashSet<string> changed = []; // written since the question
    private readonly HashSet<string> pages = []; // those she may read
    private int lookups;

    public string Root => root;

    /// <summary>One question to the search server, which is an outside service.</summary>
    private async Task<Result> LookUp(Func<ISearch, Task<string>> what, CancellationToken stop)
    {
        if (!webOn()) throw new ToolException("web access is off. The user can turn it on with the \"web\" box below the chat");
        if (++lookups > Web.MaxLookups) throw new ToolException($"that was more than {Web.MaxLookups} lookups for one question. Answer with what you have");
        try
        {
            await using var server = await Web.Connect(stop);
            return new((await what(server)).Slice(0, App.MaxOutput) is { Length: > 0 } r ? r : "(no results)");
        }
        catch (Exception e) when (e is CodeSecException or HttpRequestException or System.Text.Json.JsonException) { throw new ToolException(Web.Explain(e.Message)); }
    }

    private string Existing(string rel) { try { return ProjectFiles.Resolve(root, rel); } catch (FileNotFoundException) { throw new ToolException("No such file"); } }
    /// <summary>Where she may write. Git's own files are left alone: hooks there could run code later.</summary>
    private string Writable(string rel)
    {
        var full = ProjectFiles.ResolveNew(root, rel);
        var real = ProjectFiles.Exists(full) ? ProjectFiles.Real(full) : full;
        if (new[] { full, real }.Any(f => Path.GetRelativePath(ProjectFiles.Real(root), f).Split('/', '\\').Any(p => p.TrimEnd('.', ' ').Equals(".git", StringComparison.OrdinalIgnoreCase)))) throw new ToolException("Git's own files can't be changed");
        return full;
    }
    private string Tidy(string text)
    {
        text = text.Replace(root + Path.DirectorySeparatorChar, "").Replace(root.Replace('\\', '/') + "/", "").Replace("\r\n", "\n").TrimJs();
        return text.Length > App.MaxOutput ? $"(truncated)\n{text[^App.MaxOutput..]}" : text;
    }
    private static void Save(string full, string text) { Directory.CreateDirectory(Path.GetDirectoryName(full)!); File.WriteAllBytes(full, Encoding.UTF8.GetBytes(text)); }

    /// <summary>Runs a command to its end.</summary>
    private async Task<(int Code, string Out)> Finish(string[] command, int seconds, CancellationToken stop, string instead = "start_app", IReadOnlyDictionary<string, string>? env = null)
    {
        var app = new App(command, root, env);
        using var ended = stop.Register(app.Stop);
        if (await Task.WhenAny(app.Ended, Task.Delay(seconds * 1000, CancellationToken.None)) != app.Ended)
        {
            app.Stop();
            throw new ToolException($"timed out after {seconds}s. Use {instead} for servers and windows.");
        }
        return (await app.Ended, app.Output);
    }
    private static Result Outcome(int code, string text) => code != 0 && text.Has(NoMain, "i")
        ? new("This file only defines things and has no main function, so there is nothing to run. That is not a mistake: do not add one unless the user asks for it.")
        : new($"exit code {code}{(text == "" ? "" : $"\n{text}")}", code != 0);
    /// <summary>Starts something that keeps running.</summary>
    private async Task<Result> Keep(string key, string[] command)
    {
        if (apps.Remove(key, out var old)) old.Stop(); // starting it again replaces the old one
        var app = apps[key] = new App(command, root, null);
        await Task.WhenAny(app.Ended, Task.Delay(3000));
        var text = Tidy(app.Output);
        if (app.IsRunning) return new($"Running{(text == "" ? "" : $"\n{text}")}");
        apps.Remove(key);
        return new($"It stopped by itself with exit code {await app.Ended}{(text == "" ? "" : $"\n{text}")}", await app.Ended != 0);
    }

    /// <summary>Refuses a change after which a file that was fine cannot be parsed. Returns what else to tell her about it.</summary>
    private async Task<string> Look(string rel, string? before, string after)
    {
        var (broken, names, lost) = await Check.Compare(rel, before, after);
        wrong.Remove(rel);
        if (lost is not null && before is not null)
            throw new ToolException($"nothing was changed, because the line that defines \"{lost.Name}\" would be gone, and line {lost.Line} still uses it. The file is still as it was before.{(Edits.Whole(before, lost.Line) is { Length: > 0 } w ? w : $" Keep the line that defines \"{lost.Name}\".")}");
        if (broken is not null && !string.IsNullOrEmpty(before))
        {
            var from = Math.Max(0, broken.Line - 6);
            throw new ToolException($"nothing was changed, because {rel} would then have a syntax error in line {broken.Line}: {broken.Message}\nIt would be, from line {from + 1}:\n{Context.Cut(string.Join('\n', after.Split('\n').Skip(from).Take(broken.Line + 4 - from)), 1200)}\nThe file is still as it was before.{(Edits.Whole(before, broken.Line) is { Length: > 0 } w ? w : " Try again with old_text and new_text that fit together.")}");
        }
        if (broken is null && names.Count == 0) return "";
        var (are, them) = names.Count > 1 ? ("are", "them") : ("is", "it");
        var what = broken is not null ? $"line {broken.Line} has a syntax error: {broken.Message}"
            : $"{string.Join(", ", names.Take(5).Select(n => $"\"{n.Name}\" (line {n.Line})"))} {are} used but not defined in {rel}. Define or import {them} there, or add {them} to the parameters of the function that uses {them}";
        wrong[rel] = what;
        return $"\nBut {what}. Correct that next.{Edits.Whole(after, broken?.Line ?? names[0].Line)}";
    }

    /// <summary>Changes a file, keeping its kind of line ends.</summary>
    private async Task<Result> Change(string rel, Func<string, string> how)
    {
        Existing(rel);
        var full = Writable(rel);
        var text = Files.Read(full);
        var crlf = text.Contains("\r\n");
        var plain = text.Replace("\r\n", "\n");
        var secret = Context.IsSecret(full);
        string made;
        try { made = how(plain); }
        catch (ToolException e) when (!secret)
        {
            var place = e.Wanted is { Length: > 0 } w ? plain.IndexOf(w, StringComparison.Ordinal) : -1;
            var function = place >= 0 ? Edits.Whole(plain, plain[..place].Split('\n').Length).TrimJs() : "";
            var lines = plain.Length < 2500 ? $"{rel} is:\n{plain}" : function != "" ? function : Edits.Nearest(plain, e.Wanted ?? ""); // saves her reading it again
            throw lines == "" ? e : new ToolException($"{e.Message}. {lines}");
        }
        var note = secret ? "" : await Look(rel, plain, made);
        File.WriteAllBytes(full, Encoding.UTF8.GetBytes(crlf ? made.Replace("\n", "\r\n") : made));
        changed.Add(rel);
        return new(secret ? $"Edited {rel}" : $"Edited {rel}, {Edits.Changed(plain, made)}{note}");
    }

    /// <summary>The packages a JavaScript or TypeScript text loads, without Node's own.</summary>
    private static HashSet<string> Packages(string text) => [.. JsRegex.Get(@"(?:\brequire\(\s*|\bfrom\s+|^\s*import\s+)[""']([^""'./][^""']*)[""']", "m").Matches(text).Select(m => m.Groups[1].Value)
        .Where(n => !n.StartsWith("node:", StringComparison.Ordinal) && !Node.Contains(n.Split('/')[0])).Select(n => string.Join('/', n.Split('/').Take(n[0] == '@' ? 2 : 1)))];
    private static readonly HashSet<string> Node = [.. ("assert async_hooks buffer child_process cluster console constants crypto dgram diagnostics_channel dns domain events fs http http2 https inspector module net os path "
        + "perf_hooks process punycode querystring readline repl stream string_decoder sys timers tls trace_events tty url util v8 vm wasi worker_threads zlib").Split(' ')];

    private async Task<Result> WriteFile(string rel, string content)
    {
        var full = Writable(rel);
        var before = File.Exists(full) ? Files.Read(full) : "";
        if (before.Length > room() && content.Length < before.Length / 2.0) throw new ToolException("this file is long and you have not seen all of it, so writing it would lose the rest. Use edit_file");
        if (before != "" && Prompts.Fits("LEFT_OUT", content) && !Prompts.Fits("LEFT_OUT", before)) throw new ToolException("you left out a part of the file, which would be lost. Write all of it");
        if (before.Replace("\r\n", "\n") == content) throw new ToolException("that is what the file already holds, so nothing changed");
        if (before != "" && rel.Has(@"\.[cm]?[jt]sx?$", "i"))
        {
            var had = Packages(before);
            var manifest = Path.Combine(root, "package.json");
            var listed = File.Exists(manifest) ? Files.Read(manifest) : "";
            if (Packages(content).FirstOrDefault(p => !had.Contains(p) && !request().Contains(p, StringComparison.OrdinalIgnoreCase) && !listed.Contains($"\"{p}\"") && !Directory.Exists(Path.Combine(root, "node_modules", p))) is { } fresh)
                throw new ToolException($"nothing was written, because this project does not have the package {fresh}. The file works without it: whatever it needs is passed in or defined already. Write it again with only the change that was asked for. It is now:\n{Context.Cut(before, Short)}");
        }
        var note = Context.IsSecret(full) ? "" : await Look(rel, before == "" ? null : before.Replace("\r\n", "\n"), content.Replace("\r\n", "\n"));
        Save(full, before.Contains("\r\n") ? content.Replace("\r\n", "\n").Replace("\n", "\r\n") : content);
        changed.Add(rel);
        return new($"Wrote {rel}{note}");
    }

    private Result ReadFile(string rel, string? from)
    {
        var full = Existing(rel);
        if (Context.IsSecret(full)) throw new ToolException("this file looks like it holds secrets, so it is not read");
        var text = Files.Read(full).Replace("\r\n", "\n");
        if (double.TryParse(from, out var asked) && (int)asked > 1)
        {
            var lines = text.Split('\n');
            if ((int)asked > lines.Length) throw new ToolException($"the file has only {lines.Length} lines");
            var rest = string.Join('\n', lines.Skip((int)asked - 1));
            return new($"From line {(int)asked}:\n{Context.Cut(rest, room())}{(rest.Length > room() ? "\n(the rest of this file is not shown)" : "")}");
        }
        if (text == "") return new("(empty file)");
        if (text.Length <= Short) return new($"{text}\n({Prompts.Data.How["short"]})");
        var part = Context.Cut(text, room());
        return new(text.Length > room() ? $"{part}\n(the rest is not shown: go on with from_line {part.Split('\n').Length})" : text);
    }

    private Result Search(string text, CancellationToken stop)
    {
        if (text.TrimJs() == "") throw new ToolException("text is empty");
        var found = new List<string>();
        foreach (var name in Context.ProjectFiles(root))
        {
            if (found.Count > MaxFound || stop.IsCancellationRequested) break;
            if (Context.ReadText(Path.Combine(root, name)) is not { } body || !body.Contains(text, StringComparison.OrdinalIgnoreCase)) continue;
            foreach (var (line, i) in body.Split('\n').Select((l, i) => (l, i)))
                if (line.IndexOf(text, StringComparison.OrdinalIgnoreCase) is >= 0 and var at && found.Count <= MaxFound) found.Add($"{name}:{i + 1}: {line.Slice(at - 60, at + 140).TrimJs()}");
        }
        return new(found.Count > MaxFound ? $"{string.Join('\n', found.Take(MaxFound))}\n(more lines have it; search for something more exact)" : found.Count == 0 ? "No file contains that text" : string.Join('\n', found));
    }

    private async Task<Result> RunFile(string rel, CancellationToken stop)
    {
        var file = Existing(rel);
        var ext = Files.Extension(file).ToLowerInvariant();
        if (Commands.For(file) is { } direct) { var r = await Finish(direct, Commands.Slow.Contains(ext) ? 60 : 20, stop); return Outcome(r.Code, Tidy(r.Out)); }
        if (ext is ".html" or ".htm" or ".css") return new(Page);
        var temp = Directory.CreateTempSubdirectory("vixrun-").FullName;
        try
        {
            var exe = Path.Combine(temp, "program.exe");
            var made = await Compilers.For(file, exe) ?? throw new ToolException($"I don't know how to run {(ext == "" ? "this kind of" : ext)} files");
            var r = await Finish(made.Command, 60, stop, env: made.Env);
            if (r.Code == 0) r = await Finish([exe], 20, stop);
            return Outcome(r.Code, Tidy(r.Out));
        }
        catch (CodeSecException e) { throw new ToolException(e.Message); }
        finally { try { Directory.Delete(temp, true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* still in use */ } }
    }

    private async Task<Result> CheckUrl(string url, CancellationToken stop)
    {
        if (!Uri.TryCreate(url, UriKind.Absolute, out var u)) throw new ToolException("that is not an address");
        if (u.Scheme != "http" || u.Host is not ("localhost" or "127.0.0.1")) throw new ToolException("only http://localhost addresses are allowed");
        if (!apps.Values.Any(a => a.IsRunning)) throw new ToolException("no app is running, use start_app first");
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop);
        limit.CancelAfter(5000);
        try
        {
            using var r = await Http.GetAsync(u, limit.Token);
            return new($"status {(int)r.StatusCode}\n{Context.Cut(await r.Content.ReadAsStringAsync(limit.Token), App.MaxOutput)}".TrimJs(), (int)r.StatusCode >= 400);
        }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException) { throw new ToolException($"could not connect ({e.Message})"); }
    }

    private Result StopApps()
    {
        var n = apps.Values.Count(a => a.IsRunning);
        foreach (var a in apps.Values) a.Stop();
        apps.Clear();
        return new(n > 0 ? $"Stopped {n} app{(n == 1 ? "" : "s")}" : "Nothing was running");
    }

    private Result Remember(string note)
    {
        var text = JsRegex.Get(@"\s+").Replace(note, " ").TrimJs();
        if (notes is null) throw new ToolException("notes cannot be saved here");
        if (text.Length is 0 or > MaxNote) throw new ToolException($"a note must have 1 to {MaxNote} characters");
        var list = notes.Read();
        if (list.Contains(text)) return new("That is noted already");
        if (list.Count >= MaxNotes) throw new ToolException($"there are {MaxNotes} notes already. Forget one first:\n{string.Join('\n', list)}");
        notes.Write([.. list, text]);
        return new("Noted");
    }
    private Result Forget(string note)
    {
        if (notes is null || note.TrimJs() == "") throw new ToolException("say which note");
        var list = notes.Read();
        var left = list.Where(n => !n.Contains(note.TrimJs(), StringComparison.OrdinalIgnoreCase)).ToList();
        if (left.Count == list.Count) throw new ToolException($"no note contains that. The notes are:\n{(list.Count == 0 ? "(none)" : string.Join('\n', list))}");
        notes.Write(left);
        return new($"Deleted {list.Count - left.Count} note{(list.Count - left.Count == 1 ? "" : "s")}");
    }

    private async Task<Result> Act(string name, Func<string, string> of, string? from, CancellationToken stop)
    {
        switch (name)
        {
            case "list_files":
                var names = Context.ProjectFiles(root, 201);
                return new(names.Count > 200 ? $"{string.Join('\n', names.Take(200))}\n(more files not shown)" : names.Count == 0 ? "(empty)" : string.Join('\n', names));
            case "find_files":
                var fit = Context.ProjectFiles(root).Where(n => Edits.NameFits(n, of("pattern"))).ToList();
                return new(fit.Count > 100 ? $"{string.Join('\n', fit.Take(100))}\n({fit.Count - 100} more not shown)" : fit.Count == 0 ? "No file has such a name" : string.Join('\n', fit));
            case "search_files": return Search(of("text"), stop);
            case "read_file": return ReadFile(of("path"), from);
            case "write_file": return await WriteFile(of("path"), of("content"));
            case "edit_file":
                var (old, next) = (Edits.RealLines(of("old_text")), Edits.RealLines(of("new_text")));
                try { return await Change(of("path"), text => { try { return Edits.ReplaceOnce(text, old, next); } catch (ToolException e) { throw new ToolException(e.Message, old); } }); }
                // She would try small edits again and again, though she can write all of a short file.
                catch (ToolException e) when (File.Exists(Path.Combine(root, of("path"))) && new FileInfo(Path.Combine(root, of("path"))).Length < Short) { throw new ToolException($"{e.Message}\n{Prompts.Data.How["short"]}"); }
            case "replace_all":
                return await Change(of("path"), text =>
                {
                    var (what, with) = (of("old_text"), of("new_text"));
                    if (what.TrimJs() == "" || what == with) throw new ToolException("old_text is empty or the same as new_text");
                    // A name is not replaced inside a longer name.
                    var made = JsRegex.Get($"{(what[..1].Has(@"[\w$]") ? @"(?<![\w$])" : "")}{Regex.Escape(what).Replace("\\ ", " ").Replace("\\#", "#")}{(what[^1..].Has(@"[\w$]") ? @"(?![\w$])" : "")}").Replace(text, _ => with);
                    return made == text ? throw new ToolException("old_text is not in the file") : made;
                });
            case "move_file":
                Existing(of("path")); Writable(of("path")); Writable(of("new_path"));
                ProjectFiles.Move(root, of("path"), of("new_path"));
                return new($"Moved {of("path")} to {of("new_path")}");
            case "delete_file":
                Existing(of("path"));
                var full = Writable(of("path"));
                if (Directory.Exists(full)) throw new ToolException("that is a folder. Only files can be deleted with this");
                trash(full);
                return new($"Deleted {of("path")}");
            case "run_file": return await RunFile(of("path"), stop);
            case "run_command":
                if (of("command") == "") throw new ToolException("command is empty");
                var r = await Finish(Commands.Shell(of("command")), 120, stop, "start_command");
                return Outcome(r.Code, Tidy(r.Out) + (r.Out.Contains("not a valid statement separator") ? "\n(In this shell, write ; between commands, not &&.)" : ""));
            case "start_command": return of("command") == "" ? throw new ToolException("command is empty") : await Keep($"$ {of("command")}", Commands.Shell(of("command")));
            case "start_app":
                var file = Existing(of("path"));
                if (Commands.For(file) is { } start) return await Keep(file, start);
                return file.Has(@"\.html?$", "i") ? new(Page) : throw new ToolException($"I can't start {(Files.Extension(file) is { Length: > 0 } x ? x : "this kind of")} files");
            case "app_output":
                return new(apps.Count == 0 ? "You have not started anything" : string.Join("\n\n", apps.Select(a => $"{(Path.IsPathRooted(a.Key) ? Path.GetRelativePath(root, a.Key) : a.Key)} ({(a.Value.IsRunning ? "running" : $"ended with exit code {a.Value.Ended.Result}")}):\n{(Tidy(a.Value.Output) is { Length: > 0 } t ? t[^Math.Min(t.Length, App.MaxOutput / apps.Count)..] : "(nothing yet)")}")));
            case "check_url": return await CheckUrl(of("url"), stop);
            case "stop_app": return StopApps();
            case "make_sound":
                if (!Prompts.Data.Sounds.Contains(of("sound"))) throw new ToolException($"sound must be one of: {string.Join(", ", Prompts.Data.Sounds)}");
                if (!of("path").EndsWith(".wav", StringComparison.OrdinalIgnoreCase)) throw new ToolException("path must end in .wav");
                var (wav, seconds) = Sounds.Make(of("sound"));
                var to = Writable(of("path"));
                Directory.CreateDirectory(Path.GetDirectoryName(to)!);
                File.WriteAllBytes(to, wav);
                return new($"Saved {of("path")} ({seconds:0.00} seconds)");
            case "remember": return Remember(of("note"));
            case "forget": return Forget(of("note"));
            case "web_search":
                if (of("query") is not { Length: > 0 and <= Web.MaxQuery } query) throw new ToolException($"the query must have 1 to {Web.MaxQuery} characters");
                return await LookUp(async server => { var found = await server.Search(query, stop); pages.UnionWith(Web.Found(found)); return found; }, stop);
            case "read_page":
                if (Web.PublicUrl(of("url")) is not { } page || !pages.Contains(page)) throw new ToolException("only pages from the search results, or linked by the user, can be read. Search first");
                return await LookUp(server => server.Read(page, stop), stop);
            default: throw new ToolException($"unknown tool {name}");
        }
    }

    /// <summary>Never throws for what the model wrote.</summary>
    public async Task<Result> Execute(Call call, CancellationToken stop = default)
    {
        if (datasets is not null && DatasetTools.Contains(call.Name))
        {
            try { return new(await datasets(call, stop)); }
            catch (Exception e) when (e is CodeSecException or IOException or UnauthorizedAccessException) { return new($"Error: {e.Message}", true); }
            catch (OperationCanceledException) { return new("Error: it was cancelled", true); }
        }
        if (!Prompts.Data.Needed.TryGetValue(call.Name, out var needed)) return new($"Error: unknown tool {call.Name}", true);
        var missing = needed.Where(a => !call.Input.ContainsKey(a)).ToList();
        if (missing.Count > 0) return new($"Error: missing argument {string.Join(", ", missing)}", true);
        try { return await Act(call.Name, a => call.Input[a], call.Input.GetValueOrDefault("from_line"), stop); }
        catch (Exception e) when (e is ToolException or CodeSecException or IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException) { return new($"Error: {e.Message}", true); }
    }

    /// <summary>The call as it will be carried out, before the user is asked: a part of a long file becomes an edit of that part.</summary>
    public Call Prepare(Call call)
    {
        if (call.Name != "write_file" || !call.Input.TryGetValue("content", out var content) || !call.Input.TryGetValue("path", out var rel)) return call;
        try
        {
            var before = Files.Read(Existing(rel)).Replace("\r\n", "\n");
            if (before.Length > room() && content.Length < before.Length / 2.0 && Edits.PartOf(before, content) is { } part) return new("edit_file", new() { ["path"] = rel, ["old_text"] = part.Old, ["new_text"] = part.New });
        }
        catch (Exception e) when (e is ToolException or CodeSecException or IOException or UnauthorizedAccessException or ArgumentException) { /* carrying it out says what is wrong */ }
        return call;
    }
    /// <summary>The files she changed for this question, as they are now, if they are short enough to look at once more. Otherwise "".</summary>
    public string Changed(int most)
    {
        var texts = changed.Where(f => File.Exists(Path.Combine(root, f)) && !Context.IsSecret(f)).Select(f => $"File {f}:\n```\n{Files.Read(Path.Combine(root, f)).Replace("\r\n", "\n").TrimEndJs()}\n```").ToList();
        return texts.Count > 0 && texts.Sum(t => t.Length) <= most ? string.Join("\n\n", texts) : "";
    }
    /// <summary>What is still wrong with the files she changed, a line for each.</summary>
    public List<string> Wrong() => [.. wrong.Where(w => File.Exists(Path.Combine(root, w.Key))).Select(w => $"In {w.Key}, {w.Value}.")];
    /// <summary>A new question of the user.</summary>
    public void Begin() { wrong.Clear(); changed.Clear(); lookups = 0; pages.UnionWith(Web.UrlsIn(request())); }
    public void Stop() => StopApps();
}
