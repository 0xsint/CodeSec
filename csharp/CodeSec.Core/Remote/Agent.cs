using System.Collections.Concurrent;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Remote;

/// <summary>
/// CodeSec's backend on a server or in a container. The app (RemoteProject) starts it with `codesec agent` and talks to it over stdin and
/// stdout, one JSON message per line, so it opens no port and ends with the connection. It can do what the user signed in as can.
/// </summary>
public sealed class Agent : IWindow
{
    private readonly ConcurrentDictionary<int, TaskCompletionSource<bool>> asked = new();
    private readonly Lock writing = new();
    private readonly Stream output;
    private readonly TaskCompletionSource ended = new();
    private int nextAsk;

    public string Data { get; }
    public string Home { get; }
    private Agent(Stream output, string home, string data) => (this.output, Home, Data) = (output, home, data);

    private void Tell(object message)
    {
        var line = JsonSerializer.SerializeToUtf8Bytes(message, Report.Line);
        lock (writing)
            try { output.Write([.. line, (byte)'\n']); output.Flush(); } catch (Exception e) when (e is IOException or ObjectDisposedException) { ended.TrySetResult(); }
    }
    public void Send(string channel, object? data) => Tell(new { @event = channel, data });
    public bool Ask(string message, string detail, string yes, string no = "Cancel")
    {
        var (id, done) = (Interlocked.Increment(ref nextAsk), new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously));
        asked[id] = done;
        Tell(new { ask = id, what = "ask", args = new[] { new { type = "warning", message, detail, buttons = new[] { yes, no } } } });
        return Task.WhenAny(done.Task, ended.Task).GetAwaiter().GetResult() == done.Task && done.Task.Result;
    }

    // What only a window has. None of the channels that the app passes on needs it.
    private static CodeSecException Not() => new("This is not possible on a server.");
    public void Trash(string file) => throw Not();
    public Task InstallExtension(string file) => throw Not();
    public void Open(string target) => throw Not();
    public string? PickFolder(string title, string? from = null) => throw Not();
    public string? PickFile(string? from = null) => throw Not();
    public string? PickSave(string suggested) => throw Not();
    public ISecondWindow OpenRemote(Func<string, JsonArray, Task<object?>> answer, Action closed) => throw Not();
    public void Attention() { }
    public void Title(string text) { }
    public void Links(string scheme, bool on) { }
    public void Colours() { }

    /// <summary>Runs until the connection ends.</summary>
    /// <param name="home">The folder with the pages of a share.</param>
    public static async Task Serve(Stream input, Stream output, string home)
    {
        var data = Path.Combine(home, "data");
        Directory.CreateDirectory(data);
        var agent = new Agent(output, home, data);
        var settings = new Settings(data);
        Backend? backend = null;
        async Task Handle(JsonNode m)
        {
            if (m["start"] is { } start)
            {
                settings.Use(start["settings"] as JsonObject ?? []);
                backend = new Backend(agent, settings, null, true);
                if ((string?)start["root"] is { Length: > 0 } root) backend.OpenPath(root);
            }
            else if (m["settings"] is JsonObject next) { settings.Use(next); backend?.SettingsUsed(); }
            else if (m["answer"] is { } answer) { if (agent.asked.TryRemove((int)answer, out var done)) done.TrySetResult((bool?)m["value"] ?? false); }
            else if (backend is not null)
            {
                var id = m["id"]!.DeepClone();
                try { agent.Tell(new { id, value = await backend.InvokeHere((string)m["call"]!, [.. m["args"]!.AsArray().Select(a => a?.DeepClone())]) }); }
                catch (Exception e) { agent.Tell(new { id, error = (e is AggregateException { InnerException: { } inner } ? inner : e).Message }); }
            }
        }
        agent.Tell(new { ready = "codesec-agent" });
        var reading = Task.Run(async () =>
        {
            var from = new StreamReader(input, new UTF8Encoding(false));
            while (await from.ReadLineAsync() is { } line)
            {
                if (line == "") continue;
                var m = JsonNode.Parse(line)!;
                // Those that change what the rest works with go in turn.
                if (m["start"] is not null || m["settings"] is not null || m["answer"] is not null) await Handle(m);
                else _ = Task.Run(() => Handle(m));
            }
        });
        await Task.WhenAny(reading, agent.ended.Task);
        agent.ended.TrySetResult();
        backend?.Dispose();
    }
}
