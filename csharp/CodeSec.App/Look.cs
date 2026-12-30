using System.Text.Json.Nodes;

namespace CodeSec.App;

/// <summary>The look of vixcode.demoness.site and demoness.site. It is in the program (look/), as the pages in ui/ are the first CodeSec's too.</summary>
public static class Look
{
    private static readonly Dictionary<string, byte[]> All = typeof(Look).Assembly.GetManifestResourceNames().Where(n => n.StartsWith("look/", StringComparison.Ordinal)).ToDictionary(n => n, n =>
    {
        using var from = typeof(Look).Assembly.GetManifestResourceStream(n)!;
        using var to = new MemoryStream();
        from.CopyTo(to);
        return to.ToArray();
    });

    /// <summary>The files, by the address they have below a page's folder.</summary>
    public static Dictionary<string, byte[]> Files(string below) => All.ToDictionary(f => below + f.Key, f => f.Value);
    /// <summary>The colours for VS Code's workbench, see vscode-ui/src/main.js.</summary>
    public static JsonNode Colours => JsonNode.Parse(All["look/editor.json"])!;

    private static string Styled(string page, string file) => page.Replace("</head>", $"  <link rel=\"stylesheet\" href=\"look/{file}\">\n</head>");
    private const string Mark = "<img src=\"../build/icon.png\" alt=\"\" width=\"18\" height=\"18\">";
    /// <summary>One of the pages in ui/, with the name beside the sign in its title bar.</summary>
    public static string Page(string page) => Styled(page, "app.css").Replace(Mark, $"<div class=\"brand\">{Mark.Replace("18", "22")}<span>CodeSec</span></div>");
    /// <summary>The screens that look/chats.js puts into the chat screen, so that the side bar has one icon for all.</summary>
    public static readonly string[] Merged = ["claude", "generate"];
    /// <summary>The main page, with the chat screen that only this version has. Last, as it builds on what the page's own scripts made.</summary>
    public static string Index(string page) => Styled(Page(page), "claude.css").Replace("</body>", $"{string.Concat(new[] { "claude-log", "claude", "claude-terminal", "codex", "chats" }.Select(s => $"  <script src=\"look/{s}.js\"></script>\n"))}</body>");
    public static string Editor(string page) => Styled(page, "editor.css").Replace("</head>", "  <script src=\"look/editor-credit.js\"></script>\n</head>");
}
