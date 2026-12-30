using System.Diagnostics;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Project;

namespace CodeSec.Core.Ai;

/// <summary>
/// Small models inside OpenMythos, run by Python (server/mythos/server.py), which gets and gives one JSON object per line.
/// It is started when it is first needed, and downloads a model the first time that is used.
/// </summary>
public sealed class Mythos(string script)
{
    private const string Prefix = "mythos:";
    private static readonly string[] Known = ["mythos:smollm2-360m", "mythos:smollm2-1.7b"];
    private static readonly TimeSpan Idle = TimeSpan.FromMinutes(10); // then the memory is given back
    private readonly SemaphoreSlim one = new(1);
    private Process? process;
    private string? loaded;
    private string log = "";
    private CancellationTokenSource idle = new();
    private Task<bool>? usable;

    public static bool Is(string model) => Known.Contains(model);
    /// <summary>Too large to share an 8 GB graphics card with CodeSec's own model.</summary>
    public static bool IsLarge(string model) => model == Known[1];
    /// <summary>The last of what Python wrote about itself.</summary>
    public string Said => log;
    public bool Active => process is not null;
    private static string Python => Environment.GetEnvironmentVariable("OPENMYTHOS_PYTHON") is { Length: > 0 } own ? own : OperatingSystem.IsWindows() ? "python" : "python3";

    /// <summary>The models, if this computer's Python has what they need.</summary>
    public async Task<string[]> Models()
    {
        async Task<bool> Look()
        {
            var child = Running.Start(Python, ["-c", "import importlib.util as u,sys;sys.exit(any(u.find_spec(n) is None for n in ['open_mythos','torch','transformers','safetensors','huggingface_hub']))"]);
            if (await Task.WhenAny(child.Done, Task.Delay(10000)) != child.Done) { child.Stop(); return false; }
            return (await child.Done).Code == 0;
        }
        var look = usable ??= Look();
        if (await look) return Known;
        usable = null; // it may be installed later
        return [];
    }

    private Process Start()
    {
        var info = new ProcessStartInfo(Python, [script]) { CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = new UTF8Encoding(false), StandardErrorEncoding = new UTF8Encoding(false), StandardInputEncoding = new UTF8Encoding(false) };
        foreach (var name in (string[])["PYTHONUTF8", "PYTHONUNBUFFERED", "PYTHONDONTWRITEBYTECODE"]) info.Environment[name] = "1";
        var p = new Process { StartInfo = info };
        log = "";
        p.ErrorDataReceived += (_, e) => { if (e.Data is { } line) log = $"{log}{line}\n".Last(4000); };
        try { p.Start(); } catch (System.ComponentModel.Win32Exception e) { throw new CodeSecException($"Could not start Python ({Python}): {e.Message}. Install it from python.org, or set OPENMYTHOS_PYTHON to its path."); }
        p.BeginErrorReadLine();
        return p;
    }

    /// <summary>Sends one message and reads until its answer is there.</summary>
    private async Task<JsonNode> Request(object message, Action<JsonNode> onEvent, CancellationToken stop)
    {
        var p = process ??= Start();
        try
        {
            await p.StandardInput.WriteLineAsync(JsonSerializer.Serialize(message, JsonSerializerOptions.Web).AsMemory(), stop);
            await p.StandardInput.FlushAsync(stop);
            while (await p.StandardOutput.ReadLineAsync(stop) is { } line)
            {
                JsonNode? e;
                try { e = JsonNode.Parse(line); } catch (JsonException) { continue; }
                if (e is not JsonObject) continue;
                switch ((string?)e["type"])
                {
                    case "ready" or "done": return e;
                    case "error": throw new CodeSecException($"OpenMythos: {(string?)e["message"]}");
                    default: onEvent(e); break;
                }
            }
        }
        catch (IOException) { /* it ended, see below */ }
        await p.WaitForExitAsync(stop); // for all of what it says
        End();
        throw new CodeSecException(JsRegex.Get(@"No module named '([\w.]+)'").Match(log) is { Success: true } m
            ? $"Python is missing the package {m.Groups[1].Value}. Run: pip install open-mythos safetensors huggingface_hub"
            : $"The OpenMythos process stopped. {log.Trim().Split('\n')[^1]}".Trim());
    }

    /// <summary>onProgress gets a state ("downloading", "loading"), or all that is written so far.</summary>
    public async Task<(string Text, bool Cut)> Chat(string model, IReadOnlyList<Turn> messages, int maxTokens, Action<string?, string?> onProgress, CancellationToken stop)
    {
        if (!await one.WaitAsync(0, CancellationToken.None)) throw new CodeSecException("OpenMythos is still answering something else. Wait for it, or stop it.");
        await idle.CancelAsync();
        try
        {
            var name = model[Prefix.Length..];
            if (process is null || loaded != name)
            {
                loaded = null;
                await Request(new { type = "load", model = name }, e => { if ((string?)e["type"] == "status") onProgress((string?)e["state"], null); }, stop);
                loaded = name;
            }
            var system = messages[0].Role == "system" ? messages[0].Content : "";
            var text = new StringBuilder();
            var done = await Request(new { type = "chat", system, messages = system != "" ? messages.Skip(1) : messages, maxTokens, temperature = 0.2 },
                e => { if ((string?)e["type"] == "token") { text.Append((string?)e["text"]); onProgress(null, text.ToString()); } }, stop);
            return text.ToString().Trim() != "" ? (text.ToString(), (bool?)done["truncated"] ?? false) : throw new CodeSecException("OpenMythos returned an empty response.");
        }
        catch (OperationCanceledException) { End(); throw; }
        finally
        {
            one.Release();
            var mine = idle = new();
            _ = Task.Delay(Idle, mine.Token).ContinueWith(_ => Release(), mine.Token, TaskContinuationOptions.OnlyOnRanToCompletion, TaskScheduler.Default);
        }
    }

    private void End()
    {
        var p = process;
        (process, loaded) = (null, null);
        try { p?.Kill(true); } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ }
        p?.Dispose();
    }
    /// <summary>Gives the memory back for another model, unless it is answering.</summary>
    public void Release() { if (one.Wait(0)) try { End(); } finally { one.Release(); } }
    public void Stop() => End();
}
