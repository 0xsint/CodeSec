using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;

namespace CodeSec.Core.Project;

/// <summary>
/// Secrets of the user, such as API keys, each in a file that only this user of the computer can read back. Windows encrypts them
/// itself. On Linux they are encrypted with a key in the desktop's keyring, which the program secret-tool reaches.
/// </summary>
public sealed class Vault(string folder)
{
    private const string Refused = "This system cannot encrypt the key.";
    private string FileOf(string name) => Path.Combine(folder, $"{name}.bin");
    private static readonly byte[] Purpose = Encoding.UTF8.GetBytes("CodeSec");

    public bool Has(string name) => File.Exists(FileOf(name));
    /// <summary>null if there is none, or it cannot be read here.</summary>
    public string? Read(string name)
    {
        try
        {
            var data = File.ReadAllBytes(FileOf(name));
            if (OperatingSystem.IsWindows()) return Encoding.UTF8.GetString(ProtectedData.Unprotect(data, Purpose, DataProtectionScope.CurrentUser));
            if (data.Length < 28 || Keyring(false) is not { } key) return null;
            var text = new byte[data.Length - 28];
            using var aes = new AesGcm(key, 16);
            aes.Decrypt(data.AsSpan(0, 12), data.AsSpan(28), data.AsSpan(12, 16), text);
            return Encoding.UTF8.GetString(text);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or CryptographicException) { return null; }
    }
    /// <summary>null or nothing removes it. Fails where nothing can be encrypted: it is never written as it is.</summary>
    public void Write(string name, string? secret)
    {
        if (string.IsNullOrEmpty(secret)) { File.Delete(FileOf(name)); return; }
        var text = Encoding.UTF8.GetBytes(secret);
        byte[] data;
        if (OperatingSystem.IsWindows()) data = ProtectedData.Protect(text, Purpose, DataProtectionScope.CurrentUser);
        else
        {
            var key = Keyring(true) ?? throw new CodeSecException(Refused);
            data = new byte[28 + text.Length];
            RandomNumberGenerator.Fill(data.AsSpan(0, 12));
            using var aes = new AesGcm(key, 16);
            aes.Encrypt(data.AsSpan(0, 12), text, data.AsSpan(28), data.AsSpan(12, 16));
        }
        Directory.CreateDirectory(folder);
        var temp = $"{FileOf(name)}.{Environment.ProcessId}.tmp"; // another window may read it at this moment
        File.WriteAllBytes(temp, data);
        if (!OperatingSystem.IsWindows()) File.SetUnixFileMode(temp, UnixFileMode.UserRead | UnixFileMode.UserWrite);
        for (var i = 0; ; i++)
        {
            try { File.Move(temp, FileOf(name), true); return; }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException && i < 6) { Thread.Sleep(5 << i); }
        }
    }

    private static byte[]? Keyring(bool make)
    {
        static (int Code, string Text) Tool(string? input, params string[] args)
        {
            try
            {
                using var p = Process.Start(new ProcessStartInfo("secret-tool", args) { UseShellExecute = false, RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true })!;
                _ = p.StandardError.ReadToEndAsync();
                if (input is not null) p.StandardInput.Write(input);
                p.StandardInput.Close();
                var text = p.StandardOutput.ReadToEndAsync();
                if (!p.WaitForExit(60_000)) { p.Kill(true); return (-1, ""); } // the user may have to unlock it first
                return (p.ExitCode, text.Result.Trim());
            }
            catch (Exception e) when (e is System.ComponentModel.Win32Exception or IOException) { return (-1, ""); }
        }
        static byte[]? Key(string text) { var b = new byte[32]; return Convert.TryFromBase64String(text, b, out var n) && n == 32 ? b : null; }
        if (Key(Tool(null, "lookup", "app", "codesec").Text) is { } there) return there;
        if (!make) return null;
        var made = RandomNumberGenerator.GetBytes(32);
        Tool(Convert.ToBase64String(made), "store", "--label=CodeSec", "app", "codesec");
        return Key(Tool(null, "lookup", "app", "codesec").Text) is { } kept && kept.AsSpan().SequenceEqual(made) ? kept : null; // not just that it said so
    }
}
