using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Remote;

/// <summary>
/// Puts CodeSec without its window, one program that needs nothing else, on a server. `folder` holds one for each kind of machine
/// ("linux-x64/codesec"), and the pages of a share.
/// </summary>
public sealed class Kit(string folder)
{
    private static readonly string[] Pages = ["guest.html", "live-ot.js", "invite.png"];
    private static string At(string home) => Place.Join(home, ".codesec/cs");
    private string Ui => Path.Combine(folder, "..", "ui") is var beside && Directory.Exists(beside) ? beside : Path.Combine(folder, "ui");

    /// <summary>What kind of machine that is, in .NET's names, such as linux-x64.</summary>
    public static async Task<string> Machine(Place at)
    {
        var r = await at.Exec(Place.Plain("uname -sm; for f in /lib/ld-musl-*; do [ -e \"$f\" ] && echo musl; done; true"));
        var lines = r.Stdout.Trim().Split('\n', StringSplitOptions.TrimEntries);
        var what = lines[0].Split(' ');
        var system = what[0] switch { "Linux" => lines.Contains("musl") ? "linux-musl" : "linux", "Darwin" => "osx", _ => null };
        var cpu = what.ElementAtOrDefault(1) switch { "x86_64" or "amd64" => "x64", "aarch64" or "arm64" => "arm64", _ => null };
        return system is null || cpu is null ? throw new CodeSecException($"CodeSec does not run on this machine ({(lines[0] is { Length: > 0 } l ? l : "unknown")}). It needs Linux or macOS on a 64-bit processor.") : $"{system}-{cpu}";
    }
    private string Program(string machine) => Path.Combine(folder, machine, "codesec") is var f && File.Exists(f) ? f : throw new CodeSecException($"This CodeSec came without its part for {machine}.");
    private static string Print(string file) { using var f = File.OpenRead(file); return Convert.ToHexStringLower(SHA256.HashData(f))[..16]; }

    /// <summary>What is installed there, and whether it is this version; null if nothing is.</summary>
    public async Task<(string Bin, bool Current)?> Installed(Place at)
    {
        var dir = At(await at.RealPath("."));
        var bin = $"{dir}/codesec";
        if (await at.Stat(bin) is null) return null;
        var there = "";
        try { there = Encoding.UTF8.GetString(await at.Read($"{dir}/version")); } catch (CodeSecException) { /* it was not finished */ }
        var (machine, version) = there.Split(' ') is [var m, var v] ? (m, v) : ("", "");
        return (bin, Path.Combine(folder, machine, "codesec") is var ours && machine != "" && Place.SafeName(machine) && File.Exists(ours) && version == Print(ours));
    }

    public async Task<string> Install(Place at, Settings settings, Action<string> tell)
    {
        var machine = await Machine(at);
        var program = Program(machine);
        var dir = At(await at.RealPath("."));
        await at.MakeFolders($"{dir}/ui");
        foreach (var page in Pages) await at.Write($"{dir}/ui/{page}", await File.ReadAllBytesAsync(Path.Combine(Ui, page)));
        await at.Write($"{dir}/config.json", Encoding.UTF8.GetBytes(RemoteProject.SettingsFor(settings.Now).ToJsonString(Report.Json)));
        await Send(at, program, $"{dir}/codesec.new", tell, "Copying CodeSec to the server…");
        // An old one that still runs cannot be written over, but it can be replaced.
        var r = await at.Exec(Place.Plain($"cd {Place.Quote(dir)} && chmod 755 codesec.new && mv -f codesec.new codesec && ./codesec version"));
        if (r.Code != 0)
        {
            var why = r.Stderr.Trim();
            throw new CodeSecException($"CodeSec does not run there: {(why.Contains("libssl") ? "OpenSSL (libssl) is not installed on it." : why.Contains("Error relocating") || why.Contains("libstdc++") ? "it needs the package libstdc++ (on Alpine: apk add libstdc++)." : why == "" ? "no reason was given" : why.Split('\n')[^1])}");
        }
        await at.Write($"{dir}/version", Encoding.UTF8.GetBytes($"{machine} {Print(program)}")); // last: only a complete copy counts
        return $"{dir}/codesec";
    }

    /// <summary>Sends a large file. Through a program, as SFTP waits for an answer to every piece.</summary>
    public static async Task Send(Place at, string file, string path, Action<string> tell, string doing)
    {
        await using var from = File.OpenRead(file);
        var p = await at.Start(Place.Plain($"cat > {Place.Quote(path)}"));
        _ = Place.Follow(p.Out, _ => { });
        _ = Place.Follow(p.Err, _ => { });
        var (buffer, sent) = (new byte[262144], 0L);
        try
        {
            while (!p.Done.IsCompleted && await from.ReadAsync(buffer) is > 0 and var n)
            {
                await p.In.WriteAsync(buffer.AsMemory(0, n));
                await p.In.FlushAsync();
                tell($"{doing} {100 * (sent += n) / from.Length}%");
            }
            p.In.Close();
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException or Renci.SshNet.Common.SshException) { /* the size tells */ }
        await p.Done;
        if (await at.Stat(path) is not { } st || st.Size != from.Length) throw new CodeSecException("The upload is incomplete. Try again.");
    }
}
