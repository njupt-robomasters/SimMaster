using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Channels;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;
using SimMaster.Sensors;

namespace SimMaster.Engine.Services;

public sealed record RenderRayFallbackEvent(
    string Reason,
    bool HwRtCapable,
    string RayTracing);

internal readonly record struct RenderStartupProgressUpdate(
    string Stage,
    double Progress,
    int? Current,
    int? Total,
    bool? ColdCompile,
    string? Message,
    bool Ready);

/// <summary>
/// Manages the optional native render C++17 child process using the 4-byte LE length-prefixed
/// JSON-RPC 2.0 protocol (RenderProtocol.cs), forwards live Web scene frames (camera, robots,
/// projectiles, props, arena switches, imaging/quality), and publishes shared memory surface metadata.
/// </summary>
public sealed class RenderProcessManager : IAsyncDisposable
{
    private readonly UserDataPaths _paths;
    private readonly AssetSlotPaths _assets;
    private readonly bool _hasCompatibleAssets;
    private readonly RollingLogger _logger;
    private readonly RollingLogBuffer _renderLogs;
    private readonly string? _executablePath;
    private readonly bool _loopbackOnly;
    private readonly SemaphoreSlim _lifecycleGate = new(1, 1);
    private readonly SemaphoreSlim _writeGate = new(1, 1);
    private readonly SemaphoreSlim _industrialSyncGate = new(1, 1);
    private readonly ConcurrentDictionary<long, TaskCompletionSource<JsonElement>> _pending = new();
    private readonly object _stateGate = new();

    private sealed record PendingRenderConfig(
        int Width,
        int Height,
        string? AdapterId,
        RenderQualityConfigDto? Quality,
        JsonElement? RawQuality,
        string ArenaId,
        string? VenueId);

    private CancellationTokenSource? _sessionCts;
    private TcpListener? _listener;
    private TcpClient? _client;
    private NetworkStream? _stream;
    private Process? _process;
    private Task? _readLoopTask;
    private long _nextRpcId;

    private bool _running;
    private bool _sceneReady;
    private string? _startupStage;
    private double? _startupProgress;
    private int? _startupCurrent;
    private int? _startupTotal;
    private bool? _startupColdCompile;
    private string? _startupMessage;
    private string? _lastError;
    private PendingRenderConfig? _pendingConfig;
    private string _lastAppliedSettingsSig = string.Empty;
    private string _shmName = string.Empty;
    private int _width = 1280;
    private int _height = 720;
    private string _backendName = OperatingSystem.IsWindows() ? "Render · D3D12" : "Render · Vulkan";
    private string _activeGpu = string.Empty;
    private int _activeAdapterIndex;
    private List<GpuAdapterDetail> _adapterDetails = [];
    private string _activeArenaId = "rmuc2027_7v7";
    private string _activeVenueId = "default_studio";
    private bool _hwRtCapable = true;
    private bool _rayFallbackTriggered;
    private string? _lastRayFallbackReason;

    private Channel<JsonElement>? _frames;
    private Task? _framePumpTask;
    private RenderFrameWriter? _frameWriter;

    // Diligent RT native zero-copy SHM industrial camera state
    private RenderIndustrialCameraReader? _industrialReader;
    private CameraStream? _industrialStream;
    private Func<bool>? _isIndustrialCameraEnabled;
    private Action<bool>? _onNativeIndustrialCameraActiveChanged;
    private bool _industrialConfigured;
    private string _industrialOwner = "none";
    private double _industrialFovDeg = RenderIndustrialCameraProtocol.DefaultFovDeg;
    private string _lastIndustrialConfigSig = string.Empty;
    private int _industrialSyncScheduled;
    private bool _mockSessionActive;

    public event Action<RenderStatusDto>? StatusChanged;
    public event Action<RenderRayFallbackEvent>? RayFallback;

    public RenderProcessManager(
        UserDataPaths paths,
        AssetSlotPaths assets,
        RollingLogger logger,
        RollingLogBuffer renderLogs,
        string? explicitExecutablePath = null,
        bool loopbackOnly = false)
    {
        _paths = paths;
        _logger = logger;
        _renderLogs = renderLogs;
        _loopbackOnly = loopbackOnly;
        _executablePath = !string.IsNullOrWhiteSpace(explicitExecutablePath) && File.Exists(explicitExecutablePath)
            ? Path.GetFullPath(explicitExecutablePath)
            : paths.RenderExecutablePath;
        (_assets, _hasCompatibleAssets) = ResolveCompatibleAssets(assets, paths, _executablePath, logger);
    }

    public bool IsAvailable => PlatformServices.SupportsNativeRender && !string.IsNullOrWhiteSpace(_executablePath) && File.Exists(_executablePath);

    public bool HasCompatibleAssets => _hasCompatibleAssets;

    public void AttachIndustrialCamera(
        IndustrialCameraBridge bridge,
        CameraStream stream,
        Func<bool> isCameraEnabled,
        Action<bool>? onNativeActiveChanged = null)
    {
        ArgumentNullException.ThrowIfNull(bridge);
        ArgumentNullException.ThrowIfNull(stream);
        ArgumentNullException.ThrowIfNull(isCameraEnabled);

        RenderIndustrialCameraReader? oldReader;
        lock (_stateGate)
        {
            oldReader = _industrialReader;
            _industrialReader = new RenderIndustrialCameraReader(
                bridge,
                (cat, msg) => _logger.Info(cat, msg),
                (cat, msg) => _logger.Warn(cat, msg));
            _industrialStream = stream;
            _isIndustrialCameraEnabled = isCameraEnabled;
            _onNativeIndustrialCameraActiveChanged = onNativeActiveChanged;
            _industrialConfigured = false;
            _lastIndustrialConfigSig = string.Empty;
        }
        oldReader?.Dispose();
        RequestIndustrialCameraSync();
    }

    public void RequestIndustrialCameraSync()
    {
        if (Interlocked.Exchange(ref _industrialSyncScheduled, 1) != 0)
            return;
        _ = Task.Run(async () =>
        {
            try
            {
                await DrainIndustrialCameraSyncAsync().ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                _logger.Warn("RENDER", $"Industrial camera sync failed: {ex.Message}");
            }
        });
    }

    internal bool IsIndustrialCameraConfigured { get { lock (_stateGate) return _industrialConfigured; } }
    internal string IndustrialCameraShmName => _industrialReader?.AttachedShmName ?? string.Empty;

    internal async Task SyncIndustrialCameraNowForTestAsync(CancellationToken ct = default)
    {
        await SyncIndustrialCameraOnceAsync(ct).ConfigureAwait(false);
    }

    internal void AttachMockRpcSessionForTest(NetworkStream stream, string arenaId = "rmuc2027_7v7")
    {
        var cts = new CancellationTokenSource();
        lock (_stateGate)
        {
            _sessionCts = cts;
            _stream = stream;
            _activeArenaId = arenaId;
            _running = true;
            _sceneReady = true;
            _mockSessionActive = true;
        }
        _readLoopTask = Task.Run(() => ReadLoopAsync(stream, cts.Token), CancellationToken.None);
    }

    private async Task DrainIndustrialCameraSyncAsync()
    {
        while (true)
        {
            Interlocked.Exchange(ref _industrialSyncScheduled, 0);
            CancellationToken ct;
            lock (_stateGate)
            {
                var cts = _sessionCts;
                if (cts is null)
                {
                    DetachIndustrialCameraLocked();
                    return;
                }
                try { ct = cts.Token; }
                catch (ObjectDisposedException)
                {
                    DetachIndustrialCameraLocked();
                    return;
                }
            }

            await SyncIndustrialCameraOnceAsync(ct).ConfigureAwait(false);
            if (Volatile.Read(ref _industrialSyncScheduled) == 0)
                return;
        }
    }

    private async Task SyncIndustrialCameraOnceAsync(CancellationToken ct)
    {
        await _industrialSyncGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            bool activeProcess;
            bool wasConfigured;
            string arenaId;
            string owner;
            double fovDeg;
            string prevSig;
            RenderIndustrialCameraReader? reader;
            CameraStream? camStream;
            Func<bool>? isEnabledFn;
            Action<bool>? onActiveChanged;

            lock (_stateGate)
            {
                activeProcess = _running && _sceneReady && _stream is not null && (_mockSessionActive || _process is { HasExited: false });
                wasConfigured = _industrialConfigured;
                arenaId = _activeArenaId;
                owner = _industrialOwner;
                fovDeg = _industrialFovDeg;
                prevSig = _lastIndustrialConfigSig;
                reader = _industrialReader;
                camStream = _industrialStream;
                isEnabledFn = _isIndustrialCameraEnabled;
                onActiveChanged = _onNativeIndustrialCameraActiveChanged;
            }

            if (reader is null || camStream is null || isEnabledFn is null)
                return;

            bool wantEnabled = activeProcess && (isEnabledFn() || camStream.Streaming);
            if (!wantEnabled)
            {
                reader.Detach();
                lock (_stateGate)
                {
                    _industrialConfigured = false;
                    _lastIndustrialConfigSig = string.Empty;
                }
                if (wasConfigured)
                {
                    onActiveChanged?.Invoke(false);
                    if (activeProcess)
                    {
                        try
                        {
                            await SendRequestUnlockedAsync(
                                "industrial.configure",
                                RenderIndustrialCameraProtocol.BuildDisableJson(),
                                TimeSpan.FromSeconds(5),
                                ct).ConfigureAwait(false);
                        }
                        catch (Exception ex)
                        {
                            _logger.Warn("RENDER", $"industrial.configure(disable) warning: {ex.Message}");
                        }
                    }
                }
                return;
            }

            var settings = camStream.Settings;
            bool autoExp = camStream.AutoExposure;
            var cfgPayload = RenderIndustrialCameraProtocol.BuildConfigureJson(settings, autoExp, fovDeg, owner, arenaId);
            var sig = cfgPayload.ToJsonString();
            if (wasConfigured && reader.IsAttached && string.Equals(sig, prevSig, StringComparison.Ordinal))
                return;

            var resp = await SendRequestUnlockedAsync("industrial.configure", cfgPayload, TimeSpan.FromSeconds(10), ct).ConfigureAwait(false);
            if (!RenderIndustrialCameraProtocol.TryParseSharedMemoryDescriptor(resp, out var shmName, out var shmW, out var shmH, out var slotBytes))
            {
                _logger.Warn("RENDER", "industrial.configure succeeded without a valid sharedMemory descriptor.");
                return;
            }

            if (reader.Attach(shmName, shmW, shmH, slotBytes, settings.Fps))
            {
                lock (_stateGate)
                {
                    _industrialConfigured = true;
                    _lastIndustrialConfigSig = sig;
                }
                onActiveChanged?.Invoke(true);
            }
            else
            {
                lock (_stateGate)
                {
                    _industrialConfigured = false;
                    _lastIndustrialConfigSig = string.Empty;
                }
                onActiveChanged?.Invoke(false);
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            _logger.Warn("RENDER", $"industrial.configure RPC warning: {ex.Message}");
        }
        finally
        {
            _industrialSyncGate.Release();
        }
    }

    private void DetachIndustrialCameraLocked()
    {
        bool wasConfigured = _industrialConfigured;
        var reader = _industrialReader;
        var cb = _onNativeIndustrialCameraActiveChanged;
        _industrialConfigured = false;
        _lastIndustrialConfigSig = string.Empty;
        if (reader is not null)
        {
            _ = Task.Run(() => reader.Detach());
        }
        if (wasConfigured)
        {
            cb?.Invoke(false);
        }
    }

    public bool IsSceneReady
    {
        get { lock (_stateGate) return _running && _sceneReady && _process is { HasExited: false }; }
    }

    public string? LastError
    {
        get { lock (_stateGate) return _lastError; }
    }

    internal string? EffectiveAssetsRootDir => _assets.AssetsRootDir;

    internal static (AssetSlotPaths Assets, bool Compatible) ResolveCompatibleAssets(
        AssetSlotPaths primaryAssets,
        UserDataPaths paths,
        string? executablePath,
        RollingLogger? logger = null)
    {
        var overrideDir = Environment.GetEnvironmentVariable("SIMMASTER_RENDER_ASSETS_DIR");
        if (!string.IsNullOrWhiteSpace(overrideDir) && Directory.Exists(overrideDir))
        {
            var custom = EngineAssetLocator.BuildAssetSlotPaths(overrideDir);
            var customProbe = custom.Rmuc2027FieldGlbPath ?? custom.LabFlatFieldGlbPath;
            bool customCompat = !string.IsNullOrWhiteSpace(customProbe) && File.Exists(customProbe);
            return (custom, customCompat);
        }

        var probeGlb = primaryAssets.Rmuc2027FieldGlbPath ?? primaryAssets.LabFlatFieldGlbPath;
        if (!string.IsNullOrWhiteSpace(probeGlb) && File.Exists(probeGlb))
            return (primaryAssets, true);

        var candidates = new List<string>();
        void AddCandidate(string? dir)
        {
            if (string.IsNullOrWhiteSpace(dir)) return;
            try
            {
                var full = Path.GetFullPath(dir);
                if (!candidates.Contains(full, StringComparer.OrdinalIgnoreCase))
                    candidates.Add(full);
            }
            catch { }
        }

        if (!string.IsNullOrWhiteSpace(executablePath))
        {
            var exeDir = Path.GetDirectoryName(executablePath);
            if (!string.IsNullOrWhiteSpace(exeDir))
                AddCandidate(Path.Combine(exeDir, "assets"));
        }

        AddCandidate(Path.Combine(paths.AppRootDir, "runtime", "render", "assets"));
        AddCandidate(Path.Combine(paths.AppRootDir, "app", "web", "assets"));

        foreach (var dir in candidates)
        {
            if (!Directory.Exists(dir)) continue;
            var candidateAssets = EngineAssetLocator.BuildAssetSlotPaths(dir);
            var candidateProbe = candidateAssets.Rmuc2027FieldGlbPath ?? candidateAssets.LabFlatFieldGlbPath;
            if (!string.IsNullOrWhiteSpace(candidateProbe) && File.Exists(candidateProbe))
            {
                logger?.Info("RENDER", $"Resolved assets directory for render: {candidateAssets.AssetsRootDir}");
                return (candidateAssets, true);
            }
        }

        return (primaryAssets, false);
    }

    public bool HwRtCapable
    {
        get { lock (_stateGate) return _hwRtCapable; }
    }

    public string? LastRayFallbackReason
    {
        get { lock (_stateGate) return _lastRayFallbackReason; }
    }

    public IReadOnlyList<GpuAdapterDetail> AdapterDetails
    {
        get { lock (_stateGate) return _adapterDetails.ToArray(); }
    }

    public int ActiveAdapterIndex
    {
        get { lock (_stateGate) return _activeAdapterIndex; }
    }

    public RenderStatusDto GetStatus()
    {
        lock (_stateGate)
        {
            var details = _adapterDetails.Count > 0
                ? _adapterDetails
                    .Select(d => new RenderAdapterDetailDto(d.Index, d.Name, d.Type, d.VramMb, d.HwRtCapable))
                    .ToArray()
                : null;
            return new RenderStatusDto(
                Available: IsAvailable,
                Running: _running && _process is { HasExited: false },
                ShmName: _shmName,
                Width: _width,
                Height: _height,
                BackendName: _backendName,
                ActiveGpu: _activeGpu,
                ActiveAdapterIndex: _activeAdapterIndex,
                AdapterDetails: details,
                StartupStage: _startupStage,
                StartupProgress: _startupProgress,
                StartupCurrent: _startupCurrent,
                StartupTotal: _startupTotal,
                StartupColdCompile: _startupColdCompile,
                StartupMessage: _startupMessage);
        }
    }

    public Task<RenderStatusDto> ConfigureAsync(
        EngineRenderConfigurePayload request,
        string arenaId,
        CancellationToken ct = default) =>
        ConfigureInternalAsync(request, rawQuality: null, arenaId, venueId: null, ct);

    public async Task<RenderStatusDto> ConfigureFromJsonAsync(
        JsonElement rawPayload,
        string fallbackArenaId,
        CancellationToken ct = default)
    {
        var request = rawPayload.Deserialize<EngineRenderConfigurePayload>(EngineJson.Options);
        if (request is null)
            return GetStatus();

        var arenaId = rawPayload.TryGetProperty("arenaId", out var aProp) && aProp.ValueKind == JsonValueKind.String
            && !string.IsNullOrWhiteSpace(aProp.GetString())
            ? aProp.GetString()!.Trim()
            : fallbackArenaId;

        string? venueId = rawPayload.TryGetProperty("venueId", out var vProp) && vProp.ValueKind == JsonValueKind.String
            && !string.IsNullOrWhiteSpace(vProp.GetString())
            ? vProp.GetString()!.Trim()
            : null;

        JsonElement? rawQuality = rawPayload.TryGetProperty("quality", out var qProp) && qProp.ValueKind == JsonValueKind.Object
            ? qProp.Clone()
            : null;

        return await ConfigureInternalAsync(request, rawQuality, arenaId, venueId, ct).ConfigureAwait(false);
    }

    private async Task<RenderStatusDto> ConfigureInternalAsync(
        EngineRenderConfigurePayload request,
        JsonElement? rawQuality,
        string arenaId,
        string? venueId,
        CancellationToken ct)
    {
        if (!request.Enabled)
        {
            CancellationTokenSource? activeCts;
            lock (_stateGate) activeCts = _sessionCts;
            try { activeCts?.Cancel(); } catch (ObjectDisposedException) { }
        }

        await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            int rawWidth = Math.Clamp(request.Width <= 0 ? 1280 : request.Width, 64, 7680);
            int rawHeight = Math.Clamp(request.Height <= 0 ? 720 : request.Height, 64, 4320);
            var (width, height) = RenderSettings.ComputeInternalRenderSize(rawWidth, rawHeight);
            var effectiveVenue = !string.IsNullOrWhiteSpace(venueId) ? venueId : _activeVenueId;

            if (!request.Enabled)
            {
                lock (_stateGate) _lastError = null;
                await StopUnlockedAsync().ConfigureAwait(false);
                var stopped = GetStatus();
                StatusChanged?.Invoke(stopped);
                return stopped;
            }

            if (!IsAvailable)
            {
                const string msg = "未找到光追渲染器可执行文件（render）。";
                lock (_stateGate) _lastError = msg;
                _logger.Warn("RENDER", "render executable not found; native render hot-switch unavailable.");
                _renderLogs.AppendFormatted("WARN", "render", "render executable not found.");
                var unavailable = GetStatus();
                StatusChanged?.Invoke(unavailable);
                return unavailable;
            }

            if (!_hasCompatibleAssets)
            {
                var msg = $"光追渲染器缺少场地 3D 资产（当前目录 {_assets.AssetsRootDir ?? "<unresolved>"} 未找到 field.glb）。";
                lock (_stateGate) _lastError = msg;
                _logger.Error("RENDER", msg);
                _renderLogs.AppendFormatted("ERROR", "render", msg);
                var incompatible = GetStatus();
                StatusChanged?.Invoke(incompatible);
                return incompatible;
            }

            if (_running && _process is { HasExited: false } && _stream is not null)
            {
                bool sceneReady;
                lock (_stateGate)
                {
                    sceneReady = _sceneReady;
                    if (!sceneReady)
                    {
                        _pendingConfig = new PendingRenderConfig(
                            width,
                            height,
                            request.AdapterId,
                            request.Quality,
                            rawQuality?.Clone(),
                            arenaId,
                            effectiveVenue);
                    }
                }

                if (!sceneReady)
                {
                    // Native render is still compiling shaders / loading the initial scene and has not
                    // entered its RPC loop yet. Coalesce the update and apply it right after surface.ready.
                    return GetStatus();
                }

                try
                {
                    await ApplyRunningUpdateUnlockedAsync(
                        width,
                        height,
                        arenaId,
                        effectiveVenue,
                        request.AdapterId,
                        request.Quality,
                        rawQuality,
                        ct).ConfigureAwait(false);
                }
                catch (Exception updateEx) when (_process is { HasExited: false } && _stream is not null)
                {
                    _logger.Warn("RENDER", $"Deferred/skipped live render reconfigure while process is still alive: {updateEx.Message}");
                    _renderLogs.AppendFormatted("WARN", "render", $"Live reconfigure warning: {updateEx.Message}");
                }

                var updated = GetStatus();
                StatusChanged?.Invoke(updated);
                return updated;
            }

            await StopUnlockedAsync().ConfigureAwait(false);
            await StartAndHandshakeUnlockedAsync(width, height, arenaId, effectiveVenue, request.AdapterId, request.Quality, rawQuality, ct).ConfigureAwait(false);
            var started = GetStatus();
            StatusChanged?.Invoke(started);
            return started;
        }
        catch (Exception ex)
        {
            var detail = ExtractBestErrorMessage(ex);
            lock (_stateGate) _lastError = detail;
            _logger.Error("RENDER", $"Failed to configure render: {detail}", ex);
            _renderLogs.AppendFormatted("ERROR", "render", detail);
            await StopUnlockedAsync().ConfigureAwait(false);
            var failed = GetStatus();
            StatusChanged?.Invoke(failed);
            return failed;
        }
        finally
        {
            _lifecycleGate.Release();
        }
    }

    /// <summary>
    /// Coalesced latest-frame-wins ingress for live Web RenderFrameState updates.
    /// Non-blocking so WebSocket frame pumps never back up.
    /// </summary>
    public void QueueFrameState(JsonElement frameJson)
    {
        if (frameJson.ValueKind != JsonValueKind.Object) return;
        lock (_stateGate)
        {
            if (!_running || _stream is null || _sessionCts is not { IsCancellationRequested: false }) return;
            _frames ??= Channel.CreateBounded<JsonElement>(new BoundedChannelOptions(1)
            {
                SingleReader = true,
                FullMode = BoundedChannelFullMode.DropOldest
            });
            _frames.Writer.TryWrite(frameJson.Clone());
            StartFramePumpLocked();
        }
    }

    private void StartFramePumpLocked()
    {
        if (!_sceneReady || _framePumpTask is not null || _frames is null || _sessionCts is null) return;
        var reader = _frames.Reader;
        var token = _sessionCts.Token;
        _framePumpTask = Task.Run(() => DrainFrameQueueAsync(reader, token), CancellationToken.None);
    }

    public async Task NotifyArenaChangedAsync(string? arenaId, string? venueId = null, CancellationToken ct = default)
    {
        if (string.IsNullOrWhiteSpace(arenaId)) return;
        await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!_running || _process is not { HasExited: false } || _stream is null)
                return;

            bool sceneReady;
            lock (_stateGate) sceneReady = _sceneReady;
            var normalizedArena = arenaId.Trim();
            if (!sceneReady)
            {
                lock (_stateGate)
                {
                    var prev = _pendingConfig;
                    _pendingConfig = new PendingRenderConfig(
                        prev?.Width ?? _width,
                        prev?.Height ?? _height,
                        prev?.AdapterId,
                        prev?.Quality,
                        prev?.RawQuality,
                        normalizedArena,
                        !string.IsNullOrWhiteSpace(venueId) ? venueId.Trim() : (prev?.VenueId ?? _activeVenueId));
                }
                return;
            }

            if (!string.Equals(normalizedArena, _activeArenaId, StringComparison.OrdinalIgnoreCase))
            {
                await SendArenaLoadUnlockedAsync(normalizedArena, ct).ConfigureAwait(false);
            }

            if (!string.IsNullOrWhiteSpace(venueId)
                && !string.Equals(venueId.Trim(), _activeVenueId, StringComparison.OrdinalIgnoreCase))
            {
                _activeVenueId = venueId.Trim();
                var venuePatch = new JsonObject
                {
                    ["venue"] = string.Equals(_activeVenueId, "none", StringComparison.OrdinalIgnoreCase) ? "none" : "default_studio"
                };
                await SendNotificationUnlockedAsync("render.applySettings", venuePatch, ct).ConfigureAwait(false);
            }
        }
        catch (Exception ex)
        {
            _logger.Warn("RENDER", $"Arena hot-swap notification failed: {ex.Message}");
        }
        finally
        {
            _lifecycleGate.Release();
        }
    }

    private async Task DrainFrameQueueAsync(ChannelReader<JsonElement> frames, CancellationToken ct)
    {
        try
        {
            await foreach (var frame in frames.ReadAllAsync(ct).ConfigureAwait(false))
            {
                if (ct.IsCancellationRequested) break;
                try { await DispatchFrameToRenderAsync(frame, ct).ConfigureAwait(false); }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
                catch (Exception ex)
                {
                    _renderLogs.AppendFormatted("WARN", "render", $"Live frame sync error: {ex.Message}");
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
    }

    private async Task DispatchFrameToRenderAsync(JsonElement frame, CancellationToken ct)
    {
        if (frame.TryGetProperty("arenaId"u8, out var arenaEl) && arenaEl.ValueKind == JsonValueKind.String
            && !arenaEl.ValueEquals(_activeArenaId))
        {
            var nextArena = arenaEl.GetString()?.Trim();
            if (!string.IsNullOrWhiteSpace(nextArena)
                && !string.Equals(nextArena, _activeArenaId, StringComparison.OrdinalIgnoreCase))
            {
                await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    if (_running && _stream is not null
                        && !string.Equals(nextArena, _activeArenaId, StringComparison.OrdinalIgnoreCase))
                    {
                        await SendArenaLoadUnlockedAsync(nextArena, ct).ConfigureAwait(false);
                    }
                }
                finally
                {
                    _lifecycleGate.Release();
                }
            }
        }

        RenderFrameWriter writer;
        NetworkStream stream;
        lock (_stateGate)
        {
            if (ct.IsCancellationRequested || _stream is null) return;
            stream = _stream;
            writer = _frameWriter ??= new RenderFrameWriter(_assets);
        }
        using var batch = new JsonPacket();
        writer.Prepare(frame, batch);

        if (writer.LocalRobotOwnerId is { } detectedOwner)
        {
            bool ownerChanged;
            lock (_stateGate)
            {
                ownerChanged = !string.Equals(_industrialOwner, detectedOwner, StringComparison.Ordinal);
                if (ownerChanged) _industrialOwner = detectedOwner;
            }
            if (ownerChanged) RequestIndustrialCameraSync();
        }

        // Industrial cameras need a new timestamp even when the robot is stationary.
        if (frame.TryGetProperty("industrialCamera", out var indCamPose) && indCamPose.ValueKind == JsonValueKind.Object)
        {
            bool wantInd;
            bool configured;
            RenderIndustrialCameraReader? reader;
            lock (_stateGate)
            {
                reader = _industrialReader;
                configured = _industrialConfigured;
                wantInd = reader is not null && ((_isIndustrialCameraEnabled?.Invoke() == true) || (_industrialStream?.Streaming == true));
            }
            if (wantInd && reader is not null)
            {
                if (RenderIndustrialCameraProtocol.TryWritePose(indCamPose, reader.NextPoseTimestampNs(),
                    configured ? batch : null, out var fovDeg))
                {
                    bool fovChanged;
                    lock (_stateGate)
                    {
                        fovChanged = Math.Abs(_industrialFovDeg - fovDeg) > 0.05;
                        if (fovChanged) _industrialFovDeg = fovDeg;
                    }
                    if (!configured || fovChanged)
                        RequestIndustrialCameraSync();
                }
            }
        }

        if (batch.Bytes.IsEmpty) return;
        await _writeGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            // Loading a new arena invalidates every previous delta, including
            // frames prepared while a different request owned the stream.
            lock (_stateGate)
            {
                if (stream != _stream || writer != _frameWriter) return;
            }
            await stream.WriteAsync(batch.Bytes, ct).ConfigureAwait(false);
            if (!ct.IsCancellationRequested) writer.Commit();
        }
        finally
        {
            _writeGate.Release();
        }
    }

    private async Task SendArenaLoadUnlockedAsync(string arenaId, CancellationToken ct)
    {
        var loadParams = new JsonObject
        {
            ["arenaId"] = arenaId
        };
        if (ArenaMapMetadata.TryParseArenaId(arenaId, out var mapId))
        {
            var fieldGlb = _assets.GetArenaFieldGlbPath(mapId);
            if (!string.IsNullOrWhiteSpace(fieldGlb) && File.Exists(fieldGlb))
            {
                loadParams["assetPath"] = fieldGlb;
            }
        }

        await SendRequestUnlockedAsync("arena.load", loadParams, TimeSpan.FromSeconds(15), ct).ConfigureAwait(false);
        lock (_stateGate)
        {
            _activeArenaId = arenaId;
            _frameWriter = null;
        }
        _logger.Info("RENDER", $"Hot-swapped render arena -> {arenaId}");
        RequestIndustrialCameraSync();
    }

    private async Task StartAndHandshakeUnlockedAsync(
        int width,
        int height,
        string arenaId,
        string? venueId,
        string? adapterId,
        RenderQualityConfigDto? quality,
        JsonElement? rawQuality,
        CancellationToken ct)
    {
        var sessionCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        lock (_stateGate) _sessionCts = sessionCts;
        var sessionToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(16));

        _listener = new TcpListener(IPAddress.Loopback, 0);
        _listener.Start(1);
        var port = ((IPEndPoint)_listener.LocalEndpoint).Port;

        var workingDir = !string.IsNullOrWhiteSpace(_assets.AssetsRootDir)
            && Directory.GetParent(_assets.AssetsRootDir) is { Exists: true } assetsParent
            ? assetsParent.FullName
            : _paths.AppRootDir;

        var psi = new ProcessStartInfo
        {
            FileName = _executablePath!,
            WorkingDirectory = workingDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardError = true,
            RedirectStandardOutput = false
        };

        if (_loopbackOnly) psi.ArgumentList.Add("--loopback-only");
        psi.ArgumentList.Add("--host-port");
        psi.ArgumentList.Add(port.ToString());
        psi.ArgumentList.Add("--session-token");
        psi.ArgumentList.Add(sessionToken);
        psi.ArgumentList.Add("--config-dir");
        psi.ArgumentList.Add(_paths.ConfigDir);
        psi.ArgumentList.Add("--log-dir");
        psi.ArgumentList.Add(_paths.LogsDir);
        psi.ArgumentList.Add("--log-level");
        psi.ArgumentList.Add(_logger.MinLevel.ToString().ToLowerInvariant());
        var maxTotalBytes = _logger.MaxTotalBytes;
        var maxTotalMb = maxTotalBytes <= 0
            ? 0
            : (int)Math.Clamp((maxTotalBytes + (512L * 1024L)) / (1024L * 1024L), 1, 65536);
        psi.ArgumentList.Add("--log-max-mb");
        psi.ArgumentList.Add(maxTotalMb.ToString(System.Globalization.CultureInfo.InvariantCulture));
        psi.ArgumentList.Add("--log-retention-days");
        psi.ArgumentList.Add(_logger.RetentionDays.ToString(System.Globalization.CultureInfo.InvariantCulture));
        if (!string.IsNullOrWhiteSpace(_paths.CacheDir))
        {
            psi.ArgumentList.Add("--cache-dir");
            psi.ArgumentList.Add(_paths.CacheDir);
        }
        if (!string.IsNullOrWhiteSpace(_assets.AssetsRootDir) && Directory.Exists(_assets.AssetsRootDir))
        {
            psi.ArgumentList.Add("--assets-dir");
            psi.ArgumentList.Add(_assets.AssetsRootDir);
        }
        psi.ArgumentList.Add("--size");
        psi.ArgumentList.Add($"{width}x{height}");
        psi.ArgumentList.Add("--arena");
        psi.ArgumentList.Add(arenaId);
        if (TryParseAdapterIndex(adapterId, out var cliAdapterIndex))
        {
            psi.ArgumentList.Add("--adapter");
            psi.ArgumentList.Add(cliAdapterIndex.ToString());
        }

        if (ArenaMapMetadata.TryParseArenaId(arenaId, out var mapId))
        {
            var fieldGlb = _assets.GetArenaFieldGlbPath(mapId);
            if (!string.IsNullOrWhiteSpace(fieldGlb) && File.Exists(fieldGlb))
            {
                psi.ArgumentList.Add("--asset");
                psi.ArgumentList.Add(fieldGlb);
            }
        }

        _logger.Info("RENDER", $"Launching render: {psi.FileName} --host-port {port} --size {width}x{height} --arena {arenaId} --assets-dir {_assets.AssetsRootDir}");
        using var startupAbortCts = CancellationTokenSource.CreateLinkedTokenSource(_sessionCts.Token);
        var proc = ChildProcessGuard.Start(psi);
        proc.EnableRaisingEvents = true;
        proc.Exited += (_, _) =>
        {
            int exitCode = -1;
            try { exitCode = proc.ExitCode; } catch { }
            lock (_stateGate)
            {
                // StopUnlockedAsync owns intentional stops. A late exit from an
                // old renderer must not clear the new session's shared surface.
                if (_sessionCts != sessionCts) return;
                if (_running || !_sceneReady)
                {
                    _lastError ??= $"光追渲染器进程意外退出 (exitCode={exitCode})。";
                }
                _running = false;
                _sceneReady = false;
                ResetStartupProgressUnlocked(initializing: false);
                _pendingConfig = null;
                _shmName = string.Empty;
                DetachIndustrialCameraLocked();
            }
            try { startupAbortCts.Cancel(); } catch { }
            _renderLogs.AppendFormatted("WARN", "render", $"render process exited (code={exitCode}).");
            StatusChanged?.Invoke(GetStatus());
        };
        _process = proc;

        _ = PumpStderrAsync(proc);

        using var acceptCts = CancellationTokenSource.CreateLinkedTokenSource(startupAbortCts.Token);
        acceptCts.CancelAfter(TimeSpan.FromSeconds(15));
        _client = await _listener.AcceptTcpClientAsync(acceptCts.Token).ConfigureAwait(false);
        _client.NoDelay = true;
        _stream = _client.GetStream();
        _listener.Stop();
        _listener = null;

        var stream = _stream;
        var loopToken = _sessionCts.Token;
        _readLoopTask = Task.Run(() => ReadLoopAsync(stream, loopToken), CancellationToken.None);

        lock (_stateGate)
        {
            _rayFallbackTriggered = false;
            _lastRayFallbackReason = null;
            _lastError = null;
            _sceneReady = false;
            ResetStartupProgressUnlocked(initializing: true);
            _pendingConfig = null;
            _activeArenaId = arenaId;
            if (!string.IsNullOrWhiteSpace(venueId)) _activeVenueId = venueId;
        }

        var renderSettings = BuildRenderSettings(adapterId, quality, rawQuality, venueId, rayFallbackTriggered: false);
        var rpcSettingsJson = renderSettings.ToRpcJson(renderSettings.FovDeg, renderSettings.TargetFps);
        var initialSettingsSig = rpcSettingsJson.ToJsonString();
        var helloParams = new JsonObject
        {
            ["protocolVersion"] = JsonRpcFraming.ProtocolVersion,
            ["sessionToken"] = sessionToken,
            ["authoritativeProps"] = true,
            ["width"] = width,
            ["height"] = height,
            ["arenaId"] = arenaId,
            ["renderSettings"] = rpcSettingsJson
        };

        var res = await SendRequestUnlockedAsync("session.hello", helloParams, TimeSpan.FromSeconds(25), startupAbortCts.Token).ConfigureAwait(false);

        lock (_stateGate)
        {
            _width = width;
            _height = height;
            _running = true;
            _lastAppliedSettingsSig = initialSettingsSig;

            if (res.TryGetProperty("renderer", out var rn) && rn.ValueKind == JsonValueKind.String)
                _activeGpu = rn.GetString() ?? _activeGpu;
            if (res.TryGetProperty("backend", out var bn) && bn.ValueKind == JsonValueKind.String)
            {
                var raw = bn.GetString() ?? "Diligent";
                _backendName = raw.StartsWith("Render", StringComparison.OrdinalIgnoreCase)
                    ? raw
                    : $"Render · {raw}";
            }
            if (res.TryGetProperty("hwRtCapable", out var rtCap))
                _hwRtCapable = rtCap.ValueKind == JsonValueKind.True;
            if (res.TryGetProperty("activeAdapterIndex", out var ai) && ai.TryGetInt32(out var aIdx))
                _activeAdapterIndex = aIdx;

            _adapterDetails = ParseAdapterDetails(res);

            if (res.TryGetProperty("sharedMemory", out var shmObj) && shmObj.ValueKind == JsonValueKind.Object)
            {
                ApplyShmMetadataUnlocked(shmObj);
            }
        }

        _logger.Info("RENDER", $"render handshake ready: {_backendName} | GPU={_activeGpu} | SHM={_shmName} ({_width}x{_height}); awaiting first frame.");
    }

    private async Task ApplyRunningUpdateUnlockedAsync(
        int width,
        int height,
        string arenaId,
        string? venueId,
        string? adapterId,
        RenderQualityConfigDto? quality,
        JsonElement? rawQuality,
        CancellationToken ct)
    {
        if (!string.IsNullOrWhiteSpace(arenaId)
            && !string.Equals(arenaId, _activeArenaId, StringComparison.OrdinalIgnoreCase))
        {
            await SendArenaLoadUnlockedAsync(arenaId, ct).ConfigureAwait(false);
        }
        await SendResizeAndQualityUnlockedAsync(width, height, adapterId, quality, rawQuality, venueId, ct).ConfigureAwait(false);
    }

    private async Task FlushPostReadyAsync(CancellationToken ct)
    {
        await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (!_running || _process is not { HasExited: false } || _stream is null)
                return;

            PendingRenderConfig? pending;
            lock (_stateGate)
            {
                pending = _pendingConfig;
                _pendingConfig = null;
            }

            if (pending is not null)
            {
                try
                {
                    await ApplyRunningUpdateUnlockedAsync(
                        pending.Width,
                        pending.Height,
                        pending.ArenaId,
                        pending.VenueId,
                        pending.AdapterId,
                        pending.Quality,
                        pending.RawQuality,
                        ct).ConfigureAwait(false);
                    StatusChanged?.Invoke(GetStatus());
                }
                catch (Exception ex)
                {
                    _logger.Warn("RENDER", $"Post-ready deferred reconfigure warning: {ex.Message}");
                }
            }
        }
        catch (OperationCanceledException) { }
        finally
        {
            _lifecycleGate.Release();
        }

        lock (_stateGate) StartFramePumpLocked();
        RequestIndustrialCameraSync();
    }

    private string ExtractBestErrorMessage(Exception ex)
    {
        string? captured;
        lock (_stateGate) captured = _lastError;
        if (!string.IsNullOrWhiteSpace(captured))
            return captured;

        var tail = RollingLogBuffer.ReadLatestLogFileTail(_paths.LogsDir, "render_*.log", maxBytes: 4096);
        if (!string.IsNullOrWhiteSpace(tail))
        {
            foreach (var rawLine in Enumerable.Reverse(tail.Split('\n')))
            {
                var line = rawLine.Trim();
                if (line.Contains("[FATAL]", StringComparison.OrdinalIgnoreCase)
                    || line.Contains("Unhandled exception:", StringComparison.OrdinalIgnoreCase))
                {
                    return line;
                }
            }
        }

        return ex.Message;
    }

    private async Task SendResizeAndQualityUnlockedAsync(
        int width,
        int height,
        string? adapterId,
        RenderQualityConfigDto? quality,
        JsonElement? rawQuality,
        string? venueId,
        CancellationToken ct)
    {
        bool sizeChanged;
        lock (_stateGate) sizeChanged = _width != width || _height != height;

        if (sizeChanged)
        {
            var resizeParams = new JsonObject
            {
                ["width"] = width,
                ["height"] = height
            };
            var resizeResp = await SendRequestUnlockedAsync("viewport.resize", resizeParams, TimeSpan.FromSeconds(15), ct).ConfigureAwait(false);

            lock (_stateGate)
            {
                _width = width;
                _height = height;
                if (resizeResp.ValueKind == JsonValueKind.Object && resizeResp.TryGetProperty("sharedMemory", out var shmObj))
                {
                    ApplyShmMetadataUnlocked(shmObj);
                }
            }
        }

        if (quality is not null || rawQuality.HasValue || !string.IsNullOrWhiteSpace(venueId) || !string.IsNullOrWhiteSpace(adapterId))
        {
            bool rayFallback;
            string prevSig;
            int currentDeviceIndex;
            lock (_stateGate)
            {
                rayFallback = _rayFallbackTriggered;
                prevSig = _lastAppliedSettingsSig;
                currentDeviceIndex = _activeAdapterIndex;
                if (!string.IsNullOrWhiteSpace(venueId)) _activeVenueId = venueId;
            }
            var effectiveAdapterId = !string.IsNullOrWhiteSpace(adapterId) ? adapterId : quality?.SelectedAdapterId;
            var settings = BuildRenderSettings(effectiveAdapterId, quality, rawQuality, venueId ?? _activeVenueId, rayFallback, currentDeviceIndex);
            var applyParams = settings.ToRpcJson(settings.FovDeg, settings.TargetFps);
            var nextSig = applyParams.ToJsonString();
            if (!string.Equals(nextSig, prevSig, StringComparison.Ordinal))
            {
                var applyResp = await SendRequestUnlockedAsync("render.applySettings", applyParams, TimeSpan.FromSeconds(15), ct).ConfigureAwait(false);
                lock (_stateGate)
                {
                    _lastAppliedSettingsSig = nextSig;
                    if (applyResp.ValueKind == JsonValueKind.Object)
                    {
                        if (applyResp.TryGetProperty("renderer", out var rn) && rn.ValueKind == JsonValueKind.String
                            && !string.IsNullOrWhiteSpace(rn.GetString()))
                        {
                            _activeGpu = rn.GetString()!;
                        }
                        if (applyResp.TryGetProperty("hwRtCapable", out var rtCap))
                        {
                            _hwRtCapable = rtCap.ValueKind == JsonValueKind.True;
                            if (_hwRtCapable) _rayFallbackTriggered = false;
                        }
                        if (applyResp.TryGetProperty("settings", out var sObj) && sObj.ValueKind == JsonValueKind.Object
                            && sObj.TryGetProperty("device", out var devEl) && devEl.TryGetInt32(out var devIdx) && devIdx >= 0)
                        {
                            _activeAdapterIndex = devIdx;
                        }
                        else if (TryParseAdapterIndex(effectiveAdapterId, out var parsedIdx))
                        {
                            _activeAdapterIndex = parsedIdx;
                        }
                        if (applyResp.TryGetProperty("sharedMemory", out var shmObj))
                        {
                            ApplyShmMetadataUnlocked(shmObj);
                        }
                    }
                }
                if (TryParseAdapterIndex(effectiveAdapterId, out var switchedIdx) && switchedIdx != currentDeviceIndex)
                {
                    lock (_stateGate) _lastIndustrialConfigSig = string.Empty;
                    RequestIndustrialCameraSync();
                }
            }
        }
    }

    public async Task NotifyLogPolicyChangedAsync(
        SimMaster.Core.LogLevel level,
        long maxTotalBytes,
        int retentionDays,
        CancellationToken ct = default)
    {
        if (!_running || _stream is null) return;
        var maxTotalMb = maxTotalBytes <= 0
            ? 0
            : (int)Math.Clamp((maxTotalBytes + (512L * 1024L)) / (1024L * 1024L), 1, 65536);
        try
        {
            var prm = new JsonObject
            {
                ["level"] = level.ToString().ToLowerInvariant(),
                ["maxTotalMb"] = maxTotalMb,
                ["retentionDays"] = Math.Clamp(retentionDays, 0, 3650)
            };
            await SendNotificationUnlockedAsync("log.setLevel", prm, ct).ConfigureAwait(false);
        }
        catch { }
    }

    private async Task SendNotificationUnlockedAsync(string method, JsonObject parameters, CancellationToken ct)
    {
        if (_stream is null) return;

        var payload = new JsonObject
        {
            ["jsonrpc"] = "2.0",
            ["method"] = method,
            ["params"] = parameters
        };

        await _writeGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var activeStream = _stream;
            if (activeStream is null) return;
            await JsonRpcFraming.WriteMessageAsync(activeStream, payload.ToJsonString(), ct).ConfigureAwait(false);
        }
        finally
        {
            _writeGate.Release();
        }
    }

    private async Task<JsonElement> SendRequestUnlockedAsync(string method, JsonObject parameters, TimeSpan timeout, CancellationToken ct)
    {
        if (_stream is null)
            throw new InvalidOperationException("Render RPC stream is not connected.");

        var id = Interlocked.Increment(ref _nextRpcId);
        var tcs = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pending[id] = tcs;

        var payload = new JsonObject
        {
            ["jsonrpc"] = "2.0",
            ["id"] = id,
            ["method"] = method,
            ["params"] = parameters
        };

        try
        {
            await _writeGate.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                var activeStream = _stream;
                if (activeStream is null)
                    throw new InvalidOperationException("Render RPC stream is not connected.");
                await JsonRpcFraming.WriteMessageAsync(activeStream, payload.ToJsonString(), ct).ConfigureAwait(false);
            }
            finally
            {
                _writeGate.Release();
            }

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(timeout);
            using var reg = timeoutCts.Token.Register(() => tcs.TrySetCanceled(timeoutCts.Token));
            return await tcs.Task.ConfigureAwait(false);
        }
        finally
        {
            _pending.TryRemove(id, out _);
        }
    }

    private async Task ReadLoopAsync(NetworkStream stream, CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                using var doc = await JsonRpcFraming.ReadMessageAsync(stream, ct).ConfigureAwait(false);
                if (doc is null) break;

                var root = doc.RootElement;
                if (root.TryGetProperty("id", out var idProp) && idProp.TryGetInt64(out var id))
                {
                    if (_pending.TryRemove(id, out var tcs))
                    {
                        if (root.TryGetProperty("error", out var errProp))
                        {
                            var msg = errProp.TryGetProperty("message", out var mp) ? mp.GetString() : errProp.GetRawText();
                            tcs.TrySetException(new InvalidOperationException($"Render RPC error: {msg}"));
                        }
                        else if (root.TryGetProperty("result", out var resProp))
                        {
                            tcs.TrySetResult(resProp.Clone());
                        }
                        else
                        {
                            tcs.TrySetResult(default);
                        }
                    }
                    continue;
                }

                if (root.TryGetProperty("method", out var methodProp) && methodProp.ValueKind == JsonValueKind.String)
                {
                    var method = methodProp.GetString();
                    if (string.Equals(method, "surface.ready", StringComparison.Ordinal)
                        && root.TryGetProperty("params", out var prm)
                        && prm.ValueKind == JsonValueKind.Object)
                    {
                        bool becameReady;
                        lock (_stateGate)
                        {
                            // Unpack nested `sharedMemory` object sent by hosted_session.cpp as well as flat fields.
                            if (prm.TryGetProperty("sharedMemory", out var nestedShm) && nestedShm.ValueKind == JsonValueKind.Object)
                            {
                                ApplyShmMetadataUnlocked(nestedShm);
                            }
                            ApplyShmMetadataUnlocked(prm);
                            if (prm.TryGetProperty("renderWidth", out var rw) && rw.TryGetInt32(out var rwi) && rwi > 0)
                                _width = rwi;
                            if (prm.TryGetProperty("renderHeight", out var rh) && rh.TryGetInt32(out var rhi) && rhi > 0)
                                _height = rhi;
                            becameReady = !_sceneReady;
                            _sceneReady = true;
                            _startupStage = "ready";
                            _startupProgress = 1.0;
                            _startupCurrent = null;
                            _startupTotal = null;
                        }
                        if (becameReady)
                        {
                            _logger.Info("RENDER", $"render first frame published (surface.ready): SHM={_shmName} ({_width}x{_height})");
                            _ = Task.Run(() => FlushPostReadyAsync(ct), CancellationToken.None);
                        }
                        StatusChanged?.Invoke(GetStatus());
                    }
                    else if (string.Equals(method, "load.progress", StringComparison.Ordinal)
                        && root.TryGetProperty("params", out var lpPrm)
                        && lpPrm.ValueKind == JsonValueKind.Object)
                    {
                        var update = ParseLoadProgressParams(lpPrm);
                        bool becameReady = false;
                        lock (_stateGate)
                        {
                            _startupStage = update.Stage;
                            _startupProgress = update.Ready
                                ? 1.0
                                : Math.Max(_startupProgress ?? 0.0, update.Progress);
                            _startupCurrent = update.Ready ? null : update.Current;
                            _startupTotal = update.Ready ? null : update.Total;
                            if (update.ColdCompile.HasValue)
                                _startupColdCompile = update.ColdCompile.Value;
                            if (!string.IsNullOrWhiteSpace(update.Message))
                                _startupMessage = update.Message;
                            if (update.Ready)
                            {
                                becameReady = !_sceneReady;
                                _sceneReady = true;
                            }
                        }
                        if (becameReady)
                        {
                            _ = Task.Run(() => FlushPostReadyAsync(ct), CancellationToken.None);
                        }
                        StatusChanged?.Invoke(GetStatus());
                    }
                    else if (string.Equals(method, "render.rayFallback", StringComparison.Ordinal)
                        && root.TryGetProperty("params", out var rfPrm)
                        && rfPrm.ValueKind == JsonValueKind.Object)
                    {
                        var reason = rfPrm.TryGetProperty("reason", out var reasonProp) && reasonProp.ValueKind == JsonValueKind.String
                            ? (reasonProp.GetString() ?? "Hardware ray tracing fallback triggered.")
                            : "Hardware ray tracing fallback triggered.";
                        var hwCap = rfPrm.TryGetProperty("hwRtCapable", out var capProp) && capProp.ValueKind == JsonValueKind.True;
                        var rtMode = rfPrm.TryGetProperty("rayTracing", out var rtProp) && rtProp.ValueKind == JsonValueKind.String
                            ? (rtProp.GetString() ?? "off")
                            : "off";

                        lock (_stateGate)
                        {
                            _hwRtCapable = hwCap;
                            _rayFallbackTriggered = !hwCap;
                            _lastRayFallbackReason = reason;
                        }

                        _logger.Warn("RENDER", $"render hardware ray tracing fallback -> {rtMode}: {reason}");
                        _renderLogs.AppendFormatted("WARN", "render", $"Ray tracing fallback -> {rtMode}: {reason}");
                        RayFallback?.Invoke(new RenderRayFallbackEvent(reason, hwCap, rtMode));
                    }
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            _renderLogs.AppendFormatted("WARN", "render", $"RPC read loop ended: {ex.Message}");
        }
        finally
        {
            foreach (var kv in _pending)
                kv.Value.TrySetCanceled();
            _pending.Clear();
        }
    }

    private void ResetStartupProgressUnlocked(bool initializing)
    {
        if (initializing)
        {
            _startupStage = "arenas";
            _startupProgress = 0.0;
            _startupCurrent = null;
            _startupTotal = null;
            _startupColdCompile = null;
            _startupMessage = null;
        }
        else
        {
            _startupStage = null;
            _startupProgress = null;
            _startupCurrent = null;
            _startupTotal = null;
            _startupColdCompile = null;
            _startupMessage = null;
        }
    }

    internal static RenderStartupProgressUpdate ParseLoadProgressParams(JsonElement prm)
    {
        var rawStage = prm.TryGetProperty("stage", out var stageProp) && stageProp.ValueKind == JsonValueKind.String
            ? (stageProp.GetString()?.Trim().ToLowerInvariant() ?? string.Empty)
            : string.Empty;

        var ready = (prm.TryGetProperty("ready", out var readyProp) && readyProp.ValueKind == JsonValueKind.True)
            || string.Equals(rawStage, "ready", StringComparison.Ordinal);

        var stage = ready
            ? "ready"
            : rawStage switch
            {
                "shaders" or "compile_shaders" or "first_frame" => "shaders",
                "accel" or "build_bvh" => "accel",
                "arenas" or "init_gpu" or "load_venue" or "load_vehicles" or "load_field" or "load_props" or "upload_gpu" or "preload_arenas" or "" => "arenas",
                _ => rawStage
            };

        double progress = 0.0;
        if (ready)
        {
            progress = 1.0;
        }
        else if (prm.TryGetProperty("progress", out var progProp) && progProp.TryGetDouble(out var pv) && double.IsFinite(pv))
        {
            progress = Math.Clamp(pv, 0.0, 0.99);
        }
        else if (prm.TryGetProperty("percent", out var pctProp) && pctProp.TryGetDouble(out var pctv) && double.IsFinite(pctv))
        {
            progress = Math.Clamp(pctv / 100.0, 0.0, 0.99);
        }

        int? current = prm.TryGetProperty("current", out var curProp) && curProp.TryGetInt32(out var curVal) && curVal > 0
            ? curVal
            : null;
        int? total = prm.TryGetProperty("total", out var totProp) && totProp.TryGetInt32(out var totVal) && totVal > 0
            ? totVal
            : null;
        bool? coldCompile = prm.TryGetProperty("coldCompile", out var coldProp)
            && (coldProp.ValueKind == JsonValueKind.True || coldProp.ValueKind == JsonValueKind.False)
            ? coldProp.GetBoolean()
            : null;

        string? message = null;
        if (prm.TryGetProperty("message", out var msgProp) && msgProp.ValueKind == JsonValueKind.String)
            message = msgProp.GetString();
        else if (prm.TryGetProperty("label", out var lblProp) && lblProp.ValueKind == JsonValueKind.String)
            message = lblProp.GetString();

        return new RenderStartupProgressUpdate(
            Stage: stage,
            Progress: progress,
            Current: current,
            Total: total,
            ColdCompile: coldCompile,
            Message: string.IsNullOrWhiteSpace(message) ? null : message.Trim(),
            Ready: ready);
    }

    private void ApplyShmMetadataUnlocked(JsonElement obj)
    {
        if (obj.TryGetProperty("name", out var nameProp) && nameProp.ValueKind == JsonValueKind.String)
            _shmName = nameProp.GetString() ?? _shmName;
        if (obj.TryGetProperty("width", out var wProp) && wProp.TryGetInt32(out var w) && w > 0)
            _width = w;
        if (obj.TryGetProperty("height", out var hProp) && hProp.TryGetInt32(out var h) && h > 0)
            _height = h;
    }

    private static List<GpuAdapterDetail> ParseAdapterDetails(JsonElement res)
    {
        var list = new List<GpuAdapterDetail>();
        if (!res.TryGetProperty("adapterDetails", out var arr) || arr.ValueKind != JsonValueKind.Array)
            return list;

        int i = 0;
        foreach (var item in arr.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object) continue;
            var idx = item.TryGetProperty("index", out var ip) && ip.TryGetInt32(out var iv) ? iv : i;
            var name = item.TryGetProperty("name", out var np) && np.ValueKind == JsonValueKind.String ? (np.GetString() ?? "") : "";
            var type = item.TryGetProperty("type", out var tp) && tp.ValueKind == JsonValueKind.String ? (tp.GetString() ?? "other") : "other";
            var vram = item.TryGetProperty("vramMb", out var vp) && vp.TryGetInt64(out var vv) ? vv : 0L;
            var hwRt = item.TryGetProperty("hwRtCapable", out var rp) && rp.ValueKind == JsonValueKind.True;
            if (!string.IsNullOrWhiteSpace(name))
                list.Add(new GpuAdapterDetail(idx, name, type, vram, hwRt));
            i++;
        }
        return list;
    }

    internal static bool TryParseAdapterIndex(string? adapterId, out int index)
    {
        index = 0;
        if (string.IsNullOrWhiteSpace(adapterId)) return false;
        var trimmed = adapterId.Trim();
        if (trimmed.StartsWith("adapter-", StringComparison.OrdinalIgnoreCase)
            && int.TryParse(trimmed["adapter-".Length..], out var devIdx) && devIdx >= 0)
        {
            index = devIdx;
            return true;
        }
        return false;
    }

    internal static RenderSettings BuildRenderSettings(
        string? adapterId,
        RenderQualityConfigDto? quality,
        JsonElement? rawQuality = null,
        string? venueId = null,
        bool rayFallbackTriggered = false,
        int defaultDeviceIndex = 0)
    {
        var settings = new RenderSettings
        {
            Device = Math.Max(0, defaultDeviceIndex)
        };
        if (TryParseAdapterIndex(adapterId, out var devIdx))
        {
            settings.Device = devIdx;
        }
        if (!string.IsNullOrWhiteSpace(venueId))
        {
            settings.Venue = string.Equals(venueId.Trim(), "none", StringComparison.OrdinalIgnoreCase)
                ? "none"
                : "default_studio";
        }
        if (quality is not null)
        {
            var presetLower = (quality.Preset ?? "medium").Trim().ToLowerInvariant();
            var mappedPreset = presetLower switch
            {
                "low" => "basic",
                "medium" => "medium",
                "high" or "ultra" => "high",
                _ => "medium"
            };
            settings.ApplyQualityPreset(mappedPreset);
            settings.ShadowQuality = quality.Shadows ? (mappedPreset == "high" ? "fine" : "standard") : "off";

            // Honor preset MSAA tier (4x on High/Ultra, 2x on Medium) without hard-capping to 2x.
            if (!quality.Msaa)
            {
                settings.Msaa = "off";
            }
            else if (string.Equals(settings.Msaa, "off", StringComparison.OrdinalIgnoreCase))
            {
                settings.Msaa = "2";
            }

            if (rawQuality.HasValue && rawQuality.Value.TryGetProperty("msaaSamples", out var msProp))
            {
                var msStr = msProp.ValueKind == JsonValueKind.Number
                    ? msProp.GetInt32().ToString()
                    : msProp.ValueKind == JsonValueKind.String ? msProp.GetString() : null;
                if (!string.IsNullOrWhiteSpace(msStr))
                    settings.Msaa = RenderSettings.NormalizeAntiAliasing(msStr);
            }

            if (rawQuality.HasValue && rawQuality.Value.TryGetProperty("edgeSmoothing", out var esProp)
                && (esProp.ValueKind == JsonValueKind.True || esProp.ValueKind == JsonValueKind.False))
            {
                settings.EdgeSmoothing = esProp.GetBoolean();
            }
            if (rawQuality.HasValue && rawQuality.Value.TryGetProperty("ambientOcclusion", out var aoProp)
                && (aoProp.ValueKind == JsonValueKind.True || aoProp.ValueKind == JsonValueKind.False))
            {
                settings.AmbientOcclusion = aoProp.GetBoolean();
            }
            if (rawQuality.HasValue && rawQuality.Value.TryGetProperty("anisotropy", out var anisoProp))
            {
                var afStr = anisoProp.ValueKind == JsonValueKind.Number
                    ? anisoProp.GetInt32().ToString()
                    : anisoProp.ValueKind == JsonValueKind.String ? anisoProp.GetString() : null;
                if (!string.IsNullOrWhiteSpace(afStr))
                    settings.Anisotropy = afStr;
            }

            if (rawQuality.HasValue && rawQuality.Value.TryGetProperty("plateFinish", out var pfProp) && pfProp.ValueKind == JsonValueKind.String)
            {
                settings.PlateMaterial = pfProp.GetString()?.Trim().ToLowerInvariant() switch
                {
                    "matte" => PlateMaterial.BlackGlass,
                    "green" => PlateMaterial.GreenFR4,
                    "amber" => PlateMaterial.Yellow3240,
                    _ => PlateMaterial.Carbon3K
                };
            }
            if (rawQuality.HasValue && rawQuality.Value.TryGetProperty("cncFinish", out var cfProp) && cfProp.ValueKind == JsonValueKind.String)
            {
                settings.CncMaterial = string.Equals(cfProp.GetString()?.Trim(), "raw", StringComparison.OrdinalIgnoreCase)
                    ? CncMaterial.BrushedAluminum
                    : CncMaterial.BlackAnodized;
            }

            // Ray tracing mode: honor fallback, explicit mode override, or preset tier (full on Ultra, balanced on High/Medium)
            if (rayFallbackTriggered)
            {
                settings.ApplyRayTracingPreset("off");
            }
            else if (rawQuality.HasValue && rawQuality.Value.TryGetProperty("rayTracingMode", out var rtmProp)
                && rtmProp.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(rtmProp.GetString()))
            {
                settings.ApplyRayTracingPreset(rtmProp.GetString()!.Trim().ToLowerInvariant());
            }
            else if (quality.RayTracing)
            {
                settings.ApplyRayTracingPreset(presetLower == "ultra" ? "full" : "balanced");
            }
            else
            {
                settings.ApplyRayTracingPreset("off");
            }

            // Forward active MainImaging / AimbotImaging preset & fine grading parameters
            var activeImaging = quality.PreviewAimbotCamera
                ? (quality.AimbotImaging ?? quality.MainImaging)
                : (quality.MainImaging ?? quality.AimbotImaging);

            JsonElement? activeRawImaging = null;
            if (rawQuality.HasValue)
            {
                var imgKey = quality.PreviewAimbotCamera ? "aimbotImaging" : "mainImaging";
                if (rawQuality.Value.TryGetProperty(imgKey, out var riEl) && riEl.ValueKind == JsonValueKind.Object)
                    activeRawImaging = riEl;
            }

            if (activeImaging is not null)
            {
                var mappedImgPreset = (activeImaging.IspProfile ?? "clean").Trim().ToLowerInvariant() switch
                {
                    "hikvision-low-exp" or "hikvision" => "hikvision",
                    "fpv-link" or "fpv" => "fpv",
                    "custom" => "custom",
                    _ => "broadcast"
                };
                if (mappedImgPreset == "custom")
                    settings.ImagingPreset = "custom";
                else
                    settings.ApplyImagingPreset(mappedImgPreset);

                if (double.IsFinite(activeImaging.ExposureEv)) settings.ExposureEv = (float)activeImaging.ExposureEv;
                if (double.IsFinite(activeImaging.Contrast)) settings.Contrast = (float)activeImaging.Contrast;
                if (double.IsFinite(activeImaging.Saturation)) settings.Saturation = (float)activeImaging.Saturation;
                if (double.IsFinite(activeImaging.Gamma)) settings.Gamma = (float)activeImaging.Gamma;
                if (double.IsFinite(activeImaging.BloomStrength)) settings.BloomStrength = (float)activeImaging.BloomStrength;
            }

            if (activeRawImaging.HasValue)
            {
                var ri = activeRawImaging.Value;
                if (ri.TryGetProperty("autoExposure", out var aeEl)
                    && (aeEl.ValueKind == JsonValueKind.True || aeEl.ValueKind == JsonValueKind.False))
                    settings.AutoExposure = aeEl.GetBoolean();
                if (ri.TryGetProperty("exposureMs", out var emEl) && emEl.TryGetDouble(out var emv) && double.IsFinite(emv))
                    settings.ExposureMs = (float)emv;
                if (ri.TryGetProperty("gainDb", out var gdEl) && gdEl.TryGetDouble(out var gdv) && double.IsFinite(gdv))
                    settings.GainDb = (float)gdv;
                if (ri.TryGetProperty("temperature", out var tEl) && tEl.TryGetDouble(out var tv) && double.IsFinite(tv))
                    settings.Temperature = (float)tv;
                if (ri.TryGetProperty("tint", out var tiEl) && tiEl.TryGetDouble(out var tiv) && double.IsFinite(tiv))
                    settings.Tint = (float)tiv;
                if (ri.TryGetProperty("bloomThreshold", out var btEl) && btEl.TryGetDouble(out var btv) && double.IsFinite(btv))
                    settings.BloomThreshold = (float)btv;
            }

            if (quality.PreviewAimbotCamera && rawQuality.HasValue
                && rawQuality.Value.TryGetProperty("aimbotExposureMs", out var aemEl)
                && aemEl.TryGetDouble(out var aemv) && double.IsFinite(aemv))
            {
                settings.ExposureMs = (float)aemv;
            }

            settings.Bloom = quality.Bloom;
            settings.TargetFps = RenderSettings.NormalizeOfficialTargetFps(quality.MaxFps);
        }

        settings.Normalize();
        return settings;
    }

    private async Task PumpStderrAsync(Process proc)
    {
        try
        {
            await ChildProcessGuard.DrainLinesAsync(proc.StandardError, line =>
            {
                if (!string.IsNullOrWhiteSpace(line))
                {
                    _renderLogs.Append(line);
                    if (line.Contains("[FATAL]", StringComparison.OrdinalIgnoreCase)
                        || line.Contains("Unhandled exception:", StringComparison.OrdinalIgnoreCase))
                    {
                        lock (_stateGate)
                            if (_process == proc) _lastError = line.Trim();
                    }
                }
            }).ConfigureAwait(false);
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException)
        {
            _renderLogs.AppendFormatted("WARN", "render", e.Message);
        }
    }

    private async Task StopUnlockedAsync()
    {
        CancellationTokenSource? ctsToDispose;
        Task? framePumpTask;
        RenderIndustrialCameraReader? indReader;
        bool wasIndConfigured;
        Action<bool>? indActiveCb;
        lock (_stateGate)
        {
            ctsToDispose = _sessionCts;
            _sessionCts = null;
            _frames?.Writer.TryComplete();
            _frames = null;
            framePumpTask = _framePumpTask;
            _framePumpTask = null;
            indReader = _industrialReader;
            wasIndConfigured = _industrialConfigured;
            indActiveCb = _onNativeIndustrialCameraActiveChanged;
            _industrialConfigured = false;
            _lastIndustrialConfigSig = string.Empty;
            _mockSessionActive = false;
        }
        indReader?.Detach();
        if (wasIndConfigured) indActiveCb?.Invoke(false);
        try { ctsToDispose?.Cancel(); } catch (ObjectDisposedException) { }
        try { _listener?.Stop(); } catch { }
        _listener = null;

        // Signal EOF first. Keep RPC open until the renderer finishes its last
        // frame, including any telemetry it is still publishing.
        if (_process is { } proc)
        {
            try
            {
                if (!proc.HasExited)
                {
                    try { proc.StandardInput.Close(); } catch { }
                    if (!proc.WaitForExit(1500))
                    {
                        proc.Kill(entireProcessTree: true);
                        proc.WaitForExit(1000);
                    }
                }
            }
            catch { }
            finally
            {
                proc.Dispose();
                _process = null;
            }
        }

        try { _stream?.Dispose(); } catch { }
        _stream = null;
        try { _client?.Dispose(); } catch { }
        _client = null;

        if (framePumpTask is not null)
        {
            try { await framePumpTask.WaitAsync(TimeSpan.FromSeconds(1)).ConfigureAwait(false); } catch { }
        }

        if (_readLoopTask is not null)
        {
            try { await _readLoopTask.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); } catch { }
            _readLoopTask = null;
        }

        try { ctsToDispose?.Dispose(); } catch { }

        lock (_stateGate)
        {
            _running = false;
            _sceneReady = false;
            ResetStartupProgressUnlocked(initializing: false);
            _pendingConfig = null;
            _lastAppliedSettingsSig = string.Empty;
            _shmName = string.Empty;
            _frameWriter = null;
        }
    }

    public async Task<bool> StopAsync(CancellationToken ct = default)
    {
        CancellationTokenSource? activeCts;
        lock (_stateGate) activeCts = _sessionCts;
        try { activeCts?.Cancel(); } catch (ObjectDisposedException) { }

        await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            bool wasRunning;
            lock (_stateGate)
                wasRunning = _running || _process is { HasExited: false };

            if (!wasRunning && _process is null && _listener is null && _stream is null)
                return false;

            lock (_stateGate) _lastError = null;
            await StopUnlockedAsync().ConfigureAwait(false);
            StatusChanged?.Invoke(GetStatus());
            return wasRunning;
        }
        finally
        {
            _lifecycleGate.Release();
        }
    }

    public async ValueTask DisposeAsync()
    {
        await _lifecycleGate.WaitAsync().ConfigureAwait(false);
        try
        {
            await StopUnlockedAsync().ConfigureAwait(false);
        }
        finally
        {
            _industrialReader?.Dispose();
            _lifecycleGate.Release();
            _lifecycleGate.Dispose();
            _writeGate.Dispose();
            _industrialSyncGate.Dispose();
        }
    }
}
