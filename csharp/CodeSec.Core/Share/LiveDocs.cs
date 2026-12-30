using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Share;

/// <summary>
/// The host's half of live editing: one shared, unsaved text for each open file. Everybody, guests and the host's own window, is
/// a peer. Nothing reaches the disk until somebody saves. The caller holds one lock around everything here.
/// </summary>
public sealed class LiveDocs(string root, object gate, Action<string> onSaved, Func<string, bool> hides)
{
    private const int MaxHistory = 20000, Colours = 8, PeopleMs = 250; // who is where is told at most this often
    private const string Secret = "The host keeps this file secret.", ReadOnly = "This share is read-only for you.";

    private sealed record Entry(int Rev, string Cid, long Seq, Op Op);
    private sealed class Doc(string full, string rel, string text, bool crlf, bool bom)
    {
        public string Full => full;
        public string Rel => rel;
        public string Text { get; set; } = text;
        public string Disk { get; set; } = text;
        public bool Crlf { get; set; } = crlf;
        public bool Bom { get; set; } = bom;
        public int Rev { get; set; }
        public List<Entry> History { get; } = [];
        public Dictionary<string, long> Seen { get; } = [];
        public Dictionary<Peer, string> Peers { get; } = []; // with the name each knows it by
        /// <summary>The host's editor takes changes on disk by itself, and sends them as edits.</summary>
        public bool Reloads { get; set; }
        public bool Dirty => Text != Disk;
        public bool OnHost => Peers.Keys.Any(p => p.Host);
    }

    /// <summary>Somebody who edits. Guest: what the host's window knows them by. The one place their cursor is, or none.</summary>
    public sealed class Peer(int id, Action<object> send, bool host, string name, string? guest, Func<bool> readOnly, int colour)
    {
        internal int Id => id;
        internal Action<object> Send => send;
        internal bool Host => host;
        internal string Name => name;
        internal string? Guest => guest;
        internal bool MayEdit => host || !readOnly();
        /// <summary>The one given to them, by number.</summary>
        internal int Given => colour;
        /// <summary>The one they chose, as #rrggbb.</summary>
        internal string? Chosen { get; set; }
        internal object Colour => Chosen is { } c ? c : colour;
        internal object? At { get; set; }
        internal int Anchor { get; set; }
        internal int Head { get; set; }
    }

    private readonly Dictionary<string, Doc> docs = new(OperatingSystem.IsWindows() ? StringComparer.OrdinalIgnoreCase : StringComparer.Ordinal);
    private readonly List<Peer> peers = [];
    private int nextId = 1;
    private bool telling;

    private static (string Text, bool Crlf, bool Bom) Read(string full)
    {
        var info = new FileInfo(full);
        if (!info.Exists) throw new CodeSecException("Not a file.");
        if (info.Length > Files.MaxBytes) throw new CodeSecException("This file is too large to edit live.");
        string raw;
        try { raw = new UTF8Encoding(false, true).GetString(File.ReadAllBytes(full)); } catch (ArgumentException) { throw new CodeSecException("This file is not UTF-8, so it cannot be edited live."); }
        var bom = raw.StartsWith('\ufeff');
        return ((bom ? raw[1..] : raw).Replace("\r\n", "\n").Replace('\r', '\n'), raw.Contains("\r\n"), bom);
    }

    private Doc Get(string rel)
    {
        var full = ProjectFiles.Resolve(root, rel);
        if (docs.TryGetValue(full, out var doc)) return doc;
        var (text, crlf, bom) = Read(full);
        return docs[full] = new(full, rel, text, crlf, bom);
    }

    private static object CursorOf(Peer p, string path) => new { type = "cursor", path, id = p.Id, name = p.Name, colour = p.Colour, cursor = p.At is null ? null : new[] { p.Anchor, p.Head } };
    private static void TellCursor(Peer p, Doc doc) { foreach (var (peer, path) in doc.Peers) if (peer != p) peer.Send(CursorOf(p, path)); }
    /// <summary>The cursors that are already in a file, for somebody who just got its text.</summary>
    private void TellOthers(Peer to, Doc doc, string path) { foreach (var p in peers) if (p != to && p.At == doc) to.Send(CursorOf(p, path)); }
    private void Leave(Peer p)
    {
        if (p.At is not Doc doc) return;
        p.At = null;
        TellCursor(p, doc);
        PeopleSoon();
    }
    private void LookAt(Peer p, Doc doc, int anchor, int head)
    {
        if (p.At is not null && p.At != doc) Leave(p);
        (p.At, p.Anchor, p.Head) = (doc, Math.Min(anchor, doc.Text.Length), Math.Min(head, doc.Text.Length));
        TellCursor(p, doc);
        PeopleSoon();
    }

    /// <summary>Tells everybody who the others are, with the file and line they are at. Guests are not told of secret files.</summary>
    private void PeopleSoon()
    {
        if (telling) return;
        telling = true;
        _ = Task.Delay(PeopleMs).ContinueWith(_ =>
        {
            lock (gate)
            {
                telling = false;
                var at = peers.ToDictionary(p => p, p => p.At is Doc d ? (d.Rel, Op.LineOf(d.Text, p.Head), hides(d.Rel)) : ((string, int, bool)?)null);
                foreach (var to in peers)
                    to.Send(new
                    {
                        type = "people",
                        people = peers.Where(p => p != to).Select(p =>
                        {
                            var place = at[p] is { } a && (to.Host || !a.Item3) ? at[p] : null;
                            var o = new Dictionary<string, object?> { ["id"] = p.Id, ["name"] = p.Name, ["colour"] = p.Colour, ["path"] = place?.Item1, ["line"] = place?.Item2 };
                            if (to.Host) o["guest"] = p.Guest;
                            return o;
                        }).ToList(),
                    });
            }
        }, TaskScheduler.Default);
    }

    private static void Broadcast(Doc doc, Func<string, object> message) { foreach (var (peer, path) in doc.Peers) peer.Send(message(path)); }
    private void Commit(Doc doc, Op op, string cid, long seq)
    {
        doc.Text = op.Apply(doc.Text);
        foreach (var p in peers) if (p.At == doc) (p.Anchor, p.Head) = (op.Move(p.Anchor), op.Move(p.Head));
        var entry = new Entry(++doc.Rev, cid, seq, op);
        doc.History.Add(entry);
        if (doc.History.Count > MaxHistory) doc.History.RemoveRange(0, MaxHistory / 2);
        var dirty = doc.Dirty;
        Broadcast(doc, path => new { type = "ops", path, ops = new[] { entry }, dirty });
    }
    /// <summary>What happened since a revision, or null if that is no longer known.</summary>
    private static List<Entry>? Since(Doc doc, JsonNode? rev) => rev is JsonValue v && v.TryGetValue<int>(out var r) && r >= 0 && r <= doc.Rev && doc.Rev - r <= doc.History.Count ? doc.History[^(doc.Rev - r)..] : null;
    private static object Snapshot(Doc doc, string path) => new { type = "doc", path, text = doc.Text, rev = doc.Rev, dirty = doc.Dirty };
    private static (int Anchor, int Head)? Cursor(JsonNode? n) => n is JsonArray { Count: 2 } a && a[0] is JsonValue x && a[1] is JsonValue y && x.TryGetValue<int>(out var anchor) && y.TryGetValue<int>(out var head) && anchor >= 0 && head >= 0 ? (anchor, head) : null;

    private void Receive(Peer peer, Doc doc, string path, JsonObject m)
    {
        if (m["cid"] is not JsonValue c || !c.TryGetValue<string>(out var cid) || m["seq"] is not JsonValue s || !s.TryGetValue<long>(out var seq)) return;
        if (seq <= doc.Seen.GetValueOrDefault(cid)) return; // sent again after a reconnect, but it had arrived
        try
        {
            if (!peer.MayEdit) throw new CodeSecException(ReadOnly);
            Op? op = null;
            try { op = m["op"].Deserialize<Op>(); } catch (Exception e) when (e is JsonException or InvalidOperationException) { /* reported below */ }
            if (Since(doc, m["rev"]) is not { } missed || op is null) throw new CodeSecException("Out of step with the host; reloaded the shared text.");
            var cursor = Cursor(m["cursor"]); // in the sender's text, with this edit in it
            foreach (var h in missed)
            {
                (var theirs, op) = Op.Transform(h.Op, op);
                if (cursor is { } at) cursor = (theirs.Move(at.Anchor), theirs.Move(at.Head));
            }
            if (Encoding.UTF8.GetByteCount(op.Apply(doc.Text)) > Files.MaxBytes) throw new CodeSecException("This file is too large to edit live.");
            doc.Seen[cid] = seq;
            Commit(doc, op, cid, seq);
            if (cursor is { } now) LookAt(peer, doc, now.Anchor, now.Head);
        }
        catch (Exception e) when (e is CodeSecException or InvalidOperationException)
        {
            // The sender already shows its own edit, so put it back on the shared text.
            peer.Send(Snapshot(doc, path));
            TellOthers(peer, doc, path);
            peer.Send(new { type = "error", path, message = e.Message });
        }
    }

    private void Save(Doc doc)
    {
        ProjectFiles.Resolve(root, doc.Rel); // it may have been renamed or deleted meanwhile
        File.WriteAllText(doc.Full, (doc.Bom ? "\ufeff" : "") + (doc.Crlf ? doc.Text.Replace("\n", "\r\n") : doc.Text), new UTF8Encoding(false));
        doc.Disk = doc.Text;
        Broadcast(doc, path => new { type = "saved", path, dirty = false });
    }

    /// <summary>readOnly: for this person.</summary>
    public Peer Connect(Action<object> send, bool host, string name, string? guest, Func<bool> readOnly)
    {
        var taken = peers.Select(p => p.Given).ToHashSet();
        var id = nextId++;
        var peer = new Peer(id, send, host, name, guest, readOnly, Enumerable.Range(0, Colours).FirstOrDefault(i => !taken.Contains(i), id % Colours));
        peers.Add(peer);
        PeopleSoon();
        return peer;
    }
    /// <summary>Somebody chose the colour of their cursor, or none. It goes into the styles of everybody else, so only #rrggbb is taken.</summary>
    private void Recolour(Peer peer, JsonNode? colour)
    {
        string? wanted = null;
        if (colour is not null && (colour is not JsonValue v || !v.TryGetValue(out wanted) || wanted is not { Length: 7 } || wanted[0] != '#' || !wanted.Skip(1).All(char.IsAsciiHexDigit))) return;
        if (peer.Chosen == wanted) return;
        peer.Chosen = wanted;
        if (peer.At is Doc doc) TellCursor(peer, doc);
        PeopleSoon();
    }
    public void Disconnect(Peer peer)
    {
        foreach (var doc in docs.Values) doc.Peers.Remove(peer);
        Leave(peer);
        peers.Remove(peer);
        PeopleSoon();
    }

    public void Receive(Peer peer, JsonNode? message)
    {
        if (message is JsonObject o && o["type"] is JsonValue t && t.TryGetValue<string>(out var type) && type == "colour") { Recolour(peer, o["colour"]); return; }
        if (message is not JsonObject m || m["path"] is not JsonValue v || !v.TryGetValue<string>(out var path)) return;
        try
        {
            if (!peer.Host && hides(path)) throw new CodeSecException(Secret);
            var doc = Get(path);
            switch (m["type"]?.ToString())
            {
                case "open":
                    doc.Peers[peer] = path;
                    if (peer.Host) doc.Reloads = m["reloads"]?.GetValueKind() == JsonValueKind.True;
                    peer.Send(Since(doc, m["rev"]) is { } missed ? new { type = "ops", path, resume = true, ops = missed, dirty = doc.Dirty } : Snapshot(doc, path));
                    TellOthers(peer, doc, path);
                    break;
                case "op": Receive(peer, doc, path, m); break;
                case "cursor":
                    if (m["cursor"] is null) { if (peer.At == doc) Leave(peer); }
                    else if (Cursor(m["cursor"]) is { } c && doc.Peers.ContainsKey(peer) && Since(doc, m["rev"]) is { } later) LookAt(peer, doc, later.Aggregate(c.Anchor, (i, h) => h.Op.Move(i)), later.Aggregate(c.Head, (i, h) => h.Op.Move(i)));
                    break;
                case "close": doc.Peers.Remove(peer); if (peer.At == doc) Leave(peer); break;
                case "save":
                    if (!peer.MayEdit) throw new CodeSecException(ReadOnly);
                    Save(doc);
                    onSaved(path);
                    break;
            }
        }
        catch (Exception e) when (e is CodeSecException or IOException or UnauthorizedAccessException or ArgumentException or NotSupportedException)
        {
            // What went wrong may name folders of this computer, so a guest only learns that it did.
            peer.Send(new { type = "error", path, message = e is CodeSecException || peer.Host ? e.Message : "The host cannot open this file." });
        }
    }

    /// <summary>
    /// Picks up changes made to the files by anything else. Unsaved shared edits win, as in any editor. The host's editor reloads the
    /// files it has open by itself and sends that as an edit, so taking it from the disk here too would put the change in twice.
    /// </summary>
    public void SyncDisk()
    {
        foreach (var doc in docs.Values)
        {
            string now;
            var dirty = doc.Dirty;
            try { (now, doc.Crlf, doc.Bom) = Read(doc.Full); } catch (Exception e) when (e is CodeSecException or IOException or UnauthorizedAccessException) { continue; } // deleted, or unreadable right now
            if (now == doc.Disk) continue;
            doc.Disk = now;
            if (!dirty && !(doc.Reloads && doc.OnHost) && Op.DiffLines(doc.Text, now) is { } op) Commit(doc, op, "disk", 0);
            else { var is_ = doc.Dirty; Broadcast(doc, path => new { type = "ops", path, ops = Array.Empty<object>(), dirty = is_ }); }
        }
    }

    /// <summary>Files with unsaved shared edits; or only those the host has no tab for.</summary>
    public List<string> Unsaved(bool notOpenOnHost) => [.. docs.Values.Where(d => d.Dirty && File.Exists(d.Full) && !(notOpenOnHost && d.OnHost)).Select(d => d.Rel)];
    public void Save(string rel) => Save(Get(rel));

    /// <summary>Takes guests out of the files that have become secret.</summary>
    public void Recheck()
    {
        foreach (var doc in docs.Values)
            foreach (var (peer, name) in doc.Peers.ToList())
            {
                if (peer.Host || !hides(name)) continue;
                doc.Peers.Remove(peer);
                if (peer.At == doc) Leave(peer);
                peer.Send(new { type = "error", path = name, message = Secret });
            }
        PeopleSoon();
    }
}
