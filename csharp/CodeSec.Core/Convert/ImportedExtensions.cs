using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using System.Xml;
using System.Xml.Linq;
using CodeSec.Core.Project;

namespace CodeSec.Core.Extensions;

public sealed record Installed(string Id, string Name, string Description, string Version, string Editor, string Dir, int Languages, int Grammars, int Snippets, int Themes, bool Usable, bool HasCode, bool Convertible);

/// <summary>
/// Extensions installed in VS Code, and what of them works without it: languages, syntax colouring, snippets and themes.
/// Each import becomes one JSON file in CodeSec's own folder, so it keeps working when the extension goes.
/// Their programs are another matter, see <see cref="ExtensionConverter"/>.
/// </summary>
public sealed partial class ImportedExtensions(string folder)
{
    private static readonly (string Editor, string Dir)[] Editors = [("VS Code", ".vscode"), ("VS Code Insiders", ".vscode-insiders"), ("VSCodium", ".vscode-oss"), ("Cursor", ".cursor"), ("Windsurf", ".windsurf")];
    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web) { Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private const int MaxFile = 20 * 1024 * 1024;

    [GeneratedRegex(@"^[\w-]+(\.[\w-]+)+$")] private static partial Regex GoodId();

    private static JsonNode? Parse(string text) => JsonNode.Parse(text.TrimStart('\ufeff'), null, new() { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true });
    /// <summary>Text of a file of the extension; a manifest may not point outside its own folder.</summary>
    private static string ReadIn(string dir, string rel)
    {
        var full = ProjectFiles.Real(Path.GetFullPath(Path.Combine(dir, rel)));
        var back = Path.GetRelativePath(ProjectFiles.Real(dir), full);
        if (back == "." || back.StartsWith("..", StringComparison.Ordinal) || Path.IsPathRooted(back)) throw new CodeSecException($"{rel} is outside the extension.");
        if (new FileInfo(full).Length > MaxFile) throw new CodeSecException($"{rel} is too large.");
        var bytes = File.ReadAllBytes(full);
        return bytes is [0xff, 0xfe, ..] ? Encoding.Unicode.GetString(bytes) : Encoding.UTF8.GetString(bytes);
    }
    private static string Str(JsonNode? n) => n?.GetValueKind() == JsonValueKind.String ? (string)n! : "";
    private static IEnumerable<JsonNode> Some(JsonNode? n) => n is JsonArray a ? a.OfType<JsonNode>() : n is null ? [] : [n];
    private static (JsonObject Manifest, Func<JsonNode?, string> Say, string Id) Manifest(string dir)
    {
        var m = Parse(ReadIn(dir, "package.json"))!.AsObject();
        JsonNode? texts = null;
        try { texts = Parse(ReadIn(dir, "package.nls.json")); } catch (Exception e) when (IsBad(e)) { /* most have none */ }
        return (m, n => Str(n) is var s && s.Length > 2 && s[0] == '%' && s[^1] == '%' && texts?[s[1..^1]] is { } t ? Str(t is JsonObject o ? o["message"] : t) : s, $"{Str(m["publisher"])}.{Str(m["name"])}".ToLowerInvariant());
    }
    private static bool IsBad(Exception e) => e is IOException or JsonException or CodeSecException or InvalidOperationException or NullReferenceException or UnauthorizedAccessException or ArgumentException or XmlException;

    /// <summary>What is installed in VS Code and the editors built on it, the newest version of each.</summary>
    public static List<Installed> Find()
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var places = Editors.Select(e => (e.Editor, Dir: Path.Combine(home, e.Dir, "extensions"))).ToList();
        if (Environment.GetEnvironmentVariable("VSCODE_EXTENSIONS") is { Length: > 0 } own) places.Insert(0, ("VS Code", own));
        var found = new Dictionary<string, Installed>();
        foreach (var (editor, place) in places)
        {
            if (!Directory.Exists(place)) continue;
            JsonNode? obsolete = null;
            try { obsolete = Parse(File.ReadAllText(Path.Combine(place, ".obsolete"))); } catch (Exception e) when (IsBad(e)) { /* nothing waits to be removed */ }
            foreach (var dir in Directory.GetDirectories(place))
            {
                var name = Path.GetFileName(dir);
                if (name.StartsWith('.') || obsolete?[name] is not null) continue;
                try
                {
                    var (m, say, id) = Manifest(dir);
                    var version = Str(m["version"]) is { Length: > 0 } v ? v : "0";
                    if (found.TryGetValue(id, out var other) && string.Compare(other.Version, version, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.CompareOptions.NumericOrdering) >= 0) continue;
                    var c = m["contributes"];
                    var languages = Some(c?["languages"]).Count(l => Str(l["id"]) != "" && (l["extensions"] ?? l["filenames"] ?? l["configuration"]) is not null);
                    var (grammars, snippets, themes) = (Some(c?["grammars"]).Count(), Some(c?["snippets"]).Count(), Some(c?["themes"]).Count());
                    found[id] = new(id, say(m["displayName"]) is { Length: > 0 } shown ? shown : Str(m["name"]), say(m["description"]), version, editor, dir, languages, grammars, snippets, themes,
                        languages + grammars + snippets + themes > 0, (m["main"] ?? m["browser"]) is not null, m["main"] is not null && m["codesec"] is null);
                }
                catch (Exception e) when (IsBad(e)) { /* not an extension */ }
            }
        }
        return [.. found.Values.OrderBy(e => e.Name, StringComparer.OrdinalIgnoreCase)];
    }

    /// <summary>A plist, the older way to write themes and grammars.</summary>
    private static JsonNode? Plist(string text)
    {
        using var reader = XmlReader.Create(new StringReader(text), new() { DtdProcessing = DtdProcessing.Ignore, XmlResolver = null });
        static JsonNode? Read(XElement e) => e.Name.LocalName switch
        {
            "dict" => new JsonObject(e.Elements("key").DistinctBy(k => k.Value).Select(k => KeyValuePair.Create(k.Value, k.ElementsAfterSelf().FirstOrDefault() is { } v ? Read(v) : null))),
            "array" => new JsonArray([.. e.Elements().Select(Read)]),
            "true" => true, "false" => false, var _ => e.Value,
        };
        return Read(XDocument.Load(reader).Root!.Elements().First());
    }
    private static bool IsPlist(string file) => file.EndsWith(".tmTheme", StringComparison.OrdinalIgnoreCase) || file.EndsWith(".tmLanguage", StringComparison.OrdinalIgnoreCase) || file.EndsWith(".plist", StringComparison.OrdinalIgnoreCase);

    /// <summary>A theme's colours and token rules, following "include" and the older format.</summary>
    private static (JsonObject Colors, JsonArray Rules) Theme(string dir, string rel, int depth = 0)
    {
        var text = ReadIn(dir, rel);
        if (IsPlist(rel)) return ([], Plist(text)?["settings"]?.DeepClone() as JsonArray ?? []);
        var t = Parse(text)!;
        string Beside(JsonNode? n) => Path.Combine(Path.GetDirectoryName(rel)!, Str(n));
        var (colors, rules) = Str(t["include"]) != "" && depth < 5 ? Theme(dir, Beside(t["include"]), depth + 1) : ([], []);
        foreach (var (k, v) in t["colors"] as JsonObject ?? []) colors[k] = v?.DeepClone();
        var own = Str(t["tokenColors"]) != "" && depth < 5 ? Theme(dir, Beside(t["tokenColors"]), depth + 1).Rules : (t["tokenColors"] ?? t["settings"]) as JsonArray ?? [];
        foreach (var r in own) rules.Add(r?.DeepClone());
        return (colors, rules);
    }

    /// <summary>Everything usable of the extension in one object; "problems" lists parts that could not be read.</summary>
    public static JsonObject Bundle(string dir)
    {
        var (m, say, id) = Manifest(dir);
        var c = m["contributes"];
        var problems = new JsonArray();
        JsonArray Each(string kind, Func<JsonNode, JsonNode?> make)
        {
            var made = new JsonArray();
            foreach (var item in Some(c?[kind]))
                try { if (make(item) is { } x) made.Add(x); }
                catch (Exception e) when (IsBad(e)) { problems.Add($"{(Str(item["path"]) is { Length: > 0 } p ? p : Str(item["id"]))}: {e.Message}"); }
            return made;
        }
        static JsonObject Only(JsonNode from, params string[] names) => new(names.Where(n => from[n] is not null).Select(n => KeyValuePair.Create(n, from[n]?.DeepClone())));
        var languages = new JsonArray();
        Each("languages", l =>
        {
            if (Str(l["id"]) == "") return null;
            var made = Only(l, "id", "extensions", "filenames", "filenamePatterns", "firstLine");
            made["aliases"] = new JsonArray([.. Some(l["aliases"]).Select(a => (JsonNode?)say(a))]);
            languages.Add(made); // also if its configuration cannot be read
            if (Str(l["configuration"]) is { Length: > 0 } file) made["configuration"] = Parse(ReadIn(dir, file));
            return null;
        });
        var hidden = Some(c?["menus"]?["commandPalette"]).Where(x => Str(x["when"]).Trim() == "false").Select(x => Str(x["command"])).ToHashSet();
        return new()
        {
            ["id"] = id, ["name"] = say(m["displayName"]) is { Length: > 0 } shown ? shown : Str(m["name"]), ["version"] = Str(m["version"]),
            ["languages"] = languages,
            ["grammars"] = Each("grammars", g =>
            {
                var file = Str(g["path"]);
                var content = ReadIn(dir, file);
                if (IsPlist(file)) Plist(content); else Parse(content); // refuse a broken one now, not while someone edits
                var made = Only(g, "language", "scopeName", "embeddedLanguages", "injectTo");
                (made["file"], made["content"]) = (Path.GetFileName(file), content);
                return made;
            }),
            ["snippets"] = Each("snippets", s =>
            {
                var items = new JsonArray();
                var all = Parse(ReadIn(dir, Str(s["path"])));
                foreach (var (name, v) in all is JsonArray list ? list.Select((v, i) => KeyValuePair.Create($"{i}", v)) : all!.AsObject()) // some have a list without names
                    foreach (var prefix in Some((v as JsonObject)?["prefix"]))
                    {
                        var item = Only(v!, "scope");
                        (item["name"], item["prefix"], item["body"], item["description"]) = (name, Str(prefix), string.Join('\n', Some(v!["body"]).Select(Str)), string.Join('\n', Some(v["description"]).Select(Str)));
                        items.Add(item);
                    }
                var made = Only(s, "language");
                made["items"] = items;
                return made;
            }),
            ["themes"] = Each("themes", t =>
            {
                var (colors, rules) = Theme(dir, Str(t["path"]));
                var made = Only(t, "uiTheme");
                (made["id"], made["label"]) = ($"{id}/{new[] { "id", "label", "path" }.Select(n => Str(t[n])).First(n => n != "")}", say(t["label"]) is { Length: > 0 } l ? l : Path.GetFileName(Str(t["path"])));
                (made["colors"], made["tokenColors"]) = (colors, rules);
                return made;
            }),
            ["commands"] = Each("commands", k => Str(k["command"]) == "" || k["title"] is null || hidden.Contains(Str(k["command"])) ? null
                : new JsonObject { ["id"] = Str(k["command"]), ["title"] = string.Join(": ", new[] { k["category"], k["title"] }.Select(t => say(t is JsonObject o ? o["value"] : t)).Where(t => t != "")) }),
            ["hasCode"] = (m["main"] ?? m["browser"]) is not null, ["problems"] = problems,
        };
    }

    /* ---------------- what was imported ---------------- */
    private string FileOf(string id) => GoodId().IsMatch(id) ? Path.Combine(folder, $"{id}.json") : throw new CodeSecException($"Unexpected extension id: {id}");
    public List<JsonNode> All()
    {
        var all = new List<JsonNode>();
        if (Directory.Exists(folder))
            foreach (var f in Directory.GetFiles(folder, "*.json").Order(StringComparer.Ordinal))
                try { all.Add(Parse(File.ReadAllText(f))!); } catch (Exception e) when (IsBad(e)) { /* half written, or not one of these */ }
        return all;
    }
    public Dictionary<string, string> Versions() => All().ToDictionary(e => Str(e["id"]), e => Str(e["version"]));
    public JsonObject Import(string dir)
    {
        var b = Bundle(dir);
        Directory.CreateDirectory(folder);
        ProjectFiles.Replace(FileOf(Str(b["id"])), b.ToJsonString(Json));
        return b;
    }
    public void Remove(string id) => File.Delete(FileOf(id));
}
