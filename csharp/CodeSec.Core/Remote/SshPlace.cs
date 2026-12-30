using System.Buffers.Binary;
using System.IO.Pipes;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using CodeSec.Core.Project;
using Renci.SshNet;
using Renci.SshNet.Common;
using Renci.SshNet.Security;
using Renci.SshNet.Sftp;

namespace CodeSec.Core.Remote;

/// <summary>What the user typed for a connection. It holds no password, so it can be saved.</summary>
public sealed record SshProfile(string Id, string Host, int Port, string User, string Auth, string KeyPath)
{
    public static SshProfile From(JsonNode? p)
    {
        static string Text(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var s) ? s.TrimJs() : "";
        var (host, user) = (Text(p?["host"]), Text(p?["user"]));
        var auth = Text(p?["auth"]) is var a && a is ("key" or "agent") ? a : "password";
        var port = p?["port"] is JsonValue v && v.TryGetValue<double>(out var n) ? n == 0 ? 22 : n : 22;
        var key = auth == "key" ? Text(p?["keyPath"]) : "";
        if (host == "" || host.Any(c => char.IsWhiteSpace(c) || c is '/' or '@')) throw new CodeSecException("Enter the server's host name or address, e.g. example.com.");
        if (user == "") throw new CodeSecException("Enter the user name to sign in with.");
        if (port != Math.Floor(port) || port is < 1 or > 65535) throw new CodeSecException("The port must be a number from 1 to 65535.");
        if (auth == "key" && key == "") throw new CodeSecException("Choose the private key file to sign in with.");
        return new($"{user}@{host}:{port}", host, (int)port, user, auth, key);
    }
}

/// <summary>Whether a server is the one it says. Print: "SHA256:…".</summary>
public interface IHostKeys
{
    bool Known(string type, string print);
    /// <summary>Asks the user, and remembers a yes.</summary>
    bool Ask(string type, string print);
}

/// <summary>
/// One server, over SSH and SFTP. The password stays in this object's memory only, so a dropped connection can be made again without asking.
/// </summary>
public sealed class SshPlace(SshProfile profile, string password, string passphrase, IHostKeys keys) : Place(profile.Id)
{
    private static readonly TimeSpan Patience = TimeSpan.FromSeconds(20);
    private readonly SemaphoreSlim connecting = new(1);
    private readonly Lock forwarding = new();
    private readonly Dictionary<(int, bool), ForwardedPortLocal> forwards = [];
    private SftpClient? files;
    private SshClient? programs;
    private volatile bool closed;

    public override bool Alive => !closed && files is { IsConnected: true };

    private static Exception Friendly(Exception e) => e switch
    {
        AggregateException { InnerException: { } inner } => Friendly(inner),
        SshAuthenticationException => new CodeSecException("The server did not accept this user name with this password or key."),
        SocketException { SocketErrorCode: SocketError.HostNotFound or SocketError.TryAgain or SocketError.NoData } => new CodeSecException("No server was found under that name."),
        SocketException { SocketErrorCode: SocketError.ConnectionRefused } => new CodeSecException("The server refused the connection. Is SSH running on that port?"),
        SshOperationTimeoutException or SocketException { SocketErrorCode: SocketError.TimedOut } or OperationCanceledException => new CodeSecException("The server did not answer in time."),
        SshPassPhraseNullOrEmptyException => new CodeSecException("This private key needs its passphrase, or the passphrase is wrong."),
        CodeSecException => e,
        SshConnectionException or SocketException or ObjectDisposedException => new CodeSecException($"The server closed the connection. ({e.Message})"),
        _ => new CodeSecException(e.Message),
    };

    private ConnectionInfo SignIn()
    {
        AuthenticationMethod[] how;
        if (profile.Auth == "password")
        {
            var asked = new KeyboardInteractiveAuthenticationMethod(profile.User);
            // Servers that ask for the password this way ask one hidden question; anything else is not ours to guess at.
            asked.AuthenticationPrompt += (_, e) => { if (e.Prompts is [{ IsEchoed: false } only] && JsRegex.Get("passw", "i").IsMatch(only.Request)) only.Response = password; else foreach (var p in e.Prompts) p.Response = ""; };
            how = [new PasswordAuthenticationMethod(profile.User, password), asked];
        }
        else if (profile.Auth == "key")
        {
            byte[] key;
            try { key = File.ReadAllBytes(profile.KeyPath); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { throw new CodeSecException($"Cannot read the private key {profile.KeyPath}"); }
            try { how = [new PrivateKeyAuthenticationMethod(profile.User, new PrivateKeyFile(new MemoryStream(key), passphrase == "" ? null : passphrase))]; }
            catch (SshPassPhraseNullOrEmptyException) { throw; }
            catch (Exception e) when (e is SshException or CryptographicException or ArgumentException or InvalidOperationException) { throw passphrase == "" ? new CodeSecException($"{profile.KeyPath} is not a private key that can be used here. ({e.Message})") : new CodeSecException("This private key needs its passphrase, or the passphrase is wrong."); }
        }
        else how = [new PrivateKeyAuthenticationMethod(profile.User, SshAgent.Keys())];
        return new(profile.Host, profile.Port, profile.User, how) { Timeout = Patience };
    }

    private static string Print(byte[] key) => $"SHA256:{Convert.ToBase64String(SHA256.HashData(key)).TrimEnd('=')}";
    /// <summary>A key starts with its own type.</summary>
    private static string Kind(byte[] key) => Encoding.Latin1.GetString(key, 4, BinaryPrimitives.ReadInt32BigEndian(key));

    /// <summary>Connects. The server's key is checked before anything secret is sent; a new one ends the attempt, and the user is asked in peace.</summary>
    private T Connect<T>(Func<ConnectionInfo, T> make) where T : BaseClient
    {
        for (string? trusted = null; ;)
        {
            if (closed) throw new CodeSecException("Disconnected from the server.");
            (string Type, string Print)? stranger = null;
            var client = make(SignIn());
            client.KeepAliveInterval = TimeSpan.FromSeconds(30);
            client.ErrorOccurred += (_, _) => { /* reported to whoever is waiting for an answer */ };
            client.HostKeyReceived += (_, e) =>
            {
                var (type, print) = (Kind(e.HostKey), Print(e.HostKey));
                e.CanTrust = print == trusted || keys.Known(type, print);
                if (!e.CanTrust) stranger = (type, print);
            };
            try { client.Connect(); return client; }
            catch (Exception) when (stranger is not null) { client.Dispose(); }
            catch (Exception e) { client.Dispose(); throw Friendly(e); }
            if (!keys.Ask(stranger.Value.Type, stranger.Value.Print)) throw new CodeSecException("Not connected: the server's identity was not accepted.");
            trusted = stranger.Value.Print;
        }
    }

    private async Task<SftpClient> Files()
    {
        await connecting.WaitAsync();
        try
        {
            if (closed) throw new CodeSecException("Disconnected from the server.");
            if (files is { IsConnected: true } there) return there;
            files?.Dispose();
            files = null;
            return files = await Task.Run(() => Connect(i => new SftpClient(i)));
        }
        finally { connecting.Release(); }
    }
    private async Task<SshClient> Programs()
    {
        await Files(); // so that being connected means the same everywhere
        await connecting.WaitAsync();
        try
        {
            if (programs is { IsConnected: true } there) return there;
            lock (forwarding) forwards.Clear();
            programs?.Dispose();
            programs = null;
            return programs = await Task.Run(() => Connect(i => new SshClient(i)));
        }
        finally { connecting.Release(); }
    }

    private async Task<T> Try<T>(string path, Func<SftpClient, Task<T>> what)
    {
        var client = await Files();
        try { return await what(client); }
        catch (SftpPathNotFoundException) { throw new NotThereException($"Not found on the server: {path}"); }
        catch (SftpPermissionDeniedException) { throw new CodeSecException($"The server does not allow this for your user: {path}"); }
        catch (Exception e) when (e is SshConnectionException or ObjectDisposedException or SocketException) { throw Friendly(e); }
        catch (SshException e) { throw new CodeSecException($"{e.Message} ({path})"); }
    }
    private Task Try(string path, Func<SftpClient, Task> what) => Try(path, async c => { await what(c); return 0; });

    private static string Type(SftpFileAttributes a) => a.IsDirectory ? "dir" : a.IsSymbolicLink ? "link" : a.IsRegularFile ? "file" : "other";
    private static long Seconds(DateTime t) => new DateTimeOffset(DateTime.SpecifyKind(t, DateTimeKind.Utc)).ToUnixTimeSeconds();

    public override Task<string> RealPath(string path) => Try(path, async c => (await c.GetAsync(path == "." ? c.WorkingDirectory : path, default)).FullName is { Length: > 1 } full ? full.TrimEnd('/') : "/");
    public override async Task<RemoteStat?> Stat(string path)
    {
        try { return await Try(path, async c => (await c.GetAsync(path, default)).Attributes is var a ? new RemoteStat(Type(a), a.Size, Seconds(a.LastWriteTimeUtc)) : null); } catch (NotThereException) { return null; }
    }
    public override Task<List<RemoteEntry>> ReadFolder(string path) => Try(path, async c =>
    {
        var all = new List<RemoteEntry>();
        var prefix = 0;
        await foreach (var f in c.ListDirectoryAsync(path, default))
        {
            // Its Name leaves out what comes before a slash, and a name that has one must not pass for another.
            if (prefix == 0) prefix = path == "/" ? 1 : path.TrimEnd('/').Length + 1;
            var name = f.FullName.Length > prefix ? f.FullName[prefix..] : f.Name;
            if (name is not ("." or "..")) all.Add(new(name, Type(f.Attributes), f.Attributes.Size, Seconds(f.Attributes.LastWriteTimeUtc)));
        }
        return all;
    });
    public override Task<byte[]> Read(string path) => Try(path, async c => { using var to = new MemoryStream(); await c.DownloadFileAsync(path, to, default(CancellationToken)); return to.ToArray(); });
    protected override Task Put(string path, byte[] bytes) => Try(path, c => c.UploadFileAsync(new MemoryStream(bytes), path, default(CancellationToken)));
    public override Task MakeFolder(string path) => Try(path, c => c.CreateDirectoryAsync(path, default));
    public override Task RemoveFolder(string path) => Try(path, c => c.DeleteDirectoryAsync(path, default));
    public override Task Remove(string path) => Try(path, c => c.DeleteFileAsync(path, default));
    public override Task Rename(string from, string to) => Try(from, c => c.RenameFileAsync(from, to, default));
    public override Task Download(string path, string local) => Try(path, async c => { await using var to = File.Create(local); await c.DownloadFileAsync(path, to, default(CancellationToken)); });
    public override Task Upload(string local, string path) => Try(path, async c => { await using var from = File.OpenRead(local); await c.UploadFileAsync(from, path, default(CancellationToken)); });

    public override async Task<Outcome> Exec(string command)
    {
        var client = await Programs();
        try
        {
            using var c = client.CreateCommand(command);
            await c.ExecuteAsync();
            return new(c.ExitStatus, c.Result, c.Error);
        }
        catch (Exception e) when (e is SshException or ObjectDisposedException or SocketException) { throw Friendly(e); }
    }

    public override async Task<RemoteProcess> Start(string command)
    {
        var client = await Programs();
        try
        {
            return await Task.Run(() =>
            {
                var c = client.CreateCommand(command);
                var running = c.ExecuteAsync();
                var input = c.CreateInputStream();
                async Task<int> Ended()
                {
                    try { await running; return c.ExitStatus ?? 1; } catch (Exception e) when (e is SshException or OperationCanceledException or ObjectDisposedException or SocketException) { return 1; }
                }
                return new RemoteProcess(input, c.OutputStream, c.ExtendedOutputStream, Ended(), () => _ = Task.Run(() => { try { c.CancelAsync(false, 500); } catch (Exception e) when (e is SshException or ObjectDisposedException or InvalidOperationException) { /* it had ended */ } }));
            });
        }
        catch (Exception e) when (e is SshException or ObjectDisposedException or SocketException or InvalidOperationException) { throw Friendly(e); }
    }

    private sealed class Terminal(ShellStream stream) : IRemoteShell
    {
        public bool Quiet { get; private set; }
        public void Write(string data)
        {
            try { stream.Write(Encoding.UTF8.GetBytes(data)); stream.Flush(); } catch (Exception e) when (e is ObjectDisposedException or SshException or IOException) { /* it may be closing */ }
        }
        public void Resize(int cols, int rows) { try { stream.ChangeWindowSize((uint)cols, (uint)rows, 0, 0); } catch (Exception e) when (e is ObjectDisposedException or SshException) { /* likewise */ } }
        public void End() { Quiet = true; stream.Dispose(); }
    }
    public override async Task<IRemoteShell> Shell(int cols, int rows, string? command, Action<string> onData, Action<int> onExit)
    {
        var client = await Programs();
        try
        {
            var stream = await Task.Run(() => client.CreateShellStream("xterm-256color", (uint)Math.Clamp(cols, 1, 1000), (uint)Math.Clamp(rows, 1, 1000), 0, 0, 65536));
            var terminal = new Terminal(stream);
            _ = Task.Run(async () =>
            {
                await Follow(stream, d => { if (!terminal.Quiet) onData(d); });
                if (terminal.Quiet) return;
                stream.Dispose();
                onExit(0);
            });
            // The library only starts the user's shell with a terminal, so that becomes the program; the line that does it is wiped.
            if (command is not null) terminal.Write($" exec {Plain($"printf '\\033c'; exec {command}")}\r");
            return terminal;
        }
        catch (Exception e) when (e is SshException or ObjectDisposedException or SocketException) { throw Friendly(e); }
    }

    /// <summary>The library makes a port of the server one of this computer, on its loopback address.</summary>
    public override async Task<(Stream In, Stream Out)> Tunnel(int port, string bin, bool six = false)
    {
        var client = await Programs();
        ForwardedPortLocal? at;
        lock (forwarding)
        {
            if (!forwards.TryGetValue((port, six), out at))
            {
                at = new("127.0.0.1", 0, six ? "::1" : "127.0.0.1", (uint)port);
                at.Exception += (_, _) => { /* that connection ends, which its user sees */ };
                client.AddForwardedPort(at);
                try { at.Start(); } catch (Exception e) when (e is SshException or SocketException or InvalidOperationException) { throw Friendly(e); }
                forwards[(port, six)] = at;
            }
        }
        var socket = new TcpClient();
        try { await socket.ConnectAsync("127.0.0.1", (int)at.BoundPort); } catch (SocketException e) { socket.Dispose(); throw Friendly(e); }
        var stream = socket.GetStream();
        return (stream, stream);
    }

    public override void Dispose()
    {
        closed = true;
        (password, passphrase) = ("", "");
        var (a, b) = (files, programs);
        // It waits for the server's answer, which may not come.
        _ = Task.Run(() => { foreach (var c in new BaseClient?[] { b, a }) try { c?.Dispose(); } catch (Exception e) when (e is SshException or ObjectDisposedException or SocketException or InvalidOperationException or AggregateException) { /* it was gone */ } });
    }
}

/// <summary>The keys that an SSH agent keeps; it signs with them and never gives them away.</summary>
public static class SshAgent
{
    private static byte[] Ask(byte[] message)
    {
        using Stream agent = Open();
        var head = new byte[4];
        BinaryPrimitives.WriteInt32BigEndian(head, message.Length);
        agent.Write([.. head, .. message]);
        agent.Flush();
        agent.ReadExactly(head);
        var length = BinaryPrimitives.ReadInt32BigEndian(head);
        if (length is < 1 or > 1 << 20) throw new CodeSecException("The SSH agent gave an answer that makes no sense.");
        var answer = new byte[length];
        agent.ReadExactly(answer);
        return answer;
    }
    private static Stream Open()
    {
        try
        {
            if (OperatingSystem.IsWindows()) { var pipe = new NamedPipeClientStream(".", "openssh-ssh-agent", PipeDirection.InOut); pipe.Connect(2000); return pipe; }
            var at = Environment.GetEnvironmentVariable("SSH_AUTH_SOCK");
            if (string.IsNullOrEmpty(at)) throw new CodeSecException("No SSH agent is running.");
            var socket = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
            socket.Connect(new UnixDomainSocketEndPoint(at));
            return new NetworkStream(socket, true);
        }
        catch (Exception e) when (e is TimeoutException or IOException or SocketException or UnauthorizedAccessException) { throw new CodeSecException("No SSH agent is running."); }
    }
    private static byte[] Take(ref ReadOnlySpan<byte> from)
    {
        var n = BinaryPrimitives.ReadInt32BigEndian(from);
        var part = from.Slice(4, n).ToArray();
        from = from[(4 + n)..];
        return part;
    }
    private static byte[] Sized(byte[] b) { var head = new byte[4]; BinaryPrimitives.WriteInt32BigEndian(head, b.Length); return [.. head, .. b]; }

    public static IPrivateKeySource[] Keys()
    {
        try
        {
            ReadOnlySpan<byte> answer = Ask([11]); // the list of keys
            if (answer[0] != 12) throw new CodeSecException("The SSH agent did not list its keys.");
            var count = BinaryPrimitives.ReadInt32BigEndian(answer[1..]);
            answer = answer[5..];
            var keys = new List<IPrivateKeySource>();
            for (var i = 0; i < count; i++)
            {
                var blob = Take(ref answer);
                Take(ref answer); // its comment
                keys.Add(new Key(blob));
            }
            return keys.Count > 0 ? [.. keys] : throw new CodeSecException("The SSH agent has no keys. Add one with ssh-add.");
        }
        catch (Exception e) when (e is IOException or ArgumentOutOfRangeException) { throw new CodeSecException($"The SSH agent did not answer: {e.Message}"); }
    }

    private sealed class Key : IPrivateKeySource
    {
        public IReadOnlyCollection<HostAlgorithm> HostKeyAlgorithms { get; }
        public Key(byte[] blob)
        {
            var type = Encoding.Latin1.GetString(blob, 4, BinaryPrimitives.ReadInt32BigEndian(blob));
            // The old way to sign with RSA is refused by most servers now.
            HostKeyAlgorithms = type == "ssh-rsa" ? [new Signer("rsa-sha2-512", blob, 4), new Signer("rsa-sha2-256", blob, 2)] : [new Signer(type, blob, 0)];
        }
    }
    private sealed class Signer(string name, byte[] blob, byte flags) : HostAlgorithm(name)
    {
        public override byte[] Data => blob;
        public override byte[] Sign(byte[] data)
        {
            ReadOnlySpan<byte> answer = Ask([13, .. Sized(blob), .. Sized(data), 0, 0, 0, flags]);
            if (answer[0] != 14) throw new CodeSecException("The SSH agent refused to sign in with its key.");
            answer = answer[1..];
            return Take(ref answer);
        }
        public override bool VerifySignature(byte[] data, byte[] signature) => throw new NotSupportedException();
    }
}
