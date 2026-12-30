using System.IO.Compression;
using System.Net;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Ai;

/// <summary>One dataset that can be downloaded. Popular and Size are ready to be shown; "" if the site does not say.</summary>
public sealed record FoundDataset(string Name, string About, string Popular, string Size, string License, bool Gated);

/// <summary>
/// Datasets as training data for Vix and the chat, from Hugging Face ("owner/name"), GitHub ("github:owner/name") and Kaggle ("kaggle:owner/name").
/// Rows of Hugging Face come through its dataset viewer, which gives the same JSON for any file format. From the others one file is downloaded and
/// read as text. Nothing of a dataset is ever run. Each import is one .jsonl file in Training.Downloaded.
/// </summary>
public sealed class Datasets(string? token)
{
    private static string viewer = "https://datasets-server.huggingface.co", github = "https://api.github.com", raw = "https://raw.githubusercontent.com", kaggle = "https://www.kaggle.com/api/v1";
    /// <summary>One address in place of all the sites.</summary>
    public static void UseForTests(string at) { viewer = at; github = $"{at}/github"; raw = $"{at}/raw"; kaggle = $"{at}/kaggle"; }

    private const int PageRows = 100, Most = 5000; // the viewer gives no more than 100 rows at a time
    private const int MaxFile = 60_000_000;
    private static readonly string[] Types = [".jsonl", ".ndjson", ".json", ".csv"];
    private static readonly string[] Ask = ["prompt", "instruction", "question", "problem", "query", "user", "task", "intent", "nl", "docstring", "title", "text", "input"];
    private static readonly string[] Answer = ["response", "completion", "output", "answer", "solution", "canonical_solution", "assistant", "code", "snippet", "answers", "solutions", "chosen", "target"];
    private static readonly JsonSerializerOptions Plain = new() { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private static readonly HttpClient Http = Client();
    private readonly HuggingFace site = new(token);

    private static HttpClient Client()
    {
        var c = new HttpClient(new SocketsHttpHandler { AutomaticDecompression = DecompressionMethods.All, ConnectTimeout = TimeSpan.FromSeconds(15) }) { Timeout = Timeout.InfiniteTimeSpan };
        c.DefaultRequestHeaders.UserAgent.ParseAdd("CodeSec"); // GitHub answers nobody without a name
        return c;
    }

    /* ---- names ---- */

    private static bool IsName(string s) => s.Has(@"^[\w-][\w.-]*(?:\/[\w-][\w.-]*)?$");
    private static (string Site, string Id) Split(string name) => name.IndexOf(':') is > 0 and var at ? (name[..at], name[(at + 1)..]) : ("hf", name);
    /// <summary>The name in what was typed: a name, or a link to its page.</summary>
    public static string Named(string typed)
    {
        typed = typed.TrimJs();
        string? Link(string page) => JsRegex.Get($@"^(?:https?:\/\/)?(?:www\.)?{page}\/([^\/?#\s]+(?:\/[^\/?#\s]+)?)[^\s]*$", "i").Match(typed) is { Success: true } m ? m.Groups[1].Value : null;
        var name = Link(@"(?:huggingface|hf)\.co\/datasets") ?? (Link(@"github\.com") is { } g ? $"github:{JsRegex.Get(@"\.git$").Replace(g, "")}" : Link(@"kaggle\.com\/datasets") is { } k ? $"kaggle:{k}" : typed);
        var (from, id) = Split(name);
        return IsName(id) && (from == "hf" || (from is "github" or "kaggle" && id.Contains('/'))) ? name
            : throw new CodeSecException("That is not a dataset on Hugging Face, GitHub or Kaggle. Give its name, such as sahil2801/CodeAlpaca-20k, or the link of its page.");
    }
    public static string PageOf(string name) => Split(name) switch
    {
        ("github", var id) => $"https://github.com/{id}",
        ("kaggle", var id) => $"https://www.kaggle.com/datasets/{id}",
        (_, var id) => $"https://huggingface.co/datasets/{id}",
    };
    private static string SiteName(string name) => Split(name).Site switch { "github" => "GitHub", "kaggle" => "Kaggle", _ => "Hugging Face" };

    /* ---- searching the sites ---- */

    public async Task<List<FoundDataset>> Find(string where, string query, CancellationToken stop = default)
    {
        query = query.TrimJs().Slice(0, 100);
        var q = Uri.EscapeDataString(query);
        static string Tidy(JsonNode? n) => JsRegex.Get(@"\s+").Replace(Str(n), " ").TrimJs().Slice(0, 200);
        static string Many(JsonNode? n, string of) => FormattableString.Invariant($"{(long?)n ?? 0:#,0} {of}");
        if (where == "github")
        {
            var ask = Uri.EscapeDataString(query == "" ? "topic:dataset" : query.Contains("dataset", StringComparison.OrdinalIgnoreCase) ? query : $"{query} dataset");
            var body = await Json($"{github}/search/repositories?q={ask}{(query == "" ? "&sort=stars" : "")}&per_page=25", "github:", stop);
            return [.. (body?["items"] as JsonArray ?? []).OfType<JsonObject>().Where(r => IsName(Str(r["full_name"]))).Select(r =>
                new FoundDataset($"github:{Str(r["full_name"])}", Tidy(r["description"]), Many(r["stargazers_count"], "stars"), Bytes(((long?)r["size"] ?? 0) * 1024), Str(r["license"]?["spdx_id"]) is var l && l != "NOASSERTION" ? l : "", false))];
        }
        if (where == "kaggle")
        {
            var list = await Json($"{kaggle}/datasets/list?search={q}&page=1", "kaggle:", stop);
            return [.. (list as JsonArray ?? []).OfType<JsonObject>().Where(d => IsName(Str(d["ref"]))).Select(d =>
                new FoundDataset($"kaggle:{Str(d["ref"])}", $"{Tidy(d["title"])}: {Tidy(d["subtitle"])}".Trim(' ', ':'), Many(d["downloadCount"], "downloads"), Bytes((long?)d["totalBytes"] ?? 0), Str(d["licenseName"]), false))];
        }
        if (where != "hf") throw new CodeSecException("Datasets come from Hugging Face, GitHub or Kaggle.");
        var (code, found) = await site.Get($"api/datasets?filter=modality:text&search={q}&sort={(q == "" ? "trendingScore" : "downloads")}&limit=25&expand[]=downloads&expand[]=description&expand[]=gated&expand[]=private&expand[]=tags", stop);
        if (found is not JsonArray all) throw new CodeSecException(code == HttpStatusCode.Unauthorized ? "Hugging Face does not accept your token any more. Remove it, or give a new one." : $"Hugging Face did not answer the search (HTTP {(int)code}). You can still type the name of a dataset, or paste its link.");
        static string Tag(JsonObject d, string kind) => (d["tags"] as JsonArray ?? []).Select(Str).FirstOrDefault(t => t.StartsWith(kind, StringComparison.Ordinal))?[kind.Length..] ?? "";
        return [.. all.OfType<JsonObject>().Where(d => IsName(Str(d["id"]))).Select(d => new FoundDataset(Str(d["id"]), Tidy(d["description"]), Many(d["downloads"], "downloads"),
            Tag(d, "size_categories:") is { Length: > 0 } size ? $"{size.Replace("<n<", "–").Replace("n<", "under ").Replace("n>", "over ")} rows" : "", Tag(d, "license:"),
            new[] { d["gated"], d["private"] }.Any(g => g is not null && g.GetValueKind() != JsonValueKind.False)))];
    }

    private static string Bytes(long n) => n <= 0 ? "" : n < 1_000_000 ? FormattableString.Invariant($"{Math.Max(1, n / 1000)} KB") : FormattableString.Invariant($"{n / 1e6:0.0} MB");

    /// <summary>An answer of GitHub or Kaggle. Neither gets the user's token.</summary>
    private static async Task<JsonNode?> Json(string url, string name, CancellationToken stop)
    {
        var bytes = await Fetch(url, name, 20_000_000, null, stop);
        try { return JsonNode.Parse(bytes); } catch (JsonException) { throw new CodeSecException($"{SiteName(name)} did not answer as expected. Try again later."); }
    }

    private static async Task<byte[]> Fetch(string url, string name, int most, Action<int>? report, CancellationToken stop)
    {
        try
        {
            using var silent = CancellationTokenSource.CreateLinkedTokenSource(stop);
            silent.CancelAfter(60_000);
            using var r = await Http.GetAsync(url, HttpCompletionOption.ResponseHeadersRead, silent.Token);
            if (!r.IsSuccessStatusCode)
                throw new CodeSecException(r.StatusCode switch
                {
                    HttpStatusCode.TooManyRequests => $"{SiteName(name)} gets too many requests from here. Wait a few minutes, then try again.",
                    HttpStatusCode.Forbidden when Split(name).Site == "github" => "GitHub allows only a few searches in a short time without an account. Wait a few minutes, then try again.",
                    HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized or HttpStatusCode.NotFound => $"{(Split(name).Id == "" ? "That" : name)} was not found on {SiteName(name)}, or is not public.",
                    _ => $"{SiteName(name)} did not answer (HTTP {(int)r.StatusCode}). Try again later.",
                });
            var size = r.Content.Headers.ContentLength ?? 0;
            if (size > most) throw TooBig();
            await using var from = await r.Content.ReadAsStreamAsync(silent.Token);
            return await Whole(from, most, n => { silent.CancelAfter(60_000); if (size > 0) report?.Invoke((int)Math.Min(100, n * 100L / size)); }, silent.Token);
        }
        catch (Exception e) when (e is HttpRequestException or IOException || (e is OperationCanceledException && !stop.IsCancellationRequested)) { throw new CodeSecException($"{SiteName(name)} could not be reached, or the download was interrupted. Try again."); }
    }
    private static CodeSecException TooBig() => new($"That file is larger than {MaxFile / 1_000_000} MB, which is too big to import. Choose a smaller one.");
    private static async Task<byte[]> Whole(Stream from, int most, Action<int>? report, CancellationToken stop)
    {
        using var to = new MemoryStream();
        var part = new byte[1 << 16];
        for (int n; (n = await from.ReadAsync(part, stop)) > 0;)
        {
            to.Write(part, 0, n);
            if (to.Length > most) throw TooBig(); // also what a small .zip turns into
            report?.Invoke((int)to.Length);
        }
        return to.ToArray();
    }

    /* ---- the parts of one, and their rows ---- */

    /// <summary>Name: "default / train" on Hugging Face, else the path of a file.</summary>
    public sealed record Part(string Name, string Size);
    public async Task<List<Part>> Parts(string name, CancellationToken stop = default)
    {
        var (from, id) = Split(name);
        if (from == "hf") return [.. ((await Read($"splits?dataset={Uri.EscapeDataString(id)}", name, stop))["splits"] as JsonArray ?? []).OfType<JsonObject>().Select(s => new Part($"{Str(s["config"])} / {Str(s["split"])}", ""))];
        var files = from == "github"
            ? ((await Json($"{github}/repos/{id}/git/trees/HEAD?recursive=1", name, stop))?["tree"] as JsonArray ?? []).OfType<JsonObject>().Where(f => Str(f["type"]) == "blob").Select(f => (Path: Str(f["path"]), Size: (long?)f["size"] ?? 0))
            : ((await Json($"{kaggle}/datasets/list/{id}", name, stop))?["datasetFiles"] as JsonArray ?? []).OfType<JsonObject>().Select(f => (Path: Str(f["name"]), Size: (long?)f["totalBytes"] ?? 0));
        var good = files.Where(f => Types.Contains(Files.Extension(f.Path).ToLowerInvariant()) && !f.Path.Has(@"(?:^|\/)(?:\.|node_modules\/|(?:package(?:-lock)?|tsconfig[\w.-]*|composer|manifest|[\w.-]*config)\.json$)", "i")).ToList();
        if (good.Count == 0) throw new CodeSecException($"{name} has no files that can be imported. They have to be .jsonl, .json or .csv.");
        if (good.TrueForAll(f => f.Size > MaxFile)) throw TooBig();
        return [.. good.Where(f => f.Size <= MaxFile).OrderByDescending(f => f.Size).Take(200).Select(f => new Part(f.Path, Bytes(f.Size)))];
    }

    private async Task<JsonNode> Read(string path, string name, CancellationToken stop)
    {
        for (var i = 0; ; i++)
        {
            var (code, body) = await site.Get(path, stop, viewer, 60);
            if (body is not null) return body;
            if (i < 3 && (code == HttpStatusCode.TooManyRequests || (int)code is 500 or 502 or 503 or 504)) { await Task.Delay(TimeSpan.FromSeconds(2 << i), stop); continue; }
            throw new CodeSecException(code switch
            {
                HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden or HttpStatusCode.NotFound => $"{name} was not found, or needs your permission: accept its terms on its page on huggingface.co, and save your token under \"find more\" in Vix's tab.",
                HttpStatusCode.TooManyRequests => "Hugging Face gets too many requests from here. Wait a few minutes, then try again.",
                _ when path.StartsWith("search", StringComparison.Ordinal) => $"Hugging Face cannot search inside {name} (HTTP {(int)code}). You can still look at its rows, or import it.",
                _ => $"Hugging Face cannot show the rows of {name} (HTTP {(int)code}), so it cannot be imported. Try another dataset.",
            });
        }
    }

    private sealed record Row(JsonObject Data, bool Cut);
    /// <summary>Total: -1 if it is not known.</summary>
    private delegate Task<(List<Row> Rows, long Total)> Reader(long offset);

    // The file that was read last: who looks into one often imports it next. It goes when the memory is needed.
    private static (string Key, WeakReference<List<JsonObject>> Rows) last = ("", new([]));

    /// <summary>Reads the rows of a part, or only those in which a text is found.</summary>
    private async Task<Reader> Open(string name, string part, string query, Action<int>? report, CancellationToken stop)
    {
        var (from, id) = Split(name);
        query = query.TrimJs().Slice(0, 200);
        if (from == "hf")
        {
            var at = part.Split(" / ");
            var about = $"dataset={Uri.EscapeDataString(id)}&config={Uri.EscapeDataString(at[0])}&split={Uri.EscapeDataString(at[^1])}&length={PageRows}";
            var path = query == "" ? $"rows?{about}" : $"search?{about}&query={Uri.EscapeDataString(query)}";
            return async offset =>
            {
                var page = await Read($"{path}&offset={offset}", name, stop);
                return ([.. (page["rows"] as JsonArray ?? []).OfType<JsonObject>().Where(r => r["row"] is JsonObject).Select(r => new Row((JsonObject)r["row"]!, r["truncated_cells"] is JsonArray { Count: > 0 }))], (long?)page["num_rows_total"] ?? -1);
            };
        }
        var key = $"{name}\n{part}";
        if (last.Key != key || !last.Rows.TryGetTarget(out var rows))
        {
            var path = string.Join('/', part.Split('/').Select(Uri.EscapeDataString));
            var bytes = await Fetch(from == "github" ? $"{raw}/{id}/HEAD/{path}" : $"{kaggle}/datasets/download/{id}/{path}", name, MaxFile, report, stop);
            rows = await Task.Run(() => RowsOf(part, bytes, stop), stop);
            last = (key, new(rows));
        }
        var all = query == "" ? rows : await Task.Run(() => Matching(rows, query), stop);
        return offset => Task.FromResult<(List<Row>, long)>(([.. all.Skip((int)offset).Take(PageRows).Select(r => new Row(r, false))], all.Count));
    }

    private static List<JsonObject> Matching(List<JsonObject> rows, string query)
    {
        var words = query.Split((char[]?)null, StringSplitOptions.RemoveEmptyEntries);
        return [.. rows.Where(r => string.Join('\n', r.Select(c => Str(c.Value) is { Length: > 0 } s ? s : c.Value?.ToJsonString(Plain))) is var text && words.All(w => text.Contains(w, StringComparison.OrdinalIgnoreCase)))];
    }

    /// <summary>The rows in a file, which Kaggle packs as a .zip.</summary>
    private static async Task<List<JsonObject>> RowsOf(string file, byte[] bytes, CancellationToken stop)
    {
        try
        {
            if (bytes.AsSpan().StartsWith("PK\u0003\u0004"u8))
            {
                using var zip = new ZipArchive(new MemoryStream(bytes));
                var entry = zip.Entries.FirstOrDefault(e => Types.Contains(Files.Extension(e.Name).ToLowerInvariant())) ?? throw new CodeSecException($"{file} has nothing in it that can be read.");
                await using var from = await entry.OpenAsync(stop);
                bytes = await Whole(from, MaxFile, null, stop);
            }
            var text = Encoding.UTF8.GetString(bytes);
            if (text.StartsWith("version https://git-lfs", StringComparison.Ordinal)) throw new CodeSecException($"{file} is kept outside of GitHub's normal files (Git LFS), so it cannot be imported from there.");
            List<JsonNode?> records;
            // Some name every file .json, also those with one record a line.
            try { records = Training.Parse(file, text); } catch (FormatException) when (Files.Extension(file).Equals(".json", StringComparison.OrdinalIgnoreCase)) { records = Training.Parse("x.jsonl", text); }
            // {"data": [...]}: the longest list in it.
            if (records is [JsonObject one] && one.Select(p => p.Value).OfType<JsonArray>().MaxBy(a => a.Count) is { Count: > 1 } list && one["messages"] is null && one["conversations"] is null) records = [.. list];
            return [.. records.Select(r => r as JsonObject ?? (Str(r) is { Length: > 0 } s ? new JsonObject { ["text"] = s } : null)).OfType<JsonObject>()];
        }
        catch (Exception e) when (e is FormatException or InvalidDataException) { throw new CodeSecException($"{file} cannot be read: {e.Message}"); }
    }

    /* ---- looking and importing ---- */

    /// <summary>One row as it is shown. Note: why Vix could not use it, or "".</summary>
    public sealed record Shown(string Ask, string Answer, string Note);
    public sealed record Look(long Total, List<Shown> Rows);
    private const int ShownRows = 20;
    private static Shown Show(Row row)
    {
        var e = ToEntry(row.Data);
        return e is null ? new("", row.Data.ToJsonString(Plain).Slice(0, 600), "no question or answer found in it")
            : new(e.Ask.Slice(0, 600), e.Answer.Slice(0, 1200), row.Cut || Training.Show(e).Length > Training.VixRoom ? "too long for Vix" : "");
    }

    /// <summary>The first rows of a part, or the first in which a text is found.</summary>
    public async Task<Look> LookInside(string name, string part, string query, Action<int>? report, CancellationToken stop)
    {
        var (rows, total) = await (await Open(name, part, query, report, stop))(0);
        return new(total, [.. rows.Take(ShownRows).Select(Show)]);
    }
    /// <summary>The same for one that was imported.</summary>
    public static Look LookInside(string file, string query)
    {
        var rows = Training.Parse(file, File.ReadAllText(Imported(file))).OfType<JsonObject>().ToList();
        if (query.TrimJs() != "") rows = Matching(rows, query);
        return new(rows.Count, [.. rows.Take(ShownRows).Select(r => Show(new(r, false)))]);
    }

    public sealed record Result(string File, int Added, int TooLong, int Unusable);
    /// <summary>Downloads up to that many rows and saves those that Vix can use: spread over the whole part, or with a query the best matches.</summary>
    public async Task<Result> Import(string name, string part, int rows, string query, Action<int> report, CancellationToken stop)
    {
        rows = Math.Clamp(rows, PageRows, Most);
        query = query.TrimJs();
        var files = Split(name).Site != "hf"; // then the download is what takes time, not the rows
        var read = await Open(name, part, query, files ? report : null, stop);
        var (lines, tooLong, unusable, columns) = (new HashSet<string>(), 0, 0, "");
        var (pages, step) = ((rows + PageRows - 1) / PageRows, (long)PageRows);
        for (var i = 0; i < pages; i++)
        {
            var (got, total) = await read(i * step);
            if (i == 0 && total >= 0)
            {
                if (total <= (long)pages * PageRows) pages = (int)((total + PageRows - 1) / PageRows);
                else if (query == "") step = total / pages;
            }
            if (got.Count == 0) break;
            foreach (var row in got)
            {
                if (columns == "") columns = string.Join(", ", row.Data.Select(c => c.Key).Take(12));
                if (row.Cut) tooLong++; // the viewer left out the rest of it
                else if (ToEntry(row.Data) is not { } e) unusable++;
                else if (Training.Show(e).Length > Training.VixRoom) tooLong++;
                else lines.Add((e.Ask == "" ? new JsonObject { ["text"] = e.Answer } : new JsonObject { ["prompt"] = e.Ask, ["response"] = e.Answer, ["language"] = e.Lang }).ToJsonString());
            }
            if (!files) report((i + 1) * 100 / Math.Max(pages, i + 1));
        }
        if (lines.Count == 0) throw new CodeSecException(columns == "" ? query == "" ? $"{name} has no rows in this part." : $"Nothing in {name} matches \"{query}\"." : tooLong > unusable ? $"Every entry of {name} that was read is too long for Vix, so nothing was imported." : $"CodeSec found no questions, answers or texts in {name}. Its columns are: {columns}.");
        static string Safe(string s) => JsRegex.Get(@"[^\w.-]+").Replace(s, "_") is var safe && safe.Length > 60 ? safe[^60..] : safe;
        var file = $"{name.Replace(":", "--").Replace("/", "--")}--{string.Join("--", part.Split(" / ").Select(Safe))}{(query == "" ? "" : $"--only {Safe(query)}")}.jsonl";
        stop.ThrowIfCancellationRequested();
        ProjectFiles.Replace(Path.Combine(Training.Downloaded, file), string.Join('\n', lines) + "\n");
        return new(file, lines.Count, tooLong, unusable);
    }

    /// <summary>The path of one that was imported, by its exact name in the list.</summary>
    private static string Imported(string file) => (Directory.Exists(Training.Downloaded) ? Directory.EnumerateFiles(Training.Downloaded, "*.jsonl").FirstOrDefault(f => Path.GetFileName(f) == file) : null) ?? throw new CodeSecException("That dataset is not here any more.");
    public static void Remove(string file) => File.Delete(Imported(file));

    private static string Str(JsonNode? n) => n switch
    {
        JsonValue v when v.TryGetValue<string>(out var s) => s.TrimJs(),
        JsonArray { Count: > 0 } a when a[0] is JsonValue => Str(a[0]), // several right answers: the first
        _ => "",
    };

    /// <summary>What a row says, under the many names that datasets have for it; null if nothing is found.</summary>
    public static Training.Entry? ToEntry(JsonObject raw)
    {
        var row = new JsonObject();
        foreach (var (key, value) in raw) row[key.ToLowerInvariant()] = value?.DeepClone();
        var lang = Str(row["language"]) is { Length: > 0 } l ? l : Str(row["lang"]);
        foreach (var key in new[] { "messages", "conversations", "conversation" })
        {
            if (row[key] is not JsonArray talk) continue;
            var said = talk.OfType<JsonObject>().Select(m => (Who: Str(m["role"] ?? m["from"]).ToLowerInvariant(), Text: Str(m["content"] ?? m["value"]))).ToList();
            var at = said.FindIndex(m => m.Who is "assistant" or "gpt" or "model" && m.Text != "");
            if (at < 0) return null;
            var asked = said.Take(at).LastOrDefault(m => m.Who is "user" or "human").Text ?? "";
            return Training.ToEntry(new JsonObject { ["prompt"] = asked, ["response"] = said[at].Text, ["language"] = lang });
        }
        var answer = Answer.FirstOrDefault(n => Str(row[n]) != "");
        var ask = Ask.FirstOrDefault(n => Str(row[n]) != "");
        if (answer is null || ask is null) return Training.ToEntry(row);
        var more = ask is "prompt" or "instruction" or "question" or "problem" ? Str(row["input"]) : ""; // what the instruction is about
        // Some have a prompt with the instruction and input in it already.
        var question = more == "" || Str(row[ask]).Contains(more, StringComparison.Ordinal) ? Str(row[ask]) : $"{Str(row[ask])}\n{more}";
        return Training.ToEntry(new JsonObject { ["prompt"] = question, ["response"] = Str(row[answer]), ["language"] = lang });
    }
}
