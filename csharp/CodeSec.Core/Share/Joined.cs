using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Web;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Share;

/// <summary>What the window hears of a shared project that was joined.</summary>
public sealed record JoinedEvents(Action<string, bool> OnState, Action<object> OnLive, Action<bool> OnMode, Action<string> OnProblem, Action<string> OnEnded);

/// <summary>
/// Somebody else's shared project, opened in this CodeSec. Its files are copied into a folder here, so that the whole editor works on
/// them, and both sides are kept the same: what changes there is written here, what is saved here is sent there, and open files
/// are typed in together. To the host this is a guest like one in a browser, with the same rights.
/// The host is not trusted: what it names a file decides nothing about where one is written, and it gets only files of this folder.
/// Everything here happens one after the other, on a scheduler of its own; "await" lets something else have its turn.
/// </summary>
public sealed class Joined
{
    private const int MaxFiles = 5000, MaxNew = 50, AtOnce = 6, SaveMs = 10_000; // new files sent at once: more are the output of some program
    private const long MaxTotal = 500L * 1024 * 1024;
    private static readonly HttpClient Http = new(new SocketsHttpHandler { AllowAutoRedirect = false }) { Timeout = TimeSpan.FromSeconds(60) };

    private sealed class Away(string message) : Exception(message); // the host cannot be reached
    private sealed class Refused(string message, int status) : Exception(message) { public int Status => status; }
    private sealed class Doc { public string Text = ""; public int Rev; public bool Dirty, Reloads; }

    private readonly TaskFactory turn = new(CancellationToken.None, TaskCreationOptions.DenyChildAttach, TaskContinuationOptions.None, new ConcurrentExclusiveSchedulerPair().ExclusiveScheduler);
    private readonly Uri at;
    private readonly string token, name, folder;
    private readonly JoinedEvents events;
    private readonly int retryMs, goneMs;
    private readonly CancellationTokenSource stop = new();
    private readonly Dictionary<string, string> known = []; // the hash of what both sides had last
    private readonly Dictionary<string, string> versions = []; // the host's version that was looked at
    private readonly Dictionary<string, Doc> live = []; // files open in the editor and tied to the host's
    private readonly Dictionary<string, bool> asked = []; // those it opened, tied or not, and whether it reloads them
    private readonly Dictionary<string, (string? Had, TaskCompletionSource Done)> saving = []; // until the host answered
    private readonly HashSet<string> touched = [];
    private string guest = "";
    private ClientWebSocket? ws;
    private Channel? outbox;
    private bool opened, flushing, syncing;
    private FileSystemWatcher? watcher;
    private long lostAt;
    private Task line = Task.CompletedTask;

    /// <summary>What waits to be sent: a socket takes one message at a time.</summary>
    private sealed class Channel { public readonly System.Threading.Channels.Channel<byte[]> Queue = System.Threading.Channels.Channel.CreateUnbounded<byte[]>(); }

    public string Host => at.Authority;
    public string? Root { get; private set; }
    public bool ReadOnly { get; private set; } = true;
    public bool Ended { get; private set; }

    public Joined(string link, string name, string folder, JoinedEvents events, int retryMs = 1500, int goneMs = 60_000)
    {
        at = new(link);
        token = HttpUtility.ParseQueryString(at.Query)["token"]!;
        (this.name, this.folder, this.events, this.retryMs, this.goneMs) = (name, folder, events, retryMs, goneMs);
    }

    private static string Hash(byte[] bytes) => Convert.ToHexStringLower(SHA256.HashData(bytes));
    private Task Go(Func<Task> what) => turn.StartNew(what).Unwrap();
    private T Now<T>(Func<T> what) => turn.StartNew(what).GetAwaiter().GetResult();

    /// <summary>A path from the host if it names a file inside the project on every system, and not one Git runs programs from.</summary>
    public static string? Safe(string? rel)
    {
        if (string.IsNullOrEmpty(rel) || rel.Length > 400) return null;
        foreach (var part in rel.Split('/'))
        {
            if (part is "" or "." or ".." || part.Has(@"[\\:*?""<>|\x00-\x1f]") || part.Has("[. ]$") || part.Has(@"^(con|prn|aux|nul|com\d|lpt\d|conin\$|conout\$)(\..*)?$", "i")) return null;
            if (part.Swap(@"[\u200c-\u200f\u202a-\u202e\u2060-\u206f\ufeff]", "g", _ => "").Has(@"^(\.git|git~\d+)$", "i")) return null;
        }
        return rel;
    }

    /* ---- files here ---- */
    private string Full(string rel) => Path.Combine([Root!, .. rel.Split('/')]);
    private bool Inside(string full) => ProjectFiles.Real(full) is var real && (real == Root || real.StartsWith(Root + Path.DirectorySeparatorChar, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal));
    /// <summary>What is there, or null. Never follows a link out of the folder.</summary>
    private byte[]? Here(string rel)
    {
        try { var f = new FileInfo(Full(rel)); return f.Exists && f.LinkTarget is null && Inside(f.FullName) ? File.ReadAllBytes(f.FullName) : null; }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException) { return null; }
    }
    private void Put(string rel, byte[] bytes)
    {
        var full = Full(rel);
        var parent = Path.GetDirectoryName(full)!;
        // Before anything is made: a folder in between may be a link that leads elsewhere.
        var there = parent;
        while (!ProjectFiles.Exists(there)) there = Path.GetDirectoryName(there)!;
        if (!Inside(there)) throw new CodeSecException("outside the folder");
        Directory.CreateDirectory(parent);
        known[rel] = Hash(bytes); // first, so that the watcher finds nothing new
        if (new FileInfo(full) is { LinkTarget: not null } linked) linked.Delete();
        File.WriteAllBytes(full, bytes);
    }

    /* ---- requests ---- */
    private async Task<byte[]> Ask(HttpMethod method, string what, byte[]? body = null, bool raw = false, params (string, string)[] args)
    {
        var query = string.Join('&', args.Append(("token", token)).Concat(guest == "" ? [] : [("guest", guest)]).Select(p => $"{p.Item1}={Uri.EscapeDataString(p.Item2)}"));
        using var request = new HttpRequestMessage(method, new Uri(at, $"/api/{what}?{query}"));
        if (body is not null) request.Content = new ByteArrayContent(body);
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("*/*"));
        byte[] bytes;
        int status;
        try
        {
            using var r = await Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, stop.Token);
            status = (int)r.StatusCode;
            await using var from = await r.Content.ReadAsStreamAsync(stop.Token);
            using var all = new MemoryStream();
            var buffer = new byte[65536];
            for (int n; (n = await from.ReadAsync(buffer, stop.Token)) > 0;)
            {
                all.Write(buffer, 0, n);
                if (all.Length > (raw ? Files.MaxBytes : 16 * 1024 * 1024)) throw new CodeSecException("The answer was too large.");
            }
            bytes = all.ToArray();
        }
        catch (Exception e) when (e is HttpRequestException or IOException or OperationCanceledException)
        {
            throw stop.IsCancellationRequested ? new CodeSecException("Stopped.") : new Away($"{Host} cannot be reached. The share may have ended.");
        }
        if (status == 200) return bytes;
        string? error = null;
        try { error = JsonNode.Parse(bytes)?["error"]?.ToString(); } catch (Exception e) when (e is JsonException or InvalidOperationException) { throw new Away($"{Host} answered {status}."); } // a tunnel's own page
        throw new Refused(error is { Length: > 0 } ? Context(error) : $"{Host} answered {status}.", status);
    }
    private static string Context(string s) => s.Length > 200 ? s[..200] : s;
    private async Task<JsonNode> Json(HttpMethod method, string what, params (string, string)[] args)
    {
        var bytes = await Ask(method, what, null, false, args);
        try { return JsonNode.Parse(bytes) ?? throw new Away($"{Host} answered nothing."); } catch (JsonException) { throw new Away($"{Host} did not answer as CodeSec does."); }
    }
    private static string? Text(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var s) ? s : null;

    /// <summary>Asks to come in, and waits for the host's answer.</summary>
    private async Task ComeIn()
    {
        var failed = 0;
        while (true)
        {
            JsonNode r;
            try { r = await Json(HttpMethod.Post, "join", ("name", name)); failed = 0; }
            catch (Refused e) when (e.Status == 401) { throw new CodeSecException("This link is no longer valid. Ask for a new one."); }
            catch (Away) when (guest != "" && ++failed <= 5) { r = new JsonObject(); }
            guest = Text(r["guest"]) ?? guest;
            switch (Text(r["state"]))
            {
                case "in": return;
                case "out": throw new CodeSecException("The host did not let you in.");
                case "name": throw new CodeSecException("Enter a name first. The host sees it.");
                case var state: events.OnState(state == "full" ? "Several people are waiting to join. Trying again…" : "Waiting for the host to let you in…", true); break;
            }
            try { await Task.Delay(2000, stop.Token); } catch (OperationCanceledException) { throw new CodeSecException("Stopped."); }
        }
    }

    /// <summary>One thing at a time, so that a late answer never overtakes a newer one.</summary>
    private void Next(Func<Task> what)
    {
        var before = line;
        line = Go(async () =>
        {
            await before;
            if (Ended) return;
            try { await what(); }
            catch (Away) { /* it is tried again once the host is back */ }
            catch (Exception e) { if (!Ended) events.OnProblem(e.Message); }
        });
    }

    /// <summary>The host's files, without those that cannot be here.</summary>
    private async Task<(string Name, List<(string Path, string V, long Size)> Files, int Odd)> ListThere()
    {
        var tree = (await Json(HttpMethod.Get, "tree"))["tree"];
        var (files, taken, odd) = (new List<(string, string, long)>(), new HashSet<string>(), 0);
        void Walk(JsonNode? node, int depth)
        {
            if (node?["children"] is not JsonArray children) return;
            foreach (var c in children)
            {
                if (c is not JsonObject || (c["secret"] is JsonValue s && s.TryGetValue<bool>(out var secret) && secret)) continue;
                if (Text(c["type"]) == "dir") { if (depth < 60) Walk(c, depth + 1); continue; }
                if (Text(c["v"]) is not { } v) throw new CodeSecException("The host has an older CodeSec, whose projects only open in the browser. Both need 0.3.1 or later.");
                // "a.js" and "A.js" are one file on Windows.
                if (Safe(Text(c["path"])) is not { } path || files.Count >= MaxFiles || !taken.Add(path.ToLowerInvariant())) { odd++; continue; }
                files.Add((path, v, c["size"] is JsonValue n && n.TryGetValue<long>(out var size) ? size : 0));
            }
        }
        Walk(tree, 0);
        return (Text(tree?["name"]) ?? "", files, odd);
    }

    /// <summary>Fetches one file, unless what is here has not been sent yet.</summary>
    private async Task<bool> Pull(string rel, string v, long size)
    {
        if (live.ContainsKey(rel)) return true; // its text comes over the live connection
        if (size > Files.MaxBytes) { versions[rel] = v; return false; }
        byte[] bytes;
        try { bytes = await Ask(HttpMethod.Get, "file", null, true, ("path", rel), ("raw", "1")); }
        catch (Exception e) when (e is Refused or CodeSecException && !stop.IsCancellationRequested) { versions[rel] = v; return false; } // for example a link out of the project
        if (live.ContainsKey(rel)) return true;
        var mine = Here(rel);
        var same = mine is not null && mine.AsSpan().SequenceEqual(bytes);
        if (mine is not null && !same && Hash(mine) != known.GetValueOrDefault(rel)) return true; // changed here too; Push sorts it out
        versions[rel] = v;
        if (same) known[rel] = Hash(bytes); else Put(rel, bytes);
        return true;
    }

    private async Task<int> SyncAll(Action<int, int>? progress = null)
    {
        var there = await ListThere();
        if (Root is null)
        {
            var called = there.Name.Swap(@"[^\p{L}\p{N} ._-]", "gu", _ => "_");
            if (called.Length > 60) called = called[..60];
            var root = Path.Combine(folder, Safe(called) is not null && !Files.Skip.Contains(called) ? called : "shared project");
            Directory.CreateDirectory(root);
            Root = ProjectFiles.Real(root);
        }
        var paths = there.Files.Select(f => f.Path).ToHashSet();
        foreach (var (rel, had) in known.ToList())
        {
            if (paths.Contains(rel)) continue;
            var mine = Here(rel);
            known.Remove(rel);
            versions.Remove(rel);
            if (mine is not null && Hash(mine) == had) File.Delete(Full(rel)); // deleted there
        }
        var todo = there.Files.Where(f => versions.GetValueOrDefault(f.Path) != f.V).ToList();
        var total = 0L;
        var wanted = todo.Where(f => f.Size > Files.MaxBytes || (total += Math.Max(0, f.Size)) <= MaxTotal).ToList();
        var (left, done, i) = (there.Odd + todo.Count - wanted.Count, 0, 0);
        async Task Some()
        {
            while (i < wanted.Count)
            {
                var (path, v, size) = wanted[i++];
                if (!await Pull(path, v, size)) left++;
                progress?.Invoke(++done, wanted.Count);
            }
        }
        await Task.WhenAll(Enumerable.Range(0, AtOnce).Select(_ => Some()));
        return left;
    }

    /// <summary>Writes the shared text of an open file here, once the host has it on disk.</summary>
    private void Settle(string rel)
    {
        if (!live.TryGetValue(rel, out var doc) || doc.Dirty) return;
        var mine = Here(rel);
        var before = mine is null ? "" : Encoding.UTF8.GetString(mine);
        if (mine is not null && Hash(mine) != known.GetValueOrDefault(rel)) return; // on its way there
        var text = (before.StartsWith('\ufeff') ? "\ufeff" : "") + (before.Contains("\r\n") ? doc.Text.Replace("\n", "\r\n") : doc.Text);
        if (before != text || mine is null) Put(rel, Encoding.UTF8.GetBytes(text));
        events.OnLive(new { type = "saved", path = rel, dirty = false });
    }
    private async Task PutBack(string rel)
    {
        versions.Remove(rel);
        if (live.TryGetValue(rel, out var doc)) { doc.Dirty = false; Settle(rel); } else await Pull(rel, "", 0);
    }

    /// <summary>Something here is no longer what both sides had. Sends it, or puts back what may not change.</summary>
    private async Task Push(string rel)
    {
        var had = known.GetValueOrDefault(rel);
        if (Here(rel) is not { } mine)
        {
            if (had is null) return;
            events.OnProblem($"{rel}: only the host can delete or rename files of a shared project, so it was put back.");
            known.Remove(rel);
            await PutBack(rel);
            return;
        }
        var now = Hash(mine);
        if (had == now) return;
        if (ReadOnly)
        {
            if (had is null) return; // a file of one's own, such as the output of a program
            events.OnProblem($"{rel}: this share is read-only for you, so your change was undone.");
            known[rel] = now;
            await PutBack(rel);
            return;
        }
        if (mine.Length > Files.MaxBytes) { events.OnProblem($"{rel} is larger than 2 MB, so it was not sent to the host."); return; }
        if (live.GetValueOrDefault(rel) is { Reloads: true })
        {
            // The editor's typing may still be on its way, so it says when to save.
            known[rel] = now;
            var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            saving[rel] = (had, done);
            events.OnLive(new { type = "save", path = rel, text = Encoding.UTF8.GetString(mine).TrimStart('\ufeff').Replace("\r\n", "\n").Replace('\r', '\n') });
            if (await Task.WhenAny(done.Task, Task.Delay(SaveMs)) != done.Task) { events.OnProblem($"{rel}: the host has not confirmed that it saved this."); saving.Remove(rel); }
            return;
        }
        if (had is not null)
        {
            byte[]? there = null;
            try { there = await Ask(HttpMethod.Get, "file", null, true, ("path", rel), ("raw", "1")); } catch (Exception e) when (e is Refused or CodeSecException) { /* it is gone there */ }
            if (there is not null && Hash(there) != had && !there.AsSpan().SequenceEqual(mine))
            {
                known[rel] = Hash(there);
                events.OnProblem($"{rel} changed at the host and here, so yours was not sent. Save it again to replace the host's.");
                return;
            }
        }
        try
        {
            await Ask(HttpMethod.Post, "file", mine, false, had is null ? [("path", rel), ("create", "1")] : [("path", rel)]);
            known[rel] = now;
        }
        catch (Exception e) when (e is Refused or CodeSecException)
        {
            events.OnProblem($"{rel} was not sent to the host: {e.Message}");
            if (had is not null) known[rel] = now; // once is enough to say so
            return;
        }
        if (had is null && asked.ContainsKey(rel)) Tell(new { type = "open", path = rel, rev = (int?)null }); // now there is something to open
    }

    private void Finish(string rel) { if (saving.Remove(rel, out var s)) s.Done.TrySetResult(); }
    /// <summary>The answer will not come: what was being saved counts as not sent yet.</summary>
    private void Unsaid(string rel)
    {
        if (!saving.TryGetValue(rel, out var s)) return;
        if (s.Had is not null) known[rel] = s.Had; else known.Remove(rel);
        Finish(rel);
    }

    /* ---- what changes here ---- */
    private void Flush()
    {
        if (Ended || ws is null) return; // sent once the host is back
        var all = touched.ToList();
        touched.Clear();
        var fresh = all.Where(rel => !known.ContainsKey(rel)).ToHashSet();
        if (fresh.Count > MaxNew && !ReadOnly) events.OnProblem($"{fresh.Count} new files appeared at once, so they were kept here and not sent to the host.");
        foreach (var rel in all) if (!fresh.Contains(rel) || fresh.Count <= MaxNew) Next(() => Push(rel));
    }
    private void FlushSoon()
    {
        if (flushing) return;
        flushing = true; // one save causes several events
        _ = Go(async () => { await Task.Delay(250); flushing = false; Flush(); });
    }
    private void Touch(string rel)
    {
        if (Ended || Safe(rel) is null || rel.Split('/').Any(Files.Skip.Contains)) return;
        touched.Add(rel);
        FlushSoon();
    }
    private void Watch()
    {
        var w = new FileSystemWatcher(Root!) { IncludeSubdirectories = true, InternalBufferSize = 65536, NotifyFilter = NotifyFilters.FileName | NotifyFilters.DirectoryName | NotifyFilters.LastWrite | NotifyFilters.Size };
        void Seen(string? n) { if (n is not null) _ = turn.StartNew(() => { if (!Directory.Exists(Path.Combine(Root!, n))) Touch(ProjectFiles.Slashes(n)); else foreach (var f in Directory.EnumerateFiles(Path.Combine(Root!, n), "*", new EnumerationOptions { RecurseSubdirectories = true })) Touch(ProjectFiles.Slashes(Path.GetRelativePath(Root!, f))); }); }
        w.Changed += (_, e) => { if (!Directory.Exists(e.FullPath)) Seen(e.Name); };
        w.Created += (_, e) => Seen(e.Name); // a folder that was moved here comes with its files, of which nothing is said
        w.Deleted += (_, _) => _ = turn.StartNew(Missing);
        w.Renamed += (_, e) => { Seen(e.Name); _ = turn.StartNew(Missing); };
        w.Error += (_, _) => _ = turn.StartNew(() => { if (Ended) return; if (Directory.Exists(Root)) Recheck(); else events.OnProblem("The copy of the shared project can no longer be watched, so changes are not sent. Join again."); });
        w.EnableRaisingEvents = true;
        watcher = w;
    }
    /// <summary>A deleted folder takes its files along, of which nothing is said.</summary>
    private void Missing() { foreach (var rel in known.Keys.ToList()) if (!File.Exists(Full(rel))) Touch(rel); }
    private void Recheck() { foreach (var (rel, had) in known.ToList()) if (Here(rel) is not { } mine || Hash(mine) != had) Touch(rel); }

    /* ---- the live connection ---- */
    private void Tell(object message) => outbox?.Queue.Writer.TryWrite(JsonSerializer.SerializeToUtf8Bytes(message, JsonSerializerOptions.Web));
    private void SyncLater()
    {
        if (syncing) return;
        syncing = true;
        _ = Go(async () => { await Task.Delay(300); syncing = false; if (opened) Next(async () => await SyncAll()); });
    }

    private void Receive(JsonNode m)
    {
        var type = Text(m["type"]);
        switch (type)
        {
            case "change": SyncLater(); return;
            case "hello" or "mode": ReadOnly = m["readOnly"]?.GetValueKind() != JsonValueKind.False; events.OnMode(ReadOnly); return;
            case "removed": End("The host ended your visit."); return;
            case "ended": End("The host stopped sharing."); return;
            case "people": events.OnLive(m); return;
        }
        if (Text(m["path"]) is not { } rel || !asked.TryGetValue(rel, out var reloads) || type is not ("doc" or "ops" or "saved" or "error" or "cursor")) return;
        var dirty = m["dirty"]?.GetValueKind() == JsonValueKind.True;
        if (type == "doc") live[rel] = new() { Text = Text(m["text"]) ?? "", Rev = (int)m["rev"]!, Dirty = dirty, Reloads = reloads };
        var doc = live.GetValueOrDefault(rel);
        if (type == "ops" && doc is not null)
        {
            foreach (var h in m["ops"]!.AsArray()) if ((int)h!["rev"]! is var rev && rev > doc.Rev) (doc.Text, doc.Rev) = (h["op"].Deserialize<Op>()!.Apply(doc.Text), rev);
            doc.Dirty = dirty;
        }
        if (type == "saved" && doc is not null) doc.Dirty = false;
        if (type == "error" && doc is null && !known.ContainsKey(rel)) return; // a file that is only here
        events.OnLive(m);
        if (type is "saved" or "error") Finish(rel);
        if (type is not ("cursor" or "error")) Settle(rel);
    }

    private async Task Connect()
    {
        var mine = new ClientWebSocket();
        mine.Options.KeepAliveInterval = TimeSpan.FromSeconds(25);
        var url = new UriBuilder(at) { Scheme = at.Scheme == "https" ? "wss" : "ws", Path = "/ws", Query = $"token={Uri.EscapeDataString(token)}&guest={Uri.EscapeDataString(guest)}" }.Uri;
        using (var limit = CancellationTokenSource.CreateLinkedTokenSource(stop.Token))
        {
            limit.CancelAfter(20_000);
            try { await mine.ConnectAsync(url, limit.Token); }
            catch (Exception e) when (e is WebSocketException or OperationCanceledException) { mine.Dispose(); throw stop.IsCancellationRequested ? new CodeSecException("Stopped.") : new Away($"The connection to {Host} failed."); }
        }
        var box = new Channel();
        (ws, outbox, lostAt) = (mine, box, 0);
        _ = Task.Run(async () =>
        {
            try { await foreach (var bytes in box.Queue.Reader.ReadAllAsync()) await mine.SendAsync(bytes, WebSocketMessageType.Text, true, CancellationToken.None); }
            catch (Exception e) when (e is WebSocketException or ObjectDisposedException or InvalidOperationException or IOException) { /* the reader below notices */ }
        });
        _ = Go(() => Listen(mine, box));
    }
    private async Task Listen(ClientWebSocket mine, Channel box)
    {
        try
        {
            var buffer = new byte[65536];
            using var all = new MemoryStream();
            while (!Ended)
            {
                var r = await mine.ReceiveAsync(buffer, stop.Token);
                if (r.MessageType == WebSocketMessageType.Close || all.Length + r.Count > 32 * 1024 * 1024) break;
                all.Write(buffer, 0, r.Count);
                if (!r.EndOfMessage) continue;
                var bytes = all.ToArray();
                all.SetLength(0);
                try { if (JsonNode.Parse(bytes) is JsonObject m) Receive(m); }
                catch (Exception e) when (e is not OperationCanceledException) { events.OnProblem($"The host sent something odd: {e.Message}"); }
            }
        }
        catch (Exception e) when (e is WebSocketException or OperationCanceledException or IOException or ObjectDisposedException) { /* lost */ }
        box.Queue.Writer.TryComplete();
        mine.Dispose();
        if (ws != mine) return;
        (ws, outbox) = (null, null);
        if (Ended) return;
        lostAt = Environment.TickCount64;
        foreach (var rel in saving.Keys.ToList()) Unsaid(rel);
        events.OnLive(new { type = "offline" });
        events.OnProblem($"The connection to {Host} was lost. Trying again…");
        for (var wait = retryMs; !Ended; wait = retryMs * 2)
        {
            await Task.Delay(wait);
            if (Ended) return;
            try
            {
                var r = await Json(HttpMethod.Post, "join", ("name", name));
                if (Text(r["state"]) == "out") { End("The host ended your visit."); return; }
                guest = Text(r["guest"]) ?? guest;
                if (Text(r["state"]) == "in")
                {
                    await Connect();
                    events.OnProblem($"Connected to {Host} again.");
                    events.OnLive(new { type = "online" });
                    Recheck(); // saved meanwhile
                    if (touched.Count > 0) FlushSoon();
                    SyncLater();
                    return;
                }
            }
            catch (Refused e) when (e.Status == 401) { End("The share has ended."); return; }
            catch (Exception e) when (e is Away or Refused or CodeSecException) { /* once more */ }
            if (!Ended && Environment.TickCount64 - lostAt > goneMs) { End("The share has ended."); return; }
        }
    }

    private void Halt()
    {
        Ended = true;
        stop.Cancel();
        if (watcher is { } w) _ = Task.Run(w.Dispose);
        watcher = null;
        foreach (var rel in saving.Keys.ToList()) Unsaid(rel);
        outbox?.Queue.Writer.TryComplete();
    }
    /// <summary>It ended by itself: the copy stays, so that nothing written here is lost.</summary>
    private void End(string why)
    {
        if (Ended) return;
        Halt();
        events.OnLive(new { type = "stopped" });
        events.OnEnded(why);
    }

    private bool Sent()
    {
        if (Root is null) return true;
        try { return Directory.EnumerateFiles(Root, "*", new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.None }).All(f => ProjectFiles.Slashes(Path.GetRelativePath(Root, f)) is var rel && Here(rel) is { } mine && known.GetValueOrDefault(rel) == Hash(mine)); }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { return false; }
    }
    /// <summary>Whether everything in the folder is at the host too.</summary>
    public bool AllSent => Now(Sent);

    /// <summary>Returns the folder of the copy, once it is whole.</summary>
    public async Task<string> Start()
    {
        await Go(async () =>
        {
            try
            {
                events.OnState($"Connecting to {Host}…", false);
                await ComeIn();
                await Connect(); // first, so that nothing that changes from now on is missed
                events.OnState("Getting the list of files…", false);
                var left = await SyncAll((done, all) => events.OnState($"Getting the files… {done} of {all}", false));
                if (stop.IsCancellationRequested) throw new CodeSecException("Stopped.");
                opened = true;
                Watch();
                SyncLater();
                if (left > 0) events.OnProblem($"{left} file{(left == 1 ? " is" : "s are")} too large or cannot be opened here, so {(left == 1 ? "it is" : "they are")} missing.");
            }
            catch (Exception e)
            {
                Halt();
                Remove();
                throw e is CodeSecException ? e : new CodeSecException(e.Message);
            }
        });
        return Root!;
    }
    private bool Remove()
    {
        for (var i = 0; ; i++)
        {
            try { if (Directory.Exists(folder)) Directory.Delete(folder, true); return true; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { if (i == 5) return false; Thread.Sleep(100 * (i + 1)); }
        }
    }

    /// <summary>From the editor, as to a share of one's own.</summary>
    public void Send(JsonNode? message) => _ = turn.StartNew(() =>
    {
        if (message is JsonObject && Text(message["type"]) == "colour") { Tell(message); return; }
        if (message is not JsonObject || Text(message["path"]) is not { } rel) return;
        if (Text(message["type"]) == "open") asked[rel] = message["reloads"]?.GetValueKind() == JsonValueKind.True;
        if (Text(message["type"]) == "close")
        {
            asked.Remove(rel); live.Remove(rel); versions.Remove(rel);
            if (saving.ContainsKey(rel)) { Unsaid(rel); Touch(rel); }
            SyncLater();
        }
        Tell(message);
    });
    /// <summary>Looks at the files being edited at once, without waiting for the system to report a save.</summary>
    public void Saved() => _ = turn.StartNew(() => { foreach (var rel in live.Keys) Touch(rel); });

    /// <summary>Ends it. Returns whether the copy was deleted, which only happens when all of it is at the host.</summary>
    public bool Leave() => Now(() =>
    {
        var sent = Sent();
        if (!Ended) { Halt(); events.OnLive(new { type = "stopped" }); }
        return sent && Remove();
    });

    /// <summary>Removes copies that were emptied, but whose folder a program still held at the time. Anything with a file in it stays.</summary>
    public static void ClearEmpty(string folder)
    {
        if (!Directory.Exists(folder)) return;
        foreach (var dir in Directory.GetDirectories(folder))
        {
            try
            {
                if (DateTime.UtcNow - Directory.GetLastWriteTimeUtc(dir) < TimeSpan.FromMinutes(1)) continue; // another window may be about to fill it
                if (!Directory.EnumerateFiles(dir, "*", new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.None, IgnoreInaccessible = false }).Any()) Directory.Delete(dir, true);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* next time */ }
        }
    }
}
