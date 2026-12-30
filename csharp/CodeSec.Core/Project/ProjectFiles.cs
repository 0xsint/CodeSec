using System.Text;
using System.Text.Json.Serialization;
using CodeSec.Core.Engine;

namespace CodeSec.Core.Project;

/// <summary>A problem that is told to the user as it is.</summary>
public class CodeSecException(string message) : Exception(message);

public sealed record TreeNode(string Name, string Path, string Type, [property: JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] List<TreeNode>? Children = null);

/// <summary>Changes to the files of a project. Nothing here leaves its folder, not even through a link.</summary>
public static class ProjectFiles
{
    private const string Outside = "That path is outside the open project.";
    private static readonly StringComparison Same = OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal;

    /// <summary>The path with every link in it followed. It has to exist.</summary>
    public static string Real(string path, int depth = 0)
    {
        if (depth > 40) throw new IOException($"Too many links: {path}");
        var full = Path.GetFullPath(path);
        var at = Path.GetPathRoot(full)!;
        foreach (var part in full[at.Length..].Split(Path.DirectorySeparatorChar, StringSplitOptions.RemoveEmptyEntries))
        {
            at = Path.Combine(at, part);
            FileSystemInfo info = Directory.Exists(at) ? new DirectoryInfo(at) : new FileInfo(at);
            if (info.LinkTarget is not null) at = Real(info.ResolveLinkTarget(false)!.FullName, depth + 1);
            else if (!info.Exists) throw new FileNotFoundException($"{path} does not exist.");
        }
        return at;
    }

    private static bool Within(string root, string full)
    {
        var back = Path.GetRelativePath(root, full);
        return back != "." && !back.StartsWith("..", StringComparison.Ordinal) && !Path.IsPathRooted(back);
    }
    public static string Slashes(string path) => path.Replace('\\', '/');
    public static bool Exists(string full) => File.Exists(full) || Directory.Exists(full) || new FileInfo(full).LinkTarget is not null;

    /// <summary>The full path of something that exists in the project.</summary>
    public static string Resolve(string root, string rel)
    {
        var full = Real(Path.Combine(root, rel));
        return Within(Real(root), full) ? full : throw new CodeSecException("That file is outside the open project.");
    }

    /// <summary>The full path of something that is about to be made. The folders above it that exist must not lead out of the project.</summary>
    public static string ResolveNew(string root, string rel)
    {
        var top = Real(root);
        if (string.IsNullOrWhiteSpace(rel) || Path.IsPathRooted(rel)) throw new CodeSecException(Outside);
        var full = Path.GetFullPath(Path.Combine(top, rel));
        if (!Within(top, full)) throw new CodeSecException(Outside);
        var there = full;
        while (!Exists(there)) there = Path.GetDirectoryName(there)!;
        var real = Real(there);
        if (!real.Equals(top, Same) && !Within(top, real)) throw new CodeSecException(Outside);
        return full;
    }

    public static void CreateFile(string root, string rel)
    {
        var full = ResolveNew(root, rel);
        if (Exists(full)) throw new CodeSecException("A file already exists at that path.");
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        File.WriteAllBytes(full, []);
    }
    public static void CreateFolder(string root, string rel) => Directory.CreateDirectory(ResolveNew(root, rel));
    public static void Write(string root, string rel, string text) => File.WriteAllText(Resolve(root, rel), text, new UTF8Encoding(false));

    /// <summary>A name that is still free: "a (2).txt" if there is an a.txt.</summary>
    public static string Unique(string root, string rel)
    {
        if (!Exists(Path.Combine(root, rel))) return rel;
        var folder = Slashes(Path.GetDirectoryName(rel) ?? "");
        var ext = Files.Extension(rel);
        var stem = Files.BaseName(rel)[..^ext.Length];
        for (var n = 2; ; n++)
        {
            var name = $"{(folder == "" ? "" : folder + "/")}{stem} ({n}){ext}";
            if (!Exists(Path.Combine(root, name))) return name;
        }
    }

    private static (string From, string To) Pair(string root, string from, string to, string what)
    {
        var (a, b) = (Resolve(root, from), ResolveNew(root, to));
        if (Exists(b) && !a.Equals(b, Same)) throw new CodeSecException("A file or folder already exists at that path.");
        if ((b + Path.DirectorySeparatorChar).StartsWith(a + Path.DirectorySeparatorChar, StringComparison.Ordinal)) throw new CodeSecException($"Cannot {what} a folder into itself or one of its own subfolders.");
        Directory.CreateDirectory(Path.GetDirectoryName(b)!);
        return (a, b);
    }
    public static void Move(string root, string from, string to)
    {
        var (a, b) = Pair(root, from, to, "move");
        if (Directory.Exists(a)) Directory.Move(a, b); else File.Move(a, b);
    }
    public static void Copy(string root, string from, string to)
    {
        var (a, b) = Pair(root, from, to, "copy");
        CopyAll(a, b);
    }
    private static void CopyAll(string from, string to)
    {
        if (!Directory.Exists(from)) { File.Copy(from, to); return; }
        Directory.CreateDirectory(to);
        foreach (var entry in new DirectoryInfo(from).EnumerateFileSystemInfos())
        {
            var target = Path.Combine(to, entry.Name);
            if (entry.LinkTarget is not { } link) CopyAll(entry.FullName, target);
            else if (entry is DirectoryInfo) Directory.CreateSymbolicLink(target, link);
            else File.CreateSymbolicLink(target, link);
        }
    }
    /// <summary>For good: there is no way back.</summary>
    public static void Delete(string root, string rel)
    {
        var full = Resolve(root, rel);
        if (Directory.Exists(full)) Directory.Delete(full, true); else File.Delete(full);
    }

    /// <summary>The text of a file for the editor. Saving a binary file as text would destroy it.</summary>
    public static string ReadText(string full)
    {
        if (new FileInfo(full).Length > Files.MaxBytes) throw new CodeSecException("File is too large to show.");
        var text = Files.Read(full);
        return text.Contains('\0') ? throw new CodeSecException($"{Path.GetFileName(full)} is not a text file.") : text;
    }

    private static string ReadExactly(string full)
    {
        var bytes = File.ReadAllBytes(full);
        var text = Encoding.UTF8.GetString(bytes);
        return Encoding.UTF8.GetBytes(text).AsSpan().SequenceEqual(bytes) ? text : throw new CodeSecException("This file is not UTF-8, so CodeSec will not rewrite it.");
    }
    private static void WriteExactly(string full, string text) => File.WriteAllBytes(full, Encoding.UTF8.GetBytes(text));
    private static CodeSecException Changed() => new("The file has changed since the scan. Rescan and try again.");

    /// <summary>Applies the automatic correction of one finding, after checking that it is still there.</summary>
    public static void ApplyFix(string root, string rel, string ruleId, int line, int col, IReadOnlyCollection<string> disabled, string? minSeverity)
    {
        var full = Resolve(root, rel);
        var text = ReadExactly(full);
        var found = Scanner.Scan(text, full, disabled, minSeverity).Find(f => f.RuleId == ruleId && f.Line == line && f.Col == col);
        if (found?.Edits is not { } edits) throw Changed();
        foreach (var e in edits.OrderByDescending(e => e.Start)) text = string.Concat(text.AsSpan(0, e.Start), e.Text, text.AsSpan(e.End));
        WriteExactly(full, text);
    }

    /// <summary>The line that goes above another to have a rule ignored there.</summary>
    public static string IgnoreNote(string line, string ruleId, string? language)
    {
        var note = $"codeprotection-ignore-next-line {ruleId}";
        return line[..(line.Length - line.TrimStart().Length)] + language switch { "python" => $"# {note}", "c" => $"/* {note} */", _ => $"// {note}" };
    }
    public static void Suppress(string root, string rel, string ruleId, int line)
    {
        var full = Resolve(root, rel);
        var text = ReadExactly(full);
        var lines = text.Split('\n').Select(l => l.TrimEnd('\r')).ToList();
        if (line < 0 || line >= lines.Count) throw Changed();
        lines.Insert(line, IgnoreNote(lines[line], ruleId, Scanner.LanguageFor(rel)));
        WriteExactly(full, string.Join(text.Contains("\r\n") ? "\r\n" : "\n", lines));
    }

    /// <summary>What the editor offers for the text it shows, saved or not.</summary>
    public static IEnumerable<object> FixesFor(string rel, string text, IReadOnlyCollection<string> disabled, string? minSeverity)
    {
        if (!Files.Wanted(rel) || text.Length > Files.MaxBytes) return [];
        var lines = text.Split('\n').Select(l => l.TrimEnd('\r')).ToArray();
        return Scanner.Scan(text, rel, disabled, minSeverity).Select(f => (object)new
        {
            f.RuleId, f.Title, f.Line, f.Col, f.EndLine, f.Edits, f.EditTitle, Ignore = f.CanSuppress ? IgnoreNote(lines[f.Line], f.RuleId, Scanner.LanguageFor(rel)) : null,
        });
    }

    /// <summary>All entries that are not excluded, folders first.</summary>
    public static TreeNode Tree(string root, Func<string, bool> excluded, int cap = 5000)
    {
        var count = 0;
        TreeNode Folder(string full, string rel)
        {
            List<TreeNode> folders = [], files = [];
            var node = new TreeNode(Files.BaseName(full.TrimEnd('/', '\\')), rel, "dir", folders);
            List<FileSystemInfo> entries;
            try { entries = [.. new DirectoryInfo(full).EnumerateFileSystemInfos().OrderBy(e => e.Name, StringComparer.OrdinalIgnoreCase)]; } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return node; }
            foreach (var e in entries)
            {
                var path = rel == "" ? e.Name : $"{rel}/{e.Name}";
                if (Files.Skip.Contains(e.Name) || count >= cap || excluded(path)) continue;
                if (e is DirectoryInfo && e.LinkTarget is null) folders.Add(Folder(e.FullName, path));
                else { count++; files.Add(new(e.Name, path, "file")); }
            }
            folders.AddRange(files);
            return node;
        }
        return Folder(root, "");
    }

    /// <summary>Writes a file whole or not at all. Windows refuses for a moment while a virus scanner has the old one open.</summary>
    public static void Replace(string file, string text)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        var temp = $"{file}.{Environment.ProcessId}.tmp"; // another window may be writing it too
        File.WriteAllText(temp, text, new UTF8Encoding(false));
        for (var i = 0; ; i++)
        {
            try { File.Move(temp, file, true); return; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException && i < 6) { Thread.Sleep(5 << i); }
        }
    }
}
