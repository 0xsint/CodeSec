using System.Text;
using System.Text.RegularExpressions;
using CodeSec.Core.Engine;

namespace CodeSec.Core;

/// <summary>Access to the files of a project.</summary>
public static class Files
{
    public static readonly HashSet<string> Skip = ["node_modules", "vendor", "dist", "build", "out", ".git", ".venv", "venv", "__pycache__"];
    public static readonly HashSet<string> Manifests = ["package.json", "composer.json", "requirements.txt", "go.mod", "Cargo.toml", "Gemfile"];
    public const long MaxBytes = 2 * 1024 * 1024;

    public static string BaseName(string path) => path[(path.LastIndexOfAny(['/', '\\']) + 1)..];
    /// <summary>The extension with its dot, or "". A name such as ".env" has none.</summary>
    public static string Extension(string path) { var name = BaseName(path); var dot = name.LastIndexOf('.'); return dot > 0 ? name[dot..] : ""; }
    /// <summary>The text of a file, exactly: a byte order mark stays, as offsets count from it.</summary>
    public static string Read(string full) => Encoding.UTF8.GetString(File.ReadAllBytes(full));

    public static bool Wanted(string path) => (Scanner.LanguageFor(path) is not null || Manifests.Contains(BaseName(path))) && !path.EndsWith(".min.js", StringComparison.Ordinal);

    /// <summary>Matches paths, relative to the project and with forward slashes, against globs such as **/dist/**.</summary>
    public static Func<string, bool> Excluder(IEnumerable<string> globs)
    {
        var all = globs.Select(Glob).ToList();
        return rel => all.Any(r => r.IsMatch(rel));
    }

    public static Regex Glob(string g) => new($@"\A{Regex.Escape(g).Replace(@"\*\*", "[^\n\r]*").Replace(@"\*", "[^/]*").Replace(@"\?", "[^/]")}\z", RegexOptions.CultureInvariant);

    /// <summary>The source files under a folder, without those of dependencies, links and what is excluded.</summary>
    public static IEnumerable<string> Walk(string target, string root, Func<string, bool> excluded, Func<string, bool>? also = null)
    {
        FileAttributes kind;
        try { kind = File.GetAttributes(target); } catch (IOException) { yield break; } catch (UnauthorizedAccessException) { yield break; }
        if (kind.HasFlag(FileAttributes.ReparsePoint) && new FileInfo(target).LinkTarget is not null) yield break;
        if (!kind.HasFlag(FileAttributes.Directory))
        {
            if ((Wanted(target) || also?.Invoke(target) == true) && new FileInfo(target).Length <= MaxBytes) yield return target;
            yield break;
        }
        string[] names;
        try { names = [.. Directory.EnumerateFileSystemEntries(target).Select(BaseName).Order(StringComparer.Ordinal)]; } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { yield break; }
        foreach (var name in names)
        {
            var full = Path.Combine(target, name);
            if (Skip.Contains(name) || excluded(Path.GetRelativePath(root, full).Replace('\\', '/'))) continue;
            foreach (var file in Walk(full, root, excluded, also)) yield return file;
        }
    }
}
