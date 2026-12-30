using System.Diagnostics;
using System.Runtime.InteropServices;

namespace CodeSec.App;

/// <summary>Ends a program when this one ends, however that happens: Windows closes the job with us, and that ends what is in it.</summary>
internal static class Together
{
    private const uint KillOnClose = 0x2000;
    private const int ExtendedLimits = 9;
    private static readonly Lazy<nint> Job = new(() =>
    {
        var job = CreateJobObjectW(0, null);
        var limits = new Limits { Flags = KillOnClose };
        if (job == 0 || !SetInformationJobObject(job, ExtendedLimits, ref limits, Marshal.SizeOf<Limits>())) return 0;
        return job;
    });

    /// <summary>Where it cannot be done, the program still ends when the app is closed as usual.</summary>
    public static void Bind(Process p)
    {
        if (!OperatingSystem.IsWindows() || Job.Value == 0) return;
        try { AssignProcessToJobObject(Job.Value, p.Handle); } catch (InvalidOperationException) { /* it has ended */ }
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Limits
    {
        public long PerProcessTime, PerJobTime;
        public uint Flags;
        public nuint MinimumSet, MaximumSet;
        public uint ActiveProcesses;
        public nuint Affinity;
        public uint Priority, Scheduling;
        public ulong ReadCount, WriteCount, OtherCount, ReadBytes, WriteBytes, OtherBytes;
        public nuint ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] private static extern nint CreateJobObjectW(nint security, string? name);
    [DllImport("kernel32.dll")] private static extern bool SetInformationJobObject(nint job, int kind, ref Limits limits, int size);
    [DllImport("kernel32.dll")] private static extern bool AssignProcessToJobObject(nint job, nint process);
}
