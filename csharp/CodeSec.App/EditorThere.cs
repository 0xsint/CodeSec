using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core;
using CodeSec.Core.Project;
using CodeSec.Core.Remote;

namespace CodeSec.App;

/// <summary>
/// The extension server (see EditorHost) for a project on a server or in a container. It runs over there, so that extensions, the
/// terminal, Git and search work on the files where they are. It only listens on that machine's own loopback address; this computer
/// reaches it through the connection, and it ends with that connection.
/// </summary>
public sealed class EditorThere(string home, string data, IWindow window)
{
    private const string Site = "https://github.com/VSCodium/vscodium/releases/download";
    // Takes the token over stdin, starts the server, and ends it when the connection does.
    private const string Runner = """
        const { spawn } = require('child_process');
        const fs = require('fs');
        const path = require('path');
        const [home, data] = process.argv.slice(1);
        fs.mkdirSync(data, { recursive: true });
        const file = path.join(data, `token-${process.pid}`);
        let child = null;
        let text = '';
        const forget = () => fs.rmSync(file, { force: true });
        const end = () => { forget(); if (child) { try { process.kill(-child.pid, 'SIGTERM'); } catch {} } setTimeout(() => { if (child) { try { process.kill(-child.pid, 'SIGKILL'); } catch {} } process.exit(0); }, 1500); };
        process.stdin.on('data', (d) => {
          if (child) return;
          text += d;
          if (!text.includes('\n')) return;
          fs.writeFileSync(file, text.trim(), { mode: 0o600 });
          child = spawn(process.execPath, [path.join(home, 'out', 'server-main.js'), '--host', '127.0.0.1', '--port', '0', '--connection-token-file', file, '--server-data-dir', data, '--extensions-dir', path.join(data, 'extensions'), '--telemetry-level', 'off', '--accept-server-license-terms'], { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
          child.stdout.on('data', (o) => { process.stdout.write(o); if (String(o).includes('agent started')) forget(); });
          child.on('exit', (code) => { forget(); process.exit(code || 1); });
        });
        process.stdin.on('end', end); process.stdin.on('close', end);
        for (const s of ['SIGHUP', 'SIGTERM', 'SIGINT']) process.on(s, end);
        process.stdout.on('error', end);
        """;

    private sealed record Running(string Authority, string Token);
    private sealed class Attempt(object of) { public object Of => of; public Task<Running?> Ready { get; set; } = null!; public Action Stop { get; set; } = () => { }; public string Told { get; set; } = ""; }
    private readonly HashSet<string> declined = [];
    private Attempt? current;

    public void Stop() { var old = current; current = null; old?.Stop(); }

    /// <summary>What the page needs to show it, or why it shows the classic editor.</summary>
    public async Task<object?> Start((string Id, string Label, string Root, string Bin, Place Place, object Same) at, JsonNode? options, string origin, Dictionary<string, string?> shared)
    {
        if (declined.Contains(at.Id)) return new { server = true };
        if (current is not { } mine || mine.Of != at.Same)
        {
            Stop();
            mine = current = new(at.Same);
            mine.Ready = Begin(mine, at);
        }
        Running? there;
        try { there = await mine.Ready; }
        catch (Exception e)
        {
            if (current != mine) return new { stale = true };
            current = null;
            return new { server = true, why = $"The new editor could not start on {at.Id}, so this is the classic one. {e.Message}" };
        }
        if (current != mine) return new { stale = true };
        if (there is null) { current = null; return new { server = true }; }
        bool Set(string name) => (bool?)options?[name] ?? false;
        var page = new { authority = there.Authority, token = there.Token, commit = Product.Commit, parent = "*", folder = $"/{at.Root.TrimStart('/')}", light = Set("light"), ai = Set("ai"), vix = Set("vix"), shared, look = Look.Colours, hide = Look.Merged, context = true, where = at.Id };
        return new { url = $"{origin}/index.html#{Uri.EscapeDataString(JsonSerializer.Serialize(page))}", origin, root = at.Label };
    }

    private (string Version, string Commit) Product
    {
        get { var p = JsonNode.Parse(File.ReadAllText(Path.Combine(home, "vscode-server", "product.json")))!; return ((string)p["version"]!, (string)p["commit"]!); }
    }

    private async Task<Running?> Begin(Attempt mine, (string Id, string Label, string Root, string Bin, Place Place, object Same) at)
    {
        void Tell(string text) { if (current == mine && mine.Told != text) window.Send("problem", mine.Told = text); }
        var place = at.Place;
        if (await Install(place, at.Id, Tell) is not { } folder) return null;
        Tell("Starting the editor on the server…");
        var token = Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(24));
        // A login shell, so that extensions find the programs the user has there.
        var child = await place.Start(Place.Login($"exec {Place.Quote($"{folder}/node")} -e {Place.Quote(Runner.Replace("\r", ""))} {Place.Quote(folder)} {Place.Quote($"{Place.Parent(folder)}/vscode-data")}"));
        PortForward? way = null;
        var stopped = false;
        void End()
        {
            if (stopped) return;
            stopped = true;
            way?.Dispose();
            try { child.In.Close(); } catch (Exception e) when (e is IOException or InvalidOperationException or ObjectDisposedException) { /* it had ended */ }
        }
        mine.Stop = End;
        try
        {
            var (log, port) = (new StringBuilder(), new TaskCompletionSource<int>(TaskCreationOptions.RunContinuationsAsynchronously));
            void Read(string d)
            {
                lock (log)
                {
                    if (log.Length < 20000) log.Append(d);
                    var text = log.ToString();
                    if (System.Text.RegularExpressions.Regex.Match(text, "listening on ([0-9]+)") is { Success: true } m && text.Contains("agent started")) port.TrySetResult(int.Parse(m.Groups[1].Value));
                }
            }
            _ = Follow(child.Out, Read);
            _ = Follow(child.Err, Read);
            _ = child.Done.ContinueWith(t =>
            {
                lock (log) port.TrySetException(new CodeSecException($"The extension server stopped (code {t.Result}). {(log.ToString().Trim() is { Length: > 400 } l ? l[^400..] : log.ToString().Trim())}"));
                var was = stopped;
                End();
                if (!was && current == mine) { current = null; window.Send("vscode-stopped", new { root = at.Label }); }
            }, TaskScheduler.Default);
            await child.In.WriteAsync(Encoding.ASCII.GetBytes($"{token}\n"));
            await child.In.FlushAsync();
            var there = await port.Task.WaitAsync(TimeSpan.FromSeconds(60));
            // The name and port stay the same for a server, as VS Code remembers trust and open files by them.
            var hash = Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(at.Id)));
            Task<PortForward> Open(int here) => PortForward.Open(() => place.Tunnel(there, at.Bin), here, false);
            try { way = await Open(48000 + (Convert.ToInt32(hash[..6], 16) % 1000)); } catch (CodeSecException e) when (e.Message.StartsWith("Port ", StringComparison.Ordinal)) { way = await Open(0); }
            if (stopped) { way.Dispose(); throw new CodeSecException("The extension server stopped."); }
            return new($"s{hash[..16]}.localhost:{way.Port}", token); // *.localhost is always this computer
        }
        catch (TimeoutException) { End(); throw new CodeSecException("The extension server did not start in time."); }
        catch { End(); throw; }
    }
    private static async Task Follow(Stream from, Action<string> say)
    {
        var buffer = new byte[8192];
        try { while (await from.ReadAsync(buffer) is > 0 and var n) say(Encoding.UTF8.GetString(buffer, 0, n)); } catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException) { /* it ended */ }
    }

    /// <summary>Installs into ~/.codesec/vscode-VERSION unless it is there. null if the user does not want that.</summary>
    private async Task<string?> Install(Place place, string id, Action<string> tell)
    {
        var (version, commit) = Product;
        var parent = Place.Join(await place.RealPath("."), ".codesec");
        var folder = $"{parent}/vscode-{version}";
        if (await place.Stat($"{folder}/complete") is not null) return folder;
        if (!window.Ask($"Set up the new editor on {id}?", "It needs VS Code's extension server over there, so that extensions, the terminal and Git work on the server's files. CodeSec downloads VSCodium's (about 80 MB) to this computer, checks it, and puts it into ~/.codesec there. It runs only while you are connected and cannot be reached from outside the server.", "Set up", "Use the classic editor")) { declined.Add(id); return null; }
        var machine = (await Kit.Machine(place)).Replace("linux-musl", "alpine").Replace("osx", "darwin");
        var archive = await Archive(version, machine, tell);
        await place.MakeFolders(parent);
        var (file, q) = ($"{parent}/vscode-{version}.tar.gz", Place.Quote(folder));
        await Kit.Send(place, archive, file, tell, "Copying the editor to the server…");
        tell("Unpacking the editor on the server…");
        var r = await place.Exec(Place.Plain($"rm -rf {q} && mkdir -p {q} && gzip -dc {Place.Quote(file)} | (cd {q} && tar -xf - --strip-components=1); rm -f {Place.Quote(file)}; cd {q} && ./node --version && cat product.json"));
        if (!r.Stdout.StartsWith('v')) throw new CodeSecException($"The extension server does not run there: {(r.Stderr.Trim() is { Length: > 0 } why ? why.Split('\n')[^1] : "no reason was given")}");
        if (!r.Stdout.Contains(commit)) throw new CodeSecException("The extension server is of another version than the editor.");
        await place.Write($"{folder}/complete", "yes"u8.ToArray()); // last: only a complete copy counts
        return folder;
    }

    /// <summary>The server's archive on this computer: downloaded once, and checked each time.</summary>
    private async Task<string> Archive(string version, string machine, Action<string> tell)
    {
        var name = $"vscodium-reh-{machine}-{version}.tar.gz";
        var folder = Directory.CreateDirectory(Path.Combine(data, "vscode-remote")).FullName;
        var file = Path.Combine(folder, name);
        static string Print(string f) { using var s = File.OpenRead(f); return Convert.ToHexStringLower(SHA256.HashData(s)); }
        if (File.Exists(file) && File.Exists($"{file}.sha256") && File.ReadAllText($"{file}.sha256") == Print(file)) return file;
        using var http = new HttpClient { Timeout = Timeout.InfiniteTimeSpan };
        async Task<HttpResponseMessage> Get(string what)
        {
            var r = await http.GetAsync($"{Site}/{version}/{what}", HttpCompletionOption.ResponseHeadersRead);
            return r.IsSuccessStatusCode ? r : throw new CodeSecException($"Could not download the extension server: {(int)r.StatusCode}");
        }
        var sum = (await (await Get($"{name}.sha256")).Content.ReadAsStringAsync()).Trim().Split(' ', '\t')[0];
        if (sum.Length != 64 || !sum.All(char.IsAsciiHexDigitLower)) throw new CodeSecException("The extension server has no checksum to check it with.");
        using var answer = await Get(name);
        var total = answer.Content.Headers.ContentLength ?? 0;
        await using (var from = await answer.Content.ReadAsStreamAsync())
        await using (var to = File.Create(file))
        {
            var (buffer, done) = (new byte[262144], 0L);
            while (await from.ReadAsync(buffer) is > 0 and var n) { await to.WriteAsync(buffer.AsMemory(0, n)); done += n; tell($"Downloading the editor's server… {(total > 0 ? $"{100 * done / total}%" : $"{done >> 20} MB")}"); }
        }
        if (Print(file) != sum) { File.Delete(file); throw new CodeSecException("The download of the extension server is damaged. Try again."); }
        File.WriteAllText($"{file}.sha256", sum);
        return file;
    }
}
