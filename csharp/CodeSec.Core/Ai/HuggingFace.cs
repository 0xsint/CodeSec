using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Ai;

/// <summary>
/// Hugging Face with the user's access token. Ollama downloads public models from there itself, but cannot use a token. So for a model
/// that is private, or whose terms the user had to accept, the file is downloaded here, checked, and handed to Ollama.
/// </summary>
/// <param name="token">The user's token, or null. It is sent to huggingface.co and its dataset viewer only: a redirect to its file servers goes without it.</param>
public sealed class HuggingFace(string? token)
{
    /// <summary>Another address only for the tests.</summary>
    public static string Site { get; set; } = "https://huggingface.co";
    private static readonly HttpClient Http = new(new SocketsHttpHandler { AutomaticDecompression = DecompressionMethods.All, ConnectTimeout = TimeSpan.FromSeconds(15) }) { Timeout = Timeout.InfiniteTimeSpan };

    private async Task<HttpResponseMessage> Send(string path, CancellationToken stop, long from = 0, string? site = null)
    {
        var ask = new HttpRequestMessage(HttpMethod.Get, $"{site ?? Site}/{path}");
        if (token is not null) ask.Headers.Authorization = new("Bearer", token);
        if (from > 0) ask.Headers.Range = new RangeHeaderValue(from, null);
        return await Http.SendAsync(ask, HttpCompletionOption.ResponseHeadersRead, stop);
    }
    public async Task<(HttpStatusCode Code, JsonNode? Body)> Get(string path, CancellationToken stop = default, string? site = null, int seconds = 15)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(stop);
        limit.CancelAfter(seconds * 1000);
        try
        {
            using var r = await Send(path, limit.Token, 0, site);
            return (r.StatusCode, r.IsSuccessStatusCode ? await r.Content.ReadFromJsonAsync<JsonNode>(limit.Token) : null);
        }
        catch (Exception e) when (e is HttpRequestException or JsonException or IOException || (e is OperationCanceledException && !stop.IsCancellationRequested)) { throw new CodeSecException("Hugging Face could not be reached. Is this computer online?"); }
    }

    /// <summary>Whose token it is. Throws if Hugging Face does not accept it.</summary>
    public async Task<string> Who()
    {
        var (code, body) = await Get("api/whoami-v2");
        if (code is HttpStatusCode.Unauthorized or HttpStatusCode.Forbidden) throw new CodeSecException("Hugging Face does not accept this token. Make one with the right to read, under Settings, Access Tokens, on huggingface.co.");
        return (string?)body?["name"] ?? throw new CodeSecException($"Hugging Face could not check the token (HTTP {(int)code}). Try again later.");
    }

    private static bool Yes(JsonNode? n) => n is not null && n.GetValueKind() != JsonValueKind.False; // gated is false, "auto" or "manual"
    /// <summary>Whether a model needs the token, so that Ollama cannot download it.</summary>
    public async Task<bool> NeedsToken(string model, CancellationToken stop)
    {
        var (code, body) = await Get($"api/models/{Split(model).Repo}", stop);
        return code == HttpStatusCode.OK && (Yes(body!["private"]) || Yes(body["gated"]));
    }

    /// <summary>The parts of hf.co/user/model:tag.</summary>
    private static (string Repo, string Tag) Split(string model) { var p = model["hf.co/".Length..].Split(':'); return (p[0], p.ElementAtOrDefault(1) ?? ""); }

    public sealed record ModelFile(string Path, long Size, string Sha256);
    /// <summary>The file that is meant: the one named, else the one in the size named, else in Q4_K_M, which Ollama takes as well, else the first.</summary>
    public static ModelFile Choose(JsonNode? list, string tag, string model)
    {
        var files = (list as JsonArray ?? []).OfType<JsonObject>()
            .Select(f => new ModelFile((string?)f["path"] ?? "", (long?)f["size"] ?? 0, (string?)f["lfs"]?["oid"] ?? ""))
            .Where(f => f.Path.EndsWith(".gguf", StringComparison.OrdinalIgnoreCase) && !f.Path.Contains("mmproj", StringComparison.OrdinalIgnoreCase) && f.Sha256.Has("^[0-9a-f]{64}$")).ToList();
        if (files.Count == 0) throw new CodeSecException("Ollama can only run models in the GGUF format, and this one has no such files. Look on Hugging Face for a version with GGUF in its name.");
        ModelFile? Sized(string size) => files.Find(f => Files.BaseName(f.Path).Has($@"(?:^|[-._]){System.Text.RegularExpressions.Regex.Escape(size)}(?:-\d+-of-\d+)?\.gguf$", "i"));
        var one = tag == "" || tag == "latest" ? Sized("Q4_K_M") ?? files[0] : files.Find(f => Files.BaseName(f.Path).Equals(tag, StringComparison.OrdinalIgnoreCase)) ?? Sized(tag)
            ?? throw new CodeSecException($"{model} does not come in that size. Leave out what follows the colon, or copy the size from the model's page.");
        return one.Path.Has(@"-\d+-of-\d+\.gguf$", "i") ? throw new CodeSecException("This model is split into several files, which cannot be put together here. Choose a smaller size of it.") : one;
    }

    /// <summary>Downloads the file of a model into a folder, going on where an earlier try stopped, and checks it. Returns where it is.</summary>
    public async Task<(string File, string Sha256)> Download(string model, string folder, Action<string, int?> report, CancellationToken stop)
    {
        var (repo, tag) = Split(model);
        var (code, list) = await Get($"api/models/{repo}/tree/main?recursive=true", stop);
        Check(code, model);
        var f = Choose(list, tag, model);
        Directory.CreateDirectory(folder);
        var file = Path.Combine(folder, $"{f.Sha256}.part");
        var have = File.Exists(file) ? new FileInfo(file).Length : 0;
        if (have > f.Size) { File.Delete(file); have = 0; }
        // Ollama keeps a copy of its own while this one is still there.
        if (new DriveInfo(Path.GetFullPath(folder)).AvailableFreeSpace is var free && free < f.Size * 2 - have) throw new CodeSecException(FormattableString.Invariant($"There is too little room on the disk: this needs {(f.Size * 2 - have) / 1e9:0.0} GB for a moment, half of it to stay, and {free / 1e9:0.0} GB are free."));
        try
        {
            if (have < f.Size)
            {
                using var r = await Send($"{repo}/resolve/main/{string.Join('/', f.Path.Split('/').Select(Uri.EscapeDataString))}", stop, have);
                Check(r.StatusCode, model);
                if (r.StatusCode != HttpStatusCode.PartialContent) have = 0; // it sends all of it
                await using var to = new FileStream(file, have > 0 ? FileMode.Append : FileMode.Create, FileAccess.Write);
                await using var from = await r.Content.ReadAsStreamAsync(stop);
                var part = new byte[1 << 20];
                var last = -1;
                for (int n; ;)
                {
                    // A connection that is silent for a minute is dead.
                    using var silent = CancellationTokenSource.CreateLinkedTokenSource(stop);
                    silent.CancelAfter(60_000);
                    try { n = await from.ReadAsync(part, silent.Token); } catch (OperationCanceledException) when (!stop.IsCancellationRequested) { throw new IOException(); }
                    if (n == 0) break;
                    await to.WriteAsync(part.AsMemory(0, n), stop);
                    have += n;
                    if (have > f.Size) throw new IOException();
                    if ((int)(have * 1000 / f.Size) is var now && now != last) report(FormattableString.Invariant($"downloading: {have / 1e9:0.0} of {f.Size / 1e9:0.0} GB ({now / 10}%)"), (last = now) / 10);
                }
            }
        }
        catch (Exception e) when (e is HttpRequestException or IOException && !stop.IsCancellationRequested) { throw new CodeSecException("The download from Hugging Face was interrupted. Try again; what was downloaded is kept."); }
        if (have < f.Size) throw new CodeSecException("The download from Hugging Face was interrupted. Try again; what was downloaded is kept.");
        report("checking the file…", null);
        await using (var made = File.OpenRead(file))
            if (Convert.ToHexStringLower(await SHA256.HashDataAsync(made, stop)) == f.Sha256) return (file, f.Sha256);
        File.Delete(file);
        throw new CodeSecException("The file from Hugging Face did not arrive as it is there, so it was thrown away. Try again.");
    }

    private void Check(HttpStatusCode code, string model)
    {
        if ((int)code is >= 200 and < 300) return;
        throw new CodeSecException(code switch
        {
            HttpStatusCode.Forbidden => $"Your token may not download {model}. Accept the model's terms on its page on huggingface.co first, and see that the token may read such models.",
            HttpStatusCode.Unauthorized or HttpStatusCode.NotFound => $"{model} was not found on Hugging Face, or your token may not see it.",
            _ => $"Hugging Face did not send the model (HTTP {(int)code}). Try again later.",
        });
    }
}
