using System.Collections.Concurrent;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace SimMaster.Core.Platform;

/// <summary>Bind simulator children to the host even if managed cleanup cannot run.</summary>
public static class ChildProcessGuard
{
    private static readonly Lazy<SafeFileHandle> Job = new(CreateJob);
    private static readonly Lazy<BlockingCollection<Action>> LinuxStarts = new(CreateLaunchQueue);

    public static Process Start(ProcessStartInfo info)
    {
        var process = new Process { StartInfo = info };
        try
        {
            Start(process);
            return process;
        }
        catch
        {
            process.Dispose();
            throw;
        }
    }

    public static void Start(Process process)
    {
        var info = process.StartInfo;
        if (info.UseShellExecute || info.Arguments.Length != 0)
            throw new ArgumentException("Guarded children require ArgumentList and direct execution.");

        if (OperatingSystem.IsLinux())
        {
            var helper = Path.Combine(AppContext.BaseDirectory, "sim-child");
            // Test hosts run outside runtime/app or runtime/engine. Renode and render are siblings.
            if (!File.Exists(helper) && Path.IsPathFullyQualified(info.FileName))
            {
                var dir = Path.GetDirectoryName(info.FileName)!;
                var engineSibling = Path.GetFullPath(Path.Combine(dir, "../engine/sim-child"));
                helper = File.Exists(engineSibling)
                    ? engineSibling
                    : Path.GetFullPath(Path.Combine(dir, "../app/sim-child"));
            }
            if (!File.Exists(helper)) throw new FileNotFoundException("Missing Linux child launcher.", helper);
            info.ArgumentList.Insert(0, info.FileName);
            info.ArgumentList.Insert(0, Environment.ProcessId.ToString(CultureInfo.InvariantCulture));
            info.FileName = helper;
            var started = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            LinuxStarts.Value.Add(() =>
            {
                try
                {
                    if (!process.Start()) throw new IOException("Child process did not start.");
                    started.SetResult();
                }
                catch (Exception ex) { started.SetException(ex); }
            });
            started.Task.GetAwaiter().GetResult();
            return;
        }

        var job = OperatingSystem.IsWindows() ? Job.Value : null;
        if (!process.Start()) throw new IOException($"Failed to start {info.FileName}.");
        if (job is null || AssignProcessToJobObject(job, process.SafeHandle)) return;
        var error = new Win32Exception(Marshal.GetLastWin32Error());
        if (!process.HasExited) process.Kill(entireProcessTree: true);
        throw error;
    }

    // PR_SET_PDEATHSIG follows the *creating thread*. A retiring pool worker must
    // never terminate a live board. Keep one OS thread for launches until host exit.
    private static BlockingCollection<Action> CreateLaunchQueue()
    {
        var queue = new BlockingCollection<Action>();
        var thread = new Thread(() =>
        {
            foreach (var start in queue.GetConsumingEnumerable()) start();
        }) { IsBackground = true, Name = "SimMaster child launcher" };
        thread.Start();
        return queue;
    }

    public static void PrioritizeRealtimeWorker(Process process, Action<string>? log)
    {
        if (!OperatingSystem.IsWindows()) return;
        try { process.PriorityClass = ProcessPriorityClass.AboveNormal; }
        catch (Exception e) when (e is Win32Exception or InvalidOperationException)
        { log?.Invoke(e.Message); }
    }

    // The reader belongs to this pump until EOF. On Windows .NET 8 redirects
    // stdout/stderr to synchronous files. ReadLineAsync on each of them would
    // park a pool worker for the lifetime of the child, starving socket accepts.
    // Keep true asynchronous pipes on their native completion path.
    public static Task DrainLinesAsync(StreamReader reader, Action<string> receive)
    {
        if (reader.BaseStream is FileStream { IsAsync: false })
        {
            return Task.Factory.StartNew(() =>
            {
                using (reader)
                    while (reader.ReadLine() is { } line) receive(line);
            }, CancellationToken.None, TaskCreationOptions.LongRunning, TaskScheduler.Default);
        }
        return ReadPipeAsync();

        async Task ReadPipeAsync()
        {
            using (reader)
                while (await reader.ReadLineAsync().ConfigureAwait(false) is { } line) receive(line);
        }
    }

    // On Windows Process.Refresh + WorkingSet64 can rebuild the system process
    // snapshot. The lockstep worker only needs RSS for a single, known child.
    public static long ReadWorkingSetBytes(Process process)
    {
        if (!OperatingSystem.IsWindows())
        {
            process.Refresh();
            return process.WorkingSet64;
        }
        if (!K32GetProcessMemoryInfo(process.SafeHandle, out var counters, Marshal.SizeOf<ProcessMemoryCounters>()))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        return checked((long)counters.WorkingSetSize);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ProcessMemoryCounters
    {
        public uint Size, PageFaultCount;
        public nuint PeakWorkingSetSize, WorkingSetSize;
        public nuint QuotaPeakPagedPoolUsage, QuotaPagedPoolUsage;
        public nuint QuotaPeakNonPagedPoolUsage, QuotaNonPagedPoolUsage;
        public nuint PagefileUsage, PeakPagefileUsage;
    }

    [DllImport("kernel32.dll", ExactSpelling = true, SetLastError = true)]
    private static extern bool K32GetProcessMemoryInfo(SafeProcessHandle process,
        out ProcessMemoryCounters counters, int size);

    // The non-inheritable job handle stays rooted for the lifetime of this host.
    private static SafeFileHandle CreateJob()
    {
        const int extendedLimitInformation = 9;
        const uint killOnJobClose = 0x2000;
        var job = CreateJobObjectW(IntPtr.Zero, null);
        if (job.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
        var limits = new ExtendedLimits { LimitFlags = killOnJobClose };
        if (SetInformationJobObject(job, extendedLimitInformation, ref limits, Marshal.SizeOf<ExtendedLimits>()))
            return job;
        var error = new Win32Exception(Marshal.GetLastWin32Error());
        job.Dispose();
        throw error;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct ExtendedLimits
    {
        public long ProcessTime, JobTime;
        public uint LimitFlags;
        public nuint MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcessLimit;
        public nuint Affinity;
        public uint PriorityClass, SchedulingClass;
        public ulong ReadOps, WriteOps, OtherOps, ReadBytes, WriteBytes, OtherBytes;
        public nuint ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern SafeFileHandle CreateJobObjectW(IntPtr attributes, string? name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(SafeFileHandle job, int kind, ref ExtendedLimits limits, int size);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(SafeFileHandle job, SafeProcessHandle process);
}
