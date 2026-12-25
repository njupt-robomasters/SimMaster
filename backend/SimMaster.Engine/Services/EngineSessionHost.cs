using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Numerics;
using System.Text;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;
using SimMaster.Mcu;
using SimMaster.Physics;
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

    // Frontend-authoritative arena session state (cached for followers/takeover & MCU UART bridge)
    private ArenaMapId _arenaMapId = ArenaMapId.Arena7v7;
    private string _venueId = "default_studio";
    private string _activeProfileId = RobotVehicleCatalog.DefaultPackageId;
    private int _activeRobotId = (int)RobotSlotId.Red3Infantry;
    private MatchSnapshotDto _matchSnapshot;
    private long _matchSequence;
    private long _resetSequence;
    private DirectControlInputDto? _lastDirectInput;
    private long _lastInputSeq;
    private readonly LobbyRules _lobbyRules = new();

    // MCU / Renode / OpenOCD + single-robot native HIL state
    private readonly Dictionary<string, McuBoardTelemetryDto> _mcuBoards = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, McuBoardOverride> _boardOverrides = new(StringComparer.OrdinalIgnoreCase);
    private MujocoArenaPhysicsWorld? _hilWorld;
    private McuSimulation? _mcuSimulation;
    private CancellationTokenSource? _hilPublishCts;
    private Task? _hilPublishTask;
    private double _hilPublishHz = 60.0;
    private double _hilWheelFriction = AppSettings.DefaultWheelFriction;
    private double _hilSupplyVoltage = AppSettings.DefaultSupplyVoltage;
    private string _debugBoard = string.Empty;
    private string? _hilLastError;
    private HilPropSyncState _lastPropSync = new();
    private RemoteRobotObstacle[] _lastRemoteObstacles = [];
    private Process? _openOcdProcess;
    private Vt13State _lastVt13;

    // Sensors / USB-IP / WSL / MID-360 state
    private readonly SensorSettings _sensorSettings = new();
    private UsbIpServer? _usbIpServer;
    private Mid360Feed? _mid360Feed;
    private Mid360Bridge? _mid360Bridge;
    private string _mid360ActiveTargetHost = string.Empty;
    private int _mid360ActiveTargetPort;
    private bool _sensorsEnabled;
    private string _cameraMode = "uvc-mjpeg";
    private string _cameraSource = "threejs-stream";
    private bool _cdcSerialEnabled;
    private bool _mid360UdpEnabled;
    private string _mid360TargetHost = "127.0.0.1";
    private int _mid360TargetPort = 56301;
    private string _selectedWslDistro = string.Empty;
    private IReadOnlyList<string> _availableWslDistros = [];
    private string? _sensorsLastError;

    // Relay statistics & LAN mDNS hosting
    private long _relayedFrames;
    private LanBeaconPacket? _hostedBeacon;

    public ControlLeaseManager LeaseManager => _lease;
    public IndustrialCameraBridge CameraBridge => _cameraBridge;
    public CameraStream CameraStream => _cameraStream;
    public Mid360Feed? Mid360Feed { get { lock (_stateGate) return _mid360Feed; } }
    public Mid360Bridge? Mid360Bridge { get { lock (_stateGate) return _mid360Bridge; } }
    public DirectControlInputDto? LastDirectInput { get { lock (_stateGate) return _lastDirectInput; } }
    public long LastInputSequence { get { lock (_stateGate) return _lastInputSeq; } }
    public Vt13State LastVt13 { get { lock (_stateGate) return _lastVt13; } }
    public MujocoArenaPhysicsWorld? ActiveHilWorld { get { lock (_stateGate) return _hilWorld; } }
    public McuSimulation? ActiveMcuSimulation { get { lock (_stateGate) return _mcuSimulation; } }
    public bool IsMcuHilRunning { get { lock (_stateGate) return _mcuSimulation is { IsCompleted: false }; } }
    public double LocalRobotTimeScale { get { lock (_stateGate) return _mcuSimulation is { } sim ? Math.Max(0.0, sim.Rate) : 0.0; } }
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
            discoveryPort: options.LoopbackOnly ? 0 : LanDiscoveryService.DefaultDiscoveryPort,
            loopbackOnly: options.LoopbackOnly);

        _lanDiscovery.RoomsUpdated += rooms =>
        {
            if (_messenger is not null)
                _ = _messenger.BroadcastAsync("lan.rooms", new EngineLanDiscoverPayload(MapRooms(rooms)));
        };

        _sensorSettings.Normalize();
        _cameraStream = new CameraStream { Settings = _sensorSettings.ToCameraSettings() };
        _cameraBridge = new IndustrialCameraBridge(_cameraStream);

        _matchSnapshot = CreateDefaultMatchSnapshot(_arenaMapId, _activeProfileId, _activeRobotId, _matchSequence, _resetSequence);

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
        Mid360Bridge? mid360Bridge;
        lock (_stateGate) mid360Bridge = _mid360Bridge;
        long measuredMid360PtsPerSec = mid360Bridge is not null
            ? (long)Math.Round(mid360Bridge.MeasuredPointsPerSec)
            : 0;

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
                Mid360UdpEnabled: _mid360UdpEnabled && _mid360Bridge is not null,
                Mid360TargetHost: _mid360TargetHost,
                Mid360TargetPort: _mid360TargetPort,
                Mid360PointsPerSec: measuredMid360PtsPerSec,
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
        if (TryHandleMid360BinaryFrame(payload.Span, out var handledSmld, out var smldErr))
        {
            if (handledSmld) return;
        }
        else if (handledSmld)
        {
            if (_messenger is not null && !string.IsNullOrWhiteSpace(smldErr))
            {
                await _messenger.SendToClientAsync(
                    clientId,
                    "engine.error",
                    new EngineErrorPayload("SMLD_FRAME_ERROR", smldErr, "binary.smld"),
                    ct: ct).ConfigureAwait(false);
            }
            return;
        }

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

    private bool TryHandleMid360BinaryFrame(ReadOnlySpan<byte> span, out bool isSmldMagic, out string? error)
    {
        error = null;
        isSmldMagic = span.Length >= 4 && BinaryPrimitives.ReadUInt32LittleEndian(span.Slice(0, 4)) == EngineProtocolConstants.SmldMagic;
        if (!isSmldMagic) return false;

        Mid360Feed? feed;
        lock (_stateGate) feed = _mid360Feed;
        if (feed is null) return true;

        return feed.TryPublishBinaryFrame(span, out _, out error);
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

                case "sim.refereeSync":
                case "sim.matchSnapshot":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandleRefereeSyncAsync(connectionClientId, envelope.Payload, ct).ConfigureAwait(false);
                    break;

                case "sim.propSync":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    HandleSimPropSync(envelope.Payload);
                    break;

                case "sim.remotePoses":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    HandleSimRemotePoses(envelope.Payload);
                    break;

                case "mcu.startHil":
                case "mcu.startSession":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandleMcuStartHilAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.stopHil":
                case "mcu.stopSession":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await HandleMcuStopHilAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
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

            _resetSequence++;
            _matchSequence++;
            _matchSnapshot = CreateDefaultMatchSnapshot(_arenaMapId, _activeProfileId, _activeRobotId, _matchSequence, _resetSequence);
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

        // Frontend is the single source of truth for 2027 referee rules; backend only bumps sequence and relays state.
        MujocoArenaPhysicsWorld? hilWorld;
        ArenaMapId arenaMap;
        RobotSlotId slot;
        lock (_stateGate)
        {
            _matchSequence++;
            _matchSnapshot = _matchSnapshot with { Sequence = _matchSequence };
            hilWorld = _hilWorld;
            arenaMap = _arenaMapId;
            slot = (RobotSlotId)_activeRobotId;
        }

        if (hilWorld is not null)
        {
            var action = req.Action.Trim().ToLowerInvariant();
            if (action == "upright-robot")
                hilWorld.UprightInPlace();
            else if (action == "return-to-spawn")
            {
                var (pos, yaw) = MujocoArenaPhysicsWorld.GetOfficialSpawnMj(arenaMap, slot);
                hilWorld.ResetRobotPose(pos, yaw, 0f, snapToGround: true);
            }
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
            _matchSequence++;
            if (string.Equals(req.Action.Trim(), "reset", StringComparison.OrdinalIgnoreCase))
            {
                _resetSequence++;
                _matchSnapshot = CreateDefaultMatchSnapshot(_arenaMapId, _activeProfileId, _activeRobotId, _matchSequence, _resetSequence);
            }
            else
            {
                _matchSnapshot = _matchSnapshot with { Sequence = _matchSequence };
            }
        }

        PushMcuInputsSnapshot();

        if (_messenger is not null)
            await _messenger.BroadcastAsync("engine.statePush", new EngineStatePushPayload(Match: BuildMatchSnapshot()), ct: ct).ConfigureAwait(false);
    }

    private async Task HandleRefereeSyncAsync(string senderClientId, JsonElement payload, CancellationToken ct)
    {
        var synced = DeserializeOrDefault<MatchSnapshotDto>(payload);
        if (synced is null) return;

        lock (_stateGate)
        {
            _matchSequence = Math.Max(_matchSequence + 1, synced.Sequence);
            _resetSequence = Math.Max(_resetSequence, synced.ResetSequence);
            _matchSnapshot = synced;
        }

        PushMcuInputsSnapshot();

        if (_messenger is not null)
            await _messenger.BroadcastAsync("engine.statePush", new EngineStatePushPayload(Match: synced), excludeClientId: senderClientId, ct: ct).ConfigureAwait(false);
    }

    private void HandleSimPropSync(JsonElement payload)
    {
        var req = DeserializeOrDefault<SimPropSyncPayload>(payload);
        if (req is null) return;

        var sync = new HilPropSyncState(
            RedBaseOpening: req.RedBaseOpening,
            BlueBaseOpening: req.BlueBaseOpening,
            RedBaseCrownOffsetMm: req.RedBaseCrownOffsetMm,
            BlueBaseCrownOffsetMm: req.BlueBaseCrownOffsetMm,
            RedOutpostAngleRad: req.RedOutpostAngleRad,
            BlueOutpostAngleRad: req.BlueOutpostAngleRad,
            PowerRuneAngleRad: req.PowerRuneAngleRad,
            StationDoorOpenRed: req.StationDoorOpenRed,
            StationDoorOpenBlue: req.StationDoorOpenBlue,
            RedCoreJointDegrees: req.RedCoreJointDegrees,
            BlueCoreJointDegrees: req.BlueCoreJointDegrees,
            RedCoreTracks: req.RedCoreTracks,
            BlueCoreTracks: req.BlueCoreTracks);

        MujocoArenaPhysicsWorld? world;
        lock (_stateGate)
        {
            _lastPropSync = sync;
            world = _hilWorld;
        }
        world?.SyncProps(in sync);
    }

    private void HandleSimRemotePoses(JsonElement payload)
    {
        var req = DeserializeOrDefault<SimRemotePosesPayload>(payload);
        if (req?.Robots is null) return;

        var obstacles = new RemoteRobotObstacle[req.Robots.Count];
        for (int i = 0; i < req.Robots.Count; i++)
        {
            var r = req.Robots[i];
            var q = r.Orientation is { } o
                ? new Quaternion((float)o.X, (float)o.Y, (float)o.Z, (float)o.W)
                : Quaternion.Identity;
            obstacles[i] = new RemoteRobotObstacle(
                RobotId: r.RobotId,
                PositionMj: new Vector3((float)r.Position.X, (float)r.Position.Y, (float)r.Position.Z),
                OrientationMj: q,
                RadiusM: r.RadiusM is > 0 ? (float)r.RadiusM.Value : 0.28f,
                HalfHeightM: r.HalfHeightM is > 0 ? (float)r.HalfHeightM.Value : 0.25f);
        }

        MujocoArenaPhysicsWorld? world;
        lock (_stateGate)
        {
            _lastRemoteObstacles = obstacles;
            world = _hilWorld;
        }
        world?.SyncRemotePoses(obstacles);
    }

    private async Task HandleMcuStartHilAsync(string clientId, JsonElement payload, string? reqId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<McuStartHilPayload>(payload) ?? new McuStartHilPayload();

        await _mcuGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            lock (_stateGate)
            {
                if (!string.IsNullOrWhiteSpace(req.ArenaId) && ArenaMapMetadata.TryParseArenaId(req.ArenaId, out var parsedMap))
                    _arenaMapId = parsedMap;
                if (!string.IsNullOrWhiteSpace(req.ProfileId))
                    _activeProfileId = req.ProfileId.Trim();
                if (req.RobotId is > 0)
                    _activeRobotId = req.RobotId.Value;
                if (req.WheelFriction is > 0)
                    _hilWheelFriction = AppSettings.NormalizeWheelFriction(req.WheelFriction.Value);
                if (req.SupplyVoltage is > 0)
                    _hilSupplyVoltage = req.SupplyVoltage.Value;
                if (req.PublishHz is > 0)
                    _hilPublishHz = Math.Clamp(req.PublishHz.Value, 60.0, 120.0);
                if (!string.IsNullOrWhiteSpace(req.BoardId) && (!string.IsNullOrWhiteSpace(req.FirmwarePath) || req.Mips is > 0))
                {
                    _boardOverrides[req.BoardId.Trim()] = new McuBoardOverride(
                        FirmwarePath: string.IsNullOrWhiteSpace(req.FirmwarePath) ? null : req.FirmwarePath.Trim(),
                        Mips: req.Mips);
                }
            }

            var status = await StartOrRestartMcuHilUnlockedAsync(req.BoardId, ct).ConfigureAwait(false);
            await SendReplyAsync(clientId, "mcu.hilStatus", status, reqId, ct).ConfigureAwait(false);
            if (_messenger is not null)
            {
                await _messenger.BroadcastAsync("mcu.hilStatus", status, excludeClientId: clientId, ct).ConfigureAwait(false);
                await _messenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(status.Boards), ct: ct).ConfigureAwait(false);
            }
        }
        finally
        {
            _mcuGate.Release();
        }
    }

    private async Task HandleMcuStopHilAsync(string clientId, JsonElement payload, string? reqId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<McuStopHilPayload>(payload);
        await _mcuGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await StopMcuHilUnlockedAsync().ConfigureAwait(false);
            LogInfo("MCU", $"MCU HIL session stopped ({req?.Reason ?? "requested"}).");
            var status = BuildMcuHilStatus();
            await SendReplyAsync(clientId, "mcu.hilStatus", status, reqId, ct).ConfigureAwait(false);
            if (_messenger is not null)
            {
                await _messenger.BroadcastAsync("mcu.hilStatus", status, excludeClientId: clientId, ct).ConfigureAwait(false);
                await _messenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(status.Boards), ct: ct).ConfigureAwait(false);
            }
        }
        finally
        {
            _mcuGate.Release();
        }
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
            var boardId = req.BoardId.Trim();
            var firmwarePath = (req.FirmwarePath ?? string.Empty).Trim();
            string? fault = null;

            lock (_stateGate)
            {
                if (!string.IsNullOrWhiteSpace(req.ProfileId))
                    _activeProfileId = req.ProfileId.Trim();
            }

            if (string.IsNullOrWhiteSpace(firmwarePath))
                fault = "Firmware path is empty.";
            else if (!SimFirmwareFormats.IsSupportedPath(firmwarePath))
                fault = $"Unsupported firmware format. Expected {SimFirmwareFormats.DisplayFilter}.";
            else if (!File.Exists(firmwarePath))
                fault = $"Firmware file not found: {firmwarePath}";

            if (fault is not null)
            {
                await StopMcuHilUnlockedAsync().ConfigureAwait(false);
                lock (_stateGate)
                {
                    _hilLastError = fault;
                    var existing = _mcuBoards.TryGetValue(boardId, out var cur)
                        ? cur
                        : new McuBoardTelemetryDto(boardId, boardId, "mcu", "", false, 0, req.Mips ?? 45, 0, false, 0, 0, 0, 0, null);
                    _mcuBoards[boardId] = existing with
                    {
                        FirmwarePath = firmwarePath,
                        Running = false,
                        SimSpeedRatio = 0.0,
                        Mips = req.Mips ?? existing.Mips,
                        FaultText = fault
                    };
                }
            }
            else
            {
                lock (_stateGate)
                    _boardOverrides[boardId] = new McuBoardOverride(firmwarePath, req.Mips);
                _ = await StartOrRestartMcuHilUnlockedAsync(boardId, ct).ConfigureAwait(false);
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

    private async Task<McuHilStatusDto> StartOrRestartMcuHilUnlockedAsync(string? targetBoardId, CancellationToken ct)
    {
        await StopMcuHilUnlockedAsync().ConfigureAwait(false);

        ArenaMapId mapId;
        string profileId;
        int robotId;
        double publishHz;
        Dictionary<string, McuBoardOverride> overridesCopy;
        HilPropSyncState propSync;
        RemoteRobotObstacle[] remoteObstacles;
        Vt13State lastVt13;

        lock (_stateGate)
        {
            mapId = _arenaMapId;
            profileId = _activeProfileId;
            robotId = _activeRobotId;
            publishHz = _hilPublishHz;
            overridesCopy = new Dictionary<string, McuBoardOverride>(_boardOverrides, StringComparer.OrdinalIgnoreCase);
            propSync = _lastPropSync;
            remoteObstacles = _lastRemoteObstacles;
            lastVt13 = _lastVt13;
            _hilLastError = null;
        }

        InitializeMcuBoardsFromCatalog(profileId);

        string? fault = null;
        if (string.IsNullOrWhiteSpace(_renodeDir))
        {
            fault = "Portable Renode runtime directory was not found.";
        }
        else
        {
            try
            {
                var descriptor = ResolveRobotDescriptor(profileId);
                var packageDir = descriptor.DirectoryPath;
                if (string.IsNullOrWhiteSpace(packageDir) || !Directory.Exists(packageDir))
                {
                    fault = $"Robot package directory missing for '{profileId}'.";
                }
                else if (!File.Exists(Path.Combine(packageDir, "ecu.json")))
                {
                    fault = $"ECU manifest (ecu.json) missing for '{profileId}'.";
                }
                else
                {
                    var ecu = new EcuPackage(packageDir);
                    foreach (var board in ecu.Boards)
                    {
                        var elf = overridesCopy.TryGetValue(board.BoardId, out var ov) && !string.IsNullOrWhiteSpace(ov.FirmwarePath)
                            ? ov.FirmwarePath!
                            : board.FactoryElf;
                        if (string.IsNullOrWhiteSpace(elf) || !File.Exists(elf))
                        {
                            fault = $"Firmware file not found for board '{board.BoardId}': {elf}";
                            break;
                        }
                        if (!SimFirmwareFormats.IsSupportedPath(elf))
                        {
                            fault = $"Unsupported firmware format for board '{board.BoardId}': {elf}";
                            break;
                        }
                        var replPath = Path.Combine(_renodeDir, board.Profile.Platform + ".repl");
                        if (!File.Exists(replPath))
                        {
                            fault = $"Renode platform description missing ({board.Profile.Platform}.repl) in '{_renodeDir}'.";
                            break;
                        }
                    }

                    if (fault is null)
                    {
                        var slot = Enum.IsDefined(typeof(RobotSlotId), robotId) && robotId > 0
                            ? (RobotSlotId)robotId
                            : RobotSlotId.Red3Infantry;
                        var cacheDir = Path.Combine(_paths.ConfigDir, "cache");
                        var world = MujocoArenaPhysicsWorld.LoadForHil(mapId, slot, descriptor, _assets, cacheDir);
                        try
                        {
                            world.SyncProps(in propSync);
                            if (remoteObstacles.Length > 0)
                                world.SyncRemotePoses(remoteObstacles);

                            var initialInputs = BuildMcuInputs(world);
                            var sim = new McuSimulation(
                                _paths,
                                packageDir,
                                descriptor,
                                world,
                                slot,
                                initialInputs,
                                line =>
                                {
                                    _renodeLogs.Append(line);
                                    _logger.Debug("RENODE", line);
                                },
                                previousShutdown: null,
                                renodeDir: _renodeDir,
                                boardOverrides: overridesCopy);

                            if (!lastVt13.Equals(default))
                                sim.SetRemote(lastVt13);

                            // Wait briefly for either fast boot success or early startup failure (bad ELF / Renode error).
                            var bootDeadline = Stopwatch.StartNew();
                            while (!sim.IsRunning && !sim.IsCompleted && bootDeadline.ElapsedMilliseconds < 4000 && !ct.IsCancellationRequested)
                                await Task.Delay(25, ct).ConfigureAwait(false);

                            if (sim.Failure is { } startupError)
                            {
                                fault = startupError.Message;
                                await sim.StopAsync().ConfigureAwait(false);
                                world.Dispose();
                            }
                            else
                            {
                                var pubCts = new CancellationTokenSource();
                                lock (_stateGate)
                                {
                                    _hilWorld = world;
                                    _mcuSimulation = sim;
                                    _hilPublishCts = pubCts;
                                    foreach (var b in ecu.Boards)
                                    {
                                        var elf = overridesCopy.TryGetValue(b.BoardId, out var ov) && !string.IsNullOrWhiteSpace(ov.FirmwarePath)
                                            ? ov.FirmwarePath!
                                            : b.FactoryElf;
                                        var mips = overridesCopy.TryGetValue(b.BoardId, out var ovM) && ovM.Mips is > 0
                                            ? ovM.Mips.Value
                                            : b.Mips;
                                        var cur = _mcuBoards.TryGetValue(b.BoardId, out var existing)
                                            ? existing
                                            : new McuBoardTelemetryDto(b.BoardId, b.BoardId, b.Profile.Model, elf, false, 0, mips, 0, false, 0, 0, 0, 0, null);
                                        _mcuBoards[b.BoardId] = cur with
                                        {
                                            FirmwarePath = elf,
                                            Mips = mips,
                                            Running = true,
                                            SimSpeedRatio = Math.Max(0.0, sim.Rate),
                                            GdbPort = string.Equals(_debugBoard, b.BoardId, StringComparison.OrdinalIgnoreCase) ? sim.DebugPort : 0,
                                            FaultText = null
                                        };
                                    }
                                    _hilPublishTask = Task.Run(() => RunHilPublishLoopAsync(world, sim, publishHz, pubCts.Token));
                                }
                                LogInfo("MCU", $"Single-robot MCU HIL started: arena={world.ArenaId}, profile={profileId}, slot={slot}, publishHz={publishHz:F0}, props={world.PropJointCount}");
                            }
                        }
                        catch
                        {
                            world.Dispose();
                            throw;
                        }
                    }
                }
            }
            catch (Exception ex)
            {
                fault = ex.Message;
                _renodeLogs.AppendFormatted("ERROR", "MCU-HIL", ex.Message);
                LogWarn("MCU", $"MCU HIL startup failed for {profileId}: {ex.Message}");
            }
        }

        if (fault is not null)
        {
            lock (_stateGate)
            {
                _hilLastError = fault;
                if (!string.IsNullOrWhiteSpace(targetBoardId) && _mcuBoards.TryGetValue(targetBoardId, out var target))
                {
                    _mcuBoards[targetBoardId] = target with { Running = false, SimSpeedRatio = 0.0, FaultText = fault };
                }
                else if (_mcuBoards.Count > 0)
                {
                    foreach (var key in _mcuBoards.Keys.ToArray())
                        _mcuBoards[key] = _mcuBoards[key] with { Running = false, SimSpeedRatio = 0.0, FaultText = fault };
                }
                else
                {
                    var key = string.IsNullOrWhiteSpace(targetBoardId) ? "board0" : targetBoardId;
                    _mcuBoards[key] = new McuBoardTelemetryDto(key, key, "mcu", "", false, 0, 45, 0, false, 0, 0, 0, 0, fault);
                }
            }
        }

        return BuildMcuHilStatus();
    }

    private async Task StopMcuHilUnlockedAsync()
    {
        CancellationTokenSource? pubCts;
        Task? pubTask;
        McuSimulation? sim;
        MujocoArenaPhysicsWorld? world;

        lock (_stateGate)
        {
            pubCts = _hilPublishCts;
            pubTask = _hilPublishTask;
            sim = _mcuSimulation;
            world = _hilWorld;
            _hilPublishCts = null;
            _hilPublishTask = null;
            _mcuSimulation = null;
            _hilWorld = null;
            foreach (var key in _mcuBoards.Keys.ToArray())
                _mcuBoards[key] = _mcuBoards[key] with { Running = false, SimSpeedRatio = 0.0, GdbConnected = false };
        }

        if (pubCts is not null)
        {
            try { pubCts.Cancel(); } catch { }
        }
        if (pubTask is not null)
        {
            try { await pubTask.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); } catch { }
        }
        pubCts?.Dispose();

        if (sim is not null)
        {
            try { await sim.StopAsync().ConfigureAwait(false); }
            catch (Exception ex) { LogWarn("MCU", $"Error stopping McuSimulation: {ex.Message}"); }
        }
        world?.Dispose();
    }

    private async Task RunHilPublishLoopAsync(MujocoArenaPhysicsWorld world, McuSimulation sim, double publishHz, CancellationToken ct)
    {
        var interval = TimeSpan.FromSeconds(1.0 / Math.Clamp(publishHz, 60.0, 120.0));
        using var timer = new PeriodicTimer(interval);
        int tick = 0;

        try
        {
            while (await timer.WaitForNextTickAsync(ct).ConfigureAwait(false))
            {
                if (sim.Failure is { } failure)
                {
                    LogWarn("MCU", $"MCU HIL terminated with fault: {failure.Message}");
                    _renodeLogs.AppendFormatted("ERROR", "MCU-HIL", failure.Message);
                    lock (_stateGate)
                    {
                        _hilLastError = failure.Message;
                        foreach (var key in _mcuBoards.Keys.ToArray())
                            _mcuBoards[key] = _mcuBoards[key] with { Running = false, SimSpeedRatio = 0.0, FaultText = failure.Message };
                    }
                    if (_messenger is not null)
                    {
                        var status = BuildMcuHilStatus();
                        await _messenger.BroadcastAsync("mcu.hilStatus", status, ct: ct).ConfigureAwait(false);
                        await _messenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(status.Boards), ct: ct).ConfigureAwait(false);
                    }
                    break;
                }

                if (sim.IsCompleted)
                    break;

                HilRobotPoseSnapshot pose;
                try { pose = world.CapturePoseSnapshot(); }
                catch (ObjectDisposedException) { break; }

                var snap = sim.Snapshot;
                var localScale = Math.Max(0.0, sim.Rate);
                var debugPort = sim.DebugPort;
                List<HilShotEventDto>? shots = null;
                while (sim.TryReadShot(out var shot))
                {
                    shots ??= [];
                    shots.Add(new HilShotEventDto(
                        new Vec3Dto(shot.Origin.X, shot.Origin.Y, shot.Origin.Z),
                        new Vec3Dto(shot.Velocity.X, shot.Velocity.Y, shot.Velocity.Z)));
                }

                IReadOnlyList<McuBoardTelemetryDto> boardsSnapshot;
                IReadOnlyList<McuMotorTelemetryDto>? motorsDto = null;
                lock (_stateGate)
                {
                    if (snap is not null)
                    {
                        var cmdHzByBoard = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
                        var fbHzByBoard = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
                        motorsDto = snap.Motors.Select(m =>
                        {
                            cmdHzByBoard[m.Binding.BoardId] = cmdHzByBoard.GetValueOrDefault(m.Binding.BoardId) + m.CommandHz;
                            fbHzByBoard[m.Binding.BoardId] = fbHzByBoard.GetValueOrDefault(m.Binding.BoardId) + m.FeedbackHz;
                            return new McuMotorTelemetryDto(
                                Name: m.Binding.Name,
                                BoardId: m.Binding.BoardId,
                                CanBus: m.Binding.CanBus,
                                Online: m.Online,
                                Powered: m.Powered,
                                AngleRad: m.Actual.AngleRad,
                                SpeedRadS: m.Actual.SpeedRadS,
                                TorqueNm: m.Actual.TorqueNm,
                                TargetTorqueNm: m.TargetTorqueNm,
                                CommandHz: m.CommandHz,
                                FeedbackHz: m.FeedbackHz);
                        }).ToArray();

                        foreach (var b in snap.Boards)
                        {
                            if (!_mcuBoards.TryGetValue(b.BoardId, out var existing)) continue;
                            _mcuBoards[b.BoardId] = existing with
                            {
                                Running = !b.Offline && sim.IsRunning,
                                SimSpeedRatio = localScale,
                                GdbPort = string.Equals(_debugBoard, b.BoardId, StringComparison.OrdinalIgnoreCase) ? debugPort : existing.GdbPort,
                                CanTxRateHz = Math.Round(cmdHzByBoard.GetValueOrDefault(b.BoardId), 1),
                                CanRxRateHz = Math.Round(fbHzByBoard.GetValueOrDefault(b.BoardId), 1),
                                FaultText = b.Offline ? "Board offline" : null
                            };
                        }
                    }
                    boardsSnapshot = _mcuBoards.Values.OrderBy(b => b.BoardId, StringComparer.Ordinal).ToArray();
                }

                if (_messenger is not null)
                {
                    var posePayload = new McuHilPosePayload(
                        Running: sim.IsRunning,
                        RobotId: pose.RobotId,
                        ProfileId: pose.ProfileId,
                        ArenaId: pose.ArenaId,
                        SimTimeSec: pose.SimTimeSec,
                        McuTimeUs: snap?.TimeUs ?? 0,
                        LocalRobotTimeScale: localScale,
                        Position: new Vec3Dto(pose.PositionMj.X, pose.PositionMj.Y, pose.PositionMj.Z),
                        Orientation: new QuatDto(pose.OrientationMj.X, pose.OrientationMj.Y, pose.OrientationMj.Z, pose.OrientationMj.W),
                        LinearVelocity: new Vec3Dto(pose.LinearVelocityMj.X, pose.LinearVelocityMj.Y, pose.LinearVelocityMj.Z),
                        AngularVelocity: new Vec3Dto(pose.AngularVelocityMj.X, pose.AngularVelocityMj.Y, pose.AngularVelocityMj.Z),
                        GimbalYawRad: pose.GimbalWorldYawRad,
                        GimbalPitchRad: pose.GimbalPitchRad,
                        Joints: pose.Joints,
                        IsGrounded: pose.IsGrounded,
                        PhysicsStepMs: pose.LastStepMs,
                        CpuLoadPct: sim.CpuLoadPct,
                        MemoryMb: sim.MemoryMb,
                        CircuitBreakerTrips: pose.CircuitBreakerTrips,
                        Boards: boardsSnapshot,
                        Motors: motorsDto,
                        Shots: shots);

                    await _messenger.BroadcastAsync("mcu.hilPose", posePayload, ct: ct).ConfigureAwait(false);
                    if (++tick % 6 == 0)
                        await _messenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(boardsSnapshot), ct: ct).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException) { }
    }

    private McuHilStatusDto BuildMcuHilStatus()
    {
        lock (_stateGate)
        {
            var boards = _mcuBoards.Values.OrderBy(b => b.BoardId, StringComparer.Ordinal).ToArray();
            return new McuHilStatusDto(
                Running: _mcuSimulation is { IsCompleted: false },
                ArenaId: ArenaMapMetadata.GetArenaIdString(_arenaMapId),
                ProfileId: _activeProfileId,
                RobotId: _activeRobotId,
                LocalRobotTimeScale: _mcuSimulation is { } sim ? Math.Max(0.0, sim.Rate) : 0.0,
                PublishHz: _hilPublishHz,
                RenodeAvailable: !string.IsNullOrEmpty(_renodeDir),
                PropJointCount: _hilWorld?.PropJointCount ?? 0,
                ActiveRemoteCount: _hilWorld?.ActiveRemoteCount ?? 0,
                Boards: boards,
                Error: _hilLastError);
        }
    }

    private McuInputs BuildMcuInputs(MujocoArenaPhysicsWorld? worldOverride = null)
    {
        MatchSnapshotDto matchDto;
        ArenaMapId mapId;
        int robotId;
        double voltage;
        double friction;
        string debugBoard;
        MujocoArenaPhysicsWorld? world;

        lock (_stateGate)
        {
            matchDto = _matchSnapshot;
            mapId = _arenaMapId;
            robotId = _activeRobotId;
            voltage = _hilSupplyVoltage;
            friction = _hilWheelFriction;
            debugBoard = _debugBoard;
            world = worldOverride ?? _hilWorld;
        }

        var slot = Enum.IsDefined(typeof(RobotSlotId), robotId) && robotId > 0
            ? (RobotSlotId)robotId
            : RobotSlotId.Red3Infantry;
        Vector3 posGltf = Vector3.Zero;
        float yawRad = 0f;
        if (world is not null)
        {
            try
            {
                var p = world.CapturePoseSnapshot();
                posGltf = new Vector3(p.PositionMj.X, p.PositionMj.Z, -p.PositionMj.Y);
                yawRad = p.ChassisYawRad;
            }
            catch (ObjectDisposedException) { }
        }

        var refereeState = MapMatchSnapshotToRefereeState(matchDto, mapId, slot, posGltf, yawRad);
        var powerLimitW = refereeState.PowerLimitW > 0 ? refereeState.PowerLimitW : 60;
        var powerProfile = new PowerControlProfile(
            Enabled: true,
            MaxPowerW: powerLimitW,
            SuperCapEnabled: true,
            WheelFriction: friction,
            TripEnabled: true,
            DrivePowered: refereeState.Ports.Chassis);

        return new McuInputs(
            Referee: refereeState,
            Power: powerProfile,
            Dispersion: new BallisticDispersion(0f, 0),
            Voltage: voltage,
            Friction: friction,
            WorldFrozen: false,
            DebugBoard: debugBoard,
            ResistanceMilliOhm: AppSettings.DefaultBatteryResistanceMilliOhm);
    }

    private void PushMcuInputsSnapshot()
    {
        McuSimulation? sim;
        lock (_stateGate) sim = _mcuSimulation;
        if (sim is not null && !sim.IsCompleted)
            sim.Update(BuildMcuInputs());
    }

    private static RefereeState MapMatchSnapshotToRefereeState(
        MatchSnapshotDto dto,
        ArenaMapId mapId,
        RobotSlotId slot,
        Vector3 posGltf,
        float yawRad)
    {
        var phase = dto.Stage switch
        {
            1 => MatchPhase.Preparation,
            2 => MatchPhase.SelfCheck,
            3 => MatchPhase.Countdown,
            4 => MatchPhase.Running,
            5 => MatchPhase.Finished,
            6 => MatchPhase.Paused,
            _ => MatchPhase.Waiting
        };
        var format = ArenaMapMetadata.GetLockedFormat(mapId);
        var units = new List<RobotMatchUnitState>(dto.Robots.Count);
        foreach (var r in dto.Robots)
        {
            var rSlot = Enum.IsDefined(typeof(RobotSlotId), r.RobotId) ? (RobotSlotId)r.RobotId : slot;
            units.Add(new RobotMatchUnitState(
                Slot: rSlot,
                Hp: r.Hp,
                MaxHp: Math.Max(1, r.MaxHp),
                YellowCards: r.YellowCards,
                IsRedCardEjected: r.IsRedCardEjected,
                IsOnline: r.IsOnline,
                Level: Math.Max(1, r.Level),
                HasEverJoined: true,
                ChassisCutSeconds: r.ChassisCutSeconds)
            {
                Heat = r.CurrentHeat,
                HeatLimit = r.HeatLimit,
                CoolingPerSecond = r.CoolingRate,
                AllowedAmmo = r.AmmoRemaining,
                ReserveAmmo = r.AmmoReserve,
                ChassisPowerWatts = r.ChassisPowerLimitWatts > 0 ? r.ChassisPowerLimitWatts : r.ChassisPowerWatts,
                IsFireLocked = r.FireLockRemainingSeconds > 0,
                IsHeatLocked = r.IsHeatLocked,
                IsLoggedOut = !r.IsOnline || r.IsDisabled,
                RfidMask = r.RfidMask1 | ((ulong)r.RfidMask2 << 32)
            });
        }

        var match = new MatchStateSnapshot(
            Phase: phase,
            RemainingSeconds: dto.PhaseRemainingSeconds,
            TotalSeconds: ArenaMapMetadata.GetDefaultDurationSeconds(format),
            RedScore: dto.RedScore,
            BlueScore: dto.BlueScore,
            Sequence: dto.Sequence,
            CurrentRound: Math.Max(1, dto.CurrentRound),
            TotalRounds: Math.Max(1, dto.TotalRounds),
            ResetSequence: dto.ResetSequence)
        {
            Format = format,
            MatchElapsedSeconds = dto.ElapsedSeconds,
            Robots = units,
            Red = new RefereeTeamSnapshot(RefereeTeam.Red, dto.RedGold, dto.RedControl, dto.RedBaseHp, dto.RedOutpostHp, 0, 0, 0, null, null),
            Blue = new RefereeTeamSnapshot(RefereeTeam.Blue, dto.BlueGold, dto.BlueControl, dto.BlueBaseHp, dto.BlueOutpostHp, 0, 0, 0, null, null)
        };

        return RefereeState.From(match, slot, posGltf, yawRad);
    }

    private async Task HandleMcuResetBoardAsync(string clientId, JsonElement payload, string? reqId, CancellationToken ct)
    {
        var req = DeserializeOrDefault<McuResetBoardPayload>(payload);
        if (req is null || string.IsNullOrWhiteSpace(req.BoardId)) return;

        await _mcuGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            McuSimulation? sim;
            lock (_stateGate) sim = _mcuSimulation;
            if (sim is not null && !sim.IsCompleted)
            {
                var action = Enum.TryParse<BoardAction>(req.Action, ignoreCase: true, out var parsed)
                    ? parsed
                    : BoardAction.Restart;
                try
                {
                    await sim.ResetBoardAsync(req.BoardId, action).ConfigureAwait(false);
                    LogInfo("MCU", $"Board '{req.BoardId}' reset ({action}).");
                }
                catch (Exception ex)
                {
                    LogWarn("MCU", $"Board '{req.BoardId}' reset failed: {ex.Message}");
                }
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
            McuSimulation? sim;
            lock (_stateGate)
            {
                _debugBoard = req.Enabled ? targetBoard : string.Empty;
                sim = _mcuSimulation;
            }

            if (req.Enabled)
            {
                gdbPort = req.GdbPort is > 0 and <= 65535 ? req.GdbPort.Value : 3333;
                if (sim is not null && !sim.IsCompleted)
                {
                    try
                    {
                        sim.Update(BuildMcuInputs());
                        var sw = Stopwatch.StartNew();
                        while (sim.DebugPort <= 0 && sw.ElapsedMilliseconds < 1500 && !sim.IsCompleted && !ct.IsCancellationRequested)
                            await Task.Delay(25, ct).ConfigureAwait(false);
                        if (sim.DebugPort > 0)
                            gdbPort = sim.DebugPort;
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
                if (sim is not null && !sim.IsCompleted)
                    sim.Update(BuildMcuInputs());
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
        McuSimulation? sim;
        lock (_stateGate)
        {
            _lastVt13 = vt13;
            sim = _mcuSimulation;
        }
        sim?.SetRemote(vt13);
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
            bool mid360Enabled;
            string mid360TargetHost;
            int mid360TargetPort;
            string activeProfileId;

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
                    _mid360UdpEnabled = req.Mid360UdpEnabled.Value;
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
                mid360Enabled = _mid360UdpEnabled;
                mid360TargetHost = _mid360TargetHost;
                mid360TargetPort = _mid360TargetPort;
                activeProfileId = _activeProfileId;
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

            ConfigureMid360BridgeUnlocked(mid360Enabled, mid360TargetHost, mid360TargetPort, activeProfileId);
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

    private void ConfigureMid360BridgeUnlocked(bool enabled, string targetHost, int targetPort, string profileId)
    {
        if (!enabled)
        {
            Mid360Bridge? toDispose;
            lock (_stateGate)
            {
                toDispose = _mid360Bridge;
                _mid360Bridge = null;
                _mid360Feed = null;
                _mid360ActiveTargetHost = string.Empty;
                _mid360ActiveTargetPort = 0;
            }
            if (toDispose is not null)
            {
                toDispose.Dispose();
                LogInfo("MID360", "MID-360 UDP bridge stopped.");
            }
            return;
        }

        lock (_stateGate)
        {
            if (_mid360Bridge is not null
                && string.Equals(_mid360ActiveTargetHost, targetHost, StringComparison.Ordinal)
                && _mid360ActiveTargetPort == targetPort)
            {
                return;
            }
        }

        Mid360Bridge? previous;
        lock (_stateGate)
        {
            previous = _mid360Bridge;
            _mid360Bridge = null;
            _mid360Feed = null;
        }
        previous?.Dispose();

        try
        {
            var targetIp = IPAddress.TryParse(targetHost, out var parsed) && parsed.AddressFamily == AddressFamily.InterNetwork
                ? parsed
                : IPAddress.Loopback;
            if (_options.LoopbackOnly && !IPAddress.IsLoopback(targetIp))
                targetIp = IPAddress.Loopback;

            var localIp = ResolveLocalIpv4ForTarget(targetIp, _options.LoopbackOnly);
            IReadOnlyList<RobotMount>? mounts = null;
            try
            {
                var desc = ResolveRobotDescriptor(profileId);
                if (desc.Lidars.Count > 0) mounts = desc.Lidars;
            }
            catch { }

            var feed = new Mid360Feed(mounts);
            var bridge = new Mid360Bridge(
                feed,
                feed.Sensors.Count,
                targetIp,
                localIp,
                ephemeral: _options.LoopbackOnly,
                log: msg => LogWarn("MID360", msg),
                basePortOffset: _sensorSettings.LidarPortOffset,
                targetPointPort: targetPort,
                ownsSource: true);

            lock (_stateGate)
            {
                _mid360Feed = feed;
                _mid360Bridge = bridge;
                _mid360ActiveTargetHost = targetHost;
                _mid360ActiveTargetPort = targetPort;
            }

            LogInfo("MID360", $"MID-360 UDP bridge started: local={bridge.PrimarySourceAddress}:{bridge.PointPort} -> {targetIp}:{targetPort} (mounts={feed.Sensors.Count})");
        }
        catch (Exception ex)
        {
            lock (_stateGate) _sensorsLastError = ex.Message;
            LogWarn("MID360", $"MID-360 UDP bridge start failed: {ex.Message}");
        }
    }

    private static IPAddress ResolveLocalIpv4ForTarget(IPAddress target, bool loopbackOnly)
    {
        if (loopbackOnly || IPAddress.IsLoopback(target))
            return IPAddress.Loopback;
        try
        {
            using var probe = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
            probe.Connect(target, 56301);
            if (probe.LocalEndPoint is IPEndPoint ep && ep.Address.AddressFamily == AddressFamily.InterNetwork && !ep.Address.Equals(IPAddress.Any))
                return ep.Address;
        }
        catch { }
        return IPAddress.Loopback;
    }

    private MatchSnapshotDto BuildMatchSnapshot()
    {
        lock (_stateGate)
            return _matchSnapshot;
    }

    private static MatchSnapshotDto CreateDefaultMatchSnapshot(
        ArenaMapId arenaMapId,
        string activeProfileId,
        int activeRobotId,
        long sequence,
        long resetSequence)
    {
        var arenaId = ArenaMapMetadata.GetArenaIdString(arenaMapId);
        var isRed = activeRobotId < 100;
        var activeSlot = (RobotSlotId)activeRobotId;
        var maxHp = RobotRoster2027.GetDefaultMaxHpForMap(arenaMapId, activeSlot);
        if (maxHp <= 0) maxHp = 200;

        var robot = new MatchRobotSnapshotDto(
            RobotId: activeRobotId,
            Team: isRed ? "red" : "blue",
            ProfileId: activeProfileId,
            Hp: maxHp,
            MaxHp: maxHp,
            Level: 1,
            Experience: 0,
            AmmoRemaining: 0,
            AmmoReserve: 0,
            CurrentHeat: 0,
            HeatLimit: 100,
            CoolingRate: 20,
            ChassisPowerWatts: 60,
            ChassisPowerLimitWatts: 60,
            SuperCapEnergyRatio: 1.0,
            ChassisCutSeconds: 0,
            OverpowerRemainingSeconds: 0,
            RespawnRemainingSeconds: 0,
            RespawnTotalSeconds: 0,
            InvulnerableSeconds: 0,
            WeaknessRemainingSeconds: 0,
            FireLockRemainingSeconds: 0,
            IsAlive: true,
            IsOnline: true,
            IsDisabled: false,
            IsHeatLocked: false,
            IsRedCardEjected: false,
            YellowCards: 0,
            InSupplyZone: false,
            DamageDealt: 0,
            Kills: 0,
            RfidMask1: 0,
            RfidMask2: 0,
            Buffs: []);

        var (baseHp, outpostHp) = arenaMapId switch
        {
            ArenaMapId.Arena7v7 => (10000, 1000),
            ArenaMapId.Arena3v3 => (0, 0),
            _ => (0, 0)
        };

        return new MatchSnapshotDto(
            Sequence: sequence,
            ResetSequence: resetSequence,
            ArenaId: arenaId,
            Stage: 0,
            PhaseRemainingSeconds: 0,
            ElapsedSeconds: 0,
            RedGold: 200,
            BlueGold: 200,
            RedBaseHp: baseHp,
            BlueBaseHp: baseHp,
            RedOutpostHp: outpostHp,
            BlueOutpostHp: outpostHp,
            RedScore: 0,
            BlueScore: 0,
            RedControl: 0,
            BlueControl: 0,
            WinnerTeam: 0,
            WinReasonCode: 0,
            CurrentRound: 1,
            TotalRounds: 1,
            Robots: [robot],
            Territories: [],
            Rune: new MatchRuneSnapshotDto(0, 1, 0, 0, 0, 0, 0, 0, false, true),
            CustomUiGraphics: [],
            MuzzleSpeedMps: 25.0);
    }

    private RobotPackageDescriptor ResolveRobotDescriptor(string profileId)
    {
        try
        {
            return RobotVehicleCatalog.For(_assets).Get(profileId).Descriptor;
        }
        catch
        {
            return HilRobotManifestLoader.LoadFromAssets(_assets, profileId);
        }
    }

    private void InitializeMcuBoardsFromCatalog(string profileId)
    {
        lock (_stateGate)
        {
            _mcuBoards.Clear();
            try
            {
                var desc = ResolveRobotDescriptor(profileId);
                var packageDir = desc.DirectoryPath;
                if (!string.IsNullOrWhiteSpace(packageDir) && File.Exists(Path.Combine(packageDir, "ecu.json")))
                {
                    var ecu = new EcuPackage(packageDir);
                    foreach (var board in ecu.Boards)
                    {
                        var spec = desc.Boards.FirstOrDefault(s => string.Equals(s.Id, board.BoardId, StringComparison.OrdinalIgnoreCase));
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
        if (!string.IsNullOrWhiteSpace(explicitRenodeDir))
            return File.Exists(Path.Combine(explicitRenodeDir, exe)) ? Path.GetFullPath(explicitRenodeDir) : null;

        var candidates = new List<string>
        {
            Path.Combine(appRoot, "runtime", "renode")
        };
        if (!string.IsNullOrWhiteSpace(repoRoot))
        {
            candidates.Add(Path.Combine(repoRoot, "build", platform, "out", "runtime", "renode"));
            var parent = Directory.GetParent(repoRoot)?.FullName;
            if (!string.IsNullOrWhiteSpace(parent))
                candidates.Add(Path.Combine(parent, "SimMaster", "build", platform, "out", "runtime", "renode"));
            candidates.Add(Path.Combine(repoRoot, "tools", platform, "renode"));
            if (!string.IsNullOrWhiteSpace(parent))
                candidates.Add(Path.Combine(parent, "SimMaster", "tools", platform, "renode"));
        }

        string? fallbackBare = null;
        foreach (var dir in candidates)
        {
            if (string.IsNullOrWhiteSpace(dir) || !File.Exists(Path.Combine(dir, exe))) continue;
            var full = Path.GetFullPath(dir);
            if (File.Exists(Path.Combine(full, "f407.repl")))
                return full;
            fallbackBare ??= full;
        }
        return fallbackBare;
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

        Mid360Bridge? mid360;
        lock (_stateGate)
        {
            mid360 = _mid360Bridge;
            _mid360Bridge = null;
            _mid360Feed = null;
        }
        mid360?.Dispose();

        _lanDiscovery.Dispose();
        StopOpenOcdUnlocked();
        await StopMcuHilUnlockedAsync().ConfigureAwait(false);
        _logger.Dispose();
        _sensorGate.Dispose();
        _mcuGate.Dispose();
    }
}
