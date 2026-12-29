using System.Diagnostics;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;

namespace SimMaster.Engine.Services;

/// <summary>
/// Owns process lifetime and discovery. Each browser controls its own renderer
/// directly over v2. During an atomic handoff two canvases may briefly coexist.
/// </summary>
public sealed class RenderProcessManager : IAsyncDisposable
{
    private readonly UserDataPaths _paths;
    private readonly string? _executablePath;
    private readonly RollingLogger _logger;
    private readonly RollingLogBuffer _renderLogs;
    private readonly object _stateGate = new();
    private readonly SemaphoreSlim _launch = new(1, 1);
    private readonly CancellationTokenSource _lifetime = new();
    private readonly List<RenderTunnel> _sessions = [];
    private AssetSlotPaths _assets;
    private IReadOnlyList<RenderAdapterDetailDto> _adapters = [];
    private Task? _probe;
    private string? _error;
    private int _disposed;

    public event Action<RenderStatusDto>? StatusChanged;

    public RenderProcessManager(UserDataPaths paths, AssetSlotPaths assets, RollingLogger logger,
        RollingLogBuffer renderLogs, string? explicitExecutablePath = null)
    {
        _paths = paths;
        _logger = logger;
        _renderLogs = renderLogs;
        _executablePath = !string.IsNullOrWhiteSpace(explicitExecutablePath)
            ? Path.GetFullPath(explicitExecutablePath) : paths.RenderExecutablePath;
        _assets = ResolveAssets(assets, paths, _executablePath, logger);
    }

    // The asset view can be populated later via authenticated local HTTP Blob sync.
    public bool IsAvailable => PlatformServices.SupportsNativeRender && File.Exists(_executablePath);
    public void UpdateAssets(AssetSlotPaths assets) => Interlocked.Exchange(ref _assets, assets);

    internal RenderStatusDto BeginDiscovery()
    {
        lock (_stateGate)
        {
            if (IsAvailable && _disposed == 0) _probe ??= ProbeAsync(_lifetime.Token);
            return GetStatus();
        }
    }

    private async Task ProbeAsync(CancellationToken ct)
    {
        try
        {
            var result = await GpuEnumerator.ProbeAsync(_executablePath!, _logger, _renderLogs, ct).ConfigureAwait(false);
            lock (_stateGate) _adapters = result;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { return; }
        catch (Exception ex)
        {
            _logger.Warn("RENDER", $"Adapter discovery failed: {ex.Message}");
            lock (_stateGate)
                if (_sessions.Count == 0) _error = ex.Message;
        }
        if (_disposed == 0) StatusChanged?.Invoke(GetStatus());
    }

    public RenderStatusDto GetStatus()
    {
        lock (_stateGate)
        {
            var current = _sessions.LastOrDefault(s => !s.Revoked);
            return new RenderStatusDto(IsAvailable, current != null, current?.Width ?? 0, current?.Height ?? 0,
                AdapterDetails: _adapters, Error: _error);
        }
    }

    public RenderTunnel? AcceptTicket(string? ticket)
    {
        if (string.IsNullOrEmpty(ticket)) return null;
        lock (_stateGate)
            return _disposed == 0 ? _sessions.FirstOrDefault(s => s.Claim(ticket)) : null;
    }

    internal async Task<RenderStatusDto> ConfigureAsync(ControllerGrant owner, EngineRenderConfigurePayload req, CancellationToken ct)
    {
        using var guard = CancellationTokenSource.CreateLinkedTokenSource(ct, _lifetime.Token, owner.Revoked);
        if (!req.Enabled)
        {
            await StopAsync(guard.Token).ConfigureAwait(false);
            return GetStatus();
        }
        await _launch.WaitAsync(guard.Token).ConfigureAwait(false);
        try
        {
            if (!IsAvailable) throw new InvalidOperationException("光追渲染器不可用");
            if (req.Width is < 64 or > 7680 || req.Height is < 64 or > 4320 || req.Width * req.Height > 8294400)
                throw new ArgumentOutOfRangeException(nameof(req), "Invalid render dimensions");

            // Mark stale leases closed under the same lock as ticket consumption.
            Task[] unclaimed;
            lock (_stateGate) unclaimed = _sessions.Where(s => !s.Claimed || s.Revoked).Select(s => s.StopAsync()).ToArray();
            await Task.WhenAll(unclaimed).ConfigureAwait(false);
            lock (_stateGate)
            {
                if (_sessions.Count >= 2) throw new InvalidOperationException("正在切换渲染器");
            }
            guard.Token.ThrowIfCancellationRequested();
            var view = Volatile.Read(ref _assets);
            if (string.IsNullOrEmpty(view.AssetsRootDir) || !Directory.Exists(Path.Combine(view.AssetsRootDir, "arenas")))
                throw new InvalidOperationException("场地资源未就绪");

            var child = await RenderChild.LaunchAsync(LaunchCommand(view.AssetsRootDir), _logger, _renderLogs, guard.Token)
                .ConfigureAwait(false);
            var session = new RenderTunnel(child, owner, req.Width, req.Height);
            lock (_stateGate)
            {
                _sessions.Add(session);
                _error = null;
                session.Start(Ended);
            }
            guard.Token.ThrowIfCancellationRequested();
            var status = GetStatus();
            StatusChanged?.Invoke(status);
            // This is the sole ticket-bearing response. Broadcasts and state snapshots never contain it.
            return session.IsAvailable ? status with { Ticket = session.Ticket }
                : status with { Running = false, Error = status.Error ?? "光追渲染器已退出" };
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.Error("RENDER", $"Startup failed: {ex.Message}");
            lock (_stateGate) _error = ex.Message;
            return GetStatus() with { Running = false };
        }
        finally { _launch.Release(); }
    }

    private ProcessStartInfo LaunchCommand(string assetsDir)
    {
        var info = RenderChild.Command(_executablePath!);
        var mb = _logger.MaxTotalBytes <= 0 ? 0 : Math.Clamp((_logger.MaxTotalBytes + 524288) / 1048576, 1, 65536);
        string[] args = [
            "--assets-dir", assetsDir, "--log-dir", _paths.LogsDir, "--config-dir", _paths.ConfigDir,
            "--cache-dir", _paths.CacheDir, "--log-level", _logger.MinLevel.ToString().ToLowerInvariant(),
            "--log-max-mb", mb.ToString(), "--log-retention-days", _logger.RetentionDays.ToString(),
        ];
        foreach (var arg in args) info.ArgumentList.Add(arg);
        return info;
    }

    private void Ended(RenderTunnel session, string? error)
    {
        lock (_stateGate)
        {
            if (!_sessions.Remove(session)) return;
            if (error != null && !session.Revoked) _error = error;
        }
        if (_disposed == 0) StatusChanged?.Invoke(GetStatus());
    }

    public async Task<bool> StopAsync(CancellationToken ct = default)
    {
        await _launch.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            Task[] sessions;
            lock (_stateGate) sessions = _sessions.Select(s => s.StopAsync()).ToArray();
            await Task.WhenAll(sessions).ConfigureAwait(false);
            return sessions.Length > 0;
        }
        finally { _launch.Release(); }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0) return;
        await _lifetime.CancelAsync().ConfigureAwait(false);
        await StopAsync().ConfigureAwait(false);
        if (_probe != null) await _probe.ConfigureAwait(false);
        _lifetime.Dispose();
        _launch.Dispose();
    }

    internal static AssetSlotPaths ResolveAssets(AssetSlotPaths view, UserDataPaths paths, string? executable,
        RollingLogger? logger = null)
    {
        // A supplied view is immutable, including an empty view waiting for Blob sync.
        // Never combine it with developer files or a different asset revision.
        if (!string.IsNullOrEmpty(view.AssetsRootDir)) return view;
        return EngineAssetLocator.ResolveRenderAssets(view, File.Exists(executable),
            (category, message) => logger?.Info(category, message),
            (category, message) => logger?.Warn(category, message), paths.AppRootDir, executable);
    }
}
