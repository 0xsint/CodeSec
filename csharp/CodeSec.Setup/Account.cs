using System.Runtime.InteropServices;
using System.Security.Principal;
using Microsoft.Win32.SafeHandles;

namespace CodeSec.Setup;

/// <summary>
/// Somebody who is no administrator can give the password of one, and this program then runs as that account. It would install CodeSec
/// there, where the person at the computer never finds it.
/// </summary>
public static partial class Account
{
    [LibraryImport("user32.dll")] private static partial nint GetShellWindow();
    [LibraryImport("user32.dll")] private static partial uint GetWindowThreadProcessId(nint window, out uint process);
    [LibraryImport("kernel32.dll")] private static partial SafeProcessHandle OpenProcess(uint access, [MarshalAs(UnmanagedType.Bool)] bool inherit, uint id);
    [LibraryImport("advapi32.dll")] [return: MarshalAs(UnmanagedType.Bool)] private static partial bool OpenProcessToken(SafeProcessHandle process, uint access, out SafeAccessTokenHandle token);

    /// <summary>Whose desktop this is; null if there is none, as in a service.</summary>
    private static WindowsIdentity? AtTheDesktop()
    {
        if (GetShellWindow() is not (not 0 and var shell)) return null;
        _ = GetWindowThreadProcessId(shell, out var id);
        using var process = OpenProcess(0x1000 /* PROCESS_QUERY_LIMITED_INFORMATION */, false, id);
        if (process.IsInvalid || !OpenProcessToken(process, 0xA /* TOKEN_QUERY | TOKEN_DUPLICATE */, out var token)) return null;
        using (token) return new WindowsIdentity(token.DangerousGetHandle());
    }

    public static void Check()
    {
        using var person = AtTheDesktop();
        using var me = WindowsIdentity.GetCurrent();
        if (person is not null && person.User != me.User) throw new SetupException($"Windows runs this as {me.Name}, but {person.Name} is signed in, and CodeSec belongs to one account. Sign in to Windows as {me.Name}, or make {person.Name} an administrator, then try again.");
    }
}
