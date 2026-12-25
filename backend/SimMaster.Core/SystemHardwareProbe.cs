using L = SimMaster.Core.LocalizationService;
using System.Runtime.InteropServices;
using SimMaster.Core.Platform;

namespace SimMaster.Core;

public sealed record FrameRateOption(int TargetFps, string Label, bool IsScreenMax);

public sealed record DisplayDeviceInfo(
    string Name,
    int Width,
    int Height,
    int RefreshHz,
    int ScalePercent,
    bool IsPrimary);

public sealed record StorageDriveInfo(
    string Name,
    double AvailableGb,
    double TotalGb,
    bool IsAppDrive);

public sealed record StaticSystemConfig(
    string OsSummary,
    string CpuModel,
    int CpuLogicalCores,
    double TotalMemoryGb,
    int PrimaryScreenWidth,
    int PrimaryScreenHeight,
    int PrimaryScreenRefreshHz,
    string DotNetRuntime,
    IReadOnlyList<DisplayDeviceInfo> Displays);

public static class SystemHardwareProbe
{
    private static readonly object CacheLock = new();
    private static StaticSystemConfig? _cached;
    private static IReadOnlyList<StorageDriveInfo>? _cachedDrives;
    private static string? _cachedDrivesAppRoot;

    public static StaticSystemConfig GetStaticConfig()
    {
        lock (CacheLock)
        {
            return _cached ??= ProbeInternal();
        }
    }

    public static StaticSystemConfig? TryGetCachedStaticConfig()
    {
        lock (CacheLock)
        {
            return _cached;
        }
    }

    public static Task WarmUpAsync(string? appRootPath = null) =>
        Task.Run(() =>
        {
            _ = GetStaticConfig();
            _ = ProbeStorageDrivesAndCache(appRootPath);
        });

    public static IReadOnlyList<StorageDriveInfo> GetCachedStorageDrives(string? appRootPath = null)
    {
        lock (CacheLock)
        {
            if (_cachedDrives is not null
                && (string.IsNullOrWhiteSpace(appRootPath)
                    || string.Equals(_cachedDrivesAppRoot, appRootPath, StringComparison.OrdinalIgnoreCase)))
            {
                return _cachedDrives;
            }
            return _cachedDrives ?? [];
        }
    }

    public static Task<IReadOnlyList<StorageDriveInfo>> ProbeStorageDrivesAsync(string? appRootPath = null) =>
        Task.Run(() => ProbeStorageDrivesAndCache(appRootPath));

    private static IReadOnlyList<StorageDriveInfo> ProbeStorageDrivesAndCache(string? appRootPath)
    {
        var drives = ProbeStorageDrives(appRootPath);
        lock (CacheLock)
        {
            _cachedDrives = drives;
            _cachedDrivesAppRoot = appRootPath;
        }
        return drives;
    }

    public static IReadOnlyList<FrameRateOption> BuildAvailableFrameRateOptions(int screenMaxHz)
    {
        var maxHz = Math.Clamp(screenMaxHz, 30, 360);
        var list = new List<FrameRateOption>(4);

        foreach (var preset in new[] { 30, 60, 120 })
        {
            if (preset < maxHz)
            {
                list.Add(new FrameRateOption(preset, $"{preset} FPS", false));
            }
        }

        list.Add(new FrameRateOption(0, L.Format("systemHardwareProbe.FpsDisplayLimit", maxHz), true));
        return list;
    }

    public static int ResolveEffectiveFpsCap(int configuredTargetFps, int screenMaxHz)
    {
        var maxHz = Math.Clamp(screenMaxHz, 30, 360);
        if (configuredTargetFps <= 0) return maxHz;
        return Math.Clamp(configuredTargetFps, 30, maxHz);
    }

    public static IReadOnlyList<StorageDriveInfo> ProbeStorageDrives(string? appRootPath = null) =>
        PlatformServices.Current.ProbeStorageDrives(appRootPath);

    public static IReadOnlyList<DisplayDeviceInfo> ProbeAllDisplays(int fallbackW = 1920, int fallbackH = 1080, int fallbackHz = 60) =>
        PlatformServices.Current.ProbeAllDisplays(fallbackW, fallbackH, fallbackHz);

    private static StaticSystemConfig ProbeInternal()
    {
        var platform = PlatformServices.Current;
        var os = platform.ProbeOsVersionSummary();
        var cpuModel = platform.ProbeCpuModel();
        var cores = Math.Max(1, Environment.ProcessorCount);
        var memGb = platform.TryReadSystemMemoryGb(out _, out var totalGb) && totalGb > 0.1
            ? totalGb
            : Math.Max(1.0, GC.GetGCMemoryInfo().TotalAvailableMemoryBytes / (1024.0 * 1024.0 * 1024.0));
        var (w, h, hz) = platform.ProbePrimaryDisplayMode();
        var displays = platform.ProbeAllDisplays(w, h, hz);
        var rt = RuntimeInformation.FrameworkDescription.Trim();
        return new StaticSystemConfig(os, cpuModel, cores, memGb, w, h, hz, rt, displays);
    }
}
