using L = SimMaster.Core.LocalizationService;
using P = SimMaster.Proto;
using System.Collections.Concurrent;
using System.Threading.Channels;
using SimMaster.Core;

namespace SimMaster.Net;

/// <summary>
/// Single authoritative room host. All members connect directly to this host;
/// if the host leaves or goes offline, the room terminates immediately.
/// </summary>
public sealed partial class LanRoomHost : IDisposable, IAsyncDisposable
{
    private sealed class ConnectedPeer
    {
        public ulong JoinSequence { get; set; }
        public string Address { get; init; } = "";
        public required string AccountId { get; init; }
        public required string SessionId { get; init; }
        public bool Offline { get; set; }
        public required string ConnectionId { get; init; }
        public required string TransportPeerId { get; init; }
        public Channel<P.NetEnvelope> Incoming { get; } = Channel.CreateUnbounded<P.NetEnvelope>(new UnboundedChannelOptions { SingleReader = true, SingleWriter = true });
        public string PeerId { get; set; } = string.Empty;
        public string DisplayName { get; set; } = "Guest";
        public SeatRole Role { get; set; } = SeatRole.Spectator;
        public RobotSlotId RobotSlot { get; set; } = RobotSlotId.Spectator;
        public HashSet<string> RobotProfiles { get; } = new(StringComparer.Ordinal);
        public bool IsReady { get; set; }
        public bool IsHost { get; set; }
        public bool IsAdmin { get; set; }
        public int ProcessId { get; set; }
        public double RttMs { get; set; }
        public Queue<P.RestingShot> RecentShots { get; } = new();
        public long NextShotsAt { get; set; }
        public long FloorReset { get; set; }
        public ArenaMapId FloorMap { get; set; }
        public bool Admitted { get; set; }
    }

    // A disconnected warmup client can resume, but its seat is immediately available.
    private readonly Dictionary<RobotSlotId, string> _loggedOutOwners = [];
    private readonly Dictionary<string, ConnectedPeer> _warmupResumes = new();
    private readonly RollingLogger _logger;
    private readonly object _stateLock = new();
    private readonly ConcurrentDictionary<string, ConnectedPeer> _peers = new();
    private readonly CancellationTokenSource _cts = new();
    private readonly object _lifetime = new();
    private readonly HashSet<Task> _workers = [];
    private Task? _closing;
    private ulong _nextJoinSequence;

    private ITransport? _transport;
    private volatile bool _disposed;
    private long _recordedEvent = -1;
    private ulong _eventId;
    private readonly Queue<RoomEvent> _systemEvents = new();

    private string _roomId = Guid.NewGuid().ToString("N")[..8].ToUpperInvariant();
    private string _roomCode = "";
    private string _roomName = string.IsNullOrWhiteSpace(Environment.MachineName) ? L.Get("lanRoomHost.SimmasterRoom") : Environment.MachineName.Trim();
    private string _roomPassword = "";
    private byte[] _passwordSalt = [], _passwordVerifier = [];

    private void SetPassword(string password)
    {
        _roomPassword = password.Trim();
        _passwordSalt = _roomPassword.Length == 0 ? [] : System.Security.Cryptography.RandomNumberGenerator.GetBytes(16);
        _passwordVerifier = _roomPassword.Length == 0 ? [] : DerivePassword(_roomPassword);
    }

    private byte[] DerivePassword(string password) => System.Security.Cryptography.Rfc2898DeriveBytes.Pbkdf2(
        password, _passwordSalt, 100000, System.Security.Cryptography.HashAlgorithmName.SHA256, 32);

    private RoomNetworkMode _networkMode = RoomNetworkMode.Lan;
    private bool _acceptNewConnections = true;
    private bool _broadcastInLobby = true;
    private ArenaMapId _mapId = ArenaMapId.Arena7v7;
    private MatchFormat _format = MatchFormat.Rmuc7v7;
    private LobbyRules _rules = new();
    private RobotParameters _robotParameters = new();
    private readonly Func<RobotParameters>? _hostParameters;
    private SimulationConfig _simConfig = new();
    private bool _inArena;
    private MatchStateSnapshot _matchState = MatchStateMachine.CreateInitial(ArenaMapId.Arena7v7);
    private readonly RoomCombat _combat = new();
    private bool _combatDirty;
    private DateTime _lastTickUtc = DateTime.UtcNow;
    private MatchPhase _audioTrack;
    private long _bgmEpochUnixMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();

    private string _hostAddress = "127.0.0.1";
    public int BoundPort { get; private set; }
    public string RoomId => _roomId;
    public string RoomCode => _roomCode;
    public bool IsDisposed => _disposed;
    public bool AllowNewJoins
    {
        get { lock (_stateLock) return _acceptNewConnections; }
        set
        {
            lock (_stateLock)
            {
                _acceptNewConnections = _networkMode != RoomNetworkMode.Solo && value;
            }
        }
    }
    public bool BroadcastInLobby { get { lock (_stateLock) return _broadcastInLobby; } }
    public int ConnectedMemberCount => _peers.Values.Count(p => !string.IsNullOrEmpty(p.PeerId));

    public string CurrentRoomPassword
    {
        get
        {
            lock (_stateLock) return _roomPassword;
        }
    }

    /// <summary>
    /// Unit-test hook: binds strictly to 127.0.0.1 so testhost never triggers Windows Firewall prompts.
    /// Production sessions keep this false unless --loopback-only is supplied.
    /// </summary>
    private static bool _loopback;
    public static bool ForceLoopbackForTests
    {
        get => _loopback || Environment.GetEnvironmentVariable("SIMMASTER_LOOPBACK_ONLY") == "--loopback-only";
        set => _loopback = value;
    }

    private readonly string _localOwnerToken = Guid.NewGuid().ToString("N");
    internal string LocalOwnerToken => _localOwnerToken;

    public LanRoomHost(RollingLogger logger, Func<RobotParameters>? hostParameters = null)
    {
        _hostParameters = hostParameters;
        _logger = logger;
    }

    public int Start(
        string roomName,
        ArenaMapId mapId,
        LobbyRules rules,
        SimulationConfig simConfig,
        int preferredPort = 7777,
        bool allowLanJoin = false,
        bool allowWanJoin = false,
        string roomPassword = "",
        bool initialInArena = false,
        MatchStateSnapshot? initialMatchState = null,
        RoomNetworkMode? networkMode = null,
        bool acceptNewConnections = true,
        bool broadcastInLobby = true,
        P.WorldFrame? initialWorld = null,
        P.FloorAmmoHeatmap? initialFloor = null,
        IReadOnlyList<P.PropPoseState>? initialProps = null,
        RobotParameters? robotParameters = null)
    {
        var resolvedMode = networkMode ?? (allowWanJoin ? RoomNetworkMode.Wan : (allowLanJoin ? RoomNetworkMode.Lan : RoomNetworkMode.Solo));
        lock (_stateLock)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (_transport != null) throw new InvalidOperationException("Room host is already started.");
            _roomCode = resolvedMode == RoomNetworkMode.Wan ? SimMaster.Net.RoomCode.Generate() : "";
            _roomName = string.IsNullOrWhiteSpace(roomName) ? L.Get("lanRoomHost.SimmasterRoom") : roomName.Trim();
            _mapId = mapId;
            _format = ArenaMapMetadata.GetLockedFormat(mapId);
            _rules = rules;
            _robotParameters = robotParameters?.Normalize() ?? _hostParameters?.Invoke() ?? new();
            _simConfig = simConfig;
            SetPassword(roomPassword ?? string.Empty);
            _networkMode = resolvedMode;
            _acceptNewConnections = resolvedMode != RoomNetworkMode.Solo && acceptNewConnections;
            _broadcastInLobby = resolvedMode == RoomNetworkMode.Lan && broadcastInLobby;
            _inArena = initialInArena;
            _matchState = initialMatchState ?? MatchStateMachine.CreateInitial(mapId);
            _bgmEpochUnixMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            _combat.Reset(mapId, ref _matchState, restoreCombat: true);
            if (initialWorld != null || initialFloor != null || initialProps != null)
                _combat.RestoreField(initialWorld, initialFloor, initialProps);
            UpdateHostAddressAsync().Observe(_logger, "LAN");
            BindTransport(preferredPort);
        }
        var bindings = ForceLoopbackForTests ? $"127.0.0.1:{BoundPort}" : $"0.0.0.0:{BoundPort}, [::]:{BoundPort}";
        _logger.Info("LAN-HOST", $"Room '{_roomName}' listening on UDP {bindings}, preferred={_hostAddress}:{BoundPort} (Mode={resolvedMode}, RoomId={_roomId}, RoomCode={_roomCode}).");
        return BoundPort;
    }

    private async Task UpdateHostAddressAsync()
    {
        var endpoints = await MdnsCodec.ListeningEndpointsAsync(!ForceLoopbackForTests).ConfigureAwait(false);
        lock (_stateLock)
        {
            if (_disposed) return;
            _hostAddress = endpoints[0].IpAddress;
            if (_lastMeta != null) BroadcastRoomState();
        }
    }

    private void BindTransport(int preferredPort)
    {
        lock (_lifetime)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var transport = new LanUdpRoomTransport(logger: _logger) { UseConnectionRoutes = true };
            transport.PeerLeft += id => RemoveMember(id);
            transport.PeerConnected += OnTransportPeerConnected;
            transport.PeerDisconnected += OnTransportPeerDisconnected;
            transport.MessageReceived += OnTransportMessageReceived;
            try { transport.StartAsHost(LanUdpRoomTransport.ProtocolVersion, _roomCode, preferredPort, ForceLoopbackForTests); }
            catch (Exception ex)
            {
                transport.DisposeAsync().AsTask().Observe(_logger, "LAN-HOST");
                if (ex is InvalidOperationException)
                    throw new InvalidOperationException(L.Format("lanRoomHost.PortIsInUseChooseAnother", preferredPort), ex);
                throw;
            }
            BoundPort = transport.LocalPort;
            _transport = transport;
            var token = _cts.Token;
            StartWorker(() => MatchTickLoopAsync(token));
        }
    }

    public async Task DisconnectAllRemotePeersAsync(P.MembershipEndCode code = P.MembershipEndCode.MembershipEndHostClosed)
    {
        List<ConnectedPeer> targets;
        lock (_stateLock)
        {
            if (code != P.MembershipEndCode.MembershipEndUnknown) _acceptNewConnections = false;
            targets = _peers.Values
                .Where(p => !string.IsNullOrEmpty(p.PeerId) && !p.IsHost)
                .ToList();
        }

        foreach (var t in targets)
        {
            if (code == P.MembershipEndCode.MembershipEndUnknown)
                _transport?.DisconnectPeer(t.TransportPeerId, code);
            else
                RemoveMember(t.ConnectionId, code);
        }
        if (targets.Count > 0)
            await Task.Delay(35).ConfigureAwait(false);
    }

    public LanBeaconPacket CreateBeaconPacket()
    {
        lock (_stateLock)
        {
            return new LanBeaconPacket(
                Magic: MdnsCodec.BeaconMagic,
                RoomId: _roomId,
                RoomName: _roomName,
                Port: BoundPort,
                MapId: _mapId,
                Format: _format,
                MemberCount: _peers.Values.Count(p => !string.IsNullOrEmpty(p.PeerId)),
                HostPid: Environment.ProcessId,
                SentUnixMs: DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                HasPassword: _passwordVerifier.Length != 0,
                RoomCode: _roomCode,
                AllowNewJoins: _acceptNewConnections,
                BroadcastInLobby: _broadcastInLobby);
        }
    }

    public RoomSnapshot BuildSnapshot()
    {
        lock (_stateLock)
        {
            var members = _peers.Values
                .Where(p => !string.IsNullOrEmpty(p.PeerId))
                .OrderByDescending(p => p.IsHost)
                .ThenByDescending(p => p.IsAdmin)
                .ThenBy(p => p.Role)
                .ThenBy(p => (int)p.RobotSlot)
                .ThenBy(p => p.DisplayName, StringComparer.Ordinal)
                .Select(p => new RoomSeatMember(
                    p.PeerId, p.DisplayName, p.Role, p.RobotSlot,
                    p.IsReady, p.IsHost, p.ProcessId, p.IsAdmin, Math.Round(p.RttMs, 1), IsOnline: !p.Offline, JoinSequence: p.JoinSequence, Address: p.Address))
                .ToList();

            CaptureSystemEventLocked();
            var track = RoomAudioClock.Track(_matchState);
            if (_audioTrack != track)
            {
                _audioTrack = track;
                _bgmEpochUnixMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            }
            return new RoomSnapshot(
                RoomId: _roomId,
                RoomName: _roomName,
                HostAddress: _hostAddress,
                HostPort: BoundPort,
                MapId: _mapId,
                Format: _format,
                Rules: _rules,
                SimConfig: _simConfig,
                InArena: _inArena,
                Members: members,
                MatchState: _matchState,
                ServerUnixMs: DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
                RoomPassword: "",
                AllowLanJoin: _networkMode == RoomNetworkMode.Lan,
                AllowWanJoin: _networkMode == RoomNetworkMode.Wan,
                HasPassword: _passwordVerifier.Length != 0,
                NetworkMode: _networkMode,
                AcceptsNewConnections: _acceptNewConnections,
                RoomCode: _roomCode,
                BroadcastInLobby: _broadcastInLobby,
                SystemEvents: _systemEvents.ToArray(),
                BgmEpochUnixMs: _bgmEpochUnixMs) { RobotParameters = _robotParameters };
        }
    }

    private void SyncUnitParticipationLocked(bool resetEverJoined = false, RobotSlotId loggedOutSlot = RobotSlotId.Spectator)
    {
        if (_matchState.IsPractice || resetEverJoined) _loggedOutOwners.Clear();
        if (_matchState.IsPractice)
        {
            foreach (var offline in _peers.Values.Where(p => p.Offline))
            {
                _peers.TryRemove(offline.ConnectionId, out _);
                offline.RecentShots.Clear();
                _warmupResumes[offline.AccountId] = offline;
            }
        }
        var onlineSlots = _peers.Values
            .Where(p => !p.Offline && !string.IsNullOrEmpty(p.PeerId) && p.RobotSlot != RobotSlotId.Spectator)
            .Select(p => p.RobotSlot);
        var previous = _matchState.Robots;
        _matchState = MatchStateMachine.SyncUnitParticipation(_matchState, _mapId, onlineSlots, resetEverJoined, loggedOutSlot);
        if (!resetEverJoined && previous != _matchState.Robots)
        {
            foreach (var unit in previous ?? [])
            {
                if (unit.IsOnline && _matchState.Robots.Any(u => u.Slot == unit.Slot && !u.IsOnline) == true)
                    RecordSystemEventLocked(RoomMessage.Format(unit.Slot == loggedOutSlot ? "room.RobotLoggedOut" : "room.RobotOffline", unit.Slot),
                        unit.Slot == loggedOutSlot ? RoomEventSeverity.Warn : RoomEventSeverity.Error);
            }
        }
        _combat.Synchronize(ref _matchState);
    }

    private void CaptureSystemEventLocked()
    {
        if (_recordedEvent == _matchState.EventSequence || _matchState.LastMessage.IsEmpty) return;
        _recordedEvent = _matchState.EventSequence;
        EnqueueSystemEventLocked(_matchState.LastMessage, _matchState.LastEventSeverity, 0);
    }

    private void EnqueueSystemEventLocked(RoomMessage message, RoomEventSeverity severity = RoomEventSeverity.Info, int targetTeam = 0)
    {
        if (message.IsEmpty) return;
        var item = new RoomEvent(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), message, severity, targetTeam);
        _systemEvents.Enqueue(item);
        var envelope = EncodeEvent(item, ++_eventId);
        foreach (var peer in _peers.Values)
            if (peer.Admitted && !peer.Offline && item.IsVisibleTo(peer.RobotSlot))
                _transport?.SendToPeer(peer.TransportPeerId, envelope);
        while (_systemEvents.Count > 8) _systemEvents.Dequeue();
    }

    private static P.NetEnvelope EncodeEvent(RoomEvent item, ulong id) => new()
    {
        RoomEvent = new()
        {
            Id = id, UnixMs = item.UnixMs, Text = item.Message.Chinese, TextEn = item.Message.English,
            Severity = (uint)item.Severity, TargetTeam = (uint)item.TargetTeam
        }
    };

    private void RecordSystemEventLocked(RoomMessage message, RoomEventSeverity severity = RoomEventSeverity.Info, int targetTeam = 0)
    {
        if (message.IsEmpty) return;
        _matchState = _matchState with
        {
            LastMessage = message,
            LastEventSeverity = severity,
            Sequence = _matchState.Sequence + 1,
            EventSequence = _matchState.EventSequence + 1
        };
        _recordedEvent = _matchState.EventSequence;
        EnqueueSystemEventLocked(message, severity, targetTeam);
    }

    private async Task ProcessPeerMessagesAsync(ConnectedPeer peer, CancellationToken cancellationToken)
    {
        try
        {
            await foreach (var envelope in peer.Incoming.Reader.ReadAllAsync(cancellationToken))
            {
                if (peer.Offline || !_peers.ContainsKey(peer.ConnectionId)) return;
                if (!await ProcessEnvelopeAsync(peer, envelope, cancellationToken).ConfigureAwait(false))
                {
                    _transport?.DisconnectPeer(peer.TransportPeerId, P.MembershipEndCode.MembershipEndUnknown);
                    return;
                }
            }
        }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { }
        catch (Exception ex)
        {
            _logger.Error("LAN-HOST", $"Processing peer {peer.Address} failed", ex);
            _transport?.DisconnectPeer(peer.TransportPeerId, P.MembershipEndCode.MembershipEndUnknown);
        }
    }

    private void OnTransportPeerDisconnected(string route)
    {
        lock (_stateLock)
        {
            if (!_peers.TryGetValue(route, out var peer) || _disposed) return;
            peer.Incoming.Writer.TryComplete();
            if (peer.PeerId.Length == 0 || peer.SessionId.Length == 0)
                _peers.TryRemove(route, out _);
            else
                peer.Offline = true;
            if (peer.PeerId.Length == 0) return;
            SyncUnitParticipationLocked();
            BroadcastRoomState();
        }
    }

    private void RemoveMember(string route, P.MembershipEndCode? reason = null)
    {
        lock (_stateLock)
        {
            if (!_peers.TryRemove(route, out var peer)) return;
            peer.Incoming.Writer.TryComplete();
            if (reason.HasValue)
            {
                _transport?.SendImmediate(route, new() { MembershipEnded = new() { Code = reason.Value } });
                _transport?.DisconnectPeer(route, reason.Value);
            }
            else if (peer.PeerId.Length > 0)
                RecordSystemEventLocked(RoomMessage.Format("lanRoomHost.LeftTheRoom", peer.DisplayName));
            if (peer.PeerId.Length == 0 || _disposed) return;
            SyncUnitParticipationLocked();
            BroadcastRoomState();
        }
    }

    private void SetAdminLocked(ConnectedPeer member, bool granted)
    {
        member.IsAdmin = granted;
        var kind = granted ? P.PlayerFeedback.Types.Kind.AdminGranted : P.PlayerFeedback.Types.Kind.AdminRevoked;
        _transport?.SendToPeer(member.TransportPeerId, new() { PlayerFeedback = new() { Kind = kind } });
    }

    private Task SendToPeerAsync(ConnectedPeer peer, P.NetEnvelope envelope, CancellationToken ct)
    {
        if (ct.IsCancellationRequested || _transport is null)
            return Task.CompletedTask;
        _transport.SendToPeer(peer.TransportPeerId, envelope);
        return Task.CompletedTask;
    }

    private void StartWorker(Func<Task> work)
    {
        lock (_lifetime)
        {
            if (_disposed) return;
            var worker = Task.Run(work);
            _workers.Add(worker);
            worker.Observe(_logger, "LAN-HOST");
            _ = worker.ContinueWith(completed =>
            {
                lock (_lifetime) _workers.Remove(completed);
            }, TaskScheduler.Default);
        }
    }

    public ValueTask DisposeAsync()
    {
        lock (_lifetime)
        {
            if (_closing != null) return new(_closing);
            _disposed = true;
            var workers = _workers.ToArray();
            _closing = Task.Run(() => ShutdownAsync(workers));
            return new(_closing);
        }
    }

    private async Task ShutdownAsync(Task[] workers)
    {
        try
        {
            try { _cts.Cancel(); }
            catch (AggregateException ex) { _logger.Warn("LAN-HOST", $"Stopping room: {ex.Message}"); }
            foreach (var peer in _peers.Values) peer.Incoming.Writer.TryComplete();
            var socket = _transport?.DisposeAsync().AsTask() ?? Task.CompletedTask;
            await Task.WhenAll(Task.WhenAll(workers), socket).ConfigureAwait(false);
        }
        catch (Exception ex) { _logger.Warn("LAN-HOST", $"Closing port={BoundPort}: {ex.Message}"); }
        finally
        {
            _peers.Clear();
            _cts.Dispose();
        }
    }

    public void Dispose()
    {
        var task = DisposeAsync().AsTask();
        if (LanUdpRoomTransport.Dispatching) task.Observe(_logger, "LAN-HOST");
        else task.GetAwaiter().GetResult();
    }
}
