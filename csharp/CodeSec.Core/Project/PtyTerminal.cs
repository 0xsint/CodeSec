using System.Diagnostics;
using System.Text;
using Porta.Pty;

namespace CodeSec.Core.Project;

/// <summary>A program in a real terminal, for one that draws its own screen.</summary>
public sealed class PtyTerminal(Action<string> onData, Action<int> onExit)
{
    private readonly Lock gate = new();
    private IPtyConnection? open;

    private static int Size(int? n, int otherwise) => n is > 0 and < 1000 ? n.Value : otherwise;
    public bool Running => open is not null;

    /// <summary>The process id, once it is running. Ends the one before.</summary>
    public async Task<int> Start(string file, string[] args, string root, int? cols, int? rows)
    {
        Stop();
        var mine = await PtyProvider.SpawnAsync(new PtyOptions { Name = "CodeSec", App = file, CommandLine = args, Cwd = root, Cols = Size(cols, 100), Rows = Size(rows, 30), Environment = new Dictionary<string, string> { ["TERM"] = "xterm-256color" } }, CancellationToken.None);
        IPtyConnection? other;
        lock (gate) (other, open) = (open, mine);
        End(other); // two were started at once
        var last = Environment.TickCount64;
        var ended = new TaskCompletionSource();
        mine.ProcessExited += (_, _) => ended.TrySetResult();
        _ = Task.Run(async () =>
        {
            var (buffer, text, utf8) = (new byte[16384], new char[16384], new UTF8Encoding(false).GetDecoder()); // a letter can be split over two reads
            try
            {
                while (await mine.ReaderStream.ReadAsync(buffer) is > 0 and var n)
                {
                    last = Environment.TickCount64;
                    var said = new string(text, 0, utf8.GetChars(buffer, 0, n, text, 0));
                    lock (gate) { if (open != mine) return; if (said != "") onData(said); }
                }
            }
            catch (Exception e) when (e is IOException or ObjectDisposedException or OperationCanceledException or InvalidOperationException) { /* it was closed */ }
        });
        _ = Task.Run(async () =>
        {
            while (!ended.Task.IsCompleted && !mine.WaitForExit(0)) await Task.WhenAny(ended.Task, Task.Delay(500)); // it may have ended before it was listened to
            for (var i = 0; i < 40 && (i < 4 || Environment.TickCount64 - last < 100); i++) await Task.Delay(50); // its last words are still on their way
            lock (gate) { if (open != mine) return; open = null; }
            var code = mine.ExitCode;
            End(mine);
            onExit(code);
        });
        return mine.Pid;
    }

    private static void End(IPtyConnection? old)
    {
        if (old is null) return;
        // With what it started: closing the terminal alone lets a program linger.
        try { using var p = Process.GetProcessById(old.Pid); p.Kill(true); } catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ }
        try { old.Dispose(); } catch (Exception e) when (e is IOException or InvalidOperationException) { /* likewise */ }
    }
    /// <summary>Quietly: nothing is told about it afterwards.</summary>
    public void Stop()
    {
        IPtyConnection? old;
        lock (gate) (old, open) = (open, null);
        End(old);
    }
    public void Write(string data)
    {
        if (open is not { } o) return;
        try { o.WriterStream.Write(Encoding.UTF8.GetBytes(data)); o.WriterStream.Flush(); } catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException) { /* it may be exiting */ }
    }
    public void Resize(int? cols, int? rows) { try { open?.Resize(Size(cols, 100), Size(rows, 30)); } catch (Exception e) when (e is IOException or ObjectDisposedException or InvalidOperationException or System.ComponentModel.Win32Exception) { /* likewise */ } }
}
