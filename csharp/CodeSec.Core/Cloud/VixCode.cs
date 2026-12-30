using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Cloud;

public sealed record CodeFile(string Path, string Code);
/// <summary>A place in a file where the site found a password or key.</summary>
public sealed record SecretAt(string Path, int Line);
public sealed class VixCodeException(string message, int status = 0, string? code = null) : CodeSecException(message)
{
    public int Status => status;
    public string? Code => code;
    public bool SignedOut { get; init; }
    public List<SecretAt>? Secrets { get; init; }
}
/// <summary>An upload: what one link shows, or several that belong together.</summary>
public sealed record Upload(string? Title, string? When, bool Project, List<string> Keys, int Files, double? Expires, int Missing);

/// <summary>
/// The user's account on VixCode (vixcode.demoness.site): signing in, and its API, which is described at /api/openapi.json there.
/// </summary>
/// <remarks>
/// The user signs in on the website, in their browser: OAuth's authorization code flow with PKCE. The site then shows a code, which
/// the user pastes into CodeSec. It is of no use without the secret half that only this CodeSec knows. CodeSec never sees the
/// password. What it keeps are the tokens, and they are sent to that site only. A refresh token works once, and using an old one ends
/// the permission. All CodeSec windows share the stored one, so only one of them renews at a time, after reading what is stored now.
/// </remarks>
public sealed class VixCode(string data, Func<string> ownId, Action<string> openBrowser)
{
    /// <summary>CodeSec as registered on that site, under Apps. Not a secret. The settings may name another one.</summary>
    private const string Site = "https://vixcode.demoness.site", ClientId = "app_hfOmn3v9PmR_jSMLkIfs7w", Scopes = "cloud:read cloud:write scan";
    private const int PartFiles = 50, PartBytes = 1_900_000, PartCharacters = 400_000; // what one upload may hold: the site takes 2 MB
    private static readonly TimeSpan Usual = TimeSpan.FromSeconds(30), ForPart = TimeSpan.FromMinutes(3), Early = TimeSpan.FromMinutes(1);
    private static readonly HttpClient Http = new(new SocketsHttpHandler { AllowAutoRedirect = false, ConnectTimeout = TimeSpan.FromSeconds(15) }) { Timeout = Timeout.InfiniteTimeSpan };
    /// <summary>Another address is only for tests, and only one on this computer.</summary>
    private static readonly string Base = Environment.GetEnvironmentVariable("CODESEC_VIXCODE") is { Length: > 0 } test && Ai.Llm.IsLoopback(test) ? test : Site;

    private sealed record Tokens(string Client, string Access, string Refresh, DateTime Until);
    private const string Kept = "vixcode";
    private readonly Vault vault = new(data);
    private Tokens? here; // where nothing can be encrypted, the sign-in lasts until CodeSec is closed
    private TaskCompletionSource<string>? signing; // while the browser is open
    private readonly SemaphoreSlim renewing = new(1);

    public static bool IsKey(string? key) => key is not null && key.Has(@"^[\w-]{1,64}$");
    public static string LinkTo(string key) => $"{Base}/#/s/{key}";
    /// <summary>The site's IDs start with app_. Anything else that was entered, such as the app's name, is not one.</summary>
    private string Id => ownId().Trim() is var own && own.StartsWith("app_", StringComparison.Ordinal) ? own : ClientId;

    private Tokens? Read()
    {
        if (here is not null) return here;
        try { return vault.Read(Kept) is { } text ? JsonSerializer.Deserialize<Tokens>(text) : null; } catch (JsonException) { return null; }
    }
    private void Write(Tokens? next)
    {
        here = null;
        if (next is null) { vault.Write(Kept, null); return; }
        try { vault.Write(Kept, JsonSerializer.Serialize(next)); } catch (CodeSecException) { here = next; }
    }
    /// <summary>Whether the sign-in is forgotten when CodeSec closes.</summary>
    public bool Forgets => here is not null;
    public bool SignedIn => Read() is not null;

    /* ---------------- the site ---------------- */
    private static async Task<JsonNode?> Send(HttpMethod method, string path, HttpContent? body, string? access, CancellationToken stop, TimeSpan? most = null)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop);
        limit.CancelAfter(most ?? Usual);
        using var ask = new HttpRequestMessage(method, Base + path) { Content = body };
        if (access is not null) ask.Headers.Authorization = new("Bearer", access);
        int status;
        string text;
        try
        {
            using var r = await Http.SendAsync(ask, limit.Token);
            (status, text) = ((int)r.StatusCode, await r.Content.ReadAsStringAsync(limit.Token));
        }
        catch (Exception e) when (e is HttpRequestException or IOException || (e is OperationCanceledException && !stop.IsCancellationRequested))
        {
            throw new VixCodeException("VixCode cannot be reached. Check the internet connection, or try again later.");
        }
        JsonNode? got = null;
        try { if (text != "") got = JsonNode.Parse(text); } catch (JsonException) { /* told by the status */ }
        return status is >= 200 and < 300 ? got : throw Problem(status, got as JsonObject);
    }
    private static string? Text(JsonNode? n) => n is JsonValue v && v.TryGetValue<string>(out var s) && s != "" ? s : null;
    /// <summary>What went wrong, in the site's words if it said.</summary>
    private static VixCodeException Problem(int status, JsonObject? got)
    {
        var detail = got?["detail"] as JsonObject;
        var said = Text(got?["detail"]) ?? Text(got?["error_description"]) ?? Text(detail?["message"]) ?? status switch
        {
            429 => "the limit for now is reached, try again later", 413 => "that is more than 2 MB", >= 500 => $"the site has a problem ({status})", _ => $"the site refused that ({status})",
        };
        return new($"VixCode: {said.Slice(0, 300)}", status, Text(got?["error"]))
        {
            Secrets = (got?["secrets"] ?? detail?["secrets"]) is JsonArray s ? [.. s.OfType<JsonObject>().Take(50).Select(x => new SecretAt(Text(x["path"]) ?? "", x["line"] is JsonValue l && l.TryGetValue<int>(out var n) ? n : 0))] : null,
        };
    }
    private static Task<JsonNode?> Form(string where, params (string, string)[] fields) => Send(HttpMethod.Post, $"/oauth/{where}", new FormUrlEncodedContent(fields.Select(f => KeyValuePair.Create(f.Item1, f.Item2))), null, default);
    private Tokens Keep(JsonNode? got, string client)
    {
        if (Text(got?["access_token"]) is not { } access || Text(got?["refresh_token"]) is not { } refresh) throw new VixCodeException("VixCode: the site did not send a sign-in");
        var next = new Tokens(client, access, refresh, DateTime.UtcNow.AddSeconds(got!["expires_in"] is JsonValue v && v.TryGetValue<double>(out var s) && s > 0 ? s : 3600));
        Write(next);
        return next;
    }

    /* ---------------- signing in ---------------- */
    /// <summary>Opens the site in the browser, and waits until the user has pasted the code it shows (Code).</summary>
    public async Task SignIn()
    {
        var client = Id;
        Cancel();
        static string Random(int bytes) => Url(RandomNumberGenerator.GetBytes(bytes));
        static string Url(byte[] b) => Convert.ToBase64String(b).TrimEnd('=').Replace('+', '-').Replace('/', '_');
        var (verifier, redirect) = (Random(48), $"{Base}/app/callback");
        var mine = signing = new(TaskCreationOptions.RunContinuationsAsynchronously);
        try
        {
            openBrowser($"{Base}/oauth/authorize?" + string.Join('&', new[]
            {
                ("response_type", "code"), ("client_id", client), ("redirect_uri", redirect), ("scope", Scopes), ("state", Random(24)),
                ("code_challenge", Url(SHA256.HashData(Encoding.ASCII.GetBytes(verifier)))), ("code_challenge_method", "S256"),
            }.Select(p => $"{p.Item1}={Uri.EscapeDataString(p.Item2)}")));
            string code;
            try { code = await mine.Task.WaitAsync(TimeSpan.FromMinutes(10)); }
            catch (TimeoutException) { throw new VixCodeException("No code was entered within 10 minutes. Try again."); }
            catch (OperationCanceledException) { throw new VixCodeException("cancelled"); }
            try { Keep(await Form("token", ("grant_type", "authorization_code"), ("client_id", client), ("code", code), ("redirect_uri", redirect), ("code_verifier", verifier)), client); }
            catch (VixCodeException e) when (e.Code == "invalid_grant")
            {
                throw new VixCodeException("VixCode did not take that code. It works once, for 5 minutes, and only for the sign-in it was made for. Sign in again to get a new one.");
            }
            catch (VixCodeException e) when (e.Code == "invalid_client")
            {
                throw new VixCodeException($"VixCode does not accept the client ID {client}. Either no app there has this ID (it is not the app's name), or the app was registered with a secret, which a program on your computer cannot use. Look under \"Your apps\" on the Apps page, and register it again without a secret if needed.", e.Status);
            }
        }
        finally { Interlocked.CompareExchange(ref signing, null, mine); }
    }
    public void Cancel() => signing?.TrySetCanceled();
    /// <summary>The code that the site showed. Fails if it cannot be one, and goes on waiting.</summary>
    public void Code(string text)
    {
        var at = signing ?? throw new VixCodeException("Click \"sign in with VixCode\" first.");
        if (!text.Trim().Has(@"^[\w-]{20,200}$")) throw new VixCodeException("That is not the code. Copy all of it from the page.");
        at.TrySetResult(text.Trim());
    }
    /// <summary>Forgets the sign-in here, and ends it on the site if that can be reached.</summary>
    public async Task<bool> SignOut()
    {
        var now = Read();
        Write(null);
        if (now is not null) try { await Form("revoke", ("token", now.Refresh), ("client_id", now.Client)); } catch (VixCodeException) { return false; }
        return true;
    }

    /// <summary>Until it is given back, no other window renews the sign-in.</summary>
    private async Task<FileStream> Alone()
    {
        Directory.CreateDirectory(data);
        for (var i = 0; ; i++)
        {
            try { return new(Path.Combine(data, "vixcode.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException) when (i < 200) { await Task.Delay(200); }
            catch (IOException) { throw new VixCodeException("VixCode: another CodeSec window is renewing the sign-in. Try again."); }
        }
    }
    private static VixCodeException NotSignedIn(string text = "Sign in to VixCode first.") => new(text) { SignedOut = true };
    /// <summary>Tokens that work, or others than `old`, which did not.</summary>
    private async Task<Tokens> Current(Tokens? old = null)
    {
        bool Good(Tokens t) => old is null ? t.Until - Early > DateTime.UtcNow : t.Access != old.Access;
        if (Good(Read() ?? throw NotSignedIn())) return Read() ?? throw NotSignedIn();
        await renewing.WaitAsync();
        try
        {
            await using var alone = await Alone();
            var now = Read() ?? throw NotSignedIn();
            if (Good(now)) return now; // another question or window has done it
            try { return Keep(await Form("token", ("grant_type", "refresh_token"), ("client_id", now.Client), ("refresh_token", now.Refresh)), now.Client); }
            catch (VixCodeException e) when (e.Code is "invalid_grant" or "invalid_client") // not without a connection: then the sign-in is kept
            {
                Write(null);
                throw NotSignedIn("Your VixCode sign-in has ended. Sign in again.");
            }
        }
        finally { renewing.Release(); }
    }
    private async Task<JsonNode?> Call(HttpMethod method, string path, object? body = null, CancellationToken stop = default, TimeSpan? most = null)
    {
        async Task<JsonNode?> With(Tokens t) => await Send(method, $"/api{path}", body is null ? null : new ByteArrayContent(JsonSerializer.SerializeToUtf8Bytes(body, Report.Line)) { Headers = { ContentType = new MediaTypeHeaderValue("application/json") } }, t.Access, stop, most);
        var first = await Current();
        try { return await With(first); } catch (VixCodeException e) when (e.Status == 401) { return await With(await Current(first)); }
    }
    private static string At(string what, string key) => IsKey(key) ? $"/{what}/{key}" : throw new VixCodeException("VixCode: that is not a valid ID");

    /* ---------------- what it is used for ---------------- */
    public async Task<(string User, bool Premium)> Me() => await Call(HttpMethod.Get, "/me") is { } me ? (me["user"]?.ToString() ?? "", me["premium"] is JsonValue p && p.TryGetValue<bool>(out var yes) && yes) : throw new VixCodeException("VixCode: the site did not answer");
    public async Task<List<JsonObject>> Links() => [.. (await Call(HttpMethod.Get, "/cloud") as JsonArray ?? []).OfType<JsonObject>().Where(l => IsKey(Text(l["key"])))];
    /// <summary>The key of the new link.</summary>
    public async Task<string> Share(string title, IReadOnlyList<CodeFile> files, bool keep, bool allowSecrets, CancellationToken stop) =>
        Text((await Call(HttpMethod.Post, "/cloud", new { title, files, keep, allow_secrets = allowSecrets }, stop, ForPart))?["key"]) is { } key && IsKey(key) ? key : throw new VixCodeException("VixCode did not send a link.");
    /// <summary>What a link shows. The site asks for no account here, so none is sent.</summary>
    public static async Task<List<CodeFile>> Shared(string key)
    {
        At("cloud", key);
        var got = await Send(HttpMethod.Post, "/api/shared", JsonContent.Create(new { key }), null, default, ForPart);
        return [.. (got?["contents"] as JsonArray ?? []).OfType<JsonObject>().Select(f => new CodeFile((Text(f["path"]) ?? "").Replace('\\', '/'), Text(f["code"]) ?? ""))];
    }
    public Task Unlink(string key) => Call(HttpMethod.Delete, At("cloud", key));
    public Task<JsonNode?> Scan(string path, string code) => Call(HttpMethod.Post, "/scan", new { path, code });
    public async Task<string> Rule(string rule) => Text((await Call(HttpMethod.Get, At("rules", rule)))?["text"]) ?? "";

    /* ---------------- uploads in parts ---------------- */
    /// <summary>A project as the site takes it. Each part goes in one upload. LeftOut are files that are too long for it.</summary>
    public static (List<List<CodeFile>> Parts, List<string> LeftOut) Split(IEnumerable<CodeFile> files)
    {
        var (parts, left, room) = (new List<List<CodeFile>>(), new List<string>(), 0);
        foreach (var f in files)
        {
            var size = JsonSerializer.SerializeToUtf8Bytes(f, Report.Line).Length + 1;
            if (f.Code.Length > PartCharacters || f.Path.Length > 200 || size > PartBytes - 1000) { left.Add(f.Path); continue; }
            if (parts.Count == 0 || size > room || parts[^1].Count >= PartFiles) { parts.Add([]); room = PartBytes - 1000; }
            parts[^1].Add(f);
            room -= size;
        }
        return (parts, left);
    }
    /// <summary>The title of each part says which project it belongs to: all parts of one upload have the same name and time.</summary>
    public static string Title(string name, DateTime when, int i, int all) => $"{name.Slice(0, 50)} ({when.ToString("yyyy-MM-dd HH:mm:ss", System.Globalization.CultureInfo.InvariantCulture)}){(all > 1 ? $", part {i + 1} of {all}" : "")}";
    /// <summary>The site's links, with the parts of one upload put together.</summary>
    public static List<Upload> Together(IEnumerable<JsonObject> links)
    {
        static int Count(JsonNode? n) => n is JsonValue v && v.TryGetValue<int>(out var c) ? c : 0;
        static double? Ends(JsonObject l) => l["expires"] is JsonValue v && v.TryGetValue<double>(out var e) && e != 0 ? e : null;
        return [.. links.Select((l, i) =>
        {
            var m = JsRegex.Get(@"^([\s\S]*) \((\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)\)(?:, part (\d+) of (\d+))?$").Match(Text(l["title"]) ?? "");
            int Part(int g) => m.Groups[g].Success && int.TryParse(m.Groups[g].Value, out var n) ? n : 1;
            return (Link: l, Known: m.Success && m.Groups[1].Length > 0, Name: m.Groups[1].Value, When: m.Groups[2].Value, Part: Part(3), All: Part(4), i);
        }).GroupBy(l => l.Known ? (l.Name, l.When, l.All) : ($"{l.i}", "", 0)).Select(g =>
        {
            var first = g.First();
            if (!first.Known) return new Upload(Text(first.Link["title"]), null, false, [Text(first.Link["key"])!], Count(first.Link["files"]), Ends(first.Link), 0);
            var parts = g.GroupBy(l => l.Part).OrderBy(p => p.Key).Select(p => p.Last().Link).ToList();
            return new Upload(first.Name, first.When, true, parts.ConvertAll(l => Text(l["key"])!), parts.Sum(l => Count(l["files"])), parts.Min(Ends), Math.Max(0, first.All - parts.Count));
        })];
    }
}
