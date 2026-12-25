using L = SimMaster.Core.LocalizationService;
using P = SimMaster.Proto;
using System.Diagnostics;
using System.Net;
using SimMaster.Core;

namespace SimMaster.Net;

/// <summary>
/// Single-host room client. Connects directly to the authoritative room host;
/// Retains the last authoritative snapshot while a lost transport is replaced.
/// </summary>
public sealed partial class LanRoomClient : IDisposable, IAsyncDisposable
{
    private readonly RollingLogger _logger;
    private readonly CancellationTokenSource _cts = new();
    private TaskCompletionSource<string?>? _handshakeTcs;
    private readonly string _sessionId = Guid.NewGuid().ToString("N");
    private volatile LanUdpRoomTransport? _transport;
    private volatile bool _disposed;
    private volatile bool _reconnecting;
    private readonly object _lifetime = new();
    private Task? _closing;
    private int _membershipEnded;
    private long _lastHostMessage;

    internal Task ConnectionMaintenance { get; private set; } = Task.CompletedTask;
    internal const int WarningAfterMs = 2500;
    public bool IsReconnecting => _reconnecting;
    public bool HostUnresponsive => LatestSnapshot is not null && Volatile.Read(ref _membershipEnded) == 0
        && SilentMs >= WarningAfterMs;

    public string PeerId { get; private set; }
    public event Action<string>? MembershipEnded;
    public string EndpointLabel { get; private set; } = string.Empty;
    public bool IsConnected => !_reconnecting && _membershipEnded == 0 && _transport is { Peers.Count: > 0 };
    public double RttMs { get; private set; }
    public double PacketLossPercent { get; private set; }
    private ulong _lastEventId;
    private P.RoomMeta? _meta;
    private P.MatchTick? _tick;
    private readonly TickFrames _parts = new();
    private readonly Queue<RoomEvent> _events = new();
    private readonly Queue<P.RestingShot> _outgoing = new();
    private readonly List<P.PropPoseState> _props = [];
    internal P.PropPoseState[] CopyProps()
    {
        lock (_props) return _props.Select(p => p.Clone()).ToArray();
    }

    private readonly Queue<P.NetEnvelope> _admission = new();
    private readonly Queue<P.RestingShot> _restingShots = new();

    public P.FloorAmmoHeatmap CopyRestingShots()
    {
        lock (_restingShots)
        {
            var result = new P.FloorAmmoHeatmap();
            result.Contacts.Add(_restingShots);
            return result;
        }
    }

    public P.WorldFrame? LatestWorld { get; private set; }
    public RoomSnapshot? LatestSnapshot { get; private set; }

    public event Action<RoomSnapshot>? RoomStateReceived;
    public event Action<double, double>? NetworkQualityUpdated;
    public event Action<string>? Disconnected;
    public event Action<RobotSlotId?, string>? SeatRejected;

    public LanRoomClient(RollingLogger logger, string? peerId = null)
    {
        _logger = logger;
        PeerId = peerId ?? Guid.NewGuid().ToString("N")[..10];
    }

    private void EndMembership(P.MembershipEndCode code)
    {
        if (code is P.MembershipEndCode.MembershipEndHostClosed or P.MembershipEndCode.MembershipEndKicked
            or P.MembershipEndCode.MembershipEndKickedSpectator)
            EndMembership(RoomSnapshotMapper.FormatMembershipEnd(code));
    }

    private void EndMembership(string reason)
    {
        if (_disposed || Interlocked.Exchange(ref _membershipEnded, 1) != 0) return;
        _reconnecting = false;
        _handshakeTcs?.TrySetResult(reason);
        _cts.Cancel();
        MembershipEnded?.Invoke(reason);
    }

    private sealed record Connection(IPEndPoint Endpoint, string RoomCode, bool Loopback, P.JoinRoomReq Request);

    public async Task ConnectAsync(
        string host,
        int port,
        string displayName,
        RobotSlotId requestedSlot,
        string roomPassword = "",
        CancellationToken ct = default,
        string roomCode = "",
        string localOwnerToken = "")
    {
        if (_disposed)
            throw new ObjectDisposedException(nameof(LanRoomClient));
        if (LanRoomHost.ForceLoopbackForTests && host is not ("127.0.0.1" or "localhost"))
            throw new ArgumentException("Loopback only.");
        if (roomCode.Length != 0 && !RoomCode.IsValid(roomCode))
            throw new ArgumentException("Enter the six-digit room code to join.", nameof(roomCode));

        using var cancel = CancellationTokenSource.CreateLinkedTokenSource(ct, _cts.Token);
        var endpoint = new IPEndPoint(await ResolveAddressAsync(host, cancel.Token).ConfigureAwait(false), port);
        EndpointLabel = endpoint.ToString();
        var loopbackOnly = LanRoomHost.ForceLoopbackForTests || IPAddress.IsLoopback(endpoint.Address);
        var connection = new Connection(endpoint, roomCode, loopbackOnly, new()
        {
            DisplayName = displayName ?? "",
            RobotId = (uint)requestedSlot,
            RoomPassword = roomPassword ?? "",
            ProcessId = Environment.ProcessId,
            LocalOwnerToken = localOwnerToken ?? "",
            RobotProfiles = { RobotVehicleCatalog.Packages.Select(p => p.Id) }
        });
        try
        {
            await JoinAsync(connection, cancel.Token).ConfigureAwait(false);
        }
        catch (InvalidOperationException ex) when (ex.Message == LanUdpRoomTransport.DuplicateIdentity && string.IsNullOrEmpty(localOwnerToken))
        {
            // Two processes may share settings. Only an initial join may change identity.
            PeerId = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(Guid.NewGuid().ToByteArray()));
            await JoinAsync(connection, cancel.Token).ConfigureAwait(false);
        }
        lock (_lifetime)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            cancel.Token.ThrowIfCancellationRequested();
            if (!connection.Loopback) WatchNetwork();
            var token = _cts.Token;
            ConnectionMaintenance = Task.Run(() => MaintainConnectionAsync(connection, token));
        }
        _logger.Info("LAN-CLIENT", $"Joined room {roomCode} at {EndpointLabel} as {displayName} ({requestedSlot}).");
    }

    private async Task JoinAsync(Connection connection, CancellationToken ct)
    {
        if (_transport is { } old) await old.CloseAsync(leaving: false).ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        _meta = null;
        _tick = null;
        _admission.Clear();
        lock (_props) _props.Clear();
        var handshake = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        var transport = new LanUdpRoomTransport(PeerId, _logger) { SessionId = _sessionId };
        transport.LatencyMeasured += milliseconds =>
        {
            if (_transport != transport || _disposed) return;
            RttMs = milliseconds;
            NetworkQualityUpdated?.Invoke(RttMs, PacketLossPercent);
        };
        transport.MessageReceived += message =>
        {
            if (_transport == transport) OnTransportMessage(message);
        };
        transport.NetworkError += error =>
        {
            if (_transport == transport) RequestReconnect($"SocketErrorCode={error}");
        };
        transport.MembershipEnded += code =>
        {
            if (_transport == transport) EndMembership(code);
        };
        transport.PeerDisconnected += _ =>
        {
            handshake.TrySetException(new IOException("ROOM_DISCONNECTED"));
            if (_transport == transport && !_disposed && LatestSnapshot != null && !_reconnecting)
                RequestReconnect("peer disconnected");
        };
        Task connected;
        lock (_lifetime)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            ct.ThrowIfCancellationRequested();
            _handshakeTcs = handshake;
            _transport = transport;
            connected = transport.ConnectToHostAsync(connection.Endpoint, LanUdpRoomTransport.ProtocolVersion,
                connection.RoomCode, connection.Request.DisplayName, connection.Loopback, ct);
        }
        await connected.ConfigureAwait(false);
        var request = connection.Request.Clone();
        if (LatestSnapshot is { } snapshot)
        {
            var me = snapshot.Members.Single(m => m.PeerId == PeerId);
            request.DisplayName = me.DisplayName;
            request.RobotId = (uint)me.RobotSlot;
            request.ResumeRoomId = snapshot.RoomId;
            request.LastEventId = _lastEventId;
            request.ResumeResetSequence = snapshot.MatchState.ResetSequence;
            request.ResumeMap = (uint)snapshot.MapId;
        }
        transport.SendToHost(new() { JoinRoomReq = request });
        string? error;
        try { error = await handshake.Task.WaitAsync(TimeSpan.FromSeconds(5), ct).ConfigureAwait(false); }
        catch (TimeoutException)
        {
            _logger.Warn("LAN-CLIENT", $"Admission timeout after 5s endpoint={EndpointLabel} {transport.ConnectionDiagnostics}");
            throw;
        }
        if (error != null) throw new InvalidOperationException(error);
    }

    public Task SwitchRobotSlotAsync(RobotSlotId slot) => Command(P.RoomCommand.Types.Kind.SeatUpdate, value: (uint)slot);

    public async Task SelectVehicleAsync(RobotSlotId slot, string id)
    {
        var accepted = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        void Check(RoomSnapshot room)
        {
            if (room.SimConfig.VehicleFor(slot) == id) accepted.TrySetResult();
        }
        void Rejected(RobotSlotId? rejected, string reason)
        {
            if (rejected == slot) accepted.TrySetException(new InvalidOperationException(reason));
        }
        SeatRejected += Rejected;
        RoomStateReceived += Check;
        try
        {
            await Command(P.RoomCommand.Types.Kind.SelectVehicle, value: (uint)slot, text: id);
            await accepted.Task.WaitAsync(TimeSpan.FromSeconds(5), _cts.Token);
        }
        finally
        {
            SeatRejected -= Rejected;
            RoomStateReceived -= Check;
        }
    }

    public Task UpdateDisplayNameAsync(string displayName) => Command(P.RoomCommand.Types.Kind.RenameMember, text: displayName);

    public Task SetReadyAsync(bool isReady) => Command(P.RoomCommand.Types.Kind.SetReady, flag: isReady);

    public Task UpdateRobotParametersAsync(RobotParameters next, RobotParameters previous) =>
        SendAsync(new()
        {
            UpdateConfig = new() { RobotParameters = RoomSnapshotMapper.EncodeParameters(next, previous) }
        });

    public Task UpdateRoomConfigAsync(
        ArenaMapId mapId,
        LobbyRules rules,
        SimulationConfig simConfig,
        string? roomName = null,
        string? roomPassword = null,
        bool? allowLanJoin = null,
        bool? allowWanJoin = null,
        RoomNetworkMode? networkMode = null,
        bool? acceptsNewConnections = null,
        bool? broadcastInLobby = null)
    {
        var config = new P.UpdateConfig
        {
            MapId = (uint)mapId,
            Rules = RoomSnapshotMapper.EncodeRules(rules),
            SimConfig = RoomSnapshotMapper.EncodeSimulation(simConfig)
        };
        if (roomName != null) config.RoomName = roomName;
        if (roomPassword != null) config.RoomPassword = roomPassword;
        if (allowLanJoin.HasValue) config.AllowLanJoin = allowLanJoin.Value;
        if (allowWanJoin.HasValue) config.AllowWanJoin = allowWanJoin.Value;
        if (networkMode.HasValue) config.NetworkMode = (uint)networkMode.Value;
        if (acceptsNewConnections.HasValue) config.AcceptsNewConnections = acceptsNewConnections.Value;
        if (broadcastInLobby.HasValue) config.BroadcastInLobby = broadcastInLobby.Value;
        return SendAsync(new() { UpdateConfig = config });
    }

    public Task RequestStageChangeAsync(bool inArena) => Command(P.RoomCommand.Types.Kind.StageChange, flag: inArena);

    public Task SendRefereeCommandAsync(RefereeCommandKind command, RobotSlotId? targetSlot = null, int? intValue = null)
    {
        var request = new P.RefereeCommand { Action = (uint)command };
        if (targetSlot.HasValue) request.TargetId = (uint)targetSlot.Value;
        if (intValue.HasValue) request.Value = intValue.Value;
        return SendAsync(new() { RefereeCmd = request });
    }

    public Task KickMemberAsync(string targetPeerId) => Command(P.RoomCommand.Types.Kind.KickMember, targetPeerId: targetPeerId);

    public Task KickAllMembersAsync() => Command(P.RoomCommand.Types.Kind.KickAllMembers);
    public Task KickAllSpectatorsAsync() => Command(P.RoomCommand.Types.Kind.KickAllSpectators);

    public Task SetMemberAdminAsync(string targetPeerId, bool isAdmin) => Command(P.RoomCommand.Types.Kind.SetAdmin, targetPeerId: targetPeerId, flag: isAdmin);

    public Task RevokeAllAdminsAsync() => Command(P.RoomCommand.Types.Kind.RevokeAdmins);

    private Task Command(P.RoomCommand.Types.Kind kind, string targetPeerId = "", uint value = 0, bool flag = false, string text = "") =>
        SendAsync(new() { RoomCommand = new() { Kind = kind, TargetPeerId = targetPeerId, Value = value, Flag = flag, Text = text } });

    private Task SendAsync(P.NetEnvelope envelope, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        Send(envelope);
        return Task.CompletedTask;
    }

    private void Send(P.NetEnvelope envelope)
    {
        if (!_reconnecting && _membershipEnded == 0) _transport?.SendToHost(envelope);
    }

    public event Action<P.NetEnvelope>? CombatReceived;

    public void SendCombat(P.NetEnvelope packet)
    {
        if (_reconnecting || _membershipEnded != 0) return;
        if (packet.RestingShots is { } batch)
        {
            lock (_outgoing)
                foreach (var shot in batch.Contacts)
                {
                    if (_outgoing.Count == 20) _outgoing.Dequeue();
                    _outgoing.Enqueue(shot);
                }
            return;
        }
        _transport?.SendToHost(packet);
    }

    private void OnTransportMessage(RoomTransportMessage message)
    {
        if (_disposed || _membershipEnded != 0) return;
        Interlocked.Exchange(ref _lastHostMessage, Environment.TickCount64);
        var envelope = message.Envelope;
        if (envelope.JoinRejected is { } rejection)
        {
            var reason = RoomSnapshotMapper.FormatJoinReject(rejection.Code);
            _handshakeTcs?.TrySetResult(reason);
            if (LatestSnapshot != null) _logger.Warn("LAN-CLIENT", $"Resume rejected: {rejection.Code}");
        }
        else if (envelope.MembershipEnded is { } ended)
        {
            EndMembership(ended.Code);
        }
        else if (envelope.SeatRejected is { } seat)
            SeatRejected?.Invoke((RobotSlotId)seat.RobotId, RoomSnapshotMapper.FormatSeatReject(seat.Code));
        else if (envelope.RoomMeta is { } meta)
        {
            if (!meta.Members.Any(m => m.PeerId == PeerId)) return;
            _meta = meta;
            PublishSnapshot();
        }
        else if (envelope.MatchTick is not null || envelope.TickPart is not null)
        {
            var next = envelope.MatchTick ?? _parts.Accept(envelope.TickPart);
            if (next == null || next.MetaRevision < _meta?.Revision) return;
            _tick = next;
            PublishSnapshot();
        }
        else if (envelope.RoomEvent is { } item)
        {
            if (item.Id <= _lastEventId) return;
            _lastEventId = item.Id;
            _events.Enqueue(new(item.UnixMs, new(item.Text, item.TextEn), (RoomEventSeverity)item.Severity, (int)item.TargetTeam));
            while (_events.Count > 8) _events.Dequeue();
        }
        else if (envelope.RoomPong is { } pong)
        {
            var nowMs = Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency;
            MarkPingAcked(pong.PingSeq, nowMs);
        }
        else
        {
            if (_handshakeTcs?.Task.IsCompletedSuccessfully != true)
            {
                if (envelope.FloorAmmoHeatmap != null || envelope.PropOverride != null) _admission.Enqueue(envelope);
                return;
            }
            ReceiveCombat(envelope);
        }
    }

    private void PublishSnapshot()
    {
        // Ch1 may beat Ch3 or lose its first packet. Publish only matching revisions.
        if (_meta == null || _tick == null || _meta.Revision != _tick.MetaRevision) return;
        var previous = LatestSnapshot;
        var snapshot = RoomSnapshotMapper.DecodeRoom(_meta, _tick, _events.ToArray());
        if (previous != null && (previous.MapId != snapshot.MapId
            || snapshot.MatchState.Phase == MatchPhase.Running && previous.MatchState.IsPractice
            || previous.MatchState.ResetSequence != snapshot.MatchState.ResetSequence))
        {
            lock (_restingShots) _restingShots.Clear();
            lock (_outgoing) _outgoing.Clear();
            lock (_props) _props.Clear();
        }
        LatestSnapshot = snapshot;
        if (_handshakeTcs?.TrySetResult(null) == true) _reconnecting = false;
        RoomStateReceived?.Invoke(snapshot);
        while (_admission.TryDequeue(out var packet)) ReceiveCombat(packet);
    }

    private void ReceiveCombat(P.NetEnvelope envelope)
    {
        if (envelope.SightState is { } sight && !LanRoomHost.ValidSight(sight)) return;
        if (envelope.WorldFrame is { } world) LatestWorld = world;
        if (envelope.PropOverride?.State is { } prop)
        {
            lock (_props) RoomCombat.RememberProp(_props, prop);
        }
        if (envelope.FloorAmmoHeatmap != null)
        {
            lock (_restingShots) _restingShots.Clear();
        }
        if (envelope.RestingShots is { } batch)
        {
            if (LatestSnapshot is not { } room || batch.MapId != (uint)room.MapId || batch.ResetSequence != room.MatchState.ResetSequence) return;
            lock (_restingShots)
                foreach (var contact in batch.Contacts)
                {
                    if (_restingShots.Count == 1500) _restingShots.Dequeue();
                    _restingShots.Enqueue(contact);
                }
        }
        CombatReceived?.Invoke(envelope);
    }

    private static async Task<IPAddress> ResolveAddressAsync(string host, CancellationToken cancellationToken)
    {
        if (IPAddress.TryParse(host, out var address))
            return address;
        var resolved = await Dns.GetHostAddressesAsync(host, cancellationToken)
            .WaitAsync(TimeSpan.FromSeconds(5), cancellationToken).ConfigureAwait(false);
        return resolved.FirstOrDefault(item => item.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork)
            ?? throw new InvalidOperationException($"No IPv4 address found for {host}.");
    }

    public ValueTask DisposeAsync()
    {
        lock (_lifetime)
        {
            if (_closing != null) return new(_closing);
            _disposed = true;
            var transport = _transport;
            _transport = null;
            _closing = Task.Run(() => ShutdownAsync(transport));
            return new(_closing);
        }
    }

    private async Task ShutdownAsync(LanUdpRoomTransport? transport)
    {
        try
        {
            try { UnwatchNetwork(); }
            catch (Exception ex) { _logger.Warn("LAN-CLIENT", $"Stopping network watcher: {ex.Message}"); }
            try { _cts.Cancel(); }
            catch (AggregateException ex) { _logger.Warn("LAN-CLIENT", $"Stopping heartbeat: {ex.Message}"); }
            var socket = transport?.DisposeAsync().AsTask() ?? Task.CompletedTask;
            await Task.WhenAll(socket, ConnectionMaintenance).ConfigureAwait(false);
        }
        finally { _cts.Dispose(); }
    }

    public void Dispose()
    {
        var task = DisposeAsync().AsTask();
        if (LanUdpRoomTransport.Dispatching || _inDisconnectCallback) task.Observe(_logger, "LAN-CLIENT");
        else task.GetAwaiter().GetResult();
    }
}
