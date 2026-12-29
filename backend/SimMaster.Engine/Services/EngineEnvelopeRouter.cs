using System.Diagnostics;
using System.Text.Json;
using SimMaster.Engine.Protocol;

namespace SimMaster.Engine.Services;

public readonly record struct ClientIdBindResult(
    bool Accepted,
    bool ReplacedClosedConnection = false,
    bool SupersededPreviousConnection = false,
    bool AuthFailed = false);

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
        "sim.startArena",
        "sim.playerAction",
        "sim.refereeCommand",
        "sim.refereeSync",
        "sim.propSync",
        "sim.remotePoses",
        "mcu.startHil",
        "mcu.stopHil",
        "mcu.updateConfig",
        "mcu.scopeSubscribe",
        "mcu.loadFirmware",
        "mcu.resetBoard",
        "mcu.setGdb",
        "mcu.openOcdToggle",
        "mcu.vt13",
        "mcu.triggerHit",
        "mcu.clearCustomUi",
        "sensors.mid360Frame",
        "sensors.configure",
        "sensors.wslList",
        "render.configure",
        "logs.bundleRequest",
        "logs.setPolicy"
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
        "render.status",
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

        _host.Render.RayFallback += OnRenderRayFallback;
    }

    private void OnRenderRayFallback(RenderRayFallbackEvent fallback)
    {
        if (_host.Messenger is not { } messenger)
            return;

        var status = _host.Render.GetStatus();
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
        _ = messenger.BroadcastAsync("render.status", enrichedStatus);
    }

    public async Task RouteTextEnvelopeAsync(
        string connectionClientId,
        string connectionOwnerToken,
        Func<string, string, string?, ClientIdBindResult> tryBindClientId,
        ReadOnlyMemory<byte> utf8Json,
        CancellationToken ct = default)
    {
        IncomingEngineEnvelope? envelope;
        try
        {
            envelope = JsonSerializer.Deserialize<IncomingEngineEnvelope>(utf8Json.Span, EngineJson.Options);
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
        if (type is not ("engine.hello" or "engine.ping") && !_lease.OwnsConnection(connectionClientId, connectionOwnerToken))
        {
            if (type == "mcu.scopeSubscribe") return; // one-way, no subscription before hello
            await _host.SendReplyAsync(connectionClientId, "control.rejected",
                new ControlRejectedPayload(type, "Engine handshake required.", null, 0), reqId, ct);
            return;
        }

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

                case "sim.startArena":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    var startArenaReq = DeserializeOrDefault<SimStartArenaPayload>(envelope.Payload);
                    await _host.HandleStartArenaAsync(startArenaReq, reqId, connectionClientId, ct).ConfigureAwait(false);
                    if (startArenaReq is not null)
                        await _host.Render.NotifyArenaChangedAsync(startArenaReq.ArenaId, startArenaReq.VenueId, ct).ConfigureAwait(false);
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
                    // This throttled subset is only for HIL collisions. Rendering consumes frame.props.
                    _mcu.HandlePropSync(DeserializeOrDefault<SimPropSyncPayload>(envelope.Payload));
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

                case "mcu.scopeSubscribe":
                    if (DeserializeOrDefault<McuScopeSubscribePayload>(envelope.Payload) is { } subscription)
                        _lease.SetMcuScopeSubscription(connectionClientId, connectionOwnerToken, subscription.Enabled);
                    break;

                case "mcu.loadFirmware":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _mcu.HandleLoadFirmwareAsync(connectionClientId, DeserializeOrDefault<McuLoadFirmwarePayload>(envelope.Payload), reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.resetBoard":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _mcu.HandleResetBoardAsync(connectionClientId, DeserializeOrDefault<McuResetBoardPayload>(envelope.Payload), reqId, ct).ConfigureAwait(false);
                    break;

                case "mcu.setGdb":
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

                case "sensors.mid360Frame":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    _host.HandleMid360TextEnvelope(envelope);
                    break;

                case "sensors.configure":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _sensors.HandleConfigureAsync(connectionClientId, DeserializeOrDefault<SensorsConfigurePayload>(envelope.Payload), _host.ActiveProfileId, reqId, _host.Messenger, ct).ConfigureAwait(false);
                    break;

                case "sensors.wslList":
                    await _sensors.HandleWslListAsync(connectionClientId, reqId, _host.Messenger, ct).ConfigureAwait(false);
                    break;

                case "render.configure":
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await RouteRenderMessageAsync(connectionClientId, envelope.Payload, reqId, ct).ConfigureAwait(false);
                    break;

                case "logs.bundleRequest":
                    if (_host.Messenger?.IsLocalClient(connectionClientId) != true)
                    {
                        await _host.SendReplyAsync(connectionClientId, "engine.error",
                            new EngineErrorPayload("FORBIDDEN", "Local diagnostics only."), reqId, ct);
                        return;
                    }
                    await _host.HandleLogsBundleRequestAsync(connectionClientId, reqId, ct).ConfigureAwait(false);
                    break;

                case "logs.setPolicy":
                    if (_host.Messenger?.IsLocalClient(connectionClientId) != true)
                    {
                        await _host.SendReplyAsync(connectionClientId, "engine.error",
                            new EngineErrorPayload("FORBIDDEN", "Local diagnostics only."), reqId, ct);
                        return;
                    }
                    if (!await EnsureActiveControllerAsync(connectionClientId, type, reqId, ct).ConfigureAwait(false)) return;
                    await _host.HandleLogsSetPolicyAsync(DeserializeOrDefault<EngineLogsSetPolicyPayload>(envelope.Payload), ct).ConfigureAwait(false);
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
        Func<string, string, string?, ClientIdBindResult> tryBindClientId,
        JsonElement payload,
        string? reqId,
        CancellationToken ct)
    {
        var hello = DeserializeOrDefault<EngineHelloPayload>(payload);
        if (hello is null || hello.ProtocolVersion != EngineProtocolConstants.ProtocolVersion)
        {
            await _host.SendReplyAsync(currentClientId, "engine.error",
                new EngineErrorPayload("PROTOCOL_MISMATCH", "Unsupported Engine protocol."), reqId, ct).ConfigureAwait(false);
            return;
        }

        var resolvedId = string.IsNullOrWhiteSpace(hello.ClientId) ? currentClientId : hello.ClientId.Trim();
        var kind = ControlLeaseManager.NormalizeClientKind(hello.ClientKind);
        var bindResult = tryBindClientId(resolvedId, kind, hello.Token);
        if (bindResult.AuthFailed)
        {
            await _host.SendReplyAsync(currentClientId, "engine.error",
                new EngineErrorPayload("FORBIDDEN", "Pairing required."), reqId, ct).ConfigureAwait(false);
            return;
        }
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

    private async Task RouteRenderMessageAsync(
        string clientId,
        JsonElement payload,
        string? reqId,
        CancellationToken ct)
    {
        if (payload.ValueKind != JsonValueKind.Object)
            return;

        // Live scene frame sync carried on the canonical `render.configure` envelope.
        if (payload.TryGetProperty("frame", out var frameEl) && frameEl.ValueKind == JsonValueKind.Object)
        {
            _host.Render.QueueFrameState(frameEl);
            if (!string.IsNullOrEmpty(reqId))
            {
                await _host.SendReplyAsync(clientId, "render.status", _host.Render.GetStatus(), reqId, ct).ConfigureAwait(false);
            }
            return;
        }
        if (payload.TryGetProperty("mainCamera", out var camEl) && camEl.ValueKind == JsonValueKind.Object
            && !payload.TryGetProperty("enabled", out _))
        {
            _host.Render.QueueFrameState(payload);
            if (!string.IsNullOrEmpty(reqId))
            {
                await _host.SendReplyAsync(clientId, "render.status", _host.Render.GetStatus(), reqId, ct).ConfigureAwait(false);
            }
            return;
        }

        var ctx = _host.GetSessionContext();
        var fallbackArenaId = SimMaster.Core.ArenaMapMetadata.GetArenaIdString(ctx.ArenaMapId);
        var requestedEnabled = payload.TryGetProperty("enabled", out var enEl) && enEl.ValueKind == JsonValueKind.True;
        var status = await _host.Render.ConfigureFromJsonAsync(payload, fallbackArenaId, ct).ConfigureAwait(false);
        if (requestedEnabled && !status.Running && !string.IsNullOrEmpty(reqId) && !string.IsNullOrWhiteSpace(_host.Render.LastError))
        {
            await _host.SendReplyAsync(
                clientId,
                "engine.error",
                new EngineErrorPayload("RENDER_START_FAILED", _host.Render.LastError!, "render.configure"),
                reqId,
                ct).ConfigureAwait(false);
            return;
        }
        await _host.SendReplyAsync(clientId, "render.status", status, reqId, ct).ConfigureAwait(false);
    }

    private static T? DeserializeOrDefault<T>(JsonElement element)
    {
        if (element.ValueKind is JsonValueKind.Undefined or JsonValueKind.Null)
            return default;
        return element.Deserialize<T>(EngineJson.Options);
    }
}
