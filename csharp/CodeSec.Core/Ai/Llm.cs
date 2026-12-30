using System.Net;
using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.Json.Serialization;
using CodeSec.Core.Project;

namespace CodeSec.Core.Ai;

public sealed record Turn(string Role, string Content)
{
    /// <summary>Pictures in base64, for a model that can see.</summary>
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public IReadOnlyList<string>? Images { get; init; }
}

/// <summary>Which model to ask, and how. Provider: "ollama", or "openai" for LM Studio, llama.cpp and the like.</summary>
public sealed record LlmConfig(string Provider, string Endpoint, string Model, bool AllowRemote)
{
    public bool OpenAi => Provider == "openai";
    public string At => Llm.Normalize(Endpoint, Provider);
}

/// <summary>Talks to a model on this computer. Code goes to another one only if the user has allowed that.</summary>
public static class Llm
{
    internal static readonly HttpClient Http = new(new SocketsHttpHandler { ConnectTimeout = TimeSpan.FromSeconds(10) }) { Timeout = Timeout.InfiniteTimeSpan };

    public static string Normalize(string? endpoint, string provider)
    {
        var e = (endpoint ?? "").TrimJs();
        if (e == "") e = provider == "openai" ? "http://localhost:1234/v1" : "http://localhost:11434";
        if (!e.Has(@"^https?:\/\/", "i")) e = $"http://{e}";
        return e.TrimEnd('/');
    }

    public static bool IsLoopback(string endpoint) => Uri.TryCreate(endpoint, UriKind.Absolute, out var u)
        && (u.Host.ToLowerInvariant() is "localhost" or "0.0.0.0" or "::1" or "[::1]" || u.Host.StartsWith("127.", StringComparison.Ordinal));

    /// <summary>What the chat is about. MaxCode: characters of the file that are sent, 0 for all.</summary>
    public sealed record About(string? FileName, string Language, string Findings, string Code, string Project, string Knowledge, string Training, bool Actions, int MaxCode = 7000, int Turns = 16);

    public static List<Turn> ChatMessages(About a, IReadOnlyList<Turn> history, string text)
    {
        var code = a.MaxCode > 0 && a.Code.Length > a.MaxCode ? $"{a.Code[..a.MaxCode]}\n... (truncated)" : a.Code;
        string[] system = [
            "You are CodeProtection's security assistant, running on-device. Help the user find, understand, confirm, exploit (for authorized testing) and fix security issues in their own code.",
            "Be concrete and technical, cite line numbers, and only assist with software the user owns or is authorized to test.",
            "When the user asks for a proof of concept or exploit, write a working one: a concrete exploit input, HTTP request, or script (Python preferred) against a local or placeholder instance of their own code. Keep it minimal, say what it proves, and end with the one-line fix.",
            "You may use the security knowledge base below as ground truth for definitions, exploitation and fixes.",
            a.Actions ? Actions.Instructions : "",
            a.Knowledge,
            a.Project != "" ? $"Project:\n{a.Project}" : "",
            a.FileName is { } f ? $"Current file: {f} ({a.Language})." : "No file is currently open.",
            "CodeProtection findings in it:",
            a.Findings != "" ? a.Findings : "(none)",
            .. code == "" ? Array.Empty<string>() : ["\nFile contents:", $"```{a.Language}", code.Replace("```", "'''"), "```"],
        ];
        // Beside the question a small model follows the user's own data far more often.
        return [new("system", string.Join('\n', system.Where(l => l != ""))), .. history.Skip(Math.Max(0, history.Count - a.Turns)), new("user", a.Training != "" ? $"{a.Training}\n\n# Question\n{text}" : text)];
    }

    /// <summary>The messages as the server wants them. Only the way that pictures go along differs.</summary>
    private static JsonNode? Wire(LlmConfig cfg, IEnumerable<Turn> messages) => !cfg.OpenAi || messages.All(m => m.Images is null) ? JsonSerializer.SerializeToNode(messages, JsonSerializerOptions.Web)
        : new JsonArray([.. messages.Select(m => (JsonNode)new JsonObject
        {
            ["role"] = m.Role,
            ["content"] = m.Images is null ? m.Content : new JsonArray([new JsonObject { ["type"] = "text", ["text"] = m.Content },
                .. m.Images.Select(i => (JsonNode)new JsonObject { ["type"] = "image_url", ["image_url"] = new JsonObject { ["url"] = $"data:image/{(i[0] == '/' ? "jpeg" : i[0] == 'R' ? "gif" : i[0] == 'U' ? "webp" : "png")};base64,{i}" } })]),
        })]);
    /// <summary>Refuses pictures for a model that Ollama says cannot see. Others are not known to say it.</summary>
    public static async Task NeedsEyes(LlmConfig cfg, CancellationToken stop)
    {
        if (cfg.OpenAi) return;
        JsonNode? about;
        try { using var r = await Http.PostAsJsonAsync($"{cfg.At}/api/show", new { model = cfg.Model }, stop); about = r.IsSuccessStatusCode ? await r.Content.ReadFromJsonAsync<JsonNode>(stop) : null; }
        catch (Exception e) when (e is HttpRequestException or JsonException) { return; } // the question itself says what is wrong
        if (about?["capabilities"] is JsonArray can && !can.Any(c => (string?)c == "vision")) throw new CodeSecException($"{cfg.Model} cannot see pictures. Choose a model that can, such as gemma3 or qwen2.5vl, or ask Claude.");
    }

    private static string Friendly(string message, string at, string model) =>
        message.Has(@"\b404\b|not found", "i") ? $"The model \"{model}\" is not installed at {at}. Pull it (e.g. \"ollama pull {model}\")."
        : message.Has(@"\bmodel\b.*\brequired\b|\b400\b", "i") ? $"The model \"{model}\" was rejected by {at}. Choose another one in Settings."
        : $"On-device AI error: {message}";

    /// <summary>The model's answer to a conversation. room: how many tokens it gets for all of it, 0 for its own number. log: gets what is sent and what comes back.</summary>
    public static async Task<string> Chat(LlmConfig cfg, IEnumerable<Turn> messages, CancellationToken stop, int maxTokens = 0, int timeoutMs = 0, int room = 0, Action<string, string?>? log = null)
    {
        var at = cfg.At;
        var model = cfg.Model.TrimJs() is { Length: > 0 } m ? m : cfg.OpenAi ? "local-model" : "codeprotection:latest";
        if (!IsLoopback(at) && !cfg.AllowRemote) throw new CodeSecException($"refusing to send your code to {at}: it is not a local address. Set a loopback endpoint, or allow another one in Settings if you really mean to.");
        var options = new JsonObject { ["temperature"] = 0.2 };
        if (maxTokens > 0) options["num_predict"] = maxTokens;
        if (room > 0) options["num_ctx"] = room;
        var body = cfg.OpenAi ? new JsonObject { ["model"] = model, ["messages"] = Wire(cfg, messages), ["temperature"] = 0.2, ["stream"] = false }
            // Small models that can "think" first may do so without end, or use up maxTokens before they answer.
            : new JsonObject { ["model"] = model, ["messages"] = Wire(cfg, messages), ["stream"] = false, ["think"] = false, ["options"] = options };
        if (cfg.OpenAi && maxTokens > 0) body["max_tokens"] = maxTokens;

        var all = messages.ToList();
        log?.Invoke($"request to {AiLog.Address(at)} ({cfg.Provider}), model {model}, {all.Count} messages, max tokens {maxTokens}, context {room} (0 = the model's own), timeout {timeoutMs} ms", AiLog.Talk(all.Select(t => (t.Role, t.Content))));
        var clock = System.Diagnostics.Stopwatch.StartNew();
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop);
        if (timeoutMs > 0) limit.CancelAfter(timeoutMs);
        JsonNode? answer;
        try
        {
            using var r = await Http.PostAsJsonAsync(cfg.OpenAi ? $"{at}/chat/completions" : $"{at}/api/chat", body, limit.Token);
            if (!r.IsSuccessStatusCode && log is not null) log($"HTTP {(int)r.StatusCode} after {clock.ElapsedMilliseconds} ms", await r.Content.ReadAsStringAsync(limit.Token));
            if (!r.IsSuccessStatusCode) throw new CodeSecException(Friendly($"HTTP {(int)r.StatusCode}", at, model));
            answer = await r.Content.ReadFromJsonAsync<JsonNode>(limit.Token);
        }
        catch (OperationCanceledException) when (!stop.IsCancellationRequested)
        {
            throw new CodeSecException($"The on-device model did not respond within {Math.Round(timeoutMs / 1000.0)}s. Try a smaller model, or raise the timeout in Settings.");
        }
        catch (HttpRequestException e) { log?.Invoke($"no connection after {clock.ElapsedMilliseconds} ms", e.ToString()); throw new CodeSecException($"Could not reach an on-device model at {at}. Start it first — for Ollama: run \"ollama serve\" and \"ollama pull {model}\"."); }
        catch (JsonException e) { throw new CodeSecException(Friendly(e.Message, at, model)); }
        var text = ((string?)(cfg.OpenAi ? (answer?["choices"] as JsonArray)?.FirstOrDefault()?["message"]?["content"] : answer?["message"]?["content"]) ?? "").TrimJs();
        log?.Invoke($"answer after {clock.ElapsedMilliseconds} ms, {text.Length} characters. {AiLog.Numbers(answer)}", text);
        return text != "" ? text : throw new CodeSecException("The on-device model returned an empty response.");
    }
}
