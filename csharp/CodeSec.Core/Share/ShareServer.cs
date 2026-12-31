using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Server.Kestrel.Core;

namespace CodeSec.Core.Share;

/// <summary>The guest who asks. MayEdit: whether that is so now.</summary>
public sealed record GuestAsker(string Name, Func<bool> MayEdit);

/// <summary>Vix, Codex or Claude Code, for guests. They have no tools there, so nothing a guest writes to them can open, change or run anything; except that the host may let the last two run a command.</summary>
public interface IGuestAi
{
    bool Enabled { get; }
    /// <summary>tell: a part of the answer, by its kind: text, state or note.</summary>
    Task<string> Ask(GuestAsker by, string session, string text, (string Name, string Text)? file, Action<string, string> tell, CancellationToken stop);
    void Forget(string session);
}

/// <summary>What went wrong, in words that a guest may see.</summary>
public sealed class GuestAiException(string message) : CodeSecException(message);

public sealed record ShareGuest(string Id, string Name, string State, bool ReadOnly);

/// <summary>What the share needs to know. Secrets: the user's own patterns. OnChange: a guest changed something on the disk.</summary>
public sealed record ShareOptions(string Home, bool ReadOnly, bool Approve, Func<string[]> Secrets, IGuestAi Vix, Action<bool, List<ShareGuest>> OnGuests, Action OnChange, bool Loopback = false, IReadOnlyDictionary<string, IGuestAi>? Ais = null, IReadOnlyDictionary<string, string>? AiNames = null);

/// <summary>
/// A small web server through which others, on this network or anywhere through a tunnel, see and, if they may, edit the open
/// project in a browser. Whoever wants in needs the random token of this share and, if asked for, the host's agreement.
/// </summary>
public sealed class ShareServer
{
    private const string Hidden = "The host keeps this file secret.";
    private const int AskMs = 90_000; // a page that stopped asking to come in was closed; those in the background ask once a minute
    private const int MaxAsking = 5; // at once, so that nobody can bury the host in questions
    private const int VixMaxText = 4000, MaxMessage = 8 * 1024 * 1024;

    private sealed class Guest(string id, string name, string state, bool asks)
    {
        public string Id => id;
        public string Name => name;
        public string State { get; set; } = state;
        public bool Asks => asks;
        public long Seen { get; set; } = Environment.TickCount64;
        public List<Client> Clients { get; } = [];
        public bool? ReadOnly { get; set; }
    }
    /// <summary>What one page has going on with one of them.</summary>
    private sealed class Talk { public string? Session { get; set; } public CancellationTokenSource? Asking { get; set; } }
    /// <summary>One page of a guest. What it is sent waits in a queue, so that a slow one holds up nobody.</summary>
    private sealed class Client(Guest? guest)
    {
        private readonly Channel<byte[]> queue = Channel.CreateUnbounded<byte[]>(new() { SingleReader = true });
        private long waiting;
        public Guest? Guest => guest;
        public LiveDocs.Peer Peer { get; set; } = null!;
        public CancellationTokenSource Gone { get; } = new();
        public Dictionary<string, Talk> Talks { get; } = [];
        public void Send(object message)
        {
            var bytes = JsonSerializer.SerializeToUtf8Bytes(message, Json);
            if (Interlocked.Add(ref waiting, bytes.Length) > 64L * 1024 * 1024) Gone.Cancel(); // it no longer reads
            else queue.Writer.TryWrite(bytes);
        }
        public void End() { queue.Writer.TryComplete(); Gone.CancelAfter(500); }
        public async Task Write(WebSocket ws)
        {
            await foreach (var bytes in queue.Reader.ReadAllAsync(Gone.Token))
            {
                await ws.SendAsync(bytes, WebSocketMessageType.Text, true, Gone.Token);
                Interlocked.Add(ref waiting, -bytes.Length);
            }
            await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, null, Gone.Token);
        }
    }

    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { Encoder = System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private readonly object gate = new();
    private readonly string root;
    private readonly ShareOptions options;
    private readonly Secrets secrets;
    private readonly LiveDocs live;
    private readonly List<Client> clients = [];
    private readonly Dictionary<string, Guest> guests = []; // by the guest's own secret, which lets them back in after a reload
    private readonly List<(int Rev, string Path)> changes = []; // "*" means many files
    private readonly string page;
    private readonly byte[] invite;
    private WebApplication? app;
    private Timer? stale;
    private bool readOnly, approve;
    private int rev, unnamed;

    public string Token { get; } = Random(9);
    /// <summary>For a link that strangers can see: whoever uses it always has to be let in.</summary>
    public string AskToken { get; } = Random(9);
    public int Port { get; private set; }
    public bool ReadOnly { get { lock (gate) return readOnly; } }
    public int Connected { get { lock (gate) return clients.Count; } }
    public List<ShareGuest> Guests { get { lock (gate) return List(); } }
    /// <summary>The files guests see the name of, but not the contents.</summary>
    public List<string> SecretFiles => secrets.List();

    public ShareServer(string root, ShareOptions options)
    {
        (this.root, this.options, readOnly, approve) = (root, options, options.ReadOnly, options.Approve);
        secrets = new(root, options.Secrets);
        live = new(root, gate, rel => Bump(rel), secrets.Hides);
        var ui = Path.Combine(options.Home, "ui");
        page = File.ReadAllText(Path.Combine(ui, "guest.html")).Replace("/*live-ot*/", File.ReadAllText(Path.Combine(ui, "live-ot.js")));
        invite = File.ReadAllBytes(Path.Combine(ui, "invite.png"));
    }

    private static string Random(int bytes) => Convert.ToBase64String(RandomNumberGenerator.GetBytes(bytes)).Replace('+', '-').Replace('/', '_').TrimEnd('=');

    /// <summary>An address that other computers on this network could reach, if there is one.</summary>
    public static string? LanAddress() => NetworkInterface.GetAllNetworkInterfaces()
        .Where(n => n.OperationalStatus == OperationalStatus.Up && n.NetworkInterfaceType != NetworkInterfaceType.Loopback)
        .OrderByDescending(n => n.GetIPProperties().GatewayAddresses.Count > 0) // not that of a virtual network
        .SelectMany(n => n.GetIPProperties().UnicastAddresses).Select(a => a.Address)
        .FirstOrDefault(a => a.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(a))?.ToString();

    public async Task Start(int port)
    {
        if (port is < 0 or > 65535) throw new CodeSecException("The port must be a number from 1 to 65535, or 0 for any free one.");
        var builder = WebApplication.CreateEmptyBuilder(new()); // reads no settings from files or the environment
        builder.WebHost.UseKestrelCore().ConfigureKestrel(k =>
        {
            // A server may face the internet: there only CodeSec's own connection leads here.
            if (options.Loopback) k.Listen(IPAddress.Loopback, port, o => o.Protocols = HttpProtocols.Http1);
            else k.ListenAnyIP(port, o => o.Protocols = HttpProtocols.Http1);
            k.AddServerHeader = false;
            k.Limits.MaxRequestBodySize = Files.MaxBytes * 2;
        });
        var a = builder.Build();
        a.UseWebSockets(new() { KeepAliveInterval = TimeSpan.FromSeconds(25) });
        a.Run(Answer);
        try { await a.StartAsync(); }
        catch (Exception e) when (e is IOException or SocketException)
        {
            await a.DisposeAsync();
            var code = (e as SocketException ?? e.InnerException as SocketException ?? e.InnerException?.InnerException as SocketException)?.SocketErrorCode;
            throw code == SocketError.AccessDenied ? new CodeSecException($"This computer does not allow using port {port}. Pick another one, or 0 for any free one.")
                : code == SocketError.AddressAlreadyInUse || e.Message.Contains("in use") ? new CodeSecException($"Port {port} is already in use by another program. Pick another one, or 0 for any free one.") : e;
        }
        app = a;
        Port = new Uri(a.Urls.First().Replace("[::]", "127.0.0.1").Replace("0.0.0.0", "127.0.0.1")).Port;
        StartWatching();
        stale = new(_ => { lock (gate) DropStale(); }, null, 15_000, 15_000);
    }

    /// <summary>Stops the server and sends everyone away.</summary>
    public async Task Close()
    {
        lock (gate) { StopWatching(); foreach (var c in clients) { c.Send(new { type = "ended" }); c.End(); } }
        stale?.Dispose();
        if (app is not { } a) return;
        app = null;
        using var limit = new CancellationTokenSource(1500);
        try { await a.StopAsync(limit.Token); } catch (OperationCanceledException) { /* it ends below */ }
        await a.DisposeAsync();
    }

    /* ---- who may what ---- */
    /// <summary>The host's choice for this person, if there is one, counts more than the one for everyone.</summary>
    private bool OnlyReads(Guest? g) => g?.ReadOnly ?? readOnly;
    private List<ShareGuest> List() => [.. guests.Values.Where(g => g.State == "waiting" || g.Clients.Count > 0).Select(g => new ShareGuest(g.Id, g.Name, g.State, OnlyReads(g)))];
    private void TellGuests() => options.OnGuests(readOnly, List());
    private Guest? Known(string? key) => key is not null && guests.TryGetValue(key, out var g) ? g : null;
    /// <summary>Without approval the token is enough, unless the host removed them.</summary>
    private bool MayEnter(string? key, bool asks) => Known(key) is { } g ? g.State == "in" : !approve && !asks;
    private void DropStale()
    {
        var gone = guests.Where(g => g.Value.State == "waiting" && Environment.TickCount64 - g.Value.Seen > AskMs).Select(g => g.Key).ToList();
        foreach (var key in gone) guests.Remove(key);
        if (gone.Count > 0) TellGuests();
    }
    /// <summary>A guest's page asks this until it is let in or turned away.</summary>
    private object Join(string? key, string? typed, bool asks)
    {
        var must = approve || asks;
        DropStale();
        if (Known(key) is { } g)
        {
            g.Seen = Environment.TickCount64;
            if (g.State == "waiting" && !approve && !g.Asks) { g.State = "in"; TellGuests(); }
            return new { state = g.State, guest = key };
        }
        // Without control characters, and without those that turn the writing direction around.
        var name = (typed ?? "").Swap(@"[\p{Cc}\p{Cf}\p{Cn}\p{Co}\p{Zl}\p{Zp}]", "g", _ => "").TrimJs();
        if (name.Length > 40) name = name[..(char.IsHighSurrogate(name[39]) ? 39 : 40)];
        if (must && name == "") return new { state = "name" };
        if (must && guests.Values.Count(x => x.State == "waiting") >= MaxAsking) return new { state = "full" };
        var mine = Random(18);
        guests[mine] = new(Guid.NewGuid().ToString(), name != "" ? name : ++unnamed > 1 ? $"Guest {unnamed}" : "Guest", must ? "waiting" : "in", asks);
        if (must) TellGuests();
        return new { state = guests[mine].State, guest = mine };
    }
    /// <summary>The host lets somebody in, or turns them away, also later on.</summary>
    public void Decide(string id, bool allow)
    {
        lock (gate)
        {
            if (guests.Values.FirstOrDefault(x => x.Id == id) is not { } g) return;
            g.State = allow ? "in" : "out";
            if (!allow) foreach (var c in g.Clients) { c.Send(new { type = "removed" }); c.End(); }
            TellGuests();
        }
    }
    private void TellMode() { foreach (var c in clients) c.Send(new { type = "mode", readOnly = OnlyReads(c.Guest) }); TellGuests(); }
    /// <summary>One person may edit, or only read, at once and whatever holds for everyone.</summary>
    public void SetGuestReadOnly(string id, bool only) { lock (gate) if (guests.Values.FirstOrDefault(x => x.Id == id) is { } g) { g.ReadOnly = only; TellMode(); } }
    /// <summary>Turning it on stops everyone, also those who were allowed to edit. Turning it off keeps those who were made to only read.</summary>
    public void SetReadOnly(bool on)
    {
        lock (gate)
        {
            readOnly = on;
            if (on) foreach (var g in guests.Values) if (g.ReadOnly == false) g.ReadOnly = null;
            TellMode();
        }
    }
    /// <summary>Those already in stay in.</summary>
    public void SetApprove(bool on)
    {
        lock (gate)
        {
            if (approve == on) return;
            approve = on;
            if (!on) foreach (var g in guests.Values) if (g.State == "waiting" && !g.Asks) g.State = "in";
            TellGuests();
        }
    }
    /// <summary>After the user's own patterns changed.</summary>
    public void SecretsChanged() { lock (gate) { live.Recheck(); Notify("*"); } }

    /* ---- the host's own editor ---- */
    public LiveDocs.Peer ConnectHost(Action<object> send) { lock (gate) return live.Connect(send, true, "Host", null, () => false); }
    public void Receive(LiveDocs.Peer host, JsonNode? message) { lock (gate) live.Receive(host, message); }
    public void SyncDisk() { lock (gate) live.SyncDisk(); }
    public List<string> Unsaved(bool notOpenOnHost) { lock (gate) return live.Unsaved(notOpenOnHost); }
    public void Save(string rel) { lock (gate) live.Save(rel); }

    /* ---- what changes on the disk ---- */
    private void Notify(string path)
    {
        live.SyncDisk();
        if (path != "*" && secrets.Named(path)) return; // no news for guests
        changes.Add((++rev, path));
        if (changes.Count > 500) changes.RemoveRange(0, changes.Count - 500);
        foreach (var c in clients) c.Send(new { type = "change", rev, path });
    }
    /// <summary>The host's own window changed something.</summary>
    public void Changed() { lock (gate) Notify("*"); }
    private void Bump(string path)
    {
        lock (gate)
        {
            if (path != "*") IsNews(path); // the watcher need not report this write again
            Notify(path);
        }
        _ = Task.Run(options.OnChange); // lets the window show it too
    }

    // Saves made by anything else on this computer are only visible on disk, so that is watched while the server runs. They go to
    // the guests but not to OnChange: that scans the project and stops what is running in it, which may be what is writing the file.
    private readonly Dictionary<string, string> seen = []; // the version of a file that was last reported
    private readonly HashSet<string> touched = [];
    private FileSystemWatcher? watcher;
    private bool flushing, treeMoved;

    private bool IsNews(string rel)
    {
        var full = Path.Combine(root, rel);
        if (Directory.Exists(full)) return false; // its contents are reported by themselves
        var f = new FileInfo(full);
        var version = f.Exists ? $"{f.LastWriteTimeUtc.Ticks}:{f.Length}" : "gone";
        if (seen.GetValueOrDefault(rel) == version) return false;
        seen[rel] = version;
        return true;
    }
    private void Touched(string? name, bool moved)
    {
        lock (gate)
        {
            var rel = name is null ? null : ProjectFiles.Slashes(name);
            if (rel is not null && rel.Split('/').Any(Files.Skip.Contains)) return; // guests do not see these
            if (rel is null || moved) treeMoved = true; else touched.Add(rel);
            if (flushing) return;
            flushing = true; // one save causes several events
        }
        _ = Task.Delay(150).ContinueWith(_ =>
        {
            lock (gate)
            {
                flushing = false;
                if (watcher is null) return;
                var news = touched.Where(IsNews).ToList();
                touched.Clear();
                if (treeMoved || news.Count > 20) Notify("*"); else news.ForEach(Notify);
                treeMoved = false;
            }
        }, TaskScheduler.Default);
    }
    private void StartWatching()
    {
        try
        {
            var w = new FileSystemWatcher(root) { IncludeSubdirectories = true, InternalBufferSize = 65536, NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size };
            w.Changed += (_, e) => Touched(e.Name, false);
            w.Created += (_, e) => Touched(e.Name, true);
            w.Deleted += (_, e) => Touched(e.Name, true);
            w.Renamed += (_, e) => Touched(e.Name, true);
            w.Error += (_, _) => { if (Directory.Exists(root)) Touched(null, true); else lock (gate) StopWatching(); };
            w.EnableRaisingEvents = true;
            watcher = w;
        }
        catch (Exception e) when (e is IOException or ArgumentException or PlatformNotSupportedException or UnauthorizedAccessException) { watcher = null; } // saves made in CodeSec still arrive
    }
    private void StopWatching() { var w = watcher; watcher = null; if (w is not null) _ = Task.Run(w.Dispose); }

    /* ---- requests ---- */
    private static async Task Reply(HttpContext c, int code, object body, string? type = null)
    {
        c.Response.StatusCode = code;
        c.Response.ContentType = type ?? (body is string ? "text/html; charset=utf-8" : "application/json");
        c.Response.Headers["X-Content-Type-Options"] = "nosniff";
        var bytes = body as byte[] ?? (body is string s ? Encoding.UTF8.GetBytes(s) : JsonSerializer.SerializeToUtf8Bytes(body, Json));
        c.Response.ContentLength = bytes.Length;
        await c.Response.Body.WriteAsync(bytes, c.RequestAborted);
    }
    private static bool Same(string? given, string token) => given is not null && CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(given), Encoding.UTF8.GetBytes(token));

    private async Task Answer(HttpContext c)
    {
        try { await Handle(c); }
        catch (Exception e) when (e is OperationCanceledException or IOException or WebSocketException && c.RequestAborted.IsCancellationRequested) { /* the guest went away */ }
        catch (Exception e) when (!c.Response.HasStarted) { await Reply(c, 400, new { error = e is Microsoft.AspNetCore.Http.BadHttpRequestException ? "too large" : e is CodeSecException ? e.Message : "The host could not do that." }); } // others may name folders of this computer
    }

    private async Task Handle(HttpContext c)
    {
        string? Q(string name) => c.Request.Query.TryGetValue(name, out var v) ? v[0] : null;
        var (path, post, token) = (c.Request.Path.Value ?? "/", HttpMethods.IsPost(c.Request.Method), Q("token"));
        if (path is "/" or "/index.html") { await Reply(c, 200, page.Replace("<!--embed-->", Embed(c.Request.Headers.Host.ToString(), c.Request.Headers["X-Forwarded-Proto"].ToString()))); return; }
        // A game invite accepted on a phone: Discord opens this at the address set for the application. Only this share's own links count.
        if (path == "/_discord/join")
        {
            var given = AppLink.TokenOf(Q("secret"));
            if (!Same(given, Token) && !Same(given, AskToken)) { await Reply(c, 404, "This invite is no longer valid. Ask for a new one."); return; }
            c.Response.Redirect($"/?token={given}");
            return;
        }
        if (path == "/invite.png") { await Reply(c, 200, invite, "image/png"); return; }
        var asks = Same(token, AskToken);
        var known = asks || Same(token, Token);
        var key = Q("guest");
        if (path == "/ws") { await Socket(c, known, key, asks); return; }
        if (!path.StartsWith("/api/", StringComparison.Ordinal)) { await Reply(c, 404, new { error = "not found" }); return; }
        if (!known) { await Reply(c, 401, new { error = "bad or missing token" }); return; }
        if (path == "/api/join" && post) { object said; lock (gate) said = Join(key, Q("name"), asks); await Reply(c, 200, said); return; }
        lock (gate) known = MayEnter(key, asks);
        if (!known) { await Reply(c, 403, new { error = "the host has not let you in" }); return; }
        bool Viewer() { lock (gate) return OnlyReads(Known(key)); }
        Task Refuse() => Reply(c, 403, new { error = "this share is read-only for you" });
        int Rev() { lock (gate) return rev; }

        var rel = Q("path") ?? "";
        if (path is "/api/file" or "/api/mkdir" && secrets.Hides(rel)) { await Reply(c, 403, new { error = Hidden }); return; }
        switch (path, post)
        {
            case ("/api/auth", _): await Reply(c, 200, new { ok = true, readOnly = Viewer(), rev = Rev() }); return;
            case ("/api/tree", _): await Reply(c, 200, new { tree = secrets.Tree(true), rev = Rev() }); return;
            case ("/api/changes", _):
                _ = int.TryParse(Q("since"), out var since);
                object news;
                lock (gate) news = new { rev, changes = changes.Where(x => x.Rev > since).Select(x => new { rev = x.Rev, path = x.Path }).ToList() };
                await Reply(c, 200, news);
                return;
            case ("/api/file", false) when HttpMethods.IsGet(c.Request.Method):
                var info = new FileInfo(ProjectFiles.Resolve(root, rel));
                if (!info.Exists) { await Reply(c, 400, new { error = "not a file" }); return; }
                if (info.Length > Files.MaxBytes) { await Reply(c, 400, new { error = "file too large to edit here" }); return; }
                var bytes = await File.ReadAllBytesAsync(info.FullName, c.RequestAborted);
                if (Q("raw") == "1") await Reply(c, 200, bytes, "application/octet-stream"); // byte for byte
                else await Reply(c, 200, new { content = Encoding.UTF8.GetString(bytes), rev = Rev() });
                return;
            case ("/api/file", true):
                if (Viewer()) { await Refuse(); return; }
                var isNew = Q("create") == "1";
                if (isNew && ProjectFiles.Exists(ProjectFiles.ResolveNew(root, rel))) { await Reply(c, 409, new { error = "Something with that name already exists." }); return; }
                using (var body = new MemoryStream())
                {
                    await c.Request.Body.CopyToAsync(body, c.RequestAborted);
                    if (Viewer()) { await Refuse(); return; } // the host may have decided so while this was on its way
                    if (isNew) ProjectFiles.CreateFile(root, rel);
                    await File.WriteAllBytesAsync(ProjectFiles.Resolve(root, rel), body.ToArray(), CancellationToken.None);
                }
                Bump(rel);
                await Reply(c, 200, new { ok = true, rev = Rev() });
                return;
            case ("/api/mkdir", true):
                if (Viewer()) { await Refuse(); return; }
                ProjectFiles.CreateFolder(root, rel);
                Bump("*");
                await Reply(c, 200, new { ok = true, rev = Rev() });
                return;
            default: await Reply(c, 404, new { error = "not found" }); return;
        }
    }

    private async Task Socket(HttpContext c, bool known, string? key, bool asks)
    {
        lock (gate) known = known && MayEnter(key, asks);
        if (!known || !c.WebSockets.IsWebSocketRequest) { await Reply(c, 403, new { error = "not allowed" }); return; }
        using var ws = await c.WebSockets.AcceptWebSocketAsync();
        Client me;
        Task writing;
        lock (gate)
        {
            var guest = Known(key);
            if (!MayEnter(key, asks)) return; // removed just now
            me = new(guest);
            me.Peer = live.Connect(me.Send, false, guest?.Name ?? "Guest", guest?.Id, () => OnlyReads(guest));
            clients.Add(me);
            if (guest is not null) { guest.Clients.Add(me); TellGuests(); }
            me.Send(new { type = "hello", rev, readOnly = OnlyReads(guest), vix = options.Vix.Enabled, codex = Ai("codex")?.Enabled ?? false, claude = Ai("claude")?.Enabled ?? false, opencode = Ai("opencode")?.Enabled ?? false, copilot = Ai("copilot")?.Enabled ?? false, colour = me.Peer.Given });
            writing = me.Write(ws);
        }
        try
        {
            var buffer = new byte[16384];
            using var message = new MemoryStream();
            while (true)
            {
                var r = await ws.ReceiveAsync(buffer, me.Gone.Token);
                if (r.MessageType == WebSocketMessageType.Close || message.Length + r.Count > MaxMessage) break;
                message.Write(buffer, 0, r.Count);
                if (!r.EndOfMessage) continue;
                var m = JsonNode.Parse(message.ToArray());
                message.SetLength(0);
                if (m is not JsonObject) continue;
                var type = m["type"] is JsonValue v && v.TryGetValue<string>(out var named) ? named : "";
                switch (type)
                {
                    case var _ when type.EndsWith("-ask", StringComparison.Ordinal) && Ai(type[..^4]) is not null: _ = AskAi(me, type[..^4], m); break;
                    case var _ when type.EndsWith("-stop", StringComparison.Ordinal) && Ai(type[..^5]) is not null: lock (gate) me.Talks.GetValueOrDefault(type[..^5])?.Asking?.Cancel(); break;
                    case var _ when type.EndsWith("-reset", StringComparison.Ordinal) && Ai(type[..^6]) is not null: lock (gate) EndTalk(me, type[..^6]); break;
                    default: lock (gate) live.Receive(me.Peer, m); break;
                }
            }
        }
        catch (Exception e) when (e is WebSocketException or OperationCanceledException or JsonException or IOException or InvalidOperationException) { /* it went away, or sent what our own page would not */ }
        finally
        {
            lock (gate)
            {
                foreach (var who in me.Talks.Keys.ToArray()) EndTalk(me, who);
                live.Disconnect(me.Peer);
                clients.Remove(me);
                if (me.Guest is { } g) { g.Clients.Remove(me); TellGuests(); }
            }
            me.End();
            try { await writing; } catch (Exception e) when (e is WebSocketException or OperationCanceledException or IOException or InvalidOperationException) { /* it went away */ }
        }
    }

    /* ---- Vix and the other assistants ---- */
    private IGuestAi? Ai(string who) => who == "vix" ? options.Vix : options.Ais?.GetValueOrDefault(who);
    private void EndTalk(Client c, string who)
    {
        if (c.Talks.GetValueOrDefault(who) is not { Session: { } session } talk) return;
        talk.Session = null;
        talk.Asking?.Cancel();
        Ai(who)?.Forget(session);
    }
    /// <summary>Tells the guests who of them is there, after a setting changed.</summary>
    public void AiChanged()
    {
        lock (gate)
            foreach (var who in (options.Ais?.Keys ?? []).Prepend("vix"))
            {
                var on = Ai(who)?.Enabled ?? false;
                foreach (var c in clients) { if (!on) EndTalk(c, who); c.Send(new { type = $"{who}-on", on }); }
            }
    }
    private async Task AskAi(Client c, string who, JsonNode m)
    {
        var name = who == "vix" ? "Vix" : options.AiNames?.GetValueOrDefault(who) ?? who;
        static string Text(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var s) ? s : "";
        var id = m["id"]?.DeepClone();
        void Say(string kind, object? value) => c.Send(new Dictionary<string, object?> { ["type"] = who, ["id"] = id, [kind] = value });
        void Done(string? text, string? error) => c.Send(error is null ? new { type = who, id, done = true, text } : new { type = who, id, done = true, error });
        var text = Text(m["text"]).TrimJs();
        if (Ai(who) is not { Enabled: true } ai) { Done(null, $"{name} is not available here."); return; }
        if (text.Length is 0 or > VixMaxText) { Done(null, $"Write between 1 and {VixMaxText} characters."); return; }
        CancellationTokenSource mine;
        Talk talk;
        string session;
        lock (gate)
        {
            if (!c.Talks.TryGetValue(who, out talk!)) talk = c.Talks[who] = new();
            if (talk.Asking is not null) { Done(null, $"{name} is still answering your last message."); return; }
            session = talk.Session ??= $"guest-{Guid.NewGuid()}";
            mine = talk.Asking = CancellationTokenSource.CreateLinkedTokenSource(c.Gone.Token);
        }
        var file = m["file"] is JsonObject f && f["text"] is not null ? (Vix.Context.Cut(Text(f["name"]), 300), Vix.Context.Cut(Text(f["text"]), (int)Files.MaxBytes)) : ((string, string)?)null;
        try
        {
            var said = await ai.Ask(new(c.Guest?.Name ?? "Guest", () => { lock (gate) return !OnlyReads(c.Guest); }), session, text, file, Say, mine.Token);
            if (mine.IsCancellationRequested) Done(null, "Stopped."); else Done(said, null);
        }
        // What went wrong may name folders of this computer, so a guest only learns that it did.
        catch (Exception e) { Done(null, mine.IsCancellationRequested ? "Stopped." : e is GuestAiException ? e.Message : $"{name} could not answer."); }
        finally { lock (gate) talk.Asking = null; mine.Dispose(); }
    }

    /// <summary>
    /// What Discord, Slack and others show for a pasted link. They read it without the token, and whoever is in that chat sees it,
    /// so it says nothing about the project. The picture needs its full address, which only the request knows: the link may lead through a tunnel.
    /// </summary>
    public static string Embed(string host, string proto)
    {
        const string text = "You've been invited to code together";
        List<(string, string)> tags = [("og:type", "website"), ("og:site_name", "CodeSec"), ("og:title", text), ("theme-color", "#39d6c9")];
        if (host.Has(@"^([\w.-]+|\[[0-9a-f:.]+\])(:\d+)?$", "i"))
        {
            var image = $"{(proto.Has(@"^https\b", "i") ? "https" : "http")}://{host}/invite.png?v=2"; // chat programs keep a picture by its address: count up when it changes
            tags.AddRange([("og:image", image), ("og:image:type", "image/png"), ("og:image:width", "1200"), ("og:image:height", "630"), ("og:image:alt", text), ("twitter:card", "summary_large_image")]);
        }
        return string.Concat(tags.Select(t => $"<meta {(t.Item1.StartsWith("og:", StringComparison.Ordinal) ? "property" : "name")}=\"{t.Item1}\" content=\"{t.Item2}\">"));
    }
}
