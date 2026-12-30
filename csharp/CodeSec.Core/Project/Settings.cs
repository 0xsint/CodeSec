using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;

namespace CodeSec.Core.Project;

/// <summary>The user's settings: one JSON file, in the format of the first CodeSec. What is not in it has its default (Data/settings.json).</summary>
public sealed class Settings(string folder)
{
    private static JsonObject Defaults() => Resources.Json<JsonObject>("settings.json");
    private readonly string file = Path.Combine(folder, "codesec-settings.json");
    private JsonObject now = Defaults();
    private DateTime seen;

    public JsonObject Now => now;
    public string Text(string group, string name) => (string?)now[group]?[name] ?? "";
    public bool On(string group, string name) => (bool?)now[group]?[name] ?? false;
    public bool NoAi => (bool?)now["noAi"] ?? true;
    public string MinSeverity => (string?)now["minimumSeverity"] ?? "low";
    public string[] List(string name) => now[name] is JsonArray a ? [.. a.Select(x => (string?)x).OfType<string>()] : [];

    /// <summary>What is known, with the values from <paramref name="over"/> that have the same kind.</summary>
    public static JsonObject Merge(JsonObject known, JsonObject over)
    {
        var result = new JsonObject();
        foreach (var (key, value) in known)
        {
            if (!over.TryGetPropertyValue(key, out var other) || other is null) result[key] = value?.DeepClone();
            else if (value is JsonObject group) result[key] = other is JsonObject o ? Merge(group, o) : group.DeepClone();
            else result[key] = Kind(value) == Kind(other) ? other.DeepClone() : value?.DeepClone();
        }
        return result;
        static string Kind(JsonNode? n) => n?.GetValueKind() switch { JsonValueKind.True or JsonValueKind.False => "bool", { } k => k.ToString(), null => "" };
    }

    /// <summary>Whether another window has saved others, which are then used.</summary>
    public bool Reread()
    {
        try
        {
            var at = File.GetLastWriteTimeUtc(file);
            if (at == seen || !File.Exists(file)) return false;
            var next = Merge(Defaults(), JsonNode.Parse(File.ReadAllText(file))!.AsObject());
            seen = at;
            if (JsonNode.DeepEquals(next, now)) return false;
            now = next;
            return true;
        }
        catch (Exception e) when (e is IOException or JsonException or InvalidOperationException or UnauthorizedAccessException) { return false; } // it is just being written
    }

    public JsonObject Read()
    {
        seen = File.GetLastWriteTimeUtc(file);
        try
        {
            var saved = JsonNode.Parse(File.ReadAllText(file))!.AsObject();
            var defaults = Defaults();
            defaults["noAi"] = false; // saved before this setting existed, when AI was on
            now = Merge(defaults, saved);
        }
        catch (Exception e) when (e is IOException or JsonException or InvalidOperationException or UnauthorizedAccessException) { now = Defaults(); }
        return now;
    }

    /// <summary>Those of the computer that CodeSec is used from. They are not saved here.</summary>
    public void Use(JsonObject next) => now = Merge(Defaults(), next);

    /// <summary>Changes one setting and saves it.</summary>
    public void Set(string group, string name, JsonNode? value)
    {
        var next = now.DeepClone().AsObject();
        next[group]![name] = value;
        Write(next);
    }

    public JsonObject Write(JsonObject next)
    {
        now = Merge(Defaults(), next);
        ProjectFiles.Replace(file, now.ToJsonString(Report.Json));
        return now;
    }
}

/// <summary>The settings and shortcuts of the editor. Texts as in VS Code: JSON that may have comments.</summary>
public sealed class EditorSettings(string folder)
{
    private static readonly string[] Names = ["settings", "keybindings"];
    private string Full(string name) => Path.Combine(folder, $"{name}.json");
    public Dictionary<string, string?> Read() => Names.ToDictionary(n => n, n => { try { return (string?)File.ReadAllText(Full(n)); } catch (IOException) { return null; } });
    private Dictionary<string, string?>? known;
    /// <summary>What another window has changed since the last look.</summary>
    public List<(string Name, string Text)> Changes()
    {
        var (before, now) = (known, Read());
        known = now;
        return before is null ? [] : [.. now.Where(f => f.Value is not null && f.Value != before[f.Key]).Select(f => (f.Key, f.Value!))];
    }
    public void Write(string name, string text)
    {
        if (!Names.Contains(name) || text.Length > Files.MaxBytes) throw new CodeSecException("These editor settings cannot be saved.");
        if (known is { } k) k[name] = text;
        ProjectFiles.Replace(Full(name), text);
    }
}
