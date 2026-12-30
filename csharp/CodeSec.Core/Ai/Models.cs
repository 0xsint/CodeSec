using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Ai;

/// <summary>
/// The models that CodeSec offers, and their download through Ollama. CodeSec's own are not published anywhere:
/// each is a public model with a recipe (engine/Modelfile, vix.Modelfile), which Ollama puts together.
/// </summary>
public sealed class Models(string endpoint)
{
    public const string Name = "codeprotection";
    /// <summary>Made by others and used as they are. Room: tokens they get in the chat, as Ollama's own number is too small for a file.</summary>
    public static readonly Dictionary<string, (double Gb, string About, int Room)> Others = new()
    {
        ["pdurlej/qwythos-9b-claude-mythos-5-1m:latest"] = (6.8, "Qwythos 9B, reasoning; best with 16 GB of memory", 16384),
    };
    /// <summary>Both are the same model; the light one is packed smaller, and a little less exact.</summary>
    public static readonly Dictionary<string, (string Base, string Packed, double Gb)> Vix = new() { ["normal"] = ("qwen2.5-coder:7b", "Q4_K_M", 4.7), ["light"] = ("qwen2.5-coder:7b-instruct-q3_K_M", "Q3_K_M", 3.8) };
    public static (string Base, string Packed, double Gb) VixSize(string setting) => Vix.TryGetValue(setting, out var v) ? v : Vix[GC.GetGCMemoryInfo().TotalAvailableMemoryBytes < 12L * 1024 * 1024 * 1024 ? "light" : "normal"];
    public static int Room(string model) => Others.TryGetValue(model, out var o) ? o.Room : model is "vix" or "vix:latest" ? 16384 : 0;
    public static string Full(string name) => name.Contains(':') ? name : $"{name}:latest"; // so does Ollama
    public static bool IsOurs(string name) => name is Name or $"{Name}:latest";

    /// <summary>
    /// Ollama's name for a model that the user typed: a name from ollama.com, one from Hugging Face, the address of its page, or
    /// the command that a page shows. Other servers are refused, and so are models that only run in Ollama's cloud, as code would go there.
    /// </summary>
    public static string Named(string typed)
    {
        const string part = @"[A-Za-z0-9_][\w.-]*";
        var t = typed.TrimJs().Swap(@"^ollama\s+(?:run|pull)\s+", "i", _ => "");
        var address = t.Has(@"^https?:\/\/", "i");
        t = t.Swap(@"^https?:\/\/(?:www\.)?", "i", _ => "").Swap(@"[?#].*$", "", _ => "").TrimEnd('/');
        string name;
        if (JsRegex.Get($@"^(?:hf\.co|huggingface\.co)\/({part})\/({part})(?::({part}))?(?:\/(?:tree|blob|resolve)\/(.+))?$", "i").Match(t) is { Success: true } hf)
        {
            // The page of one file means that file, which Ollama takes as a tag.
            var tag = hf.Groups[4].Value.EndsWith(".gguf", StringComparison.OrdinalIgnoreCase) ? Uri.UnescapeDataString(hf.Groups[4].Value.Split('/')[^1]) : hf.Groups[3].Value;
            if (tag != "" && !tag.Has($"^{part}$")) throw new CodeSecException("That file cannot be downloaded by its name. Use the name of the model instead.");
            name = $"hf.co/{hf.Groups[1].Value}/{hf.Groups[2].Value}{(tag == "" ? "" : $":{tag}")}";
        }
        else
        {
            var own = t.Swap(@"^ollama\.com\/", "i", _ => "");
            if (own == t && (address || t.Has(@"^(?:hf|huggingface)\.co\b", "i"))) throw new CodeSecException("Models come from ollama.com or huggingface.co. Paste the address of a model's page there, or its name.");
            name = own.Swap(@"\/(?:tags|blobs\/.*)$", "", _ => "").Swap(@"^library\/", "", _ => "");
            if (!name.Has($@"^{part}(?:\/{part})?(?::{part})?$")) throw new CodeSecException("That is not the name of a model. Examples: llama3.2:3b, or hf.co/user/model-GGUF for one from Hugging Face.");
        }
        if (name.Has(@":(?:.*-)?cloud$", "i")) throw new CodeSecException("That model runs on Ollama's servers, not on this computer, so your code would be sent there. Choose a tag without \"cloud\".");
        return name;
    }

    /// <summary>What went wrong with a download, for the reasons that Ollama words for programmers.</summary>
    private static string Friendly(string error, string model)
    {
        var hf = model.StartsWith("hf.co/", StringComparison.Ordinal);
        return error.Has("not GGUF", "i") ? "Ollama can only run models in the GGUF format, and this one has no such files. Look on Hugging Face for a version with GGUF in its name."
            : error.Has("not a valid quantization", "i") ? $"{model} does not come in that size. Leave out what follows the colon, or copy the size from the model's page."
            : hf && error.Has(@"realm host|\b40[13]\b|unauthorized", "i") ? $"{model} was not found on Hugging Face, or it is private or asks you to accept its terms first. For those, accept the terms on its page and add your Hugging Face token under \"search models\"."
            : error.Has("file does not exist", "i") ? $"{model} was not found on {(hf ? "Hugging Face" : "ollama.com")}. Check the name, and what follows the colon."
            : $"Ollama: {error}";
    }

    public sealed record Recipe(string From, JsonObject Parameters, string System);
    public static Recipe Parse(string text)
    {
        var system = text.IndexOf("SYSTEM \"\"\"", StringComparison.Ordinal);
        var head = system < 0 ? text : text[..system];
        if (JsRegex.Get(@"^FROM\s+(\S+)", "m").Match(head) is not { Success: true } from) throw new CodeSecException("The model recipe has no base model.");
        var parameters = new JsonObject();
        foreach (System.Text.RegularExpressions.Match m in JsRegex.Get(@"^PARAMETER\s+(\S+)\s+(.+?)\s*$", "m").Matches(head))
            parameters[m.Groups[1].Value] = decimal.TryParse(m.Groups[2].Value, System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var n) ? n : m.Groups[2].Value;
        return new(from.Groups[1].Value, parameters, system < 0 ? "" : text[(system + 10)..text.LastIndexOf("\"\"\"", StringComparison.Ordinal)]);
    }

    private string At(string what) => $"{endpoint.TrimEnd('/')}/api/{what}";
    /// <summary>What Ollama has, as it describes it, or null when it is not running.</summary>
    public async Task<List<JsonNode>?> List(string which = "tags")
    {
        using var limit = new CancellationTokenSource(3000);
        try { return [.. ((await Llm.Http.GetFromJsonAsync<JsonNode>(At(which), limit.Token))?["models"] as JsonArray)?.OfType<JsonNode>() ?? []]; }
        catch (Exception e) when (e is HttpRequestException or OperationCanceledException or JsonException) { return null; }
    }
    public async Task<List<string>?> Installed() => (await List())?.ConvertAll(m => (string)m["name"]!);
    public static bool IsVix(JsonNode m) => Full((string?)m["name"] ?? "") == "vix:latest" && ((string?)m["details"]?["parameter_size"] ?? "").StartsWith('7');

    /// <summary>Why Vix cannot use an installed model of the user's choice, or null if she can.</summary>
    public static string? NotForVix(JsonNode m)
    {
        var name = (string?)m["name"] ?? "";
        if (name.Has(@"[:-]cloud$", "i") || !string.IsNullOrEmpty((string?)m["remote_host"])) return $"{name} runs on Ollama's servers, not on this computer, so your code would be sent there.";
        if (m["capabilities"] is JsonArray can && !can.Any(c => (string?)c == "completion")) return $"{name} cannot chat.";
        return (double?)m["details"]?["context_length"] is > 0 and < CodeSec.Core.Vix.Assistant.Window ? $"{name} can hold too little text at once for Vix's instructions and your code." : null;
    }

    /// <summary>A job that Ollama reports about line by line. Throws unless it ends in success.</summary>
    private async Task Follow(string what, string model, object body, Action<JsonNode> onMessage, CancellationToken stop)
    {
        try
        {
            using var r = await Llm.Http.SendAsync(new(HttpMethod.Post, At(what)) { Content = JsonContent.Create(body) }, HttpCompletionOption.ResponseHeadersRead, stop);
            using var lines = new StreamReader(await r.Content.ReadAsStreamAsync(stop));
            var ended = false;
            while (await lines.ReadLineAsync(stop) is { } line)
            {
                if (line == "") continue;
                JsonNode? m;
                try { m = JsonNode.Parse(line); } catch (JsonException) { throw new CodeSecException($"Ollama: {line}"); }
                if ((string?)m!["error"] is { } error) throw new CodeSecException(Friendly(error, model));
                ended = (string?)m["status"] == "success";
                onMessage(m);
            }
            if (!r.IsSuccessStatusCode) throw new CodeSecException($"Ollama: HTTP {(int)r.StatusCode}");
            if (!ended) throw new IOException();
        }
        catch (Exception e) when (e is IOException or HttpRequestException && !stop.IsCancellationRequested) { throw new CodeSecException("Ollama stopped before the model was ready. Try again; what was downloaded is kept."); }
    }

    /// <summary>Downloads a model as it is, or makes it from a recipe. onProgress gets a text and, while that is known, the percentage.</summary>
    public async Task Download(string name, string? recipe, string? other, Action<string, int?> onProgress, CancellationToken stop)
    {
        var r = recipe is null ? new(name, [], "") : Parse(recipe);
        var from = other ?? r.From;
        var layers = new Dictionary<string, (double Have, double Total)>(); // a model comes in several files, each with its own progress
        var last = "";
        void Report(string text, int? percent = null) { if (text != last) onProgress(last = text, percent); }
        Report("starting the download…");
        await Follow("pull", from, new { model = from, stream = true }, m =>
        {
            if ((string?)m["digest"] is { } digest && (double?)m["total"] is > 0 and var total)
            {
                layers[digest] = ((double?)m["completed"] ?? 0, total);
                var (have, all) = (layers.Values.Sum(l => l.Have), layers.Values.Sum(l => l.Total));
                var percent = (int)(have / all * 100);
                Report(FormattableString.Invariant($"downloading: {have / 1e9:0.0} of {all / 1e9:0.0} GB ({percent}%)"), percent);
            }
            else if ((string?)m["status"] is { } status and not "success") Report($"{status}…");
        }, stop);
        if (recipe is null) return;
        Report("setting up the model…");
        await Follow("create", name, new { model = name, from, system = r.System, parameters = r.Parameters, stream = true }, _ => { }, stop);
    }

    /// <summary>Gives Ollama a model from a GGUF file.</summary>
    public async Task Import(string name, string file, string sha256, Action<string, int?> onProgress, CancellationToken stop)
    {
        onProgress("handing it to Ollama…", null);
        try
        {
            await using var from = File.OpenRead(file);
            using var r = await Llm.Http.SendAsync(new(HttpMethod.Post, At($"blobs/sha256:{sha256}")) { Content = new StreamContent(from) }, stop);
            if (!r.IsSuccessStatusCode) throw new CodeSecException($"Ollama did not take the file (HTTP {(int)r.StatusCode}). Is there room on the disk?");
        }
        catch (HttpRequestException) { throw new CodeSecException("Ollama stopped before the model was ready. Try again; what was downloaded is kept."); }
        onProgress("setting up the model…", null);
        await Follow("create", name, new { model = Full(name), files = new Dictionary<string, string> { ["model.gguf"] = $"sha256:{sha256}" }, stream = true }, _ => { }, stop);
    }

    /// <summary>Deletes a model from Ollama, for every program that uses it.</summary>
    public async Task Remove(string name)
    {
        try
        {
            using var r = await Llm.Http.SendAsync(new(HttpMethod.Delete, At("delete")) { Content = JsonContent.Create(new { model = name }) });
            if (r.IsSuccessStatusCode) return;
            var said = await r.Content.ReadAsStringAsync();
            try { said = (string?)JsonNode.Parse(said)?["error"] ?? said; } catch (JsonException) { /* it is not JSON */ }
            throw new CodeSecException($"Ollama could not remove {name}: {(said != "" ? said : $"HTTP {(int)r.StatusCode}")}");
        }
        catch (HttpRequestException) { throw new CodeSecException("Ollama does not answer, so nothing was removed. Start it, then try again."); }
    }

    /// <summary>Makes Vix. A model of the user's that has her name is kept under another one.</summary>
    public async Task GetVix(string size, Action<string, int?> onProgress, CancellationToken stop)
    {
        var there = await List() ?? [];
        var names = there.Select(m => Full((string)m["name"]!)).ToHashSet();
        if (names.Contains("vix:latest") && !there.Exists(IsVix))
        {
            var kept = "vix-old";
            for (var n = 2; names.Contains($"{kept}:latest"); n++) kept = $"vix-old-{n}";
            using var r = await Llm.Http.PostAsJsonAsync(At("copy"), new { source = "vix", destination = kept }, stop);
            if (!r.IsSuccessStatusCode) throw new CodeSecException($"Ollama could not keep your own model called vix (HTTP {(int)r.StatusCode}), so nothing was changed.");
        }
        await Download("vix", Resources.Text("vix.Modelfile"), VixSize(size).Base, onProgress, stop);
    }

    /// <summary>Has Ollama drop CodeSec's model from memory; it loads it again when asked something.</summary>
    public async Task Unload()
    {
        async Task<List<string>> Loaded() => [.. (await List("ps") ?? []).Select(m => (string)m["name"]!).Where(IsOurs)];
        try
        {
            foreach (var model in await Loaded()) using (await Llm.Http.PostAsJsonAsync(At("generate"), new { model, prompt = "", keep_alive = 0 })) { }
            for (var i = 0; i < 20 && (await Loaded()).Count > 0; i++) await Task.Delay(250);
        }
        catch (HttpRequestException) { /* Ollama is not running */ }
    }
}
