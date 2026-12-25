using L = SimMaster.Core.LocalizationService;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace SimMaster.Core.Platform;

/// <summary>
/// macOS native service implementation with clean interfaces reserved for
/// host_processor_info / CGGetActiveDisplayList / CGWarpMouseCursorPosition.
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

    public ISystemCpuSampler CreateSystemCpuSampler() => new MacOsStubCpuSampler();
    public IHighResWaiter CreateHighResWaiter() => new SleepHighResWaiter();

    private sealed class SleepHighResWaiter : IHighResWaiter
    {
        public void WaitMilliseconds(double milliseconds) =>
            Thread.Sleep(Math.Max(1, (int)Math.Round(milliseconds)));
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

    public void ApplyNoActivateBottomMost(IntPtr nativeWindowHandle) { }

    public bool TryCenterCursorInWindow(IntPtr nativeWindowHandle, out int screenX, out int screenY)
    {
        // Reserved for CGWarpMouseCursorPosition
        screenX = 0;
        screenY = 0;
        return false;
    }

    public void ReleaseCursorLock() { }

    public bool TryGetCursorScreenPosition(out int screenX, out int screenY)
    {
        screenX = 0;
        screenY = 0;
        return false;
    }

    private sealed class MacOsStubCpuSampler : ISystemCpuSampler
    {
        // Reserved for host_processor_info(PROCESSOR_CPU_LOAD_INFO)
        public bool TrySampleSystemCpuPercent(out double systemCpuPercent, out double perfScaleFactor)
        {
            systemCpuPercent = 0.0;
            perfScaleFactor = 1.0;
            return false;
        }

        public void Dispose() { }
    }
}
