using System.Diagnostics;
using System.Text.Json;
using SimMaster.Engine.Protocol;

namespace SimMaster.Engine.Services;

public readonly record struct ClientIdBindResult(
    bool Accepted,
    bool ReplacedClosedConnection = false,
    bool SupersededPreviousConnection = false);

/// <summary>
/// Routes canonical WebSocket JSON envelopes and enforces single active controller lease guards.
/// Synchronized with web/src/contracts/LocalEngineProtocol.ts via LocalEngineProtocolParityTests.
/// </summary>
public sealed class EngineEnvelopeRouter
{
    public static readonly IReadOnlySet<string> CanonicalClientMessageTypes = new HashSet<string>(StringComparer.Ordinal)
    {
        "engine.hello",
        "engine.ping",
        "control.takeover",
        "sim.input",
        "sim.startArena",
        "sim.playerAction",
        "sim.refereeCommand",
        "sim.refereeSync",
        "sim.propSync",
        "sim.remotePoses",
        "mcu.startHil",
        "mcu.stopHil",
        "mcu.updateConfig",
        "mcu.loadFirmware",
        "mcu.resetBoard",
        "mcu.openOcdToggle",
        "mcu.vt13",
        "mcu.triggerHit",
        "mcu.clearCustomUi",
        "sensors.configure",
        "sensors.wslList",
        "lan.discover",
        "lan.hostRoom",
        "lan.stopHost",
        "net.relayFrame",
        "render.simRenderConfigure",
        "lan.webServerToggle",
        "logs.bundleRequest"
    };

    public static readonly IReadOnlySet<string> CanonicalServerMessageTypes = new HashSet<string>(StringComparer.Ordinal)
    {
        "engine.welcome",
        "engine.pong",
        "engine.error",
        "engine.statePush",
        "control.leaseChanged",
        "control.rejected",
        "mcu.hilStatus",
        "mcu.hilPose",
        "mcu.telemetry",
        "sensors.status",
        "sensors.wslList",
        "lan.rooms",
        "lan.webServerStatus",
        "net.relayFrame",
        "render.simRenderStatus",
        "logs.bundleResponse"
    };

    private readonly EngineSessionHost _host;
    private readonly ControlLeaseManager _lease;
    private readonly McuHilSessionCoordinator _mcu;
    private readonly SensorsBridgeCoordinator _sensors;
    private readonly Stopwatch _uptime;

    internal EngineEnvelopeRouter(
        EngineSessionHost host,
        ControlLeaseManager lease,
        McuHilSessionCoordinator mcu,
        SensorsBridgeCoordinator sensors,
        Stopwatch uptime)
    {
        _host = host;
        _lease = lease;
        _mcu = mcu;
        _sensors = sensors;
        _uptime = uptime;

        _host.SimRender.RayFallback += OnSimRenderRayFallback;
    }

    private void OnSimRenderRayFallback(SimRenderRayFallbackEvent fallback)
    {
        if (_host.Messenger is not { } messenger)
            return;

        var status = _host.SimRender.GetStatus();
        var enrichedStatus = new
        {
            status.Available,
            status.Running,
            status.ShmName,
            status.Width,
            status.Height,
            status.BackendName,
            status.ActiveGpu,
            Event = "render.rayFallback",
            RayFallback = new
            {
                fallback.Reason,
                fallback.HwRtCapable,
                fallback.RayTracing
            }
        };
        _ = messenger.BroadcastAsync("render.simRenderStatus", enrichedStatus);
    }

    public async Task RouteTextEnvelopeAsync(
        string connectionClientId,
        string connectionOwnerToken,
        Func<string, string, ClientIdBindResult> tryBindClientId,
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
            await _host.SendReplyAsync(connectionClientId, "engine.error",
                new EngineErrorPayload("INVALID_JSON", ex.Message), null, ct).ConfigureAwait(false);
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
                    await HandleHelloAsync(connectionClientId, connectionOwnerToken, tryBindClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "engine.ping":
                    await _host.SendReplyAsync(connectionClientId, "engine.pong",
                        new EnginePongPayload(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), _uptime.ElapsedMilliseconds),
                        reqId, ct).ConfigureAwait(false);
                    break;

                case "control.takeover":
                    await HandleTakeoverAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "sim.input":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    _host.HandleSimInput(DeserializeOrDefault<EngineSimInputPayload>(envelope.Payload));
                    break;

                case "sim.startArena":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    var startArenaReq = DeserializeOrDefault<SimStartArenaPayload>(envelope.Payload);
                    await _host.HandleStartArenaAsync(startArenaReq, reqId, connectionClientId, ct).ConfigureAwait(false);
                    if (startArenaReq is not null)
                        await _host.SimRender.NotifyArenaChangedAsync(startArenaReq.ArenaId, startArenaReq.VenueId, ct).ConfigureAwait(false);
                    break;

                case "sim.playerAction":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _host.HandlePlayerActionAsync(DeserializeOrDefault<SimPlayerActionPayload>(envelope.Payload), ct).ConfigureAwait(false);
                    break;

                case "sim.refereeCommand":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _host.HandleRefereeCommandAsync(DeserializeOrDefault<SimRefereeCommandPayload>(envelope.Payload), ct).ConfigureAwait(false);
                    break;

                case "sim.refereeSync":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _host.HandleRefereeSyncAsync(connectionClientId, DeserializeOrDefault<MatchSnapshotDto>(envelope.Payload), ct).ConfigureAwait(false);
                    break;

                case "sim.propSync":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    var propSyncReq = DeserializeOrDefault<SimPropSyncPayload>(envelope.Payload);
                    _mcu.HandlePropSync(propSyncReq);
                    await _host.SimRender.NotifyPropSyncAsync(propSyncReq, ct).ConfigureAwait(false);
                    break;

                case "sim.remotePoses":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    _mcu.HandleRemotePoses(DeserializeOrDefault<SimRemotePosesPayload>(envelope.Payload));
                    break;

                case "mcu.startHil":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _mcu.HandleStartHilAsync(connectionClientId, DeserializeOrDefault<McuStartHilPayload>(envelope.Payload), reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.stopHil":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _mcu.HandleStopHilAsync(connectionClientId, DeserializeOrDefault<McuStopHilPayload>(envelope.Payload), reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.updateConfig":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    _mcu.HandleUpdateConfig(DeserializeOrDefault<McuUpdateConfigPayload>(envelope.Payload));
                    if (!string.IsNullOrEmpty(reqId))
                        await _host.SendReplyAsync(connectionClientId, "mcu.hilStatus", _mcu.GetStatusSnapshot(), reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.loadFirmware":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _mcu.HandleLoadFirmwareAsync(connectionClientId, DeserializeOrDefault<McuLoadFirmwarePayload>(envelope.Payload), reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.resetBoard":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _mcu.HandleResetBoardAsync(connectionClientId, DeserializeOrDefault<McuResetBoardPayload>(envelope.Payload), reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.openOcdToggle":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _mcu.HandleOpenOcdToggleAsync(connectionClientId, DeserializeOrDefault<McuOpenOcdTogglePayload>(envelope.Payload), reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.vt13":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    _mcu.HandleVt13(DeserializeOrDefault<McuVt13Payload>(envelope.Payload));
                    break;

                case "mcu.triggerHit":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    _mcu.HandleTriggerHit(DeserializeOrDefault<McuTriggerHitPayload>(envelope.Payload));
                    break;

                case "mcu.clearCustomUi":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    _mcu.HandleClearCustomUi();
                    break;

                case "sensors.configure":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _sensors.HandleConfigureAsync(connectionClientId, DeserializeOrDefault<SensorsConfigurePayload>(envelope.Payload), _host.ActiveProfileId, reqId, _host.Messenger, ct).ConfigureAwait(false);
                    break;

                case "sensors.wslList":
                    await _sensors.HandleWslListAsync(connectionClientId, reqId, _host.Messenger, ct).ConfigureAwait(false);
                    break;

                case "lan.discover":
                    await _host.HandleLanDiscoverAsync(connectionClientId, DeserializeOrDefault<LanDiscoverRequestPayload>(envelope.Payload), reqId, ct).ConfigureAwait(false);
                    break;

                case "lan.hostRoom":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    _host.HandleLanHostRoom(DeserializeOrDefault<LanHostRoomPayload>(envelope.Payload));
                    break;

                case "lan.stopHost":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    _host.HandleLanStopHost();
                    break;

                case "net.relayFrame":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _host.HandleNetRelayFrameAsync(connectionClientId, DeserializeOrDefault<EngineNetRelayPayload>(envelope.Payload), ct).ConfigureAwait(false);
                    break;

                case "render.simRenderConfigure":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await RouteSimRenderMessageAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "lan.webServerToggle":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _host.HandleLanWebServerToggleAsync(connectionClientId, DeserializeOrDefault<LanWebServerTogglePayload>(envelope.Payload), reqId, ct).ConfigureAwait(false);
                    break;

                case "logs.bundleRequest":
                    await _host.HandleLogsBundleRequestAsync(connectionClientId, reqId, ct).ConfigureAwait(false);
                    break;

                default:
                    await _host.SendReplyAsync(connectionClientId, "engine.error",
                        new EngineErrorPayload("UNKNOWN_MESSAGE_TYPE", $"Unsupported message type '{type}'.", type),
                        reqId, ct).ConfigureAwait(false);
                    break;
            }
        }
        catch (Exception ex)
        {
            _host.LogError("WS", $"Error handling '{type}' from {connectionClientId}: {ex.Message}", ex);
            await _host.SendReplyAsync(connectionClientId, "engine.error",
                new EngineErrorPayload("HANDLER_ERROR", ex.Message, type),
                reqId, ct).ConfigureAwait(false);
        }
    }

    private async Task HandleHelloAsync(
        string currentClientId,
        string connectionOwnerToken,
        Func<string, string, ClientIdBindResult> tryBindClientId,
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
        var bindResult = tryBindClientId(resolvedId, kind);
        if (!bindResult.Accepted
            || !_lease.TryRegisterClient(
                resolvedId,
                kind,
                hello.ClientLabel,
                connectionOwnerToken,
                out var reg,
                replaceExistingOwner: bindResult.ReplacedClosedConnection || bindResult.SupersededPreviousConnection))
        {
            _host.LogWarn("WS", $"Rejected colliding clientId '{resolvedId}' from connection '{currentClientId}': already bound to another active connection.");
            await _host.SendReplyAsync(
                currentClientId,
                "engine.error",
                new EngineErrorPayload(
                    "CLIENT_ID_CONFLICT",
                    $"ClientId '{resolvedId}' is already bound to another active connection. Use a unique clientId and send control.takeover to acquire control.",
                    "engine.hello"),
                reqId,
                ct).ConfigureAwait(false);
            return;
        }

        if (bindResult.SupersededPreviousConnection)
        {
            _host.LogInfo("WS", $"Superseded stale loopback desktop connection for clientId '{resolvedId}'.");
        }

        _host.LogInfo("WS", $"Client hello: id={resolvedId}, kind={kind}, label={hello.ClientLabel}, active={reg.ActiveControllerClientId}, epoch={reg.LeaseEpoch}, total={reg.ConnectedClientsCount}");

        await _host.SendReplyAsync(resolvedId, "engine.welcome", _host.BuildWelcomePayload(resolvedId, kind), reqId, ct).ConfigureAwait(false);
        await _host.SendReplyAsync(resolvedId, "engine.statePush", _host.BuildFullStateSnapshot(), null, ct).ConfigureAwait(false);

        if (reg.LeaseChanged && _host.Messenger is { } messenger)
        {
            await messenger.BroadcastPersonalizedAsync(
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
            targetId = senderClientId;

        var result = _lease.Takeover(targetId, req?.Reason);
        if (!result.Succeeded)
        {
            await _host.SendReplyAsync(senderClientId, "engine.error",
                new EngineErrorPayload("TAKEOVER_FAILED", result.Error ?? "Takeover rejected.", "control.takeover"),
                reqId, ct).ConfigureAwait(false);
            return;
        }

        _host.LogInfo("LEASE", $"Seamless controller takeover: {result.PreviousControllerClientId ?? "none"} -> {result.ActiveControllerClientId} (epoch={result.LeaseEpoch}, reason={req?.Reason ?? "user-requested"})");

        if (_host.Messenger is { } messenger)
        {
            await messenger.BroadcastPersonalizedAsync(
                "control.leaseChanged",
                cid => _lease.GetStateForClient(cid),
                ct).ConfigureAwait(false);

            await messenger.SendToClientAsync(
                targetId,
                "engine.statePush",
                _host.BuildFullStateSnapshot(),
                reqId,
                ct).ConfigureAwait(false);
        }
    }

    private async Task<bool> EnsureActiveControllerAsync(string clientId, string requestType, string? reqId, CancellationToken ct)
    {
        if (_lease.IsActiveController(clientId))
            return true;

        var lease = _lease.GetStateForClient(clientId);
        await _host.SendReplyAsync(clientId, "control.rejected",
            new ControlRejectedPayload(
                RequestType: requestType,
                Reason: "Client is in read-only follower mode. Send control.takeover to acquire control.",
                ActiveControllerClientId: lease.ActiveControllerClientId,
                LeaseEpoch: lease.LeaseEpoch),
            reqId, ct).ConfigureAwait(false);
        return false;
    }

    private async Task RouteSimRenderMessageAsync(
        string clientId,
        JsonElement payload,
        string? reqId,
        CancellationToken ct)
    {
        if (payload.ValueKind != JsonValueKind.Object)
            return;

        // Live scene frame sync carried on the canonical `render.simRenderConfigure` envelope.
        if (payload.TryGetProperty("frame", out var frameEl) && frameEl.ValueKind == JsonValueKind.Object)
        {
            _host.SimRender.QueueFrameState(frameEl);
            if (!string.IsNullOrEmpty(reqId))
            {
                await _host.SendReplyAsync(clientId, "render.simRenderStatus", _host.SimRender.GetStatus(), reqId, ct).ConfigureAwait(false);
            }
            return;
        }
        if (payload.TryGetProperty("mainCamera", out var camEl) && camEl.ValueKind == JsonValueKind.Object
            && !payload.TryGetProperty("enabled", out _))
        {
            _host.SimRender.QueueFrameState(payload);
            if (!string.IsNullOrEmpty(reqId))
            {
                await _host.SendReplyAsync(clientId, "render.simRenderStatus", _host.SimRender.GetStatus(), reqId, ct).ConfigureAwait(false);
            }
            return;
        }

        var ctx = _host.GetSessionContext();
        var fallbackArenaId = SimMaster.Core.ArenaMapMetadata.GetArenaIdString(ctx.ArenaMapId);
        var requestedEnabled = payload.TryGetProperty("enabled", out var enEl) && enEl.ValueKind == JsonValueKind.True;
        var status = await _host.SimRender.ConfigureFromJsonAsync(payload, fallbackArenaId, ct).ConfigureAwait(false);
        if (requestedEnabled && !status.Running && !string.IsNullOrEmpty(reqId) && !string.IsNullOrWhiteSpace(_host.SimRender.LastError))
        {
            await _host.SendReplyAsync(
                clientId,
                "engine.error",
                new EngineErrorPayload("SIMRENDER_START_FAILED", _host.SimRender.LastError!, "render.simRenderConfigure"),
                reqId,
                ct).ConfigureAwait(false);
            return;
        }
        await _host.SendReplyAsync(clientId, "render.simRenderStatus", status, reqId, ct).ConfigureAwait(false);
    }

    private static T? DeserializeOrDefault<T>(JsonElement element)
    {
        if (element.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null)
            return default;
        return element.Deserialize<T>(EngineJson.Options);
    }
}
