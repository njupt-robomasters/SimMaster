using System.Globalization;

namespace SimMaster.Mcu;

/// <summary>Headless single-core MCU step load and resident memory tracker.</summary>
public sealed class McuTelemetryTracker
{
    private const double WindowWallUs = 500_000.0;
    private double windowBusyUs;
    private long windowSimUs;
    private double windowStartWallUs;
    private double lastMemSampleWallUs = double.NegativeInfinity;

    public double CpuLoadPct { get; private set; } = -1;
    public double MemoryMb { get; private set; } = -1;

    public void Reset(double nowWallUs = 0)
    {
        windowBusyUs = 0;
        windowSimUs = 0;
        windowStartWallUs = nowWallUs;
    }

    /// <summary>
    /// Records one simulation step. Returns true when a 500 ms sliding window completes.
    /// Load = actual compute microseconds / simulated time budget microseconds * 100.
    /// Under real-time budget (&lt;100%), saturated or falling behind (&gt;=100%).
    /// </summary>
    public bool RecordStep(double stepComputeUs, long simStepUs, double nowWallUs)
    {
        if (stepComputeUs > 0 && double.IsFinite(stepComputeUs))
            windowBusyUs += stepComputeUs;
        if (simStepUs > 0)
            windowSimUs += simStepUs;
        if (nowWallUs - windowStartWallUs < WindowWallUs)
            return false;
        if (windowSimUs > 0)
            CpuLoadPct = Math.Max(0, windowBusyUs / windowSimUs * 100.0);
        windowBusyUs = 0;
        windowSimUs = 0;
        windowStartWallUs = nowWallUs;
        return true;
    }

    public bool ShouldSampleMemory(double nowWallUs, double intervalUs = 1_000_000.0)
    {
        if (nowWallUs - lastMemSampleWallUs < intervalUs) return false;
        lastMemSampleWallUs = nowWallUs;
        return true;
    }

    public void UpdateMemoryMb(double mb)
    {
        if (double.IsFinite(mb) && mb >= 0) MemoryMb = mb;
    }

    public static double? ParseLinuxVmRssMb(string procStatus)
    {
        foreach (var line in procStatus.Split('\n'))
        {
            if (!line.StartsWith("VmRSS:", StringComparison.Ordinal)) continue;
            var parts = line.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
            if (parts.Length >= 2 && double.TryParse(parts[1], NumberStyles.Float, CultureInfo.InvariantCulture, out var kb) && kb >= 0)
                return kb / 1024.0;
        }
        return null;
    }

    public static string FormatUptime(long uptimeUs)
    {
        var totalSecs = Math.Max(0L, uptimeUs / 1_000_000L);
        var hh = totalSecs / 3600;
        var mm = (totalSecs % 3600) / 60;
        var ss = totalSecs % 60;
        return $"{hh:D2}:{mm:D2}:{ss:D2}";
    }
}
