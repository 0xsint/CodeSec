using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Project;

namespace CodeSec.Core.Ai;

/// <summary>A tool server elsewhere, spoken to in the Model Context Protocol over HTTP.</summary>
public sealed class McpClient : IAsyncDisposable
{
    private readonly string address;
    private string? session, version;
    private int lastId;
    private McpClient(string address) => this.address = address;

    public static async Task<McpClient> Connect(string address, CancellationToken stop)
    {
        var c = new McpClient(address);
        var hello = await c.Ask("initialize", new { protocolVersion = "2025-06-18", capabilities = new { }, clientInfo = new { name = "mcp-client", version = "1.0.0" } }, stop);
        c.version = (string?)hello["protocolVersion"];
        using (await c.Post(new { jsonrpc = "2.0", method = "notifications/initialized" }, stop)) { }
        return c;
    }

    private async Task<HttpResponseMessage> Post(object message, CancellationToken stop)
    {
        var request = new HttpRequestMessage(HttpMethod.Post, address) { Content = JsonContent.Create(message) };
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("application/json"));
        request.Headers.Accept.Add(new MediaTypeWithQualityHeaderValue("text/event-stream"));
        if (session is not null) request.Headers.Add("Mcp-Session-Id", session);
        if (version is not null) request.Headers.Add("MCP-Protocol-Version", version);
        var r = await Llm.Http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, stop);
        if (!r.IsSuccessStatusCode) using (r) throw new CodeSecException($"the search server answered with HTTP {(int)r.StatusCode}");
        if (r.Headers.TryGetValues("Mcp-Session-Id", out var s)) session = s.First();
        return r;
    }

    private async Task<JsonNode> Ask(string method, object parameters, CancellationToken stop)
    {
        var id = ++lastId;
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop);
        limit.CancelAfter(30000);
        try
        {
            using var r = await Post(new { jsonrpc = "2.0", id, method, @params = parameters }, limit.Token);
            if (r.Content.Headers.ContentType?.MediaType != "text/event-stream") return Result(await r.Content.ReadFromJsonAsync<JsonNode>(limit.Token));
            using var from = new StreamReader(await r.Content.ReadAsStreamAsync(limit.Token));
            var data = "";
            while (await from.ReadLineAsync(limit.Token) is { } line)
            {
                if (line.StartsWith("data:", StringComparison.Ordinal)) data += line[5..];
                else if (line == "" && data != "")
                {
                    var m = JsonNode.Parse(data);
                    data = "";
                    if (m is JsonObject && m["id"]?.ToString() == $"{id}") return Result(m);
                }
            }
            throw new CodeSecException("the search server ended the answer early");
        }
        catch (OperationCanceledException) when (!stop.IsCancellationRequested) { throw new CodeSecException("the search server took too long"); }
        catch (HttpRequestException e) { throw new CodeSecException($"the search server cannot be reached: {e.Message}"); }
        static JsonNode Result(JsonNode? m) => m?["error"] is { } e ? throw new CodeSecException((string?)e["message"] ?? "the search server reported an error") : m?["result"] ?? new JsonObject();
    }

    public async Task<string> Call(string name, object arguments, CancellationToken stop)
    {
        var r = await Ask("tools/call", new { name, arguments }, stop);
        var text = string.Join('\n', (r["content"] as JsonArray ?? []).Where(c => (string?)c?["type"] == "text").Select(c => (string?)c!["text"]));
        return (bool?)r["isError"] == true ? throw new CodeSecException(text != "" ? text : "the search server reported an error") : text;
    }

    public async ValueTask DisposeAsync()
    {
        if (session is null) return;
        using var bye = new HttpRequestMessage(HttpMethod.Delete, address);
        bye.Headers.Add("Mcp-Session-Id", session);
        using var limit = new CancellationTokenSource(2000);
        try { using (await Llm.Http.SendAsync(bye, limit.Token)) { } } catch (Exception e) when (e is HttpRequestException or OperationCanceledException) { /* it forgets the session by itself */ }
    }
}

public interface ISearch : IAsyncDisposable
{
    Task<string> Search(string query, CancellationToken stop);
    Task<string> Read(string url, CancellationToken stop);
}

/// <summary>
/// Lets a model look things up, through Exa (search, and reading public pages). Only queries and page addresses leave this computer.
/// But the model has the user's code before it, and reads pages by strangers who could tell it to give that away. Hence the
/// limits: short queries, and only addresses that the user typed or that a search returned.
/// </summary>
public static class Web
{
    public const int MaxLookups = 5, MaxQuery = 200, MaxResult = 8000;
    public sealed record Lookup(string Label, List<string> Sources) { public string? Error { get; set; } }

    private sealed class Exa(McpClient client) : ISearch
    {
        public Task<string> Search(string query, CancellationToken stop) => client.Call("web_search_exa", new { query, objective = query, numResults = 5 }, stop);
        public Task<string> Read(string url, CancellationToken stop) => client.Call("web_fetch_exa", new { urls = new[] { url }, maxCharacters = MaxResult }, stop);
        public ValueTask DisposeAsync() => client.DisposeAsync();
    }
    public static async Task<ISearch> Connect(CancellationToken stop) => new Exa(await McpClient.Connect("https://mcp.exa.ai/mcp", stop));

    /// <summary>The first lookup that an answer asks for: bare, fenced, tagged or after some prose.</summary>
    public static (string Name, string Value)? ExtractCall(string text)
    {
        if (JsRegex.Get(@"\{\s*""name""\s*:\s*""(web_search|read_page)""").Match(text) is not { Success: true } start) return null;
        for (var end = text.IndexOf('}', start.Index); end >= 0; end = text.IndexOf('}', end + 1))
        {
            JsonNode? call;
            try { call = JsonNode.Parse(text[start.Index..(end + 1)]); } catch (JsonException) { continue; }
            var name = (string)call!["name"]!;
            return call["arguments"] is JsonObject a && a[name == "web_search" ? "query" : "url"] is JsonValue v && v.TryGetValue<string>(out var s) && s.TrimJs() != "" ? (name, s.TrimJs()) : null;
        }
        return null;
    }

    /// <summary>A public web address, or null for anything else: numbers, this computer, names inside a network.</summary>
    public static string? PublicUrl(string raw)
    {
        if (!Uri.TryCreate(raw, UriKind.Absolute, out var u) || u.Scheme is not ("http" or "https") || u.UserInfo != "") return null;
        var host = u.IdnHost.ToLowerInvariant().TrimEnd('.');
        if (!host.Contains('.') || u.HostNameType != UriHostNameType.Dns || host.Has(@"^[\d.]+$") || host.Has(@"\.(local|localhost|internal|lan|home|corp|test)$")) return null;
        return u.GetComponents(UriComponents.HttpRequestUrl, UriFormat.UriEscaped);
    }
    public static List<string> UrlsIn(string text) => [.. JsRegex.Get(@"https?:\/\/[^\s<>""'`]+").Matches(text).SelectMany(m => (string[])[m.Value.Swap(@"[.,;:!?)\]*]+$", "", _ => ""), m.Value]).Select(PublicUrl).OfType<string>()];
    /// <summary>The addresses that a search found.</summary>
    public static IEnumerable<string> Found(string result) => JsRegex.Get(@"^URL: (\S+)", "m").Matches(result).Select(m => PublicUrl(m.Groups[1].Value)).OfType<string>();
    public static string Explain(string error) => error.Has(@"\b429\b|rate limit", "i") ? "the free search limit was reached, try again later" : error;

    /// <summary>One turn of the chat, with the lookups that the model asks for. typed: what the user wrote; addresses in it may be read.</summary>
    public static async Task<(string Text, List<Lookup> Lookups)> Chat(Func<List<Turn>, Task<string>> ask, IReadOnlyList<Turn> messages, IEnumerable<string> typed, Action<string> onLookup, Func<CancellationToken, Task<ISearch>> connect, CancellationToken stop)
    {
        List<Turn> talk = [messages[0] with { Content = $"{messages[0].Content}\n\n{Knowledge.Texts["web"].Replace("{today}", DateTime.UtcNow.ToString("yyyy-MM-dd"))}" }, .. messages.Skip(1)];
        var allowed = typed.SelectMany(UrlsIn).ToHashSet();
        // Small models tend to claim that they cannot open links, so one in the question is opened without waiting to be asked.
        // Not from pasted code, nor with a query, which may hold a token.
        var question = messages.Count > 1 ? messages[^1].Content : "";
        (string Name, string Value)? pending = question.Contains("```") || UrlsIn(question).Find(u => !u.Contains('?')) is not { } linked ? null : ("read_page", linked);
        var lookups = new List<Lookup>();
        ISearch? server = null;
        async Task<string> Perform((string Name, string Value) call, Lookup lookup)
        {
            var search = call.Name == "web_search";
            if (search && call.Value.Length > MaxQuery) throw new CodeSecException($"the query is too long (over {MaxQuery} characters)");
            var url = search ? null : PublicUrl(call.Value);
            if (!search && (url is null || !allowed.Contains(url))) throw new CodeSecException("only public pages from the search results, or linked by the user, can be read. Search first");
            server ??= await connect(stop);
            if (url is not null) return await server.Read(url, stop);
            var found = (await server.Search(call.Value, stop)).Slice(0, MaxResult);
            foreach (var u in Found(found)) { allowed.Add(u); lookup.Sources.Add(u); }
            return found;
        }
        try
        {
            while (true)
            {
                var call = pending;
                pending = null;
                if (call is null)
                {
                    var text = await ask(talk);
                    call = ExtractCall(text);
                    if (call is null) return (text, lookups);
                }
                var (name, value) = call.Value;
                if (lookups.Count >= MaxLookups) return ($"I stopped after {MaxLookups} web lookups without reaching an answer. Try a more specific question.", lookups);
                var lookup = new Lookup($"{(name == "web_search" ? "searched" : "read")}: {value.Slice(0, 300)}", []);
                lookups.Add(lookup);
                onLookup(lookup.Label);
                string result;
                try { result = (await Perform(call.Value, lookup)).Slice(0, MaxResult) is { Length: > 0 } r ? r : "(no results)"; }
                catch (Exception e) when (!stop.IsCancellationRequested && e is CodeSecException or JsonException or IOException or HttpRequestException) { result = $"Error: {lookup.Error = Explain(e.Message)}"; }
                talk.Add(new("assistant", $"<tool_call>\n{JsonSerializer.Serialize(new { name, arguments = new Dictionary<string, string> { [name == "web_search" ? "query" : "url"] = value } }, Engine.Report.Line)}\n</tool_call>"));
                talk.Add(new("user", $"<tool_response>\n{result.Swap(@"<\/?tool_response>", "", _ => "")}\n</tool_response>\n{(lookups.Count < MaxLookups ? "Answer my question from this, or make another tool call if you still need one." : "No lookups are left. Answer my question now.")}"));
            }
        }
        finally { if (server is not null) await server.DisposeAsync(); }
    }
}
