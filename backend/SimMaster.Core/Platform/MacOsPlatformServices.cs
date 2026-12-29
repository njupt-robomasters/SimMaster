using L = SimMaster.Core.LocalizationService;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace SimMaster.Core.Platform;

/// <summary>
/// macOS native service implementation with clean interfaces reserved for
/// CGGetActiveDisplayList / CGWarpMouseCursorPosition.
/// </summary>
internal sealed class MacOsPlatformServices : IPlatformServices
{
    public string ProbeOsVersionSummary() =>
        $"{RuntimeInformation.OSDescription.Trim()} ({RuntimeInformation.OSArchitecture.ToString().ToLowerInvariant()})";

    public bool SupportsWsl => false;

    public bool RevealFileInFileManager(string filePath)
    {
        if (string.IsNullOrWhiteSpace(filePath)) return false;
        try
        {
            var fullPath = Path.GetFullPath(filePath);
            if (File.Exists(fullPath))
            {
                var psi = new ProcessStartInfo("open") { UseShellExecute = false };
                psi.ArgumentList.Add("-R");
                psi.ArgumentList.Add(fullPath);
                Process.Start(psi);
                return true;
            }
            var dir = Path.GetDirectoryName(fullPath);
            return !string.IsNullOrWhiteSpace(dir) && OpenDirectory(dir);
        }
        catch
        {
            return false;
        }
    }

    public bool OpenDirectory(string directoryPath)
    {
        if (string.IsNullOrWhiteSpace(directoryPath)) return false;
        try
        {
            Directory.CreateDirectory(directoryPath);
            var psi = new ProcessStartInfo("open") { UseShellExecute = false };
            psi.ArgumentList.Add(Path.GetFullPath(directoryPath));
            Process.Start(psi);
            return true;
        }
        catch
        {
            return false;
        }
    }

    public bool OpenUrl(string url)
    {
        if (string.IsNullOrWhiteSpace(url)) return false;
        try
        {
            var psi = new ProcessStartInfo("open") { UseShellExecute = false };
            psi.ArgumentList.Add(url);
            Process.Start(psi);
            return true;
        }
        catch
        {
            return false;
        }
    }

    public ISystemCpuSampler CreateSystemCpuSampler() => new MacOsCpuSampler();
    public IHighResWaiter CreateHighResWaiter() => new MachWaiter();

    private sealed class MachWaiter : IHighResWaiter
    {
        private const string LibSystem = "libSystem.B.dylib";
        [StructLayout(LayoutKind.Sequential)]
        private struct Timebase { public uint Numerator; public uint Denominator; }

        [DllImport(LibSystem)] private static extern int mach_timebase_info(out Timebase info);
        [DllImport(LibSystem)] private static extern ulong mach_absolute_time();
        [DllImport(LibSystem)] private static extern int mach_wait_until(ulong deadline);

        private readonly double ticksPerMs;

        public MachWaiter()
        {
            if (mach_timebase_info(out var info) != 0 || info.Numerator == 0)
                throw new InvalidOperationException("Cannot read mach timebase.");
            ticksPerMs = 1_000_000.0 * info.Denominator / info.Numerator;
        }

        public void WaitMilliseconds(double milliseconds)
        {
            if (milliseconds > 0) mach_wait_until(mach_absolute_time() + (ulong)(milliseconds * ticksPerMs));
        }

        public void Dispose() { }
    }

    public bool TryReadSystemMemoryGb(out double usedGb, out double totalGb)
    {
        // Reserved for sysctl("hw.memsize") + host_statistics64(HOST_VM_INFO64)
        usedGb = 0;
        totalGb = 0;
        return false;
    }

    public string ProbeCpuModel()
    {
        // Reserved for sysctl -n machdep.cpu.brand_string
        return L.Format("linuxPlatformServices.CpuThreads", RuntimeInformation.ProcessArchitecture, Environment.ProcessorCount);
    }

    public (int Width, int Height, int RefreshHz) ProbePrimaryDisplayMode() => (1920, 1080, 60);

    public IReadOnlyList<DisplayDeviceInfo> ProbeAllDisplays(int fallbackW, int fallbackH, int fallbackHz)
    {
        // Reserved for CGGetActiveDisplayList + CGDisplayCopyDisplayMode
        return [new DisplayDeviceInfo(L.Get("linuxPlatformServices.Display1"), fallbackW, fallbackH, fallbackHz, 100, IsPrimary: true)];
    }

    public IReadOnlyList<StorageDriveInfo> ProbeStorageDrives(string? appRootPath)
    {
        var list = new List<StorageDriveInfo>();
        string? appRootDrive = null;
        try
        {
            if (!string.IsNullOrWhiteSpace(appRootPath))
                appRootDrive = Path.GetPathRoot(Path.GetFullPath(appRootPath));
        }
        catch { }

        try
        {
            foreach (var d in DriveInfo.GetDrives())
            {
                try
                {
                    if (!d.IsReady || d.TotalSize <= 0) continue;
                    if (d.DriveType is not (DriveType.Fixed or DriveType.Removable)) continue;
                    var totalGb = d.TotalSize / (1024.0 * 1024.0 * 1024.0);
                    var availGb = d.AvailableFreeSpace / (1024.0 * 1024.0 * 1024.0);
                    var isApp = !string.IsNullOrEmpty(appRootDrive)
                        && string.Equals(d.Name, appRootDrive, StringComparison.OrdinalIgnoreCase);
                    list.Add(new StorageDriveInfo(d.Name, availGb, totalGb, isApp));
                }
                catch { }
            }
        }
        catch { }

        return list.OrderBy(x => x.Name, StringComparer.OrdinalIgnoreCase).ToList();
    }

    private sealed class MacOsCpuSampler : ISystemCpuSampler
    {
        // Darwin host_cpu_load_info_t reports cumulative natural_t (uint32)
        // ticks for user, system, idle and nice, summed over all logical cores.
        private const int HostCpuLoadInfo = 3;
        private const string LibSystem = "libSystem.B.dylib";

        [StructLayout(LayoutKind.Sequential)]
        private struct Ticks { public uint User, System, Idle, Nice; }

        [DllImport(LibSystem)] private static extern uint mach_host_self();
        [DllImport(LibSystem)] private static extern uint mach_task_self();
        [DllImport(LibSystem)] private static extern int mach_port_deallocate(uint task, uint name);
        [DllImport(LibSystem)] private static extern int host_statistics(uint host, int flavor, out Ticks info, ref uint count);

        private uint host = mach_host_self();
        private Ticks? previous;

        public bool TrySampleSystemCpuPercent(out double systemCpuPercent, out double perfScaleFactor)
        {
            systemCpuPercent = 0;
            perfScaleFactor = 1;
            uint count = 4;
            if (host == 0 || host_statistics(host, HostCpuLoadInfo, out var next, ref count) != 0 || count != 4)
                return false;
            var saved = previous;
            previous = next;
            if (saved is not { } old) return false;
            // Each individual counter can wrap between consecutive samples.
            ulong busy = unchecked((ulong)(next.User - old.User) + (next.System - old.System) + (next.Nice - old.Nice));
            ulong total = busy + unchecked(next.Idle - old.Idle);
            if (total == 0) return false;
            systemCpuPercent = busy * 100.0 / total;
            return true;
        }

        public void Dispose()
        {
            if (host != 0) mach_port_deallocate(mach_task_self(), host);
            host = 0;
        }
    }
}
