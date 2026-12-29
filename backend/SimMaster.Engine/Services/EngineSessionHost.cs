using System.Diagnostics;
using System.Numerics;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;
using SimMaster.Mcu;
using SimMaster.Physics;
using SimMaster.Sensors;

namespace SimMaster.Engine.Services;

/// <summary>
/// Callback interface implemented by the WebSocket transport host (EngineServer)
/// so EngineSessionHost can send personalized replies and broadcasts without tight coupling.
/// </summary>
public interface IClientMessenger
{
    bool IsLocalClient(string clientId) => false;
    Task SendToClientAsync<T>(string clientId, string type, T payload, string? requestId = null, CancellationToken ct = default);
    Task BroadcastAsync<T>(string type, T payload, string? excludeClientId = null, CancellationToken ct = default);
    Task BroadcastPersonalizedAsync<T>(string type, Func<string, T> payloadFactory, CancellationToken ct = default);
}

/// <summary>
/// Thin facade coordinating headless SimMaster.Engine subsystems (MCU HIL, Sensors/USB-IP/MID-360,
/// loopback WebRTC relay, native render child process, and unified logs).
/// Subsystems remain uninterrupted across active controller lease handovers.
/// </summary>
public sealed class EngineSessionHost : IAsyncDisposable
{
    private readonly UserDataPaths _paths;
    private readonly bool _embedded;
    private volatile AssetSlotPaths _assets;
    internal AssetBlobStore AssetStore { get; }
    internal AssetSlotPaths AssetView => _assets;
    private readonly RollingLogger _logger;
    private readonly RollingLogBuffer _engineLogs = new(3000);
    private readonly RollingLogBuffer _mcuLogs = new(2000);
    private readonly RollingLogBuffer _renderLogs = new(2000);
    private readonly ControlLeaseManager _lease = new();
    private readonly Stopwatch _uptime = Stopwatch.StartNew();
    private readonly object _stateGate = new();
    private readonly object _disconnectTimerGate = new();

    private readonly McuRuntimeCatalog _mcuRuntimes;
    private readonly RenderProcessManager _render;
    private readonly SensorsBridgeCoordinator _sensors;
    private readonly McuHilSessionCoordinator _mcu;
    private readonly EngineEnvelopeRouter _router;

    private IClientMessenger? _messenger;
    private CancellationTokenSource? _disconnectStopCts;
    private volatile bool _disposed;
    private int _disposeStarted;

    private ArenaMapId _arenaMapId = ArenaMapId.Arena7v7;
    private string _venueId = "default_studio";
    private string _activeProfileId;
    private int _activeRobotId = (int)RobotSlotId.Red3Infantry;
    private MatchSnapshotDto _matchSnapshot;
    private long _matchSequence;
    private long _resetSequence;
    private readonly LobbyRules _lobbyRules = new();

    internal IClientMessenger? Messenger => _messenger;
    internal SensorsBridgeCoordinator Sensors => _sensors;
    internal string ActiveProfileId { get { lock (_stateGate) return _activeProfileId; } }
    internal TimeSpan LastClientDisconnectGracePeriod { get; set; } = TimeSpan.FromSeconds(3);

    public ControlLeaseManager LeaseManager => _lease;
    public IndustrialCameraBridge CameraBridge => _sensors.CameraBridge;
    public CameraStream CameraStream => _sensors.CameraStream;
    public Mid360Feed? Mid360Feed => _sensors.Mid360Feed;
    internal IEnumerable<int> LiveDebugPorts()
    {
        foreach (int port in _mcu.LiveDebugPorts()) yield return port;
        if (_sensors.ActiveUsbIpServer is { } usb) yield return usb.Port;
    }

    internal Task CloseUnpairedSensorsAsync() => _sensors.CloseUnpairedSensorsAsync();

    internal bool PeripheralsActive
    {
        get
        {
            if (_sensors.ActiveUsbIpServer is { CameraAttached: true } or { SerialAttached: true }
                || Mid360Bridge?.HasRecentClient == true) return true;
            var ports = _mcu.LiveDebugPorts();
            if (ports.Length == 0) return false;
            try
            {
                return System.Net.NetworkInformation.IPGlobalProperties.GetIPGlobalProperties()
                    .GetActiveTcpConnections().Any(connection =>
                        connection.State == System.Net.NetworkInformation.TcpState.Established &&
                        ports.Contains(connection.LocalEndPoint.Port));
            }
            catch (Exception e) when (e is PlatformNotSupportedException or System.Net.NetworkInformation.NetworkInformationException)
            {
                // If this OS cannot inspect TCP, preserve an attached debugger.
                return true;
            }
        }
    }

    public Mid360Bridge? Mid360Bridge => _sensors.Mid360Bridge;
    public Vt13State LastVt13 => _mcu.LastVt13;
    public MujocoArenaPhysicsWorld? ActiveHilWorld => _mcu.ActiveHilWorld;
    public McuSimulation? ActiveMcuSimulation => _mcu.ActiveMcuSimulation;
    public IReadOnlyList<CdcChannel> ActiveMcuCdcChannels => _mcu.ActiveCdcChannels;
    public event Action<IReadOnlyList<CdcChannel>>? McuCdcChannelsChanged
    {
        add => _mcu.CdcChannelsChanged += value;
        remove => _mcu.CdcChannelsChanged -= value;
    }
    public bool IsMcuHilRunning => _mcu.IsRunning;
    public double LocalRobotTimeScale => _mcu.LocalRobotTimeScale;
    public RenderProcessManager Render => _render;
    public UserDataPaths Paths => _paths;
    public RollingLogger Logger => _logger;

    public EngineSessionHost(EngineCliOptions options)
    {
        _embedded = options.Embedded;
        _paths = UserDataPaths.Resolve(
            cliConfigDir: options.ConfigDir,
            cliLogDir: options.LogDir,
            cliCacheDir: options.CacheDir);
        Directory.CreateDirectory(_paths.ConfigDir);
        Directory.CreateDirectory(_paths.LogsDir);

        _logger = new RollingLogger(_paths.LogsDir, SimMaster.Core.LogLevel.Info, componentName: "SimMaster.Engine", filePrefix: "SimMasterEngine");
        LogInfo("BOOT", $"SimMaster.Engine v{EngineProtocolConstants.EngineVersion} initializing (PID={Environment.ProcessId}, config={_paths.ConfigDir}, logs={_paths.LogsDir}, cache={_paths.CacheDir})");

        // A missing explicit or portable tree must never inherit assets from a parent checkout.
        var root = options.AssetsDir;
        if (string.IsNullOrWhiteSpace(root) && EnginePackage.IsStandalone(_paths.AppRootDir))
            root = Path.Combine(_paths.AppRootDir, "assets");
        _assets = string.IsNullOrWhiteSpace(root)
            ? EngineAssetLocator.DiscoverAssets(null)
            : AssetSlotLocator.FromRoot(root);
        AssetStore = new AssetBlobStore(_paths.CacheDir, _assets.AssetManifestPath is null ? null : _assets, UpdateAssets);
        _mcuRuntimes = new McuRuntimeCatalog(options, _paths.AppRootDir, _assets.RepoRoot);
        _activeProfileId = EngineAssetLocator.ResolveDefaultProfileId(_assets);

        _render = new RenderProcessManager(_paths, _assets, _logger, _renderLogs, options.RenderPath);
        _render.StatusChanged += status =>
        {
            if (_messenger is not null)
                _ = _messenger.BroadcastAsync("render.status", status);
        };

        _matchSnapshot = McuHilBridgeSupport.CreateDefaultMatchSnapshot(_arenaMapId, _activeProfileId, _activeRobotId, _matchSequence, _resetSequence);
        _sensors = new SensorsBridgeCoordinator(options, _assets, LogInfo, LogWarn, _lease,
            getMessenger: () => _messenger, getProfileId: () => ActiveProfileId);
        _mcu = new McuHilSessionCoordinator(
            _paths, () => AssetView, _mcuRuntimes, _logger, _mcuLogs, LogInfo, LogWarn,
            GetSessionContext, UpdateActiveArenaContext, () => _messenger, () => _lease.HasMcuScopeSubscribers);
        _mcu.CdcChannelsChanged += OnMcuCdcChannelsChanged;
        _router = new EngineEnvelopeRouter(this, _lease, _mcu, _sensors, _uptime);

        _mcu.InitializeBoardsFromCatalog(_activeProfileId);
    }

    private void UpdateAssets(AssetSlotPaths assets)
    {
        _assets = assets;
        _render.UpdateAssets(assets);
        _sensors.UpdateAssets(assets);
        if (!_mcu.IsRunning) _mcu.InitializeBoardsFromCatalog(ActiveProfileId);
    }

    private void OnMcuCdcChannelsChanged(IReadOnlyList<CdcChannel> channels)
    {
        if (_disposed) return;
        var snapshot = channels is { Count: > 0 } ? channels.ToArray() : [];
        var firmwareDescriptor = snapshot.FirstOrDefault(c => c.FirmwareDescriptor is { IsValid: true })?.FirmwareDescriptor;
        _sensors.SetDesiredCdcSerial(snapshot, firmwareDescriptor);
        _ = Task.Run(async () =>
        {
            try
            {
                if (_disposed) return;
                await _sensors.SyncLatestCdcSerialAsync().ConfigureAwait(false);
                if (!_disposed && _messenger is { } messenger)
                    await messenger.BroadcastAsync("sensors.status", GetSensorsStatus()).ConfigureAwait(false);
            }
            catch (OperationCanceledException) { }
            catch (ObjectDisposedException) { }
            catch (Exception ex)
            {
                LogWarn("SENSORS", $"MCU CDC serial USB/IP sync failed: {ex.Message}");
            }
        });
    }

    public void AttachTransport(IClientMessenger messenger)
    {
        _messenger = messenger;
    }

    public EngineCapabilitiesDto BuildCapabilities(string clientKind)
    {
        var backends = new List<string> { "three-webgpu", "three-webgl2" };
        if (_render.IsAvailable) backends.Add("render-shm");

        return new EngineCapabilitiesDto(
            LocalEngineConnected: true,
            IsElectronShell: string.Equals(clientKind, "electron", StringComparison.OrdinalIgnoreCase),
            AvailableMcuBackends: _mcuRuntimes.Available,
            CanUseOpenOcd: _mcuRuntimes.CanUseOpenOcd,
            CanBridgeWslSensors: SensorRoute.Supported,
            CanUseNativeRender: _render.IsAvailable,
            AllowDirectControlInRoom: _lobbyRules.AllowDirectControl,
            AvailableRenderBackends: backends,
            HasWebGpu: true,
            IsSecureContext: true);
    }

    public EngineWelcomePayload BuildWelcomePayload(string clientId, string clientKind)
    {
        CancelDisconnectGraceTimer();
        var render = _render.BeginDiscovery();
        return new EngineWelcomePayload(
            ProtocolVersion: EngineProtocolConstants.ProtocolVersion,
            EngineVersion: EngineProtocolConstants.EngineVersion,
            EnginePid: Environment.ProcessId,
            OsPlatform: PlatformServices.Name,
            Capabilities: BuildCapabilities(clientKind),
            Lease: _lease.GetStateForClient(clientId),
            Gpus: GpuEnumerator.Enumerate(render.AdapterDetails ?? []),
            Render: render,
            Sensors: GetSensorsStatus(),
            McuBoards: GetMcuBoardsSnapshot(),
            SystemUserName: _messenger?.IsLocalClient(clientId) == true ? ResolveSystemUserName() : null,
            HostMode: _embedded ? "desktop-embedded" : "standalone",
            AssetsLocal: AssetStore.Local,
            AssetsOverridden: AssetStore.Overridden);
    }

    public EngineStatePushPayload BuildFullStateSnapshot() => new(
        Match: BuildMatchSnapshot(),
        McuBoards: GetMcuBoardsSnapshot(),
        Sensors: GetSensorsStatus(),
        Render: _render.GetStatus());

    private static string? ResolveSystemUserName()
    {
        var userName = Environment.UserName?.Trim();
        return string.IsNullOrEmpty(userName) ? null : userName;
    }

    public IReadOnlyList<McuBoardTelemetryDto> GetMcuBoardsSnapshot() => _mcu.GetBoardsSnapshot();
    public SensorsBridgeStatusDto GetSensorsStatus() => _sensors.GetStatus();

    public Task OnClientDisconnectedAsync(string clientId, CancellationToken ct = default) =>
        OnClientDisconnectedAsync(clientId, ownerToken: null, ct);

    public async Task OnClientDisconnectedAsync(string clientId, string? ownerToken, CancellationToken ct = default)
    {
        var change = _lease.UnregisterClient(clientId, ownerToken);
        LogInfo("WS", $"Client disconnected: {clientId} (remaining={change.ConnectedClientsCount}, active={change.ActiveControllerClientId ?? "none"}, epoch={change.LeaseEpoch})");
        if (change.LeaseChanged && _messenger is not null)
        {
            await _messenger.BroadcastPersonalizedAsync(
                "control.leaseChanged",
                targetId => _lease.GetStateForClient(targetId),
                ct).ConfigureAwait(false);
        }

        if (change.ConnectedClientsCount == 0 && _mcu.IsRunning && !_disposed)
        {
            ScheduleLastClientDisconnectStop();
        }
    }

    private void ScheduleLastClientDisconnectStop()
    {
        CancellationTokenSource cts;
        lock (_disconnectTimerGate)
        {
            if (_disposed) return;
            try { _disconnectStopCts?.Cancel(); } catch (ObjectDisposedException) { }
            cts = new CancellationTokenSource();
            _disconnectStopCts = cts;
        }

        var grace = LastClientDisconnectGracePeriod;
        LogInfo("MCU", $"Last WebSocket client disconnected while MCU HIL is active; scheduling auto-stop in {grace.TotalSeconds:F1}s.");
        _ = Task.Run(async () =>
        {
            try
            {
                do { await Task.Delay(grace, cts.Token).ConfigureAwait(false); }
                while (PeripheralsActive);
                if (cts.IsCancellationRequested || _disposed) return;
                if (_lease.ConnectedClientsCount > 0) return;
                if (_mcu.IsRunning)
                    await _mcu.StopHilAsync("last-client-disconnected", CancellationToken.None).ConfigureAwait(false);
            }
            catch (OperationCanceledException) { }
            catch (Exception ex)
            {
                LogWarn("MCU", $"MCU HIL auto-stop after last-client disconnect failed: {ex.Message}");
            }
            finally
            {
                lock (_disconnectTimerGate)
                {
                    if (ReferenceEquals(_disconnectStopCts, cts))
                        _disconnectStopCts = null;
                }
                cts.Dispose();
            }
        });
    }

    private void CancelDisconnectGraceTimer()
    {
        CancellationTokenSource? cts;
        lock (_disconnectTimerGate)
        {
            cts = _disconnectStopCts;
            _disconnectStopCts = null;
        }
        if (cts is not null)
        {
            try { cts.Cancel(); } catch (ObjectDisposedException) { }
            LogInfo("MCU", "Client reconnected within grace window; canceled scheduled MCU HIL auto-stop.");
        }
    }

    public async Task HandleBinaryFrameAsync(string clientId, string connectionToken, ReadOnlyMemory<byte> payload, CancellationToken ct = default)
    {
        if (!_lease.OwnsConnection(clientId, connectionToken) || !_lease.IsActiveController(clientId))
        {
            var lease = _lease.GetStateForClient(clientId);
            await SendReplyAsync(
                clientId,
                "control.rejected",
                new ControlRejectedPayload(
                    RequestType: SensorsBridgeCoordinator.ClassifyBinaryFrameRequestType(payload.Span),
                    Reason: "Client is in read-only follower mode. Send control.takeover to acquire control.",
                    ActiveControllerClientId: lease.ActiveControllerClientId,
                    LeaseEpoch: lease.LeaseEpoch),
                reqId: null,
                ct).ConfigureAwait(false);
            return;
        }

        await _sensors.HandleBinaryFrameAsync(clientId, payload, _messenger, ct).ConfigureAwait(false);
    }

    public Task HandleTextEnvelopeAsync(
        string connectionClientId,
        string connectionOwnerToken,
        Func<string, string, string?, ClientIdBindResult> tryBindClientId,
        ReadOnlyMemory<byte> utf8Json,
        CancellationToken ct = default) =>
        _router.RouteTextEnvelopeAsync(connectionClientId, connectionOwnerToken, tryBindClientId, utf8Json, ct);

    internal void HandleMid360TextEnvelope(IncomingEngineEnvelope envelope)
    {
        var feed = _sensors.Mid360Feed;
        if (feed is null || _disposed || envelope.Payload.ValueKind != JsonValueKind.Object)
            return;

        var payload = envelope.Payload;
        uint sensorIndex = ReadUInt32Property(payload, "sensorIndex", 0u);
        ulong timestampNs = ReadUInt64Property(
            payload,
            "timestampNs",
            (ulong)DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() * 1_000_000UL);

        try
        {
            if (payload.TryGetProperty("smldBase64", out var b64Prop) && b64Prop.ValueKind == JsonValueKind.String)
            {
                var b64 = b64Prop.GetString();
                if (!string.IsNullOrWhiteSpace(b64))
                {
                    var smldBytes = Convert.FromBase64String(b64);
                    _ = feed.TryPublishBinaryFrame(smldBytes, out _, out _);
                }
            }
            else if (payload.TryGetProperty("points", out var ptsProp) && ptsProp.ValueKind == JsonValueKind.Array)
            {
                var count = ptsProp.GetArrayLength();
                if (count > 0 && count <= Mid360BinaryFrameParser.MaxPointsPerFrame && sensorIndex <= int.MaxValue)
                {
                    var pts = new Mid360Point[count];
                    int idx = 0;
                    foreach (var item in ptsProp.EnumerateArray())
                    {
                        if (TryReadMid360Point(item, out var pt))
                            pts[idx++] = pt;
                    }
                    if (idx > 0)
                    {
                        long tsNs = timestampNs > long.MaxValue ? long.MaxValue : (long)timestampNs;
                        _ = feed.TryPublishScan((int)sensorIndex, tsNs, pts.AsSpan(0, idx));
                    }
                }
            }

            if (payload.TryGetProperty("imu", out var imuProp))
            {
                long tsLong = timestampNs > long.MaxValue ? long.MaxValue : (long)timestampNs;
                if (imuProp.ValueKind == JsonValueKind.Object)
                {
                    PublishImuElement(feed, (int)sensorIndex, tsLong, imuProp);
                }
                else if (imuProp.ValueKind == JsonValueKind.Array)
                {
                    foreach (var sample in imuProp.EnumerateArray())
                    {
                        if (sample.ValueKind == JsonValueKind.Object)
                            PublishImuElement(feed, (int)sensorIndex, tsLong, sample);
                    }
                }
            }
        }
        catch (FormatException) { }
        catch (ObjectDisposedException) { }
    }

    private static void PublishImuElement(Mid360Feed feed, int sensorIndex, long defaultTimestampNs, JsonElement imuEl)
    {
        if (!TryReadVector3Property(imuEl, "angularVelocity", out var angVel))
            angVel = Vector3.Zero;
        if (!TryReadVector3Property(imuEl, "specificForce", out var specForce))
            specForce = new Vector3(0f, 0f, 9.81f);
        long tsNs = defaultTimestampNs;
        if (imuEl.TryGetProperty("timestampNs", out var tsEl))
        {
            if (tsEl.TryGetInt64(out var parsed)) tsNs = parsed;
            else if (tsEl.TryGetDouble(out var parsedD) && double.IsFinite(parsedD) && parsedD >= 0)
                tsNs = (long)Math.Min(parsedD, long.MaxValue);
        }
        _ = feed.TryPublishImu(sensorIndex, tsNs, angVel, specForce);
    }

    private static bool TryReadMid360Point(JsonElement el, out Mid360Point pt)
    {
        pt = default;
        if (el.ValueKind == JsonValueKind.Object)
        {
            float x = ReadSingleProperty(el, "x", 0f);
            float y = ReadSingleProperty(el, "y", 0f);
            float z = ReadSingleProperty(el, "z", 0f);
            byte refl = (byte)Math.Clamp(ReadInt32Property(el, "reflectivity", (x == 0f && y == 0f && z == 0f) ? 0 : 100), 0, 255);
            byte tag = (byte)Math.Clamp(ReadInt32Property(el, "tag", 0), 0, 255);
            pt = new Mid360Point(x, y, z, refl, tag);
            return true;
        }
        if (el.ValueKind == JsonValueKind.Array && el.GetArrayLength() >= 3)
        {
            float x = el[0].TryGetSingle(out var vx) ? vx : 0f;
            float y = el[1].TryGetSingle(out var vy) ? vy : 0f;
            float z = el[2].TryGetSingle(out var vz) ? vz : 0f;
            byte refl = el.GetArrayLength() >= 4 && el[3].TryGetInt32(out var vr)
                ? (byte)Math.Clamp(vr, 0, 255)
                : (byte)((x == 0f && y == 0f && z == 0f) ? 0 : 100);
            byte tag = el.GetArrayLength() >= 5 && el[4].TryGetInt32(out var vt)
                ? (byte)Math.Clamp(vt, 0, 255)
                : (byte)0;
            pt = new Mid360Point(x, y, z, refl, tag);
            return true;
        }
        return false;
    }

    private static bool TryReadVector3Property(JsonElement obj, string propName, out Vector3 value)
    {
        value = Vector3.Zero;
        if (!obj.TryGetProperty(propName, out var el) || el.ValueKind != JsonValueKind.Object)
            return false;
        value = new Vector3(
            ReadSingleProperty(el, "x", 0f),
            ReadSingleProperty(el, "y", 0f),
            ReadSingleProperty(el, "z", 0f));
        return true;
    }

    private static float ReadSingleProperty(JsonElement obj, string name, float fallback) =>
        obj.TryGetProperty(name, out var el) && el.TryGetSingle(out var v) && float.IsFinite(v) ? v : fallback;

    private static int ReadInt32Property(JsonElement obj, string name, int fallback) =>
        obj.TryGetProperty(name, out var el) && el.TryGetInt32(out var v) ? v : fallback;

    private static uint ReadUInt32Property(JsonElement obj, string name, uint fallback) =>
        obj.TryGetProperty(name, out var el) && el.TryGetUInt32(out var v) ? v : fallback;

    private static ulong ReadUInt64Property(JsonElement obj, string name, ulong fallback)
    {
        if (!obj.TryGetProperty(name, out var el)) return fallback;
        if (el.TryGetUInt64(out var u)) return u;
        if (el.TryGetInt64(out var i) && i >= 0) return (ulong)i;
        if (el.TryGetDouble(out var d) && double.IsFinite(d) && d >= 0) return (ulong)Math.Min(d, ulong.MaxValue);
        return fallback;
    }

    internal SessionContextSnapshot GetSessionContext()
    {
        lock (_stateGate)
            return new SessionContextSnapshot(_arenaMapId, _activeProfileId, _activeRobotId, _matchSnapshot);
    }

    internal void UpdateActiveArenaContext(ArenaMapId? mapId, string? profileId, int? robotId)
    {
        lock (_stateGate)
        {
            if (mapId.HasValue) _arenaMapId = mapId.Value;
            if (!string.IsNullOrWhiteSpace(profileId)) _activeProfileId = profileId;
            if (robotId is > 0) _activeRobotId = robotId.Value;
        }
    }

    internal async Task HandleStartArenaAsync(SimStartArenaPayload? req, string? reqId, string clientId, CancellationToken ct)
    {
        if (req is null) return;
        string profileId;
        lock (_stateGate)
        {
            if (ArenaMapMetadata.TryParseArenaId(req.ArenaId, out var parsedMap)) _arenaMapId = parsedMap;
            if (!string.IsNullOrWhiteSpace(req.VenueId)) _venueId = req.VenueId.Trim();
            if (!string.IsNullOrWhiteSpace(req.ProfileId)) _activeProfileId = req.ProfileId.Trim();
            if (req.RobotId > 0) _activeRobotId = req.RobotId;
            _resetSequence++;
            _matchSequence++;
            _matchSnapshot = McuHilBridgeSupport.CreateDefaultMatchSnapshot(_arenaMapId, _activeProfileId, _activeRobotId, _matchSequence, _resetSequence);
            profileId = _activeProfileId;
        }

        await _mcu.ResetForArenaChangeAsync(profileId, "arena-changed", ct).ConfigureAwait(false);
        LogInfo("ARENA", $"Started arena={ArenaMapMetadata.GetArenaIdString(_arenaMapId)}, venue={_venueId}, profile={profileId}, robotId={_activeRobotId}");

        var snapshot = BuildFullStateSnapshot();
        await SendReplyAsync(clientId, "engine.statePush", snapshot, reqId, ct).ConfigureAwait(false);
        if (_messenger is not null)
            await _messenger.BroadcastAsync("engine.statePush", snapshot, excludeClientId: clientId, ct).ConfigureAwait(false);
    }

    internal async Task HandlePlayerActionAsync(SimPlayerActionPayload? req, CancellationToken ct)
    {
        if (req is null || string.IsNullOrWhiteSpace(req.Action)) return;
        ArenaMapId arenaMap;
        RobotSlotId slot;
        lock (_stateGate)
        {
            _matchSequence++;
            _matchSnapshot = _matchSnapshot with { Sequence = _matchSequence };
            arenaMap = _arenaMapId;
            slot = (RobotSlotId)_activeRobotId;
        }

        _mcu.ApplyPlayerAction(req.Action, arenaMap, slot, req.SpawnPosition, req.SpawnYawRad);
        if (_messenger is not null)
            await _messenger.BroadcastAsync("engine.statePush", new EngineStatePushPayload(Match: BuildMatchSnapshot()), ct: ct).ConfigureAwait(false);
    }

    internal async Task HandleRefereeCommandAsync(SimRefereeCommandPayload? req, CancellationToken ct)
    {
        if (req is null || string.IsNullOrWhiteSpace(req.Action)) return;
        ArenaMapId arenaMap;
        RobotSlotId slot;
        lock (_stateGate)
        {
            _matchSequence++;
            var normalized = req.Action.Trim().ToLowerInvariant();
            if (normalized is "reset" or "reset_match" or "reset-match")
            {
                _resetSequence++;
                _matchSnapshot = McuHilBridgeSupport.CreateDefaultMatchSnapshot(_arenaMapId, _activeProfileId, _activeRobotId, _matchSequence, _resetSequence);
            }
            else
            {
                _matchSnapshot = _matchSnapshot with { Sequence = _matchSequence };
            }
            arenaMap = _arenaMapId;
            slot = (RobotSlotId)_activeRobotId;
        }

        _mcu.ApplyRefereeResetPose(req.Action, req.TargetId, arenaMap, slot, req.SpawnPosition, req.SpawnYawRad);
        _mcu.PushInputsSnapshot();
        if (_messenger is not null)
            await _messenger.BroadcastAsync("engine.statePush", new EngineStatePushPayload(Match: BuildMatchSnapshot()), ct: ct).ConfigureAwait(false);
    }

    internal async Task HandleRefereeSyncAsync(string senderClientId, MatchSnapshotDto? synced, CancellationToken ct)
    {
        if (synced is null) return;
        lock (_stateGate)
        {
            _matchSequence = Math.Max(_matchSequence + 1, synced.Sequence);
            _resetSequence = Math.Max(_resetSequence, synced.ResetSequence);
            _matchSnapshot = synced;
        }

        _mcu.PushInputsSnapshot();
        if (_messenger is not null)
            await _messenger.BroadcastAsync("engine.statePush", new EngineStatePushPayload(Match: synced), excludeClientId: senderClientId, ct).ConfigureAwait(false);
    }

    internal async Task HandleRenderConfigureAsync(ControllerGrant owner, EngineRenderConfigurePayload? req, string? reqId, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(req);
        var clientId = owner.ClientId;
        RenderStatusDto status;
        try { status = await _render.ConfigureAsync(owner, req, ct).ConfigureAwait(false); }
        catch (OperationCanceledException) when (owner.Revoked.IsCancellationRequested) { return; }
        if (owner.Revoked.IsCancellationRequested) return;
        if (req.Enabled && !status.Running && status.Error is { } error)
        {
            await SendReplyAsync(clientId, "engine.error",
                new EngineErrorPayload("RENDER_START_FAILED", error, "render.configure"), reqId, ct).ConfigureAwait(false);
            return;
        }
        await SendReplyAsync(clientId, "render.status", status, reqId, ct).ConfigureAwait(false);
    }

    internal async Task HandleLogsBundleRequestAsync(string clientId, string? reqId, CancellationToken ct)
    {
        var engineFile = RollingLogBuffer.ReadLatestLogFileTail(_paths.LogsDir, "SimMasterEngine_*.log");
        var engineCombined = string.IsNullOrWhiteSpace(engineFile) ? _engineLogs.SnapshotText() : engineFile;
        var renderMem = _renderLogs.SnapshotText();
        var renderFile = RollingLogBuffer.ReadLatestLogFileTail(_paths.LogsDir, "render_*.log");
        var renderCombined = string.IsNullOrWhiteSpace(renderFile)
            ? renderMem
            : string.IsNullOrWhiteSpace(renderMem) ? renderFile : $"{renderFile}\n{renderMem}";
        var desktopCombined = RollingLogBuffer.ReadLatestLogFilesTail(_paths.LogsDir, "desktop*.log");

        var resp = new EngineLogsBundleResp(
            engineCombined,
            _mcuLogs.SnapshotText(),
            renderCombined,
            DateTimeOffset.UtcNow.ToString("O"),
            desktopCombined);
        await SendReplyAsync(clientId, "logs.bundleResponse", resp, reqId, ct).ConfigureAwait(false);
    }

    internal void HandleLogsSetPolicy(EngineLogsSetPolicyPayload? req)
    {
        if (req is null) return;
        if (!string.IsNullOrWhiteSpace(req.Level)
            && Enum.TryParse<SimMaster.Core.LogLevel>(req.Level.Trim(), ignoreCase: true, out var parsedLevel))
        {
            _logger.MinLevel = parsedLevel;
        }
        if (req.MaxTotalBytes.HasValue)
        {
            var requested = req.MaxTotalBytes.Value;
            _logger.MaxTotalBytes = requested <= 0 ? 0L : Math.Clamp(requested, 1024L * 1024L, 1024L * 1024L * 1024L);
        }
        if (req.RetentionDays.HasValue)
        {
            _logger.RetentionDays = req.RetentionDays.Value <= 0 ? 0 : Math.Clamp(req.RetentionDays.Value, 1, 365);
        }

        LogInfo("LOGS", $"Updated log policy: level={_logger.MinLevel} maxBytes={_logger.MaxTotalBytes} retentionDays={_logger.RetentionDays}");
    }

    public async Task<CacheClearResponseDto> ClearCacheAsync(CancellationToken ct = default)
    {
        var cacheDir = string.IsNullOrWhiteSpace(_paths.CacheDir)
            ? Path.Combine(_paths.ConfigDir, "cache")
            : _paths.CacheDir;
        var shaderCacheDir = _paths.ShaderCacheDir;
        var physicsCacheDir = _paths.PhysicsCacheDir;

        var renderStopped = false;
        try
        {
            renderStopped = await _render.StopAsync(ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            LogWarn("CACHE", $"Stopping render before cache clear failed: {ex.Message}");
        }

        long clearedBytes = 0;
        int deletedFiles = 0;
        int lockedFilesCount = 0;

        var (shaderBytes, shaderDeleted, shaderLocked) = DeleteDirectoryContentsSafely(shaderCacheDir);
        clearedBytes += shaderBytes;
        deletedFiles += shaderDeleted;
        lockedFilesCount += shaderLocked;

        var (physicsBytes, physicsDeleted, physicsLocked) = DeleteDirectoryContentsSafely(physicsCacheDir);
        clearedBytes += physicsBytes;
        deletedFiles += physicsDeleted;
        lockedFilesCount += physicsLocked;

        var (manifestBytes, manifestDeleted, manifestLocked) = DeleteFileSafely(_paths.CacheManifestPath);
        clearedBytes += manifestBytes;
        deletedFiles += manifestDeleted;
        lockedFilesCount += manifestLocked;

        // Clean up cross-process lock file without counting it as a locked failure if another live reader holds it.
        var lockPath = Path.Combine(cacheDir, ".manifest.lock");
        if (File.Exists(lockPath))
        {
            try { File.Delete(lockPath); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }

        // Remove any stray derived cache/temp files directly inside CacheDir while never touching Chromium Cache_Data or settings.json.
        if (Directory.Exists(cacheDir) && !IsReparsePoint(cacheDir))
        {
            try
            {
                foreach (var filePath in Directory.EnumerateFiles(cacheDir))
                {
                    var name = Path.GetFileName(filePath);
                    if (!IsDerivedCacheRootFile(name)) continue;
                    var (fb, fd, fl) = DeleteFileSafely(filePath);
                    clearedBytes += fb;
                    deletedFiles += fd;
                    lockedFilesCount += fl;
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                LogWarn("CACHE", $"Enumerating cache root '{cacheDir}' failed: {ex.Message}");
            }
        }

        var shaderCacheCleared = shaderLocked == 0 && !DirectoryHasRemainingFiles(shaderCacheDir);
        var physicsCacheCleared = physicsLocked == 0 && !DirectoryHasRemainingFiles(physicsCacheDir);
        var restartRequired = lockedFilesCount > 0;
        var ok = lockedFilesCount == 0;

        LogInfo(
            "CACHE",
            $"Cleared derived caches in '{cacheDir}': deletedFiles={deletedFiles}, clearedBytes={clearedBytes}, " +
            $"shaderCacheCleared={shaderCacheCleared}, physicsCacheCleared={physicsCacheCleared}, " +
            $"renderStopped={renderStopped}, lockedFiles={lockedFilesCount}");

        return new CacheClearResponseDto(
            Ok: ok,
            ClearedBytes: clearedBytes,
            DeletedFiles: deletedFiles,
            RenderShaderCacheCleared: shaderCacheCleared,
            PhysicsCacheCleared: physicsCacheCleared,
            CacheDir: cacheDir,
            ShaderCachePath: shaderCacheDir,
            LockedFilesCount: lockedFilesCount,
            RenderStopped: renderStopped,
            RestartRequired: restartRequired);
    }

    private static bool IsReparsePoint(string path)
    {
        try { return File.GetAttributes(path).HasFlag(FileAttributes.ReparsePoint); }
        catch { return false; }
    }

    private static bool IsDerivedCacheRootFile(string fileName)
    {
        if (string.IsNullOrWhiteSpace(fileName)) return false;
        return fileName.EndsWith(".tmp", StringComparison.OrdinalIgnoreCase)
            || fileName.EndsWith(".mjb", StringComparison.OrdinalIgnoreCase)
            || fileName.EndsWith(".dxil", StringComparison.OrdinalIgnoreCase)
            || fileName.EndsWith(".dxbc", StringComparison.OrdinalIgnoreCase)
            || fileName.EndsWith(".spv", StringComparison.OrdinalIgnoreCase)
            || fileName.EndsWith(".air", StringComparison.OrdinalIgnoreCase)
            || (fileName.StartsWith("pso_", StringComparison.OrdinalIgnoreCase)
                && fileName.EndsWith(".bin", StringComparison.OrdinalIgnoreCase));
    }

    private static (long Bytes, int Deleted, int Locked) DeleteFileSafely(string filePath)
    {
        if (!File.Exists(filePath)) return (0L, 0, 0);
        long size = 0L;
        try { size = new FileInfo(filePath).Length; } catch { }
        try
        {
            File.Delete(filePath);
            return (size, 1, 0);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return (0L, 0, 1);
        }
    }

    private static (long Bytes, int Deleted, int Locked) DeleteDirectoryContentsSafely(string dirPath)
    {
        if (!Directory.Exists(dirPath)) return (0L, 0, 0);
        if (IsReparsePoint(dirPath)) return (0L, 0, 0);

        long bytes = 0L;
        int deleted = 0;
        int locked = 0;

        try
        {
            foreach (var subDir in Directory.EnumerateDirectories(dirPath))
            {
                var (sb, sd, sl) = DeleteDirectoryContentsSafely(subDir);
                bytes += sb;
                deleted += sd;
                locked += sl;
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            locked++;
        }

        try
        {
            foreach (var filePath in Directory.EnumerateFiles(dirPath))
            {
                var (fb, fd, fl) = DeleteFileSafely(filePath);
                bytes += fb;
                deleted += fd;
                locked += fl;
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            locked++;
        }

        if (locked == 0)
        {
            try { Directory.Delete(dirPath, recursive: false); }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        }

        return (bytes, deleted, locked);
    }

    private static bool DirectoryHasRemainingFiles(string dirPath)
    {
        if (!Directory.Exists(dirPath) || IsReparsePoint(dirPath)) return false;
        try
        {
            return Directory.EnumerateFiles(dirPath, "*", SearchOption.AllDirectories).Any();
        }
        catch
        {
            return true;
        }
    }

    internal Task SendReplyAsync<T>(string clientId, string type, T payload, string? reqId, CancellationToken ct) =>
        _messenger is null ? Task.CompletedTask : _messenger.SendToClientAsync(clientId, type, payload, reqId, ct);

    private MatchSnapshotDto BuildMatchSnapshot() { lock (_stateGate) return _matchSnapshot; }

    public void LogInfo(string category, string message) { _logger.Info(category, message); _engineLogs.AppendFormatted("INFO", category, message); }
    public void LogWarn(string category, string message) { _logger.Warn(category, message); _engineLogs.AppendFormatted("WARN", category, message); }
    public void LogError(string category, string message, Exception? ex = null)
    {
        _logger.Error(category, message, ex);
        _engineLogs.AppendFormatted("ERROR", category, ex is null ? message : $"{message} | {ex.GetType().Name}: {ex.Message}");
    }

    private async Task DisposeSubsystemSafeAsync(Func<ValueTask> disposeAction, string subsystemName)
    {
        try
        {
            await disposeAction().ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            LogWarn("SHUTDOWN", $"Error disposing {subsystemName}: {ex.Message}");
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposeStarted, 1) != 0)
            return;

        _disposed = true;
        _mcu.CdcChannelsChanged -= OnMcuCdcChannelsChanged;
        CancelDisconnectGraceTimer();

        var shutdownTasks = new List<Task>(3)
        {
            DisposeSubsystemSafeAsync(() => _mcu.DisposeAsync(), "MCU"),
            DisposeSubsystemSafeAsync(() => _sensors.DisposeAsync(), "Sensors"),
            DisposeSubsystemSafeAsync(() => _render.DisposeAsync(), "render")
        };

        try
        {
            await Task.WhenAll(shutdownTasks).WaitAsync(TimeSpan.FromMilliseconds(3200)).ConfigureAwait(false);
            AssetStore.ReleaseViews(message => LogWarn("ASSETS", message));
        }
        catch (TimeoutException)
        {
            LogWarn("SHUTDOWN", "EngineSessionHost shutdown exceeded 3.2s budget; proceeding with final cleanup.");
        }

        _logger.Dispose();
    }
}
