using System.Runtime.InteropServices;
using SimMaster.Core;
using SimMaster.Engine.Protocol;

namespace SimMaster.Engine.Services;

/// <summary>
/// Cross-platform local GPU adapter enumerator returning GpuAdapterInfoDto matching IRenderBackend.ts.
/// Uses fast OS-native sources (Windows display adapter registry, Linux /sys/class/drm) and
/// merges live SimRender adapter details when available.
/// </summary>
public static class GpuEnumerator
{
    private static readonly object CacheLock = new();
    private static IReadOnlyList<GpuAdapterInfoDto>? _cached;

    public static IReadOnlyList<GpuAdapterInfoDto> Enumerate(IReadOnlyList<GpuAdapterDetail>? simRenderAdapters = null, int activeSimRenderIndex = 0)
    {
        if (simRenderAdapters is { Count: > 0 })
        {
            var merged = new List<GpuAdapterInfoDto>(simRenderAdapters.Count);
            foreach (var d in simRenderAdapters)
            {
                var vendor = ClassifyVendor(d.Name, null);
                var kind = d.Type.ToLowerInvariant() switch
                {
                    "discrete" => "discrete",
                    "integrated" => "integrated",
                    "software" or "cpu" => "software",
                    _ => ClassifyKind(d.Name, vendor)
                };
                merged.Add(new GpuAdapterInfoDto(
                    Id: $"adapter-{d.Index}",
                    Name: d.Name,
                    Vendor: vendor,
                    Kind: kind,
                    IsActive: d.Index == activeSimRenderIndex,
                    HwRtCapable: d.HwRtCapable));
            }
            return merged;
        }

        lock (CacheLock)
        {
            return _cached ??= ProbeOsAdapters();
        }
    }

    private static IReadOnlyList<GpuAdapterInfoDto> ProbeOsAdapters()
    {
        // Warm static hardware probe (CPU/RAM/display) without blocking GPU discovery.
        _ = SystemHardwareProbe.GetStaticConfig();

        var result = new List<GpuAdapterInfoDto>();

        if (OperatingSystem.IsWindows())
        {
            ProbeWindowsRegistry(result);
        }
        else if (OperatingSystem.IsLinux())
        {
            ProbeLinuxDrm(result);
        }
        else if (OperatingSystem.IsMacOS())
        {
            result.Add(new GpuAdapterInfoDto("apple-gpu-0", "Apple GPU (Metal)", "Apple", "integrated", true));
        }

        if (result.Count == 0)
        {
            result.Add(new GpuAdapterInfoDto(
                Id: "default-0",
                Name: $"Default Adapter ({RuntimeInformation.OSArchitecture})",
                Vendor: "Unknown",
                Kind: "unknown",
                IsActive: true));
        }
        else if (!result.Any(a => a.IsActive == true))
        {
            var preferredIdx = result.FindIndex(a => a.Kind == "discrete");
            if (preferredIdx < 0) preferredIdx = result.FindIndex(a => a.Kind == "integrated");
            if (preferredIdx < 0) preferredIdx = 0;
            result[preferredIdx] = result[preferredIdx] with { IsActive = true };
        }

        return result;
    }

    private static void ProbeWindowsRegistry(List<GpuAdapterInfoDto> target)
    {
        if (!OperatingSystem.IsWindows()) return;
        try
        {
            const string classPath = @"SYSTEM\CurrentControlSet\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}";
            using var classKey = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(classPath);
            if (classKey is null) return;

            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var subName in classKey.GetSubKeyNames().OrderBy(n => n, StringComparer.Ordinal))
            {
                if (subName.Length != 4 || !subName.All(char.IsDigit)) continue;
                try
                {
                    using var sub = classKey.OpenSubKey(subName);
                    if (sub is null) continue;
                    var desc = (sub.GetValue("DriverDesc") as string)?.Trim();
                    if (string.IsNullOrWhiteSpace(desc) || !seen.Add(desc)) continue;
                    var provider = (sub.GetValue("ProviderName") as string)?.Trim();
                    var vendor = ClassifyVendor(desc, provider);
                    var kind = ClassifyKind(desc, vendor);
                    target.Add(new GpuAdapterInfoDto(
                        Id: $"win-gpu-{subName}",
                        Name: desc,
                        Vendor: vendor,
                        Kind: kind,
                        IsActive: false));
                }
                catch
                {
                    // Skip restricted subkeys cleanly.
                }
            }
        }
        catch
        {
            // Fallback handled by caller.
        }
    }

    private static void ProbeLinuxDrm(List<GpuAdapterInfoDto> target)
    {
        const string drmDir = "/sys/class/drm";
        if (!Directory.Exists(drmDir)) return;

        try
        {
            int idx = 0;
            foreach (var cardDir in Directory.EnumerateDirectories(drmDir, "card*").OrderBy(d => d, StringComparer.Ordinal))
            {
                var cardName = Path.GetFileName(cardDir);
                if (cardName.Contains('-')) continue; // skip connector entries like card0-HDMI-A-1

                var deviceDir = Path.Combine(cardDir, "device");
                if (!Directory.Exists(deviceDir)) continue;

                var vendorHex = ReadTrimmed(Path.Combine(deviceDir, "vendor")) ?? "";
                var deviceHex = ReadTrimmed(Path.Combine(deviceDir, "device")) ?? "";
                var driver = ParseUeventDriver(Path.Combine(deviceDir, "uevent"));

                var vendor = vendorHex.ToLowerInvariant() switch
                {
                    "0x10de" => "NVIDIA",
                    "0x1002" => "AMD",
                    "0x8086" => "Intel",
                    "0x1af4" or "0x15ad" or "0x1234" => "Virtual",
                    _ => string.IsNullOrWhiteSpace(driver) ? "Unknown" : driver
                };

                var name = !string.IsNullOrWhiteSpace(deviceHex)
                    ? $"{vendor} GPU ({cardName} · {vendorHex}:{deviceHex})"
                    : $"{vendor} GPU ({cardName})";

                var kind = vendor switch
                {
                    "NVIDIA" => "discrete",
                    "AMD" => driver.Contains("amdgpu", StringComparison.OrdinalIgnoreCase) ? "discrete" : "integrated",
                    "Intel" => "integrated",
                    "Virtual" => "software",
                    _ => "unknown"
                };

                target.Add(new GpuAdapterInfoDto(
                    Id: $"linux-{cardName}",
                    Name: name,
                    Vendor: vendor,
                    Kind: kind,
                    IsActive: idx == 0));
                idx++;
            }
        }
        catch
        {
            // Fallback handled by caller.
        }
    }

    private static string? ReadTrimmed(string path)
    {
        try { return File.Exists(path) ? File.ReadAllText(path).Trim() : null; }
        catch { return null; }
    }

    private static string ParseUeventDriver(string path)
    {
        try
        {
            if (!File.Exists(path)) return string.Empty;
            foreach (var line in File.ReadLines(path))
            {
                if (line.StartsWith("DRIVER=", StringComparison.Ordinal))
                    return line["DRIVER=".Length..].Trim();
            }
        }
        catch { }
        return string.Empty;
    }

    internal static string ClassifyVendor(string name, string? provider)
    {
        var combined = $"{name} {provider}";
        if (combined.Contains("NVIDIA", StringComparison.OrdinalIgnoreCase)) return "NVIDIA";
        if (combined.Contains("AMD", StringComparison.OrdinalIgnoreCase) || combined.Contains("Radeon", StringComparison.OrdinalIgnoreCase)) return "AMD";
        if (combined.Contains("Intel", StringComparison.OrdinalIgnoreCase)) return "Intel";
        if (combined.Contains("Apple", StringComparison.OrdinalIgnoreCase)) return "Apple";
        if (combined.Contains("Microsoft", StringComparison.OrdinalIgnoreCase)) return "Microsoft";
        return string.IsNullOrWhiteSpace(provider) ? "Unknown" : provider;
    }

    internal static string ClassifyKind(string name, string vendor)
    {
        if (name.Contains("Virtual", StringComparison.OrdinalIgnoreCase)
            || name.Contains("Basic Render", StringComparison.OrdinalIgnoreCase)
            || name.Contains("Basic Display", StringComparison.OrdinalIgnoreCase)
            || name.Contains("WARP", StringComparison.OrdinalIgnoreCase)
            || name.Contains("llvmpipe", StringComparison.OrdinalIgnoreCase)
            || name.Contains("SwiftShader", StringComparison.OrdinalIgnoreCase)
            || vendor.Equals("Microsoft", StringComparison.OrdinalIgnoreCase))
        {
            return "software";
        }

        if (vendor.Equals("NVIDIA", StringComparison.OrdinalIgnoreCase)
            || name.Contains("GeForce", StringComparison.OrdinalIgnoreCase)
            || name.Contains("RTX", StringComparison.OrdinalIgnoreCase)
            || name.Contains("GTX", StringComparison.OrdinalIgnoreCase)
            || name.Contains("Quadro", StringComparison.OrdinalIgnoreCase)
            || name.Contains("Radeon RX", StringComparison.OrdinalIgnoreCase)
            || name.Contains("Arc A", StringComparison.OrdinalIgnoreCase)
            || name.Contains("Arc B", StringComparison.OrdinalIgnoreCase))
        {
            return "discrete";
        }

        if (vendor.Equals("Intel", StringComparison.OrdinalIgnoreCase)
            || name.Contains("UHD", StringComparison.OrdinalIgnoreCase)
            || name.Contains("Iris", StringComparison.OrdinalIgnoreCase)
            || name.Contains("Vega", StringComparison.OrdinalIgnoreCase)
            || name.Contains("Radeon(TM) Graphics", StringComparison.OrdinalIgnoreCase))
        {
            return "integrated";
        }

        return "unknown";
    }
}
