using System.Diagnostics;
using System.IO.Compression;
using System.Text.Json;
using Microsoft.Win32;

namespace CodeSec.Setup;

public sealed class SetupException(string message) : Exception(message);

/// <summary>What the user chose. The names of the parts are those of features.json, which the app reads.</summary>
public sealed record Choices(string Folder, bool Ssh = true, bool Server = true, bool Network = true, bool GitExclude = true, bool Containers = true, bool Claude = true, bool Menu = true, bool Links = true, bool Desktop = false, bool Menu11 = true, bool Cli = true);
/// <summary>installed.json in the app's folder: this is what the uninstaller goes by.</summary>
public sealed record Installed(string Version, Choices Choices, List<string> Files);

/// <summary>
/// Installs CodeSec for the current user, with administrator rights (app.manifest), and removes it again. It has names of its own everywhere, so
/// that it gets along with the first CodeSec (the Electron one) on the same computer.
/// </summary>
public static class Installer
{
    private const string Id = "CodeSec-cs", Record = "installed.json", Remover = "Uninstall.exe", Exe = "CodeSec.exe";
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { WriteIndented = true };
    private static readonly string[] MenuKeys = [@"*\shell\CodeSecCs", @"Directory\shell\CodeSecCs", @"Directory\Background\shell\CodeSecCs"];

    // What "Open with" goes by. Windows finds it by the name of the program's file alone, which the first CodeSec has too.
    private const string App = @"Applications\CodeSec.exe", Listed = @"*\OpenWithList\CodeSec.exe";

    // The installer's own test puts what goes into the registry and the Start menu elsewhere.
    private static readonly string? Test = Environment.GetEnvironmentVariable("CODESEC_SETUP_TEST") is { Length: > 0 } t ? t : null;
    internal static string PathKey => Test is null ? "Environment" : @"Software\CodeSec-setup-test\Environment";
    private static string Software => Test is null ? "Software" : @"Software\CodeSec-setup-test";
    private static string Classes => $@"{Software}\Classes";
    private static string Listing => $@"{Software}\Microsoft\Windows\CurrentVersion\Uninstall\{Id}";
    private static string Special(Environment.SpecialFolder f) => Test is null ? Environment.GetFolderPath(f) : Directory.CreateDirectory(Path.Combine(Test, f.ToString())).FullName;
    private static string Name => $"CodeSec {Version}";
    private static string StartLink => Path.Combine(Special(Environment.SpecialFolder.Programs), $"{Name}.lnk");
    private static string DesktopLink => Path.Combine(Special(Environment.SpecialFolder.DesktopDirectory), $"{Name}.lnk");
    /// <summary>The shortcuts have the version in their names, so those of the version before have to go. At first they said "(C#)" instead.</summary>
    private static void RemoveShortcuts(string? version)
    {
        foreach (var f in new[] { Environment.SpecialFolder.Programs, Environment.SpecialFolder.DesktopDirectory })
            foreach (var n in new[] { version, "(C#)" }) if (n is not null) File.Delete(Path.Combine(Special(f), $"CodeSec {n}.lnk"));
    }
    /// <summary>The user's settings and conversations. They stay unless the user wants them gone too.</summary>
    public static string Data => Path.Combine(Special(Environment.SpecialFolder.ApplicationData), Id);

    public static string Version => typeof(Installer).Assembly.GetName().Version!.ToString(3);
    public static Installed? At(string folder)
    {
        try { return JsonSerializer.Deserialize<Installed>(File.ReadAllText(Path.Combine(folder, Record)), Json); } catch (Exception e) when (e is IOException or JsonException or UnauthorizedAccessException) { return null; }
    }
    /// <summary>What to start with: as it is installed now, or everything.</summary>
    public static (Choices Choices, string? Now) Start()
    {
        using var key = Registry.CurrentUser.OpenSubKey(Listing);
        if (key?.GetValue("InstallLocation") is string there && At(there) is { } old) return (old.Choices with { Folder = there }, old.Version);
        return (new(Path.Combine(Special(Environment.SpecialFolder.LocalApplicationData), "Programs", Id), Links: LinksOwner() is null), null);
    }
    /// <summary>The program that opens codesec:// links now, if it is another one.</summary>
    public static string? LinksOwner(string? folder = null)
    {
        using var key = Registry.CurrentUser.OpenSubKey($@"{Classes}\codesec\shell\open\command");
        return key?.GetValue("") is string c && c.Split('"').ElementAtOrDefault(1) is { Length: > 0 } exe && File.Exists(exe) && (folder is null || !exe.Equals(Path.Combine(folder, Exe), StringComparison.OrdinalIgnoreCase)) ? exe : null;
    }

    private static bool Wanted(string file, Choices c) => file.StartsWith("bin/", StringComparison.Ordinal) ? c.Cli : file.StartsWith("server-kit/", StringComparison.Ordinal) ? (c.Ssh && c.Server) || c.Containers : !file.StartsWith("node_modules/@anthropic-ai/", StringComparison.Ordinal) || c.Claude;
    /// <summary>Bytes on the disk: of what is always there, of the program for Claude, of those for servers, and of the one for the command line.</summary>
    public static (long Base, long Claude, long Kits, long Cli) Sizes()
    {
        using var zip = Payload.Open();
        var (all, claude, kits, cli) = (0L, 0L, 0L, 0L);
        foreach (var e in zip?.Entries ?? (IEnumerable<ZipArchiveEntry>)[]) if (e.FullName.StartsWith("server-kit/", StringComparison.Ordinal)) kits += e.Length; else if (e.FullName.StartsWith("node_modules/@anthropic-ai/", StringComparison.Ordinal)) claude += e.Length; else if (e.FullName.StartsWith("bin/", StringComparison.Ordinal)) cli += e.Length; else all += e.Length;
        return (all, claude, kits, cli);
    }

    /// <summary>The folder that will be used for what the user picked. Another program's folder is never filled with ours, nor emptied later.</summary>
    public static string FolderFor(string picked)
    {
        if (!Path.IsPathFullyQualified(picked) || picked.StartsWith(@"\\", StringComparison.Ordinal)) throw new SetupException("Choose a folder on this computer, such as C:\\Programs\\CodeSec.");
        var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(picked));
        if (File.Exists(full)) throw new SetupException($"{full} is a file.");
        if (Path.GetPathRoot(full) != full && (!Directory.Exists(full) || At(full) is not null || !Directory.EnumerateFileSystemEntries(full).Any())) return full;
        var inside = Path.Combine(full, Id);
        return !Directory.Exists(inside) || At(inside) is not null || !Directory.EnumerateFileSystemEntries(inside).Any() ? inside : throw new SetupException($"{full} has other files in it. Choose an empty folder.");
    }

    /// <summary>Programs of that folder which are running; Windows would not let their files be replaced.</summary>
    public static List<string> RunningIn(string folder)
    {
        var all = new List<string>();
        foreach (var p in Process.GetProcesses())
            using (p)
                try { if (p.Id != Environment.ProcessId && p.MainModule?.FileName is { } f && f.StartsWith(folder + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase)) all.Add(Path.GetFileName(f)); }
                catch (Exception e) when (e is System.ComponentModel.Win32Exception or InvalidOperationException) { /* a program of the system, or it has just ended */ }
        return all;
    }
    private static void NothingRuns(string folder)
    {
        if (RunningIn(folder) is { Count: > 0 } open) throw new SetupException($"CodeSec is still open ({string.Join(", ", open.Distinct())}). Close it, then try again.");
    }

    /// <summary>A path of our own list, which must stay in the folder.</summary>
    private static string In(string folder, string file) => Path.GetFullPath(Path.Combine(folder, file)) is var full && full.StartsWith(folder + Path.DirectorySeparatorChar, StringComparison.OrdinalIgnoreCase) ? full : throw new SetupException($"{file} does not belong in the folder.");

    /// <summary>What did not work, though CodeSec is installed; or null.</summary>
    public static string? Install(Choices c, Action<int, string> progress, CancellationToken stop)
    {
        using var zip = Payload.Open() ?? throw new SetupException("This file has no CodeSec in it. Download the installer again.");
        var folder = FolderFor(c.Folder);
        c = c with { Folder = folder, Server = c.Server && c.Ssh, Menu11 = c.Menu11 && c.Menu };
        NothingRuns(folder);
        var entries = zip.Entries.Where(e => Wanted(e.FullName, c)).ToList();
        var total = entries.Sum(e => e.Length);
        if (new DriveInfo(Path.GetPathRoot(folder)!).AvailableFreeSpace < total + (200 << 20)) throw new SetupException($"{Path.GetPathRoot(folder)} does not have enough space. CodeSec needs {total >> 20} MB.");

        // Everything is unpacked beside the old version first, so that stopping or a full disk leaves that one as it was.
        string? before = null;
        var (made, fresh, old) = (!Directory.Exists(folder), Path.Combine(folder, ".new"), Path.Combine(folder, ".old"));
        try
        {
            Directory.CreateDirectory(folder);
            if (Directory.Exists(fresh)) Directory.Delete(fresh, true);
            var done = 0L;
            var files = new List<string>();
            // Several at a time, each with the archive opened for itself. The largest first, so that none is waited for at the end.
            var left = new System.Collections.Concurrent.ConcurrentQueue<string>(entries.OrderByDescending(e => e.Length).Select(e => e.FullName));
            foreach (var d in entries.Select(e => Path.GetDirectoryName(In(fresh, e.FullName))!).Distinct()) Directory.CreateDirectory(d);
            files.AddRange(entries.Select(e => e.FullName));
            using var failed = CancellationTokenSource.CreateLinkedTokenSource(stop);
            void Unpack()
            {
                using var mine = Payload.Open()!;
                try
                {
                    while (!failed.IsCancellationRequested && left.TryDequeue(out var name))
                    {
                        var e = mine.GetEntry(name)!;
                        e.ExtractToFile(In(fresh, name));
                        progress((int)(96 * Interlocked.Add(ref done, e.Length) / Math.Max(1, total)), name);
                    }
                }
                catch { failed.Cancel(); throw; }
            }
            try { Task.WaitAll([.. Enumerable.Range(0, Math.Clamp(Environment.ProcessorCount / 2, 1, 6)).Select(_ => Task.Run(Unpack))]); }
            catch (AggregateException e) { System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw(e.InnerExceptions[0]); }
            stop.ThrowIfCancellationRequested();
            Payload.CopySelf(Path.Combine(fresh, Remover));
            File.WriteAllText(Path.Combine(fresh, "features.json"), JsonSerializer.Serialize(new { c.Ssh, c.Server, c.Network, c.GitExclude, c.Containers }, Json));
            files.AddRange([Remover, "features.json", Record]);
            File.WriteAllText(Path.Combine(fresh, Record), JsonSerializer.Serialize(new Installed(Version, c, files), Json));
            stop.ThrowIfCancellationRequested();
            progress(97, "");
            NothingRuns(folder);
            before = At(folder)?.Version;
            Swap(folder, fresh, old, files);
        }
        catch (Exception e)
        {
            try { if (Directory.Exists(fresh)) Directory.Delete(fresh, true); if (made && Directory.Exists(folder) && !Directory.EnumerateFileSystemEntries(folder).Any()) Directory.Delete(folder); } catch (Exception x) when (x is IOException or UnauthorizedAccessException) { /* the reason below matters more */ }
            if (e is UnauthorizedAccessException) throw new SetupException($"Windows does not let you write to {folder}. Choose a folder of your own.");
            throw;
        }
        progress(99, "");
        RemoveShortcuts(before);
        var note = Tell(c, progress);
        progress(100, "");
        return note;
    }

    private static void Swap(string folder, string fresh, string old, List<string> files)
    {
        if (Directory.Exists(old)) Directory.Delete(old, true);
        var before = At(folder)?.Files ?? [];
        var (away, here) = (new List<string>(), new List<string>());
        static void Move(string from, string to) { Directory.CreateDirectory(Path.GetDirectoryName(to)!); File.Move(from, to); }
        try
        {
            foreach (var f in before) if (File.Exists(In(folder, f))) { Move(In(folder, f), In(old, f)); away.Add(f); }
            foreach (var f in files) { Move(In(fresh, f), In(folder, f)); here.Add(f); }
        }
        catch
        {
            foreach (var f in here) File.Move(In(folder, f), In(fresh, f));
            foreach (var f in away) Move(In(old, f), In(folder, f));
            throw;
        }
        Directory.Delete(fresh, true);
        if (Directory.Exists(old)) Directory.Delete(old, true);
        RemoveEmpty(folder, before);
    }
    /// <summary>Folders in which only our files were.</summary>
    private static void RemoveEmpty(string folder, IEnumerable<string> files)
    {
        var all = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        foreach (var f in files) for (var d = Path.GetDirectoryName(In(folder, f))!; d.Length > folder.Length; d = Path.GetDirectoryName(d)!) all.Add(d);
        foreach (var d in all.OrderByDescending(d => d.Length)) if (Directory.Exists(d) && !Directory.EnumerateFileSystemEntries(d).Any()) Directory.Delete(d);
    }

    /// <summary>Tells Windows about it: the list of apps, the shortcuts, the menu of Explorer, and the links.</summary>
    private static string? Tell(Choices c, Action<int, string> progress)
    {
        var exe = Path.Combine(c.Folder, Exe);
        using (var key = Registry.CurrentUser.CreateSubKey(Listing))
        {
            var remover = $"\"{Path.Combine(c.Folder, Remover)}\"";
            foreach (var (n, v) in new[] { ("DisplayName", Name), ("DisplayVersion", Version), ("Publisher", "CodeSec"), ("InstallLocation", c.Folder), ("DisplayIcon", exe), ("UninstallString", $"{remover} --uninstall"), ("QuietUninstallString", $"{remover} --uninstall --quiet") }) key.SetValue(n, v);
            key.SetValue("NoModify", 1);
            key.SetValue("NoRepair", 1);
            key.SetValue("EstimatedSize", (int)(At(c.Folder)!.Files.Sum(f => new FileInfo(Path.Combine(c.Folder, f)) is { Exists: true } i ? i.Length : 0) >> 10));
        }
        UserPath.Set(Path.Combine(c.Folder, "bin"), c.Cli);
        Shortcut(StartLink, exe);
        if (c.Desktop) Shortcut(DesktopLink, exe); else File.Delete(DesktopLink);
        RemoveMenu();
        if (c.Menu) AddOpenWith(exe); else RemoveOpenWith(c.Folder);
        string? note = null;
        var first = false; // in the first menu, which "Show more options" then shows as well
        if (Test is null && ExplorerMenu.Possible)
        {
            if (c.Menu11)
            {
                progress(99, "The right-click menu of Windows 11");
                note = ExplorerMenu.Add(c.Folder, exe);
                first = note is null;
            }
            if (!first) ExplorerMenu.Remove();
        }
        if (note is not null) note = $"“Open with {Name}” is under “Show more options”, not in the first right-click menu. {note}";
        if (c.Menu && !first)
            foreach (var k in MenuKeys)
            {
                using var key = Registry.CurrentUser.CreateSubKey($@"{Classes}\{k}");
                key.SetValue("", $"Open with {Name}");
                key.SetValue("Icon", $"\"{exe}\",0");
                using var command = key.CreateSubKey("command");
                command.SetValue("", $"\"{exe}\" \"{(k.Contains("Background") ? "%V" : "%1")}\"");
            }
        if (!c.Links) { RemoveLinks(c.Folder); return note; }
        using var link = Registry.CurrentUser.CreateSubKey($@"{Classes}\codesec");
        link.SetValue("", "URL:CodeSec");
        link.SetValue("URL Protocol", "");
        using var icon = link.CreateSubKey("DefaultIcon");
        icon.SetValue("", $"\"{exe}\",0");
        using var open = link.CreateSubKey(@"shell\open\command");
        open.SetValue("", $"\"{exe}\" \"%1\"");
        return note;
    }
    /// <summary>The program that "Open with" starts now; it may be gone.</summary>
    private static string? OpenWithOwner()
    {
        using var key = Registry.CurrentUser.OpenSubKey($@"{Classes}\{App}\shell\open\command");
        return (key?.GetValue("") as string)?.Split('"').ElementAtOrDefault(1);
    }
    /// <summary>Another CodeSec that is still there keeps it. One that is gone would leave an entry that does nothing.</summary>
    private static void AddOpenWith(string exe)
    {
        if (OpenWithOwner() is { } now && !now.Equals(exe, StringComparison.OrdinalIgnoreCase) && File.Exists(now)) return;
        using var app = Registry.CurrentUser.CreateSubKey($@"{Classes}\{App}");
        app.SetValue("FriendlyAppName", Name);
        using var icon = app.CreateSubKey("DefaultIcon");
        icon.SetValue("", $"\"{exe}\",0");
        using var command = app.CreateSubKey(@"shell\open\command");
        command.SetValue("", $"\"{exe}\" \"%1\"");
        Registry.CurrentUser.CreateSubKey($@"{Classes}\{Listed}").Dispose();
    }
    /// <summary>Only if it leads to this one.</summary>
    private static void RemoveOpenWith(string folder)
    {
        if (OpenWithOwner()?.Equals(Path.Combine(folder, Exe), StringComparison.OrdinalIgnoreCase) != true) return;
        foreach (var k in new[] { App, Listed }) Registry.CurrentUser.DeleteSubKeyTree($@"{Classes}\{k}", false);
    }
    private static void Shortcut(string file, string exe)
    {
        dynamic shell = Activator.CreateInstance(Type.GetTypeFromProgID("WScript.Shell")!)!;
        var link = shell.CreateShortcut(file);
        link.TargetPath = exe;
        link.WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        link.Description = "Finds vulnerable code, and helps to fix it";
        link.Save();
    }
    private static void RemoveMenu() { foreach (var k in MenuKeys) Registry.CurrentUser.DeleteSubKeyTree($@"{Classes}\{k}", false); }
    /// <summary>Only if they lead to this one.</summary>
    private static void RemoveLinks(string folder)
    {
        string? to;
        using (var key = Registry.CurrentUser.OpenSubKey($@"{Classes}\codesec\shell\open\command")) to = key?.GetValue("") as string;
        if (to == $"\"{Path.Combine(folder, Exe)}\" \"%1\"") Registry.CurrentUser.DeleteSubKeyTree($@"{Classes}\codesec", false);
    }

    /// <summary>Removes the files that were installed and nothing else, so what somebody put into the folder stays.</summary>
    public static void Uninstall(string folder, bool data, Action<int, string> progress)
    {
        folder = Path.TrimEndingDirectorySeparator(Path.GetFullPath(folder));
        var it = At(folder) ?? throw new SetupException($"CodeSec is not installed in {folder}.");
        NothingRuns(folder);
        var n = 0;
        // The list goes last: if something is in the way, trying again goes on where this stopped.
        foreach (var f in it.Files.Where(f => f != Record)) { File.Delete(In(folder, f)); progress(95 * ++n / it.Files.Count, f); }
        RemoveEmpty(folder, it.Files);
        UserPath.Set(Path.Combine(folder, "bin"), false);
        RemoveShortcuts(it.Version);
        RemoveMenu();
        if (Test is null) ExplorerMenu.Remove();
        RemoveOpenWith(folder);
        RemoveLinks(folder);
        Registry.CurrentUser.DeleteSubKeyTree(Listing, false);
        if (data && Directory.Exists(Data)) Directory.Delete(Data, true);
        File.Delete(Path.Combine(folder, Record));
        if (!Directory.EnumerateFileSystemEntries(folder).Any()) Directory.Delete(folder);
        progress(100, "");
    }
}
