using System.Diagnostics;
using System.Net.WebSockets;
using Microsoft.AspNetCore.Http;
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
    Task SendToClientAsync<T>(string clientId, string type, T payload, string? requestId = null, CancellationToken ct = default);
    Task BroadcastAsync<T>(string type, T payload, string? excludeClientId = null, CancellationToken ct = default);
    Task BroadcastPersonalizedAsync<T>(string type, Func<string, T> payloadFactory, CancellationToken ct = default);
}

/// <summary>
/// Thin facade coordinating headless SimMaster.Engine subsystems (MCU HIL, Sensors/USB-IP/MID-360,
/// mDNS LAN discovery, WebRTC/LAN relay, native SimRender child process, LAN Web Server, and unified logs).
/// Subsystems remain uninterrupted across active controller lease handovers.
/// </summary>
public sealed class EngineSessionHost : IAsyncDisposable
{
    private readonly EngineCliOptions _options;
    private readonly UserDataPaths _paths;
    private readonly AssetSlotPaths _assets;
    private readonly RollingLogger _logger;
    private readonly RollingLogBuffer _engineLogs = new(3000);
    private readonly RollingLogBuffer _renodeLogs = new(2000);
    private readonly RollingLogBuffer _simRenderLogs = new(2000);
    private readonly ControlLeaseManager _lease = new();
    private readonly Stopwatch _uptime = Stopwatch.StartNew();
    private readonly object _stateGate = new();

    private readonly string? _renodeDir;
    private readonly string? _webDistDir;
    private readonly SimRenderProcessManager _simRender;
    private readonly LanDiscoveryService _lanDiscovery;
    private readonly SensorsBridgeCoordinator _sensors;
    private readonly McuHilSessionCoordinator _mcu;
    private readonly EngineEnvelopeRouter _router;

    private IClientMessenger? _messenger;
    private LanWebServerHost? _lanWebServer;

    private ArenaMapId _arenaMapId = ArenaMapId.Arena7v7;
    private string _venueId = "default_studio";
    private string _activeProfileId;
    private int _activeRobotId = (int)RobotSlotId.Red3Infantry;
    private MatchSnapshotDto _matchSnapshot;
    private long _matchSequence;
    private long _resetSequence;
    private DirectControlInputDto? _lastDirectInput;
    private long _lastInputSeq;
    private readonly LobbyRules _lobbyRules = new();
    private long _relayedFrames;
    private LanBeaconPacket? _hostedBeacon;

    internal IClientMessenger? Messenger => _messenger;
    internal string ActiveProfileId { get { lock (_stateGate) return _activeProfileId; } }

    public ControlLeaseManager LeaseManager => _lease;
    public IndustrialCameraBridge CameraBridge => _sensors.CameraBridge;
    public CameraStream CameraStream => _sensors.CameraStream;
    public Mid360Feed? Mid360Feed => _sensors.Mid360Feed;
    public Mid360Bridge? Mid360Bridge => _sensors.Mid360Bridge;
    public DirectControlInputDto? LastDirectInput { get { lock (_stateGate) return _lastDirectInput; } }
    public long LastInputSequence { get { lock (_stateGate) return _lastInputSeq; } }
    public Vt13State LastVt13 => _mcu.LastVt13;
    public MujocoArenaPhysicsWorld? ActiveHilWorld => _mcu.ActiveHilWorld;
    public McuSimulation? ActiveMcuSimulation => _mcu.ActiveMcuSimulation;
    public bool IsMcuHilRunning => _mcu.IsRunning;
    public double LocalRobotTimeScale => _mcu.LocalRobotTimeScale;
    public LanWebServerHost LanWebServer => _lanWebServer ?? throw new InvalidOperationException("LanWebServer not initialized.");
    public SimRenderProcessManager SimRender => _simRender;
    public UserDataPaths Paths => _paths;
    public RollingLogger Logger => _logger;
    public long RelayedFrames => Interlocked.Read(ref _relayedFrames);

    public EngineSessionHost(EngineCliOptions options)
    {
        _options = options;
        _paths = UserDataPaths.Resolve(cliConfigDir: options.ConfigDir, cliLogDir: options.LogDir);
        Directory.CreateDirectory(_paths.ConfigDir);
        Directory.CreateDirectory(_paths.LogsDir);

        _logger = new RollingLogger(_paths.LogsDir, SimMaster.Core.LogLevel.Info, componentName: "SimMaster.Engine", filePrefix: "SimMasterEngine");
        LogInfo("BOOT", $"SimMaster.Engine v{EngineProtocolConstants.EngineVersion} initializing (PID={Environment.ProcessId}, config={_paths.ConfigDir}, logs={_paths.LogsDir})");

        _assets = EngineAssetLocator.DiscoverAssets(options.AssetsDir);
        _renodeDir = EngineAssetLocator.DiscoverRenodeDir(options.RenodeDir, _paths.AppRootDir, _assets.RepoRoot);
        _webDistDir = EngineAssetLocator.DiscoverWebDistDir(options.WebDistDir, _paths.AppRootDir, _assets.RepoRoot);
        _activeProfileId = EngineAssetLocator.ResolveDefaultProfileId(_assets);

        var simRenderExe = !string.IsNullOrWhiteSpace(options.SimRenderPath) && File.Exists(options.SimRenderPath)
            ? options.SimRenderPath
            : _paths.SimRenderExecutablePath;
        var simRenderAvailable = !string.IsNullOrWhiteSpace(simRenderExe) && File.Exists(simRenderExe);
        var simRenderAssets = EngineAssetLocator.ResolveSimRenderAssets(_assets, simRenderAvailable, LogInfo, LogWarn);

        _simRender = new SimRenderProcessManager(_paths, simRenderAssets, _logger, _simRenderLogs, options.SimRenderPath, options.LoopbackOnly);
        _simRender.StatusChanged += status =>
        {
            if (_messenger is not null)
                _ = _messenger.BroadcastAsync("render.simRenderStatus", status);
        };

        _lanDiscovery = new LanDiscoveryService(
            _logger,
            discoveryPort: options.LoopbackOnly ? 0 : LanDiscoveryService.DefaultDiscoveryPort,
            loopbackOnly: options.LoopbackOnly);
        _lanDiscovery.RoomsUpdated += rooms =>
        {
            if (_messenger is not null)
                _ = _messenger.BroadcastAsync("lan.rooms", new EngineLanDiscoverPayload(MapRooms(rooms)));
        };

        _matchSnapshot = McuHilBridgeSupport.CreateDefaultMatchSnapshot(_arenaMapId, _activeProfileId, _activeRobotId, _matchSequence, _resetSequence);
        _sensors = new SensorsBridgeCoordinator(options, _assets, LogInfo, LogWarn, _lease);
        _mcu = new McuHilSessionCoordinator(
            _paths, _assets, _renodeDir, _logger, _renodeLogs, LogInfo, LogWarn,
            GetSessionContext, UpdateActiveArenaContext, () => _messenger);
        _router = new EngineEnvelopeRouter(this, _lease, _mcu, _sensors, _uptime);

        _mcu.InitializeBoardsFromCatalog(_activeProfileId);
    }

    public void AttachTransport(
        IClientMessenger messenger,
        Func<WebSocket, HttpContext, CancellationToken, Task> wsConnectionHandler)
    {
        _messenger = messenger;
        _lanWebServer = new LanWebServerHost(_webDistDir, _assets.AssetsRootDir, wsConnectionHandler, _logger, _engineLogs);
        _lanWebServer.StatusChanged += status =>
        {
            if (_messenger is not null)
                _ = _messenger.BroadcastAsync("lan.webServerStatus", status);
        };
    }

    public EngineCapabilitiesDto BuildCapabilities(string clientKind)
    {
        var backends = new List<string> { "three-webgpu", "three-webgl2" };
        if (_simRender.IsAvailable) backends.Add("simrender-shm");

        return new EngineCapabilitiesDto(
            LocalEngineConnected: true,
            IsElectronShell: string.Equals(clientKind, "electron", StringComparison.OrdinalIgnoreCase),
            CanRunRenodeMcu: !string.IsNullOrEmpty(_renodeDir),
            CanBridgeWslSensors: SensorRoute.Supported,
            CanOfflineLanMdns: true,
            CanHostLanWebServer: true,
            CanUseNativeSimRender: _simRender.IsAvailable,
            AllowDirectControlInRoom: _lobbyRules.AllowDirectControl,
            AvailableRenderBackends: backends,
            HasWebGpu: true,
            IsSecureContext: true);
    }

    public EngineWelcomePayload BuildWelcomePayload(string clientId, string clientKind) => new(
        ProtocolVersion: EngineProtocolConstants.ProtocolVersion,
        EngineVersion: EngineProtocolConstants.EngineVersion,
        EnginePid: Environment.ProcessId,
        OsPlatform: OperatingSystem.IsWindows() ? "windows" : OperatingSystem.IsMacOS() ? "macos" : "linux",
        Capabilities: BuildCapabilities(clientKind),
        Lease: _lease.GetStateForClient(clientId),
        Gpus: GpuEnumerator.Enumerate(_simRender.AdapterDetails, _simRender.ActiveAdapterIndex),
        LanWebServer: GetLanWebServerStatus(),
        SimRender: _simRender.GetStatus(),
        Sensors: GetSensorsStatus(),
        McuBoards: GetMcuBoardsSnapshot(),
        SystemUserName: ResolveSystemUserName());

    public EngineStatePushPayload BuildFullStateSnapshot() => new(
        Match: BuildMatchSnapshot(),
        McuBoards: GetMcuBoardsSnapshot(),
        Sensors: GetSensorsStatus(),
        LanWebServer: GetLanWebServerStatus(),
        SimRender: _simRender.GetStatus(),
        SystemUserName: ResolveSystemUserName());

    private static string? ResolveSystemUserName()
    {
        var userName = Environment.UserName?.Trim();
        return string.IsNullOrEmpty(userName) ? null : userName;
    }

    public LanWebServerStatusDto GetLanWebServerStatus() =>
        _lanWebServer?.GetStatus() ?? new LanWebServerStatusDto(false, 0, [], 0);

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
    }

    public async Task HandleBinaryFrameAsync(string clientId, ReadOnlyMemory<byte> payload, CancellationToken ct = default)
    {
        if (!_lease.IsActiveController(clientId))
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
        Func<string, ClientIdBindResult> tryBindClientId,
        string rawJson,
        CancellationToken ct = default) =>
        _router.RouteTextEnvelopeAsync(connectionClientId, connectionOwnerToken, tryBindClientId, rawJson, ct);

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

    internal void HandleSimInput(EngineSimInputPayload? inputPayload)
    {
        if (inputPayload is null) return;
        lock (_stateGate) { _lastDirectInput = inputPayload.Input; _lastInputSeq = inputPayload.Seq; }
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

        _mcu.InitializeBoardsFromCatalog(profileId);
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

        _mcu.ApplyPlayerAction(req.Action, arenaMap, slot);
        if (_messenger is not null)
            await _messenger.BroadcastAsync("engine.statePush", new EngineStatePushPayload(Match: BuildMatchSnapshot()), ct: ct).ConfigureAwait(false);
    }

    internal async Task HandleRefereeCommandAsync(SimRefereeCommandPayload? req, CancellationToken ct)
    {
        if (req is null || string.IsNullOrWhiteSpace(req.Action)) return;
        lock (_stateGate)
        {
            _matchSequence++;
            if (string.Equals(req.Action.Trim(), "reset", StringComparison.OrdinalIgnoreCase))
            {
                _resetSequence++;
                _matchSnapshot = McuHilBridgeSupport.CreateDefaultMatchSnapshot(_arenaMapId, _activeProfileId, _activeRobotId, _matchSequence, _resetSequence);
            }
            else
            {
                _matchSnapshot = _matchSnapshot with { Sequence = _matchSequence };
            }
        }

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

    internal async Task HandleLanDiscoverAsync(string clientId, LanDiscoverRequestPayload? req, string? reqId, CancellationToken ct)
    {
        var lanVisible = (req?.LanVisible ?? true) && !_options.LoopbackOnly;
        _lanDiscovery.StartListening(lanVisible);
        var rooms = MapRooms(_lanDiscovery.GetDiscoveredRooms());
        await SendReplyAsync(clientId, "lan.rooms", new EngineLanDiscoverPayload(rooms), reqId, ct).ConfigureAwait(false);
    }

    internal void HandleLanHostRoom(LanHostRoomPayload? req)
    {
        if (req is null) return;
        var mapId = ArenaMapMetadata.TryParseArenaId(req.ArenaId, out var parsedMap) ? parsedMap : _arenaMapId;
        var packet = new LanBeaconPacket(
            Magic: "SIMMASTER",
            RoomId: string.IsNullOrWhiteSpace(req.RoomId) ? Guid.NewGuid().ToString("N")[..8] : req.RoomId.Trim(),
            RoomName: string.IsNullOrWhiteSpace(req.RoomName) ? "SimMaster LAN Room" : req.RoomName.Trim(),
            Port: req.Port > 0 ? req.Port : EngineProtocolConstants.DefaultPort,
            MapId: mapId,
            Format: ArenaMapMetadata.GetLockedFormat(mapId),
            MemberCount: Math.Max(1, req.MemberCount),
            HostPid: Environment.ProcessId,
            SentUnixMs: DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            HasPassword: req.HasPassword,
            RoomCode: req.RoomCode ?? string.Empty);

        _hostedBeacon = packet;
        _lanDiscovery.StartBroadcasting(() => _hostedBeacon, lanVisible: req.LanVisible && !_options.LoopbackOnly);
    }

    internal void HandleLanStopHost()
    {
        _hostedBeacon = null;
        _lanDiscovery.StopBroadcasting();
    }

    internal async Task HandleNetRelayFrameAsync(string senderClientId, EngineNetRelayPayload? relay, CancellationToken ct)
    {
        if (relay is null || relay.Channel is < 0 or > 3 || string.IsNullOrEmpty(relay.DataBase64))
            return;

        try { _ = Convert.FromBase64String(relay.DataBase64); }
        catch (FormatException) { return; }

        Interlocked.Increment(ref _relayedFrames);
        if (_messenger is null) return;

        var outgoing = new EngineNetRelayPayload(senderClientId, relay.Channel, relay.DataBase64);
        if (string.IsNullOrWhiteSpace(relay.PeerId) || relay.PeerId == "*")
            await _messenger.BroadcastAsync("net.relayFrame", outgoing, excludeClientId: senderClientId, ct).ConfigureAwait(false);
        else
            await _messenger.SendToClientAsync(relay.PeerId, "net.relayFrame", outgoing, ct: ct).ConfigureAwait(false);
    }

    internal async Task HandleSimRenderConfigureAsync(string clientId, EngineSimRenderConfigurePayload? req, string? reqId, CancellationToken ct)
    {
        if (req is null) return;
        string arenaId;
        lock (_stateGate) arenaId = ArenaMapMetadata.GetArenaIdString(_arenaMapId);
        var status = await _simRender.ConfigureAsync(req, arenaId, ct).ConfigureAwait(false);
        await SendReplyAsync(clientId, "render.simRenderStatus", status, reqId, ct).ConfigureAwait(false);
    }

    internal async Task HandleLanWebServerToggleAsync(string clientId, LanWebServerTogglePayload? req, string? reqId, CancellationToken ct)
    {
        if (req is null || _lanWebServer is null) return;
        var status = await _lanWebServer.ToggleAsync(req.Enabled, req.Port, ct).ConfigureAwait(false);
        await SendReplyAsync(clientId, "lan.webServerStatus", status, reqId, ct).ConfigureAwait(false);
    }

    internal async Task HandleLogsBundleRequestAsync(string clientId, string? reqId, CancellationToken ct)
    {
        var engineFile = RollingLogBuffer.ReadLatestLogFileTail(_paths.LogsDir, "SimMasterEngine_*.log");
        var engineCombined = string.IsNullOrWhiteSpace(engineFile) ? _engineLogs.SnapshotText() : engineFile;
        var simRenderMem = _simRenderLogs.SnapshotText();
        var simRenderFile = RollingLogBuffer.ReadLatestLogFileTail(_paths.LogsDir, "SimRender_*.log");
        var simRenderCombined = string.IsNullOrWhiteSpace(simRenderFile)
            ? simRenderMem
            : string.IsNullOrWhiteSpace(simRenderMem) ? simRenderFile : $"{simRenderFile}\n{simRenderMem}";

        var resp = new EngineLogsBundleResp(engineCombined, _renodeLogs.SnapshotText(), simRenderCombined, DateTimeOffset.UtcNow.ToString("O"));
        await SendReplyAsync(clientId, "logs.bundleResponse", resp, reqId, ct).ConfigureAwait(false);
    }

    internal Task SendReplyAsync<T>(string clientId, string type, T payload, string? reqId, CancellationToken ct) =>
        _messenger is null ? Task.CompletedTask : _messenger.SendToClientAsync(clientId, type, payload, reqId, ct);

    private MatchSnapshotDto BuildMatchSnapshot() { lock (_stateGate) return _matchSnapshot; }

    private static IReadOnlyList<RoomDirectoryEntryDto> MapRooms(IReadOnlyList<DiscoveredLanRoom> rooms) =>
        rooms.Select(r => new RoomDirectoryEntryDto(
            r.RoomId, r.RoomCode, r.RoomName, r.HostIp, ArenaMapMetadata.GetArenaIdString(r.MapId), "default_studio",
            r.Format switch { MatchFormat.Rmuc7v7 => "7V7", MatchFormat.Rmul3v3 => "3V3", MatchFormat.Rmul1v1 => "1V1", _ => "LAB" },
            r.MemberCount, r.Format switch { MatchFormat.Rmuc7v7 => 14, MatchFormat.Rmul3v3 => 6, MatchFormat.Rmul1v1 => 2, _ => 14 },
            r.HasPassword, true, "mdns-offline", r.HostIp, r.Port, null, r.LastSeenUtc.ToUnixTimeMilliseconds())).ToArray();

    public void LogInfo(string category, string message) { _logger.Info(category, message); _engineLogs.AppendFormatted("INFO", category, message); }
    public void LogWarn(string category, string message) { _logger.Warn(category, message); _engineLogs.AppendFormatted("WARN", category, message); }
    public void LogError(string category, string message, Exception? ex = null)
    {
        _logger.Error(category, message, ex);
        _engineLogs.AppendFormatted("ERROR", category, ex is null ? message : $"{message} | {ex.GetType().Name}: {ex.Message}");
    }

    public async ValueTask DisposeAsync()
    {
        if (_lanWebServer is not null) await _lanWebServer.DisposeAsync().ConfigureAwait(false);
        await _simRender.DisposeAsync().ConfigureAwait(false);
        await _sensors.DisposeAsync().ConfigureAwait(false);
        _lanDiscovery.Dispose();
        await _mcu.DisposeAsync().ConfigureAwait(false);
        _logger.Dispose();
    }
}
