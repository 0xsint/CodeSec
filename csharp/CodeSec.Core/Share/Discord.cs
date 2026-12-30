using System.Buffers.Binary;
using System.IO.Pipes;
using System.Net.Sockets;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Share;

/// <summary>
/// What Discord shows about CodeSec, and two ways from there to a share. It talks to the Discord program on this computer over its
/// local pipe; nothing goes out by itself. A button on the profile is a plain link, which opens the browser. A game invite, for a
/// chat, Discord only gives to a program here, which opens the link in the browser. Whoever can see the profile can use these, so
/// the link has to be one that always asks the host.
/// </summary>
public sealed class Discord(Action<string> onJoin)
{
    public const string ClientId = "1586183363616841934";
    private const int MaxFrame = 1024 * 1024, MaxUrl = 512, MaxSecret = 128, MaxLine = 128, MaxButton = 32; // Discord's limits
    private const int Handshake = 0, Frame = 1, Close = 2, Ping = 3, Pong = 4;

    private readonly object gate = new();
    private string id = ClientId, refused = "";
    private CancellationTokenSource? on;
    private Stream? pipe;
    private bool ready, later;
    private JsonObject? wanted;
    private string? shown; // what Discord was last told
    private long last;
    /// <summary>Discord refused a button and an invite together.</summary>
    public bool NotBoth { get; private set; }
    /// <summary>Why Discord did not take the last activity.</summary>
    public string Refused { get { lock (gate) return refused; } }
    public string State { get { lock (gate) return on is null ? "off" : ready ? "connected" : "waiting"; } }
    // For tests
    public Func<IEnumerable<string>> Places { get; init; } = Pipes;
    public int RetryMs { get; init; } = 20_000;
    public int GapMs { get; init; } = 4000;

    /// <summary>The application to show: the user's own, or CodeSec's when that is empty or cannot be one.</summary>
    public static string AppId(string typed) => typed.TrimJs() is var t && t.Has(@"^\d{17,20}$") ? t : ClientId;

    private static IEnumerable<string> Pipes()
    {
        if (Environment.GetEnvironmentVariable("CODESEC_DISCORD") is { Length: > 0 } test) return [test]; // so that tests leave the real one alone
        if (OperatingSystem.IsWindows()) return Enumerable.Range(0, 10).Select(i => $"discord-ipc-{i}");
        var folder = Environment.GetEnvironmentVariable("XDG_RUNTIME_DIR") ?? Environment.GetEnvironmentVariable("TMPDIR") ?? Path.GetTempPath();
        return new[] { "", "app/com.discordapp.Discord", "snap.discord" }.SelectMany(sub => Enumerable.Range(0, 10).Select(i => Path.Combine(folder, sub, $"discord-ipc-{i}"))).Where(File.Exists);
    }
    private static async Task<Stream?> Open(string place, CancellationToken stop)
    {
        try
        {
            if (OperatingSystem.IsWindows())
            {
                var p = new NamedPipeClientStream(".", place, PipeDirection.InOut, PipeOptions.Asynchronous);
                try { await p.ConnectAsync(0, stop); return p; } catch { p.Dispose(); throw; }
            }
            var s = new Socket(AddressFamily.Unix, SocketType.Stream, ProtocolType.Unspecified);
            try { await s.ConnectAsync(new UnixDomainSocketEndPoint(place), stop); return new NetworkStream(s, true); } catch { s.Dispose(); throw; }
        }
        catch (Exception e) when (e is IOException or TimeoutException or SocketException or UnauthorizedAccessException) { return null; }
    }

    private void Write(int op, object data)
    {
        var body = JsonSerializer.SerializeToUtf8Bytes(data, Report.Line);
        var all = new byte[8 + body.Length];
        BinaryPrimitives.WriteInt32LittleEndian(all, op);
        BinaryPrimitives.WriteInt32LittleEndian(all.AsSpan(4), body.Length);
        body.CopyTo(all, 8);
        try { pipe?.Write(all); } catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException) { /* the reader notices */ }
    }

    /// <summary>Tells Discord, but not more often than it allows (5 times in 20 seconds).</summary>
    private void Show()
    {
        var now = wanted;
        if (NotBoth && now?["buttons"] is not null && now["secrets"] is not null) { now = now.DeepClone().AsObject(); now.Remove("secrets"); }
        var text = now?.ToJsonString(Report.Line) ?? "null";
        if (!ready || later || text == shown) return;
        var wait = last + GapMs - Environment.TickCount64;
        if (last != 0 && wait > 0) { later = true; _ = Task.Delay((int)wait).ContinueWith(_ => { lock (gate) { later = false; Show(); } }, TaskScheduler.Default); return; }
        (last, shown) = (Environment.TickCount64, text);
        Write(Frame, new { cmd = "SET_ACTIVITY", args = new { pid = Environment.ProcessId, activity = now }, nonce = Guid.NewGuid() });
    }

    private async Task Run(CancellationToken stop)
    {
        while (!stop.IsCancellationRequested)
        {
            foreach (var place in Places())
            {
                if (await Open(place, stop) is not { } p) continue;
                lock (gate)
                {
                    if (stop.IsCancellationRequested) { p.Dispose(); return; }
                    pipe = p;
                    Write(Handshake, new { v = 1, client_id = id });
                }
                try { await Listen(p, stop); }
                catch (Exception e) when (e is IOException or JsonException or ObjectDisposedException or OperationCanceledException or InvalidOperationException) { /* it closed, or is something else */ }
                lock (gate) if (pipe == p) { pipe = null; ready = false; }
                await p.DisposeAsync();
                break;
            }
            try { await Task.Delay(RetryMs, stop); } catch (OperationCanceledException) { return; } // Discord may be started later
        }
    }
    private async Task Listen(Stream from, CancellationToken stop)
    {
        var head = new byte[8];
        while (true)
        {
            await from.ReadExactlyAsync(head, stop);
            var (op, size) = (BinaryPrimitives.ReadInt32LittleEndian(head), BinaryPrimitives.ReadInt32LittleEndian(head.AsSpan(4)));
            if (size is < 0 or > MaxFrame) return;
            var body = new byte[size];
            await from.ReadExactlyAsync(body, stop);
            var data = JsonNode.Parse(body);
            string? join = null;
            lock (gate)
            {
                if (pipe != from) return;
                if (op == Ping) Write(Pong, data!);
                else if (op == Close) { refused = Short(data?["message"], "it closed the connection"); return; } // e.g. no application has this ID
                else if (op == Frame && data is JsonObject m) join = Receive(m);
            }
            if (join is not null) onJoin(join);
        }
    }
    private static string Short(JsonNode? n, string or) => n?.ToString() is { Length: > 0 } s ? s.Length > 300 ? s[..300] : s : or;
    private string? Receive(JsonObject m)
    {
        var (cmd, evt, data) = (m["cmd"]?.ToString(), m["evt"]?.ToString(), m["data"]);
        if (evt == "READY")
        {
            (ready, refused, NotBoth, shown) = (true, "", false, null);
            Write(Frame, new { cmd = "SUBSCRIBE", evt = "ACTIVITY_JOIN", nonce = Guid.NewGuid() });
            Show();
        }
        else if (evt == "ACTIVITY_JOIN") return data?["secret"]?.ToString();
        else if (cmd == "SET_ACTIVITY")
        {
            var sent = shown is null ? null : JsonNode.Parse(shown);
            if (evt == "ERROR" && !NotBoth && sent?["buttons"] is not null && sent["secrets"] is not null) { NotBoth = true; Show(); } // the button works for everyone, so that one stays
            else refused = evt == "ERROR" ? Short(data?["message"], "no reason given") : "";
        }
        return null;
    }

    public void Start() { lock (gate) if (on is null) { on = new(); var stop = on.Token; _ = Task.Run(() => Run(stop)); } }
    /// <summary>Closing the pipe also takes the activity off the profile.</summary>
    public void Stop()
    {
        lock (gate)
        {
            on?.Cancel();
            (on, ready, refused) = (null, false, "");
            pipe?.Dispose();
            pipe = null;
        }
    }
    /// <summary>Shows it as another application. That belongs to the connection, so it starts again.</summary>
    public void SetApp(string next)
    {
        lock (gate)
        {
            if (next == id) return;
            id = next;
            if (on is not null) { Stop(); Start(); }
        }
    }
    public void Set(JsonObject? activity) { lock (gate) { wanted = activity; Show(); } }

    public sealed record Shared(string Id, int Guests, string? Link, string By);
    /// <summary>
    /// The button's link, or null when Discord would not take it.
    /// </summary>
    public static string? JoinLink(string url, string token) => $"{url}/?token={token}" is var link && link.Has(@"^https?:\/\/[^\/]") && link.Length <= MaxUrl ? link : null;

    /// <summary>What Discord is to show. The names are only given if the user wants them shown. texts: the user's own; a line that ends up empty is left out.</summary>
    public static JsonObject Activity(long since, string file, string project, Shared? share, Func<string, string> texts)
    {
        string Fill(string key, int max = MaxLine)
        {
            var full = texts(key).Swap(@"\{(file|project|people)\}", "g", m => m.Groups[1].Value switch { "file" => file, "project" => project, _ => $"{(share?.Guests ?? 0) + 1}" }).Swap(@"\s+", "g", _ => " ").TrimJs();
            var runes = full.EnumerateRunes().ToList();
            return runes.Count < 2 ? "" : runes.Count > max ? string.Concat(runes.Take(max - 1)) + "…" : full; // Discord refuses a line of one character
        }
        var a = new JsonObject { ["timestamps"] = new JsonObject { ["start"] = since }, ["instance"] = false };
        var details = Fill(file != "" ? "editing" : "noFile");
        var state = share is not null ? Fill("sharing") : project != "" ? Fill("project") : "";
        if (details != "") a["details"] = details;
        if (state != "") a["state"] = state;
        if (share is { Link: { } link })
        {
            var size = share.Guests + 1;
            a["party"] = new JsonObject { ["id"] = share.Id, ["size"] = new JsonArray(size, Math.Max(16, size + 1)) };
            if (share.By != "invite") a["buttons"] = new JsonArray(new JsonObject { ["label"] = Fill("button", MaxButton) is { Length: > 0 } b ? b : "Join in browser", ["url"] = link });
            if (share.By != "button" && link.Length <= MaxSecret) a["secrets"] = new JsonObject { ["join"] = link };
        }
        return a;
    }
}
