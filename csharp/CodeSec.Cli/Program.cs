using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core;
using CodeSec.Core.Extensions;
using CodeSec.Core.Project;
using CodeSec.Core.Engine;
using CodeSec.Core.Remote;
using CodeSec.Core.Share;

// CodeSec without its window, for a server or a build.
const string Help = """
    codesec <command> [folder] [options]      (folder: the current one unless given)

      scan        find vulnerable code           --json, --fail (exit 1 on findings)
      lint        find code that cannot compile
      report      write codesec-report.md        --sarif for codesec-report.sarif
      map         describe the project: routes, inputs, dependencies
      deps        check dependencies for known CVEs (sends names and versions to osv.dev)
      build|test  run the project's build or tests
      share       edit the project in a browser  --write to allow changes, --port N
      config      show the settings it uses
      convert     turn a VS Code extension into C#:  convert <folder or .vsix> [new folder]
                                              or shows one file in C#:  convert <file.js>
    """;

Console.OutputEncoding = new UTF8Encoding(false);
var plain = args.Where((a, i) => !a.StartsWith("--", StringComparison.Ordinal) && (i == 0 || args[i - 1] != "--port")).ToArray();
var command = plain.ElementAtOrDefault(0) ?? "help";
var root = Path.GetFullPath(plain.ElementAtOrDefault(1) ?? ".");
bool Flag(string name) => args.Contains($"--{name}");
int Port() => Array.IndexOf(args, "--port") is >= 0 and var i && int.TryParse(args.ElementAtOrDefault(i + 1), out var n) ? n : 0;
var version = typeof(Report).Assembly.GetName().Version!.ToString(3);
// The folder this program is in; Kit puts the settings and the pages of a share beside it.
var home = Path.GetDirectoryName(Environment.ProcessPath)!;
// Or it is the one that the installer for Windows puts into bin/ of the app, and uses the app's pages and settings.
var app = OperatingSystem.IsWindows() && Path.GetFileName(home).Equals("bin", StringComparison.OrdinalIgnoreCase) && File.Exists(Path.Combine(home, "..", "ui", "guest.html")) ? Path.GetFullPath(Path.Combine(home, "..")) : null;

try { return await Run(); }
catch (Exception e) when (e is CodeSecException or IOException or HttpRequestException) { Console.Error.WriteLine(e.Message); return 1; }

async Task<int> Run()
{
    if (command == "help") { Console.WriteLine(Help); return 0; }
    if (command == "version") { _ = System.Security.Cryptography.RandomNumberGenerator.GetInt32(2); /* fails without OpenSSL, which the rest needs */ Console.WriteLine(version); return 0; }
    if (command == "config") { Console.WriteLine(Config().ToJsonString(Report.Json)); return 0; }
    if (command == "convert") return await Convert();
    // The next three are not for people: the app uses them for a folder opened on the server.
    if (command == "agent")
    {
        WidenPath();
        await using var output = Console.OpenStandardOutput();
        Console.SetOut(Console.Error); // stdout is for messages only
        using var hangup = OperatingSystem.IsWindows() ? null : PosixSignalRegistration.Create(PosixSignal.SIGHUP, _ => Environment.Exit(0));
        await Agent.Serve(Console.OpenStandardInput(), output, home);
        return 0;
    }
    if (command == "relay") return await Relay(Port(), Flag("six"));
    if (command is not ("scan" or "report" or "lint" or "map" or "deps" or "build" or "test" or "share" or "claude")) throw new CodeSecException($"Unknown command \"{command}\".\n\n{Help}");
    if (!Directory.Exists(root)) throw new CodeSecException($"Not a folder: {root}");
    if (command == "claude") { WidenPath(); return await Attached(LintTools.Which("claude"), args[2..], "Claude Code is not installed on the server. See https://code.claude.com/docs/en/setup"); }
    if (command is "build" or "test")
    {
        var line = (string?)Config()[command]?["command"] is { Length: > 0 } own ? own : Shell.Detect(root, command) ?? throw new CodeSecException($"No {command} command was found for this project.");
        Console.WriteLine($"$ {line}");
        return OperatingSystem.IsWindows() ? await Attached("cmd.exe", null, "", $"/d /s /c \"{line}\"") : await Attached("/bin/sh", ["-c", line], "");
    }
    if (command == "share") return await Share();

    var settings = Config();
    string[] Many(string name) => [.. settings[name]!.AsArray().Select(x => (string)x!)];
    var r = await ProjectScan.Full(root, null, Many("exclude"), Many("disabledRules"), (string?)settings["minimumSeverity"], command == "lint", LintTools.Which("node"), _ => { }, CancellationToken.None);
    if (command == "lint") return await PrintProblems(r, (bool?)settings["lint"]?["compilers"] ?? true);
    if (command == "map")
    {
        string[] order = ["critical", "high", "medium", "low"];
        Console.WriteLine(ProjectMap.Markdown(r.Info, [.. r.Results.Select(f => new FileCount(f.File, f.Findings.Count, order[f.Findings.Min(x => Array.IndexOf(order, x.Severity))])).OrderByDescending(f => f.Count)], null));
        return 0;
    }
    if (command == "deps")
    {
        var known = Osv.Queryable(r.Info.Deps);
        Console.WriteLine(known.Count == 0 ? "No dependencies with a concrete version were found." : Osv.Markdown(await Osv.Query(known, (string)settings["cve"]!["endpoint"]!), known.Count));
        return 0;
    }
    if (command == "report")
    {
        var file = Path.Combine(root, Flag("sarif") ? "codesec-report.sarif" : "codesec-report.md");
        File.WriteAllText(file, Flag("sarif") ? Report.ToSarif(r.Results, version) : Report.ToMarkdown(r.Results));
        Console.WriteLine($"wrote {file}");
        return 0;
    }
    if (Flag("json")) Console.WriteLine(JsonSerializer.Serialize(r.Results, Report.Json));
    else
    {
        foreach (var (file, findings) in r.Results) foreach (var f in findings) Console.WriteLine($"{f.Severity.ToUpperInvariant(),-8} {file}:{f.Line + 1}  {f.Title} [{f.RuleId}]");
        Console.WriteLine($"{r.Results.Sum(x => x.Findings.Count)} finding(s), {r.Count} file(s) scanned");
    }
    return Flag("fail") && r.Results.Count > 0 ? 1 : 0;
}

JsonObject Config()
{
    if (app is not null)
    {
        var own = new Settings(Environment.GetEnvironmentVariable("CODESEC_DATA") is { Length: > 0 } d ? d : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "CodeSec-cs"));
        own.Read();
        return own.Now;
    }
    var s = new Settings(home);
    try { s.Use(JsonNode.Parse(File.ReadAllText(Path.Combine(home, "config.json"))) as JsonObject ?? []); } catch (Exception e) when (e is IOException or JsonException) { /* the defaults */ }
    return s.Now;
}

// npm and Claude Code are often only on the PATH of an interactive login.
void WidenPath() => Environment.SetEnvironmentVariable("PATH", string.Join(Path.PathSeparator, new[] { Environment.GetEnvironmentVariable("PATH"), Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local", "bin") }.Where(p => !string.IsNullOrEmpty(p))));

/// A program that has this one's input and output.
async Task<int> Attached(string? program, string[]? with, string missing, string? line = null)
{
    if (program is null) { Console.Error.WriteLine(missing); return 127; }
    var info = line is null ? new System.Diagnostics.ProcessStartInfo(program, with!) : new System.Diagnostics.ProcessStartInfo(program, line);
    info.WorkingDirectory = root;
    info.UseShellExecute = false;
    using var child = System.Diagnostics.Process.Start(info)!;
    void End(PosixSignalContext c) { c.Cancel = true; try { child.Kill(true); } catch (InvalidOperationException) { /* it had ended */ } }
    using var a = PosixSignalRegistration.Create(PosixSignal.SIGHUP, End);
    using var b = PosixSignalRegistration.Create(PosixSignal.SIGTERM, End);
    using var c = PosixSignalRegistration.Create(PosixSignal.SIGINT, x => x.Cancel = true); // the child gets it too, and decides
    await child.WaitForExitAsync();
    return child.ExitCode;
}

// stdin and stdout to a port of this machine
static async Task<int> Relay(int port, bool six)
{
    using var socket = new Socket(six ? AddressFamily.InterNetworkV6 : AddressFamily.InterNetwork, SocketType.Stream, ProtocolType.Tcp) { NoDelay = true };
    try { await socket.ConnectAsync(six ? "::1" : "127.0.0.1", port); } catch (SocketException) { return 1; }
    await using var net = new NetworkStream(socket);
    await using var output = Console.OpenStandardOutput();
    async Task Up() { await Console.OpenStandardInput().CopyToAsync(net); socket.Shutdown(SocketShutdown.Send); }
    async Task Down() { var b = new byte[65536]; while (await net.ReadAsync(b) is > 0 and var n) { await output.WriteAsync(b.AsMemory(0, n)); await output.FlushAsync(); } }
    _ = Task.Run(Up);
    try { await Down(); } catch (IOException) { /* the other side went away */ }
    return 0;
}

async Task<int> PrintProblems(ScanResult r, bool compilers)
{
    var check = compilers ? await new LintTools.Checker().Check(root, r.ToCheck, CancellationToken.None) : [];
    var (compiled, n) = (check.Select(c => c.File).ToHashSet(), 0);
    void Print(string file, Problem p) { n++; Console.WriteLine($"{p.Severity,-8} {file}:{p.Line + 1}:{p.Col + 1}  {p.Message}"); }
    // A real compiler's word on syntax replaces the built-in guess.
    foreach (var f in r.Problems) foreach (var p in f.Problems) if (p.Code != "syntax" || !compiled.Contains(f.File)) Print(f.File, p);
    foreach (var f in check) foreach (var p in f.Problems) Print(f.File, p);
    Console.WriteLine($"{n} problem(s)");
    return 0;
}

async Task<int> Share()
{
    // This server may face the internet, so only an SSH tunnel leads here.
    var secrets = Config()["collab"]?["secrets"] is JsonArray s ? s.Select(x => (string)x!).ToArray() : [];
    var server = new ShareServer(root, new(app ?? home, !Flag("write"), false, () => secrets, new NoVix(), (_, _) => { }, () => { }, true));
    await server.Start(Port());
    if (app is not null) Console.WriteLine($"Sharing {root} ({(Flag("write") ? "can be edited" : "read only")}) on this computer. Open http://127.0.0.1:{server.Port}/?token={server.Token}\n\nCtrl+C stops sharing.");
    else Console.WriteLine($"Sharing {root} ({(Flag("write") ? "can be edited" : "read only")}). On your computer, run\n\n  ssh -L {server.Port}:127.0.0.1:{server.Port} {Environment.UserName}@<this server>\n\nand open http://127.0.0.1:{server.Port}/?token={server.Token}\n\nCtrl+C stops sharing.");
    var end = new TaskCompletionSource();
    Console.CancelKeyPress += (_, e) => { e.Cancel = true; end.TrySetResult(); };
    await end.Task;
    await server.Close();
    return 0;
}

async Task<int> Convert()
{
    if (plain.Length < 2) throw new CodeSecException("Which extension? Give its folder or .vsix file.");
    if (root.EndsWith("js", StringComparison.OrdinalIgnoreCase) && File.Exists(root)) { Console.Write(ExtensionConverter.One(root)); return 0; }
    var made = await ExtensionConverter.Convert(root, plain.ElementAtOrDefault(2) ?? $"{(root.EndsWith(".vsix", StringComparison.OrdinalIgnoreCase) ? root[..^5] : root.TrimEnd('/', '\\'))}-csharp", Console.WriteLine);
    ExtensionConverter.Pack(made.Folder, $"{made.Folder}.vsix");
    foreach (var k in made.Kept) Console.WriteLine($"still JavaScript: {k.File} ({k.Reason})");
    Console.WriteLine($"{made.Name}: {made.Converted.Count} file(s) are C# now, {made.Kept.Count} stayed JavaScript\nwrote {made.Folder}\nwrote {made.Folder}.vsix, for \"Install from VSIX\"");
    return 0;
}

/// <summary>There is no model where this runs.</summary>
internal sealed class NoVix : IGuestAi
{
    public bool Enabled => false;
    public Task<string> Ask(GuestAsker by, string session, string text, (string Name, string Text)? file, Action<string, string> tell, CancellationToken stop) => throw new CodeSecException("Vix is not available here.");
    public void Forget(string session) { }
}
