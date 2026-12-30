using System.Net.Http.Json;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using CodeSec.Core.Project;

namespace CodeSec.Core.Ai;

/// <summary>
/// Ghost text: asks the model on this computer what comes next at the cursor. It gets the text around that in the "fill in the
/// middle" form it was trained on, not a question, so it answers with just the missing text, and quickly.
/// </summary>
public sealed class Ghost
{
    private const int MaxLines = 8, Enough = 900; // Enough: ms of writing after which whole lines are shown as they are
    private static readonly string[] Stop = ["<|endoftext|>", "<|im_end|>", "<|fim_prefix|>", "<|fim_suffix|>", "<|fim_middle|>", "<|fim_pad|>", "<|file_sep|>", "<|repo_name|>"];
    private const string Opens = @"(?:[{([:,]|=>|\bthen|\bdo)\s*$", Leaves = @"^\s*(?:return|throw|raise|break|continue)\b(?:.*[;\w)\]'""`])?$";

    private static bool IsQwen(string model) => model.Has(@"qwen|codeprot|\bvix\b", "i");
    /// <summary>Trained to fill in code.</summary>
    private static bool IsCoder(string model) => model.Has(@"coder|codestral|starcoder|codellama|\bvix\b", "i");
    private static int Indent(string line) => line.Length - line.TrimStart(' ', '\t').Length;

    public sealed record Around(string Prefix, string Suffix, string Space);
    /// <summary>What the model gets of the file. Space is what it is not told about: it ends words better itself. Slow: the processor runs it, and reads some 50 tokens a second.</summary>
    public static Around Split(string before, string after, bool slow = false)
    {
        // The start moves in big steps, so that the model can reuse what it already read.
        var from = Math.Max(0, (int)Math.Ceiling((before.Length - (slow ? 1500 : 4000)) / 1000.0) * 1000);
        var end = before.TrimEnd(' ', '\t').Length;
        return new(before.Slice(from, end), after.Slice(0, slow ? 300 : 1000), before[end..]);
    }

    /// <summary>A text up to the bracket that is there already, after the cursor.</summary>
    private static string WithinBrackets(string text, char closer)
    {
        if (closer is not (']' or ')' or '}')) return text;
        var (depth, quote) = (0, '\0');
        for (var i = 0; i < text.Length; i++)
        {
            var c = text[i];
            if (quote != 0) { if (c == '\\') i++; else if (c == quote) quote = '\0'; }
            else if (c is '"' or '\'' or '`') quote = c;
            else if (c is '(' or '[' or '{') depth++;
            else if (c is ']' or ')' or '}' && --depth < 0) return c == closer ? text[..i] : text;
        }
        return text;
    }

    /// <summary>Without a remark that the model put behind the code by itself. from: where the model's part starts.</summary>
    private static string WithoutRemark(string line, int from = 0)
    {
        var quote = '\0';
        for (var i = 0; i < line.Length; i++)
        {
            var c = line[i];
            if (quote != 0) { if (c == '\\') i++; else if (c == quote) quote = '\0'; }
            else if (c is '"' or '\'' or '`') quote = c;
            else if (i >= from && i > 0 && i + 1 < line.Length && line[i..(i + 2)] is "//" or "# " && JsRegex.IsSpace(line[i - 1]) && line[..i].TrimJs() != "") return line[..i].TrimEndJs();
        }
        return line;
    }

    /// <summary>What the model wrote, cut down to what is worth showing at the cursor; "" for nothing.</summary>
    public static string Clean(string text, string before, string after, string space)
    {
        var o = text.Swap(@"\r\n?", "g", _ => "\n");
        var line = before[(before.LastIndexOf('\n') + 1)..];
        var blank = line.TrimJs() == "";
        if (blank) o = o.Swap(@"^(?:[ \t]*\n)+", "", _ => ""); // the cursor is on a line of its own already
        else if (o.StartsWith('\n') && (space != "" || !line.Has(@"[{([:,;>]$"))) return ""; // it would leave a half-written line
        var lead = Indent(o);
        if (blank && space != "" && lead > 0)
        {
            // The cursor says how far in this line goes; the ones after it keep their distance to it.
            var extra = lead - space.Length;
            o = o[lead..];
            if (extra > 0) o = string.Join('\n', o.Split('\n').Select((l, i) => i > 0 ? l[Math.Min(extra, Indent(l))..] : l));
        }
        else o = o[Math.Min(lead, space.Length)..];
        var rest = after.Split('\n')[0];
        if (rest.TrimJs() != "") // in the middle of a line: stay on it
        {
            o = WithinBrackets(o.Split('\n')[0], rest.TrimJs()[0]);
            for (var n = Math.Min(rest.Length, o.Length); n > 0; n--) if (o.EndsWith(rest[..n], StringComparison.Ordinal)) { o = o[..^n]; break; }
            return o.TrimJs() != "" ? o : "";
        }
        var next = after.Split('\n').Skip(1).FirstOrDefault(l => l.TrimJs() != "");
        var lines = new List<string>();
        var remark = line.Has(@"^\s*(?:\/\/|#|\/?\*|--|<!--)|\s(?:\/\/|#)\s"); // a comment is being written
        var start = Indent(line);
        var above = before[..(before.Length - line.Length)].TrimEndJs().Split('\n')[^1].TrimJs();
        foreach (var l in o.Split('\n'))
        {
            var end = l.TrimEndJs();
            var same = remark ? end : lines.Count > 0 ? WithoutRemark(end) : WithoutRemark(line + end, line.Length).Slice(line.Length);
            if (lines.Count > 0 && same == "") break;
            if (!blank && lines.Count == 1 && !(line + lines[0]).Has(Opens)) break; // that line is finished; more only if it opened something
            var closes = same.Has(@"^[\])};,\s]*$");
            if (lines.Count > 0 && Indent(l) < start && !(closes && next is null)) break; // it has left the block
            if (blank && lines.Count == 0 && !closes && same.TrimJs() == above) break; // the line above once more
            var last = lines.Count > 0 ? lines[^1] : "";
            if (lines.Count > 0 && !closes && (lines.Count > 1 ? last : line + last).Has(Leaves) && Indent(l) == (lines.Count > 1 ? Indent(last) : start) && !l.Has(@"^\s*(?:case|default|else|elif|except|finally|when)\b")) break; // never reached
            if (next is not null && (lines.Count > 0 ? same : (line + same).TrimEndJs()) == next.TrimEndJs()) break; // it goes on with what is there already
            if (lines.Count > 0 && same.TrimJs() == last.TrimJs() && !closes) break; // stuck in a loop
            lines.Add(same);
            if (lines.Count == MaxLines) break;
        }
        o = string.Join('\n', lines).TrimEndJs();
        return o.TrimJs() != "" ? o : "";
    }

    /// <summary>Whether the lines that are complete already hold all that will be shown.</summary>
    public static bool Finished(string text, string before, string after, string space)
    {
        var whole = text[..(text.LastIndexOf('\n') + 1)].Swap(@"^\s*\n", "", _ => "");
        if (whole.TrimJs() == "") return false;
        if (after.Split('\n')[0].TrimJs() != "") return true;
        var line = before[(before.LastIndexOf('\n') + 1)..];
        if (line.TrimJs() != "" && !text.Has(@"^\s*\n") && !(line + whole.Split('\n')[0].TrimEndJs()).Has(Opens)) return true;
        var count = whole.Split('\n').Length;
        return Clean(whole, before, after, space).Split('\n').Length < count - 1 || count > MaxLines;
    }

    public static JsonObject Request(bool openAi, string model, Around at, string file, IEnumerable<Nearby> files, int most, int room)
    {
        var qwen = IsQwen(model);
        var (prefix, prompt) = (at.Prefix, at.Prefix);
        if (qwen)
        {
            // A model that was not made for this loses its place inside a line, so its answer is started for it.
            var start = IsCoder(model) ? prefix.Length : prefix.LastIndexOf('\n') + 1;
            var project = file == "" ? "" : $"<|repo_name|>project\n{string.Concat(files.Select(f => $"<|file_sep|>{f.Path}\n{f.Text}\n"))}<|file_sep|>{file}\n";
            prompt = $"{project}<|fim_prefix|>{prefix[..start]}<|fim_suffix|>{at.Suffix}<|fim_middle|>{prefix[start..]}";
        }
        var o = new JsonObject { ["model"] = model, ["prompt"] = prompt };
        if (!qwen) o["suffix"] = at.Suffix; else if (!openAi) o["raw"] = true;
        o["stream"] = !openAi;
        JsonArray stops(int n) => [.. Stop.Take(n).Select(s => (JsonNode)s)];
        if (openAi) { o["temperature"] = 0; o["max_tokens"] = most; o["stop"] = stops(4); return o; }
        var options = new JsonObject { ["temperature"] = 0, ["num_predict"] = most, ["stop"] = stops(Stop.Length) };
        if (room > 0) options["num_ctx"] = room;
        o["options"] = options;
        return o;
    }

    private (string Endpoint, DateTime At, List<string> Names) known = ("", default, []);
    /// <summary>The model to ask: the one chosen for this, or an installed one that is made to fill in code, or the chat's.</summary>
    private async Task<string> Pick(LlmConfig cfg, string own, bool chatting)
    {
        if (own != "") return own;
        if (cfg.OpenAi || IsCoder(cfg.Model)) return cfg.Model;
        var ollama = new Models(cfg.At);
        if (known.Endpoint != cfg.At || DateTime.UtcNow - known.At > TimeSpan.FromMinutes(1)) known = (cfg.At, DateTime.UtcNow, await ollama.Installed() ?? []);
        var better = new[] { "vix", "vix-codesec" }.Select(n => known.Names.Find(m => m.Split(':')[0] == n)).FirstOrDefault(m => m is not null) ?? known.Names.Find(m => IsQwen(m) && IsCoder(m)) ?? cfg.Model;
        if (!chatting || better == cfg.Model) return better;
        // Few graphics cards hold two models, and changing between them takes seconds, so chat's stays while it is in use.
        return (await ollama.List("ps"))?.Exists(m => (string?)m["name"] == better) == true ? better : cfg.Model;
    }

    private static async Task<bool> IsSlow(LlmConfig cfg, string model)
    {
        var mine = (await new Models(cfg.At).List("ps"))?.Find(m => Models.Full((string?)m["name"] ?? "") == Models.Full(model));
        return (double?)mine?["size"] is > 0 and var size && ((double?)mine!["size_vram"] ?? 0) < size / 2;
    }

    /// <summary>The text to show, "" for none. context: more of the project.</summary>
    public async Task<string> Complete(LlmConfig cfg, string own, bool chatting, string before, string after, string file, Func<List<Nearby>> context, CancellationToken stop)
    {
        var at = cfg.At;
        if (!Llm.IsLoopback(at) && !cfg.AllowRemote) throw new CodeSecException($"Ghost text is off: {at} is not on this computer.");
        if (before.TrimJs() == "" || (before.Has(@"[\w$]$") && after.Has(@"^[\w$]"))) return ""; // nothing yet, or inside a word
        cfg = cfg with { Model = cfg.Model.TrimJs() is { Length: > 0 } m ? m : "codeprotection:latest" };
        var model = await Pick(cfg, own.TrimJs(), chatting);
        var slow = !cfg.OpenAi && await IsSlow(cfg, model);
        // Other files only go to a model on this computer.
        List<Nearby> files = [];
        if (!slow && Llm.IsLoopback(at) && IsQwen(model)) { var more = Task.Run(context, stop); if (await Task.WhenAny(more, Task.Delay(400, CancellationToken.None)) == more && more.IsCompletedSuccessfully) files = more.Result; }
        if (stop.IsCancellationRequested) return "";
        var parts = Split(before, after, slow);
        // Next to another model a smaller memory is enough. The chat model keeps its own, or it would be loaded again each time.
        var body = Request(cfg.OpenAi, model, parts, file, files, after.Split('\n')[0].TrimJs() != "" ? 48 : 160, model == cfg.Model ? 0 : 8192);
        try
        {
            using var r = await Llm.Http.SendAsync(new(HttpMethod.Post, cfg.OpenAi ? $"{at}/completions" : $"{at}/api/generate") { Content = JsonContent.Create(body) }, HttpCompletionOption.ResponseHeadersRead, stop);
            if (!r.IsSuccessStatusCode)
            {
                var said = await r.Content.ReadAsStringAsync(stop);
                throw new CodeSecException((int)r.StatusCode == 404 ? $"No ghost text: the model {model} is not installed." : said.Has("insert|suffix", "i") ? $"No ghost text: {model} cannot fill in text. Choose the CodeSec model in the settings." : $"No ghost text: the model answered with an error ({(int)r.StatusCode}).");
            }
            var text = cfg.OpenAi ? (string?)(await r.Content.ReadFromJsonAsync<JsonNode>(stop))?["choices"]?[0]?["text"] ?? "" : await Read(r, before, after, parts.Space, stop);
            return Clean(text, before, after, parts.Space);
        }
        catch (Exception e) when (stop.IsCancellationRequested && e is not CodeSecException) { return ""; }
        catch (Exception e) when (e is HttpRequestException or IOException or JsonException) { throw new CodeSecException($"No ghost text: the on-device model at {at} does not answer. {(cfg.OpenAi ? "" : "Start Ollama to use it.")}".Trim()); }
    }

    /// <summary>Reads the answer as it is written, and hangs up as soon as there is enough of it.</summary>
    private static async Task<string> Read(HttpResponseMessage r, string before, string after, string space, CancellationToken stop)
    {
        using var from = new StreamReader(await r.Content.ReadAsStreamAsync(stop));
        var text = "";
        long since = 0;
        while (await from.ReadLineAsync(stop) is { } line)
        {
            if (line == "") continue;
            var part = JsonNode.Parse(line)!;
            if ((string?)part["error"] is { } error) throw new CodeSecException($"No ghost text: {error}");
            text += (string?)part["response"] ?? "";
            if (since == 0) since = Environment.TickCount64;
            if (Environment.TickCount64 - since > Enough && text.TrimJs().Contains('\n')) return text[..text.LastIndexOf('\n')];
            if (Finished(text, before, after, space)) return text;
        }
        return text;
    }
}
