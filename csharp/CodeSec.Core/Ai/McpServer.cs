using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Ai;

public sealed record McpTool(string Name, string Title, string Description, JsonObject Input, bool ReadOnly = false);

/// <summary>Answers the messages of the Model Context Protocol, however they arrive.</summary>
public sealed class McpTools(string name, IReadOnlyList<McpTool> tools, Func<string, JsonObject, Task<object>> run)
{
    private static readonly string[] Versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

    private static McpTool Tool(string name, string title, string about, params string[] args)
    {
        // "name" is needed, "name?" is not; a description may follow after a colon.
        var (props, needed) = (new JsonObject(), new JsonArray());
        foreach (var arg in args)
        {
            var parts = arg.Split(':', 2);
            var key = parts[0].TrimEnd('?');
            var p = new JsonObject { ["type"] = "string" };
            if (key == "shell") p["enum"] = new JsonArray([.. Shell.Names.Select(n => (JsonNode)n)]);
            if (parts.Length > 1) p["description"] = parts[1];
            props[key] = p;
            if (!parts[0].EndsWith('?')) needed.Add(key);
        }
        var input = new JsonObject { ["type"] = "object", ["properties"] = props, ["additionalProperties"] = false };
        if (needed.Count > 0) input["required"] = needed;
        return new(name, title, about, input);
    }

    /// <summary>What an outside program may do with the open project.</summary>
    public static readonly McpTool[] Project = [
        Tool("list_files", "List files", "Lists the file/folder tree of the open CodeSec project (or a subfolder of it).", "path?:Subfolder to list, relative to the project root. Omit for the whole project."),
        Tool("read_file", "Read file", "Reads a text file from the open project.", "path:Path relative to the project root."),
        Tool("write_file", "Write file", "Overwrites an existing file in the open project with new content.", "path", "content"),
        Tool("create_file", "Create file", "Creates a new file (and any missing parent folders) in the open project. Fails if it already exists.", "path", "content?"),
        Tool("create_folder", "Create folder", "Creates a new folder (and any missing parent folders) in the open project.", "path"),
        Tool("move_path", "Move or rename", "Moves or renames a file or folder within the open project. Fails if the destination already exists.", "from", "to"),
        Tool("copy_path", "Copy", "Copies a file or folder within the open project. Fails if the destination already exists.", "from", "to"),
        Tool("delete_path", "Delete", "Permanently deletes a file or folder in the open project. There is no undo.", "path"),
        Tool("run_command", "Run command", "Runs a shell command in the open project's root folder and returns its output. This executes for real, on the user's own machine.", "command", "shell?"),
        Tool("build_project", "Build project", "Runs the project's configured (or auto-detected) build command and returns its output. Executes for real, on the user's own machine."),
        Tool("test_project", "Test project", "Runs the project's configured (or auto-detected) test command and returns its output. Executes for real, on the user's own machine."),
        Tool("scan_project", "Scan for vulnerabilities", "Runs CodeSec's own static-analysis scanner over the open project and returns findings per file."),
    ];

    public static JsonObject Error(JsonNode? id, int code, string message) => new() { ["jsonrpc"] = "2.0", ["id"] = id?.DeepClone(), ["error"] = new JsonObject { ["code"] = code, ["message"] = message } };

    /// <summary>What is wrong with the arguments of a call, or null.</summary>
    private static string? Wrong(McpTool tool, JsonObject args)
    {
        var props = tool.Input["properties"] as JsonObject ?? [];
        foreach (var n in tool.Input["required"] as JsonArray ?? []) if (args[(string)n!] is null) return $"{n} is missing";
        foreach (var (key, value) in args)
        {
            if (props[key] is not { } p) continue;
            if (value?.GetValueKind() != JsonValueKind.String) return $"{key} must be a text";
            if (p["enum"] is JsonArray only && !only.Any(o => (string)o! == (string)value!)) return $"{key} must be one of {string.Join(", ", only)}";
        }
        return null;
    }

    /// <summary>null for a message that gets no answer.</summary>
    public async Task<JsonObject?> Handle(JsonNode? message)
    {
        if (message is not JsonObject m || m["method"] is not JsonValue v || !v.TryGetValue<string>(out var method)) return message is JsonObject o && (o.ContainsKey("result") || o.ContainsKey("error")) ? null : Error(null, -32600, "Invalid Request");
        if (!m.TryGetPropertyValue("id", out var id)) return null;
        JsonObject Result(object value) => new() { ["jsonrpc"] = "2.0", ["id"] = id?.DeepClone(), ["result"] = JsonSerializer.SerializeToNode(value, Report.Line) };
        static object Said(string text, bool error = false) => error ? new { content = new[] { new { type = "text", text } }, isError = true } : new { content = new[] { new { type = "text", text } } };
        switch (method)
        {
            case "initialize":
                var asked = (string?)m["params"]?["protocolVersion"];
                return Result(new { protocolVersion = Versions.Contains(asked) ? asked : Versions[0], capabilities = new { tools = new { } }, serverInfo = new { name, version = "0.1.0" } });
            case "ping": return Result(new { });
            case "tools/list": return Result(new { tools = tools.Select(t => new { t.Name, t.Title, t.Description, inputSchema = t.Input, annotations = new { readOnlyHint = t.ReadOnly } }) });
            case "tools/call":
                var wanted = (string?)m["params"]?["name"];
                if (tools.FirstOrDefault(t => t.Name == wanted) is not { } tool) return Error(id, -32602, $"Tool {wanted} not found");
                var args = m["params"]!["arguments"] as JsonObject ?? [];
                if (Wrong(tool, args) is { } wrong) return Result(Said($"Error: {wrong}", true));
                try { return Result(Said(await run(tool.Name, args) is var r && r is string s ? s : JsonSerializer.Serialize(r, Report.Json))); }
                catch (Exception e) { return Result(Said($"Error: {e.Message}", true)); }
            default: return Error(id, -32601, "Method not found");
        }
    }
}

/// <summary>Offers the tools to a program on this computer that knows the token. Nothing else can reach it.</summary>
public sealed class McpServer : IDisposable
{
    private const int MaxBody = 10 * 1024 * 1024;
    private readonly HttpListener listener = new();
    private readonly McpTools tools;
    public int Port { get; }
    public string Token { get; }
    public static string NewToken() => Convert.ToBase64String(RandomNumberGenerator.GetBytes(18)).Replace('+', '-').Replace('/', '_');

    public McpServer(McpTools tools, string token, int port)
    {
        (this.tools, Token) = (tools, token);
        if (port == 0) { using var free = new System.Net.Sockets.TcpListener(IPAddress.Loopback, 0); free.Start(); port = ((IPEndPoint)free.LocalEndpoint).Port; }
        Port = port;
        foreach (var host in (string[])["127.0.0.1", "localhost"]) listener.Prefixes.Add($"http://{host}:{port}/");
        listener.Start();
        _ = Loop();
    }

    private async Task Loop()
    {
        while (listener.IsListening)
        {
            HttpListenerContext c;
            try { c = await listener.GetContextAsync(); } catch (Exception e) when (e is HttpListenerException or ObjectDisposedException or InvalidOperationException) { return; }
            _ = Task.Run(async () => { try { await Answer(c); } catch (Exception e) when (e is HttpListenerException or IOException or ObjectDisposedException or InvalidOperationException) { /* it hung up */ } finally { try { c.Response.Close(); } catch (Exception e) when (e is HttpListenerException or InvalidOperationException) { /* likewise */ } } });
        }
    }

    private bool Knows(HttpListenerRequest r)
    {
        var said = JsRegex.Get(@"^Bearer\s+(.+)$", "i").Match(r.Headers["Authorization"] ?? "") is { Success: true } m ? m.Groups[1].Value : r.QueryString["token"] ?? "";
        return CryptographicOperations.FixedTimeEquals(Encoding.UTF8.GetBytes(said), Encoding.UTF8.GetBytes(Token));
    }

    private async Task Answer(HttpListenerContext c)
    {
        var (q, r) = (c.Request, c.Response);
        async Task Say(int status, JsonNode body)
        {
            r.StatusCode = status;
            r.ContentType = "application/json";
            await r.OutputStream.WriteAsync(Encoding.UTF8.GetBytes(body.ToJsonString(Report.Line)));
        }
        if (q.Url?.AbsolutePath != "/mcp") { r.StatusCode = 404; return; }
        if (!Knows(q)) { await Say(401, McpTools.Error(null, -32001, "Unauthorized")); return; }
        if (q.HttpMethod != "POST") { await Say(405, McpTools.Error(null, -32000, "Method not allowed. Use POST.")); return; }
        using var body = new MemoryStream();
        var part = new byte[65536];
        while (await q.InputStream.ReadAsync(part) is > 0 and var n) { body.Write(part, 0, n); if (body.Length > MaxBody) { await Say(413, McpTools.Error(null, -32600, "Request body too large.")); return; } }
        JsonNode? message;
        try { message = JsonNode.Parse(body.ToArray()); } catch (JsonException e) { await Say(400, McpTools.Error(null, -32700, $"Invalid JSON: {e.Message}")); return; }
        if (message is JsonArray many)
        {
            var answers = new JsonArray();
            foreach (var one in many) if (await tools.Handle(one) is { } a) answers.Add((JsonNode)a);
            if (answers.Count > 0) await Say(200, answers); else r.StatusCode = 202;
        }
        else if (await tools.Handle(message) is { } answer) await Say(200, answer);
        else r.StatusCode = 202;
    }

    public void Dispose() => listener.Close();
}
