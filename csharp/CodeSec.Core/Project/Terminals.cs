using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

namespace CodeSec.Core.Project;

/// <summary>The terminals of the open project: a shell each, so that several things can run at a time.</summary>
public sealed partial class Terminals(Action<string, object> send, Func<string?> root)
{
    private const int Most = 20;
    private readonly Lock gate = new();
    private readonly Dictionary<string, Terminal> all = [];

    private sealed class Terminal
    {
        public required string Id, Name;
        public int Number;
        public bool Task, IsRunning, Ready;
        public string? Command, Root, Cwd, First;
        public string Tail = "";
        public List<string> Waiting = [];
        public Process? Shell;
        public object About(bool closed = false) => closed ? new { Id, Name, Task, Command, Running = false, Closed = true } : new { Id, Name, Task, Command, Running = IsRunning };
    }

    // The folder in the prompt of cmd.exe, or of the shell that is started elsewhere, if the output ends with one.
    [GeneratedRegex(@"(?:^|[\r\n])([A-Za-z]:\\[^<>|""?*\r\n]*)>\s*\z|(?:^|\n)(/[^\r\n]*)\$ \z")] private static partial Regex Prompt();
    [GeneratedRegex(@"\x1b\[[0-9;]*[a-zA-Z]")] private static partial Regex Colours();
    private static string? PromptFolder(string tail) => Prompt().Match(tail) is { Success: true } m ? m.Groups[1].Success ? m.Groups[1].Value : m.Groups[2].Value : null;

    private void SetRunning(Terminal t, bool running, string? command = null)
    {
        command ??= t.Command;
        if (t.IsRunning == running && t.Command == command) return;
        (t.IsRunning, t.Command) = (running, command);
        send("terminal-state", t.About());
    }
    private static void Write(Terminal t, string line)
    {
        if (!t.Ready) { t.Waiting.Add(line); return; } // the first prompt would look like the end of it
        t.Tail = "";
        try { t.Shell?.StandardInput.Write(line + (OperatingSystem.IsWindows() ? "\r\n" : "\n")); } catch (IOException) { /* it has ended, which is told */ }
    }

    private void Start(Terminal t)
    {
        (t.Tail, t.Ready, t.Waiting) = ("", false, []);
        var utf8 = new UTF8Encoding(false);
        var info = new ProcessStartInfo { WorkingDirectory = t.Cwd ?? "", CreateNoWindow = true, UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true, StandardInputEncoding = utf8, StandardOutputEncoding = utf8, StandardErrorEncoding = utf8 };
        if (OperatingSystem.IsWindows()) { info.FileName = "cmd.exe"; info.Arguments = "/q /k"; }
        else
        {
            // setsid makes it lead a group of its own, so that Ctrl+C can reach all that it runs.
            info.FileName = "setsid";
            foreach (var a in File.Exists("/bin/bash") ? new[] { "/bin/bash", "--noediting", "-i" } : ["/bin/sh", "-i"]) info.ArgumentList.Add(a);
            info.Environment["TERM"] = "dumb";
            info.Environment["PS1"] = "$PWD$ ";
            info.Environment["PROMPT_COMMAND"] = "PS1='$PWD$ '";
        }
        Process shell;
        try { shell = Process.Start(info)!; }
        catch (System.ComponentModel.Win32Exception e) { send("terminal-data", new { t.Id, Text = $"\n[no shell could be started: {e.Message}]\n" }); SetRunning(t, false); return; }
        t.Shell = shell;
        shell.StandardInput.AutoFlush = true;
        void Begin()
        {
            if (t.Shell != shell || t.Ready) return;
            t.Ready = true;
            if (t.First is { } first) { t.First = null; send("terminal-data", new { t.Id, Text = $"$ {first}" }); Write(t, first); }
            var waiting = t.Waiting;
            t.Waiting = [];
            foreach (var line in waiting) Write(t, line);
        }
        async Task Show(StreamReader from)
        {
            var buffer = new char[8192];
            while (await from.ReadAsync(buffer) is > 0 and var n)
            {
                lock (gate)
                {
                    if (t.Shell != shell) return; // closed, or replaced by a new one
                    var text = Colours().Replace(new string(buffer, 0, n), "");
                    t.Tail += text;
                    if (t.Tail.Length > 2000) t.Tail = t.Tail[^2000..];
                    send("terminal-data", new { t.Id, Text = text });
                    if (PromptFolder(t.Tail) is not { } folder) continue;
                    t.Cwd = folder;
                    if (t.Ready) SetRunning(t, false); else Begin();
                }
            }
        }
        _ = Task.Run(async () =>
        {
            await Task.WhenAll(Show(shell.StandardOutput), Show(shell.StandardError)); // bash writes its prompt to the second
            await shell.WaitForExitAsync();
            lock (gate)
            {
                if (t.Shell != shell) return;
                (t.Shell, t.First) = (null, null);
                send("terminal-data", new { t.Id, Text = $"\n[shell exited, code {shell.ExitCode}]\n" });
                SetRunning(t, false);
            }
        });
        _ = Task.Delay(5000).ContinueWith(_ => { lock (gate) Begin(); }, TaskScheduler.Default); // its prompt may be one that is not recognized
    }

    /// <summary>With a command it is a task's: named after it, and running it from the start.</summary>
    public object Open(string? name = null, string? command = null, string? cwd = null)
    {
        lock (gate)
        {
            if (all.Count >= Most) throw new CodeSecException($"{Most} terminals are open already. Close one first.");
            var top = root();
            var folder = cwd is null ? top : Path.GetFullPath(Path.Combine(top ?? Home, cwd));
            if (cwd is not null && !Directory.Exists(folder)) throw new CodeSecException($"The folder {folder} does not exist.");
            var n = Enumerable.Range(1, Most + 1).First(i => all.Values.All(t => t.Number != i));
            var title = name ?? command ?? $"terminal {n}";
            var t = new Terminal { Id = Guid.NewGuid().ToString(), Number = command is null ? n : 0, Name = title[..Math.Min(80, title.Length)], Task = command is not null, Root = top, Cwd = folder, Command = command, First = command, IsRunning = command is not null };
            all[t.Id] = t;
            Start(t);
            return t.About();
        }
    }
    private static string Home => Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);

    private void End(IEnumerable<Terminal> list)
    {
        foreach (var t in list.ToList())
        {
            all.Remove(t.Id);
            var shell = t.Shell;
            t.Shell = null;
            send("terminal-state", t.About(true));
            Kill(shell);
        }
    }
    private static void Kill(Process? shell)
    {
        try { shell?.Kill(true); } catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ }
    }

    /// <summary>The open ones. Those of another project are ended first, and one is opened if none are left.</summary>
    public object[] List(bool needOne = true)
    {
        lock (gate)
        {
            var top = root();
            End(all.Values.Where(t => t.Root != top));
            if (all.Count == 0 && needOne) Open();
            return [.. all.Values.Select(t => t.About())];
        }
    }
    /// <summary>Where a terminal is now, or else the project, or the user's own folder.</summary>
    public string FolderOf(string id) { lock (gate) return all.GetValueOrDefault(id)?.Cwd ?? root() ?? Home; }
    private Terminal Get(string id) => all.GetValueOrDefault(id) ?? throw new CodeSecException("This terminal is closed.");

    public void Input(string id, string line)
    {
        lock (gate)
        {
            var t = Get(id);
            if (t.Shell is null) Start(t);
            var text = line.Trim();
            if (!t.IsRunning && text != "") SetRunning(t, true, text[..Math.Min(200, text.Length)]); // else it answers what runs
            Write(t, line);
        }
    }
    public void Close(string id) { lock (gate) if (all.TryGetValue(id, out var t)) End([t]); }
    public void CloseAll() { lock (gate) End(all.Values); }

    /// <summary>Ctrl+C. Where that ends the shell too, a new one goes on in the same folder.</summary>
    public async Task Interrupt(string id)
    {
        Terminal t;
        Process? shell;
        lock (gate)
        {
            t = Get(id);
            shell = t.Shell;
            if (!t.Ready) { t.First = null; t.Waiting = []; SetRunning(t, false); return; } // it had not begun
            if (shell is null || PromptFolder(t.Tail) is not null) return; // nothing is running
        }
        if (!OperatingSystem.IsWindows()) { _ = kill(-shell.Id, 2); return; }
        // A hidden shell gets no Ctrl+C. What it started is ended instead; the prompt then comes back by itself.
        foreach (var child in Children(shell.Id)) try { Process.GetProcessById(child).Kill(true); } catch (Exception e) when (e is ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException) { /* it had ended */ }
        for (var i = 0; i < 10; i++)
        {
            await Task.Delay(50);
            lock (gate) if (t.Shell != shell || PromptFolder(t.Tail) is not null) return;
        }
        lock (gate)
        {
            if (t.Shell != shell) return;
            t.Shell = null; // the shell itself was busy: a batch file or a for loop
            Kill(shell);
            if (!Directory.Exists(t.Cwd)) t.Cwd = t.Root;
            Start(t);
            SetRunning(t, false);
        }
    }
    [DllImport("libc")] private static extern int kill(int pid, int signal);

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct Entry
    {
        public uint Size, Usage, Id; public nint Heap; public uint Module, Threads, Parent; public int Priority; public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Name;
    }
    [DllImport("kernel32.dll")] private static extern nint CreateToolhelp32Snapshot(uint flags, uint id);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32FirstW(nint list, ref Entry e);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern bool Process32NextW(nint list, ref Entry e);
    [DllImport("kernel32.dll")] private static extern bool CloseHandle(nint h);
    private static List<int> Children(int of)
    {
        var found = new List<int>();
        var list = CreateToolhelp32Snapshot(2, 0);
        if (list == -1) return found;
        var e = new Entry { Size = (uint)Marshal.SizeOf<Entry>() };
        for (var more = Process32FirstW(list, ref e); more; more = Process32NextW(list, ref e)) if (e.Parent == of && !e.Name.Equals("conhost.exe", StringComparison.OrdinalIgnoreCase)) found.Add((int)e.Id);
        CloseHandle(list);
        return found;
    }
}
