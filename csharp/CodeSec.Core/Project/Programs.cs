using System.Diagnostics;
using System.Text;

namespace CodeSec.Core.Project;

public sealed record Outcome(int? Code, string Stdout, string Stderr);

/// <summary>A program that was started, with its output.</summary>
public sealed class Running
{
    private readonly Process process;
    public Task<Outcome> Done { get; }

    private Running(Process process, Task<Outcome> done) => (this.process, Done) = (process, done);

    /// <summary>Ends it, with everything it started.</summary>
    public void Stop() { try { process.Kill(true); } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ } }

    /// <summary>Arguments are given one by one, so nothing in them is read by a shell.</summary>
    public static Running Start(string bin, IEnumerable<string> args, string? cwd = null, Action<string, string>? onLine = null, IReadOnlyDictionary<string, string>? env = null, string? input = null, string? line = null)
    {
        var info = new ProcessStartInfo(bin, args)
        {
            WorkingDirectory = cwd ?? "", CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = new UTF8Encoding(false), StandardErrorEncoding = new UTF8Encoding(false), StandardInputEncoding = new UTF8Encoding(false),
        };
        if (line is not null) info.Arguments = line; // cmd.exe has rules of its own for quotes, so it gets this as it is
        if (env is not null) { info.Environment.Clear(); foreach (var (k, v) in env) info.Environment[k] = v; }
        var p = new Process { StartInfo = info };
        try { p.Start(); }
        catch (System.ComponentModel.Win32Exception e) { return new(p, Task.FromResult(new Outcome(null, "", e.Message))); }
        // Not here: a program that writes a lot before it reads would wait for this one, and this one for it.
        _ = Task.Run(() => { try { if (input is not null) p.StandardInput.Write(input); p.StandardInput.Close(); } catch (Exception e) when (e is IOException or InvalidOperationException) { /* it ended early */ } });
        async Task<string> Read(StreamReader from, string name)
        {
            var all = new StringBuilder();
            while (await from.ReadLineAsync() is { } line)
            {
                if (all.Length < 16_000_000) all.Append(line).Append('\n');
                onLine?.Invoke(line, name);
            }
            return all.ToString();
        }
        async Task<Outcome> Finish()
        {
            var (o, e) = (Read(p.StandardOutput, "stdout"), Read(p.StandardError, "stderr"));
            await p.WaitForExitAsync();
            return new(p.ExitCode, await o, await e);
        }
        return new(p, Finish());
    }

    /// <summary>The full path of a program on the PATH, or null.</summary>
    public static string? Which(string name)
    {
        var ends = OperatingSystem.IsWindows() ? (Environment.GetEnvironmentVariable("PATHEXT") ?? ".EXE;.CMD;.BAT").Split(';') : [""];
        return (Environment.GetEnvironmentVariable("PATH") ?? "").Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries).Where(Path.IsPathRooted)
            .SelectMany(dir => ends.Select(e => Path.Combine(dir, name + e.ToLowerInvariant()))).FirstOrDefault(File.Exists);
    }
}

/// <summary>Runs a file of the project, for the Run button.</summary>
public static class Runner
{
    public static async Task<int?> Run(string file, Action<string, string> onLine, Action<Running> started, CancellationToken stop)
    {
        var ext = Files.Extension(file).ToLowerInvariant();
        var (folder, name) = (Path.GetDirectoryName(file)!, Path.GetFileName(file));
        async Task<int?> Go(string bin, IEnumerable<string> args, IReadOnlyDictionary<string, string>? env = null)
        {
            stop.ThrowIfCancellationRequested();
            var child = Running.Start(bin, args, folder, onLine, env);
            started(child);
            var done = await child.Done;
            return done.Code ?? throw new CodeSecException(done.Stderr);
        }
        if (Compilers.Cpp.Contains(ext))
        {
            var temp = Directory.CreateTempSubdirectory("codesec-run-").FullName;
            try
            {
                var exe = Path.Combine(temp, OperatingSystem.IsWindows() ? "program.exe" : "program");
                var how = (await Compilers.For(file, exe))!.Value;
                var made = await Go(how.Command[0], how.Command[1..], how.Env);
                return made == 0 ? await Go(exe, []) : made;
            }
            finally { try { Directory.Delete(temp, true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* still in use */ } }
        }
        return ext switch
        {
            ".js" or ".mjs" or ".cjs" => await Go("node", [name]),
            ".py" => await Go(OperatingSystem.IsWindows() ? "python" : "python3", [name]),
            ".php" or ".phtml" or ".inc" => await Go("php", [name]),
            _ => throw new CodeSecException($"No runner for {(ext == "" ? "this file" : ext)}."),
        };
    }
}

/// <summary>Finds what makes a program from a file that has to be compiled first.</summary>
public static class Compilers
{
    public static readonly string[] Cpp = [".c", ".cc", ".cpp", ".cxx", ".c++", ".ino"];
    private static Task<(string Cl, Dictionary<string, string> Env)?>? visualStudio;

    /// <summary>The command that makes the program, with gcc or clang if they are installed, else with Visual Studio. null for other files.</summary>
    public static async Task<(string[] Command, Dictionary<string, string>? Env)?> For(string file, string exe)
    {
        var ext = Files.Extension(file).ToLowerInvariant();
        if (ext == ".rs") return ([Running.Which("rustc") ?? throw new CodeSecException("Rust is not installed on this computer, so the file was not run"), file, "-o", exe], null);
        if (!Cpp.Contains(ext)) return null;
        var plain = ext == ".c";
        if ((plain ? new[] { "gcc", "clang" } : ["g++", "clang++"]).Select(Running.Which).FirstOrDefault(b => b is not null) is { } bin)
            return ([bin, .. plain ? Array.Empty<string>() : ["-std=c++20"], file, "-o", exe, .. OperatingSystem.IsWindows() ? Array.Empty<string>() : ["-lm", "-pthread"]], null);
        if (await VisualStudio() is { } vs)
            return ([vs.Cl, "/nologo", "/EHsc", "/utf-8", "/permissive-", plain ? "/std:c17" : "/std:c++20", file, $"/Fe:{exe}", $"/Fo:{Path.GetDirectoryName(exe)}{Path.DirectorySeparatorChar}"], vs.Env);
        throw new CodeSecException("No C++ compiler was found, so the file was not run. Install Visual Studio with \"Desktop development with C++\", or g++ or clang.");
    }

    /// <summary>Its C++ compiler and what that needs, or null. It is looked for once.</summary>
    public static Task<(string Cl, Dictionary<string, string> Env)?> VisualStudio() => visualStudio ??= FindVisualStudio();

    /// <summary>Visual Studio's compiler is not on the PATH. A script of it says what has to be set.</summary>
    private static async Task<(string, Dictionary<string, string>)?> FindVisualStudio()
    {
        if (!OperatingSystem.IsWindows()) return null;
        var where = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "Microsoft Visual Studio", "Installer", "vswhere.exe");
        if (!File.Exists(where)) return null;
        var found = await Running.Start(where, ["-latest", "-products", "*", "-requires", "Microsoft.VisualStudio.Component.VC.Tools.x86.x64", "-property", "installationPath", "-utf8"]).Done;
        var script = Path.Combine(found.Stdout.Split('\n')[0].Trim(), "VC", "Auxiliary", "Build", "vcvars64.bat");
        if (!File.Exists(script)) return null;
        // cmd.exe has rules of its own for quotes, so this line is given to it as it is.
        using var p = Process.Start(new ProcessStartInfo("cmd.exe", $"/d /s /c \"chcp 65001 >nul & call \"{script}\" >nul 2>&1 && set\"") { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, StandardOutputEncoding = Encoding.UTF8 })!;
        var text = await p.StandardOutput.ReadToEndAsync();
        var env = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase) { ["VSLANG"] = "1033" };
        foreach (var line in text.Split('\n').Select(l => l.TrimEnd('\r'))) if (line.IndexOf('=') is > 0 and var i) env[line[..i]] = line[(i + 1)..];
        var cl = env.GetValueOrDefault("PATH", "").Split(';').Select(d => Path.Combine(d, "cl.exe")).FirstOrDefault(File.Exists);
        return cl is null ? null : (cl, env);
    }
}
