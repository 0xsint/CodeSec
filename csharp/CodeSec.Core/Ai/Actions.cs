using System.Text.Json;
using System.Text.Json.Nodes;

namespace CodeSec.Core.Ai;

/// <summary>The one thing the model may propose to do in an answer. It is done only once the user has agreed.</summary>
public static class Actions
{
    public static readonly string[] Types = ["run_command", "move_path", "copy_path", "delete_path", "create_file", "write_file", "build_project", "test_project"];
    public static string Instructions => Knowledge.Texts["actions"];

    public static JsonObject? Extract(string text)
    {
        if (JsRegex.Get(@"```action\s*\n([\s\S]*?)```").Match(text) is not { Success: true } m) return null;
        try { return JsonNode.Parse(m.Groups[1].Value) is JsonObject o && o["type"] is JsonValue t && t.TryGetValue<string>(out var type) && Types.Contains(type) ? o : null; }
        catch (JsonException) { return null; }
    }

    /// <summary>With the project's folder, paths are shown in full.</summary>
    public static string Describe(JsonObject a, string? root)
    {
        string S(string name) => a[name] is JsonValue v && v.TryGetValue<string>(out var s) ? s : a[name]?.ToJsonString() ?? "";
        string P(string name) => root is null ? S(name) : Path.GetFullPath($"{root}{Path.DirectorySeparatorChar}{S(name).Replace('/', Path.DirectorySeparatorChar)}");
        return S("type") switch
        {
            "run_command" => $"Run ({(S("shell") is { Length: > 0 } shell ? shell : "the default shell")}): {S("command")}",
            "move_path" => $"Move {P("from")} → {P("to")}",
            "copy_path" => $"Copy {P("from")} → {P("to")}",
            "delete_path" => $"Delete {P("path")}",
            "create_file" => $"Create {P("path")}",
            "write_file" => $"Overwrite {P("path")}",
            "build_project" => "Build the project",
            "test_project" => "Run the project's tests",
            _ => a.ToJsonString(),
        };
    }
}
