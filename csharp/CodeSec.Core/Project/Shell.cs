using System.Text.Json.Nodes;
using CodeSec.Core.Engine;

namespace CodeSec.Core.Project;

/// <summary>Runs a command as if it was typed. Whoever calls this has asked the user first.</summary>
public static class Shell
{
    public static readonly string[] Names = ["powershell", "cmd", "bash"];

    /// <summary>Elsewhere than on Windows, commands go to bash, or to sh where there is none.</summary>
    public static Running Run(string shell, string command, string cwd, Action<string, string>? onLine = null) =>
        !OperatingSystem.IsWindows() ? Running.Start(new[] { "/bin/bash", "/usr/bin/bash", "/usr/local/bin/bash" }.FirstOrDefault(File.Exists) ?? "/bin/sh", ["-lc", command], cwd, onLine)
        : shell switch
        {
            "cmd" => Running.Start("cmd.exe", [], cwd, onLine, line: $"/d /s /c \"{command}\""),
            "bash" => Running.Start("bash", ["-lc", command], cwd, onLine),
            _ => Running.Start("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", command], cwd, onLine),
        };

    public static async Task<string> Captured(string shell, string command, string cwd, int seconds = 120)
    {
        var child = Run(shell, command, cwd);
        if (await Task.WhenAny(child.Done, Task.Delay(seconds * 1000)) != child.Done) child.Stop();
        var r = await child.Done;
        return $"exit code: {(r.Code is { } c ? c : "null")}\n--- stdout ---\n{(r.Stdout != "" ? r.Stdout : "(empty)")}\n--- stderr ---\n{(r.Stderr != "" ? r.Stderr : "(empty)")}";
    }

    /// <summary>How a project is built or tested ("build", "test"), or null if nothing in it says so.</summary>
    public static string? Detect(string root, string kind)
    {
        bool Has(string name) => ProjectFiles.Exists(Path.Combine(root, name));
        var (test, windows) = (kind == "test", OperatingSystem.IsWindows());
        if (Has("package.json"))
        {
            try
            {
                var script = (JsonNode.Parse(File.ReadAllText(Path.Combine(root, "package.json"))) as JsonObject)?["scripts"] as JsonObject;
                if (script?[kind]?.ToString() is { Length: > 0 }) return test ? "npm test" : "npm run build";
            }
            catch (Exception e) when (e is System.Text.Json.JsonException or IOException) { /* what follows may fit */ }
        }
        if (Has("go.mod")) return test ? "go test ./..." : "go build ./...";
        if (Has("Cargo.toml")) return test ? "cargo test" : "cargo build";
        if (test && (Has("pytest.ini") || Has("conftest.py") || Has("setup.py"))) return "pytest";
        if (!test && Has("Makefile")) return "make";
        if (!test && Has("tsconfig.json") && Has("node_modules/.bin/tsc")) return "npx tsc --noEmit";
        try { if (Directory.EnumerateFileSystemEntries(root).Any(f => Path.GetExtension(f).ToLowerInvariant() is ".sln" or ".slnx" or ".csproj" or ".fsproj")) return $"dotnet {kind}"; }
        catch (IOException) { /* reported when the command runs */ }
        if (Has("pom.xml")) return test ? "mvn test" : "mvn compile";
        if (Has(windows ? "gradlew.bat" : "gradlew")) return windows ? $".\\gradlew {kind}" : $"sh ./gradlew {kind}";
        return !test && Has("build/CMakeCache.txt") ? "cmake --build build" : null;
    }
}

/// <summary>What the open project offers to an AI: the chat's actions, the MCP server and Claude all use these.</summary>
public sealed class ProjectTools(Func<string?> open, Settings settings)
{
    private string Root => open() ?? throw new CodeSecException("No project is open in CodeSec.");
    private string ShellName => settings.Text("agent", "shell") is { Length: > 0 } s ? s : "powershell";

    private async Task<string> Script(string kind)
    {
        var command = settings.Text(kind, "command").Trim() is { Length: > 0 } own ? own : Shell.Detect(Root, kind);
        var name = kind == "build" ? "Build" : "Test";
        return command is null ? throw new CodeSecException($"No {kind} command configured, and none could be detected automatically. Set Settings > {name} > command.") : $"command: {command}\n{await Shell.Captured(ShellName, command, Root)}";
    }

    /// <summary>The result is a text, or an object that becomes JSON.</summary>
    public async Task<object> Run(string name, JsonObject args)
    {
        string S(string key) => (string?)args[key] ?? throw new CodeSecException($"{key} is missing");
        string? Maybe(string key) => (string?)args[key] is { Length: > 0 } s ? s : null;
        var root = Root;
        switch (name)
        {
            case "list_files": return ProjectFiles.Tree(Maybe("path") is { } at ? ProjectFiles.Resolve(root, at) : root, Files.Excluder(settings.List("exclude")));
            case "read_file":
                var full = ProjectFiles.Resolve(root, S("path"));
                return new FileInfo(full).Length > Files.MaxBytes ? throw new CodeSecException("File is too large to read.") : File.ReadAllText(full);
            case "write_file": ProjectFiles.Write(root, S("path"), S("content")); return "ok";
            case "create_file":
                ProjectFiles.CreateFile(root, S("path"));
                if (Maybe("content") is { } text) ProjectFiles.Write(root, S("path"), text);
                return "ok";
            case "create_folder": ProjectFiles.CreateFolder(root, S("path")); return "ok";
            case "move_path": ProjectFiles.Move(root, S("from"), S("to")); return "ok";
            case "copy_path": ProjectFiles.Copy(root, S("from"), S("to")); return "ok";
            case "delete_path": ProjectFiles.Delete(root, S("path")); return "ok";
            case "run_command": return await Shell.Captured(Maybe("shell") ?? ShellName, S("command"), root);
            case "build_project": return await Script("build");
            case "test_project": return await Script("test");
            case "scan_project":
                return ProjectScan.Run(root, settings.List("exclude")).Results.Where(f => f.Findings.Count > 0)
                    .Select(f => new { file = f.File, findings = f.Findings.Select(x => new { x.RuleId, x.Title, x.Severity, line = x.Line + 1, x.Cwe }) }).ToList();
            default: throw new CodeSecException($"Unknown tool: {name}");
        }
    }
}
