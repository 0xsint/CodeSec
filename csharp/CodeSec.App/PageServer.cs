using System.Net;
using System.Net.Sockets;
using System.Text;

namespace CodeSec.App;

/// <summary>Serves files to the window. Only this computer can reach it, and only the folders named here are in it.</summary>
public sealed class PageServer : IDisposable
{
    private static readonly Dictionary<string, string> Types = new(StringComparer.OrdinalIgnoreCase)
    {
        [".html"] = "text/html; charset=utf-8", [".js"] = "text/javascript", [".mjs"] = "text/javascript", [".css"] = "text/css", [".json"] = "application/json", [".svg"] = "image/svg+xml",
        [".png"] = "image/png", [".ttf"] = "font/ttf", [".woff"] = "font/woff", [".woff2"] = "font/woff2", [".wasm"] = "application/wasm", [".mp3"] = "audio/mpeg",
    };
    private readonly HttpListener listener = new();
    private readonly string root;
    private readonly string[] folders;
    private readonly Dictionary<string, string> made;
    public string Origin { get; }
    /// <summary>Which pages may show the made ones in a frame. None, unless said otherwise.</summary>
    public string FramedBy { get; init; } = "'none'";

    /// <summary>Files that are in the program itself: address to content.</summary>
    public IReadOnlyDictionary<string, byte[]> Inside { get; init; } = new Dictionary<string, byte[]>();

    /// <param name="folders">The parts of the folder that are served, such as "ui/"; "" for all of it.</param>
    /// <param name="made">Pages that are not files: address to text.</param>
    public PageServer(string root, int port, string[] folders, Dictionary<string, string> made)
    {
        (this.root, this.folders, this.made) = (Path.TrimEndingDirectorySeparator(Path.GetFullPath(root)) + Path.DirectorySeparatorChar, folders, made);
        // The same port if it is free, as what the page has stored belongs to its address.
        foreach (var p in (int[])[port, Free(), Free()])
        {
            Origin = $"http://localhost:{p}";
            listener = new();
            listener.Prefixes.Add($"{Origin}/");
            try { listener.Start(); _ = Loop(); return; } catch (HttpListenerException) { /* another program has it */ }
        }
        throw new IOException("No port is free for the window.");
    }
    /// <summary>Changes a page that is not a file, for when it is loaded again.</summary>
    public void Make(string address, string text) { lock (made) made[address] = text; }

    private static int Free()
    {
        using var l = new TcpListener(IPAddress.Loopback, 0);
        l.Start();
        return ((IPEndPoint)l.LocalEndpoint).Port;
    }

    private async Task Loop()
    {
        while (listener.IsListening)
        {
            HttpListenerContext c;
            try { c = await listener.GetContextAsync(); } catch (Exception e) when (e is HttpListenerException or ObjectDisposedException or InvalidOperationException) { return; }
            _ = Task.Run(() => Answer(c));
        }
    }

    private async Task Answer(HttpListenerContext c)
    {
        try
        {
            using var r = c.Response;
            r.Headers["X-Content-Type-Options"] = "nosniff";
            r.Headers["Cache-Control"] = "no-cache";
            var path = Uri.UnescapeDataString(c.Request.Url!.AbsolutePath).TrimStart('/');
            var full = Path.GetFullPath(Path.Combine(root, path));
            if (Inside.TryGetValue(path, out var inside)) { r.ContentType = Types.GetValueOrDefault(Path.GetExtension(path), "text/plain"); r.ContentLength64 = inside.Length; await r.OutputStream.WriteAsync(inside); return; }
            string? text;
            lock (made) text = made.GetValueOrDefault(path);
            if (text is null && !(folders.Any(f => path.StartsWith(f, StringComparison.Ordinal)) && !path.Contains('\0') && full.StartsWith(root, StringComparison.Ordinal) && File.Exists(full))) { r.StatusCode = 404; return; }
            r.ContentType = Types.GetValueOrDefault(Path.GetExtension(path), "application/octet-stream");
            if (text is not null) { r.Headers["Content-Security-Policy"] = $"frame-ancestors {FramedBy}"; await r.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(text)); return; }
            await using var file = File.OpenRead(full);
            r.ContentLength64 = file.Length;
            await file.CopyToAsync(r.OutputStream);
        }
        catch (Exception e) when (e is IOException or HttpListenerException or ObjectDisposedException or ArgumentException or UnauthorizedAccessException) { /* the window went on to something else */ }
    }
    public void Dispose() => listener.Close();
}
