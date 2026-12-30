using System.ComponentModel;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;

namespace CodeSec.Setup;

/// <summary>
/// "Open with CodeSec" in the first right-click menu of Windows 11. Explorer takes entries there only from a package, and a package only
/// from somebody whom the computer trusts, which takes the administrator's rights that the installer has. The key of the certificate is thrown away when the
/// package is built (scripts/explorer.js), so nothing else can ever be signed with it.
/// </summary>
public static class ExplorerMenu
{
    public const string Package = "CodeSec.ExplorerMenu.Cs", Subject = "CN=CodeSec Explorer Menu CS";
    public static bool Possible => OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000);
    // Explorer keeps the DLL open, and an update could not replace it in the app's own folder.
    private static string Copies => Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "CodeSec-cs", "explorer-menu");

    /// <summary>Null if it is there now, otherwise why it is not.</summary>
    public static string? Add(string folder, string exe)
    {
        var from = Path.Combine(folder, "explorer");
        var (msix, dll, cer) = (Path.Combine(from, "menu.msix"), Path.Combine(from, "codesec-menu.dll"), Path.Combine(from, "menu.cer"));
        if (!File.Exists(msix) || !File.Exists(dll) || !File.Exists(cer)) return "This installer was made without it.";
        try
        {
            var bytes = File.ReadAllBytes(cer);
            if (!Trusted(bytes)) Trust(bytes);
            var id = Print([.. File.ReadAllBytes(msix), .. File.ReadAllBytes(dll), .. Encoding.UTF8.GetBytes(exe)])[..16];
            var copy = Directory.CreateDirectory(Path.Combine(Copies, id)).FullName;
            foreach (var f in new[] { msix, dll }) if (Path.Combine(copy, Path.GetFileName(f)) is var to && !File.Exists(to)) File.Copy(f, to);
            File.WriteAllText(Path.Combine(copy, "app.txt"), exe); // the DLL reads it
            PowerShell($"Get-AppxPackage {Package} | Remove-AppxPackage; Add-AppxPackage -Path \"$env:CODESEC_MENU\\menu.msix\" -ExternalLocation $env:CODESEC_MENU", copy);
            Clean(id);
            return null;
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or SetupException or CryptographicException or Win32Exception) { return e.Message; }
    }

    public static void Remove()
    {
        if (!Directory.Exists(Copies)) return; // it never was there
        try { PowerShell($"Get-AppxPackage {Package} | Remove-AppxPackage", ""); } catch (Exception e) when (e is SetupException or Win32Exception) { return; }
        try { if (Ours().Count > 0) Untrust(); } catch (CryptographicException) { /* without an administrator's rights; its key is gone anyway */ }
        Clean(null);
    }
    private static void Clean(string? keep)
    {
        try
        {
            foreach (var d in Directory.GetDirectories(Copies)) if (Path.GetFileName(d) != keep) try { Directory.Delete(d, true); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* still open; the next time */ }
            foreach (var d in new[] { Copies, Path.GetDirectoryName(Copies)! }) if (!Directory.EnumerateFileSystemEntries(d).Any()) Directory.Delete(d);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException) { /* only a leftover */ }
    }

    /* ---- the certificate. "Trusted people" is for apps, not for websites, and covers this one certificate only. ---- */
    private static string Print(byte[] bytes) => Convert.ToHexString(SHA256.HashData(bytes));
    private static X509Store Store(OpenFlags how) { var s = new X509Store(StoreName.TrustedPeople, StoreLocation.LocalMachine); s.Open(how); return s; }
    private static List<X509Certificate2> Ours() { using var s = Store(OpenFlags.ReadOnly); return [.. s.Certificates.Where(c => c.Subject == Subject)]; }
    private static bool Trusted(byte[] cer) => Ours().Any(c => c.RawData.AsSpan().SequenceEqual(cer));
    private static void Trust(byte[] bytes)
    {
        using var cer = X509CertificateLoader.LoadCertificate(bytes);
        if (cer.Subject != Subject) throw new SetupException("The certificate is not the one of the menu.");
        Untrust(); // that of the version before
        using var s = Store(OpenFlags.ReadWrite);
        s.Add(cer);
    }
    private static void Untrust() { using var s = Store(OpenFlags.ReadWrite); foreach (var c in s.Certificates.Where(c => c.Subject == Subject).ToList()) s.Remove(c); }

    private static void PowerShell(string command, string menu)
    {
        var start = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe"), ["-NoProfile", "-NonInteractive", "-Command", $"$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; {command}"]) { UseShellExecute = false, CreateNoWindow = true, RedirectStandardError = true };
        start.Environment.Remove("PSModulePath"); // PowerShell 7 leaves one behind with which this one cannot load Appx
        start.Environment["CODESEC_MENU"] = menu;
        using var p = Process.Start(start)!;
        var said = p.StandardError.ReadToEndAsync();
        if (!p.WaitForExit(90_000)) { p.Kill(true); throw new SetupException("Windows took too long to add it."); }
        if (p.ExitCode != 0) throw new SetupException(said.Result.Trim() is { Length: > 300 } t ? t[..300] : said.Result.Trim());
    }
}
