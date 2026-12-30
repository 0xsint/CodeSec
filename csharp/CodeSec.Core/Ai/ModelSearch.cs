using System.Net;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Ai;

/// <summary>One model that can be downloaded. Gated: only with a token, and once the user accepted its terms. Tags: the sizes it comes in, as they follow the colon. Billions: of parameters, 0 if that is not known.</summary>
public sealed record FoundModel(string Name, string About, List<string> Tags, double Billions = 0, bool Gated = false);

/// <summary>
/// Looks for models on ollama.com and huggingface.co. Only what the user typed into the search goes there, when they press search.
/// </summary>
public static class ModelSearch
{
    private const int Most = 25;
    private static readonly HttpClient Http = new(new SocketsHttpHandler { AutomaticDecompression = DecompressionMethods.All }) { Timeout = TimeSpan.FromSeconds(15), MaxResponseContentBufferSize = 8 * 1024 * 1024 };

    public static async Task<List<FoundModel>> Find(string where, string query, string? token)
    {
        var q = Uri.EscapeDataString(query.TrimJs().Slice(0, 100));
        if (where == "hf")
        {
            var (code, list) = await new HuggingFace(token).Get($"api/models?filter=gguf&pipeline_tag=text-generation&search={q}&sort={(q == "" ? "trendingScore" : "downloads")}&limit={Most}&expand[]=downloads&expand[]=gguf&expand[]=gated&expand[]=private");
            return list is not null ? HuggingFace(list) : throw new CodeSecException(code == HttpStatusCode.Unauthorized ? "Hugging Face does not accept your token any more. Remove it, or give a new one." : NoAnswer("Hugging Face", code));
        }
        if (where != "ollama") throw new CodeSecException("Models come from Ollama or Hugging Face.");
        try
        {
            using var r = await Http.GetAsync($"https://ollama.com/search?q={q}");
            if (!r.IsSuccessStatusCode) throw new CodeSecException(NoAnswer("ollama.com", r.StatusCode));
            return Ollama(await r.Content.ReadAsStringAsync());
        }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException) { throw new CodeSecException("ollama.com could not be reached. Is this computer online?"); }
    }

    private static string NoAnswer(string site, HttpStatusCode code) => $"{site} did not answer the search (HTTP {(int)code}). You can still type the name of a model, or paste its link.";

    public static List<FoundModel> HuggingFace(JsonNode? list) => [.. (list as JsonArray ?? []).OfType<JsonObject>()
        .Where(m => ((string?)m["id"] ?? "").Has(@"^[\w.-]+\/[\w.-]+$"))
        .Select(m => new FoundModel($"hf.co/{(string)m["id"]!}", FormattableString.Invariant($"{(double?)m["downloads"] ?? 0:#,0} downloads"), [], Math.Round(((double?)m["gguf"]?["total"] ?? 0) / 1e9, 1),
            new[] { m["gated"], m["private"] }.Any(g => g is not null && g.GetValueKind() != JsonValueKind.False)))];

    /// <summary>ollama.com has no interface for programs, so this reads its page. What does not look as expected is left out.</summary>
    public static List<FoundModel> Ollama(string page)
    {
        var o = new List<FoundModel>();
        const string count = @"<span[^>]*title=""[\d,]+ downloads?""[^>]*>[\s\S]*?<span[^>]*>[^<]*<\/span>"; // such as 12.5M, which would look like a size
        foreach (var whole in page.Split("<li").Skip(1))
        {
            var item = JsRegex.Get(count).Replace(whole, "");
            if (item == whole) continue; // only models have been downloaded
            if (JsRegex.Get(@"href=""\/(?:library\/)?([\w.-]+(?:\/[\w.-]+)?)""").Match(item) is not { Success: true } name || !item.Contains("<h2")) continue;
            var labels = JsRegex.Get(@"<span[^>]*>\s*([^<>]+?)\s*<\/span>").Matches(item).Select(m => m.Groups[1].Value.ToLowerInvariant()).ToList();
            var tags = labels.Where(l => l.Has(@"^(?:e?\d+(?:\.\d+)?[bm]|\d+x\d+(?:\.\d+)?b)$")).Distinct().ToList();
            if (labels.Contains("embedding") || (labels.Contains("cloud") && tags.Count == 0)) continue; // cannot chat, or does not run here
            var about = JsRegex.Get(@"<p[^>]*>([\s\S]*?)<\/p>").Match(item) is { Success: true } p ? WebUtility.HtmlDecode(JsRegex.Get("<[^>]*>").Replace(p.Groups[1].Value, "")).TrimJs() : "";
            o.Add(new(name.Groups[1].Value, about.Slice(0, 200), tags));
            if (o.Count == Most) break;
        }
        return o;
    }
}
