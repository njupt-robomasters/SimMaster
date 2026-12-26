using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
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
    private readonly ConcurrentDictionary<string, IReadOnlyList<string>> _syncJointsCache = new(StringComparer.OrdinalIgnoreCase);
    private readonly object _stateGate = new();
    private readonly object _frameGate = new();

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

    private JsonElement? _queuedFrame;
    private bool _framePumpActive;
    private Task? _framePumpTask;
    private string _lastCameraSignature = string.Empty;
    private string _lastRobotsSignature = string.Empty;
    private string _lastProjectilesSignature = string.Empty;
    private string _lastPropsSignature = string.Empty;
    private int _lastRestingCount;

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

    public bool IsAvailable => !string.IsNullOrWhiteSpace(_executablePath) && File.Exists(_executablePath);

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
        if (!_running || _stream is null || frameJson.ValueKind != JsonValueKind.Object)
            return;

        var cloned = frameJson.Clone();
        bool startPump;
        bool sceneReady;
        CancellationToken loopCt = CancellationToken.None;
        lock (_stateGate)
        {
            sceneReady = _sceneReady;
            if (sceneReady)
            {
                var cts = _sessionCts;
                if (cts is null) return;
                try { loopCt = cts.Token; }
                catch (ObjectDisposedException) { return; }
            }
        }

        lock (_frameGate)
        {
            _queuedFrame = cloned;
            startPump = sceneReady && !_framePumpActive;
            if (startPump) _framePumpActive = true;
        }

        if (startPump)
        {
            var pumpTask = Task.Run(() => DrainFrameQueueAsync(loopCt), CancellationToken.None);
            lock (_frameGate) _framePumpTask = pumpTask;
        }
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

    public async Task NotifyPropSyncAsync(SimPropSyncPayload? props, CancellationToken ct = default)
    {
        if (props is null || !_running || _stream is null)
            return;
        lock (_stateGate)
        {
            if (!_sceneReady) return;
        }

        try
        {
            var obj = new JsonObject
            {
                ["redBaseOpening"] = Math.Clamp(props.RedBaseOpening, 0.0, 1.0),
                ["blueBaseOpening"] = Math.Clamp(props.BlueBaseOpening, 0.0, 1.0),
                ["redBaseOffsetMm"] = Math.Clamp(props.RedBaseCrownOffsetMm, -280.0, 280.0),
                ["blueBaseOffsetMm"] = Math.Clamp(props.BlueBaseCrownOffsetMm, -280.0, 280.0),
                ["redOutpostAngle"] = props.RedOutpostAngleRad,
                ["blueOutpostAngle"] = props.BlueOutpostAngleRad,
                ["runeAngle"] = props.PowerRuneAngleRad,
                ["redStationDoor"] = Math.Clamp(props.StationDoorOpenRed, 0.0, 1.0),
                ["blueStationDoor"] = Math.Clamp(props.StationDoorOpenBlue, 0.0, 1.0),
            };
            await SendNotificationUnlockedAsync("props.setState", obj, ct).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger.Warn("RENDER", $"Prop sync notification failed: {ex.Message}");
        }
    }

    private async Task DrainFrameQueueAsync(CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            JsonElement frame;
            lock (_frameGate)
            {
                if (_queuedFrame is null)
                {
                    _framePumpActive = false;
                    return;
                }
                frame = _queuedFrame.Value;
                _queuedFrame = null;
            }

            if (!_running || _stream is null)
            {
                lock (_frameGate)
                {
                    _queuedFrame = null;
                    _framePumpActive = false;
                }
                return;
            }

            try
            {
                await DispatchFrameToRenderAsync(frame, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                lock (_frameGate) _framePumpActive = false;
                return;
            }
            catch (Exception ex)
            {
                _renderLogs.AppendFormatted("WARN", "render", $"Live frame sync error: {ex.Message}");
            }
        }

        lock (_frameGate) _framePumpActive = false;
    }

    private async Task DispatchFrameToRenderAsync(JsonElement frame, CancellationToken ct)
    {
        // 1. Arena hot-swap if arenaId changed
        if (frame.TryGetProperty("arenaId", out var arenaEl) && arenaEl.ValueKind == JsonValueKind.String)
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

        var previewAimbot = frame.TryGetProperty("quality", out var qEl)
            && qEl.ValueKind == JsonValueKind.Object
            && qEl.TryGetProperty("previewAimbotCamera", out var paEl)
            && paEl.ValueKind == JsonValueKind.True;

        var showOverheadBars = !frame.TryGetProperty("quality", out var qEl2)
            || qEl2.ValueKind != JsonValueKind.Object
            || !qEl2.TryGetProperty("showOverheadHealthBars", out var shbEl)
            || shbEl.ValueKind != JsonValueKind.False;

        int cameraMode = frame.TryGetProperty("cameraMode", out var cmEl) && cmEl.TryGetInt32(out var cm) ? cm : 3;

        var batch = new List<(string Method, JsonObject Params)>(4);

        // 2. Camera pose (MuJoCo Z-up -> render glTF Y-up)
        JsonElement? camEl = null;
        if (previewAimbot && frame.TryGetProperty("industrialCamera", out var indCam) && indCam.ValueKind == JsonValueKind.Object)
            camEl = indCam;
        else if (frame.TryGetProperty("mainCamera", out var mainCam) && mainCam.ValueKind == JsonValueKind.Object)
            camEl = mainCam;

        if (camEl.HasValue && TryBuildCameraSetJson(camEl.Value, out var camParams))
        {
            var camSig = camParams.ToJsonString();
            if (!string.Equals(camSig, _lastCameraSignature, StringComparison.Ordinal))
            {
                _lastCameraSignature = camSig;
                batch.Add(("camera.set", camParams));
            }
        }

        // 3. Robots state (MuJoCo Z-up -> render glTF Y-up)
        if (frame.TryGetProperty("robots", out var robotsEl) && robotsEl.ValueKind == JsonValueKind.Array)
        {
            if (RenderIndustrialCameraProtocol.TryExtractLocalRobotOwnerId(robotsEl, out var detectedOwner))
            {
                bool ownerChanged;
                lock (_stateGate)
                {
                    ownerChanged = !string.Equals(_industrialOwner, detectedOwner, StringComparison.Ordinal);
                    if (ownerChanged) _industrialOwner = detectedOwner;
                }
                if (ownerChanged) RequestIndustrialCameraSync();
            }

            var robotsParams = BuildRobotsSetStatesJson(robotsEl, cameraMode, showOverheadBars);
            var robotsSig = robotsParams.ToJsonString();
            if (!string.Equals(robotsSig, _lastRobotsSignature, StringComparison.Ordinal))
            {
                _lastRobotsSignature = robotsSig;
                batch.Add(("robots.setStates", robotsParams));
            }
        }

        // 4. Projectiles state (active + resting)
        if (frame.TryGetProperty("projectiles", out var projEl) && projEl.ValueKind == JsonValueKind.Array)
        {
            var (projParams, sig, restingCount) = BuildProjectilesSetStatesJson(projEl, _lastRestingCount);
            if (!string.Equals(sig, _lastProjectilesSignature, StringComparison.Ordinal))
            {
                _lastProjectilesSignature = sig;
                _lastRestingCount = restingCount;
                batch.Add(("projectiles.setStates", projParams));
            }
        }

        // 5. Arena props state (base, outpost, power rune, dart station)
        if (frame.TryGetProperty("props", out var propsEl) && propsEl.ValueKind == JsonValueKind.Object)
        {
            var propsParams = BuildPropsSetStateJson(propsEl);
            var sig = propsParams.ToJsonString();
            if (!string.Equals(sig, _lastPropsSignature, StringComparison.Ordinal))
            {
                _lastPropsSignature = sig;
                batch.Add(("props.setState", propsParams));
            }
        }

        // 6. Native zero-copy industrial camera pose (NEVER deduplicated so stationary robots still pump live frames)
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
                if (RenderIndustrialCameraProtocol.TryBuildPoseJson(indCamPose, reader.NextPoseTimestampNs(), out var indPoseParams, out var fovDeg))
                {
                    bool fovChanged;
                    lock (_stateGate)
                    {
                        fovChanged = Math.Abs(_industrialFovDeg - fovDeg) > 0.05;
                        if (fovChanged) _industrialFovDeg = fovDeg;
                    }
                    if (!configured || fovChanged)
                        RequestIndustrialCameraSync();
                    if (configured)
                        batch.Add(("industrial.pose", indPoseParams));
                }
            }
        }

        if (batch.Count > 0)
        {
            await SendNotificationsBatchUnlockedAsync(batch, ct).ConfigureAwait(false);
        }
    }

    internal static bool TryBuildCameraSetJson(JsonElement cam, out JsonObject result)
    {
        result = new JsonObject();
        if (!TryReadVec3(cam, "position", out var eyeMj) || !TryReadVec3(cam, "target", out var targetMj))
            return false;

        // MuJoCo Z-up -> glTF/render Y-up: (x, y, z)_mj -> (x, z, -y)_r
        double ex = eyeMj.X, ey = eyeMj.Z, ez = -eyeMj.Y;
        double tx = targetMj.X, ty = targetMj.Z, tz = -targetMj.Y;
        double dx = tx - ex, dy = ty - ey, dz = tz - ez;
        double horiz = Math.Sqrt(dx * dx + dz * dz);
        double yaw = horiz > 1e-7 ? Math.Atan2(dx, dz) : 0.0;
        double pitch = (horiz > 1e-7 || Math.Abs(dy) > 1e-7)
            ? Math.Clamp(Math.Atan2(dy, horiz), -1.56, 1.56)
            : 0.0;

        double fovDeg = cam.TryGetProperty("fovDeg", out var fovEl) && fovEl.TryGetDouble(out var fv) && double.IsFinite(fv)
            ? Math.Clamp(fv, 45.0, 105.0)
            : 68.0;

        result["eye"] = new JsonArray(ex, ey, ez);
        result["yaw"] = yaw;
        result["pitch"] = pitch;
        result["fovDeg"] = fovDeg;
        return true;
    }

    private JsonObject BuildRobotsSetStatesJson(JsonElement robotsArray, int cameraMode, bool showOverheadBars)
    {
        var outArr = new JsonArray();
        foreach (var r in robotsArray.EnumerateArray())
        {
            if (r.ValueKind != JsonValueKind.Object) continue;
            var robotId = r.TryGetProperty("robotId", out var idEl) && idEl.TryGetInt32(out var rid) ? rid : 3;
            var teamStr = r.TryGetProperty("team", out var tEl) && tEl.ValueKind == JsonValueKind.String ? tEl.GetString() : "red";
            int team = string.Equals(teamStr, "blue", StringComparison.OrdinalIgnoreCase) ? 1 : 0;
            var profileId = r.TryGetProperty("profileId", out var pEl) && pEl.ValueKind == JsonValueKind.String
                ? (pEl.GetString() ?? "wheel_leg")
                : "wheel_leg";
            int unitNumber = r.TryGetProperty("stickerNumber", out var uEl) && uEl.TryGetInt32(out var un)
                ? Math.Clamp(un, 0, 9)
                : (robotId % 100);
            double hp = r.TryGetProperty("hp", out var hpEl) && hpEl.TryGetDouble(out var hv) ? Math.Max(0.0, hv) : 200.0;
            double maxHp = r.TryGetProperty("maxHp", out var mhpEl) && mhpEl.TryGetDouble(out var mhv) ? Math.Max(1.0, mhv) : 200.0;
            double hpRatio = r.TryGetProperty("hpRatio", out var hrEl) && hrEl.TryGetDouble(out var hrv)
                ? Math.Clamp(hrv, 0.0, 1.0)
                : Math.Clamp(hp / maxHp, 0.0, 1.0);
            double respawn = r.TryGetProperty("respawnProgress", out var rpEl) && rpEl.TryGetDouble(out var rpv)
                ? Math.Clamp(rpv, 0.0, 1.0)
                : 0.0;
            int ledState = r.TryGetProperty("ledState", out var lsEl) && lsEl.TryGetInt32(out var lsv) ? lsv : 0;
            bool isLocal = r.TryGetProperty("isLocalPlayer", out var lpEl) && lpEl.ValueKind == JsonValueKind.True;
            bool isAlive = !r.TryGetProperty("isAlive", out var alEl) || alEl.ValueKind != JsonValueKind.False;

            TryReadVec3(r, "position", out var posMj);
            TryReadQuat(r, "orientation", out var qMj);

            // Convert MuJoCo Z-up pose to render glTF Y-up (Ry(yaw) * Rz(pitch) * Rx(roll))
            double sx = posMj.X, sy = posMj.Z, sz = -posMj.Y;
            var (yaw, pitch, roll) = MujocoQuatToRenderYzx(qMj);

            double gimbalYaw = r.TryGetProperty("gimbalYawRad", out var gyEl) && gyEl.TryGetDouble(out var gyv) ? gyv : 0.0;
            double gimbalPitch = r.TryGetProperty("gimbalPitchRad", out var gpEl) && gpEl.TryGetDouble(out var gpv) ? gpv : 0.0;

            var jointsArr = BuildOrderedJointPositions(profileId, r, gimbalYaw, gimbalPitch);

            var item = new JsonObject
            {
                ["id"] = $"{(team == 0 ? "r" : "b")}{robotId}",
                ["profileId"] = profileId,
                ["team"] = team,
                ["visible"] = true,
                ["lightsOn"] = isAlive && hp > 0.0,
                ["hidePitchInFpv"] = isLocal && cameraMode == 1,
                ["showHealthBar"] = showOverheadBars && !(isLocal && cameraMode == 1),
                ["unitNumber"] = unitNumber,
                ["hp"] = hp,
                ["maxHp"] = maxHp,
                ["hpRatio"] = hpRatio,
                ["respawnProgress"] = respawn,
                ["ledState"] = ledState,
                ["chassisPos"] = new JsonArray(sx, sy, sz),
                ["chassisYaw"] = yaw,
                ["chassisPitch"] = pitch,
                ["chassisRoll"] = roll,
                ["jointPositions"] = jointsArr
            };
            outArr.Add(item);
        }

        return new JsonObject { ["robots"] = outArr };
    }

    private JsonArray BuildOrderedJointPositions(
        string profileId,
        JsonElement robotObj,
        double gimbalYaw,
        double gimbalPitch)
    {
        var arr = new JsonArray();
        var syncJoints = _syncJointsCache.GetOrAdd(profileId, pid =>
        {
            try
            {
                var desc = EngineAssetLocator.ResolveRobotDescriptor(_assets, pid);
                return desc.SyncJoints is { Count: > 0 } ? desc.SyncJoints : [];
            }
            catch
            {
                return [];
            }
        });

        var hasJointsObj = robotObj.TryGetProperty("joints", out var jointsObj) && jointsObj.ValueKind == JsonValueKind.Object;
        if (syncJoints.Count > 0)
        {
            foreach (var jointName in syncJoints)
            {
                double val = 0.0;
                if (hasJointsObj && jointsObj.TryGetProperty(jointName, out var jVal) && jVal.TryGetDouble(out var d) && double.IsFinite(d))
                {
                    val = d;
                }
                else if (jointName.Contains("yaw", StringComparison.OrdinalIgnoreCase))
                {
                    val = gimbalYaw;
                }
                else if (jointName.Contains("pitch", StringComparison.OrdinalIgnoreCase))
                {
                    val = gimbalPitch;
                }
                arr.Add(val);
            }
        }
        else if (hasJointsObj)
        {
            foreach (var prop in jointsObj.EnumerateObject())
            {
                if (prop.Value.TryGetDouble(out var d) && double.IsFinite(d))
                    arr.Add(d);
            }
        }
        return arr;
    }

    internal static (double Yaw, double Pitch, double Roll) MujocoQuatToRenderYzx((double X, double Y, double Z, double W) qMj)
    {
        // Similarity conjugation M = Rx(-pi/2): q_sr = (qx, qz, -qy, qw)
        double x = qMj.X, y = qMj.Z, z = -qMj.Y, w = qMj.W;
        double len = Math.Sqrt(x * x + y * y + z * z + w * w);
        if (len < 1e-12) return (0.0, 0.0, 0.0);
        x /= len; y /= len; z /= len; w /= len;

        // Rotation matrix R = Ry(yaw) * Rz(pitch) * Rx(roll)
        double r00 = 1.0 - 2.0 * (y * y + z * z);
        double r10 = 2.0 * (x * y + z * w);
        double r11 = 1.0 - 2.0 * (x * x + z * z);
        double r12 = 2.0 * (y * z - x * w);
        double r20 = 2.0 * (x * z - y * w);

        double pitch = Math.Asin(Math.Clamp(r10, -1.0, 1.0));
        double yaw = Math.Atan2(-r20, r00);
        double roll = Math.Atan2(-r12, r11);
        return (yaw, pitch, roll);
    }

    private static (JsonObject Payload, string Signature, int RestingCount) BuildProjectilesSetStatesJson(
        JsonElement projectilesArray,
        int prevRestingCount)
    {
        var active = new JsonArray();
        var resting = new JsonArray();
        int restingSlot = 0;

        foreach (var p in projectilesArray.EnumerateArray())
        {
            if (p.ValueKind != JsonValueKind.Object) continue;
            if (!TryReadVec3(p, "position", out var posMj)) continue;
            bool isResting = p.TryGetProperty("isResting", out var rEl) && rEl.ValueKind == JsonValueKind.True;

            double px = posMj.X, py = posMj.Z, pz = -posMj.Y;
            if (isResting)
            {
                resting.Add(restingSlot++);
                resting.Add(px);
                resting.Add(py);
                resting.Add(pz);
                resting.Add(0.5);
            }
            else
            {
                TryReadVec3(p, "velocity", out var velMj);
                active.Add(px);
                active.Add(py);
                active.Add(pz);
                active.Add(velMj.X);
                active.Add(velMj.Z);
                active.Add(-velMj.Y);
                active.Add(0.05);
                active.Add(-1.0);
            }
        }

        var obj = new JsonObject { ["active"] = active };
        if (restingSlot > 0 || prevRestingCount > 0)
        {
            obj["reset"] = true;
            obj["resting"] = resting;
        }
        return (obj, obj.ToJsonString(), restingSlot);
    }

    private static JsonObject BuildPropsSetStateJson(JsonElement props)
    {
        var obj = new JsonObject();
        if (props.TryGetProperty("redBaseHp", out var v) && v.TryGetInt32(out var iv)) obj["redBaseHp"] = Math.Clamp(iv, 0, 10000);
        if (props.TryGetProperty("blueBaseHp", out v) && v.TryGetInt32(out iv)) obj["blueBaseHp"] = Math.Clamp(iv, 0, 10000);
        if (props.TryGetProperty("redBaseOpening", out v) && v.TryGetDouble(out var dv) && double.IsFinite(dv)) obj["redBaseOpening"] = Math.Clamp(dv, 0.0, 1.0);
        if (props.TryGetProperty("blueBaseOpening", out v) && v.TryGetDouble(out dv) && double.IsFinite(dv)) obj["blueBaseOpening"] = Math.Clamp(dv, 0.0, 1.0);
        if (props.TryGetProperty("redBaseCrownOffsetMm", out v) && v.TryGetDouble(out dv) && double.IsFinite(dv)) obj["redBaseOffsetMm"] = Math.Clamp(dv, -280.0, 280.0);
        if (props.TryGetProperty("blueBaseCrownOffsetMm", out v) && v.TryGetDouble(out dv) && double.IsFinite(dv)) obj["blueBaseOffsetMm"] = Math.Clamp(dv, -280.0, 280.0);
        if (props.TryGetProperty("redOutpostHp", out v) && v.TryGetInt32(out iv)) obj["redOutpostHp"] = Math.Clamp(iv, 0, 1000);
        if (props.TryGetProperty("blueOutpostHp", out v) && v.TryGetInt32(out iv)) obj["blueOutpostHp"] = Math.Clamp(iv, 0, 1000);
        if (props.TryGetProperty("redOutpostAngleRad", out v) && v.TryGetDouble(out dv) && double.IsFinite(dv)) obj["redOutpostAngle"] = dv;
        if (props.TryGetProperty("blueOutpostAngleRad", out v) && v.TryGetDouble(out dv) && double.IsFinite(dv)) obj["blueOutpostAngle"] = dv;
        if (props.TryGetProperty("redOutpostOwner", out v) && v.ValueKind == JsonValueKind.String)
            obj["redOutpostColor"] = string.Equals(v.GetString(), "blue", StringComparison.OrdinalIgnoreCase) ? 1 : 0;
        if (props.TryGetProperty("blueOutpostOwner", out v) && v.ValueKind == JsonValueKind.String)
            obj["blueOutpostColor"] = string.Equals(v.GetString(), "blue", StringComparison.OrdinalIgnoreCase) ? 1 : 0;
        if (props.TryGetProperty("stationDoorOpenRed", out v) && v.TryGetDouble(out dv) && double.IsFinite(dv))
            obj["redStationDoor"] = Math.Clamp(dv, 0.0, 1.0);
        if (props.TryGetProperty("stationDoorOpenBlue", out v) && v.TryGetDouble(out dv) && double.IsFinite(dv))
            obj["blueStationDoor"] = Math.Clamp(dv, 0.0, 1.0);

        if (props.TryGetProperty("powerRuneAngleRad", out v) && v.TryGetDouble(out dv) && double.IsFinite(dv))
        {
            obj["runeAngle"] = dv;
            obj["runeDirection"] = 0;
            var runeTeam = props.TryGetProperty("powerRuneTeam", out var rtEl) && rtEl.ValueKind == JsonValueKind.String
                ? rtEl.GetString()
                : "none";
            int litMask = props.TryGetProperty("powerRuneLitMask", out var lmEl) && lmEl.TryGetInt32(out var lmv) ? lmv : 0;
            int lockedMask = props.TryGetProperty("powerRuneLockedMask", out var lkmEl) && lkmEl.TryGetInt32(out var lkmv) ? lkmv : 0;
            bool largeMode = props.TryGetProperty("powerRuneLargeMode", out var lgEl) && lgEl.ValueKind == JsonValueKind.True;
            int progress = props.TryGetProperty("powerRuneProgress", out var pgEl) && pgEl.TryGetInt32(out var pgv) ? pgv : 0;

            bool isRed = string.Equals(runeTeam, "red", StringComparison.OrdinalIgnoreCase);
            bool isBlue = string.Equals(runeTeam, "blue", StringComparison.OrdinalIgnoreCase);
            obj["redRuneStage"] = isRed ? (lockedMask == 31 ? 2 : (litMask != 0 || lockedMask != 0 ? 1 : 0)) : 0;
            obj["blueRuneStage"] = isBlue ? (lockedMask == 31 ? 2 : (litMask != 0 || lockedMask != 0 ? 1 : 0)) : 0;
            obj["redRuneMask"] = isRed ? litMask : 0;
            obj["blueRuneMask"] = isBlue ? litMask : 0;
            obj["redRuneCompleted"] = isRed ? lockedMask : 0;
            obj["blueRuneCompleted"] = isBlue ? lockedMask : 0;
            obj["redRuneGroups"] = isRed ? progress : 0;
            obj["blueRuneGroups"] = isBlue ? progress : 0;
            obj["redRuneLarge"] = isRed && largeMode;
            obj["blueRuneLarge"] = isBlue && largeMode;
        }
        return obj;
    }

    private static bool TryReadVec3(JsonElement parent, string propName, out (double X, double Y, double Z) vec)
    {
        vec = (0.0, 0.0, 0.0);
        if (!parent.TryGetProperty(propName, out var el) || el.ValueKind != JsonValueKind.Object)
            return false;
        double x = el.TryGetProperty("x", out var xe) && xe.TryGetDouble(out var xv) && double.IsFinite(xv) ? xv : 0.0;
        double y = el.TryGetProperty("y", out var ye) && ye.TryGetDouble(out var yv) && double.IsFinite(yv) ? yv : 0.0;
        double z = el.TryGetProperty("z", out var ze) && ze.TryGetDouble(out var zv) && double.IsFinite(zv) ? zv : 0.0;
        vec = (x, y, z);
        return true;
    }

    private static bool TryReadQuat(JsonElement parent, string propName, out (double X, double Y, double Z, double W) quat)
    {
        quat = (0.0, 0.0, 0.0, 1.0);
        if (!parent.TryGetProperty(propName, out var el) || el.ValueKind != JsonValueKind.Object)
            return false;
        double x = el.TryGetProperty("x", out var xe) && xe.TryGetDouble(out var xv) && double.IsFinite(xv) ? xv : 0.0;
        double y = el.TryGetProperty("y", out var ye) && ye.TryGetDouble(out var yv) && double.IsFinite(yv) ? yv : 0.0;
        double z = el.TryGetProperty("z", out var ze) && ze.TryGetDouble(out var zv) && double.IsFinite(zv) ? zv : 0.0;
        double w = el.TryGetProperty("w", out var we) && we.TryGetDouble(out var wv) && double.IsFinite(wv) ? wv : 1.0;
        quat = (x, y, z, w);
        return true;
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
            _lastCameraSignature = string.Empty;
            _lastRobotsSignature = string.Empty;
            _lastProjectilesSignature = string.Empty;
            _lastPropsSignature = string.Empty;
            _lastRestingCount = 0;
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

        _ = Task.Run(() => PumpStderrAsync(proc), CancellationToken.None);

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

        bool startPump;
        lock (_frameGate)
        {
            startPump = _queuedFrame is not null && !_framePumpActive;
            if (startPump) _framePumpActive = true;
        }
        if (startPump)
        {
            var pumpTask = Task.Run(() => DrainFrameQueueAsync(ct), CancellationToken.None);
            lock (_frameGate) _framePumpTask = pumpTask;
        }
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

    private async Task SendNotificationsBatchUnlockedAsync(
        IReadOnlyList<(string Method, JsonObject Params)> notifications,
        CancellationToken ct)
    {
        var stream = _stream;
        if (stream is null || notifications.Count == 0) return;

        using var ms = new MemoryStream(notifications.Count * 256);
        var lenPrefix = new byte[4];
        foreach (var (method, parameters) in notifications)
        {
            var payload = new JsonObject
            {
                ["jsonrpc"] = "2.0",
                ["method"] = method,
                ["params"] = parameters
            };
            var utf8 = System.Text.Encoding.UTF8.GetBytes(payload.ToJsonString());
            System.Buffers.Binary.BinaryPrimitives.WriteInt32LittleEndian(lenPrefix, utf8.Length);
            ms.Write(lenPrefix, 0, 4);
            ms.Write(utf8, 0, utf8.Length);
        }

        var buffer = ms.GetBuffer();
        var length = (int)ms.Length;
        await _writeGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var activeStream = _stream;
            if (activeStream is null) return;
            await activeStream.WriteAsync(buffer.AsMemory(0, length), ct).ConfigureAwait(false);
        }
        finally
        {
            _writeGate.Release();
        }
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
            while (await proc.StandardError.ReadLineAsync().ConfigureAwait(false) is { } line)
            {
                if (!string.IsNullOrWhiteSpace(line))
                {
                    _renderLogs.Append(line);
                    if (line.Contains("[FATAL]", StringComparison.OrdinalIgnoreCase)
                        || line.Contains("Unhandled exception:", StringComparison.OrdinalIgnoreCase))
                    {
                        lock (_stateGate) _lastError = line.Trim();
                    }
                }
            }
        }
        catch { }
    }

    private async Task StopUnlockedAsync()
    {
        CancellationTokenSource? ctsToDispose;
        RenderIndustrialCameraReader? indReader;
        bool wasIndConfigured;
        Action<bool>? indActiveCb;
        lock (_stateGate)
        {
            ctsToDispose = _sessionCts;
            _sessionCts = null;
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

        Task? framePumpTask;
        lock (_frameGate)
        {
            _queuedFrame = null;
            _framePumpActive = false;
            framePumpTask = _framePumpTask;
            _framePumpTask = null;
        }

        try { _stream?.Dispose(); } catch { }
        _stream = null;
        try { _client?.Dispose(); } catch { }
        _client = null;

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
            _lastCameraSignature = string.Empty;
            _lastRobotsSignature = string.Empty;
            _lastProjectilesSignature = string.Empty;
            _lastPropsSignature = string.Empty;
            _lastRestingCount = 0;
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
