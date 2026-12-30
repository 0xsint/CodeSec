using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;

namespace CodeSec.Core.Project;

public sealed record Paused(int Line, string CallFrameId, IEnumerable<object> Frames);

/// <summary>Steps through a JavaScript file in Node.js, whose debugger is built in. Lines count from 0.</summary>
public sealed class Debugger
{
    private readonly ConcurrentDictionary<int, TaskCompletionSource<JsonNode?>> waiting = [];
    private readonly ClientWebSocket ws = new();
    private readonly SemaphoreSlim one = new(1);
    private readonly string url;
    private readonly Running child;
    private readonly Action<Paused> onPaused;
    private readonly Action<string> onConsole;
    private List<string> breakpoints = [];
    private int next;
    private volatile bool stopped;

    public static bool Fits(string file) => Files.Extension(file).ToLowerInvariant() is ".js" or ".mjs" or ".cjs";

    private Debugger(string file, Running child, Action<Paused> onPaused, Action<string> onConsole)
    {
        // As Node writes it, or no breakpoint would fit.
        var path = string.Concat(file.Replace(OperatingSystem.IsWindows() ? '\\' : '/', '/').EnumerateRunes().Select(r => r.Value is <= ' ' or > '~' || "\"#<>?`{}%\\^".Contains((char)r.Value) ? Uri.EscapeDataString(r.ToString()) : r.ToString()));
        (url, this.child, this.onPaused, this.onConsole) = ($"file://{(path.StartsWith('/') ? "" : "/")}{path}", child, onPaused, onConsole);
    }

    public static async Task<Debugger> Start(string node, string file, IEnumerable<int> lines, Action<Paused> onPaused, Action<string> onConsole, Action<int?> onExited)
    {
        var up = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        Debugger? me = null;
        var child = Running.Start(node, ["--inspect-brk=0", file], Path.GetDirectoryName(file), (line, stream) =>
        {
            if (stream == "stderr")
            {
                if (JsRegex.Get(@"ws:\/\/[^\s]+").Match(line) is { Success: true } m && up.TrySetResult(m.Value)) return;
                // Node stays for as long as a debugger is connected, also after the program is done, but says so.
                if (line.Contains("Waiting for the debugger to disconnect")) { me?.ws.Abort(); return; }
                if (line.Has(@"^(?:Debugger (?:listening on|attached)|For help, see: https:\/\/nodejs|Waiting for the debugger)")) return;
            }
            if (line != "") onConsole(line);
        });
        if (await Task.WhenAny(up.Task, child.Done, Task.Delay(8000)) != up.Task)
        {
            var ended = child.Done.IsCompleted;
            child.Stop();
            throw new CodeSecException(!ended ? "Timed out waiting for the Node inspector to start." : child.Done.Result is { Code: null } r ? $"Node.js was not found. {r.Stderr}" : $"Node exited (code {child.Done.Result.Code}) before the debugger attached.");
        }
        me = new(file, child, onPaused, onConsole);
        try
        {
            using var limit = new CancellationTokenSource(8000);
            await me.ws.ConnectAsync(new(up.Task.Result), limit.Token);
            _ = Task.Run(me.Listen);
            await me.Send("Runtime.enable");
            await me.Send("Debugger.enable");
            // They must be there before the program is let go, or a fast one would run past them.
            await me.SetBreakpoints(lines);
            _ = child.Done.ContinueWith(d => { if (!me.stopped) onExited(d.Result.Code); }, TaskScheduler.Default);
            await me.Send("Runtime.runIfWaitingForDebugger");
            return me;
        }
        catch (Exception e) when (e is WebSocketException or OperationCanceledException or CodeSecException) { me.Stop(); throw new CodeSecException($"Could not connect to the Node inspector. {e.Message}"); }
    }

    private async Task<JsonNode?> Send(string method, object? args = null)
    {
        var id = Interlocked.Increment(ref next);
        var mine = waiting[id] = new(TaskCreationOptions.RunContinuationsAsynchronously);
        await one.WaitAsync();
        try { await ws.SendAsync(JsonSerializer.SerializeToUtf8Bytes(new { id, method, @params = args ?? new { } }), WebSocketMessageType.Text, true, CancellationToken.None); }
        catch (Exception e) when (e is WebSocketException or InvalidOperationException or ObjectDisposedException) { waiting.TryRemove(id, out _); throw new CodeSecException("debugger is not connected"); }
        finally { one.Release(); }
        return await mine.Task;
    }

    private async Task Listen()
    {
        var entered = false;
        try
        {
            var buffer = new byte[65536];
            using var all = new MemoryStream();
            while (true)
            {
                var r = await ws.ReceiveAsync(buffer, CancellationToken.None);
                if (r.MessageType == WebSocketMessageType.Close) break;
                all.Write(buffer, 0, r.Count);
                if (!r.EndOfMessage) continue;
                var m = JsonNode.Parse(all.ToArray())!;
                all.SetLength(0);
                if (m["id"] is { } id)
                {
                    if (!waiting.TryRemove((int)id, out var w)) continue;
                    if (m["error"] is { } error) w.TrySetException(new CodeSecException(error["message"]?.ToString() ?? "")); else w.TrySetResult(m["result"]);
                    continue;
                }
                switch ((string?)m["method"])
                {
                    case "Debugger.paused":
                        // The first one is at the very first line, so that a debugger can connect. It is none of the user's.
                        if (!entered) { entered = true; _ = Quietly("Debugger.resume"); break; }
                        var frames = m["params"]!["callFrames"]!.AsArray();
                        onPaused(new((int)frames[0]!["location"]!["lineNumber"]!, (string)frames[0]!["callFrameId"]!, [.. frames.Take(20).Select(f => new { name = (string?)f!["functionName"] is { Length: > 0 } n ? n : "(anonymous)", line = (int)f["location"]!["lineNumber"]! })]));
                        break;
                    case "Runtime.exceptionThrown":
                        var d = m["params"]!["exceptionDetails"]!;
                        onConsole($"[uncaught] {d["text"]}: {d["exception"]?["description"]}");
                        break;
                }
            }
        }
        catch (Exception e) when (e is WebSocketException or OperationCanceledException or ObjectDisposedException or IOException or JsonException) { /* disconnected */ }
        ws.Abort();
        foreach (var id in waiting.Keys) if (waiting.TryRemove(id, out var w)) w.TrySetException(new CodeSecException("debugger detached"));
    }
    private async Task<JsonNode?> Quietly(string method, object? args = null) { try { return await Send(method, args); } catch (CodeSecException) { return null; } }

    /// <summary>
    /// They are set by address, so also before the file was read. A line without code is refused, which is fine.
    /// </summary>
    public async Task SetBreakpoints(IEnumerable<int> lines)
    {
        foreach (var breakpointId in breakpoints) await Quietly("Debugger.removeBreakpoint", new { breakpointId });
        var now = new List<string>();
        foreach (var lineNumber in lines) if (await Quietly("Debugger.setBreakpointByUrl", new { lineNumber, url }) is { } r) now.Add((string)r["breakpointId"]!);
        breakpoints = now;
    }
    /// <summary>how: resume, stepOver, stepInto or stepOut.</summary>
    public async Task Go(string how) => await Send($"Debugger.{how}");

    public async Task<string> Evaluate(string expression, string? callFrameId)
    {
        try
        {
            var r = string.IsNullOrEmpty(callFrameId) ? await Send("Runtime.evaluate", new { expression, generatePreview = true }) : await Send("Debugger.evaluateOnCallFrame", new { callFrameId, expression, generatePreview = true });
            if (r!["exceptionDetails"] is { } bad) return $"Uncaught: {bad["text"]}";
            var v = r["result"]!.AsObject();
            return v.TryGetPropertyValue("value", out var value) ? value?.ToJsonString(Report.Line) ?? "null" : (v["description"] ?? v["type"])!.ToString();
        }
        catch (CodeSecException e) { return $"Error: {e.Message}"; }
    }
    public void Stop() { stopped = true; ws.Abort(); child.Stop(); }
}
