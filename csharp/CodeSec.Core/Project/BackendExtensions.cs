using System.Text.Json.Nodes;
using CodeSec.Core.Extensions;

namespace CodeSec.Core.Project;

/// <summary>Extensions of VS Code: what is taken from them, and those that are made C#.</summary>
public sealed partial class Backend
{
    private CancellationTokenSource? converting;

    private void Extending()
    {
        var store = new ImportedExtensions(Path.Combine(window.Data, "extensions"));
        On("ext-list", _ =>
        {
            var versions = store.Versions();
            return ImportedExtensions.Find().Select(e => new { e.Id, e.Name, e.Description, e.Version, e.Editor, e.Languages, e.Grammars, e.Snippets, e.Themes, e.Usable, e.HasCode, e.Convertible, imported = versions.GetValueOrDefault(e.Id) }).ToList();
        });
        On("ext-import", a =>
        {
            var ids = Many(a[0]).ToHashSet();
            var done = new List<object>();
            foreach (var e in ImportedExtensions.Find().Where(e => e.Usable && ids.Contains(e.Id)))
                try { done.Add(new { e.Id, e.Name, problems = (object)store.Import(e.Dir)["problems"]!.DeepClone(), failed = false }); }
                catch (Exception x) when (x is IOException or CodeSecException or UnauthorizedAccessException or System.Text.Json.JsonException) { done.Add(new { e.Id, e.Name, problems = (object)new[] { x.Message }, failed = true }); }
            return done;
        });
        Do("ext-remove", a => store.Remove(S(a[0])));
        On("ext-load", _ =>
        {
            var extensions = store.All();
            var wasm = extensions.Any(e => e["grammars"] is JsonArray { Count: > 0 }) ? File.ReadAllBytes(Path.Combine(window.Home, "node_modules", "vscode-oniguruma", "release", "onig.wasm")) : null;
            return new { extensions, wasm = wasm is null ? null : System.Convert.ToBase64String(wasm) };
        });
        On("ext-convert", async a =>
        {
            var e = ImportedExtensions.Find().Find(x => x.Id == S(a[0]) && x.Convertible) ?? throw new CodeSecException("That extension is not here any more.");
            if (converting is not null) throw new CodeSecException("Another extension is being converted. Wait until it is done.");
            if (!window.Ask($"Turn {e.Name} into C# and install it in CodeSec?", "Its program is converted and built on this computer, and runs in CodeSec's editor from then on, with your rights like any extension. The one in VS Code stays as it is. The result is for yourself: whether you may pass it on depends on the extension's licence.", "Convert and install")) return new { cancelled = true };
            var mine = converting = new();
            var temp = Directory.CreateTempSubdirectory("codesec-convert-").FullName;
            try
            {
                var made = await ExtensionConverter.Convert(e.Dir, Path.Combine(temp, "extension"), line => window.Send("ext-progress", new { id = e.Id, text = line }), mine.Token);
                window.Send("ext-progress", new { id = e.Id, text = "Installing it" });
                var file = Path.Combine(temp, $"{e.Id}.vsix");
                ExtensionConverter.Pack(made.Folder, file);
                await window.InstallExtension(file);
                return new { converted = made.Converted.Count, kept = made.Kept.Select(k => $"{k.File}: {k.Reason}").ToList() };
            }
            finally
            {
                converting = null;
                try { Directory.Delete(temp, true); } catch (Exception x) when (x is IOException or UnauthorizedAccessException) { /* a virus scanner may still look at it */ }
            }
        });
    }
}
