using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Remote;
using CodeSec.Core.Share;
using CodeSec.Core.Vix;

namespace CodeSec.Core.Project;

/// <summary>Sharing the open project, joining somebody else's, and what Discord shows of it.</summary>
public sealed partial class Backend
{
    /// <summary>The server is null when it runs elsewhere, with the project; `way` leads to it.</summary>
    private sealed class Session(ShareServer? server, string root, PortForward? way = null)
    {
        public ShareServer? Server => server;
        public PortForward? Way => way;
        public int Port => server?.Port ?? way!.Port;
        /// <summary>How many are there, if the server is elsewhere.</summary>
        public int Guests { get; set; }
        public int Connected => server?.Connected ?? Guests;
        public string Root => root;
        public LiveDocs.Peer Host { get; set; } = null!;
        public string Party { get; } = Guid.NewGuid().ToString();
        public string? PublicUrl { get; set; }
        public string? DomainUrl { get; set; }
        public NgrokTunnel? Ngrok { get; set; }
        public DomainTunnel? Domain { get; set; }
        /// <summary>The user was asked about unsaved edits.</summary>
        public bool Asked { get; set; }
    }
    private Session? sharing;
    private bool starting;
    private Joined? joined, joining;
    private string? askedToJoin;
    private Task clearing = Task.CompletedTask;
    private FileStream? domainClaim;
    private HashSet<string> askedBefore = [];

    /* ---- Vix, for guests ---- */
    /// <summary>A conversation for each guest. All of them wait in one line, so that the graphics card has one question at a time.</summary>
    private sealed class GuestVix(Backend b) : IGuestAi
    {
        private const int MaxWaiting = 10;
        private readonly ConcurrentDictionary<string, Assistant> talks = [];
        private readonly SemaphoreSlim line = new(1);
        private int waiting;
        private bool there;
        private long looked = long.MinValue / 2;
        public bool Enabled { get { if (b.server) return false; Look(); return !b.settings.NoAi && b.settings.On("vix", "guests") && there; } }
        /// <summary>Now and then sees whether she can be asked.</summary>
        private void Look()
        {
            if (Environment.TickCount64 - looked < 10_000) return;
            looked = Environment.TickCount64;
            _ = Task.Run(async () => { var was = there; there = (await b.vix.Status()).Ready; if (was != there) b.sharing?.Server?.AiChanged(); });
        }
        public async Task<string> Ask(GuestAsker by, string session, string text, (string Name, string Text)? file, Action<string, string> tell, CancellationToken stop)
        {
            if (Interlocked.Increment(ref waiting) > MaxWaiting) { Interlocked.Decrement(ref waiting); throw new GuestAiException("Vix has too many questions waiting. Try again in a moment."); }
            try
            {
                if (line.CurrentCount == 0) tell("state", "waiting");
                await line.WaitAsync(stop);
                try
                {
                    var said = "";
                    var her = talks.GetOrAdd(session, _ => new(b.OllamaAt, _ => { }, b.NotesOf));
                    await her.Ask(new(text, null, File: file), e =>
                    {
                        if (e.Type == "text") tell("text", said = e.Text ?? ""); else if (e.Type == "state") tell("state", e.State ?? ""); else if (e.Type == "note") tell("note", e.Text ?? "");
                    }, stop);
                    return said;
                }
                finally { line.Release(); }
            }
            finally { Interlocked.Decrement(ref waiting); }
        }
        public void Forget(string session) => talks.TryRemove(session, out _);
    }

    private void Sharing()
    {
        var guestVix = new GuestVix(this);
        On("collab-status", async _ => remote is { } r ? await ShareHere(r, await r.Invoke("collab-status")) : joined is { } j ? new { joined = new { host = j.Host, readOnly = j.ReadOnly, ended = j.Ended, folder = j.Root } } : ShareStatus());
        On("collab-start", async a =>
        {
            var port = a[0]?["port"] is { } typed ? PortOf(typed) : (int?)null;
            if (remote is { } r)
            {
                if (port is { } wanted) settings.Set("collab", "port", wanted);
                var answer = await r.Invoke("collab-start", new JsonObject { ["readOnly"] = (bool?)a[0]?["readOnly"] ?? true, ["approve"] = settings.On("collab", "approve") });
                try { return await ShareHere(r, answer); } catch { await r.Invoke("collab-stop"); throw; }
            }
            if (joined is not null) throw new CodeSecException("This project is shared by somebody else. Only they can share it.");
            var root = Current.Root;
            if (sharing is not null) return ShareStatus();
            if (port is { } chosen && !this.server) settings.Set("collab", "port", chosen);
            if (starting) throw new CodeSecException("Sharing is already starting.");
            starting = true;
            try
            {
                var (readOnly, approve) = ((bool?)a[0]?["readOnly"] ?? true, settings.On("collab", "approve"));
                if (!window.Ask("Start sharing this project?", $"{(approve ? "Whoever you let in" : "Anyone with the link and the access code")} will be able to {(readOnly ? "view" : "view and edit")} files under:\n{root}\n\nWhat is in secret files such as .env and private keys is not shared.\n\n"
                    + $"{(this.server ? "The files are shared from the server, through this computer." : "This starts a small web server on your machine for them to connect to.")} It is reachable from this network immediately, and from the internet too if you add a public link (ngrok, or your own domain) next.", "Start sharing")) return null;
                var server = new ShareServer(root, new(window.Home, readOnly, approve, () => settings.Now["collab"]?["secrets"] is JsonArray s ? [.. s.Select(S)] : [], guestVix, OnGuests, () => { if (sharing?.Root == root && open is { } o) OpenTarget(o.Root, o.Only, true); }, this.server, GuestAiNames.Keys.ToDictionary(n => n, GuestAi), GuestAiNames));
                await server.Start(this.server ? 0 : port ?? (int?)settings.Now["collab"]?["port"] ?? 0);
                var mine = new Session(server, root);
                mine.Host = server.ConnectHost(m => window.Send("collab-live", m)); // the host's own editor joins like any guest
                sharing = mine;
                window.Send("collab-live", new { type = "started" });
                ShowOnDiscord();
                return ShareStatus();
            }
            finally { starting = false; }
        });
        Do("collab-set-readonly", a => sharing?.Server?.SetReadOnly((bool?)a[0] ?? true));
        Do("collab-guest", a => sharing?.Server?.Decide(S(a[0]), a[1]?.GetValueKind() == JsonValueKind.True));
        Do("collab-guest-readonly", a => sharing?.Server?.SetGuestReadOnly(S(a[0]), a[1]?.GetValueKind() != JsonValueKind.False));
        On("collab-stop", async _ => { await StopSharing(true); return null; });
        Do("collab-live-send", a => { if (joined is { } j) j.Send(a[0]); else if (sharing is { Server: { } there } s) there.Receive(s.Host, a[0]); });
        Do("collab-live-sync", _ => { if (joined is { } j) j.Saved(); else sharing?.Server?.SyncDisk(); });

        On("collab-ngrok", async _ =>
        {
            var mine = sharing ?? throw new CodeSecException("Start sharing first.");
            if (mine.Ngrok is not null) return new { error = "already starting/running" };
            var tunnel = mine.Ngrok = new(settings.Text("collab", "ngrokCommand") is { Length: > 0 } c ? c : "ngrok", mine.Port);
            try { mine.PublicUrl = await tunnel.Start(); ShowOnDiscord(); return new { publicUrl = mine.PublicUrl }; }
            catch (CodeSecException e) { mine.Ngrok = null; return new { error = e.Message }; }
        });
        On("collab-domain", async a =>
        {
            var mine = sharing ?? throw new CodeSecException("Start sharing first.");
            if (mine.Domain is not null) return new { error = "already starting/running" };
            var domain = DomainTunnel.Normalize(S(a[0]));
            await clearing; // the last one, which may be the same
            if (sharing != mine) return new { stopped = true };
            if (mine.Domain is not null) return new { error = "already starting/running" };
            // Two windows would use the same tunnel, and Cloudflare would send guests to either project. The system lets go of this after a crash.
            try { domainClaim = new(Path.Combine(window.Data, "domain.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException) { return new { error = "Another CodeSec window is sharing on your domain. Stop sharing there first, or use a public link (ngrok) here." }; }
            var others = Routes;
            if (others.Any(r => r.Host == domain)) { domainClaim.Dispose(); domainClaim = null; return new { error = $"{domain} is one of the other addresses of the tunnel. Remove it there first, or use another name." }; }
            settings.Set("collab", "domain", domain);
            DomainTunnel tunnel = null!;
            tunnel = mine.Domain = new(Path.Combine(window.Data, "cloudflared"), domain, mine.Port, settings.Text("collab", "cloudflaredCommand"),
                text => { if (mine.Domain == tunnel) window.Send("collab-domain-status", new { text, ended = false }); },
                () =>
                {
                    if (mine.Domain != tunnel) return;
                    (mine.Domain, mine.DomainUrl) = (null, null);
                    ShowOnDiscord();
                    _ = EndDomain(tunnel, $"cloudflared stopped, so {domain} no longer works. ");
                }, others);
            try { mine.DomainUrl = await tunnel.Start(); if (!Routes.SequenceEqual(others)) await tunnel.Change(Routes); ShowOnDiscord(); return new { domainUrl = mine.DomainUrl }; }
            catch (CodeSecException e)
            {
                if (tunnel.Stopped) return new { stopped = true };
                if (mine.Domain == tunnel) mine.Domain = null;
                await EndDomain(tunnel);
                return new { error = e.Message };
            }
        });

        On("tunnel-routes", _ => ShowRoutes());
        On("tunnel-route-add", async a =>
        {
            var r = DomainTunnel.Route.Of(S(a[0]), S(a[1]));
            if (sharing is { Domain: not null } && r.Host == settings.Text("collab", "domain")) throw new CodeSecException($"{r.Host} is the address of the shared project.");
            if (Routes.Any(x => x.Host == r.Host)) throw new CodeSecException($"{r.Host} is in the list already. Remove it first to change where it leads.");
            if (!window.Ask($"Put {r.Service} on the internet?", $"While you share on your own domain, https://{r.Host} will lead to {r.Service}.\n\nAnyone who knows or guesses that address can open it. CodeSec does not ask you about them, and there is no access code: what runs there has to protect itself.", "Add it")) return null;
            return await SetRoutes([.. Routes, r]);
        });
        On("tunnel-route-remove", async a => await SetRoutes([.. Routes.Where(r => r.Host != S(a[0]))]));

        On("join-link", _ => { var link = askedToJoin; askedToJoin = null; return link is null ? null : new { link }; });
        On("join-start", async a => { await Join(S(a[0]), S(a[1])); return null; });
        Do("join-cancel", _ => joining?.Leave());
        Do("join-leave", _ => LeaveJoined());

        Do("discord-file", a => { discordFile = Files.BaseName(S(a.ElementAtOrDefault(0))); ShowOnDiscord(); });
        On("discord-status", _ => new { state = discord.State, refused = discord.Refused, notBoth = discord.NotBoth, local = sharing is { PublicUrl: null, DomainUrl: null } });
        discord = new(OpenInvite);
        discordTimer = new(_ => { if (sharing is not null) ShowOnDiscord(); }, null, 15_000, 15_000); // guests come and go
        _ = Task.Run(() => Joined.ClearEmpty(Path.Combine(window.Data, "joined")));
    }

    /// <summary>A port as the page sends it: a number, or what was typed. Nothing typed is any free one.</summary>
    private static int PortOf(JsonNode typed) => typed.ToString().Trim() is not { Length: > 0 } t ? 0
        : int.TryParse(t, System.Globalization.NumberStyles.None, null, out var n) && n <= 65535 ? n : throw new CodeSecException("The port must be a number from 1 to 65535, or 0 for any free one.");
    private object? ShareStatus() => sharing is not { Server: { } there } s ? null : new
    {
        guests = there.Connected, guestList = there.Guests, port = there.Port, token = there.Token, askToken = there.AskToken, readOnly = there.ReadOnly, secrets = there.SecretFiles,
        vix = true, codex = true, lan = ShareServer.LanAddress(), publicUrl = s.PublicUrl, domainUrl = s.DomainUrl,
    };
    /// <summary>The other names that the tunnel to the user's domain has.</summary>
    private List<DomainTunnel.Route> Routes
    {
        get
        {
            var all = new List<DomainTunnel.Route>();
            foreach (var r in settings.Now["collab"]?["routes"] as JsonArray ?? [])
                try { if (r is JsonObject && DomainTunnel.Route.Of(S(r["host"]), S(r["service"])) is var one && all.All(x => x.Host != one.Host)) all.Add(one); } catch (CodeSecException) { /* not made here */ }
            return all;
        }
    }
    private object ShowRoutes()
    {
        var tunnel = sharing is { DomainUrl: not null } s ? s.Domain : null;
        return Routes.Select(r => new { host = r.Host, service = r.Service, live = tunnel is not null && tunnel.Problem(r.Host) is null, problem = tunnel?.Problem(r.Host) }).ToArray();
    }
    private async Task<object?> SetRoutes(List<DomainTunnel.Route> next)
    {
        var before = Routes;
        void Save(List<DomainTunnel.Route> all) => settings.Set("collab", "routes", new JsonArray([.. all.Select(r => (JsonNode)new JsonObject { ["host"] = r.Host, ["service"] = r.Service })]));
        Save(next);
        if (sharing is { DomainUrl: not null, Domain: { } tunnel }) try { await tunnel.Change(next); } catch { Save(before); throw; }
        return ShowRoutes();
    }
    private string? farToken;
    /// <summary>A share of a project that is elsewhere, reachable at a port of this computer.</summary>
    private async Task<object?> ShareHere(RemoteProject r, JsonNode? status)
    {
        if (status is not JsonObject s) return null;
        if (sharing is null)
        {
            var way = await r.Forward((int)s["port"]!, (int?)settings.Now["collab"]?["port"] ?? 0, true);
            if (remote != r) { way.Dispose(); return null; }
            sharing = new(null, r.Label, way);
        }
        farToken = (string?)s["askToken"];
        ShowOnDiscord();
        s = (JsonObject)s.DeepClone();
        _ = TellFar(r);
        (s["vix"], s["port"], s["lan"], s["publicUrl"], s["domainUrl"]) = (false, sharing.Port, ShareServer.LanAddress(), sharing.PublicUrl, sharing.DomainUrl);
        return s;
    }
    private void EndRemoteShare()
    {
        if (sharing is not { Way: { } way } s) return;
        sharing = null;
        EndFar();
        RestGuestAis();
        s.Ngrok?.Stop();
        if (s.Domain is { } tunnel) { s.Domain = null; _ = EndDomain(tunnel); }
        way.Dispose();
        ShowOnDiscord();
    }
    private void OnGuests(bool readOnly, List<ShareGuest> list)
    {
        window.Send("collab-guests", new { readOnly, list });
        Notice(list.Where(g => g.State == "waiting").Select(g => g.Id));
    }
    /// <summary>Asks for a look when somebody new wants to join.</summary>
    private void Notice(IEnumerable<string> waiting)
    {
        var asking = waiting.ToHashSet();
        if (asking.Any(id => !askedBefore.Contains(id))) window.Attention();
        askedBefore = asking;
    }

    /// <summary>Ends sharing. tabsStay: the host's own editor keeps what it has open, so only the other files are asked about.</summary>
    private async Task StopSharing(bool tabsStay)
    {
        if (sharing is not { } s) return;
        sharing = null;
        AskToSave(s, tabsStay);
        s.Ngrok?.Stop();
        if (s.Domain is { } tunnel) { s.Domain = null; _ = EndDomain(tunnel); }
        if (s.Server is { } there) await there.Close();
        RestGuestAis();
        window.Send("collab-live", new { type = "stopped" });
        window.Send("collab-guests", new { readOnly = true, list = Array.Empty<object>() });
        ShowOnDiscord();
    }
    private void AskToSave(Session s, bool tabsStay)
    {
        if (s.Asked || s.Server is not { } there) return;
        s.Asked = true;
        var unsaved = there.Unsaved(tabsStay);
        if (unsaved.Count > 0 && window.Ask("Save the unsaved shared edits before sharing stops?", string.Join('\n', unsaved.Take(20)), "Save", "Discard"))
            foreach (var rel in unsaved)
                try { there.Save(rel); } catch (Exception e) when (e is CodeSecException or IOException or UnauthorizedAccessException) { window.Send("problem", $"Could not save {rel}: {e.Message}"); }
    }
    /// <summary>Just before the window closes, while it can still ask.</summary>
    public void Closing() { if (sharing is { } s) AskToSave(s, false); }

    /// <summary>Stops a tunnel and deletes it and its DNS record at Cloudflare. Never fails; the Cloud tab shows how it went.</summary>
    private Task EndDomain(DomainTunnel tunnel, string why = "")
    {
        void Tell(string text) => window.Send("collab-domain-status", new { text = why + text, ended = why != "" });
        async Task Clear()
        {
            Tell("deleting the tunnel and its DNS record at Cloudflare…");
            try
            {
                Tell(await tunnel.Remove() switch
                {
                    null => "",
                    { Problem: null } gone => $"The tunnel and the DNS record of {gone.Host} were deleted at Cloudflare. Sharing there again makes new ones.",
                    var left => $"Sharing on {left.Host} has stopped, but its tunnel is still on your Cloudflare account: {left.Problem} You can delete the DNS record and the tunnel in the Cloudflare dashboard, or leave them for the next time.",
                });
            }
            catch (Exception e) { Tell($"Sharing on your domain has stopped, but the tunnel may still be on your Cloudflare account: {e.Message}"); }
            domainClaim?.Dispose();
            domainClaim = null;
        }
        return clearing = Clear();
    }

    /* ---- somebody else's project ---- */
    /// <summary>What a link that CodeSec was started with asks for. The page then asks the user.</summary>
    public void AskToJoin(string link) => askedToJoin = link;

    private async Task Join(string link, string name)
    {
        if (joining is not null) throw new CodeSecException("Already joining a project.");
        var share = AppLink.ShareFrom(link) ?? throw new CodeSecException("That is not a CodeSec share link. It looks like https://…/?token=…");
        name = name.TrimJs() is { Length: > 40 } l ? l[..40] : name.TrimJs();
        if (name == "") throw new CodeSecException("Enter a name first. The host sees it.");
        settings.Set("collab", "name", name);
        Joined mine = null!;
        mine = joining = new(share, name, Path.Combine(window.Data, "joined", Convert.ToHexStringLower(RandomNumberGenerator.GetBytes(6))), new(
            (text, waiting) => window.Send("join-state", new { text, waiting }),
            m => { if (joined == mine) window.Send("collab-live", m); },
            readOnly => { if (joined == mine) window.Send("problem", readOnly ? "The host made this read-only for you." : "The host lets you edit now."); },
            problem => window.Send("problem", problem),
            why =>
            {
                if (joined != mine) return;
                window.Send("problem", $"{why} Your copy of the project stays in {mine.Root}");
                window.Send("join-ended", new { why });
            }));
        string root;
        try { root = await mine.Start(); } finally { joining = null; }
        OpenPath(root); // ends the last one
        joined = mine;
        window.Send("collab-live", new { type = "started" });
        window.Send("problem", $"Joined the project at {mine.Host}. {(mine.ReadOnly ? "It is read-only for you." : "What you save is saved at the host too.")}");
    }
    /// <summary>Ends it. The copy is deleted, unless something in it is not at the host.</summary>
    private void LeaveJoined()
    {
        if (joined is not { } mine) return;
        joined = null;
        window.Send("collab-live", new { type = "stopped" });
        if (!mine.Leave() && Directory.Exists(mine.Root) && !mine.AllSent) window.Send("problem", $"Not everything in your copy of the shared project was sent, so it stays in {mine.Root}");
    }

    /* ---- Discord ---- */
    private static readonly long Since = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    private Discord discord = null!;
    private Timer? discordTimer;
    private string discordFile = "", discordScheme = "";

    /// <summary>A game invite was accepted in Discord: the share opens in the browser.</summary>
    private void OpenInvite(string secret)
    {
        // Discord tells every CodeSec window; the first one that marks this moment opens it.
        var mark = Path.Combine(window.Data, "invite.lock");
        try
        {
            using var mine = new FileStream(mark, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
            if (mine.Length > 0 && DateTime.UtcNow - File.GetLastWriteTimeUtc(mark) < TimeSpan.FromSeconds(5)) return;
            mine.SetLength(0);
            mine.WriteByte(1);
        }
        catch (IOException) { return; }
        if (AppLink.Share(secret) is { } link) window.Open(link); else window.Send("problem", "That Discord invite does not lead to a CodeSec share.");
    }
    private void ShowOnDiscord()
    {
        if (!settings.On("discord", "enable")) return;
        Discord.Shared? share = null;
        if (sharing is { } s)
        {
            var url = s.DomainUrl ?? s.PublicUrl ?? (ShareServer.LanAddress() is { } lan ? $"http://{lan}:{s.Port}" : null);
            share = new(s.Party, s.Connected, settings.On("discord", "invite") && url is not null && (s.Server?.AskToken ?? farToken) is { } token ? Discord.JoinLink(url, token) : null, settings.Text("discord", "joinBy"));
        }
        var names = settings.On("discord", "names");
        discord.Set(Discord.Activity(Since, names ? discordFile : "", names && open is { } o ? Files.BaseName(o.Root) : "", share, key => settings.Text("discord", key)));
    }
    /// <summary>Starts or ends it, as the settings say. Discord hands an accepted game invite to CodeSec through a link of its own type.</summary>
    public void ApplyDiscord()
    {
        var on = settings.On("discord", "enable");
        var id = Discord.AppId(settings.Text("discord", "appId"));
        var scheme = on ? $"discord-{id}" : "";
        if (scheme != discordScheme)
        {
            if (discordScheme != "") window.Links(discordScheme, false);
            if (scheme != "") window.Links(scheme, true);
            discordScheme = scheme;
        }
        if (!on) { discord.Stop(); return; }
        discord.SetApp(id);
        discord.Start();
        ShowOnDiscord();
    }

    /// <summary>What a changed setting means for a share.</summary>
    private void SharingSettings(string secretsBefore)
    {
        ports?.Apply();
        if (sharing is { Way: not null }) GuestAiChanged();
        if (sharing?.Server is { } s)
        {
            s.SetApprove(settings.On("collab", "approve"));
            s.AiChanged();
            if (SecretRules != secretsBefore) s.SecretsChanged();
        }
        ApplyDiscord();
    }
    private string SecretRules => settings.Now["collab"]?["secrets"]?.ToJsonString() ?? "";

    private void EndSharing()
    {
        discordTimer?.Dispose();
        discord.Stop();
        joining?.Leave();
        LeaveJoined();
        Task.Run(() => StopSharing(false)).Wait(5000);
        clearing.Wait(15_000); // give Cloudflare a moment
    }
}
