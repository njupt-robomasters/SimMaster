namespace SimMaster.Core.Platform;

public interface IHighResWaiter : IDisposable
{
    void WaitMilliseconds(double milliseconds);
}

public interface ISystemCpuSampler : IDisposable
{
    /// <summary>
    /// Samples overall host CPU utilization (0..100%) matching the OS system monitor
    /// (Windows Task Manager % Processor Utility via PDH; Linux /proc/stat; macOS fallback),
    /// and returns an optional frequency/utility performance scale factor (1.0 when unavailable)
    /// for calibrating process CPU share against host utilization.
    /// </summary>
    bool TrySampleSystemCpuPercent(out double systemCpuPercent, out double perfScaleFactor);
}

/// <summary>
/// Unified cross-platform native services abstraction layer.
/// All OS-specific P/Invoke, shell commands, D-Bus, and native probes live exclusively under
/// src/SimMaster.Core/Platform/ so UI and business layers remain 100% OS-agnostic.
/// </summary>
public interface IPlatformServices
{
    string ProbeOsVersionSummary();

    bool SupportsWsl { get; }

    /// <summary>
    /// Opens the OS file manager to the file's containing directory and highlights/selects the file
    /// (Windows explorer /select, macOS open -R, Linux D-Bus FileManager1.ShowItems -> xdg-open fallback).
    /// NEVER launches a text editor on the file itself.
    /// </summary>
    bool RevealFileInFileManager(string filePath);

    bool OpenDirectory(string directoryPath);
    bool OpenUrl(string url);

    ISystemCpuSampler CreateSystemCpuSampler();
    IHighResWaiter CreateHighResWaiter();
    bool TryReadSystemMemoryGb(out double usedGb, out double totalGb);
    string ProbeCpuModel();
    (int Width, int Height, int RefreshHz) ProbePrimaryDisplayMode();
    IReadOnlyList<DisplayDeviceInfo> ProbeAllDisplays(int fallbackW, int fallbackH, int fallbackHz);
    IReadOnlyList<StorageDriveInfo> ProbeStorageDrives(string? appRootPath);

    void ApplyNoActivateBottomMost(IntPtr nativeWindowHandle);
    bool TryCenterCursorInWindow(IntPtr nativeWindowHandle, out int screenX, out int screenY);
    void ReleaseCursorLock();
    bool TryGetCursorScreenPosition(out int screenX, out int screenY);
}
