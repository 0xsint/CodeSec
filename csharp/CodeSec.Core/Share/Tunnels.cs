using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Share;

/// <summary>A public address for a share through ngrok, which has to be installed and signed in.</summary>
public sealed class NgrokTunnel(string command, int port)
{
    private static readonly HttpClient Http = new() { Timeout = TimeSpan.FromSeconds(2) };
    private Running? child;

    private static string Find(string cmd)
    {
        if (cmd != "ngrok" || !OperatingSystem.IsWindows()) return cmd;
        var winget = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Microsoft", "WinGet");
        var packages = Path.Combine(winget, "Packages");
        string[] places = [@"C:\ngrok\ngrok.exe", Path.Combine(winget, "Links", "ngrok.exe"), .. Directory.Exists(packages) ? Directory.GetDirectories(packages, "Ngrok.Ngrok_*").Select(d => Path.Combine(d, "ngrok.exe")) : []];
        return places.FirstOrDefault(File.Exists) ?? cmd;
    }

    /// <summary>The address ngrok gave to a port, from its answers for each ngrok running here.</summary>
    public static string? AddressFor(IEnumerable<JsonNode?> answers, int port) => answers.SelectMany(a => a?["tunnels"] as JsonArray ?? [])
        .Where(t => t?["public_url"]?.ToString().StartsWith("https://", StringComparison.Ordinal) == true && (t["config"]?["addr"]?.ToString() ?? "").Has($@"(^|:){port}\/?$")).Select(t => t!["public_url"]!.ToString()).FirstOrDefault();

    public async Task<string> Start()
    {
        var cmd = Find(command);
        child = Running.Start(cmd, ["http", $"{port}", "--log=stdout"]);
        for (var i = 0; i < 30; i++) // ngrok tells its address at a local one, once it is up
        {
            await Task.Delay(500);
            if (child is not { } c) throw new CodeSecException("Sharing stopped.");
            if (c.Done.IsCompleted) throw new CodeSecException($"\"{cmd}\" exited before it came up. Is ngrok installed and on PATH, or signed in (ngrok config add-authtoken)?");
            // The second ngrok, of another CodeSec window, is at 4041, and so on.
            var answers = await Task.WhenAll(Enumerable.Range(4040, 10).Select(async p => { try { return await Http.GetFromJsonAsync<JsonNode>($"http://127.0.0.1:{p}/api/tunnels"); } catch (Exception e) when (e is HttpRequestException or OperationCanceledException or JsonException) { return null; } }));
            if (AddressFor(answers, port) is { } url) return url;
        }
        Stop();
        throw new CodeSecException("Timed out waiting for ngrok to report its public URL.");
    }
    public void Stop() { child?.Stop(); child = null; }
}

/// <summary>
/// A share under the user's own domain, through a named Cloudflare Tunnel. The domain has to be on their Cloudflare account. The
/// first time, cloudflared opens the browser to sign in there; then this makes one tunnel for this computer and points the domain
/// at it. When sharing stops, the tunnel's route to the domain is cleared. The tunnel and the DNS record stay for the next time.
/// </summary>
public sealed class DomainTunnel
{
    private readonly string folder, host, command, credentials, config, manage, cert;
    private readonly int port;
    private readonly Action<string> onStatus;
    private readonly Action onExit;
    private readonly Dictionary<string, string> env;
    private Running? child;
    private bool hasRun; // Cloudflare may know the route
    private Task<string?>? clearing;
    public bool Stopped { get; private set; }
    public int SettleMs { get; init; } = 1500;

    public DomainTunnel(string folder, string domain, int port, string command, Action<string> onStatus, Action onExit, string? home = null)
    {
        (this.folder, host, this.port, this.onStatus, this.onExit) = (folder, Normalize(domain), port, onStatus, onExit);
        this.command = command is not ("" or "cloudflared") ? command : new[] { "ProgramFiles(x86)", "ProgramFiles" }.Select(Environment.GetEnvironmentVariable).OfType<string>().Select(d => Path.Combine(d, "cloudflared", "cloudflared.exe")).FirstOrDefault(File.Exists) ?? "cloudflared"; // the installer changes PATH, which a program that was already running does not see
        (credentials, config, manage) = (Path.Combine(folder, "tunnel.json"), Path.Combine(folder, "config.yml"), Path.Combine(folder, "manage.yml"));
        cert = Environment.GetEnvironmentVariable("TUNNEL_ORIGIN_CERT") ?? Path.Combine(home ?? Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".cloudflared", "cert.pem");
        // Variables such as TUNNEL_TOKEN would make cloudflared run another tunnel than this one.
        env = Environment.GetEnvironmentVariables().Keys.Cast<string>().Where(k => !k.Has("^TUNNEL_", "i") || k.Has("^TUNNEL_ORIGIN_CERT$", "i")).ToDictionary(k => k, k => Environment.GetEnvironmentVariable(k) ?? "");
    }

    /// <summary>"https://Code.Example.com/x" becomes "code.example.com". Throws for what cannot be a public name.</summary>
    public static string Normalize(string input)
    {
        var text = input.TrimJs();
        if (text == "") throw new CodeSecException("Enter your domain first, e.g. code.example.com.");
        var name = Uri.TryCreate(text.Has(@"^[a-z]+:\/\/", "i") ? text : $"https://{text}", UriKind.Absolute, out var u) ? u.IdnHost.TrimEnd('.').ToLowerInvariant() : "";
        const string label = "[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9])?";
        return name.Length <= 253 && name.Has($@"^({label}\.)+[a-z][a-z0-9-]*[a-z0-9]$") ? name : throw new CodeSecException($"\"{text}\" is not a domain name. It should look like code.example.com.");
    }
    /// <summary>Only this name reaches the share; without one, the tunnel leads nowhere. JSON texts are valid YAML, also for Windows paths.</summary>
    private string Config(string id, bool routed) => string.Join('\n', [$"tunnel: {Quoted(id)}", $"credentials-file: {Quoted(credentials)}", "ingress:", .. routed ? new[] { $"  - hostname: {Quoted(host)}", $"    service: {Quoted($"http://127.0.0.1:{port}")}" } : [], "  - service: http_status:404", ""]);
    private static string Quoted(string s) => JsonSerializer.Serialize(s, Report.Line);
    /// <summary>The name that "route dns" says it set. It is not always the one asked for.</summary>
    public static string? Routed(string output) => JsRegex.Get(@"Added CNAME (\S+) which will route|(\S+) (?:is already configured|updated) to route").Match(output) is { Success: true } m ? (m.Groups[1].Success ? m.Groups[1] : m.Groups[2]).Value.ToLowerInvariant() : null;
    /// <summary>The part of cloudflared's output worth showing.</summary>
    private static string Reason(string output)
    {
        var lines = output.Split('\n').Select(l => l.TrimJs()).Where(l => l != "").ToList();
        var errors = lines.Where(l => l.Has(@"\bERR\b|error|failed", "i")).ToList();
        return string.Join(' ', (errors.Count > 0 ? errors : lines).TakeLast(2)).Last(500);
    }

    /// <summary>Runs cloudflared until it ends, or until its output has what it is ready with; it then keeps running.</summary>
    private async Task<Outcome> Do(string[] args, int timeout = 60_000, bool ready = false, bool cleanup = false)
    {
        if (Stopped && !cleanup) throw new CodeSecException("Sharing stopped.");
        var output = new StringBuilder();
        var up = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        // Always with our own config: the user's own may be for another tunnel.
        var p = child = Running.Start(command, ["tunnel", "--no-autoupdate", "--config", ready ? config : manage, .. args], null, (line, _) =>
        {
            lock (output) if (output.Length < 200_000) output.Append(line).Append('\n');
            if (ready && line.Contains("Registered tunnel connection", StringComparison.OrdinalIgnoreCase)) up.TrySetResult();
        }, env);
        string Said() { lock (output) return output.ToString(); }
        var first = await Task.WhenAny(p.Done, up.Task, Task.Delay(timeout));
        if (first == up.Task)
        {
            _ = p.Done.ContinueWith(_ => { if (child == p) child = null; if (!Stopped) onExit(); }, TaskScheduler.Default);
            return new(0, "", Said());
        }
        if (first != p.Done) { p.Stop(); throw new CodeSecException($"cloudflared took too long. {Reason(Said())}"); }
        if (child == p) child = null;
        var r = await p.Done;
        if (Stopped && !cleanup) throw new CodeSecException("Sharing stopped.");
        if (r.Code is null && r.Stderr != "") throw new CodeSecException(Running.Which(command) is null && !File.Exists(command) ? $"\"{command}\" was not found. Install cloudflared (winget install Cloudflare.cloudflared), or set its path in Settings." : $"Could not start \"{command}\": {r.Stderr}");
        if (ready) throw new CodeSecException($"cloudflared exited before it connected. {Reason(Said())}");
        return new(r.Code, r.Stdout, Said());
    }
    /// <summary>Its Stderr has all of the output.</summary>
    private async Task<Outcome> Must(string what, int timeout, params string[] args) => await Do(args, timeout) is var r && r.Code == 0 ? r : throw new CodeSecException($"{what} {Reason(r.Stderr)}");

    private string? SavedId() { try { return (string?)JsonNode.Parse(File.ReadAllText(credentials))?["TunnelID"]; } catch (Exception e) when (e is IOException or JsonException or InvalidOperationException) { return null; } }

    public async Task<string> Start()
    {
        Directory.CreateDirectory(folder);
        File.WriteAllText(manage, "no-autoupdate: true\n");
        if (!File.Exists(cert))
        {
            onStatus("sign in to Cloudflare in your browser and pick your domain…");
            await Must("Could not sign in to Cloudflare.", 10 * 60_000, "login");
        }
        onStatus("setting up the tunnel…");
        var id = SavedId();
        if (id is not null) // it may have been deleted in the Cloudflare dashboard
        {
            var r = await Must("Could not look up the tunnel.", 60_000, "list", "--id", id, "--output", "json");
            JsonNode? list;
            try { list = JsonNode.Parse(r.Stdout); } catch (JsonException) { throw new CodeSecException("Could not read the list of tunnels from cloudflared."); }
            if (list is not JsonArray all || !all.Any(t => (string?)t?["id"] == id)) id = null;
        }
        if (id is null)
        {
            File.Delete(credentials); // cloudflared does not overwrite it
            await Must("Could not create the tunnel.", 60_000, "create", "--credentials-file", credentials, $"codesec-{Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(4))}");
            id = SavedId() ?? throw new CodeSecException("cloudflared did not save the credentials of the new tunnel.");
        }
        onStatus($"pointing {host} at the tunnel…");
        // Without --overwrite-dns, so that a website already at this name is never replaced.
        var routed = await Must($"Could not point {host} at the tunnel. If the name is already in use, pick another one, such as a new subdomain, or remove its DNS record in Cloudflare.", 60_000, "route", "dns", id, host);
        // For a name outside the domain picked at sign-in, cloudflared appends that domain and reports success.
        if (Routed(routed.Stderr) is { } actual && actual != host)
            throw new CodeSecException($"{host} is not part of the domain you picked when signing in to Cloudflare, so cloudflared made a DNS record for {actual} instead (you can delete it in Cloudflare). To use another domain, move {cert} away and try again.");
        onStatus("connecting to Cloudflare…");
        File.WriteAllText(config, Config(id, true));
        hasRun = true;
        await Do(["run", id], 45_000, true);
        return $"https://{host}";
    }

    /// <summary>Stops it, also while it still starts, and takes the domain off the tunnel at Cloudflare. Returns the domain, or null if there was no route yet.</summary>
    public Task<string?> ClearRoute() => clearing ??= Clear();
    private async Task<string?> Clear()
    {
        Stopped = true;
        async Task End() { if (child is { } p) { p.Stop(); await Task.WhenAny(p.Done, Task.Delay(5000)); } child = null; }
        await End();
        if (!hasRun || SavedId() is not { } id) return null;
        // Cloudflare learns a tunnel's routes from cloudflared when it connects, and remembers them afterwards. So connect once more without any.
        File.WriteAllText(config, Config(id, false));
        await Do(["run", id], 10_000, true, true);
        await Task.Delay(SettleMs); // the routes are sent just after connecting
        await End();
        return host;
    }
}
