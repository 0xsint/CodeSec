using System.Diagnostics;
using System.Text;
using CodeSec.Core.Project;

namespace CodeSec.Core.Vix;

/// <summary>A program that Vix started. The newest part of its output is kept.</summary>
public sealed class App
{
    public const int MaxOutput = 4000;
    private readonly Process process;
    private readonly StringBuilder output = new();
    public Task<int> Ended { get; }
    public bool IsRunning => !Ended.IsCompleted;
    public string Output { get { lock (output) return output.ToString(); } }

    public App(string[] command, string cwd, IReadOnlyDictionary<string, string>? env)
    {
        var info = new ProcessStartInfo(command[0], command[1..])
        {
            WorkingDirectory = cwd, CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(false), StandardErrorEncoding = new UTF8Encoding(false),
        };
        if (env is not null) { info.Environment.Clear(); foreach (var (k, v) in env) info.Environment[k] = v; }
        foreach (var (k, v) in new[] { ("PYTHONDONTWRITEBYTECODE", "1"), ("PYTHONIOENCODING", "utf-8"), ("NO_COLOR", "1"), ("DOTNET_NOLOGO", "1"), ("DOTNET_CLI_TELEMETRY_OPTOUT", "1") }) info.Environment[k] = v;
        try { process = Process.Start(info)!; } catch (System.ComponentModel.Win32Exception e) { throw new ToolException(e.Message); }
        process.StandardInput.Close();
        async Task Read(StreamReader from)
        {
            var buffer = new char[4096];
            while (await from.ReadAsync(buffer) is > 0 and var n) lock (output) { output.Append(buffer, 0, n); if (output.Length > 4 * MaxOutput) output.Remove(0, output.Length - 4 * MaxOutput); }
        }
        async Task<int> Finish()
        {
            await Task.WhenAll(Read(process.StandardOutput), Read(process.StandardError));
            await process.WaitForExitAsync();
            return process.ExitCode;
        }
        Ended = Finish();
    }

    /// <summary>Ends it, with everything it started.</summary>
    public void Stop() { try { process.Kill(true); } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ } }
}

/// <summary>How to run a file or a command.</summary>
public static class Commands
{
    private static readonly bool Windows = OperatingSystem.IsWindows();
    /// <summary>Extension: the language, the program, and its arguments before the file.</summary>
    private static readonly Dictionary<string, string[]> Direct = new()
    {
        [".py"] = ["Python", Windows ? "python" : "python3"], [".js"] = ["JavaScript", "node"], [".mjs"] = ["JavaScript", "node"], [".cjs"] = ["JavaScript", "node"],
        [".ts"] = ["TypeScript", "node", "--disable-warning=ExperimentalWarning"], [".java"] = ["Java", "java"], [".cs"] = ["C#", "dotnet", "run"], [".sh"] = ["shell", "bash"],
        [".php"] = ["PHP", "php"], [".rb"] = ["Ruby", "ruby"], [".go"] = ["Go", "go", "run"], [".pl"] = ["Perl", "perl"], [".r"] = ["R", "Rscript"], [".jl"] = ["Julia", "julia"],
        [".dart"] = ["Dart", "dart", "run"], [".kts"] = ["Kotlin", "kotlin"], [".scala"] = ["Scala", "scala"], [".exs"] = ["Elixir", "elixir"], [".hs"] = ["Haskell", "runghc"],
        [".zig"] = ["Zig", "zig", "run"], [".ml"] = ["OCaml", "ocaml"], [".fsx"] = ["F#", "dotnet", "fsi"], [".ps1"] = ["PowerShell", "pwsh", "-NoProfile", "-File"],
        [".tcl"] = ["Tcl", "tclsh"], [".nim"] = ["Nim", "nim", "r", "--hints:off"], [".cr"] = ["Crystal", "crystal", "run"], [".v"] = ["V", "v", "run"], [".rkt"] = ["Racket", "racket"],
        [".lua"] = ["Lua", "lua"], [".swift"] = ["Swift", "swift"],
    };
    /// <summary>These compile first.</summary>
    public static readonly HashSet<string> Slow = [".cs", ".fsx", ".kts", ".scala", ".zig", ".nim", ".go", ".cr"];

    /// <summary>Git's own bash first on Windows, and never the one there that starts WSL.</summary>
    private static string? Bash()
    {
        if (!Windows) return Running.Which("bash");
        for (var dir = Path.GetDirectoryName(Running.Which("git")); dir is not null; dir = Path.GetDirectoryName(dir)) if (Path.Combine(dir, "bin", "bash.exe") is var b && File.Exists(b)) return b;
        return Running.Which("bash") is { } other && !other.StartsWith(Environment.GetFolderPath(Environment.SpecialFolder.Windows), StringComparison.OrdinalIgnoreCase) && !other.Contains("WindowsApps", StringComparison.OrdinalIgnoreCase) ? other : null;
    }

    /// <summary>What runs a file without compiling it first, or null.</summary>
    public static string[]? For(string file)
    {
        if (!Direct.TryGetValue(Files.Extension(file).ToLowerInvariant(), out var d)) return null;
        var bin = (d[1] == "bash" ? Bash() : Running.Which(d[1])) ?? throw new ToolException($"{d[0]} is not installed on this computer, so the file was not run");
        return [bin, .. d[2..], file];
    }

    /// <summary>What runs a command as if it was typed in a terminal.</summary>
    public static string[] Shell(string command) => Windows
        ? ["powershell.exe", "-NoLogo", "-NoProfile", "-NonInteractive", "-Command", $"$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;{command}"]
        : [File.Exists("/bin/bash") ? "/bin/bash" : "/bin/sh", "-c", command];
}

/// <summary>Small sounds for games, made from nothing.</summary>
public static class Sounds
{
    private const int Rate = 22050;
    private static IEnumerable<double> Tone(double[] freqs, double length, bool square = true, double volume = 0.35, double noise = 0, double decay = 3)
    {
        var n = (int)(Rate * length);
        var (phase, held) = (0.0, 0.0);
        for (var i = 0; i < n; i++)
        {
            var t = (double)i / n;
            var k = Math.Min((int)(t * (freqs.Length - 1)), freqs.Length - 2);
            phase += (freqs[k] + (freqs[k + 1] - freqs[k]) * (t * (freqs.Length - 1) - k)) / Rate;
            var wave = Math.Sin(2 * Math.PI * phase);
            if (i % (int)(1 + 12 * t) == 0) held = Random.Shared.NextDouble() * 2 - 1;
            yield return ((square ? Math.Sign(wave) * 0.6 : wave) * (1 - noise) + held * noise) * volume * Math.Min(1, i / 60.0) * Math.Exp(-decay * t) * (1 - t);
        }
    }
    private static IEnumerable<double> Notes(double decay, params (double F, double Length)[] list) => list.SelectMany(n => Tone([n.F, n.F], n.Length, decay: decay));

    /// <summary>A .wav file, and how many seconds it lasts.</summary>
    public static (byte[] Wav, double Seconds) Make(string name)
    {
        double[] s = [.. name switch
        {
            "jump" => Tone([260, 720], 0.25),
            "coin" => Tone([988, 988], 0.08, decay: 0.5).Concat(Tone([1319, 1319], 0.35)),
            "laser" => Tone([1500, 180], 0.25),
            "explosion" => Tone([120, 40], 0.8, false, 0.7, 0.85),
            "powerup" => Notes(0.8, (392, 0.09), (523, 0.09), (659, 0.09), (784, 0.09), (1047, 0.09)),
            "hurt" => Tone([420, 110], 0.3, noise: 0.35),
            "click" => Tone([1100, 700], 0.05, false, 0.5),
            _ => Notes(1.5, (523, 0.13), (659, 0.13), (784, 0.13), (1047, 0.5)),
        }];
        using var o = new MemoryStream();
        using var w = new BinaryWriter(o, Encoding.ASCII);
        w.Write("RIFF"u8); w.Write(36 + s.Length * 2); w.Write("WAVEfmt "u8); w.Write(16); w.Write((short)1); w.Write((short)1); w.Write(Rate); w.Write(Rate * 2); w.Write((short)2); w.Write((short)16);
        w.Write("data"u8); w.Write(s.Length * 2);
        foreach (var x in s) w.Write((short)Math.Round(Math.Clamp(x, -1, 1) * 32767));
        return (o.ToArray(), (double)s.Length / Rate);
    }
}
