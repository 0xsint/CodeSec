using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Project;

namespace CodeSec.App;

/// <summary>Runs VS Code's extensions, for the editor in the window: the server that VSCodium has for it, which needs Node.js and brings it along.</summary>
public sealed class EditorHost : IDisposable
{
    private readonly Process process;
    public required string Token { get; init; }
    public required string Commit { get; init; }
    public required string Authority { get; init; }
    public bool HasEnded => process.HasExited;
    private EditorHost(Process p) => process = p;

    public static async Task<EditorHost> Start(string home, string data, Action onExit)
    {
        var commit = (string)JsonNode.Parse(File.ReadAllText(Path.Combine(home, "product.json")))!["commit"]!;
        var token = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24));
        Directory.CreateDirectory(data);
        var file = Path.Combine(data, $"token-{Environment.ProcessId}"); // in a file, as other programs can read command lines
        var options = new FileStreamOptions { Mode = FileMode.Create, Access = FileAccess.Write };
        if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
        await using (var f = new FileStream(file, options)) await f.WriteAsync(Encoding.ASCII.GetBytes(token));
        var p = new Process
        {
            EnableRaisingEvents = true,
            StartInfo = new(Path.Combine(home, OperatingSystem.IsWindows() ? "node.exe" : "node"), [
                Path.Combine(home, "out", "server-main.js"), "--host", "127.0.0.1", "--port", "47831-47850", "--connection-token-file", file,
                "--server-data-dir", data, "--extensions-dir", Path.Combine(data, "extensions"), "--telemetry-level", "off", "--accept-server-license-terms"])
            { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true },
        };
        var log = new StringBuilder();
        var port = new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously);
        void Read(string? line)
        {
            lock (log)
            {
                if (line is null || log.Length > 20000) return;
                log.Append(line).Append('\n');
                var text = log.ToString();
                // It reads the token file between the two messages.
                if (System.Text.RegularExpressions.Regex.Match(text, @"listening on ([0-9]+)") is { Success: true } m && text.Contains("agent started")) port.TrySetResult(int.Parse(m.Groups[1].Value));
            }
        }
        p.OutputDataReceived += (_, e) => Read(e.Data);
        p.ErrorDataReceived += (_, e) => Read(e.Data);
        p.Exited += (_, _) => { if (!port.TrySetException(new CodeSecException($"The extension server stopped. {log}"))) onExit(); };
        try
        {
            p.Start();
            Together.Bind(p);
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            return new(p) { Token = token, Commit = commit, Authority = $"127.0.0.1:{await port.Task.WaitAsync(TimeSpan.FromSeconds(30))}" };
        }
        catch { End(p); throw; }
        finally { File.Delete(file); }
    }

    /// <summary>Installs a .vsix, as "Install from VSIX" does.</summary>
    public static async Task Install(string home, string data, string file)
    {
        var r = await Running.Start(Path.Combine(home, OperatingSystem.IsWindows() ? "node.exe" : "node"), [Path.Combine(home, "out", "server-main.js"), "--server-data-dir", data, "--extensions-dir", Path.Combine(data, "extensions"),
            "--telemetry-level", "off", "--accept-server-license-terms", "--install-extension", file, "--force"]).Done;
        if (r.Code != 0 || !r.Stdout.Contains("successfully installed")) throw new CodeSecException($"The editor did not take the extension. {r.Stderr.Trim()}{r.Stdout.Trim()}");
    }

    /// <summary>The address of the page for a folder.</summary>
    public string Url(string origin, string? folder, Dictionary<string, object?> extra)
    {
        extra["authority"] = Authority; extra["token"] = Token; extra["commit"] = Commit; extra["parent"] = "*";
        extra["folder"] = folder is null ? null : "/" + ProjectFiles.Slashes(folder).TrimStart('/');
        return $"{origin}/index.html#{Uri.EscapeDataString(JsonSerializer.Serialize(extra))}";
    }
    private static void End(Process p) { try { p.Kill(true); } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ } }
    public void Dispose() => End(process);
}
