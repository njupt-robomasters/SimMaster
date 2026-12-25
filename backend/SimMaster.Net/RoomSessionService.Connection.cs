using L = SimMaster.Core.LocalizationService;
using P = SimMaster.Proto;
using System.Diagnostics;
using System.Net;
using SimMaster.Core;
using SimMaster.Referee;

namespace SimMaster.Net;

public sealed partial class RoomSessionService
{
    public async Task<int> HostLanRoomAsync(
        string roomName,
        ArenaMapId mapId,
        RobotSlotId robotSlot,
        LobbyRules? rules = null,
        SimulationConfig? simConfig = null,
        int preferredPort = 7777,
        bool allowLanJoin = true,
        bool allowWanJoin = false,
        string roomPassword = "",
        bool initialInArena = false,
        MatchStateSnapshot? initialMatchState = null,
        RoomNetworkMode? networkMode = null)
    {
        var resolvedMode = networkMode ?? (allowWanJoin ? RoomNetworkMode.Wan : (allowLanJoin ? RoomNetworkMode.Lan : RoomNetworkMode.Solo));
        var effectiveMap = ArenaMapMetadata.IsSelectable(mapId) ? mapId : ArenaMapId.Arena7v7;
        var defaults = LobbyRules.CreateDefault(resolvedMode, effectiveMap);
        var effectiveRules = (rules ?? defaults).TrackChanges(defaults);
        var effectiveSimConfig = (simConfig ?? new SimulationConfig()) with { TargetSimSpeed = 1.0 };
        var effectiveSlot = RobotRoster2027.IsSlotSelectable(robotSlot, effectiveMap, effectiveRules) ? robotSlot : RobotSlotId.Spectator;
        if (resolvedMode == RoomNetworkMode.Solo)
        {
            StartSolo(effectiveMap, effectiveSlot, effectiveRules, effectiveSimConfig, initialInArena, roomPassword, initialMatchState, roomName);
            return 0;
        }

        // A port change keeps the current access policy, including the lobby preference of a locked room.
        var parameters = initialMatchState != null && CurrentRoom.Rules.FollowHostRobotParams
            ? CurrentRoom.RobotParameters : LocalRobotParameters;
        var previousHost = initialMatchState is not null && ActiveNetworkMode == resolvedMode ? _host : null;
        bool acceptNewConnections = previousHost?.AllowNewJoins ?? true;
        bool broadcastInLobby = previousHost?.BroadcastInLobby ?? true;

        // LAN and WAN use different handshake keys. Release the old endpoint only when reusing its port.
        if (Mode == SessionMode.LanHost && HostedPort == preferredPort)
        {
            var prior = CurrentRoom;
            StartSolo(prior.MapId, LocalRobotSlot, prior.Rules, prior.SimConfig, prior.InArena, roomPassword, prior.MatchState, prior.RoomName);
        }

        var host = new LanRoomHost(_logger, () => LocalRobotParameters);
        var client = new LanRoomClient(_logger, _networkPeerId);
        _logger.Info("NET", $"Hosting mode={resolvedMode} map={effectiveMap} requestedPort={preferredPort}");
        var boundPort = await EnterNetworkAsync(host, client, resolvedMode == RoomNetworkMode.Wan, async token =>
        {
            // Reserve the requested endpoint and admit the owner before retiring the current room.
            var port = await Task.Run(() => host.Start(roomName, effectiveMap, effectiveRules, effectiveSimConfig,
                preferredPort, allowLanJoin: resolvedMode == RoomNetworkMode.Lan,
                allowWanJoin: resolvedMode == RoomNetworkMode.Wan, roomPassword: roomPassword,
                initialInArena: initialInArena, initialMatchState: initialMatchState, networkMode: resolvedMode,
                acceptNewConnections: acceptNewConnections, broadcastInLobby: broadcastInLobby, robotParameters: parameters), token).ConfigureAwait(false);
            await client.ConnectAsync("127.0.0.1", port, LocalDisplayName, effectiveSlot, roomPassword, token,
                roomCode: host.RoomCode, localOwnerToken: host.LocalOwnerToken).ConfigureAwait(false);
            return port;
        }).ConfigureAwait(false);
        if (_client != client) throw new OperationCanceledException();

        var modeDesc = resolvedMode == RoomNetworkMode.Wan ? L.Get("roomSessionService.Online3") : L.Get("roomSessionService.Lan3");
        ConnectionNotice?.Invoke(L.Format("roomSessionService.RoomOpenOnPort", modeDesc, boundPort));
        RoomUpdated?.Invoke(CurrentRoom);
        return boundPort;
    }

    /// <summary>
    /// Independent room-lock toggle (AllowNewJoins / AcceptsNewConnections):
    /// When set to false in LAN/WAN mode, refuses NEW joiners while preserving ALL currently connected members.
    /// </summary>
    public async Task SetAllowNewJoinsAsync(bool allowNewJoins)
    {
        if (!IsHost) return;
        var cur = CurrentRoom;
        if (cur.NetworkMode == RoomNetworkMode.Solo) return;

        if (Mode == SessionMode.LanHost && _client is { } client)
        {
            await client.UpdateRoomConfigAsync(
                cur.MapId, cur.Rules, cur.SimConfig,
                acceptsNewConnections: allowNewJoins,
                broadcastInLobby: cur.BroadcastInLobby);
            var deadline = DateTime.UtcNow.AddMilliseconds(500);
            while (_client == client && DateTime.UtcNow < deadline && CurrentRoom.AcceptsNewConnections != allowNewJoins)
                await Task.Delay(15);
            if (_client != client) return;
            SetBroadcasting(client, allowNewJoins && cur.BroadcastInLobby);
            ConnectionNotice?.Invoke(allowNewJoins ? L.Get("roomSessionService.NewPlayersAllowed") : L.Get("roomSessionService.AdmissionClosed"));
        }
    }

    public async Task SetLobbyVisibilityAsync(bool broadcastInLobby)
    {
        if (!IsHost || CurrentRoom.NetworkMode == RoomNetworkMode.Solo)
            return;
        var allow = CurrentRoom.AcceptsNewConnections;
        if (!allow) return;
        var visible = broadcastInLobby;
        if (Mode == SessionMode.LanHost && _client is { } client)
        {
            await client.UpdateRoomConfigAsync(CurrentRoom.MapId, CurrentRoom.Rules, CurrentRoom.SimConfig,
                acceptsNewConnections: allow,
                broadcastInLobby: visible);
            SetBroadcasting(client, visible);
        }
    }

    /// <summary>
    /// Mutually exclusive room network mode switch (Solo / LAN / WAN).
    /// UI-1.2.2: Switching back to Solo disconnects ALL remote clients and returns to pure single-player mode.
    /// (Use SetAllowNewJoinsAsync(false) to lock the room without kicking online peers.)
    /// </summary>
    public async Task SetRoomNetworkModeAsync(
        RoomNetworkMode mode,
        string roomName,
        int preferredPort,
        string roomPassword)
    {
        if (!IsHost)
        {
            if (IsAdmin && _client is { } adminClient && roomPassword.Trim() != HostRoomPassword)
                await adminClient.UpdateRoomConfigAsync(CurrentRoom.MapId, CurrentRoom.Rules, CurrentRoom.SimConfig, roomPassword: roomPassword.Trim());
            return;
        }

        var cur = _host?.BuildSnapshot() ?? CurrentRoom;
        var cleanPwd = (roomPassword ?? string.Empty).Trim();
        var cleanName = string.IsNullOrWhiteSpace(roomName) ? cur.RoomName : roomName.Trim();
        var port = preferredPort is 0 or (> 1024 and <= 65535) ? preferredPort : (cur.HostPort > 0 ? cur.HostPort : 7777);
        // UI-1.6: Switching between Solo and LAN/WAN automatically updates fairness rules to that mode's defaults!
        var modeChanged = mode != cur.NetworkMode;
        var targetRules = modeChanged ? cur.Rules.ForConfiguration(mode, cur.MapId) : cur.Rules;

        if (mode == RoomNetworkMode.Solo)
        {
            lock (_demoMembersLock)
            {
                _verificationExtraMembers.Clear();
            }
            if (Mode == SessionMode.LanHost && _host is not null)
            {
                StartSolo(cur.MapId, LocalRobotSlot, targetRules, cur.SimConfig, cur.InArena, cleanPwd, cur.MatchState, cleanName);
                ConnectionNotice?.Invoke(L.Get("roomSessionService.NetworkDisabled"));
            }
            else
            {
                lock (_soloLock)
                {
                    _connecting?.Cancel();
                    _soloHostPassword = cleanPwd;
                    _soloSnapshot = _soloSnapshot with
                    {
                        RoomName = cleanName,
                        Rules = targetRules,
                        HasPassword = !string.IsNullOrEmpty(cleanPwd),
                        AllowLanJoin = false,
                        AllowWanJoin = false,
                        NetworkMode = RoomNetworkMode.Solo,
                        AcceptsNewConnections = false
                    };
                }
                RoomUpdated?.Invoke(CurrentRoom);
            }
            Task released;
            lock (_soloLock) released = Task.WhenAll(_retiredNetwork, _admissionDone);
            await released.ConfigureAwait(false);
            return;
        }

        if (Mode == SessionMode.Solo || (Mode == SessionMode.LanHost && (modeChanged || port != HostedPort)))
        {
            await HostLanRoomAsync(
                string.IsNullOrWhiteSpace(cleanName) ? DefaultRoomName : cleanName,
                cur.MapId,
                LocalRobotSlot,
                targetRules,
                cur.SimConfig,
                preferredPort: port,
                allowLanJoin: mode == RoomNetworkMode.Lan,
                allowWanJoin: mode == RoomNetworkMode.Wan,
                roomPassword: cleanPwd,
                initialInArena: cur.InArena,
                initialMatchState: cur.MatchState,
                networkMode: mode);
            return;
        }

        if (_client is { } client)
        {
            bool renamed = cleanName != cur.RoomName;
            bool passwordChanged = cleanPwd != HostRoomPassword;
            if (renamed || passwordChanged)
                await client.UpdateRoomConfigAsync(cur.MapId, targetRules, cur.SimConfig,
                    roomName: renamed ? cleanName : null, roomPassword: passwordChanged ? cleanPwd : null);
            if (_client != client) return;
            if (renamed) ConnectionNotice?.Invoke(L.Get("roomSessionService.RoomRenamed"));
            else if (!passwordChanged) ConnectionNotice?.Invoke(L.Get("roomSessionService.NoChanges"));
        }
    }

    public Task SetRoomNetworkVisibilityAsync(
        bool allowLanJoin,
        bool allowWanJoin,
        string roomName,
        int preferredPort,
        string roomPassword)
    {
        var mode = allowWanJoin ? RoomNetworkMode.Wan : (allowLanJoin ? RoomNetworkMode.Lan : RoomNetworkMode.Solo);
        return SetRoomNetworkModeAsync(mode, roomName, preferredPort, roomPassword);
    }

    public async Task JoinRoomAsync(
        string hostOrEndpoint,
        int defaultPort,
        RobotSlotId requestedSlot,
        bool isWan = false,
        string roomPassword = "",
        string roomCode = "",
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (!isWan) roomCode = "";
        if (isWan && !SimMaster.Net.RoomCode.IsValid(roomCode))
        {
            var separator = hostOrEndpoint.IndexOf('@');
            if (separator == 6 && SimMaster.Net.RoomCode.IsValid(hostOrEndpoint[..separator]))
            {
                roomCode = hostOrEndpoint[..separator];
                hostOrEndpoint = hostOrEndpoint[(separator + 1)..];
            }
            else
            {
                throw new ArgumentException("Enter the six-digit room code before joining.", nameof(roomCode));
            }
        }
        var (host, port) = ParseEndpoint(hostOrEndpoint, defaultPort);
        // Release a previous membership before admitting this same identity again.
        if (Mode != SessionMode.Solo) LeaveToSolo();
        var client = new LanRoomClient(_logger, _networkPeerId);
        _logger.Info("NET", $"Joining endpoint={host}:{port} wan={isWan} slot={requestedSlot}");
        await EnterNetworkAsync(null, client, isWan, async token =>
        {
            await client.ConnectAsync(host, port, LocalDisplayName, requestedSlot, roomPassword, token, roomCode).ConfigureAwait(false);
            return port;
        }, ct).ConfigureAwait(false);
        if (_client != client) throw new OperationCanceledException();
        ConnectionNotice?.Invoke(L.Format("roomSessionService.Joined", host, port));
        RoomUpdated?.Invoke(CurrentRoom);
    }

    public static async Task<ServerProbeResult> ProbeServerEndpointAsync(
        string endpoint, int defaultPort = 7777, string roomCode = "", CancellationToken ct = default)
    {
        if (LanRoomHost.ForceLoopbackForTests && ParseEndpoint(endpoint).Host is not ("127.0.0.1" or "localhost"))
            return new ServerProbeResult(false, -1, string.Empty, false, 0);
        var (host, port) = ParseEndpoint(endpoint, defaultPort);
        var sw = Stopwatch.StartNew();
        try
        {
            var address = IPAddress.TryParse(host, out var parsed)
                ? parsed
                : (await Dns.GetHostAddressesAsync(host, ct).WaitAsync(TimeSpan.FromSeconds(5), ct)
                    .ConfigureAwait(false)).FirstOrDefault(ip => ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork);
            if (address is null)
                return new ServerProbeResult(false, -1, string.Empty, false, 0);

            await using var transport = new LanUdpRoomTransport();
            await transport.ConnectToHostAsync(new IPEndPoint(address, port),
                LanUdpRoomTransport.ProtocolVersion,
                roomCode,
                "Probe",
                IPAddress.IsLoopback(address), ct).ConfigureAwait(false);
            var replySource = new TaskCompletionSource<P.ProbeResult>(TaskCreationOptions.RunContinuationsAsynchronously);
            transport.MessageReceived += message =>
            {
                if (message.Channel != RoomTransportChannel.ReliableOrdered)
                    return;
                if (message.Envelope.ProbeResult is { } control)
                    replySource.TrySetResult(control);
            };
            transport.SendToHostReliable(new() { ProbeRoom = new() });
            using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeout.CancelAfter(1200);
            var reply = await replySource.Task.WaitAsync(timeout.Token).ConfigureAwait(false);
            sw.Stop();
            return new ServerProbeResult(true, sw.Elapsed.TotalMilliseconds, reply.ServerName ?? string.Empty,
                reply.HasPassword, reply.MemberCount);
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { throw; }
        catch
        {
            return new ServerProbeResult(false, -1, string.Empty, false, 0);
        }
    }

    public static (string Host, int Port) ParseEndpoint(string raw, int defaultPort = 7777)
    {
        var trimmed = raw.Trim();
        var lastColon = trimmed.LastIndexOf(':');
        if (lastColon > 0 && lastColon < trimmed.Length - 1
            && int.TryParse(trimmed[(lastColon + 1)..], out var parsedPort)
            && parsedPort is > 0 and <= 65535)
        {
            return (trimmed[..lastColon], parsedPort);
        }
        return (string.IsNullOrEmpty(trimmed) ? "127.0.0.1" : trimmed, defaultPort);
    }

    public event Action<string>? MembershipEnded;

    private void WireClient(LanRoomClient client)
    {
        client.CombatReceived += packet =>
        {
            if (_client == client) CombatReceived?.Invoke(packet);
        };
        client.RoomStateReceived += snapshot =>
        {
            lock (_soloLock)
            {
                if (_client != client) return;
                ApplyMemberSnapshot(client, snapshot);
            }
            RoomUpdated?.Invoke(snapshot);
        };
        client.NetworkQualityUpdated += (rtt, loss) =>
        {
            if (_client == client) NetworkQualityUpdated?.Invoke(rtt, loss);
        };
        client.SeatRejected += (_, msg) =>
        {
            lock (_soloLock)
            {
                if (_client != client) return;
                _lastSeatRejectMessage = msg;
                Interlocked.Increment(ref _seatRejectSeq);
            }
        };
        client.MembershipEnded += reason =>
        {
            if (_client == client) MembershipEnded?.Invoke(reason);
        };
    }
}
