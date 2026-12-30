using System.Diagnostics;
using System.IO.Compression;
using System.Text;
using System.Text.Encodings.Web;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Acornima;
using CodeSec.Core.Project;

namespace CodeSec.Core.Extensions;

public sealed record Kept(string File, string Reason);
/// <summary>What became of an extension's own files. npm packages are not among them: they always stay JavaScript.</summary>
public sealed record Conversion(string Name, string Folder, List<string> Converted, List<Kept> Kept);

/// <summary>
/// Makes a C# program of a VS Code extension. The result is an extension as well, with the same package.json, that
/// VS Code runs through a small file (codesec-host.js), since its interface only exists in Node.js.
/// Files that cannot be converted stay JavaScript and are used from C#, so that the extension keeps working.
/// </summary>
public static class ExtensionConverter
{
    private const string Host = "codesec-host.cjs", Before = "converted from";
    private static readonly JsonSerializerOptions Json = new() { WriteIndented = true, Encoder = JavaScriptEncoder.UnsafeRelaxedJsonEscaping };
    private static readonly JsonDocumentOptions Loose = new() { CommentHandling = JsonCommentHandling.Skip, AllowTrailingCommas = true };

    /// <param name="from">The extension's folder, or a .vsix file.</param>
    /// <param name="to">A folder that does not exist yet, or is empty.</param>
    /// <param name="tell">Gets a line for each step.</param>
    /// <param name="stop">Ends it early.</param>
    public static async Task<Conversion> Convert(string from, string to, Action<string> tell, CancellationToken stop = default)
    {
        (from, to) = (Path.GetFullPath(from), Path.GetFullPath(to));
        if (Directory.Exists(to) && Directory.EnumerateFileSystemEntries(to).Any()) throw new CodeSecException($"{to} is not empty. Choose a new folder.");
        if (!Path.GetRelativePath(from, to).StartsWith("..", StringComparison.Ordinal) && !Path.IsPathRooted(Path.GetRelativePath(from, to))) throw new CodeSecException("The new folder must not be inside the extension.");
        var dotnet = Running.Which("dotnet") ?? throw new CodeSecException("The .NET SDK is needed to build the converted extension. You can get it at https://dotnet.microsoft.com/download");
        string? unpacked = null;
        try
        {
            if (File.Exists(from))
            {
                unpacked = Directory.CreateTempSubdirectory("vsix-").FullName;
                try { ZipFile.ExtractToDirectory(from, unpacked); } catch (InvalidDataException) { throw new CodeSecException("That file is not a .vsix extension."); }
                from = Path.Combine(unpacked, "extension");
            }
            return await Folder(from, to, dotnet, tell, stop);
        }
        catch when (Directory.Exists(to)) { Directory.Delete(to, true); throw; } // it was empty before
        finally { if (unpacked is not null) Directory.Delete(unpacked, true); }
    }

    private static async Task<Conversion> Folder(string from, string to, string dotnet, Action<string> tell, CancellationToken stop)
    {
        var manifestFile = Path.Combine(from, "package.json");
        if (!File.Exists(manifestFile)) throw new CodeSecException("There is no package.json, so this is not a VS Code extension.");
        JsonObject manifest;
        try { manifest = JsonNode.Parse(File.ReadAllText(manifestFile), null, Loose)!.AsObject(); } catch (Exception e) when (e is JsonException or InvalidOperationException) { throw new CodeSecException($"package.json cannot be read: {e.Message}"); }
        var name = (string?)manifest["displayName"] is { Length: > 0 } shown && shown[0] != '%' ? shown : (string?)manifest["name"] ?? Path.GetFileName(from);
        if (manifest["codesec"]?[Before] is not null) throw new CodeSecException($"{name} is converted already.");
        if ((string?)manifest["main"] is not { Length: > 0 } entry) throw new CodeSecException(manifest["browser"] is null ? $"{name} has no code: it only adds things like colours, words or settings. There is nothing to convert." : $"{name} only runs in a browser, which C# cannot.");
        var main = Resolve(from, "package.json", entry.StartsWith('.') ? entry : $"./{entry}") ?? throw new CodeSecException($"{entry}, which package.json names as the extension's code, is not there.");
        var esm = (string?)manifest["type"] == "module";

        /* ---- each file by itself ---- */
        var (code, loads, kept) = (new Dictionary<string, string>(), new Dictionary<string, List<string>>(), new Dictionary<string, string>());
        var queue = new Queue<string>([main]);
        var seen = new HashSet<string> { main };
        while (queue.TryDequeue(out var file))
        {
            stop.ThrowIfCancellationRequested();
            var text = File.ReadAllText(Path.Combine(from, file));
            bool? module = file.EndsWith(".mjs", StringComparison.Ordinal) || (esm && !file.EndsWith(".cjs", StringComparison.Ordinal)) ? true : null;
            loads[file] = [];
            try
            {
                OnDeepStack(() =>
                {
                    loads[file] = [.. JsToCs.Loads(text, module).Where(l => l.StartsWith('.')).Select(l => Resolve(from, file, l)).OfType<string>().Distinct()];
                    code[file] = JsToCs.Convert(text, module);
                });
            }
            catch (NotConvertedException e) { kept[file] = $"line {e.Line} has {e.Message}"; }
            catch (ParseErrorException e) { kept[file] = $"line {e.LineNumber} cannot be read: {e.Description}"; }
            foreach (var l in loads[file]) if (seen.Add(l)) queue.Enqueue(l);
        }
        // A file exists once. What JavaScript loads must be JavaScript, or it would have two states.
        void Spread()
        {
            var also = new Queue<string>(kept.Keys);
            while (also.TryDequeue(out var file)) foreach (var l in loads[file]) if (kept.TryAdd(l, $"{file} needs it, which stays JavaScript")) also.Enqueue(l);
            foreach (var file in kept.Keys) code.Remove(file);
            if (kept.TryGetValue(main, out var reason)) throw new CodeSecException($"{name} cannot be converted. Everything starts in {main}, and {reason}.");
        }
        Spread();
        tell($"{code.Count} of {seen.Count} file{(seen.Count == 1 ? "" : "s")} can become C#");

        /* ---- the new extension ---- */
        foreach (var file in Directory.EnumerateFiles(from, "*", new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint }))
        {
            stop.ThrowIfCancellationRequested();
            var target = Path.Combine(to, Path.GetRelativePath(from, file));
            Directory.CreateDirectory(Path.GetDirectoryName(target)!);
            File.Copy(file, target);
        }
        var program = Regex.Replace((string?)manifest["name"] ?? "extension", @"[^\w-]", "-");
        var project = Path.Combine(to, "csharp");
        if (Directory.Exists(project)) throw new CodeSecException("The extension has a folder named csharp already.");
        Directory.CreateDirectory(Path.Combine(project, "runtime"));
        foreach (var resource in typeof(ExtensionConverter).Assembly.GetManifestResourceNames().Where(r => r.StartsWith("runtime/", StringComparison.Ordinal)))
        {
            using var s = typeof(ExtensionConverter).Assembly.GetManifestResourceStream(resource)!;
            using var target = File.Create(resource.EndsWith(".cs", StringComparison.Ordinal) ? Path.Combine(project, resource) : Path.Combine(to, Host));
            s.CopyTo(target);
        }
        File.WriteAllText(Path.Combine(project, "Directory.Build.props"), "<Project />\n"); // nothing from the folders above
        File.WriteAllText(Path.Combine(project, $"{program}.csproj"), $"""
            <Project Sdk="Microsoft.NET.Sdk">
              <PropertyGroup>
                <OutputType>Exe</OutputType>
                <TargetFramework>net{Environment.Version.Major}.0</TargetFramework>
                <LangVersion>preview</LangVersion>
                <ImplicitUsings>enable</ImplicitUsings>
                <AssemblyName>{program}</AssemblyName>
                <RootNamespace>Converted</RootNamespace>
                <InvariantGlobalization>true</InvariantGlobalization>
                <TieredPGO>false</TieredPGO>
                <SatelliteResourceLanguages>en</SatelliteResourceLanguages>
                <NoWarn>$(NoWarn);CS0162;CS0164;CS1998;CS0219;CS0168;CS8321;CS1718;CS4014;CS8981;CS0665</NoWarn>
              </PropertyGroup>
            </Project>

            """);
        manifest["main"] = $"./{Host}";
        manifest["codesec"] = new JsonObject { [Before] = entry, ["main"] = main, ["program"] = program };
        File.WriteAllText(Path.Combine(to, "package.json"), manifest.ToJsonString(Json));

        /* ---- a file that C# does not accept stays JavaScript as well ---- */
        for (var round = 0; ; round++)
        {
            var src = Path.Combine(project, "src");
            if (Directory.Exists(src)) Directory.Delete(src, true);
            var classes = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);
            foreach (var file in code.Keys)
            {
                var c = ClassName(file);
                while (!classes.TryAdd(c, file)) c += "_";
                var target = Path.Combine(src, $"{c}.cs");
                Directory.CreateDirectory(src);
                File.WriteAllText(target, Whole(file, c, code[file]));
            }
            File.WriteAllText(Path.Combine(src, "Program.cs"), $"using CodeSec.Js;\n\n{string.Concat(classes.Select(c => $"Modules.All[{JsonSerializer.Serialize(c.Value)}] = Converted.{c.Key}.Run;\n"))}Modules.Start(args[0]);\n");
            tell(round == 0 ? "Building the C# program" : "Building it again without them");
            var (ok, output) = await Build(dotnet, project, stop);
            if (ok) break;
            var wrong = Regex.Matches(output, @"[\\/]src[\\/]([^\\/(]+)\.cs\((\d+),\d+\): error (\w+): ([^\r\n\[]+)").Where(m => classes.ContainsKey(m.Groups[1].Value)).ToList();
            if (wrong.Count == 0 || round > 5) throw new CodeSecException($"The C# program could not be built:\n{Regex.Match(output, @"[^\r\n]*error [^\r\n]*(?:[\r\n]+[^\r\n]*error [^\r\n]*){0,4}").Value}");
            foreach (var m in wrong) kept.TryAdd(classes[m.Groups[1].Value], $"C# does not accept it ({m.Groups[3].Value}: {m.Groups[4].Value.Trim()}, line {m.Groups[2].Value} of the result)");
            tell($"C# does not accept {string.Join(", ", wrong.Select(m => classes[m.Groups[1].Value]).Distinct().Take(5))}");
            Spread();
        }
        Directory.Delete(Path.Combine(project, "obj"), true);
        var result = new Conversion(name, to, [.. code.Keys], [.. kept.Select(k => new Kept(k.Key, k.Value))]);
        File.WriteAllText(Path.Combine(to, "CONVERTED.md"), Describe(result, program));
        return result;
    }

    /// <summary>Makes a .vsix of a folder, which "Install from VSIX" in the editor takes.</summary>
    public static void Pack(string folder, string file)
    {
        File.Delete(file);
        using var zip = ZipFile.Open(file, ZipArchiveMode.Create);
        using (var types = new StreamWriter(zip.CreateEntry("[Content_Types].xml").Open()))
            types.Write("<?xml version=\"1.0\" encoding=\"utf-8\"?><Types xmlns=\"http://schemas.openxmlformats.org/package/2006/content-types\"><Default Extension=\"json\" ContentType=\"application/json\"/><Default Extension=\"cjs\" ContentType=\"application/javascript\"/></Types>");
        foreach (var f in Directory.EnumerateFiles(folder, "*", SearchOption.AllDirectories)) zip.CreateEntryFromFile(f, $"extension/{ProjectFiles.Slashes(Path.GetRelativePath(folder, f))}", CompressionLevel.Fastest);
    }

    /// <summary>One JavaScript file in C#. To run, it needs the project that <see cref="Convert"/> makes.</summary>
    public static string One(string file)
    {
        var made = "";
        try { OnDeepStack(() => made = JsToCs.Convert(File.ReadAllText(file))); }
        catch (NotConvertedException e) { throw new CodeSecException($"{file} cannot be converted: line {e.Line} has {e.Message}."); }
        catch (ParseErrorException e) { throw new CodeSecException($"{file} cannot be read as JavaScript: line {e.LineNumber}: {e.Description}"); }
        return Whole(Path.GetFileName(file), ClassName(Path.GetFileName(file)), made);
    }
    private static string ClassName(string file)
    {
        var c = Regex.Replace(Path.ChangeExtension(file, null), @"\W+", "_").Trim('_');
        return c == "" || char.IsDigit(c[0]) ? $"File_{c}" : char.ToUpperInvariant(c[0]) + c[1..]; // no word of C# begins like this
    }
    private static string Whole(string file, string name, string code) => $$"""
        // Converted from {{file}} by CodeSec. V is any value of JavaScript, see runtime/Js.cs.
        using System;
        using System.Collections.Generic;
        using static CodeSec.Js.Js;
        using Steps = CodeSec.Js.Steps;
        using V = CodeSec.Js.V;

        namespace Converted;

        internal static class {{name}}
        {
            public static void Run(V module, V exports, V require, V filename, V dirname)
            {
        {{code}}    }
        }

        """;

    private static string Describe(Conversion c, string program)
    {
        var s = new StringBuilder($"# {c.Name} in C#\n\nConverted by CodeSec. The C# code is in `csharp/src`. After a change to it, build it again with\n`dotnet build csharp -c Release -o csharp/bin`.\n\nVS Code only talks to Node.js, so it starts `{Host}`, and that starts `csharp/bin/{program}`. npm packages stay\nJavaScript and are used from C#. The original files are still here: other programs of the extension may need them.\n\n## Now C#\n\n");
        foreach (var f in c.Converted) s.Append($"- {f}\n");
        if (c.Kept.Count > 0) s.Append("\n## Still JavaScript\n\n");
        foreach (var k in c.Kept) s.Append($"- {k.File}: {k.Reason}\n");
        return s.ToString();
    }

    private static async Task<(bool Ok, string Output)> Build(string dotnet, string project, CancellationToken stop)
    {
        var start = new ProcessStartInfo(dotnet, ["build", project, "-c", "Release", "-o", Path.Combine(project, "bin"), "--nologo", "-v", "q", "-nodeReuse:false"]) { RedirectStandardOutput = true, RedirectStandardError = true, UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = project };
        start.Environment["DOTNET_CLI_UI_LANGUAGE"] = "en";
        using var p = Process.Start(start)!;
        using var ended = stop.Register(() => p.Kill(true));
        var (a, b) = (p.StandardOutput.ReadToEndAsync(CancellationToken.None), p.StandardError.ReadToEndAsync(CancellationToken.None));
        await p.WaitForExitAsync(CancellationToken.None);
        stop.ThrowIfCancellationRequested();
        return (p.ExitCode == 0, await a + await b);
    }

    /// <summary>The file that "require(name)" means, or null if it is not one of the extension's own JavaScript files.</summary>
    private static string? Resolve(string root, string file, string name)
    {
        var full = Path.GetFullPath(Path.Combine(root, Path.GetDirectoryName(file)!, name));
        foreach (var end in new[] { "", ".js", ".cjs", ".mjs", "/index.js" })
        {
            if (!File.Exists(full + end)) continue;
            var rel = ProjectFiles.Slashes(Path.GetRelativePath(root, full + end));
            return !rel.StartsWith("..", StringComparison.Ordinal) && !rel.Contains("node_modules/") && Path.GetExtension(rel) is ".js" or ".cjs" or ".mjs" ? rel : null;
        }
        return null;
    }
    /// <summary>Long chains of calls in packed files go deeper than a usual stack.</summary>
    private static void OnDeepStack(Action work)
    {
        Exception? failed = null;
        var t = new Thread(() => { try { work(); } catch (Exception e) { failed = e; } }, 512 << 20);
        t.Start();
        t.Join();
        if (failed is not null) System.Runtime.ExceptionServices.ExceptionDispatchInfo.Throw(failed);
    }
}
