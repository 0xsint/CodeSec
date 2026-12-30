using System.Text.RegularExpressions;

namespace CodeSec.Core.Project;

public sealed record GitFile(string Path, string Status);
public sealed record GitBranch(string Name, bool Current);
public sealed class GitStatus
{
    public string? Branch { get; set; }
    public string? Upstream { get; set; }
    public int Ahead { get; set; }
    public int Behind { get; set; }
    public List<GitFile> Staged { get; } = [];
    public List<GitFile> Unstaged { get; } = [];
    public List<string> Untracked { get; } = [];
    public List<string> Conflicted { get; } = [];
    public List<GitBranch> Branches { get; set; } = [];
    public bool MergeInProgress { get; set; }
}

/// <summary>Git, as the user has it installed: signing in is what it does in a terminal.</summary>
public sealed partial class Git(Action<string, string> onLine)
{
    private Running? current;

    public static bool IsRepo(string root) => ProjectFiles.Exists(Path.Combine(root, ".git"));
    public static async Task<bool> Available() => (await Running.Start("git", ["--version"]).Done).Code == 0;
    public void Cancel() => current?.Stop();

    public async Task<Outcome> Run(string root, params IEnumerable<string> args)
    {
        var child = current = Running.Start("git", args, root, onLine);
        try { return await child.Done; } finally { if (current == child) current = null; }
    }
    /// <summary>As Run, but a failure is an error with git's own words.</summary>
    public async Task<Outcome> Must(string label, string root, params IEnumerable<string> args) => Check(label, await Run(root, args));
    private static Outcome Check(string label, Outcome r)
    {
        if (r.Code == 0) return r;
        var said = (r.Stderr != "" ? r.Stderr : r.Stdout).Trim();
        throw new CodeSecException(said == "" ? $"{label} failed." : said);
    }
    private static async Task<string> Ask(string root, params IEnumerable<string> args)
    {
        var r = await Running.Start("git", args, root).Done;
        return r.Code is 0 or 1 ? r.Stdout : throw new CodeSecException(r.Stderr.Trim()); // 1 says "none" for some commands
    }

    /// <summary>A new branch has nothing on the server that it belongs to, which the first push sets.</summary>
    public async Task<Outcome> Push(string root, string label = "Push")
    {
        var r = await Run(root, "push");
        if (r.Code != 0 && r.Stderr.Contains("has no upstream branch", StringComparison.OrdinalIgnoreCase)) r = await Run(root, "push", "--set-upstream", "origin", "HEAD");
        return Check(label, r);
    }

    public static async Task<GitStatus> Status(string root)
    {
        var (status, branches) = (Ask(root, "status", "--porcelain=v2", "--branch"), Ask(root, "for-each-ref", "refs/heads", "--format=%(refname:short)|%(HEAD)"));
        var s = Parse(await status);
        s.Branches = [.. (await branches).Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(l => l.Split('|')).Select(p => new GitBranch(p[0], p[1].Trim() == "*"))];
        s.MergeInProgress = File.Exists(Path.Combine(root, ".git", "MERGE_HEAD"));
        return s;
    }

    public static GitStatus Parse(string text)
    {
        var s = new GitStatus();
        foreach (var line in text.Split('\n').Select(l => l.TrimEnd('\r')).Where(l => l != ""))
        {
            string Path(int field) => line.Split(' ', field + 1)[field].Split('\t')[0];
            if (line.StartsWith("# branch.head ", StringComparison.Ordinal)) s.Branch = line[14..];
            else if (line.StartsWith("# branch.upstream ", StringComparison.Ordinal)) s.Upstream = line[18..];
            else if (line.StartsWith("# branch.ab ", StringComparison.Ordinal) && AheadBehind().Match(line) is { Success: true } m) (s.Ahead, s.Behind) = (int.Parse(m.Groups[1].Value), int.Parse(m.Groups[2].Value));
            else if (line[0] is '1' or '2')
            {
                var path = Path(line[0] == '1' ? 8 : 9);
                if (line[2] != '.') s.Staged.Add(new(path, line[2].ToString()));
                if (line[3] != '.') s.Unstaged.Add(new(path, line[3].ToString()));
            }
            else if (line[0] == 'u') s.Conflicted.Add(Path(10));
            else if (line[0] == '?') s.Untracked.Add(line[2..]);
        }
        return s;
    }
    [GeneratedRegex(@"\+(\d+) -(\d+)")] private static partial Regex AheadBehind();

    /// <summary>What can be cloned, from an address, "owner/repo" or a page on GitHub.</summary>
    public static (string Url, string? Branch) Normalize(string input)
    {
        var s = input.Trim();
        if (s == "") throw new CodeSecException("Enter a GitHub or git URL.");
        if (s[0] == '-') throw new CodeSecException($"\"{s}\" is not a recognizable GitHub or git URL."); // git would take it for an option
        if (Regex.IsMatch(s, @"\Agit@[\w.-]+:.+\.git\z") || Regex.IsMatch(s, @"\A[\w+.-]+://.+\.git\z")) return (s, null);
        if (Regex.IsMatch(s, @"\A[\w.-]+/[\w.-]+\z")) return ($"https://github.com/{s}.git", null);
        if (!Uri.TryCreate(s, UriKind.Absolute, out var u)) throw new CodeSecException($"\"{s}\" is not a recognizable GitHub or git URL.");
        if (u.Host != "github.com" && !u.Host.EndsWith(".github.com", StringComparison.Ordinal)) return (s.TrimEnd('/'), null);
        var parts = u.AbsolutePath.Trim('/').Split('/');
        if (parts.Length < 2) throw new CodeSecException("That GitHub URL does not name a repository.");
        var repo = parts[1].EndsWith(".git", StringComparison.Ordinal) ? parts[1][..^4] : parts[1];
        return ($"https://github.com/{parts[0]}/{repo}.git", parts.Length > 3 && parts[2] is "tree" or "blob" ? parts.ElementAtOrDefault(3) : null);
    }

    /* What stays off GitHub: .gitignore */
    private static (string Path, string Line) Own(string root, string rel)
    {
        var p = ProjectFiles.Slashes(rel.Trim()).Trim('/');
        if (p == "" || p.IndexOfAny(['\r', '\n']) >= 0 || Path.IsPathRooted(p) || p.Split('/').Contains("..")) throw new CodeSecException("Enter a file or folder of this project.");
        var full = Path.Combine(root, p);
        if (!ProjectFiles.Exists(full)) throw new CodeSecException($"{p} is not in this project.");
        return (p, $"/{Regex.Replace(p, @"[\\*?[\]]", @"\$0")}{(Directory.Exists(full) ? "/" : "")}");
    }
    private static string Ignore(string root) => File.Exists(Path.Combine(root, ".gitignore")) ? File.ReadAllText(Path.Combine(root, ".gitignore")) : "";
    private static void AddLine(string root, string line)
    {
        var text = Ignore(root);
        var eol = text.Contains("\r\n") ? "\r\n" : "\n";
        File.WriteAllText(Path.Combine(root, ".gitignore"), $"{text}{(text != "" && !text.EndsWith('\n') ? eol : "")}{line}{eol}");
    }
    private static void RemoveLine(string root, string line)
    {
        var text = Ignore(root);
        var kept = string.Concat(Regex.Split(text, @"(?<=\n)").Where(l => l.TrimEnd('\r', '\n') != line));
        if (kept != text) File.WriteAllText(Path.Combine(root, ".gitignore"), kept);
    }
    private static async Task<string?> IgnoredBy(string root, string path)
    {
        var m = Regex.Match(await Ask(root, "check-ignore", "-v", "--no-index", "--", path), @"\A(.*?):(\d+):(.*)\t");
        return m.Success && !m.Groups[3].Value.StartsWith('!') ? $"\"{m.Groups[3].Value}\" ({m.Groups[1].Value}, line {m.Groups[2].Value})" : null;
    }
    /// <summary>Keeps a file or folder out of commits from now on. Says whether it was in them before.</summary>
    public static async Task<bool> Exclude(string root, string rel)
    {
        var (p, line) = Own(root, rel);
        RemoveLine(root, "!" + line);
        if (await IgnoredBy(root, p) is null) AddLine(root, line);
        if (await Ask(root, "--literal-pathspecs", "ls-files", "-z", "--", p) == "") return false;
        await Ask(root, "--literal-pathspecs", "rm", "-r", "--cached", "--quiet", "-f", "--", p);
        return true;
    }
    public static async Task Include(string root, string rel)
    {
        var (p, line) = Own(root, rel);
        RemoveLine(root, line);
        if (await IgnoredBy(root, p) is not null) AddLine(root, "!" + line); // a wider rule such as *.log still fits
        if (await IgnoredBy(root, p) is { } rule) throw new CodeSecException($"{p} is still excluded by {rule}. Git cannot include something inside an excluded folder; include that folder or change the rule.");
    }
    public static async Task<string[]> Excluded(string root) => (await Ask(root, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory")).TrimEnd('\n').Split('\0', StringSplitOptions.RemoveEmptyEntries);
}
