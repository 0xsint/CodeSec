using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace CodeSec.Core.Project;

public sealed record Suggestion(string Text, string Label, string Kind, string? Detail, int From);
/// <summary>A command that the project defines: of npm, VS Code or make.</summary>
public sealed record ProjectTask(string Name, string Command, string From, [property: System.Text.Json.Serialization.JsonIgnore(Condition = System.Text.Json.Serialization.JsonIgnoreCondition.WhenWritingNull)] string? Cwd = null);

/// <summary>
/// Suggestions for the terminal: earlier commands, programs on the PATH, files, and the subcommands, branches and scripts of
/// common tools. Reads the disk only, never runs anything.
/// </summary>
public sealed class Completion(string? path = null)
{
    private const int Most = 50;
    private static readonly bool Windows = OperatingSystem.IsWindows();
    private static readonly string[] Builtins = (Windows
        ? "call cd chcp cls copy date del dir echo exit findstr for if md mkdir mklink move path popd pushd rd ren rmdir set start time tree type ver where"
        : "alias bg cd command echo eval exec exit export fg history jobs kill popd printf pushd pwd read set source test type ulimit umask unset wait").Split(' ');
    private static readonly HashSet<string> FoldersOnly = ["cd", "chdir", "pushd", "rd", "rmdir", "md", "mkdir", "tree"];
    private static readonly HashSet<string> TakesBranch = ["checkout", "switch", "merge", "rebase", "branch", "cherry-pick", "log", "diff", "reset", "push", "pull"];
    private static readonly Dictionary<string, string[]> Sub = new Dictionary<string, string>
    {
        ["git"] = "add bisect blame branch checkout cherry-pick clean clone commit config diff fetch grep init log merge mv pull push rebase reflog remote reset restore revert rm show stash status submodule switch tag worktree",
        ["npm"] = "audit ci exec init install link list outdated pack publish rebuild run start test uninstall update version view",
        ["yarn"] = "add build dev init install remove run start test upgrade why",
        ["pnpm"] = "add dev exec init install remove run start test update why",
        ["docker"] = "build compose cp exec images inspect logs network ps pull push restart rm rmi run start stop system tag volume",
        ["cargo"] = "add bench build check clean clippy doc fmt init install new publish remove run test tree update",
        ["go"] = "build clean doc env fmt generate get install mod run test tool version vet work",
        ["dotnet"] = "add build clean format new nuget pack publish restore run sln test tool watch",
        ["pip"] = "check download freeze install list show uninstall",
        ["gh"] = "api auth browse gist issue pr release repo run search workflow",
        ["winget"] = "install list search show source uninstall upgrade",
        ["flutter"] = "analyze build clean create devices doctor pub run test upgrade",
        ["dart"] = "analyze compile create fix format pub run test",
    }.ToDictionary(e => e.Key, e => e.Value.Split(' '));

    private string[]? programs;
    private DateTime readAt;

    private static FileSystemInfo[] List(string folder)
    {
        try { return new DirectoryInfo(folder).GetFileSystemInfos(); } catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException) { return []; }
    }
    private static bool IsFolder(FileSystemInfo f) => f.Attributes.HasFlag(FileAttributes.Directory);
    /// <summary>The nearest folder, at or above this one, that has something of this name.</summary>
    private static string? Up(string from, string name)
    {
        for (var d = new DirectoryInfo(from); d is not null; d = d.Parent) if (ProjectFiles.Exists(Path.Combine(d.FullName, name))) return d.FullName;
        return null;
    }

    public static List<string> Branches(string cwd)
    {
        if (Up(cwd, ".git") is not { } root) return [];
        var git = Path.Combine(root, ".git");
        var found = new SortedSet<string>(StringComparer.Ordinal);
        void Walk(string folder, string before) { foreach (var e in List(folder)) if (IsFolder(e)) Walk(e.FullName, $"{before}{e.Name}/"); else found.Add(before + e.Name); }
        try
        {
            if (File.Exists(git)) // a worktree or submodule
            {
                git = Path.GetFullPath(Path.Combine(root, File.ReadAllText(git).Swap(@"^gitdir:\s*", "", _ => "").TrimJs()));
                if (Path.Combine(git, "commondir") is var common && File.Exists(common)) git = Path.GetFullPath(Path.Combine(git, File.ReadAllText(common).TrimJs()));
            }
            Walk(Path.Combine(git, "refs", "heads"), "");
            if (Path.Combine(git, "packed-refs") is var packed && File.Exists(packed))
                foreach (Match m in JsRegex.Get(@" refs\/heads\/(.+)$", "gm").Matches(File.ReadAllText(packed))) found.Add(m.Groups[1].Value.TrimJs());
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException) { /* those that were found */ }
        return [.. found];
    }

    private static List<(string Name, string? Detail)> Scripts(string cwd)
    {
        try { return Up(cwd, "package.json") is { } d && JsonNode.Parse(File.ReadAllText(Path.Combine(d, "package.json")))?["scripts"] is JsonObject s ? [.. s.Select(x => (x.Key, (string?)x.Value))] : []; }
        catch (Exception e) when (e is IOException or JsonException or InvalidOperationException or UnauthorizedAccessException) { return []; }
    }

    private string[] Programs()
    {
        if (programs is not null && DateTime.UtcNow - readAt < TimeSpan.FromMinutes(1)) return programs;
        var names = new HashSet<string>();
        foreach (var folder in (path ?? Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator).Distinct().Where(Path.IsPathFullyQualified))
            foreach (var e in List(folder))
                if (!Windows) names.Add(e.Name); else if (e.Extension.ToLowerInvariant() is ".exe" or ".cmd" or ".bat" or ".com") names.Add(Path.GetFileNameWithoutExtension(e.Name));
        readAt = DateTime.UtcNow;
        return programs = [.. names.OrderBy(n => n.Length).ThenBy(n => n, StringComparer.OrdinalIgnoreCase)];
    }

    /// <summary>The words of the command that is being typed at the end of the text, and where the last one starts.</summary>
    private static (List<string> Before, string Word, int Start) Parse(string text)
    {
        var (parts, start, quoted, word) = (new List<string>(), -1, false, "");
        void End() { if (start >= 0) parts.Add(word); (start, word) = (-1, ""); }
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            if (c == '"') { quoted = !quoted; if (start < 0) start = i; }
            else if (!quoted && JsRegex.IsSpace(c)) End();
            else if (!quoted && c is '&' or '|' or '<' or '>' or '(' or ')')
            {
                End();
                if (c is not ('<' or '>')) parts = []; // a new command; after < or > comes a file
                else if (parts.Count == 0) parts.Add("");
            }
            else { if (start < 0) start = i; word += c; }
        }
        return start < 0 ? (parts, "", text.Length) : (parts, word, start);
    }

    private static IEnumerable<(string Text, string Label, string Kind)> Paths(string word, string cwd, bool foldersOnly)
    {
        var cut = word.LastIndexOfAny(['/', '\\']) + 1;
        var (head, leaf) = (word[..cut], word[cut..]);
        var separator = !Windows || (head.Contains('/') && !head.Contains('\\')) ? '/' : '\\';
        if (head.Length > 1 && head[0] is '/' or '\\' && head.ElementAtOrDefault(1) is '/' or '\\') return []; // a network share: looking there could hang, and signs in to it
        var from = !Windows && head.StartsWith("~/", StringComparison.Ordinal) ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), head[2..]) : head;
        string at;
        try { at = Path.GetFullPath(Path.Combine(cwd, from)); } catch (ArgumentException) { return []; }
        return List(at).Where(e => e.Name.StartsWith(leaf, StringComparison.OrdinalIgnoreCase) && (leaf != "" || !e.Name.StartsWith('.')) && (IsFolder(e) || !foldersOnly))
            .OrderBy(e => !IsFolder(e)).ThenBy(e => e.Name, StringComparer.OrdinalIgnoreCase).Select(e =>
            {
                var label = IsFolder(e) ? e.Name + separator : e.Name;
                var full = head + label;
                return (full.Has(@"[\s&()^,;=]") ? $"\"{full}\"" : full, label, IsFolder(e) ? "folder" : "file");
            });
    }

    /// <summary>An item replaces the line from its From to the cursor.</summary>
    public List<Suggestion> For(string line, int? cursor, string cwd, IReadOnlyList<string> history)
    {
        var at = Math.Clamp(cursor ?? line.Length, 0, line.Length);
        var text = line[..at];
        var items = new List<Suggestion>();
        if (text.TrimJs() == "") return items;
        var (before, word, start) = Parse(text);
        var seen = new HashSet<string>();
        void Add(int from, string what, string label, string kind, string? detail = null) { if (items.Count < Most && what != text[from..] && seen.Add($"{from}:{what.ToLowerInvariant()}")) items.Add(new(what, label, kind, detail, from)); }
        void Names(IEnumerable<string> list, string kind) { foreach (var n in list) if (n.StartsWith(word, StringComparison.OrdinalIgnoreCase)) Add(start, n, n, kind); }

        if (at == line.Length)
        {
            var whole = text.TrimStartJs();
            foreach (var h in history.Reverse().Distinct().Where(h => h.StartsWith(whole, StringComparison.OrdinalIgnoreCase)).Take(3)) Add(text.Length - whole.Length, h, h, "history");
        }
        if (before.Count == 0)
        {
            if (word == "") return items;
            if (!word.Contains('/') && !word.Contains('\\')) { Names(Builtins, "command"); Names(Programs(), "program"); }
            foreach (var p in Paths(word, cwd, false)) Add(start, p.Text, p.Label, p.Kind);
            return items;
        }
        var command = Files.BaseName(before[0]).Swap(@"\.(exe|cmd|bat)$", "i", _ => "").ToLowerInvariant();
        var sub = before.ElementAtOrDefault(1);
        if (command is "npm" or "pnpm" or "yarn" && ((before.Count == 2 && sub is "run" or "run-script") || (before.Count == 1 && command != "npm")))
            foreach (var (name, detail) in Scripts(cwd)) if (name.StartsWith(word, StringComparison.OrdinalIgnoreCase)) Add(start, name, name, "script", detail);
        var subs = Sub.GetValueOrDefault(command);
        if (before.Count == 1 && subs is not null) Names(subs, "subcommand");
        if (command == "git" && sub is not null && TakesBranch.Contains(sub)) Names(Branches(cwd), "branch");
        if (!word.StartsWith('-') && (word != "" || subs is null || before.Count > 1)) foreach (var p in Paths(word, cwd, FoldersOnly.Contains(command))) Add(start, p.Text, p.Label, p.Kind);
        return items;
    }

    /* ---------------- tasks a project defines ---------------- */
    private static readonly JsonDocumentOptions Loose = new() { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true }; // as VS Code writes it
    private static JsonNode? Read(string root, params string[] file) => JsonNode.Parse(File.ReadAllText(Path.Combine([root, .. file])).TrimStart('\uFEFF'), null, Loose);
    private static string Quoted(string a) => a.Has(@"^[\w@%+=:,./\\-]+$") ? a : Windows ? $"\"{a.Replace("\"", "\\\"")}\"" : $"'{a.Replace("'", @"'\''")}'";
    private static string? Text(JsonNode? n) => n is JsonValue v ? v.GetValueKind() == JsonValueKind.String ? (string)v! : v.ToJsonString() : null;

    private static IEnumerable<ProjectTask> OfNpm(string root)
    {
        bool Has(string f) => File.Exists(Path.Combine(root, f));
        var tool = Has("pnpm-lock.yaml") ? "pnpm" : Has("yarn.lock") ? "yarn" : Has("bun.lockb") || Has("bun.lock") ? "bun" : "npm";
        return (Read(root, "package.json")?["scripts"] as JsonObject ?? []).Where(s => s.Key.Has(@"^[\w@.:/-]+$")).Select(s => new ProjectTask(s.Key, $"{tool} run {s.Key}", "package.json"));
    }
    private static IEnumerable<ProjectTask> OfVsCode(string root)
    {
        var system = Windows ? "windows" : "linux";
        string Fill(string s) => s.Swap(@"\$\{(workspaceFolder|workspaceRoot)\}", "", _ => root);
        foreach (var task in (Read(root, ".vscode", "tasks.json")?["tasks"] as JsonArray ?? []).OfType<JsonObject>())
        {
            JsonNode? Of(string key) => (task[system] as JsonObject)?[key] ?? task[key];
            var (type, script) = (Text(Of("type")), Text(Of("script")));
            var name = new[] { Text(Of("label")), Text(Of("taskName")), script }.FirstOrDefault(n => !string.IsNullOrEmpty(n));
            var command = type == "npm" && !string.IsNullOrEmpty(script) ? $"npm run {script}" : Text(Of("command")) ?? "";
            if (name is null || command == "") continue;
            if (type == "process") command = Quoted(Fill(command));
            var args = (Of("args") as JsonArray ?? []).Select(a => a is JsonObject o ? o["value"] is JsonArray many ? string.Join(' ', many.Select(Text)) : Text(o["value"]) : Text(a)).Select(a => Quoted(Fill(a ?? "")));
            var own = Text((Of("options") as JsonObject)?["cwd"]);
            var cwd = !string.IsNullOrEmpty(own) ? Fill(own) : type == "npm" && Text(Of("path")) is { Length: > 0 } at ? at : null;
            var all = string.Join(' ', args.Prepend(Fill(command)));
            if ((all + cwd).Contains("${") || all.AsSpan().ContainsAny('\r', '\n')) continue; // needs VS Code to fill it in
            yield return new(name, all, "tasks.json", cwd);
        }
    }
    private static IEnumerable<ProjectTask> OfMake(string root)
    {
        var there = List(root).Select(f => f.Name).ToHashSet(); // not File.Exists, which takes any case on Windows
        if (new[] { "GNUmakefile", "makefile", "Makefile" }.FirstOrDefault(there.Contains) is not { } file) return [];
        return JsRegex.Get(@"^([A-Za-z0-9][\w.-]*)[ \t]*:(?![:=])", "gm").Matches(File.ReadAllText(Path.Combine(root, file))).Select(m => m.Groups[1].Value).Distinct().Take(50).Select(n => new ProjectTask(n, $"make {n}", file));
    }
    /// <summary>Only reads; a file that cannot be read has no tasks.</summary>
    public static List<ProjectTask> Tasks(string? root) => root is null ? [] : [.. new[] { OfNpm, OfVsCode, OfMake }.SelectMany(find =>
    {
        try { return find(root).ToList(); } catch (Exception e) when (e is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException) { return []; }
    })];
}
