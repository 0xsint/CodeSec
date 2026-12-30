using CodeSec.Core.Engine;

namespace CodeSec.Core.Project;

/// <summary>GitHub, through the user's own `gh`, which has the sign-in.</summary>
public sealed partial class Backend
{
    private Running? signingIn;

    /// <summary>Also when gh was installed after CodeSec started, which does not see the new PATH.</summary>
    private string Gh
    {
        get
        {
            if (settings.Text("collab", "ghCommand") is { Length: > 0 } own && own != "gh") return own;
            static string In(Environment.SpecialFolder f, params string[] more) => Path.Combine([Environment.GetFolderPath(f), .. more]);
            string[] at = OperatingSystem.IsWindows() ? [In(Environment.SpecialFolder.ProgramFiles, "GitHub CLI", "gh.exe"), In(Environment.SpecialFolder.ProgramFilesX86, "GitHub CLI", "gh.exe"), In(Environment.SpecialFolder.LocalApplicationData, "Microsoft", "WinGet", "Links", "gh.exe")] : [];
            return at.FirstOrDefault(File.Exists) ?? Running.Which("gh") ?? "gh";
        }
    }
    private void GitLine(string line, string stream) => window.Send("git-line", new { line, stream });
    /// <summary>The code for GitHub's page, from a server that has no window to sign in with.</summary>
    private void GitHubCode(string code)
    {
        if (window.Ask("Sign in to GitHub", $"Enter this code on github.com/login/device:\n\n{code}", "Open the page")) window.Open("https://github.com/login/device");
    }

    private void GitHubs()
    {
        On("gh-status", async _ =>
        {
            if (await Running.Start(Gh, ["--version"]).Done is not { Code: 0 }) return new { available = false };
            var r = await Running.Start(Gh, ["auth", "status"]).Done;
            var raw = r.Stdout + r.Stderr;
            var m = JsRegex.Get(@"Logged in to ([^\s]+) account ([^\s]+)", "").Match(raw);
            return new { available = true, loggedIn = raw.Contains("Logged in to"), host = m.Success ? m.Groups[1].Value : null, user = m.Success ? m.Groups[2].Value : null, raw = raw.Trim() };
        });
        On("gh-login", none =>
        {
            if (!server) { Terminal.Show("gh auth login", Gh, "auth", "login"); return (object)new { terminal = true }; }
            // A server has no window to sign in with, so gh prints a code to enter in the browser at the app.
            signingIn?.Stop();
            var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            var child = signingIn = Running.Start(Gh, ["auth", "login", "--web", "-h", "github.com", "-p", "https"], home, (line, stream) =>
            {
                GitLine(line, stream);
                var m = JsRegex.Get(@"\b[0-9A-Z]{4}-[0-9A-Z]{4}\b", "").Match(line);
                if (m.Success) window.Send("github-code", m.Value);
            });
            _ = Task.Run(async () => { if (await child.Done is { Code: 0 }) await Running.Start(Gh, ["auth", "setup-git"], home, GitLine).Done; }); // so that git push can sign in too
            return new { terminal = false };
        });
        On("gh-publish", async a =>
        {
            var root = Current.Root;
            if (!Git.IsRepo(root)) throw new CodeSecException("This folder is not a Git repository yet. Initialize it first (Git tab).");
            var (name, visibility, about) = (S(a[0]!["name"]), S(a[0]!["visibility"]), S(a[0]!["description"]));
            if (name == "" || name.StartsWith('-') || visibility is not ("public" or "private" or "internal")) throw new CodeSecException("Enter a name for the repository.");
            if (!window.Ask($"Publish to a new {visibility} GitHub repository?", $"Creates \"{name}\" under your signed-in GitHub account and adds it as this project's \"origin\" remote.\n\n{(visibility == "public" ? "Public means anyone can see this code." : "Private means only you (and anyone you invite) can see it.")}", "Publish")) return null;
            string[] args = ["repo", "create", name, $"--{visibility}", "--source=.", "--remote=origin", .. about == "" ? Array.Empty<string>() : ["--description", about]];
            var r = await Running.Start(Gh, args, root, GitLine).Done;
            return new { r.Code, r.Stdout, r.Stderr, pushed = r.Code == 0 ? await git.Push(root) : null };
        });
    }
}

/// <summary>A terminal window of its own, for a program that asks questions.</summary>
public static class Terminal
{
    /// <summary>Runs a line of the system's shell in a window of its own, which then stays open.</summary>
    public static void Run(string title, string command, string folder)
    {
        var info = new System.Diagnostics.ProcessStartInfo { UseShellExecute = true, WorkingDirectory = folder };
        if (OperatingSystem.IsWindows()) (info.FileName, info.Arguments) = ("cmd.exe", $"/d /s /k \"title {title} & {command}\"");
        else
        {
            var (bin, before) = OnLinux(command);
            info.FileName = bin;
            foreach (var a in before.Concat(["sh", "-c", $"{command}\nexec \"${{SHELL:-sh}}\""])) info.ArgumentList.Add(a);
        }
        System.Diagnostics.Process.Start(info)?.Dispose();
    }
    /// <summary>Linux has no one terminal program. The one that is there, and what goes before the command.</summary>
    private static (string Bin, string[] Before) OnLinux(string command)
    {
        foreach (var (name, before) in new (string, string[])[] { ("x-terminal-emulator", ["-e"]), ("gnome-terminal", ["--"]), ("kgx", ["--"]), ("ptyxis", ["--"]), ("konsole", ["-e"]), ("xfce4-terminal", ["-x"]), ("kitty", []), ("alacritty", ["-e"]), ("foot", []), ("wezterm", ["start", "--"]), ("xterm", ["-e"]) })
            if (Running.Which(name) is { } bin) return (bin, before);
        throw new CodeSecException($"No terminal program was found. Run this in one yourself: {command}");
    }
    public static void Show(string title, string program, params string[] args)
    {
        var info = new System.Diagnostics.ProcessStartInfo { UseShellExecute = true };
        if (OperatingSystem.IsWindows())
        {
            info.FileName = "cmd.exe";
            info.Arguments = $"/d /k \"title {title} & \"{program}\" {string.Join(' ', args)}\"";
        }
        else
        {
            var (bin, before) = OnLinux($"{program} {string.Join(' ', args)}");
            info.FileName = bin;
            foreach (var x in before.Append(program).Concat(args)) info.ArgumentList.Add(x);
        }
        System.Diagnostics.Process.Start(info)?.Dispose();
    }
}
