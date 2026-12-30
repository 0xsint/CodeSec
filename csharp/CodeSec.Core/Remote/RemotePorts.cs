using System.Net.NetworkInformation;
using System.Text;
using CodeSec.Core.Project;

namespace CodeSec.Core.Remote;

/// <summary>
/// The ports that the user's programs over there listen on, or for root, as in most containers, everybody's. Those of web servers are made reachable at a port of this computer (never of
/// its network), as soon as they are there and until they are gone. It needs Linux over there.
/// </summary>
/// <param name="auto">Whether to do that by itself. If not, it does not look either.</param>
/// <param name="changed">Something of State is different.</param>
public sealed class RemotePorts(Func<Place> connection, string bin, Func<bool> auto, Action changed) : IDisposable
{
    /// <summary>One line for each port when they change, and "=" each time, which also ends this once nobody listens.</summary>
    private const string Watch = """
        [ -r /proc/net/tcp ] || { echo none; exit; }
        me=$(id -u); last=x
        while :; do
          now=$(cat /proc/net/tcp /proc/net/tcp6 2>/dev/null | awk -v me="$me" '$4 == "0A" && (me == 0 || $8 == me) { split($2, a, ":"); print a[2], a[1], $10 }' | sort)
          if [ "$now" != "$last" ]; then
            last=$now
            echo "$now" | while read -r port at inode; do
              [ -n "$inode" ] || continue
              pid=$(ls -l /proc/[0-9]*/fd 2>/dev/null | awk -v s="socket:[$inode]" '/^\/proc\// { split($1, a, "/"); p = a[3] } $NF == s { print p; exit }')
              printf 'P %s %s %s\n' "$port" "$at" "$(tr '\0\n' '  ' < "/proc/${pid:-x}/cmdline" 2>/dev/null | cut -c1-300)"
            done
            echo .
          fi
          echo = || exit
          sleep 2
        done
        """;

    private sealed class One(int number, bool six, string command)
    {
        public int Number => number;
        public bool Six => six;
        public string Command => command;
        public bool? Web { get; set; } // null: not known yet
        public bool Shut { get; set; } // by the user
        public string? Problem { get; set; }
        public PortForward? Way { get; set; }
    }
    public sealed record Port(int Number, string Command, bool Web, int? Here, string? Problem);

    private readonly Lock gate = new();
    private readonly Dictionary<int, One> all = [];
    private readonly CancellationTokenSource end = new();
    private RemoteProcess? watching;
    private bool started;
    /// <summary>Whether this can be known over there.</summary>
    public bool Known { get; private set; } = true;
    public List<Port> State { get { lock (gate) return [.. all.Values.OrderBy(p => p.Number).Select(p => new Port(p.Number, p.Command, p.Web == true, p.Way?.Port, p.Problem))]; } }

    /// <summary>Starts or stops, as the setting now says.</summary>
    public void Apply()
    {
        if (auto() && !end.IsCancellationRequested)
        {
            lock (gate) { if (started) return; started = true; }
            _ = Task.Run(Follow);
            return;
        }
        RemoteProcess? was;
        lock (gate) { (was, watching) = (watching, null); foreach (var p in all.Values) p.Way?.Dispose(); all.Clear(); }
        End(was);
        changed();
    }
    private static void End(RemoteProcess? p)
    {
        if (p is null) return;
        try { p.In.Close(); } catch (Exception e) when (Gone(e)) { /* it had ended */ }
        p.Kill();
    }
    private static bool Gone(Exception e) => e is IOException or ObjectDisposedException or InvalidOperationException or CodeSecException or Renci.SshNet.Common.SshException;

    private async Task Follow()
    {
        try
        {
            while (auto() && !end.IsCancellationRequested)
            {
                try
                {
                    var p = await connection().Start(Place.Plain(Watch.Replace("\r", "")));
                    lock (gate) watching = p;
                    if (!auto() || end.IsCancellationRequested) { End(p); return; }
                    using var from = new StreamReader(p.Out, Encoding.UTF8);
                    var found = new List<One>();
                    while (await from.ReadLineAsync() is { } line)
                    {
                        if (line == "none") { Known = false; changed(); return; }
                        if (line == ".") { Now(found); found = []; }
                        else if (line.Split(' ', 4) is ["P", var port, var at, ..] parts && found.Count < 200 && int.TryParse(port, System.Globalization.NumberStyles.HexNumber, null, out var n) && n > 0) found.Add(new(n, at == "00000000000000000000000001000000", (parts.ElementAtOrDefault(3) ?? "").Trim()));
                    }
                }
                catch (Exception e) when (Gone(e)) { /* the connection ended; perhaps it comes back */ }
                await Task.Delay(5000, end.Token);
            }
        }
        catch (OperationCanceledException) { /* the project was closed */ }
        finally { lock (gate) { started = false; watching = null; } }
    }
    /// <summary>CodeSec's own programs over there, of any window, and the tunnels of SSH.</summary>
    private static bool Ours(string command) => command.Contains("/.codesec/", StringComparison.Ordinal) || command.StartsWith("sshd", StringComparison.Ordinal);

    private void Now(List<One> found)
    {
        List<One> added = [];
        lock (gate)
        {
            if (!auto() || end.IsCancellationRequested) return;
            // One that listens on both kinds of address is reached by the first.
            var now = found.Where(p => !Ours(p.Command)).GroupBy(p => p.Number).ToDictionary(g => g.Key, g => g.OrderBy(p => p.Six).First());
            foreach (var (n, p) in all.ToArray())
                if (!now.TryGetValue(n, out var same) || same.Command != p.Command || same.Six != p.Six) { p.Way?.Dispose(); all.Remove(n); }
            foreach (var (n, p) in now) if (all.TryAdd(n, p)) added.Add(p);
        }
        changed();
        foreach (var p in added) _ = Task.Run(() => Look(p));
    }
    private async Task Look(One p)
    {
        // A server that has just started may take a moment, and one that still builds its page a few minutes. What answers, but not as a web server does, is asked less often.
        var others = 0;
        for (var i = 0; i < 14 && others < 3; i++)
        {
            var web = await IsWeb(p, Math.Min(3 + 3 * i, 20));
            if (web == true) { p.Web = true; break; }
            if (web == false) others++;
            try { await Task.Delay(TimeSpan.FromSeconds(Math.Min(1 << Math.Min(i, 5), 20)), end.Token); } catch (OperationCanceledException) { return; }
            lock (gate) if (all.GetValueOrDefault(p.Number) != p) return; // it ended
        }
        p.Web ??= false;
        if (p.Web == true && !p.Shut) await Lead(p);
        changed();
    }
    /// <summary>Null if it did not say anything in time, or could not be reached.</summary>
    private async Task<bool?> IsWeb(One p, int seconds)
    {
        using var limit = CancellationTokenSource.CreateLinkedTokenSource(end.Token);
        limit.CancelAfter(seconds * 1000);
        Stream? to = null;
        try
        {
            (to, var from) = await connection().Tunnel(p.Number, bin, p.Six);
            await to.WriteAsync(Encoding.ASCII.GetBytes($"HEAD / HTTP/1.1\r\nHost: localhost:{p.Number}\r\nConnection: close\r\n\r\n"), limit.Token);
            await to.FlushAsync(limit.Token);
            var said = new byte[5];
            return await from.ReadAtLeastAsync(said, 5, false, limit.Token) == 5 && said.AsSpan().SequenceEqual("HTTP/"u8);
        }
        catch (Exception e) when (Gone(e) || e is OperationCanceledException) { return null; }
        finally { if (to is not null) try { await to.DisposeAsync(); } catch (Exception e) when (Gone(e)) { /* it had ended */ } }
    }
    private async Task Lead(One p)
    {
        Task<PortForward> Open(int here) => PortForward.Open(() => connection().Tunnel(p.Number, bin, p.Six), here, false, false);
        try
        {
            PortForward way;
            // Windows would give out a port that another program has on all addresses, and that program would no longer be reached.
            var taken = IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(l => l.Port == p.Number);
            try { way = await Open(taken ? 0 : p.Number); } catch (CodeSecException) when (!taken) { way = await Open(0); }
            lock (gate)
            {
                if (all.GetValueOrDefault(p.Number) == p && p is { Way: null, Shut: false }) { (p.Way, p.Problem) = (way, null); return; }
            }
            way.Dispose(); // it ended meanwhile
        }
        catch (CodeSecException e) { p.Problem = e.Message; }
    }

    /// <summary>Makes one reachable that is not. Returns its port here.</summary>
    public async Task<int> Forward(int number)
    {
        One? p;
        lock (gate) p = all.GetValueOrDefault(number);
        if (p is null) throw new CodeSecException($"Nothing listens on port {number} over there any more.");
        p.Shut = false;
        if (p.Way is null) await Lead(p);
        changed();
        return p.Way?.Port ?? throw new CodeSecException(p.Problem ?? $"Port {number} could not be reached.");
    }
    public void Close(int number)
    {
        lock (gate) { if (all.GetValueOrDefault(number) is not { } p) return; p.Shut = true; p.Way?.Dispose(); p.Way = null; }
        changed();
    }
    public void Dispose()
    {
        end.Cancel();
        RemoteProcess? was;
        lock (gate) { (was, watching) = (watching, null); foreach (var p in all.Values) p.Way?.Dispose(); all.Clear(); }
        End(was);
    }
}
