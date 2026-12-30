using System.Diagnostics;
using System.Text;
using System.Text.Json;
using CodeSec.Core.Project;

namespace CodeSec.Core.Remote;

/// <summary>
/// Windows shares (SMB) and Remote Desktop. Windows itself does the work: a share is opened by its \\server\share path, and Remote
/// Desktop by mstsc.
/// </summary>
public static class Network
{
    /// <summary>What was typed as \\server\share[\folder]; also takes smb:// and forward slashes.</summary>
    public static (string Root, string Path) Share(string typed)
    {
        var s = JsRegex.Get("^smb:", "i").Replace(typed.TrimJs(), "").Replace('/', '\\').TrimEnd('\\');
        var m = JsRegex.Get(@"^\\\\([^\\:*?""<>|\s]+)\\([^\\:*?""<>|]+)((?:\\[^\\:*?""<>|]+)*)$", "").Match(s);
        if (!m.Success || m.Groups[1].Value is "." or "?" || m.Groups[3].Value.Split('\\').Contains("..")) throw new CodeSecException(@"Enter a share as \\server\share or \\server\share\folder.");
        return ($@"\\{m.Groups[1].Value}\{m.Groups[2].Value}", s);
    }

    // The sign-in goes in over stdin, so the password never shows up in a command line.
    private const string Map = """
        $ErrorActionPreference='Stop'
        [Console]::InputEncoding=[Text.Encoding]::UTF8
        $i=[Console]::In.ReadToEnd()|ConvertFrom-Json
        try { New-SmbMapping -RemotePath $i.share -UserName $i.user -Password $i.password -Persistent $false | Out-Null } catch { [Console]::Error.Write($_.Exception.Message); exit 1 }
        """;

    /// <summary>Opens a share, signing in for this Windows session first when a user is given.</summary>
    public static async Task<string> OpenShare(string share, string user, string password)
    {
        var (root, path) = Share(share);
        if (user != "")
        {
            var r = await Running.Start("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", Map], input: JsonSerializer.Serialize(new { share = root, user, password })).Done;
            if (r.Code != 0) throw new CodeSecException($"Could not sign in to {root}: {(r.Stderr.Trim() is { Length: > 0 } why ? why : "Windows gave no reason")}");
        }
        try { await Task.Run(() => Directory.EnumerateFileSystemEntries(path).Any()); }
        catch (UnauthorizedAccessException) { throw new CodeSecException($"Windows was refused access to {path}. Enter a user name and password for it."); }
        catch (IOException) { throw new CodeSecException($"Cannot open {path}. Check the server and share name, and whether a user name is needed."); }
        return path;
    }

    /// <summary>A Remote Desktop file. The drive (such as "C:") is shared with the server for the session; nothing else is.</summary>
    public static string RdpFile(string host, int port, string user, string drive)
    {
        host = host.TrimJs();
        if (host == "" || host.Any(c => char.IsWhiteSpace(c) || "\\/\"".Contains(c))) throw new CodeSecException("Enter the computer's name or address.");
        if (port == 0) port = 3389;
        if (port is < 1 or > 65535) throw new CodeSecException("The port must be a number from 1 to 65535.");
        if (user.Contains('\r') || user.Contains('\n')) throw new CodeSecException("Enter a valid user name.");
        if (drive != "" && !JsRegex.Get("^[A-Z]:$", "i").IsMatch(drive)) throw new CodeSecException("Choose a drive such as C:");
        return string.Join("\r\n", $"full address:s:{host}:{port}", $"username:s:{user.TrimJs()}", "prompt for credentials:i:1", "authentication level:i:2",
            $"drivestoredirect:s:{(drive == "" ? "" : $"{drive.ToUpperInvariant()}\\;")}", "redirectclipboard:i:1", "redirectprinters:i:0", "");
    }

    /// <summary>Drive letters that stand for a folder, from what `subst` prints.</summary>
    public static Dictionary<string, string> Substituted(string said) => said.Split('\n').Select(l => JsRegex.Get(@"^([A-Z]):\\: => (.+?)\r?$", "").Match(l)).Where(m => m.Success).ToDictionary(m => $"{m.Groups[1].Value}:", m => m.Groups[2].Value);
    private static async Task<string> Subst(params string[] args) => await Running.Start("subst.exe", args).Done is { Code: 0 } r ? r.Stdout : throw new CodeSecException("Windows could not give the folder a drive letter.");

    private static readonly Dictionary<string, int> sessions = []; // drive letter -> Remote Desktop windows using it
    /// <summary>Gives a folder a drive letter. Remote Desktop shares only whole drives, so this is how a session gets this one folder and nothing else.</summary>
    private static async Task<string> LetterFor(string folder)
    {
        var now = Substituted(await Subst());
        foreach (var (letter, to) in now) if (Path.GetFullPath(to).Equals(Path.GetFullPath(folder), StringComparison.OrdinalIgnoreCase)) return letter;
        foreach (var c in "ZYXWVUTSRQPONMLKJIHGFED")
        {
            var letter = $"{c}:";
            if (now.ContainsKey(letter) || Directory.Exists($"{letter}\\")) continue;
            try { await Subst(letter, folder); return letter; } catch (CodeSecException) { /* taken by a drive that is offline */ }
        }
        throw new CodeSecException("No drive letter is free for the transfer folder.");
    }

    /// <summary>The folder on this computer whose files a session can see.</summary>
    public static string TransferFolder(string parent, string host)
    {
        var name = JsRegex.Get(@"^\.+|\.+$", "g").Replace(JsRegex.Get(@"[^\w.-]", "g").Replace(host.TrimJs(), "_"), "");
        return Directory.CreateDirectory(Path.Combine(parent, name == "" ? "server" : name)).FullName;
    }
    /// <summary>Starts Remote Desktop with a folder shared. Gives the drive letter it has in the session.</summary>
    public static async Task<string> StartWithFolder(string host, int port, string user, string data, string folder)
    {
        var letter = await LetterFor(folder);
        void Done()
        {
            lock (sessions) if ((sessions[letter] = sessions.GetValueOrDefault(letter, 1) - 1) > 0) return;
            _ = Running.Start("subst.exe", [letter, "/D"]);
        }
        lock (sessions) sessions[letter] = sessions.GetValueOrDefault(letter) + 1;
        try { Start(host, port, user, letter, data, Done); } catch { Done(); throw; }
        return letter;
    }
    public static void Start(string host, int port, string user, string drive, string data, Action? onExit = null)
    {
        var file = Path.Combine(data, "remote-desktop.rdp");
        File.WriteAllText(file, RdpFile(host, port, user, drive), Encoding.Unicode);
        var p = new Process { StartInfo = new("mstsc.exe", [file]) { UseShellExecute = false }, EnableRaisingEvents = true };
        if (onExit is not null) p.Exited += (_, _) => onExit();
        try { p.Start(); } catch (System.ComponentModel.Win32Exception) { throw new CodeSecException("Windows Remote Desktop (mstsc) could not be started."); }
    }

    /// <summary>
    /// The Google Drive folders on this computer, which Google's own program keeps in step with the cloud. "My Drive" is called
    /// differently in other languages.
    /// </summary>
    public static List<(string Name, string Path)> GoogleDrives(string? home = null, IEnumerable<string>? letters = null)
    {
        home ??= Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        static string[] In(string folder) { try { return Directory.GetFileSystemEntries(folder); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return []; } }
        var roots = new List<string>();
        // Drive for desktop makes a drive of its own, with this hidden folder beside "My Drive".
        if (OperatingSystem.IsWindows()) roots.AddRange((letters ?? "DEFGHIJKLMNOPQRSTUVWXYZ".Select(c => $"{c}:\\")).Where(l => Directory.Exists(Path.Combine(l, ".shortcut-targets-by-id"))));
        else if (OperatingSystem.IsMacOS()) roots.AddRange(In(Path.Combine(home, "Library", "CloudStorage")).Where(p => Path.GetFileName(p).StartsWith("GoogleDrive-", StringComparison.Ordinal)));
        var found = roots.SelectMany(In).Where(p => Path.GetFileName(p) is var n && n[0] is not ('.' or '$') && n != "System Volume Information" && Directory.Exists(p)).Select(p => (Path.GetFileName(p), p)).ToList();
        // Mirrored instead of streamed, it is an ordinary folder.
        found.AddRange(new[] { "My Drive", "Google Drive", "GoogleDrive" }.Select(n => (n, Path.Combine(home, n))).Where(f => Directory.Exists(f.Item2)));
        return found;
    }
}
