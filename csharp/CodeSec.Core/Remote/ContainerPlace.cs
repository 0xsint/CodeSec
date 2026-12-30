using System.Diagnostics;
using System.Globalization;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Project;

namespace CodeSec.Core.Remote;

/// <summary>
/// A container of Docker or Podman, or WSL, offered the way a server is: the same window browses it and the same agent runs in it. All of
/// it goes through the docker, podman or wsl.exe program on this computer.
/// </summary>
/// <param name="prefix">The arguments of `file` that run a program over there, with a terminal or without.</param>
public sealed class ContainerPlace(string id, string file, Func<bool, string[]> prefix) : Place(id)
{
    private readonly HashSet<Process> children = []; // what was started over there and still runs
    private volatile bool closed;

    public override bool Container => true;
    public override bool Alive => !closed;
    private string Way => $"{file}\0{string.Join('\0', prefix(false))}";
    /// <summary>Whether it leads to the same place.</summary>
    public bool Same(Place? other) => other is ContainerPlace { closed: false } c && c.Way == Way;

    private Process Open(string script)
    {
        if (closed) throw new CodeSecException("Disconnected.");
        var info = new ProcessStartInfo(file, [.. prefix(false), "sh", "-c", script]) { CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true };
        Process p;
        try { p = Process.Start(info)!; } catch (System.ComponentModel.Win32Exception e) { throw new CodeSecException($"Could not start {Path.GetFileName(file)}: {e.Message}"); }
        lock (children) children.Add(p);
        return p;
    }
    private static void Kill(Process p) { try { p.Kill(true); } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ } }

    /// <summary>Runs a script. `input` writes to it, `output` reads from it.</summary>
    private async Task<(int Code, string Error)> Run(string script, Func<Stream, Task>? input, Func<Stream, Task> output)
    {
        var p = Open(script);
        try
        {
            using var error = new MemoryStream();
            var reading = Task.WhenAll(output(p.StandardOutput.BaseStream), p.StandardError.BaseStream.CopyToAsync(error));
            try { if (input is not null) await input(p.StandardInput.BaseStream); p.StandardInput.Close(); } catch (IOException) { /* it ended early; its exit code says why */ }
            await reading;
            await p.WaitForExitAsync();
            return (p.ExitCode, Encoding.UTF8.GetString(error.ToArray()));
        }
        finally { lock (children) children.Remove(p); Kill(p); p.Dispose(); }
    }
    private async Task<byte[]> Do(string script, string path, Func<Stream, Task>? input, params string[] more)
    {
        using var said = new MemoryStream();
        var (code, error) = await Run($"set -- {string.Join(' ', more.Prepend(path).Select(Quote))}; {script}", input, o => o.CopyToAsync(said));
        return code == 0 ? said.ToArray() : throw Wrong(code, error, path);
    }
    private static CodeSecException Wrong(int code, string error, string path)
    {
        var why = error.Trim() is { Length: > 0 } said ? said.Split('\n')[^1] : $"exit code {code}";
        return JsRegex.Get("No such file|can't cd to", "i").IsMatch(why) ? new NotThereException($"Not found: {path}") : new CodeSecException(why);
    }
    private static RemoteStat Parse(string line)
    {
        var p = line.Trim().Split(' ');
        var type = (int.Parse(p[0], NumberStyles.HexNumber) & 0xf000) switch { 0x4000 => "dir", 0xa000 => "link", 0x8000 => "file", _ => "other" };
        return new(type, long.Parse(p[1]), long.Parse(p[2]));
    }

    public override async Task<string> RealPath(string path)
    {
        var said = Encoding.UTF8.GetString(await Do(path == "." ? "cd && pwd -P" : "cd \"$1\" && pwd -P", path, null));
        return said.EndsWith('\n') ? said[..^1] : said;
    }
    public override async Task<RemoteStat?> Stat(string path)
    {
        try { return Parse(Encoding.UTF8.GetString(await Do("stat -L -c \"%f %s %Y\" -- \"$1\"", path, null))); } catch (NotThereException) { return null; }
    }
    public override async Task<List<RemoteEntry>> ReadFolder(string path)
    {
        // A pattern that matches nothing stays as it is and stat reports it; that is not an error here.
        var text = Encoding.UTF8.GetString(await Do("cd \"$1\" && { stat -c \"%f %s %Y %n\" -- ./* ./.[!.]* ./..?* 2>/dev/null || true; }", path, null));
        var all = new List<RemoteEntry>();
        foreach (var line in text.Split('\n'))
        {
            var m = JsRegex.Get(@"^([0-9a-f]+ \d+ -?\d+) \.\/(.+)$", "").Match(line);
            if (m.Success) { var st = Parse(m.Groups[1].Value); all.Add(new(m.Groups[2].Value, st.Type, st.Size, st.Mtime)); }
        }
        return all;
    }
    public override Task<byte[]> Read(string path) => Do("cat -- \"$1\"", path, null);
    protected override Task Put(string path, byte[] bytes) => Do("cat > \"$1\"", path, i => i.WriteAsync(bytes).AsTask());
    public override Task MakeFolder(string path) => Do("mkdir -- \"$1\"", path, null);
    public override Task RemoveFolder(string path) => Do("rmdir -- \"$1\"", path, null);
    public override Task Remove(string path) => Do("rm -- \"$1\"", path, null);
    public override Task Rename(string from, string to) => Do("mv -- \"$1\" \"$2\"", from, null, to);
    public override async Task Download(string path, string local)
    {
        await using var to = File.Create(local);
        var (code, error) = await Run($"cat -- {Quote(path)}", null, o => o.CopyToAsync(to));
        if (code != 0) throw Wrong(code, error, path);
    }
    public override async Task Upload(string local, string path)
    {
        await using var from = File.OpenRead(local);
        var (code, error) = await Run($"cat > {Quote(path)}", i => from.CopyToAsync(i), o => o.CopyToAsync(Stream.Null));
        if (code != 0) throw Wrong(code, error, path);
    }

    public override async Task<Outcome> Exec(string command)
    {
        using var said = new MemoryStream();
        var (code, error) = await Run(command, null, o => o.CopyToAsync(said));
        return new(code, Encoding.UTF8.GetString(said.ToArray()), error);
    }
    public override Task<RemoteProcess> Start(string command)
    {
        var p = Open(command);
        async Task<int> Ended() { await p.WaitForExitAsync(); lock (children) children.Remove(p); return p.ExitCode; }
        return Task.FromResult(new RemoteProcess(p.StandardInput.BaseStream, p.StandardOutput.BaseStream, p.StandardError.BaseStream, Ended(), () => Kill(p)));
    }
    public override async Task<(Stream In, Stream Out)> Tunnel(int port, string bin, bool six = false)
    {
        var p = await Start($"exec {Quote(bin)} relay --port {port}{(six ? " --six" : "")}");
        _ = Follow(p.Err, _ => { });
        return (p.In, p.Out);
    }

    private sealed class Terminal(PtyTerminal t) : IRemoteShell
    {
        public void Write(string data) => t.Write(data);
        public void Resize(int cols, int rows) => t.Resize(cols, rows);
        public void End() => t.Stop();
    }
    public override async Task<IRemoteShell> Shell(int cols, int rows, string? command, Action<string> onData, Action<int> onExit)
    {
        if (closed) throw new CodeSecException("Disconnected.");
        var t = new PtyTerminal(onData, onExit);
        await t.Start(file, [.. prefix(true), "sh", "-c", command ?? "cd; if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi"], Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), cols, rows);
        return new Terminal(t);
    }

    public override void Dispose()
    {
        closed = true;
        lock (children) foreach (var p in children) Kill(p);
    }
}

public sealed record ContainerInfo(string Kind, string Id, string Name, string Image, bool Running, string Folder);

/// <summary>Finds the containers and WSL of this computer.</summary>
public static class Containers
{
    private static List<(string Name, string File)> Engines => [.. new[] { "docker", "podman" }.Select(n => (n, Running.Which(n))).Where(e => e.Item2 is not null).Select(e => (e.n, e.Item2!))];
    private static string Engine(string name) => Engines.Find(e => e.Name == name).File ?? throw new CodeSecException($"{name} was not found on this computer.");

    private static async Task<string> Checked(string file, string[] args, int seconds = 120)
    {
        var p = Running.Start(file, args);
        if (await Task.WhenAny(p.Done, Task.Delay(seconds * 1000)) != p.Done) p.Stop();
        var r = await p.Done;
        return r.Code == 0 ? r.Stdout : throw new CodeSecException(r.Stderr.Trim() is { Length: > 0 } why ? why.Split('\n')[^1] : $"{Path.GetFileName(file)} failed (exit code {r.Code}).");
    }

    /// <summary>One line of `docker ps --format json`, or of Podman's.</summary>
    public static ContainerInfo Describe(string engine, JsonNode c)
    {
        static string First(JsonNode? n) => n is JsonArray a ? a.Count > 0 ? a[0]!.ToString() : "" : n?.ToString() ?? "";
        var folder = c["Labels"] switch
        {
            JsonObject o => o["devcontainer.local_folder"]?.ToString(),
            JsonValue v => v.ToString().Split(',').Select(l => l.Split('=', 2)).FirstOrDefault(l => l[0] == "devcontainer.local_folder")?.ElementAtOrDefault(1),
            _ => null,
        };
        return new(engine, (c["ID"] ?? c["Id"])?.ToString() ?? "", First(c["Names"]).Split(',')[0], c["Image"]?.ToString() ?? "", JsRegex.Get("^(running|up)", "i").IsMatch((c["State"] ?? c["Status"])?.ToString() ?? ""), folder ?? "");
    }
    /// <summary>What `wsl --list --quiet` prints, without Docker's own distributions.</summary>
    public static List<string> Distros(byte[] said) => [.. Encoding.Unicode.GetString(said).TrimStart('\ufeff').Split('\n').Select(s => s.Trim('\r', ' ', '\0')).Where(s => s != "" && !s.StartsWith("docker-desktop", StringComparison.Ordinal))];

    /// <summary>All of them, and which program did not answer, and why.</summary>
    public static async Task<(List<ContainerInfo> Items, List<string> Notes)> Discover()
    {
        var (items, notes, engines) = (new List<ContainerInfo>(), new List<string>(), Engines);
        async Task Of(string name, string file)
        {
            try
            {
                var found = (await Checked(file, ["ps", "-a", "--format", "{{json .}}"], 15)).Split('\n').Where(l => l.Trim() != "").Select(l => Describe(name, JsonNode.Parse(l)!)).ToList();
                lock (items) items.AddRange(found);
            }
            catch (Exception e) when (e is CodeSecException or JsonException) { lock (notes) notes.Add($"{name} did not answer. Is it running? ({e.Message.Slice(0, 200)})"); }
        }
        async Task Wsl()
        {
            if (!OperatingSystem.IsWindows() || Running.Which("wsl") is not { } file) return;
            using var p = Process.Start(new ProcessStartInfo(file, ["--list", "--quiet"]) { CreateNoWindow = true, UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true })!;
            using var limit = new CancellationTokenSource(15_000);
            using var said = new MemoryStream();
            try { await p.StandardOutput.BaseStream.CopyToAsync(said, limit.Token); await p.WaitForExitAsync(limit.Token); } catch (OperationCanceledException) { p.Kill(true); return; }
            if (p.ExitCode == 0) lock (items) items.AddRange(Distros(said.ToArray()).Select(n => new ContainerInfo("wsl", n, n, "", true, "")));
        }
        await Task.WhenAll([.. engines.Select(e => Of(e.Name, e.File)), Wsl()]);
        if (engines.Count == 0) notes.Add("Docker or Podman was not found on this computer.");
        return ([.. items.OrderBy(i => i.Folder == "").ThenBy(i => !i.Running).ThenBy(i => i.Name, StringComparer.OrdinalIgnoreCase)], notes);
    }

    /// <summary>Whom to be and where to start in a container, from `docker inspect`.</summary>
    public static (string User, string Folder) StartingPoint(JsonNode info)
    {
        var labels = info["Config"]?["Labels"];
        var user = "";
        try
        {
            var data = JsonNode.Parse(labels?["devcontainer.metadata"]?.ToString() ?? "[]");
            foreach (var part in data as JsonArray ?? [data?.DeepClone()]) user = ((part?["remoteUser"] ?? part?["containerUser"])?.ToString()) is { Length: > 0 } u ? u : user;
        }
        catch (Exception e) when (e is JsonException or InvalidOperationException) { /* not made by a dev container tool */ }
        static string Same(string? p) => JsRegex.Get(@"\/$", "").Replace(JsRegex.Get(@"^\/(run\/desktop\/mnt\/host|host_mnt|mnt)\/([a-z])\/", "i").Replace((p ?? "").Replace('\\', '/'), "$2:/"), "").ToLowerInvariant();
        var local = labels?["devcontainer.local_folder"]?.ToString();
        var mount = local is null ? null : (info["Mounts"] as JsonArray)?.FirstOrDefault(m => Same(m?["Source"]?.ToString()) == Same(local))?["Destination"]?.ToString();
        return (user, mount is { Length: > 0 } ? mount : info["Config"]?["WorkingDir"]?.ToString() is { Length: > 0 } w ? w : ".");
    }

    /// <summary>Connects to one of Discover(), starting a stopped container.</summary>
    public static async Task<(ContainerPlace Place, string Folder)> Connect(string kind, string id, string name)
    {
        if (kind == "wsl")
        {
            if (name.StartsWith('-')) throw new CodeSecException("Not a distribution of WSL.");
            return (new($"wsl:{name}", Running.Which("wsl") ?? throw new CodeSecException("WSL was not found on this computer."), _ => ["--distribution", name, "--exec"]), ".");
        }
        var file = Engine(kind);
        if (!JsRegex.Get(@"^\w[\w.-]*$", "").IsMatch(id)) throw new CodeSecException("Not a container.");
        async Task<JsonNode> Inspect() => JsonNode.Parse(await Checked(file, ["inspect", "--type", "container", id]))![0]!;
        var info = await Inspect();
        if (!((bool?)info["State"]?["Running"] ?? false)) { await Checked(file, ["start", id]); info = await Inspect(); }
        var (user, folder) = StartingPoint(info);
        return (new($"{kind}:{info["Name"]?.ToString().TrimStart('/')}", file, tty => ["exec", tty ? "-it" : "-i", .. user == "" ? Array.Empty<string>() : ["--user", user], id]), folder);
    }

    /// <summary>The last line the dev container tool prints is its answer.</summary>
    public static JsonObject? ReadUp(string text)
    {
        foreach (var line in text.Trim().Split('\n').Reverse()) try { if (JsonNode.Parse(line) is JsonObject o && o["outcome"] is not null) return o; } catch (JsonException) { /* a log line */ }
        return null;
    }
    public static bool HasConfig(string root)
    {
        var folder = Path.Combine(root, ".devcontainer");
        try { return File.Exists(Path.Combine(root, ".devcontainer.json")) || (Directory.Exists(folder) && (File.Exists(Path.Combine(folder, "devcontainer.json")) || Directory.EnumerateDirectories(folder).Any(d => File.Exists(Path.Combine(d, "devcontainer.json"))))); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
    }

    /// <summary>Builds and starts the dev container a folder describes, with the reference tool.</summary>
    public static async Task<(ContainerPlace Place, string Folder)> Up(string root, Action<string> tell)
    {
        Engine("docker");
        // It runs in the folder, so the folder's name never becomes part of a command line.
        void Line(string line, string stream) { if (stream == "stderr" && line != "") tell(line); }
        var p = OperatingSystem.IsWindows() ? Running.Start("cmd.exe", [], root, Line, line: "/d /s /c \"npx --yes @devcontainers/cli up --workspace-folder .\"") : Running.Start("npx", ["--yes", "@devcontainers/cli", "up", "--workspace-folder", "."], root, Line);
        var r = await p.Done;
        var answer = ReadUp(r.Stdout);
        if (answer?["outcome"]?.ToString() != "success")
        {
            var why = (answer?["description"] ?? answer?["message"])?.ToString() ?? (r.Stderr.Trim() is { Length: > 0 } said ? said.Split('\n')[^1] : "npx failed. Is Node.js installed here?");
            throw new CodeSecException($"The dev container did not start: {why}");
        }
        var (place, folder) = await Connect("docker", answer["containerId"]?.ToString() ?? "", "");
        return (place, answer["remoteWorkspaceFolder"]?.ToString() is { Length: > 0 } there ? there : folder);
    }
}
