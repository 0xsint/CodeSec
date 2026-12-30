using System.Text;
using CodeSec.Core.Project;

namespace CodeSec.Core.Remote;

/// <summary>What is at a path of a server. Type: file, dir, link or other. Mtime: seconds.</summary>
public sealed record RemoteStat(string Type, long Size, long Mtime);
public sealed record RemoteEntry(string Name, string Type, long Size, long Mtime, bool Link = false);
public sealed record Listing(string Dir, List<RemoteEntry> Entries);
public sealed class NotThereException(string what) : CodeSecException(what);

/// <summary>A program that runs over there.</summary>
public sealed class RemoteProcess(Stream input, Stream output, Stream error, Task<int> done, Action kill)
{
    public Stream In => input;
    public Stream Out => output;
    public Stream Err => error;
    /// <summary>Its exit code. It never fails: a lost connection gives 1.</summary>
    public Task<int> Done => done;
    public void Kill() => kill();
}

/// <summary>A terminal over there.</summary>
public interface IRemoteShell
{
    void Write(string data);
    void Resize(int cols, int rows);
    /// <summary>Quietly: nothing is told about it afterwards.</summary>
    void End();
}

/// <summary>A place with files that the "Remote" window can show: a server, a container, WSL, or a folder that Windows reaches by itself.</summary>
public abstract class Place(string id) : IDisposable
{
    public const int AtOnce = 6; // files transferred side by side

    public string Id => id;
    /// <summary>A folder of this computer, as far as programs can tell.</summary>
    public virtual bool Direct => false;
    /// <summary>A container or WSL.</summary>
    public virtual bool Container => false;
    /// <summary>Whether the connection still stands.</summary>
    public virtual bool Alive => true;

    public abstract Task<string> RealPath(string path);
    /// <summary>What is there, with links followed; null when nothing is.</summary>
    public abstract Task<RemoteStat?> Stat(string path);
    /// <summary>The entries of a folder, with links as such.</summary>
    public abstract Task<List<RemoteEntry>> ReadFolder(string path);
    public abstract Task<byte[]> Read(string path);
    protected abstract Task Put(string path, byte[] bytes);
    public abstract Task MakeFolder(string path);
    public abstract Task RemoveFolder(string path);
    public abstract Task Remove(string path);
    public abstract Task Rename(string from, string to);
    public abstract Task Download(string path, string local);
    public abstract Task Upload(string local, string path);

    private static CodeSecException NoPrograms() => new("Programs cannot be run there.");
    public virtual Task<Outcome> Exec(string command) => throw NoPrograms();
    public virtual Task<RemoteProcess> Start(string command) => throw NoPrograms();
    public virtual Task<IRemoteShell> Shell(int cols, int rows, string? command, Action<string> onData, Action<int> onExit) => throw NoPrograms();
    /// <summary>A connection to a port that only that machine itself can reach.</summary>
    /// <param name="bin">CodeSec's command over there.</param>
    /// <param name="six">It only listens on the loopback address of IPv6, as some servers for "localhost" do.</param>
    public virtual Task<(Stream In, Stream Out)> Tunnel(int port, string bin, bool six = false) => throw NoPrograms();
    public abstract void Dispose();

    /// <summary>An argument for a shell over there.</summary>
    public static string Quote(string s) => $"'{s.Replace("'", "'\\''")}'";
    /// <summary>In a login shell, so that programs set up in the user's profile are found.</summary>
    public static string Login(string script) => $"sh -lc {Quote(script)}";
    public static string Plain(string script) => $"sh -c {Quote(script)}";

    public static string Join(params string[] parts) => Normal(string.Join('/', parts.Where(p => p != "")));
    /// <summary>The path without "." and "..".</summary>
    public static string Normal(string path)
    {
        var (all, root) = (new List<string>(), path.StartsWith('/'));
        foreach (var part in path.Split('/'))
        {
            if (part is "" or ".") continue;
            if (part != "..") all.Add(part); else if (all.Count > 0 && all[^1] != "..") all.RemoveAt(all.Count - 1); else if (!root) all.Add(part);
        }
        return (root ? "/" : "") + string.Join('/', all) is { Length: > 0 } made ? made : root ? "/" : ".";
    }
    public static string Parent(string path) => path.TrimEnd('/').LastIndexOf('/') is var at && at < 0 ? "." : at == 0 ? "/" : path[..at];
    public static string Name(string path) => path.TrimEnd('/').Split('/')[^1];
    /// <summary>Whether `path` is in the folder.</summary>
    public static bool Below(string folder, string path) => path.StartsWith(folder == "/" ? "/" : $"{folder}/", StringComparison.Ordinal);

    /// <summary>The folder's absolute path and entries, folders first.</summary>
    public async Task<Listing> List(string folder)
    {
        var full = await RealPath(folder == "" ? "." : folder);
        var entries = await Side(await ReadFolder(full), async e =>
        {
            if (e.Type != "link") return e;
            RemoteStat? to = null;
            try { to = await Stat(Join(full, e.Name)); } catch (CodeSecException) { /* it leads nowhere */ }
            return to is null ? e with { Type = "other", Link = true } : new(e.Name, to.Type, to.Size, to.Mtime, true);
        });
        return new(full, [.. entries.OrderBy(e => e.Type != "dir").ThenBy(e => e.Name, StringComparer.OrdinalIgnoreCase).ThenBy(e => e.Name, StringComparer.Ordinal)]);
    }

    public async Task MakeFolders(string folder)
    {
        if (await Stat(folder) is { } there) { if (there.Type == "dir") return; throw new CodeSecException($"On the server, {folder} is a file, not a folder."); }
        await MakeFolders(Parent(folder));
        try { await MakeFolder(folder); } catch (CodeSecException) { if ((await Stat(folder))?.Type != "dir") throw; } // another transfer may have made it meanwhile
    }

    /// <summary>Writes a file in place, which keeps the owner and permissions it has.</summary>
    public async Task<RemoteStat> Write(string path, byte[] bytes)
    {
        await Put(path, bytes);
        return await Stat(path) is { } st && st.Size == bytes.Length ? st : throw new CodeSecException($"The upload of {path} is incomplete. Save or upload it again.");
    }

    /// <summary>Does something with each item, a few at a time; the first problem ends it.</summary>
    public static async Task<T2[]> Side<T1, T2>(IReadOnlyList<T1> items, Func<T1, Task<T2>> what)
    {
        var results = new T2[items.Count];
        await Parallel.ForEachAsync(Enumerable.Range(0, items.Count), new ParallelOptions { MaxDegreeOfParallelism = AtOnce }, async (i, _) => results[i] = await what(items[i]));
        return results;
    }
    public static Task Side<T>(IReadOnlyList<T> items, Func<T, Task> what) => Side(items, async i => { await what(i); return 0; });

    /// <summary>Whether a name from a server can be a file name here. A server could otherwise steer a download out of its folder.</summary>
    public static bool SafeName(string name, bool? windows = null)
    {
        if (name is "" or "." or ".." || name.Contains('/') || name.Contains('\0')) return false;
        if (!(windows ?? OperatingSystem.IsWindows())) return true;
        return !name.Any(c => c < ' ' || "\\:*?\"<>|".Contains(c)) && name[^1] is not ('.' or ' ') && !JsRegex.Get(@"^(con|prn|aux|nul|com\d|lpt\d)(\.|$)", "i").IsMatch(name);
    }

    /// <summary>Text that arrives in pieces, which can end in the middle of a letter.</summary>
    internal static async Task Follow(Stream from, Action<string> say)
    {
        var (buffer, text, utf8) = (new byte[16384], new char[16384], new UTF8Encoding(false).GetDecoder());
        try { while (await from.ReadAsync(buffer) is > 0 and var n) if (utf8.GetChars(buffer, 0, n, text, 0) is > 0 and var c) say(new(text, 0, c)); }
        catch (Exception e) when (e is IOException or ObjectDisposedException or OperationCanceledException or InvalidOperationException or Renci.SshNet.Common.SshException) { /* it was closed */ }
    }
}

/// <summary>A folder Windows can reach by itself: a network share, Google Drive, or the transfer folder of a Remote Desktop session.</summary>
public sealed class FolderPlace(string folder, string id) : Place(id)
{
    public override bool Direct => true;

    /// <summary>The path on this computer of one like "/src/a.js" below the folder.</summary>
    public string At(string path)
    {
        var parts = Normal($"/{path}").Split('/', StringSplitOptions.RemoveEmptyEntries);
        foreach (var part in parts) if (!SafeName(part)) throw new CodeSecException($"\"{part}\" is not a possible name.");
        return Path.Combine([folder, .. parts]);
    }
    private static async Task<T> Try<T>(string path, Func<T> what)
    {
        try { return await Task.Run(what); }
        catch (Exception e) when (e is FileNotFoundException or DirectoryNotFoundException) { throw new NotThereException($"Not found: {path}"); }
        catch (UnauthorizedAccessException) { throw new CodeSecException($"Windows was refused access: {path}"); }
        catch (IOException e) when ((e.HResult & 0xffff) == 32) { throw new CodeSecException($"In use by another program: {path}"); }
        catch (IOException e) { throw new CodeSecException(e.Message); }
    }
    private static Task Try(string path, Action what) => Try(path, () => { what(); return 0; });
    private static long Seconds(DateTime t) => new DateTimeOffset(t).ToUnixTimeSeconds();
    private static RemoteEntry Of(FileSystemInfo f)
    {
        var type = f.LinkTarget is not null ? "link" : f is DirectoryInfo ? "dir" : "file";
        // Files in use, such as pagefile.sys, are listed but tell nothing about themselves.
        try { return new(f.Name, type, f is FileInfo i && type == "file" ? i.Length : 0, Seconds(f.LastWriteTimeUtc)); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return new(f.Name, type, 0, 0); }
    }

    public override Task<string> RealPath(string path) => Task.FromResult(Normal($"/{path}"));
    public override Task<RemoteStat?> Stat(string path)
    {
        var full = At(path);
        return Try(path, () => Directory.Exists(full) ? new RemoteStat("dir", 0, Seconds(Directory.GetLastWriteTimeUtc(full))) : new FileInfo(full) is { Exists: true } f ? new RemoteStat("file", f.Length, Seconds(f.LastWriteTimeUtc)) : null);
    }
    public override Task<List<RemoteEntry>> ReadFolder(string path)
    {
        var full = At(path);
        return Try(path, () => new DirectoryInfo(full).EnumerateFileSystemInfos("*", new EnumerationOptions { AttributesToSkip = 0, IgnoreInaccessible = false }).Select(Of).ToList());
    }
    public override Task<byte[]> Read(string path) { var full = At(path); return Try(path, () => File.ReadAllBytes(full)); }
    protected override Task Put(string path, byte[] bytes) { var full = At(path); return Try(path, () => File.WriteAllBytes(full, bytes)); }
    public override Task MakeFolder(string path)
    {
        var full = At(path);
        return Try(path, () => { if (ProjectFiles.Exists(full)) throw new CodeSecException($"{path} already exists."); Directory.CreateDirectory(full); });
    }
    public override Task RemoveFolder(string path) { var full = At(path); return Try(path, () => Directory.Delete(full)); }
    public override Task Remove(string path) { var full = At(path); return Try(path, () => File.Delete(full)); }
    public override Task Rename(string from, string to) { var (a, b) = (At(from), At(to)); return Try(from, () => Directory.Move(a, b)); }
    public override Task Download(string path, string local) { var full = At(path); return Try(path, () => File.Copy(full, local, true)); }
    public override Task Upload(string local, string path) { var full = At(path); return Try(path, () => File.Copy(local, full, true)); }
    public override void Dispose() { /* Windows keeps the share itself */ }
}
