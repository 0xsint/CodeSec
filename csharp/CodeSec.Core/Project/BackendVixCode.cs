using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Ai;
using CodeSec.Core.Cloud;
using CodeSec.Core.Engine;
using CodeSec.Core.Share;
using CodeSec.Core.Vix;

namespace CodeSec.Core.Project;

/// <summary>The VixCode screen. Whatever sends the user's code there is started by a click on it.</summary>
public sealed partial class Backend
{
    /// <summary>These work with all AI turned off too.</summary>
    private static readonly HashSet<string> WithoutAi = ["status", "signIn", "code", "cancel", "signOut", "links", "unlink", "files", "exclude", "upload", "uploadStop", "download", "scan", "rule"];
    private readonly Dictionary<string, Func<JsonNode?, Task<object?>>> vixCodeDoes = [];
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, string> taskText = new(); // task -> the newest text that is still to be drawn
    private VixCode vixCode = null!;
    private CodingTasks tasks = null!;
    private UploadRules leaveOut = null!;
    private CancellationTokenSource? uploading;
    private (string Root, List<string> Names)? choice; // the list to choose from that is on screen

    private static string Listed(IReadOnlyCollection<string> names, int most = 15) => string.Join('\n', names.Take(most)) + (names.Count > most ? $"\nand {names.Count - most} more" : "");
    private string LocalRoot() => open is { There: false, Only: null } o ? o.Root : throw new CodeSecException("Open a folder of this computer first.");

    private sealed record Uploadable(List<CodeFile> Files, List<string> LeftOut, List<string> Excluded, bool More);
    /// <summary>What is uploaded of the open project. all: also what the user has excluded. Never what looks like a secret, or what guests of a share do not get either.</summary>
    private Uploadable ToUpload(string root, bool all = false)
    {
        const int Most = 5000;
        var secrets = new Secrets(root, () => settings.Now["collab"]?["secrets"] is JsonArray s ? [.. s.Select(S)] : []);
        var (skip, mine) = (Excluded, all ? _ => false : UploadRules.Matcher(leaveOut.Get(root)));
        var (files, left, excluded) = (new List<CodeFile>(), new List<string>(), new List<string>());
        var names = Context.ProjectFiles(root, Most, left);
        var strict = new UTF8Encoding(false, true);
        foreach (var name in names)
        {
            if (skip(name)) continue; // of the scan settings, and so not in the list to choose from
            if (mine(name)) { excluded.Add(name); continue; }
            if (secrets.Hides(name)) { left.Add(name); continue; }
            string? code = null;
            try
            {
                var full = Path.Combine(root, name);
                if (new FileInfo(full).Length <= 1_600_000) code = strict.GetString(File.ReadAllBytes(full)); // as it is, so that it comes back the same
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException or DecoderFallbackException) { /* not text, or it cannot be read */ }
            if (code is null || code.Contains('\0')) left.Add(name); else files.Add(new(name, code));
        }
        return new(files, left, excluded, names.Count >= Most);
    }
    private object Choices()
    {
        var (root, names) = choice!.Value;
        var rules = leaveOut.Get(root);
        var left = UploadRules.Matcher(rules);
        return new { rules, files = names.Select(n => new object[] { n, !left(n) }) };
    }
    private async Task<string> CodeToSend(string rel)
    {
        if (Context.IsSecret(rel)) throw new CodeSecException("This file looks like it holds secrets, so it is not sent.");
        var code = await ReadAny(rel);
        return code.Length <= 400_000 ? code : throw new CodeSecException("This file is too long for VixCode, which takes up to 400,000 characters.");
    }
    private static string Kept(bool keep) => $"{(keep ? "VixCode keeps this for 7 days." : "VixCode keeps this until its server restarts.")} Whoever has the link can read it";
    private static string Paragraphs(params string?[] parts) => string.Join("\n\n", parts.OfType<string>());

    /// <summary>Uploads the open project, one file of it, or a task: all of it, or nothing. null if the user said no.</summary>
    private async Task<object?> Upload(string rel, string key, bool keep)
    {
        var mine = new CancellationTokenSource();
        if (Interlocked.CompareExchange(ref uploading, mine, null) is not null) throw new CodeSecException("Another upload is still going on.");
        var (done, titles, kept) = (new List<string>(), new List<string>(), false);
        try
        {
            string name;
            List<List<CodeFile>> parts;
            if (rel != "")
            {
                var file = ProjectFiles.Slashes(rel);
                name = Files.BaseName(file);
                if (open is { There: false, Only: null } o && UploadRules.Matcher(leaveOut.Get(o.Root))(file) && !window.Ask($"Upload {name} anyway?", $"You excluded {file} from uploads of this project. Whoever has the link can read it.", "Upload anyway")) return null;
                parts = [[new(name, await CodeToSend(rel))]];
            }
            else if (key != "")
            {
                var task = tasks.Get(key);
                name = task.Title.Replace('(', ' ').Replace(')', ' ').TrimJs() is { Length: > 0 } t ? t : "Task";
                (parts, var tooLong) = VixCode.Split(task.Contents);
                if (parts.Count == 0) throw new CodeSecException("This task has no files to share.");
                if (!vixCode.SignedIn) throw new CodeSecException("Sign in to VixCode first, under Projects. The task itself stays on this computer until you share it.");
                if (!window.Ask("Share the files of this task by link?", Paragraphs($"Files:\n{Listed([.. parts.SelectMany(p => p).Select(f => f.Path)])}", tooLong.Count > 0 ? $"Left out, because they are too long:\n{Listed(tooLong)}" : null,
                    $"{Kept(keep)}. What you asked for is only in the title."), "Upload")) return null;
            }
            else
            {
                var root = LocalRoot();
                name = Path.GetFileName(root);
                var all = ToUpload(root);
                (parts, var tooLong) = VixCode.Split(all.Files);
                List<string> left = [.. all.LeftOut, .. tooLong];
                var files = parts.SelectMany(p => p).ToList();
                if (files.Count == 0) throw new CodeSecException(all.Excluded.Count > 0 ? "There is nothing left to upload. Tick some files under \"choose files\"." : "There is no code to upload.");
                if (parts.Count > 40) throw new CodeSecException($"This project is too big for VixCode: it would need {parts.Count} uploads. Leave some out with \"choose files\", or open a smaller folder of it.");
                var bytes = files.Sum(f => (long)Encoding.UTF8.GetByteCount(f.Code));
                if (!window.Ask($"Upload {name} to VixCode?", Paragraphs(
                    $"{files.Count} file{(files.Count == 1 ? "" : "s")}, {(bytes < 100_000 ? $"{(bytes + 999) / 1000} KB" : FormattableString.Invariant($"{bytes / 1e6:0.0} MB"))}:\n{Listed(files.ConvertAll(f => f.Path))}",
                    all.Excluded.Count > 0 ? $"Excluded by you:\n{Listed(all.Excluded, 10)}" : null,
                    left.Count > 0 ? $"Left out, because they look like secrets, are not text, or are too long:\n{Listed(left, 10)}" : null,
                    $"Folders with these names are not uploaded: {string.Join(", ", Context.SkipDirs)}.", all.More ? "Only the first 5000 files were looked at." : null,
                    $"{Kept(keep)}{(parts.Count > 1 ? $". It takes {parts.Count} links, because one holds up to 50 files" : "")}."), "Upload")) return null;
            }
            if (rel != "") titles = [name.Slice(0, 100)];
            else // titles that no other upload has, so that stopping this one cannot take another's parts away
            {
                var used = (await vixCode.Links()).Select(l => S(l["title"])).ToHashSet();
                for (var when = DateTime.UtcNow; titles.Count == 0 || titles.Exists(used.Contains); when = when.AddSeconds(1)) titles = [.. parts.Select((_, i) => VixCode.Title(name, when, i, parts.Count))];
            }
            var allowed = false;
            for (var i = 0; i < parts.Count; i++)
            {
                if (parts.Count > 1) window.Send("vixcode-event", new { type = "upload", text = $"uploading part {i + 1} of {parts.Count}…" });
                try { done.Add(await vixCode.Share(titles[i], parts[i], keep, allowed, mine.Token)); }
                catch (VixCodeException e) when (e.Secrets is { } found && !allowed)
                {
                    // The site found a password or key in the code itself, so the user decides, once for all of it.
                    if (!window.Ask("Upload this code anyway?", $"There seems to be a password or key in it:\n\n{Listed(found.ConvertAll(s => $"{s.Path}, line {s.Line + 1}"))}\n\nWhoever has the link can read it.{(parts.Count > i + 1 ? " This also counts for the parts that follow." : "")}", "Upload anyway")) return null;
                    allowed = true;
                    done.Add(await vixCode.Share(titles[i], parts[i], keep, true, mine.Token));
                }
            }
            kept = true;
            return new { files = parts.Sum(p => p.Count), links = done.ConvertAll(VixCode.LinkTo) };
        }
        catch when (mine.IsCancellationRequested) { return null; }
        finally
        {
            uploading = null;
            if (!kept && (done.Count > 0 || mine.IsCancellationRequested || (rel == "" && titles.Count > 0))) // no half project; the part that was under way may have arrived as well
            {
                if (rel == "") try { done.AddRange((await vixCode.Links()).Where(l => titles.Contains(S(l["title"]))).Select(l => S(l["key"])).Except(done).ToList()); } catch (CodeSecException) { /* then only the parts that are known */ }
                foreach (var k in done) try { await vixCode.Unlink(k); } catch (CodeSecException) { /* it is in the list, to delete there */ }
            }
        }
    }

    /// <summary>Where a file from elsewhere goes under a folder. Fails for names that would do something else than name a file.</summary>
    private static string PlaceFor(string root, string path) => path.AsSpan().ContainsAny(':', '\0') || path.Split('/').Any(p => p.Has(@"^\.git[. ]*$", "i"))
        ? throw new CodeSecException($"{path} is not a file name CodeSec saves, so nothing was saved.") : ProjectFiles.ResolveNew(root, path);

    /// <summary>Saves an upload in a new folder where the user wants it. Gives the folder, or null.</summary>
    private async Task<object?> DownloadUpload(string title, string[] keys, int missing)
    {
        if (missing > 0 && !window.Ask("Download what is left?", $"{missing} part{(missing == 1 ? "" : "s")} of this project {(missing == 1 ? "is" : "are")} not on VixCode any more, so files will be missing.", "Download")) return null;
        var files = new List<CodeFile>();
        foreach (var key in keys) files.AddRange(await VixCode.Shared(key));
        if (files.Count == 0) throw new CodeSecException("There are no files in it.");
        if (window.PickFolder("Where should the project go?") is not { } parent) return null;
        var name = title.Swap(@"[<>:""/\\|?*\x00-\x1f]", "", _ => "_").Swap("[. ]+$", "", _ => "").TrimStart('.').Slice(0, 80) is { Length: > 0 } n ? n : "project";
        var to = Path.Combine(parent, name);
        for (var i = 2; ProjectFiles.Exists(to); i++) to = Path.Combine(parent, $"{name}-{i}");
        Directory.CreateDirectory(to);
        try
        {
            foreach (var f in files)
            {
                var full = PlaceFor(to, f.Path);
                Directory.CreateDirectory(Path.GetDirectoryName(full)!);
                using var file = new FileStream(full, FileMode.CreateNew);
                file.Write(Encoding.UTF8.GetBytes(f.Code));
            }
        }
        catch { Directory.Delete(to, true); throw; } // the folder is new, so only these files are in it
        return to;
    }

    /// <summary>Puts a task's files in the open project, after showing which. Gives their names, or null.</summary>
    private object? SaveTask(string key)
    {
        var root = LocalRoot();
        var files = tasks.Get(key).Contents.ConvertAll(f => { var path = ProjectFiles.Slashes(f.Path); return (Path: path, f.Code, Full: PlaceFor(root, path)); }); // all are looked at before the first is written
        if (files.Count == 0) throw new CodeSecException("This task has no files.");
        if (files.Find(f => Directory.Exists(f.Full)).Path is { } folder) throw new CodeSecException($"{folder} is a folder in your project, so nothing was saved.");
        var (old, fresh) = (files.FindAll(f => File.Exists(f.Full)).ConvertAll(f => f.Path), files.FindAll(f => !File.Exists(f.Full)).ConvertAll(f => f.Path));
        if (!window.Ask($"Put {(files.Count == 1 ? "this file" : $"these {files.Count} files")} in {Path.GetFileName(root)}?", Paragraphs(fresh.Count > 0 ? $"New:\n{Listed(fresh, 20)}" : null, old.Count > 0 ? $"REPLACED, what they hold now is lost:\n{Listed(old, 20)}" : null,
            "Code from an AI can be wrong. Check it before you run it."), old.Count > 0 ? "Replace and save" : "Save")) return null;
        if (open?.Root != root) throw new CodeSecException("Another project was opened meanwhile, so nothing was saved.");
        foreach (var f in files) { Directory.CreateDirectory(Path.GetDirectoryName(f.Full)!); File.WriteAllText(f.Full, f.Code, new UTF8Encoding(false)); }
        Rescan();
        return files.ConvertAll(f => f.Path);
    }

    /* ---------------- tasks, which a model on this computer does ---------------- */
    /// <summary>Tokens for the question and the answer together; more needs more memory.</summary>
    private int TaskRoom => Models.VixSize(settings.Text("vix", "size")) == Models.Vix["light"] ? 8192 : 16384;
    private async Task<(string Text, bool Cut)> AskForTask(IReadOnlyList<Turn> messages, string model, Action<string> onText, CancellationToken stop)
    {
        if (settings.NoAi) throw new CodeSecException("AI is turned off in Settings.");
        ghosting?.Cancel();
        Interlocked.Increment(ref answering);
        try
        {
            if (Mythos.Is(model)) { var answer = await AskMythos("tasks", model, messages, stop); return (answer, answer.EndsWith("(Cut off: the answer reached the length limit.)", StringComparison.Ordinal)); }
            mythos.Release();
            if (settings.Text("ai", "provider") != "ollama") return (await Core.Ai.Llm.Chat(Llm(model), messages, stop, 8192, 600_000), false);
            var at = OllamaAt() ?? throw new CodeSecException("The address of Ollama in Settings is not on this computer, so nothing was sent.");
            var (text, cut) = ("", false);
            try
            {
                await foreach (var part in new Ollama(at).Chat(new { model, messages, stream = true, think = false, options = new { temperature = 0.2, num_ctx = TaskRoom, num_predict = TaskRoom / 2 } }, stop))
                {
                    (text, cut) = (text + part.Text, cut || part.Cut);
                    onText(text);
                }
            }
            catch (HttpRequestException) { throw new CodeSecException($"Ollama is not running at {at}. Start it and try again."); }
            catch (CodeSecException e) { throw new CodeSecException($"The model on this computer: {(e.Message.StartsWith("Vix: ", StringComparison.Ordinal) ? e.Message[5..] : e.Message)}"); }
            return text.TrimJs() != "" ? (text, cut) : throw new CodeSecException("The model gave no answer. Try again, or another model.");
        }
        finally { Interlocked.Decrement(ref answering); answered = DateTime.UtcNow; }
    }
    /// <summary>What CodeSec's own scanner says, with nothing sent anywhere.</summary>
    private Gate ScanTask(IReadOnlyList<CodeFile> files)
    {
        var known = files.Where(f => Scanner.LanguageFor(f.Path) is not null).ToList();
        var found = known.SelectMany(f => Scanner.Scan(f.Code, f.Path, settings.List("disabledRules"), settings.MinSeverity).Select(x => new FoundIn(f.Path, x.RuleId, x.Title, x.Severity, x.Why, x.Advice, x.Line))).ToList();
        return new(found.Exists(f => f.Severity is "high" or "critical") ? "serious" : found.Count > 0 ? "review" : known.Count > 0 ? "passed" : "unchecked", found, [.. files.Except(known).Select(f => f.Path)]);
    }
    private static JsonNode TaskHtml(CodingTask task)
    {
        var o = JsonSerializer.SerializeToNode(task, JsonSerializerOptions.Web)!;
        foreach (var t in o["turns"]!.AsArray()) t!["html"] = Explain.Html(S(t["text"]));
        return o;
    }
    private void OnTask(string type, object what)
    {
        if (type == "text")
        {
            var (key, text) = ((string, string))what;
            var waiting = !taskText.TryAdd(key, text);
            taskText[key] = text;
            if (!waiting) _ = Task.Delay(80).ContinueWith(_ => { if (taskText.TryRemove(key, out var now)) window.Send("vixcode-event", new { type = "text", key, html = Explain.Html(now) }); }, TaskScheduler.Default);
            return;
        }
        if (what is CodingTask task) { taskText.TryRemove(task.Id, out _); window.Send("vixcode-event", new { type, key = task.Id, task = TaskHtml(task) }); }
        else window.Send("vixcode-event", what);
    }

    private void VixCodes()
    {
        vixCode = new(window.Data, () => settings.Text("vixcode", "clientId"), window.Open);
        leaveOut = new(Path.Combine(window.Data, "vixcode-exclude.json"));
        tasks = new(Path.Combine(window.Data, "tasks"), AskForTask, ScanTask, model => Mythos.Is(model) ? 3000 : TaskRoom / 2 * 3, OnTask); // about three characters to a token
        void Now(string name, Func<JsonNode?, object?> what) => vixCodeDoes[name] = q => Task.FromResult(what(q));
        void Later(string name, Func<JsonNode?, Task<object?>> what) => vixCodeDoes[name] = what;

        Later("status", async _ =>
        {
            if (!vixCode.SignedIn) return new { ready = true, signedIn = false };
            try { var (user, premium) = await vixCode.Me(); return new { ready = true, signedIn = true, user, premium, problem = vixCode.Forgets ? "This system cannot encrypt your sign-in, so it is forgotten when CodeSec closes." : "" }; }
            catch (VixCodeException e) { return new { ready = true, signedIn = !e.SignedOut, problem = e.Message }; }
        });
        Later("signIn", async _ => { await vixCode.SignIn(); window.Focus(); return null; });
        Now("code", q => { vixCode.Code(S(q)); return null; });
        Now("cancel", _ => { vixCode.Cancel(); return null; });
        Later("signOut", async _ => { uploading?.Cancel(); return await vixCode.SignOut(); });

        Now("tasks", _ => tasks.List());
        Now("task", q => TaskHtml(tasks.Get(S(q))));
        Now("start", q => tasks.Start((string?)q?["prompt"], (string?)q?["model"], (string?)q?["mode"], (string?)q?["language"]));
        Now("message", q => tasks.Message(S(q?["key"]), (string?)q?["prompt"], (string?)q?["model"], (string?)q?["mode"]));
        Now("fix", q => tasks.Fix(S(q?["key"]), (string?)q?["model"]));
        Now("stop", q => { tasks.Stop(S(q)); return null; });
        Now("remove", q =>
        {
            if (!window.Ask("Delete this task?", "It is deleted from this computer, with its code. Files that you put in your project stay, and so does what you uploaded.", "Delete")) return false;
            tasks.Remove(S(q));
            return true;
        });
        Now("save", q => SaveTask(S(q)));

        Later("links", async _ => VixCode.Together(await vixCode.Links()).ConvertAll(l => new { l.Title, l.When, l.Project, l.Keys, l.Files, l.Expires, l.Missing, links = l.Keys.ConvertAll(VixCode.LinkTo) }));
        Later("unlink", async q =>
        {
            var keys = Many(q?["keys"]);
            if (!window.Ask($"Delete {(S(q?["title"]) is { Length: > 0 } t ? t : "this upload")} from VixCode?", $"{(keys.Length > 1 ? "Its links stop" : "Its link stops")} working. The files on this computer stay.", "Delete")) return false;
            foreach (var key in keys) try { await vixCode.Unlink(key); } catch (VixCodeException e) when (e.Status == 404) { /* it is gone already */ }
            return true;
        });
        Now("files", _ => { var root = LocalRoot(); choice = (root, ToUpload(root, true).Files.ConvertAll(f => f.Path)); return Choices(); });
        Now("exclude", q =>
        {
            if (choice is not { } c || c.Root != LocalRoot() || (S(q?["root"]) is { Length: > 0 } root && root != c.Root)) throw new CodeSecException("Another project was opened. Choose the files again.");
            var rel = S(q?["rel"]);
            leaveOut.Set(c.Root, rel != "" ? UploadRules.Toggled(leaveOut.Get(c.Root), rel, (bool?)q?["on"] ?? false) : q?["rules"] is JsonArray a ? a.Select(S) : S(q?["rules"]).Split('\n'));
            return Choices();
        });
        Now("uploadStop", _ => { uploading?.Cancel(); return null; });
        Later("upload", q => Upload(S(q?["rel"]), S(q?["task"]), (bool?)q?["keep"] ?? false));
        Later("download", q => DownloadUpload(S(q?["title"]), Many(q?["keys"]), (int?)q?["missing"] ?? 0));
        Later("scan", async q => await vixCode.Scan(Files.BaseName(S(q)).Last(200), await CodeToSend(S(q))));
        // CodeSec has the same rules as the site, so it is only asked about one that is newer.
        Later("rule", async q => { var text = Explain.Rule(S(q)); return Explain.Html(text.StartsWith("Unknown rule", StringComparison.Ordinal) ? await vixCode.Rule(S(q)) : text); });

        On("vixcode", async a =>
        {
            var what = vixCodeDoes.GetValueOrDefault(S(a[0])) ?? throw new CodeSecException("Unknown request.");
            if (settings.NoAi && !WithoutAi.Contains(S(a[0]))) throw new CodeSecException("AI is turned off in Settings.");
            return await what(a.ElementAtOrDefault(1));
        });
    }
}
