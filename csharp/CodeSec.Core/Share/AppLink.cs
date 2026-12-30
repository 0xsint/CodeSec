using System.Text;
using System.Web;
using CodeSec.Core.Engine;
using CodeSec.Core.Project;

namespace CodeSec.Core.Share;

/// <summary>
/// Links that open CodeSec from a web page or a chat: codesec://open shows it, and codesec://join?link=… opens that shared project
/// in it. Any page can make such a link, so it only ever leads to a question.
/// </summary>
public static class AppLink
{
    public const string Scheme = "codesec";

    /// <summary>The address of a share. Somebody else made it, so anything else is refused.</summary>
    public static string? Share(string? text) =>
        Uri.TryCreate(text?.Trim(), UriKind.Absolute, out var u) && u.Scheme is "http" or "https" && u.UserInfo == "" && u.AbsolutePath == "/" && HttpUtility.ParseQueryString(u.Query)["token"] is { } token && token.Has(@"^[\w-]{6,64}$")
            ? $"{u.GetLeftPart(UriPartial.Authority)}/?token={token}" : null;
    public static string? TokenOf(string? text) => Share(text) is { } s ? s[(s.IndexOf("token=", StringComparison.Ordinal) + 6)..] : null;

    /// <summary>What a link asks for: only to open CodeSec, or to join the share with this address, which is "" if it cannot be one. Null for anything else.</summary>
    public static (bool Open, string Join)? Read(string text)
    {
        if (!text.Has($"^{Scheme}:", "i")) return null;
        if (!Uri.TryCreate(text, UriKind.Absolute, out var u) || !u.Host.Equals("join", StringComparison.OrdinalIgnoreCase)) return (true, "");
        return (false, Share(HttpUtility.ParseQueryString(u.Query)["link"]) ?? "");
    }
    /// <summary>What somebody typed or pasted: the share's own address, or the link made from it.</summary>
    public static string? ShareFrom(string typed) => Read(typed.TrimJs()) is { } link ? link.Join != "" ? link.Join : null : Share(typed.TrimJs());

    /// <summary>Tells the system that this program opens such links, or no longer. Only for this user.</summary>
    public static void Register(string scheme, bool on)
    {
        var exe = Environment.GetEnvironmentVariable("APPIMAGE") ?? Environment.ProcessPath!;
        if (OperatingSystem.IsWindows())
        {
            using var classes = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(@"Software\Classes");
            var command = $"\"{exe}\" \"%1\"";
            if (!on)
            {
                using var mine = classes.OpenSubKey($@"{scheme}\shell\open\command");
                if ((string?)mine?.GetValue("") == command) classes.DeleteSubKeyTree(scheme, false);
                return;
            }
            using var key = classes.CreateSubKey(scheme);
            key.SetValue("", $"URL:{scheme}");
            key.SetValue("URL Protocol", "");
            using var open = key.CreateSubKey(@"shell\open\command");
            open.SetValue("", command);
            return;
        }
        var folder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".local", "share", "applications");
        var file = Path.Combine(folder, $"codesec-link{(scheme == Scheme ? "" : $"-{scheme}")}.desktop");
        if (!on) { File.Delete(file); return; }
        var quoted = $"\"{exe.Swap(@"([""`$\\])", "g", m => $"\\{m.Value}").Replace("\\", @"\\").Replace("%", "%%")}\"";
        var text = $"[Desktop Entry]\nType=Application\nName=CodeSec\nExec={quoted} %u\nNoDisplay=true\nMimeType=x-scheme-handler/{scheme};\n";
        if (File.Exists(file) && File.ReadAllText(file) == text) return;
        Directory.CreateDirectory(folder);
        File.WriteAllText(file, text, new UTF8Encoding(false));
        if (Running.Which("xdg-mime") is { } mime) _ = Running.Start(mime, ["default", Path.GetFileName(file), $"x-scheme-handler/{scheme}"]);
    }
}
