using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;
using SimMaster.Mcu;
using SimMaster.Net;
using SimMaster.Referee;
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
/// Coordinates all headless SimMaster.Engine subsystems (Referee, MCU/Renode/OpenOCD,
/// Sensors/USB-IP/WSL/SMIC camera bridge, mDNS LAN discovery, WebRTC/LAN relay,
/// native SimRender child process, manual-toggle LAN Web Server, and unified logs).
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
    private readonly SemaphoreSlim _sensorGate = new(1, 1);
    private readonly SemaphoreSlim _mcuGate = new(1, 1);

    private readonly string? _renodeDir;
    private readonly string? _webDistDir;
    private readonly SimRenderProcessManager _simRender;
    private readonly LanDiscoveryService _lanDiscovery;
    private readonly IndustrialCameraBridge _cameraBridge;
    private readonly CameraStream _cameraStream;

    private IClientMessenger? _messenger;
    private LanWebServerHost? _lanWebServer;

    // Referee / arena session state
    private ArenaMapId _arenaMapId = ArenaMapId.Arena7v7;
    private string _venueId = "default_studio";
    private string _activeProfileId = RobotVehicleCatalog.DefaultPackageId;
    private int _activeRobotId = (int)RobotSlotId.Red3Infantry;
    private RefereeEngine _referee;
    private long _matchSequence;
    private long _resetSequence;
    private DirectControlInputDto? _lastDirectInput;
    private long _lastInputSeq;
    private readonly LobbyRules _lobbyRules = new();

    // MCU / Renode / OpenOCD state
    private readonly Dictionary<string, McuBoardTelemetryDto> _mcuBoards = new(StringComparer.OrdinalIgnoreCase);
    private RenodeSession? _activeRenodeSession;
    private Process? _openOcdProcess;
    private Vt13State _lastVt13;

    // Sensors / USB-IP / WSL / MID-360 state
    private readonly SensorSettings _sensorSettings = new();
    private UsbIpServer? _usbIpServer;
    private bool _sensorsEnabled;
    private string _cameraMode = "uvc-mjpeg";
    private string _cameraSource = "threejs-stream";
    private bool _cdcSerialEnabled;
    private bool _mid360UdpEnabled;
    private string _mid360TargetHost = "127.0.0.1";
    private int _mid360TargetPort = 56301;
    private long _mid360PointsPerSec = 0;
    private string _selectedWslDistro = string.Empty;
    private IReadOnlyList<string> _availableWslDistros = [];
    private string? _sensorsLastError;

    // Relay statistics & LAN mDNS hosting
    private long _relayedFrames;
    private LanBeaconPacket? _hostedBeacon;

    public ControlLeaseManager LeaseManager => _lease;
    public IndustrialCameraBridge CameraBridge => _cameraBridge;
    public CameraStream CameraStream => _cameraStream;
    public LanWebServerHost LanWebServer => _lanWebServer ?? throw new InvalidOperationException("LanWebServer not initialized.");
    public SimRenderProcessManager SimRender => _simRender;
    public UserDataPaths Paths => _paths;
    public RollingLogger Logger => _logger;
    public long RelayedFrames => Interlocked.Read(ref _relayedFrames);

    public EngineSessionHost(EngineCliOptions options)
    {
        _options = options;
        _paths = UserDataPaths.Resolve(
            cliConfigDir: options.ConfigDir,
            cliLogDir: options.LogDir);

        Directory.CreateDirectory(_paths.ConfigDir);
        Directory.CreateDirectory(_paths.LogsDir);

        _logger = new RollingLogger(
            _paths.LogsDir,
            SimMaster.Core.LogLevel.Info,
            componentName: "SimMaster.Engine",
            filePrefix: "SimMasterEngine");

        LogInfo("BOOT", $"SimMaster.Engine v{EngineProtocolConstants.EngineVersion} initializing (PID={Environment.ProcessId}, config={_paths.ConfigDir}, logs={_paths.LogsDir})");

        _assets = DiscoverAssets(options.AssetsDir);
        _renodeDir = DiscoverRenodeDir(options.RenodeDir, _paths.AppRootDir, _assets.RepoRoot);
        _webDistDir = DiscoverWebDistDir(options.WebDistDir, _paths.AppRootDir, _assets.RepoRoot);

        _simRender = new SimRenderProcessManager(
            _paths,
            _assets,
            _logger,
            _simRenderLogs,
            explicitExecutablePath: options.SimRenderPath,
            loopbackOnly: options.LoopbackOnly);

        _simRender.StatusChanged += status =>
        {
            if (_messenger is not null)
                _ = _messenger.BroadcastAsync("render.simRenderStatus", status);
        };

        _lanDiscovery = new LanDiscoveryService(
            _logger,
            discoveryPort: options.LoopbackOnly ? 0 : LanDiscoveryService.DefaultDiscoveryPort);

        _lanDiscovery.RoomsUpdated += rooms =>
        {
            if (_messenger is not null)
                _ = _messenger.BroadcastAsync("lan.rooms", new EngineLanDiscoverPayload(MapRooms(rooms)));
        };

        _sensorSettings.Normalize();
        _cameraStream = new CameraStream { Settings = _sensorSettings.ToCameraSettings() };
        _cameraBridge = new IndustrialCameraBridge(_cameraStream);

        _referee = new RefereeEngine(ArenaMapMetadata.GetLockedFormat(_arenaMapId));
        _referee.SetRobotOnline((uint)_activeRobotId, true);

        InitializeMcuBoardsFromCatalog(_activeProfileId);
    }

    public void AttachTransport(
        IClientMessenger messenger,
        Func<WebSocket, HttpContext, CancellationToken, Task> wsConnectionHandler)
    {
        _messenger = messenger;
        _lanWebServer = new LanWebServerHost(
            _webDistDir,
            _assets.AssetsRootDir,
            wsConnectionHandler,
            _logger,
            _engineLogs);

        _lanWebServer.StatusChanged += status =>
        {
            if (_messenger is not null)
                _ = _messenger.BroadcastAsync("lan.webServerStatus", status);
        };
    }

    public EngineCapabilitiesDto BuildCapabilities(string clientKind)
    {
        var backends = new List<string> { "three-webgpu", "three-webgl2" };
        if (_simRender.IsAvailable)
            backends.Add("simrender-shm");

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

    public EngineWelcomePayload BuildWelcomePayload(string clientId, string clientKind)
    {
        var lease = _lease.GetStateForClient(clientId);
        var gpus = GpuEnumerator.Enumerate(_simRender.AdapterDetails, _simRender.ActiveAdapterIndex);
        return new EngineWelcomePayload(
            ProtocolVersion: EngineProtocolConstants.ProtocolVersion,
            EngineVersion: EngineProtocolConstants.EngineVersion,
            EnginePid: Environment.ProcessId,
            OsPlatform: GetOsPlatformString(),
            Capabilities: BuildCapabilities(clientKind),
            Lease: lease,
            Gpus: gpus,
            LanWebServer: GetLanWebServerStatus(),
            SimRender: _simRender.GetStatus(),
            Sensors: GetSensorsStatus(),
            McuBoards: GetMcuBoardsSnapshot());
    }

    public EngineStatePushPayload BuildFullStateSnapshot() => new(
        Match: BuildMatchSnapshot(),
        McuBoards: GetMcuBoardsSnapshot(),
        Sensors: GetSensorsStatus(),
        LanWebServer: GetLanWebServerStatus(),
        SimRender: _simRender.GetStatus());

    public LanWebServerStatusDto GetLanWebServerStatus() =>
        _lanWebServer?.GetStatus() ?? new LanWebServerStatusDto(false, 0, [], 0);

    public IReadOnlyList<McuBoardTelemetryDto> GetMcuBoardsSnapshot()
    {
        lock (_stateGate)
            return _mcuBoards.Values.OrderBy(b => b.BoardId, StringComparer.Ordinal).ToArray();
    }

    public SensorsBridgeStatusDto GetSensorsStatus()
    {
        var camStats = _cameraBridge.GetStats();
        var streamSettings = _cameraStream.Settings;
        lock (_stateGate)
        {
            var effectiveFps = camStats.MeasuredFps > 0
                ? camStats.MeasuredFps
                : (_cameraStream.MeasuredFps > 0 ? _cameraStream.MeasuredFps : streamSettings.Fps);
            var effectiveWidth = camStats.LastWidth > 0 ? camStats.LastWidth : streamSettings.Width;
            var effectiveHeight = camStats.LastHeight > 0 ? camStats.LastHeight : streamSettings.Height;

            return new SensorsBridgeStatusDto(
                Enabled: _sensorsEnabled,
                UsbipPort: _usbIpServer?.Port ?? 0,
                UsbipListening: _usbIpServer is not null,
                CameraMode: _cameraMode,
                CameraWidth: effectiveWidth,
                CameraHeight: effectiveHeight,
                CameraFps: Math.Round(effectiveFps, 2),
                CameraSource: _cameraSource,
                CameraBandwidthMbps: camStats.BandwidthMbps,
                CdcSerialAttached: _usbIpServer?.SerialAttached == true || _cdcSerialEnabled,
                Mid360UdpEnabled: _mid360UdpEnabled,
                Mid360TargetHost: _mid360TargetHost,
                Mid360TargetPort: _mid360TargetPort,
                Mid360PointsPerSec: _mid360PointsPerSec,
                SelectedWslDistro: _selectedWslDistro,
                AvailableWslDistros: _availableWslDistros,
                LastError: _sensorsLastError);
        }
    }

    public async Task OnClientDisconnectedAsync(string clientId, CancellationToken ct = default)
    {
        var change = _lease.UnregisterClient(clientId);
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
        if (!_cameraBridge.IngestFrame(payload.Span, out _, out var err))
        {
            if (_messenger is not null && !string.IsNullOrWhiteSpace(err))
            {
                await _messenger.SendToClientAsync(
                    clientId,
                    "engine.error",
                    new EngineErrorPayload("SMIC_FRAME_ERROR", err, "binary.smic"),
                    ct: ct).ConfigureAwait(false);
            }
        }
    }

    public async Task HandleTextEnvelopeAsync(
        string connectionClientId,
        Action<string> bindClientId,
        string rawJson,
        CancellationToken ct = default)
    {
        IncomingEngineEnvelope? envelope;
        try
        {
            envelope = JsonSerializer.Deserialize<IncomingEngineEnvelope>(rawJson, EngineJson.Options);
        }
        catch (JsonException ex)
        {
            if (_messenger is not null)
            {
                await _messenger.SendToClientAsync(
                    connectionClientId,
                    "engine.error",
                    new EngineErrorPayload("INVALID_JSON", ex.Message),
                    ct: ct).ConfigureAwait(false);
            }
            return;
        }

        if (envelope is null || string.IsNullOrWhiteSpace(envelope.Type))
            return;

        var type = envelope.Type.Trim();
        var reqId = envelope.Id;

        try
        {
            switch (type)
            {
                case "engine.hello":
                    await HandleHelloAsync(connectionClientId, bindClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "engine.ping":
                    await SendReplyAsync(connectionClientId, "engine.pong",
                        new EnginePongPayload(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), _uptime.ElapsedMilliseconds),
                        reqId, ct).ConfigureAwait(false);
                    break;

                case "control.takeover":
                    await HandleTakeoverAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "sim.input":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    HandleSimInput(envelope.Payload);
                    break;

                case "sim.startArena":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandleStartArenaAsync(envelope.Payload, reqId, connectionClientId, ct).ConfigureAwait(false);
                    break;

                case "sim.playerAction":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandlePlayerActionAsync(envelope.Payload, ct).ConfigureAwait(false);
                    break;

                case "sim.refereeCommand":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandleRefereeCommandAsync(envelope.Payload, ct).ConfigureAwait(false);
                    break;

                case "mcu.loadFirmware":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandleMcuLoadFirmwareAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.resetBoard":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandleMcuResetBoardAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.openOcdToggle":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandleMcuOpenOcdToggleAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.vt13":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    HandleMcuVt13(envelope.Payload);
                    break;

                case "sensors.configure":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandleSensorsConfigureAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "sensors.wslList":
                    await HandleSensorsWslListAsync(connectionClientId, reqId, ct).ConfigureAwait(false);
                    break;

                case "lan.discover":
                    await HandleLanDiscoverAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "lan.hostRoom":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    HandleLanHostRoom(envelope.Payload);
                    break;

                case "lan.stopHost":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    _hostedBeacon = null;
                    _lanDiscovery.StopBroadcasting();
                    break;

                case "net.relayFrame":
                case "net.relay":
                    await HandleNetRelayFrameAsync(connectionClientId, envelope.Payload, ct).ConfigureAwait(false);
                    break;

                case "render.simRenderConfigure":
                case "simrender.configure":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandleSimRenderConfigureAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "lan.webServerToggle":
                case "lan.webserver.toggle":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandleLanWebServerToggleAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "logs.bundleRequest":
                case "logs.bundle":
                    await HandleLogsBundleRequestAsync(connectionClientId, reqId, ct).ConfigureAwait(false);
                    break;

                default:
                    await SendReplyAsync(connectionClientId, "engine.error",
                        new EngineErrorPayload("UNKNOWN_MESSAGE_TYPE", $"Unsupported message type '{type}'.", type),
                        reqId, ct).ConfigureAwait(false);
                    break;
            }
        }
        catch (Exception ex)
        {
            LogError("WS", $"Error handling '{type}' from {connectionClientId}: {ex.Message}", ex);
            await SendReplyAsync(connectionClientId, "engine.error",
                new EngineErrorPayload("HANDLER_ERROR", ex.Message, type),
                reqId, ct).ConfigureAwait(false);
        }
    }

    private async Task HandleHelloAsync(
        string currentClientId,
        Action<string> bindClientId,
        JsonElement payload,
        string? reqId,
        CancellationToken ct)
    {
        var hello = DeserializeOrDefault<EngineHelloPayload>(payload)
            ?? new EngineHelloPayload(
                EngineProtocolConstants.ProtocolVersion,
                EngineProtocolConstants.EngineVersion,
                currentClientId,
                "browser",
                "Web Client");

        var resolvedId = string.IsNullOrWhiteSpace(hello.ClientId) ? currentClientId : hello.ClientId.Trim();
        var kind = ControlLeaseManager.NormalizeClientKind(hello.ClientKind);
        bindClientId(resolvedId);

        var reg = _lease.RegisterClient(resolvedId, kind, hello.ClientLabel);
        LogInfo("WS", $"Client hello: id={resolvedId}, kind={kind}, label={hello.ClientLabel}, active={reg.ActiveControllerClientId}, epoch={reg.LeaseEpoch}, total={reg.ConnectedClientsCount}");

        var welcome = BuildWelcomePayload(resolvedId, kind);
        await SendReplyAsync(resolvedId, "engine.welcome", welcome, reqId, ct).ConfigureAwait(false);

        // Push initial match/live snapshot to newly connected client (including read-only followers).
        await SendReplyAsync(resolvedId, "engine.statePush", BuildFullStateSnapshot(), null, ct).ConfigureAwait(false);

        if (reg.LeaseChanged && _messenger is not null)
        {
            await _messenger.BroadcastPersonalizedAsync(
                "control.leaseChanged",
                targetId => _lease.GetStateForClient(targetId),
                ct).ConfigureAwait(false);
        }
    }

    private async Task HandleTakeoverAsync(string senderClientId, JsonElement payload, string? reqId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<EngineControlTakeoverReq>(payload);
        var targetId = !string.IsNullOrWhiteSpace(req?.ClientId) ? req!.ClientId.Trim() : senderClientId;
        if (!string.Equals(targetId, senderClientId, StringComparison.Ordinal))
        {
            // Prevent spoofing another client's ID during takeover.
            targetId = senderClientId;
        }

        var result = _lease.Takeover(targetId, req?.Reason);
        if (!result.Succeeded)
        {
            await SendReplyAsync(senderClientId, "engine.error",
                new EngineErrorPayload("TAKEOVER_FAILED", result.Error ?? "Takeover rejected.", "control.takeover"),
                reqId, ct).ConfigureAwait(false);
            return;
        }

        LogInfo("LEASE", $"Seamless controller takeover: {result.PreviousControllerClientId ?? "none"} -> {result.ActiveControllerClientId} (epoch={result.LeaseEpoch}, reason={req?.Reason ?? "user-requested"})");

        if (_messenger is not null)
        {
            // Broadcast personalized lease state to every client so isSelfActiveController is exact for each recipient.
            await _messenger.BroadcastPersonalizedAsync(
                "control.leaseChanged",
                cid => _lease.GetStateForClient(cid),
                ct).ConfigureAwait(false);

            // Push full live state snapshot immediately to the new active controller (with reqId if provided).
            await _messenger.SendToClientAsync(
                targetId,
                "engine.statePush",
                BuildFullStateSnapshot(),
                reqId,
                ct).ConfigureAwait(false);
        }
    }

    private async Task<bool> EnsureActiveControllerAsync(string clientId, string requestType, string? reqId, CancellationToken ct)
    {
        if (_lease.IsActiveController(clientId))
            return true;

        var lease = _lease.GetStateForClient(clientId);
        await SendReplyAsync(clientId, "control.rejected",
            new ControlRejectedPayload(
                RequestType: requestType,
                Reason: "Client is in read-only follower mode. Send control.takeover to acquire control.",
                ActiveControllerClientId: lease.ActiveControllerClientId,
                LeaseEpoch: lease.LeaseEpoch),
            reqId, ct).ConfigureAwait(false);
        return false;
    }

    private void HandleSimInput(JsonElement payload)
    {
        var inputPayload = DeserializeOrDefault<EngineSimInputPayload>(payload);
        if (inputPayload is null) return;
        lock (_stateGate)
        {
            _lastDirectInput = inputPayload.Input;
            _lastInputSeq = inputPayload.Seq;
        }
    }

    private async Task HandleStartArenaAsync(JsonElement payload, string? reqId, string clientId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<SimStartArenaPayload>(payload);
        if (req is null) return;

        lock (_stateGate)
        {
            if (ArenaMapMetadata.TryParseArenaId(req.ArenaId, out var parsedMap))
                _arenaMapId = parsedMap;
            if (!string.IsNullOrWhiteSpace(req.VenueId))
                _venueId = req.VenueId.Trim();
            if (!string.IsNullOrWhiteSpace(req.ProfileId))
                _activeProfileId = req.ProfileId.Trim();
            if (req.RobotId > 0)
                _activeRobotId = req.RobotId;

            _referee = new RefereeEngine(ArenaMapMetadata.GetLockedFormat(_arenaMapId));
            _referee.SetRobotOnline((uint)_activeRobotId, true);
            _resetSequence++;
            _matchSequence++;
        }

        InitializeMcuBoardsFromCatalog(_activeProfileId);
        LogInfo("ARENA", $"Started arena={ArenaMapMetadata.GetArenaIdString(_arenaMapId)}, venue={_venueId}, profile={_activeProfileId}, robotId={_activeRobotId}");

        var snapshot = BuildFullStateSnapshot();
        await SendReplyAsync(clientId, "engine.statePush", snapshot, reqId, ct).ConfigureAwait(false);
        if (_messenger is not null)
            await _messenger.BroadcastAsync("engine.statePush", snapshot, excludeClientId: clientId, ct).ConfigureAwait(false);
    }

    private async Task HandlePlayerActionAsync(JsonElement payload, CancellationToken ct)
    {
        var req = DeserializeOrDefault<SimPlayerActionPayload>(payload);
        if (req is null || string.IsNullOrWhiteSpace(req.Action)) return;

        lock (_stateGate)
        {
            uint robotId = (uint)(req.RobotId is > 0 ? req.RobotId.Value : _activeRobotId);
            switch (req.Action.Trim().ToLowerInvariant())
            {
                case "buy-ammo":
                    _referee.BuyAmmo(robotId, atSupplyOrBuffPoint: true, remote: false, amount: req.Amount ?? 0);
                    break;
                case "remote-ammo":
                    _referee.BuyAmmo(robotId, atSupplyOrBuffPoint: false, remote: true, isOutOfCombat: true, amount: req.Amount ?? 0);
                    break;
                case "buy-hp":
                    _referee.BuyRemoteHealth(robotId);
                    break;
                case "confirm-respawn":
                    _referee.BeginRespawn(robotId);
                    break;
                case "buy-respawn":
                    _referee.BuyRespawn(robotId);
                    break;
                case "toggle-chassis-priority":
                    {
                        var unit = _referee.Snapshot.Robots.FirstOrDefault(r => r.RobotId == robotId);
                        var nextChassis = unit?.ChassisPriority == ChassisPriority.Power ? ChassisPriority.Health : ChassisPriority.Power;
                        _referee.SetPerformance(robotId, nextChassis, unit?.WeaponPriority ?? WeaponPriority.Cooling);
                        break;
                    }
                case "toggle-weapon-priority":
                    {
                        var unit = _referee.Snapshot.Robots.FirstOrDefault(r => r.RobotId == robotId);
                        var nextWeapon = unit?.WeaponPriority == WeaponPriority.Burst ? WeaponPriority.Cooling : WeaponPriority.Burst;
                        _referee.SetPerformance(robotId, unit?.ChassisPriority ?? ChassisPriority.Health, nextWeapon);
                        break;
                    }
            }
            _matchSequence++;
        }

        if (_messenger is not null)
            await _messenger.BroadcastAsync("engine.statePush", new EngineStatePushPayload(Match: BuildMatchSnapshot()), ct: ct).ConfigureAwait(false);
    }

    private async Task HandleRefereeCommandAsync(JsonElement payload, CancellationToken ct)
    {
        var req = DeserializeOrDefault<SimRefereeCommandPayload>(payload);
        if (req is null || string.IsNullOrWhiteSpace(req.Action)) return;

        lock (_stateGate)
        {
            switch (req.Action.Trim().ToLowerInvariant())
            {
                case "start":
                case "startmatch":
                    _referee.StartMatch();
                    break;
                case "pause":
                    _referee.Pause();
                    break;
                case "resume":
                    _referee.Resume();
                    break;
                case "reset":
                    _referee = new RefereeEngine(ArenaMapMetadata.GetLockedFormat(_arenaMapId));
                    _referee.SetRobotOnline((uint)_activeRobotId, true);
                    _resetSequence++;
                    break;
                case "advance":
                    _referee.Advance(req.Value is > 0 ? req.Value.Value : 1.0);
                    break;
                case "damage":
                    if (req.TargetId is > 0 && req.Value is > 0)
                        _referee.ApplyRobotDamage((uint)_activeRobotId, (uint)req.TargetId.Value, req.Value.Value);
                    break;
            }
            _matchSequence++;
        }

        if (_messenger is not null)
            await _messenger.BroadcastAsync("engine.statePush", new EngineStatePushPayload(Match: BuildMatchSnapshot()), ct: ct).ConfigureAwait(false);
    }

    private async Task HandleMcuLoadFirmwareAsync(string clientId, JsonElement payload, string? reqId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<McuLoadFirmwarePayload>(payload);
        if (req is null || string.IsNullOrWhiteSpace(req.BoardId))
        {
            await SendReplyAsync(clientId, "engine.error",
                new EngineErrorPayload("INVALID_MCU_REQUEST", "boardId and firmwarePath are required.", "mcu.loadFirmware"),
                reqId, ct).ConfigureAwait(false);
            return;
        }

        await _mcuGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            var profileId = string.IsNullOrWhiteSpace(req.ProfileId) ? _activeProfileId : req.ProfileId.Trim();
            var firmwarePath = (req.FirmwarePath ?? string.Empty).Trim();
            string? fault = null;
            bool running = false;

            if (string.IsNullOrWhiteSpace(firmwarePath))
            {
                fault = "Firmware path is empty.";
            }
            else if (!SimFirmwareFormats.IsSupportedPath(firmwarePath))
            {
                fault = $"Unsupported firmware format. Expected {SimFirmwareFormats.DisplayFilter}.";
            }
            else if (!File.Exists(firmwarePath))
            {
                fault = $"Firmware file not found: {firmwarePath}";
            }
            else if (string.IsNullOrWhiteSpace(_renodeDir))
            {
                fault = "Portable Renode runtime directory was not found.";
            }
            else
            {
                try
                {
                    var pkg = RobotVehicleCatalog.For(_assets).Get(profileId);
                    var packageDir = pkg.Descriptor.DirectoryPath;
                    if (!string.IsNullOrWhiteSpace(packageDir) && Directory.Exists(packageDir))
                    {
                        var ecu = new EcuPackage(packageDir);
                        var boards = ecu.Boards.Select(b =>
                            string.Equals(b.BoardId, req.BoardId, StringComparison.OrdinalIgnoreCase)
                                ? new RenodeBoard(b.BoardId, b.Profile, firmwarePath, req.Mips ?? b.Mips) { CdcEndpoints = b.CdcEndpoints }
                                : b).ToArray();

                        _activeRenodeSession?.Dispose();
                        _activeRenodeSession = null;

                        _activeRenodeSession = await RenodeSession.StartAsync(
                            _renodeDir,
                            _paths.ConfigDir,
                            profileId,
                            boards,
                            ecu.Manifest.CanLinks,
                            line =>
                            {
                                _renodeLogs.Append(line);
                                _logger.Debug("RENODE", line);
                            },
                            ct).ConfigureAwait(false);
                        running = true;
                        LogInfo("MCU", $"Renode session started for {profileId}/{req.BoardId} ({firmwarePath}, pid={_activeRenodeSession.ProcessId})");
                    }
                    else
                    {
                        fault = $"Robot package directory missing for '{profileId}'.";
                    }
                }
                catch (Exception ex)
                {
                    fault = ex.Message;
                    _renodeLogs.AppendFormatted("ERROR", "Renode", ex.Message);
                    LogWarn("MCU", $"Renode launch failed for {req.BoardId}: {ex.Message}");
                }
            }

            lock (_stateGate)
            {
                var existing = _mcuBoards.TryGetValue(req.BoardId, out var cur)
                    ? cur
                    : new McuBoardTelemetryDto(req.BoardId, req.BoardId, "mcu", "", false, 0, req.Mips ?? 45, 0, false, 0, 0, 0, 0, null);

                _mcuBoards[req.BoardId] = existing with
                {
                    FirmwarePath = firmwarePath,
                    Running = running,
                    SimSpeedRatio = running ? 1.0 : 0.0,
                    Mips = req.Mips ?? existing.Mips,
                    GdbPort = _activeRenodeSession?.DebugPort ?? existing.GdbPort,
                    FaultText = fault
                };
            }

            var boardsSnapshot = GetMcuBoardsSnapshot();
            await SendReplyAsync(clientId, "mcu.telemetry", new McuTelemetryEventPayload(boardsSnapshot), reqId, ct).ConfigureAwait(false);
            if (_messenger is not null)
                await _messenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(boardsSnapshot), excludeClientId: clientId, ct).ConfigureAwait(false);
        }
        finally
        {
            _mcuGate.Release();
        }
    }

    private async Task HandleMcuResetBoardAsync(string clientId, JsonElement payload, string? reqId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<McuResetBoardPayload>(payload);
        if (req is null || string.IsNullOrWhiteSpace(req.BoardId)) return;

        await _mcuGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_activeRenodeSession is not null)
            {
                var action = Enum.TryParse<BoardAction>(req.Action, ignoreCase: true, out var parsed)
                    ? parsed
                    : BoardAction.Restart;
                _activeRenodeSession.ResetBoard(req.BoardId, action);
                LogInfo("MCU", $"Board '{req.BoardId}' reset ({action}).");
            }
        }
        finally
        {
            _mcuGate.Release();
        }

        var boardsSnapshot = GetMcuBoardsSnapshot();
        await SendReplyAsync(clientId, "mcu.telemetry", new McuTelemetryEventPayload(boardsSnapshot), reqId, ct).ConfigureAwait(false);
    }

    private async Task HandleMcuOpenOcdToggleAsync(string clientId, JsonElement payload, string? reqId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<McuOpenOcdTogglePayload>(payload);
        if (req is null) return;

        await _mcuGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            StopOpenOcdUnlocked();

            var targetBoard = !string.IsNullOrWhiteSpace(req.BoardId)
                ? req.BoardId.Trim()
                : GetMcuBoardsSnapshot().FirstOrDefault()?.BoardId ?? "board0";

            int gdbPort = 0;
            bool gdbConnected = false;
            string? fault = null;

            if (req.Enabled)
            {
                gdbPort = req.GdbPort is > 0 and <= 65535 ? req.GdbPort.Value : 3333;
                if (_activeRenodeSession is not null)
                {
                    try
                    {
                        _activeRenodeSession.SetDebugBoard(targetBoard);
                        if (_activeRenodeSession.DebugPort > 0)
                            gdbPort = _activeRenodeSession.DebugPort;
                        TryStartOpenOcdBridgeUnlocked(gdbPort, req.TclPort ?? 6666);
                        gdbConnected = true;
                    }
                    catch (Exception ex)
                    {
                        fault = ex.Message;
                        LogWarn("OPENOCD", $"OpenOCD debug toggle failed for {targetBoard}: {ex.Message}");
                    }
                }
                else
                {
                    LogInfo("OPENOCD", $"OpenOCD armed on GDB port {gdbPort} for board '{targetBoard}' (awaiting active Renode MCU session).");
                }
            }
            else
            {
                if (_activeRenodeSession is not null)
                {
                    try { _activeRenodeSession.SetDebugBoard(string.Empty); } catch { }
                }
                LogInfo("OPENOCD", $"OpenOCD disabled for board '{targetBoard}'.");
            }

            lock (_stateGate)
            {
                if (_mcuBoards.TryGetValue(targetBoard, out var existing))
                {
                    _mcuBoards[targetBoard] = existing with
                    {
                        GdbPort = req.Enabled ? gdbPort : 0,
                        GdbConnected = gdbConnected,
                        FaultText = fault ?? existing.FaultText
                    };
                }
            }

            var boardsSnapshot = GetMcuBoardsSnapshot();
            await SendReplyAsync(clientId, "mcu.telemetry", new McuTelemetryEventPayload(boardsSnapshot), reqId, ct).ConfigureAwait(false);
            if (_messenger is not null)
                await _messenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(boardsSnapshot), excludeClientId: clientId, ct).ConfigureAwait(false);
        }
        finally
        {
            _mcuGate.Release();
        }
    }

    private void HandleMcuVt13(JsonElement payload)
    {
        var req = DeserializeOrDefault<McuVt13Payload>(payload);
        if (req is null) return;

        var vt13 = new Vt13State(
            Mode: req.Mode,
            LeftX: req.LeftX,
            LeftY: req.LeftY,
            RightX: req.RightX,
            RightY: req.RightY,
            Wheel: req.Wheel,
            Pause: req.Pause,
            Fn1: req.Fn1,
            Fn2: req.Fn2,
            Trigger: req.Trigger,
            MouseX: req.MouseX,
            MouseY: req.MouseY,
            MouseZ: req.MouseZ,
            MouseLeft: req.MouseLeft,
            MouseRight: req.MouseRight,
            MouseMiddle: req.MouseMiddle,
            Keys: req.Keys,
            Disconnected: req.Disconnected);

        _ = vt13.Encode();
        lock (_stateGate)
            _lastVt13 = vt13;
    }

    private async Task HandleSensorsConfigureAsync(string clientId, JsonElement payload, string? reqId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<SensorsConfigurePayload>(payload);
        if (req is null) return;

        await _sensorGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            bool enabled;
            string cameraMode;
            int width;
            int height;
            int fps;
            int requestedUsbipPort;

            lock (_stateGate)
            {
                if (req.Enabled.HasValue) _sensorsEnabled = req.Enabled.Value;
                if (!string.IsNullOrWhiteSpace(req.CameraMode))
                {
                    _cameraMode = string.Equals(req.CameraMode, "hikvision-u3v", StringComparison.OrdinalIgnoreCase)
                        ? "hikvision-u3v"
                        : "uvc-mjpeg";
                }
                if (req.CameraWidth is >= 64 and <= 1440) _sensorSettings.CameraWidth = req.CameraWidth.Value & ~1;
                if (req.CameraHeight is >= 64 and <= 1080) _sensorSettings.CameraHeight = req.CameraHeight.Value & ~1;
                if (req.CameraFps is >= 10 and <= 240) _sensorSettings.CameraFps = req.CameraFps.Value;
                if (!string.IsNullOrWhiteSpace(req.CameraSource))
                {
                    _cameraSource = string.Equals(req.CameraSource, "simrender-shm", StringComparison.OrdinalIgnoreCase)
                        ? "simrender-shm"
                        : "threejs-stream";
                }
                if (req.SelectedWslDistro is not null)
                {
                    _selectedWslDistro = req.SelectedWslDistro.Trim();
                    _sensorSettings.WslDistro = _selectedWslDistro;
                }
                if (req.Mid360UdpEnabled.HasValue)
                {
                    _mid360UdpEnabled = req.Mid360UdpEnabled.Value;
                    _mid360PointsPerSec = _mid360UdpEnabled ? 200_000 : 0;
                }
                if (!string.IsNullOrWhiteSpace(req.Mid360TargetHost) && SensorSettings.TryNormalizeIpv4(req.Mid360TargetHost, out var normIp))
                {
                    _mid360TargetHost = normIp;
                    _sensorSettings.LidarTarget = normIp;
                }
                if (req.Mid360TargetPort is > 0 and <= 65535) _mid360TargetPort = req.Mid360TargetPort.Value;
                if (req.CdcSerialEnabled.HasValue) _cdcSerialEnabled = req.CdcSerialEnabled.Value;

                _sensorSettings.CameraProtocol = _cameraMode == "hikvision-u3v" ? "Usb3Vision" : "Uvc";
                _sensorSettings.Normalize();

                enabled = _sensorsEnabled;
                cameraMode = _cameraMode;
                width = _sensorSettings.CameraWidth;
                height = _sensorSettings.CameraHeight;
                fps = _sensorSettings.CameraFps;
                requestedUsbipPort = req.UsbipPort ?? (_options.LoopbackOnly ? 0 : UsbIpServer.PreferredPort);
                _sensorsLastError = null;
            }

            _cameraStream.Update(s => s with { Width = width, Height = height, Fps = fps });
            _cameraStream.SetStreaming(enabled);

            if (enabled)
            {
                try
                {
                    if (_usbIpServer is null)
                    {
                        _usbIpServer = new UsbIpServer(
                            IPAddress.Loopback,
                            requestedUsbipPort,
                            msg => LogInfo("USBIP", msg));
                    }

                    var protocol = cameraMode == "hikvision-u3v" ? CameraProtocol.Usb3Vision : CameraProtocol.Uvc;
                    _usbIpServer.SetCamera(
                        _cameraStream,
                        protocol,
                        UvcIdentity.FromSettings(_sensorSettings),
                        U3vIdentity.FromSettings(_sensorSettings));

                    LogInfo("SENSORS", $"Sensor bridge enabled: usbip=127.0.0.1:{_usbIpServer.Port}, mode={cameraMode}, size={width}x{height}@{fps}fps");
                }
                catch (Exception ex)
                {
                    lock (_stateGate) _sensorsLastError = ex.Message;
                    LogWarn("SENSORS", $"USB/IP server start failed: {ex.Message}");
                }
            }
            else if (_usbIpServer is not null)
            {
                await _usbIpServer.DisposeAsync().ConfigureAwait(false);
                _usbIpServer = null;
                LogInfo("SENSORS", "Sensor bridge disabled.");
            }
        }
        finally
        {
            _sensorGate.Release();
        }

        var status = GetSensorsStatus();
        await SendReplyAsync(clientId, "sensors.status", status, reqId, ct).ConfigureAwait(false);
        if (_messenger is not null)
            await _messenger.BroadcastAsync("sensors.status", status, excludeClientId: clientId, ct).ConfigureAwait(false);
    }

    private async Task HandleSensorsWslListAsync(string clientId, string? reqId, CancellationToken ct)
    {
        IReadOnlyList<string> distros = [];
        try
        {
            distros = await SensorRoute.ListDistrosAsync(ct).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            LogWarn("WSL", $"WSL distro enumeration failed: {ex.Message}");
        }

        string selected;
        lock (_stateGate)
        {
            _availableWslDistros = distros;
            if (string.IsNullOrWhiteSpace(_selectedWslDistro) && distros.Count > 0)
                _selectedWslDistro = distros[0];
            selected = _selectedWslDistro;
        }

        await SendReplyAsync(clientId, "sensors.wslList", new SensorsWslListResponseDto(distros, selected), reqId, ct).ConfigureAwait(false);
        if (_messenger is not null)
            await _messenger.BroadcastAsync("sensors.status", GetSensorsStatus(), ct: ct).ConfigureAwait(false);
    }

    private async Task HandleLanDiscoverAsync(string clientId, JsonElement payload, string? reqId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<LanDiscoverRequestPayload>(payload);
        var lanVisible = (req?.LanVisible ?? true) && !_options.LoopbackOnly;
        _lanDiscovery.StartListening(lanVisible);
        var rooms = MapRooms(_lanDiscovery.GetDiscoveredRooms());
        await SendReplyAsync(clientId, "lan.rooms", new EngineLanDiscoverPayload(rooms), reqId, ct).ConfigureAwait(false);
    }

    private void HandleLanHostRoom(JsonElement payload)
    {
        var req = DeserializeOrDefault<LanHostRoomPayload>(payload);
        if (req is null) return;

        var mapId = ArenaMapMetadata.TryParseArenaId(req.ArenaId, out var parsedMap) ? parsedMap : _arenaMapId;
        var format = ArenaMapMetadata.GetLockedFormat(mapId);
        var packet = new LanBeaconPacket(
            Magic: "SIMMASTER",
            RoomId: string.IsNullOrWhiteSpace(req.RoomId) ? Guid.NewGuid().ToString("N")[..8] : req.RoomId.Trim(),
            RoomName: string.IsNullOrWhiteSpace(req.RoomName) ? "SimMaster LAN Room" : req.RoomName.Trim(),
            Port: req.Port > 0 ? req.Port : EngineProtocolConstants.DefaultPort,
            MapId: mapId,
            Format: format,
            MemberCount: Math.Max(1, req.MemberCount),
            HostPid: Environment.ProcessId,
            SentUnixMs: DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            HasPassword: req.HasPassword,
            RoomCode: req.RoomCode ?? string.Empty);

        _hostedBeacon = packet;
        _lanDiscovery.StartBroadcasting(() => _hostedBeacon, lanVisible: req.LanVisible && !_options.LoopbackOnly);
    }

    private async Task HandleNetRelayFrameAsync(string senderClientId, JsonElement payload, CancellationToken ct)
    {
        var relay = DeserializeOrDefault<EngineNetRelayPayload>(payload);
        if (relay is null || relay.Channel is < 0 or > 3 || string.IsNullOrEmpty(relay.DataBase64))
            return;

        // Validate base64 payload integrity before forwarding.
        try { _ = Convert.FromBase64String(relay.DataBase64); }
        catch (FormatException) { return; }

        Interlocked.Increment(ref _relayedFrames);
        if (_messenger is null) return;

        var outgoing = new EngineNetRelayPayload(senderClientId, relay.Channel, relay.DataBase64);
        if (string.IsNullOrWhiteSpace(relay.PeerId) || relay.PeerId == "*")
        {
            await _messenger.BroadcastAsync("net.relayFrame", outgoing, excludeClientId: senderClientId, ct).ConfigureAwait(false);
        }
        else
        {
            await _messenger.SendToClientAsync(relay.PeerId, "net.relayFrame", outgoing, ct: ct).ConfigureAwait(false);
        }
    }

    private async Task HandleSimRenderConfigureAsync(string clientId, JsonElement payload, string? reqId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<EngineSimRenderConfigurePayload>(payload);
        if (req is null) return;

        string arenaId;
        lock (_stateGate) arenaId = ArenaMapMetadata.GetArenaIdString(_arenaMapId);

        var status = await _simRender.ConfigureAsync(req, arenaId, ct).ConfigureAwait(false);
        await SendReplyAsync(clientId, "render.simRenderStatus", status, reqId, ct).ConfigureAwait(false);
    }

    private async Task HandleLanWebServerToggleAsync(string clientId, JsonElement payload, string? reqId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<LanWebServerTogglePayload>(payload);
        if (req is null || _lanWebServer is null) return;

        var status = await _lanWebServer.ToggleAsync(req.Enabled, req.Port, ct).ConfigureAwait(false);
        await SendReplyAsync(clientId, "lan.webServerStatus", status, reqId, ct).ConfigureAwait(false);
    }

    private async Task HandleLogsBundleRequestAsync(string clientId, string? reqId, CancellationToken ct)
    {
        var engineMem = _engineLogs.SnapshotText();
        var engineFile = RollingLogBuffer.ReadLatestLogFileTail(_paths.LogsDir, "SimMasterEngine_*.log");
        var engineCombined = string.IsNullOrWhiteSpace(engineFile) ? engineMem : engineFile;

        var renodeText = _renodeLogs.SnapshotText();

        var simRenderMem = _simRenderLogs.SnapshotText();
        var simRenderFile = RollingLogBuffer.ReadLatestLogFileTail(_paths.LogsDir, "SimRender_*.log");
        var simRenderCombined = string.IsNullOrWhiteSpace(simRenderFile)
            ? simRenderMem
            : string.IsNullOrWhiteSpace(simRenderMem)
                ? simRenderFile
                : $"{simRenderFile}\n{simRenderMem}";

        var resp = new EngineLogsBundleResp(
            EngineLogText: engineCombined,
            RenodeLogText: renodeText,
            SimRenderLogText: simRenderCombined,
            GeneratedAtIso: DateTimeOffset.UtcNow.ToString("O"));

        await SendReplyAsync(clientId, "logs.bundleResponse", resp, reqId, ct).ConfigureAwait(false);
    }

    private MatchSnapshotDto BuildMatchSnapshot()
    {
        lock (_stateGate)
        {
            var snap = _referee.Snapshot;
            var arenaId = ArenaMapMetadata.GetArenaIdString(_arenaMapId);
            var stage = snap.Phase switch
            {
                MatchPhase.Waiting => 0,
                MatchPhase.Preparation => 1,
                MatchPhase.SelfCheck => 2,
                MatchPhase.Countdown => 3,
                MatchPhase.Running => 4,
                MatchPhase.Finished => 5,
                MatchPhase.Paused => 6,
                _ => 0
            };

            var robots = snap.Robots.Select(r => new MatchRobotSnapshotDto(
                RobotId: (int)r.RobotId,
                Team: r.Team == RefereeTeam.Red ? "red" : "blue",
                ProfileId: _activeProfileId,
                Hp: r.Hp,
                MaxHp: r.MaxHp,
                Level: r.Level,
                Experience: r.Experience,
                AmmoRemaining: r.AllowedAmmo,
                AmmoReserve: r.ReserveAmmo,
                CurrentHeat: r.Heat,
                HeatLimit: r.HeatLimit,
                CoolingRate: r.EffectiveCoolingPerSecond,
                ChassisPowerWatts: r.ChassisPowerWatts,
                ChassisPowerLimitWatts: r.ChassisPowerWatts,
                SuperCapEnergyRatio: 1.0,
                ChassisCutSeconds: r.ChassisCutSeconds,
                OverpowerRemainingSeconds: r.OverpowerRemainingSeconds,
                RespawnRemainingSeconds: r.RespawnRemainingSeconds,
                RespawnTotalSeconds: r.RespawnTotalSeconds,
                InvulnerableSeconds: r.InvulnerableRemainingSeconds,
                WeaknessRemainingSeconds: r.WeaknessRemainingSeconds,
                FireLockRemainingSeconds: r.FireLockRemainingSeconds,
                IsAlive: r.IsAlive,
                IsOnline: r.IsOnline,
                IsDisabled: r.IsRedCardEjected || !r.IsOnline,
                IsHeatLocked: r.IsHeatLocked,
                IsRedCardEjected: r.IsRedCardEjected,
                YellowCards: r.YellowCards,
                InSupplyZone: (r.RfidMask & 1UL) != 0 || r.CanBuyHere,
                DamageDealt: r.DamageDealt,
                Kills: r.Kills,
                RfidMask1: (uint)(r.RfidMask & 0xFFFFFFFFUL),
                RfidMask2: (uint)(r.RfidMask >> 32),
                Buffs: r.Buffs.Select(b => new MatchBuffDto((int)b.Kind, b.Value, b.RemainingSeconds, b.TotalDurationSeconds)).ToArray()
            )).ToArray();

            var territories = snap.Territories.Select(t => new MatchTerritorySnapshotDto(
                Team: t.Team == RefereeTeam.Red ? "red" : "blue",
                Kind: (int)t.Kind,
                FullOwner: t.FullOwner == RefereeTeam.Red ? "red" : "blue",
                TemporaryOwner: t.TemporaryOwner is null ? "none" : (t.TemporaryOwner == RefereeTeam.Red ? "red" : "blue"),
                CaptureProgressSeconds: t.CaptureProgressSeconds,
                FullControlProgressSeconds: t.FullControlProgressSeconds,
                HighGroundHolder: t.HighGroundHolder is null ? "none" : (t.HighGroundHolder == RefereeTeam.Red ? "red" : "blue")
            )).ToArray();

            var rune = snap.Rune is { } rn
                ? new MatchRuneSnapshotDto(
                    AngleRad: rn.Motion.Angle,
                    Direction: rn.Motion.Direction,
                    RedStage: (int)rn.Red.Stage,
                    BlueStage: (int)rn.Blue.Stage,
                    RedLitMask: rn.Red.Lit,
                    BlueLitMask: rn.Blue.Lit,
                    RedRemainingSec: rn.Red.Remaining,
                    BlueRemainingSec: rn.Blue.Remaining,
                    IsLarge: rn.Red.Large || rn.Blue.Large || rn.PracticeLarge,
                    IsStopped: rn.Stopped)
                : new MatchRuneSnapshotDto(0, 1, 0, 0, 0, 0, 0, 0, false, true);

            int winnerTeam = snap.Winner switch
            {
                RefereeTeam.Red => 1,
                RefereeTeam.Blue => 2,
                _ => 0
            };

            return new MatchSnapshotDto(
                Sequence: _matchSequence,
                ResetSequence: _resetSequence,
                ArenaId: arenaId,
                Stage: stage,
                PhaseRemainingSeconds: snap.RemainingSeconds,
                ElapsedSeconds: snap.MatchElapsedSeconds,
                RedGold: snap.Red.Gold,
                BlueGold: snap.Blue.Gold,
                RedBaseHp: snap.Red.BaseHp,
                BlueBaseHp: snap.Blue.BaseHp,
                RedOutpostHp: snap.Red.OutpostHp,
                BlueOutpostHp: snap.Blue.OutpostHp,
                RedScore: snap.RedScore,
                BlueScore: snap.BlueScore,
                RedControl: snap.Red.Control,
                BlueControl: snap.Blue.Control,
                WinnerTeam: winnerTeam,
                WinReasonCode: (int)snap.WinReason,
                CurrentRound: snap.CurrentRound,
                TotalRounds: snap.TotalRounds,
                Robots: robots,
                Territories: territories,
                Rune: rune,
                CustomUiGraphics: [],
                MuzzleSpeedMps: 25.0);
        }
    }

    private void InitializeMcuBoardsFromCatalog(string profileId)
    {
        lock (_stateGate)
        {
            _mcuBoards.Clear();
            try
            {
                var catalog = RobotVehicleCatalog.For(_assets);
                var pkg = catalog.Get(profileId);
                var packageDir = pkg.Descriptor.DirectoryPath;
                if (!string.IsNullOrWhiteSpace(packageDir) && File.Exists(Path.Combine(packageDir, "ecu.json")))
                {
                    var ecu = new EcuPackage(packageDir);
                    foreach (var board in ecu.Boards)
                    {
                        var spec = pkg.Boards.FirstOrDefault(s => string.Equals(s.Id, board.BoardId, StringComparison.OrdinalIgnoreCase));
                        _mcuBoards[board.BoardId] = new McuBoardTelemetryDto(
                            BoardId: board.BoardId,
                            BoardName: spec?.DisplayName ?? board.BoardId,
                            Role: board.Profile.Model,
                            FirmwarePath: board.FactoryElf,
                            Running: false,
                            SimSpeedRatio: 0,
                            Mips: board.Mips,
                            GdbPort: 0,
                            GdbConnected: false,
                            CanTxRateHz: 0,
                            CanRxRateHz: 0,
                            UartTxBytes: 0,
                            UartRxBytes: 0,
                            FaultText: null);
                    }
                }
            }
            catch (Exception ex)
            {
                LogWarn("MCU", $"Could not load ECU boards for profile '{profileId}': {ex.Message}");
            }
        }
    }

    private void TryStartOpenOcdBridgeUnlocked(int gdbPort, int tclPort)
    {
        var openOcdDll = Path.Combine(AppContext.BaseDirectory, "SimMaster.OpenOcd.dll");
        if (!File.Exists(openOcdDll)) return;

        var psi = new ProcessStartInfo
        {
            FileName = "dotnet",
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        psi.Environment["SIMMASTER_CONFIG_DIR"] = _paths.ConfigDir;
        psi.ArgumentList.Add(openOcdDll);
        psi.ArgumentList.Add("-f");
        psi.ArgumentList.Add("simmaster.cfg");
        psi.ArgumentList.Add("-c");
        psi.ArgumentList.Add($"gdb_port {gdbPort}");
        psi.ArgumentList.Add("-c");
        psi.ArgumentList.Add($"tcl_port {tclPort}");

        try
        {
            _openOcdProcess = ChildProcessGuard.Start(psi);
        }
        catch (Exception ex)
        {
            LogWarn("OPENOCD", $"OpenOCD helper launch skipped: {ex.Message}");
        }
    }

    private void StopOpenOcdUnlocked()
    {
        if (_openOcdProcess is null) return;
        try
        {
            if (!_openOcdProcess.HasExited)
                _openOcdProcess.Kill(entireProcessTree: true);
        }
        catch { }
        finally
        {
            _openOcdProcess.Dispose();
            _openOcdProcess = null;
        }
    }

    private static IReadOnlyList<RoomDirectoryEntryDto> MapRooms(IReadOnlyList<DiscoveredLanRoom> rooms)
    {
        return rooms.Select(r => new RoomDirectoryEntryDto(
            RoomId: r.RoomId,
            RoomCode: r.RoomCode,
            RoomName: r.RoomName,
            HostName: r.HostIp,
            ArenaId: ArenaMapMetadata.GetArenaIdString(r.MapId),
            VenueId: "default_studio",
            Format: r.Format switch
            {
                MatchFormat.Rmuc7v7 => "7V7",
                MatchFormat.Rmul3v3 => "3V3",
                MatchFormat.Rmul1v1 => "1V1",
                _ => "LAB"
            },
            MemberCount: r.MemberCount,
            MaxMembers: r.Format switch
            {
                MatchFormat.Rmuc7v7 => 14,
                MatchFormat.Rmul3v3 => 6,
                MatchFormat.Rmul1v1 => 2,
                _ => 14
            },
            HasPassword: r.HasPassword,
            AllowDirectControl: true,
            Source: "mdns-offline",
            LanAddress: r.HostIp,
            LanPort: r.Port,
            RttMs: null,
            LastSeenMs: r.LastSeenUtc.ToUnixTimeMilliseconds()
        )).ToArray();
    }

    private Task SendReplyAsync<T>(string clientId, string type, T payload, string? reqId, CancellationToken ct) =>
        _messenger is null
            ? Task.CompletedTask
            : _messenger.SendToClientAsync(clientId, type, payload, reqId, ct);

    private static T? DeserializeOrDefault<T>(JsonElement element)
    {
        if (element.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null)
            return default;
        return element.Deserialize<T>(EngineJson.Options);
    }

    private static string GetOsPlatformString() =>
        OperatingSystem.IsWindows() ? "windows"
            : OperatingSystem.IsMacOS() ? "macos"
            : "linux";

    private static AssetSlotPaths DiscoverAssets(string? explicitAssetsDir)
    {
        if (!string.IsNullOrWhiteSpace(explicitAssetsDir) && Directory.Exists(explicitAssetsDir))
        {
            var root = Path.GetFullPath(explicitAssetsDir);
            var robotsDir = Path.Combine(root, "robots");
            return new AssetSlotPaths(
                RepoRoot: Directory.GetParent(root)?.FullName,
                AssetsRootDir: root,
                Rmuc2027FieldGlbPath: ExistingFile(root, "arenas", "rmuc2027_7v7", "field.glb"),
                BgmTrackPath: ExistingFile(root, "audio", "robot_heart.mp3"),
                MatchPrepTrackPath: ExistingFile(root, "audio", "prep_3min.mp3"),
                MatchStartCuePath: ExistingFile(root, "audio", "countdown_5s.mp3"),
                MatchBattleTrackPath: ExistingFile(root, "audio", "match_loop.mp3"),
                MatchFinishCuePath: ExistingFile(root, "audio", "match_end.mp3"),
                EmblemMarkPath: ExistingFile(root, "images", "brand", "emblem.png"),
                BrandWordmarkPath: ExistingFile(root, "images", "brand", "wordmark.png"),
                RobotIconsDir: ExistingDir(root, "images", "icons"),
                Rmuc2027MinimapTopPath: ExistingFile(root, "arenas", "rmuc2027_7v7", "minimap.png"),
                Rmul3v3FieldGlbPath: ExistingFile(root, "arenas", "rmul2027_3v3", "field.glb"),
                Rmul1v1FieldGlbPath: ExistingFile(root, "arenas", "rmul2027_1v1", "field.glb"),
                LabFlatFieldGlbPath: ExistingFile(root, "arenas", "lab_flat", "field.glb"),
                Rmul3v3MinimapTopPath: ExistingFile(root, "arenas", "rmul2027_3v3", "minimap.png"),
                Rmul1v1MinimapTopPath: ExistingFile(root, "arenas", "rmul2027_1v1", "minimap.png"),
                LabFlatMinimapTopPath: ExistingFile(root, "arenas", "lab_flat", "minimap.png"),
                WheelLegRobotJsonPath: ExistingFile(root, "robots", "wheel_leg", "robot.json"),
                WheelLegRobotXmlPath: ExistingFile(root, "robots", "wheel_leg", "physics", "robot.xml"),
                DefaultVenueGlbPath: ExistingFile(root, "venues", "default_studio", "venue.glb"),
                DefaultVenueEnvHdrPath: ExistingFile(root, "venues", "default_studio", "env.hdr"),
                I18nDir: ExistingDir(root, "i18n"),
                ArenaManifestPath: ExistingFile(root, "arenas", "manifest.json"))
            {
                RobotRoots = Directory.Exists(robotsDir) ? [robotsDir] : []
            };
        }

        return AssetSlotLocator.Discover();
    }

    private static string? DiscoverRenodeDir(string? explicitRenodeDir, string appRoot, string? repoRoot)
    {
        var exe = PlatformServices.Executable("renode");
        var platform = PlatformServices.Name;
        var candidates = new List<string>();
        if (!string.IsNullOrWhiteSpace(explicitRenodeDir)) candidates.Add(explicitRenodeDir);
        candidates.Add(Path.Combine(appRoot, "runtime", "renode"));
        if (!string.IsNullOrWhiteSpace(repoRoot))
        {
            candidates.Add(Path.Combine(repoRoot, "tools", platform, "renode"));
            candidates.Add(Path.Combine(repoRoot, "build", platform, "out", "runtime", "renode"));
            var parent = Directory.GetParent(repoRoot)?.FullName;
            if (!string.IsNullOrWhiteSpace(parent))
                candidates.Add(Path.Combine(parent, "SimMaster", "tools", platform, "renode"));
        }

        foreach (var dir in candidates)
        {
            if (!string.IsNullOrWhiteSpace(dir) && File.Exists(Path.Combine(dir, exe)))
                return Path.GetFullPath(dir);
        }
        return null;
    }

    private static string? DiscoverWebDistDir(string? explicitWebDistDir, string appRoot, string? repoRoot)
    {
        var candidates = new List<string>();
        if (!string.IsNullOrWhiteSpace(explicitWebDistDir)) candidates.Add(explicitWebDistDir);
        candidates.Add(Path.Combine(appRoot, "dist-web"));
        if (!string.IsNullOrWhiteSpace(repoRoot))
        {
            candidates.Add(Path.Combine(repoRoot, "web", "dist"));
            candidates.Add(Path.Combine(repoRoot, "dist-preview", "web"));
            candidates.Add(Path.Combine(repoRoot, "dist-web"));
        }

        foreach (var dir in candidates)
        {
            if (!string.IsNullOrWhiteSpace(dir) && Directory.Exists(dir))
                return Path.GetFullPath(dir);
        }
        return null;
    }

    private static string? ExistingFile(string root, params string[] parts)
    {
        var full = Path.Combine(new[] { root }.Concat(parts).ToArray());
        return File.Exists(full) ? full : null;
    }

    private static string? ExistingDir(string root, params string[] parts)
    {
        var full = Path.Combine(new[] { root }.Concat(parts).ToArray());
        return Directory.Exists(full) ? full : null;
    }

    public void LogInfo(string category, string message)
    {
        _logger.Info(category, message);
        _engineLogs.AppendFormatted("INFO", category, message);
    }

    public void LogWarn(string category, string message)
    {
        _logger.Warn(category, message);
        _engineLogs.AppendFormatted("WARN", category, message);
    }

    public void LogError(string category, string message, Exception? ex = null)
    {
        _logger.Error(category, message, ex);
        _engineLogs.AppendFormatted("ERROR", category, ex is null ? message : $"{message} | {ex.GetType().Name}: {ex.Message}");
    }

    public async ValueTask DisposeAsync()
    {
        if (_lanWebServer is not null)
            await _lanWebServer.DisposeAsync().ConfigureAwait(false);

        await _simRender.DisposeAsync().ConfigureAwait(false);

        if (_usbIpServer is not null)
        {
            await _usbIpServer.DisposeAsync().ConfigureAwait(false);
            _usbIpServer = null;
        }

        _lanDiscovery.Dispose();
        StopOpenOcdUnlocked();
        _activeRenodeSession?.Dispose();
        _activeRenodeSession = null;
        _logger.Dispose();
        _sensorGate.Dispose();
        _mcuGate.Dispose();
    }
}
