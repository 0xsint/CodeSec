using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Remote;

/// <summary>
/// A folder here that is a copy of one on a server. For each file it remembers what both sides looked like when they last matched. That
/// is how a change on either side is noticed before it is overwritten.
/// </summary>
public sealed class Link(string root, string profileId, string remoteDir, Action<Link> save)
{
    public sealed record Mark(long Time, long Size);
    public sealed record Known(Mark R, Mark L);
    public string Root => root;
    public string ProfileId => profileId;
    public string RemoteDir => remoteDir;
    /// <summary>Whether saving uploads.</summary>
    public bool Auto { get; set; } = true;
    public System.Collections.Concurrent.ConcurrentDictionary<string, Known> Files { get; init; } = new(StringComparer.Ordinal);
    /// <summary>One transfer after another, so two quick saves cannot cross.</summary>
    internal SemaphoreSlim Turn { get; } = new(1);
    public void Save() => save(this);
}

/// <summary>The links that were made, one file each.</summary>
public sealed class Links(string folder)
{
    private sealed record Saved(string Root, string ProfileId, string RemoteDir, bool Auto, Dictionary<string, Link.Known> Files);
    private readonly Dictionary<string, Link?> loaded = [];

    private static string Key(string root) { var r = Path.GetFullPath(root); return Transfer.Caseless ? r.ToLowerInvariant() : r; }
    private string FileOf(string root) => Path.Combine(folder, $"{Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(Key(root))))[..24]}.json");
    private void Save(Link l) => ProjectFiles.Replace(FileOf(l.Root), JsonSerializer.Serialize(new Saved(l.Root, l.ProfileId, l.RemoteDir, l.Auto, new(l.Files)), Report.Line));

    public Link? Get(string root)
    {
        lock (loaded)
        {
            if (loaded.TryGetValue(Key(root), out var l)) return l;
            try
            {
                if (JsonSerializer.Deserialize<Saved>(File.ReadAllText(FileOf(root)), Report.Line) is { ProfileId.Length: > 0, RemoteDir.Length: > 0 } s) l = new(root, s.ProfileId, s.RemoteDir, Save) { Auto = s.Auto, Files = new(s.Files, StringComparer.Ordinal) };
            }
            catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException or ArgumentNullException) { /* this folder is not linked */ }
            return loaded[Key(root)] = l;
        }
    }
    /// <summary>Links a folder to one of a server. A link to the same place keeps what it knows.</summary>
    public Link Set(string root, string profileId, string remoteDir)
    {
        lock (loaded)
        {
            if (Get(root) is { } old && old.ProfileId == profileId && old.RemoteDir == remoteDir) return old;
            var link = new Link(root, profileId, remoteDir, Save);
            loaded[Key(root)] = link;
            link.Save();
            return link;
        }
    }
}

public sealed record Pulled(int Downloaded, List<string> Conflicts, List<string> Skipped);
/// <summary>Counts files, for the window.</summary>
public delegate void Progress(int done, int total);

/// <summary>Copies between this computer and a server.</summary>
public static class Transfer
{
    private const int MaxFile = 20 * 1024 * 1024; // larger files stay on the server
    private const int MaxEntries = 20000;         // a folder with more than this is not something to copy whole
    private static readonly string TooLarge = $"larger than {MaxFile / 1024 / 1024} MB";
    public static readonly bool Caseless = OperatingSystem.IsWindows() || OperatingSystem.IsMacOS();
    private sealed record Far(string Rel, RemoteStat Stat);

    private static Link.Mark Mark(RemoteStat st) => new(st.Mtime, st.Size);
    private static Link.Mark Mark(FileInfo f) => new(f.LastWriteTimeUtc.Ticks, f.Length);

    /// <summary>The folder that holds the local copy of one on a server.</summary>
    public static string FolderFor(string parent, string profileId, string remoteDir)
    {
        var hash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes($"{profileId}\n{remoteDir}")))[..8];
        var host = JsRegex.Get(@":\d+$", "").Replace(profileId[(profileId.LastIndexOf('@') + 1)..], "");
        var label = $"{host}-{(Place.Name(remoteDir) is { Length: > 0 } n ? n : "root")}";
        return Path.Combine(parent, $"{JsRegex.Get(@"[^\w.-]+", "g").Replace(label, "_").Slice(0, 60)}-{hash}");
    }

    private static async Task<T> InTurn<T>(Link link, Func<Task<T>> what) { await link.Turn.WaitAsync(); try { return await what(); } finally { link.Turn.Release(); } }
    private static FileInfo? Local(string root, string rel)
    {
        try { return new FileInfo(ProjectFiles.ResolveNew(root, rel)) is { Exists: true } f ? f : null; } catch (Exception e) when (e is IOException or CodeSecException or ArgumentException) { return null; }
    }

    /// <summary>Every file below a folder of the server that can be copied here, and why others cannot.</summary>
    private static async Task<(List<Far> Files, List<string> Skipped, bool Unreadable)> FilesOf(Place at, string folder, bool everything = false)
    {
        var (files, skipped, taken) = (new List<Far>(), new List<string>(), new HashSet<string>(Caseless ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal));
        var (seen, unreadable) = (0, false);
        List<string> level = [""];
        while (level.Count > 0)
        {
            var lists = await Place.Side(level, async rel =>
            {
                try { return (rel, entries: (List<RemoteEntry>?)await at.ReadFolder(Place.Join(folder, rel))); } catch (CodeSecException) when (rel != "" && at.Alive) { return (rel, null); }
            });
            level = [];
            foreach (var (rel, entries) in lists)
            {
                if (entries is null) { unreadable = true; skipped.Add($"{rel}/ (not readable)"); continue; }
                foreach (var e in entries)
                {
                    if (++seen > MaxEntries) throw new CodeSecException($"This folder holds more than {MaxEntries} entries. Open a folder further down.");
                    var child = rel == "" ? e.Name : $"{rel}/{e.Name}";
                    if (!everything && Files.Skip.Contains(e.Name)) skipped.Add($"{child}/ (dependency or build folder)");
                    else if (!Place.SafeName(e.Name)) skipped.Add($"{child} (its name is not possible on this computer)");
                    else if (e.Type == "link") skipped.Add($"{child} (link)");
                    else if (e.Type == "other") skipped.Add($"{child} (not a regular file)");
                    else if (!taken.Add(child)) skipped.Add($"{child} (another name differs only in upper and lower case)");
                    else if (e.Type == "dir") level.Add(child);
                    else if (!everything && e.Size > MaxFile) skipped.Add($"{child} ({TooLarge})");
                    else files.Add(new(child, new(e.Type, e.Size, e.Mtime)));
                }
            }
        }
        return (files, skipped, unreadable);
    }

    private static async Task Bring(Place at, Link link, Far f)
    {
        var bytes = await at.Read(Place.Join(link.RemoteDir, f.Rel));
        var full = ProjectFiles.ResolveNew(link.Root, f.Rel);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);
        await File.WriteAllBytesAsync(full, bytes);
        link.Files[f.Rel] = new(Mark(f.Stat), Mark(new FileInfo(full)));
    }

    /* ---------------- plain transfers, without a link ---------------- */

    /// <summary>Copies a file or folder of the server into a folder here, under a new name when that one is taken.</summary>
    public static async Task<(string Target, int Files, List<string> Skipped)> Download(Place at, string path, string into, Progress progress)
    {
        var name = Place.Name(path);
        if (!Place.SafeName(name)) throw new CodeSecException($"\"{name}\" cannot be a name on this computer.");
        var target = Path.Combine(into, ProjectFiles.Unique(into, name));
        var st = await at.Stat(path) ?? throw new CodeSecException($"Not found on the server: {path}");
        if (st.Type != "dir") { await at.Download(path, target); return (target, 1, []); }
        var (files, skipped, _) = await FilesOf(at, path, true);
        Directory.CreateDirectory(target);
        var done = 0;
        await Place.Side(files, async f =>
        {
            var full = Path.Combine(target, f.Rel);
            Directory.CreateDirectory(Path.GetDirectoryName(full)!);
            await at.Download(Place.Join(path, f.Rel), full);
            progress(Interlocked.Increment(ref done), files.Count);
        });
        return (target, done, skipped);
    }

    /// <summary>Copies files and folders of this computer to the server. The caller has asked about names already there.</summary>
    public static async Task<(int Files, List<string> Skipped)> Upload(Place at, IEnumerable<string> paths, string folder, Progress progress)
    {
        var (files, folders, skipped) = (new List<(string Full, string Rel)>(), new List<string>(), new List<string>());
        void Add(FileSystemInfo f, string rel)
        {
            if (f.LinkTarget is not null) skipped.Add(rel);
            else if (f is DirectoryInfo d) { folders.Add(rel); foreach (var e in d.EnumerateFileSystemInfos()) Add(e, $"{rel}/{e.Name}"); }
            else files.Add((f.FullName, rel));
        }
        foreach (var p in paths) Add(Directory.Exists(p) ? new DirectoryInfo(p) : new FileInfo(p), Path.GetFileName(p.TrimEnd('/', '\\')));
        foreach (var rel in folders) await at.MakeFolders(Place.Join(folder, rel));
        var done = 0;
        await Place.Side(files, async f => { await at.Upload(f.Full, Place.Join(folder, f.Rel)); progress(Interlocked.Increment(ref done), files.Count); });
        return (done, skipped);
    }

    /* ---------------- linked folders ---------------- */
    private enum What { Get, Keep, Conflict }

    /// <summary>What to do with one file of the server. In a conflict both changed, and the one here is kept.</summary>
    private static What Decide(Link link, Far f, IReadOnlySet<string> editing)
    {
        if (Local(link.Root, f.Rel) is not { } here) return What.Get;
        if (!link.Files.TryGetValue(f.Rel, out var known)) return What.Conflict;
        if (Mark(f.Stat) == known.R) return What.Keep;
        return Mark(here) == known.L && !editing.Contains(f.Rel) ? What.Get : What.Conflict;
    }

    /// <summary>
    /// Brings the local copy up to date without overwriting what was changed here. `editing`: files with unsaved edits. `confirm` is asked
    /// with the number of files and bytes before a download starts; the result is null when it says no.
    /// </summary>
    public static Task<Pulled?> Pull(Place at, Link link, IReadOnlySet<string> editing, Func<int, long, bool> confirm, Progress progress) => InTurn(link, async () =>
    {
        var (files, skipped, unreadable) = await FilesOf(at, link.RemoteDir);
        Directory.CreateDirectory(link.Root);
        var todo = files.ToLookup(f => Decide(link, f, editing));
        var get = todo[What.Get].ToList();
        if (!confirm(get.Count, get.Sum(f => f.Stat.Size))) return null;
        var done = 0;
        try
        {
            await Place.Side(get, async f =>
            {
                try { await Bring(at, link, f); }
                catch (Exception e) when (at.Alive && e is CodeSecException or IOException or UnauthorizedAccessException) { lock (skipped) skipped.Add($"{f.Rel} ({e.Message})"); }
                progress(Interlocked.Increment(ref done), get.Count);
            });
            // A file deleted on the server goes here too, unless it was changed here.
            if (!unreadable)
            {
                var there = files.Select(f => f.Rel).Concat(skipped.Select(s => JsRegex.Get(@" \([^)]*\)$", "").Replace(s, ""))).ToHashSet(StringComparer.Ordinal);
                foreach (var (rel, known) in link.Files)
                {
                    if (there.Contains(rel)) continue;
                    var here = Local(link.Root, rel);
                    if (here is not null && (Mark(here) != known.L || editing.Contains(rel))) continue;
                    if (await at.Stat(Place.Join(link.RemoteDir, rel)) is not null) continue;
                    if (here is not null) File.Delete(ProjectFiles.Resolve(link.Root, rel));
                    link.Files.TryRemove(rel, out _);
                }
            }
        }
        finally { link.Save(); }
        return (Pulled?)new(done, [.. todo[What.Conflict].Select(f => f.Rel)], skipped);
    });

    /// <summary>Brings one file, under the same rules. True for a conflict.</summary>
    public static Task<bool> PullFile(Place at, Link link, string rel, IReadOnlySet<string> editing) => InTurn(link, async () =>
    {
        if (!rel.Split('/').All(p => Place.SafeName(p))) throw new CodeSecException("This file's name is not possible on this computer.");
        var st = await at.Stat(Place.Join(link.RemoteDir, rel)) ?? throw new CodeSecException("That file is no longer on the server.");
        if (st.Type != "file") throw new CodeSecException("That is not a regular file.");
        if (st.Size > MaxFile) throw new CodeSecException($"That file is {TooLarge}.");
        Directory.CreateDirectory(link.Root);
        var what = Decide(link, new(rel, st), editing);
        if (what == What.Get) { await Bring(at, link, new(rel, st)); link.Save(); }
        return what == What.Conflict;
    });

    /// <summary>Files here that differ from what was last transferred. With no link, all of them.</summary>
    public static (List<string> Changed, List<string> Skipped) Changes(string root, Link? link)
    {
        var (changed, skipped) = (new List<string>(), new List<string>());
        void Walk(DirectoryInfo folder, string rel)
        {
            foreach (var e in folder.EnumerateFileSystemInfos().OrderBy(e => e.Name, StringComparer.Ordinal))
            {
                var child = rel == "" ? e.Name : $"{rel}/{e.Name}";
                if (Files.Skip.Contains(e.Name)) { skipped.Add($"{child}/"); continue; }
                if (e.LinkTarget is not null) continue;
                if (e is DirectoryInfo d) { Walk(d, child); continue; }
                var f = (FileInfo)e;
                if (link is not null && link.Files.TryGetValue(child, out var known) && Mark(f) == known.L) continue;
                (f.Length > MaxFile ? skipped : changed).Add(child);
            }
        }
        Walk(new(root), "");
        return (changed, skipped);
    }

    public enum Sent { Uploaded, Same, Conflict }
    /// <summary>Uploads one file. When the server's is not the one last seen here, it is left alone, unless `force` is set.</summary>
    public static Task<Sent> Push(Place at, Link link, string rel, bool force = false) => InTurn(link, async () =>
    {
        var clean = Place.Normal(ProjectFiles.Slashes(rel));
        var full = ProjectFiles.Resolve(link.Root, clean);
        var here = Mark(new FileInfo(full));
        if (here.Size > MaxFile) throw new CodeSecException($"{clean} is {TooLarge}.");
        var bytes = await File.ReadAllBytesAsync(full);
        var target = Place.Join(link.RemoteDir, clean);
        var there = await at.Stat(target);
        if (there is { Type: not "file" }) throw new CodeSecException($"On the server, {target} is not a regular file.");
        if (there is not null && !force && !(link.Files.TryGetValue(clean, out var known) && Mark(there) == known.R))
        {
            if (there.Size != bytes.Length || !(await at.Read(target)).SequenceEqual(bytes)) return Sent.Conflict;
            link.Files[clean] = new(Mark(there), here);
            link.Save();
            return Sent.Same;
        }
        if (there is null) await at.MakeFolders(Place.Parent(target));
        link.Files[clean] = new(Mark(await at.Write(target, bytes)), here);
        link.Save();
        return Sent.Uploaded;
    });
}
