using System.Runtime.InteropServices;
using Microsoft.Win32;

namespace CodeSec.Setup;

/// <summary>The user's own PATH, in which cmd and PowerShell look for programs.</summary>
public static partial class UserPath
{
    [LibraryImport("user32.dll", EntryPoint = "SendMessageTimeoutW", StringMarshalling = StringMarshalling.Utf16)] private static partial nint SendMessageTimeout(nint window, uint message, nint w, string l, uint flags, uint timeout, out nint result);

    /// <summary>Adds the folder at the end, or takes it out. Everything else stays as it is written there, with its %variables%.</summary>
    public static void Set(string folder, bool there)
    {
        using var key = Registry.CurrentUser.CreateSubKey(Installer.PathKey);
        var old = key.GetValue("Path", "", RegistryValueOptions.DoNotExpandEnvironmentNames) as string ?? throw new SetupException("PATH of your Windows account is not a text.");
        var parts = old.Split(';').ToList();
        bool Same(string p) => p.Trim().Trim('"').TrimEnd('\\').Equals(folder, StringComparison.OrdinalIgnoreCase);
        if (there == parts.Any(Same)) return;
        if (there) { if (parts[^1].Length == 0) parts.RemoveAt(parts.Count - 1); parts.Add(folder); } else parts.RemoveAll(Same);
        var kind = key.GetValueNames().Contains("Path", StringComparer.OrdinalIgnoreCase) ? key.GetValueKind("Path") : RegistryValueKind.ExpandString;
        key.SetValue("Path", string.Join(';', parts), kind);
        // Explorer then gives the new one to the programs it starts. Windows that are open already keep the old one.
        _ = SendMessageTimeout(0xffff, 0x1A /* WM_SETTINGCHANGE */, 0, "Environment", 2 /* not to those that hang */, 3000, out _);
    }
}
