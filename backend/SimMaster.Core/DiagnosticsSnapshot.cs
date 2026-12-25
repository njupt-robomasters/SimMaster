using System.Diagnostics;
using System.Runtime.InteropServices;
using SimMaster.Core.Platform;

namespace SimMaster.Core;

public readonly record struct SystemMetricsSample(
    double ProcessCpuPercent,
    double RenderProcessCpuPercent,
    double TotalAppCpuPercent,
    double SystemCpuPercent,
    double ProcessMemoryMb,
    double RenderProcessMemoryMb,
    double TotalAppMemoryMb,
    double SystemMemoryUsedGb,
    double SystemMemoryTotalGb,
    int Gen0,
    int Gen1,
    int Gen2);

public sealed class ProcessMetricsSampler : IDisposable
{
    public const double SampleIntervalMs = 350.0;
    public const double SystemCpuSampleIntervalMs = 1000.0;

    private readonly Process _process = Process.GetCurrentProcess();
    private readonly ISystemCpuSampler _sysCpuSampler = PlatformServices.Current.CreateSystemCpuSampler();
    private DateTime _lastWallUtc = DateTime.UtcNow;
    private DateTime _lastSysCpuWallUtc = DateTime.UtcNow;
    private bool _hasSysCpuSample;
    private double _lastPerfScale = 1.0;
    private TimeSpan _lastProcCpuTime;
    private int _trackedRenderPid;
    private Process? _renderProc;
    private TimeSpan _lastRenderCpuTime;
    private bool _hasRenderCpuTime;
    private double _lastProcCpuPercent;
    private double _lastRenderCpuPercent;
    private double _lastRenderMemMb;
    private double _lastSysCpuPercent;
    private double _lastSysMemUsedGb;
    private double _lastSysMemTotalGb;

    public static string CachedOsSummary { get; } =
        $"{RuntimeInformation.OSDescription.Trim()} ({RuntimeInformation.OSArchitecture})";

    public ProcessMetricsSampler()
    {
        _lastProcCpuTime = _process.TotalProcessorTime;
        PlatformServices.Current.TryReadSystemMemoryGb(out _lastSysMemUsedGb, out _lastSysMemTotalGb);
    }

    public SystemMetricsSample Sample(int renderChildPid = 0)
    {
        EnsureRenderProcessTracked(renderChildPid);

        var nowUtc = DateTime.UtcNow;
        var wallMs = (nowUtc - _lastWallUtc).TotalMilliseconds;
        var sysWallMs = (nowUtc - _lastSysCpuWallUtc).TotalMilliseconds;

        if (wallMs >= SampleIntervalMs)
        {
            if (!_hasSysCpuSample || sysWallMs >= SystemCpuSampleIntervalMs)
            {
                if (_sysCpuSampler.TrySampleSystemCpuPercent(out var sysPct, out var perfScale))
                {
                    _lastPerfScale = perfScale is >= 0.2 and <= 4.0 ? perfScale : 1.0;
                    _lastSysCpuPercent = Math.Clamp(sysPct, 0.0, 100.0);
                    _hasSysCpuSample = true;
                    _lastSysCpuWallUtc = nowUtc;
                }
            }

            var safePerfScale = _lastPerfScale;
            _process.Refresh();
            var cpuNow = _process.TotalProcessorTime;
            var cpuDeltaMs = Math.Max(0.0, (cpuNow - _lastProcCpuTime).TotalMilliseconds);
            var rawPct = (cpuDeltaMs / (wallMs * Math.Max(1, Environment.ProcessorCount)) * 100.0) * safePerfScale;
            _lastProcCpuPercent = _lastProcCpuPercent <= 0.01
                ? Math.Clamp(rawPct, 0.0, 100.0)
                : Math.Clamp(_lastProcCpuPercent * 0.22 + rawPct * 0.78, 0.0, 100.0);
            _lastProcCpuTime = cpuNow;

            SampleRenderChildCpu(wallMs, safePerfScale);
            _lastWallUtc = nowUtc;

            if (!_hasSysCpuSample)
                _lastSysCpuPercent = Math.Max(_lastSysCpuPercent, _lastProcCpuPercent + _lastRenderCpuPercent);

            PlatformServices.Current.TryReadSystemMemoryGb(out _lastSysMemUsedGb, out _lastSysMemTotalGb);
        }

        _process.Refresh();
        var procMemMb = _process.WorkingSet64 / (1024.0 * 1024.0);
        if (_renderProc is not null)
        {
            try
            {
                _renderProc.Refresh();
                if (!_renderProc.HasExited)
                    _lastRenderMemMb = _renderProc.WorkingSet64 / (1024.0 * 1024.0);
                else
                    ResetRenderChildTracker();
            }
            catch
            {
                ResetRenderChildTracker();
            }
        }
        else
        {
            _lastRenderMemMb = 0.0;
        }

        var rawAppCpu = Math.Clamp(_lastProcCpuPercent + _lastRenderCpuPercent, 0.0, 100.0);
        var effectiveSysCpu = Math.Max(_lastSysCpuPercent, rawAppCpu);
        var procCpu = _lastProcCpuPercent;
        var renderCpu = _lastRenderCpuPercent;
        var totalAppCpu = rawAppCpu;
        if (_lastSysCpuPercent > 0.5 && rawAppCpu > _lastSysCpuPercent)
        {
            var scaleDown = _lastSysCpuPercent / rawAppCpu;
            procCpu *= scaleDown;
            renderCpu *= scaleDown;
            totalAppCpu = _lastSysCpuPercent;
            effectiveSysCpu = _lastSysCpuPercent;
        }

        var totalAppMemMb = procMemMb + _lastRenderMemMb;

        if (_lastSysMemTotalGb <= 0.01)
        {
            var gcMem = GC.GetGCMemoryInfo();
            _lastSysMemTotalGb = Math.Max(1.0, gcMem.TotalAvailableMemoryBytes / (1024.0 * 1024.0 * 1024.0));
            _lastSysMemUsedGb = Math.Max(totalAppMemMb / 1024.0, _lastSysMemUsedGb);
        }

        return new SystemMetricsSample(
            ProcessCpuPercent: procCpu,
            RenderProcessCpuPercent: renderCpu,
            TotalAppCpuPercent: totalAppCpu,
            SystemCpuPercent: effectiveSysCpu,
            ProcessMemoryMb: procMemMb,
            RenderProcessMemoryMb: _lastRenderMemMb,
            TotalAppMemoryMb: totalAppMemMb,
            SystemMemoryUsedGb: _lastSysMemUsedGb,
            SystemMemoryTotalGb: _lastSysMemTotalGb,
            Gen0: GC.CollectionCount(0),
            Gen1: GC.CollectionCount(1),
            Gen2: GC.CollectionCount(2));
    }

    private void EnsureRenderProcessTracked(int renderChildPid)
    {
        if (renderChildPid <= 0)
        {
            if (_trackedRenderPid != 0) ResetRenderChildTracker();
            return;
        }
        if (renderChildPid == _trackedRenderPid && _renderProc is not null)
            return;

        ResetRenderChildTracker();
        try
        {
            var p = Process.GetProcessById(renderChildPid);
            if (!p.HasExited)
            {
                _renderProc = p;
                _trackedRenderPid = renderChildPid;
                _lastRenderCpuTime = p.TotalProcessorTime;
                _hasRenderCpuTime = true;
                _lastRenderMemMb = p.WorkingSet64 / (1024.0 * 1024.0);
            }
            else
            {
                p.Dispose();
            }
        }
        catch
        {
            ResetRenderChildTracker();
        }
    }

    private void SampleRenderChildCpu(double wallMs, double perfScale)
    {
        if (_renderProc is null)
        {
            _lastRenderCpuPercent = 0.0;
            return;
        }
        try
        {
            _renderProc.Refresh();
            if (_renderProc.HasExited)
            {
                ResetRenderChildTracker();
                return;
            }
            var cpuNow = _renderProc.TotalProcessorTime;
            if (_hasRenderCpuTime)
            {
                var deltaMs = Math.Max(0.0, (cpuNow - _lastRenderCpuTime).TotalMilliseconds);
                var rawPct = (deltaMs / (wallMs * Math.Max(1, Environment.ProcessorCount)) * 100.0) * perfScale;
                _lastRenderCpuPercent = _lastRenderCpuPercent <= 0.01
                    ? Math.Clamp(rawPct, 0.0, 100.0)
                    : Math.Clamp(_lastRenderCpuPercent * 0.22 + rawPct * 0.78, 0.0, 100.0);
            }
            _lastRenderCpuTime = cpuNow;
            _hasRenderCpuTime = true;
        }
        catch
        {
            ResetRenderChildTracker();
        }
    }

    private void ResetRenderChildTracker()
    {
        try { _renderProc?.Dispose(); } catch { }
        _renderProc = null;
        _trackedRenderPid = 0;
        _hasRenderCpuTime = false;
        _lastRenderCpuPercent = 0.0;
        _lastRenderMemMb = 0.0;
    }

    public void Dispose()
    {
        ResetRenderChildTracker();
        _sysCpuSampler.Dispose();
    }
}
