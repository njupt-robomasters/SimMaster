using L = SimMaster.Core.LocalizationService;
using P = SimMaster.Proto;
using System.Diagnostics;
using System.Net;
using SimMaster.Core;
using SimMaster.Referee;

namespace SimMaster.Net;

public enum SessionMode
{
    Solo,
    LanHost,
    NetworkClient
}

public sealed record ServerProbeResult(
    bool Reachable,
    double RttMs,
    string ServerName,
    bool HasPassword,
    int MemberCount);

public sealed partial class RoomSessionService : IDisposable, IAsyncDisposable
{
    private readonly RollingLogger _logger;
    private readonly IMdnsLobbyDirectory _discovery;
    private readonly object _demoMembersLock = new();
    private readonly List<RoomSeatMember> _verificationExtraMembers = [];
    private readonly Queue<RoomEvent> _soloEvents = new();
    private long _soloRecordedEvent = -1;
    private volatile LanRoomHost? _host;
    private volatile LanRoomClient? _client;
    private CancellationTokenSource? _soloTimerCts;

    private readonly object _soloLock = new();
    private RoomSnapshot _soloSnapshot;
    private readonly RoomCombat _soloCombat = new();
    public event Action<P.NetEnvelope>? CombatReceived;
    public IReadOnlyList<P.PropPoseState> CopyNetworkProps() => _client?.CopyProps() ?? [];
    private long _clockOffset;
    public ulong ServerTimeMs => (ulong)((long)CombatWire.Now + Interlocked.Read(ref _clockOffset));

    public void SendCombat(P.NetEnvelope packet)
    {
        if (Mode != SessionMode.Solo)
        {
            _client?.SendCombat(packet);
            return;
        }
        lock (_soloLock)
        {
            uint id = (uint)LocalRobotSlot;
            if (packet.PlayerAction?.Action == P.PlayerActionType.PlayerActionChassisOverpower
                && _soloSnapshot.Rules.FollowHostRobotParams && _soloSnapshot.RobotParameters.ChassisUnlimitedPower) return;
            if (packet.FireShot is not null && !_soloSnapshot.Rules.AllowsSentryInput(LocalRobotSlot)) return;
            if (packet.ClientFrame is { } frame)
            {
                _soloCombat.Pose(id, frame);
                return;
            }
            var state = _soloSnapshot.MatchState;
            if (packet.PropOverride?.State is { } prop)
            {
                if (!_soloCombat.Patch(prop, ref state)) return;
                CombatReceived?.Invoke(packet);
                if (prop.Operation == P.FieldOperation.PreviewHp) return;
            }
            else
            {
                var accepted = _soloCombat.Handle(id, packet, ref state);
                if (packet.PlayerAction is { } action)
                    CombatReceived?.Invoke(new() { PlayerFeedback = RoomCombat.ActionResult(action, accepted, state) });
                if (!accepted) return;
            }
            _soloSnapshot = WithSoloMatch(state);
            if (packet.PropOverride != null) CombatReceived?.Invoke(new() { WorldFrame = _soloCombat.World(state) });
            else if (packet.HitReport != null) CombatReceived?.Invoke(packet);
        }
        RoomUpdated?.Invoke(CurrentRoom);
    }

    public void SendPlayerAction(P.PlayerActionType action, int amount = 0,
        ChassisPriority chassis = ChassisPriority.Health, WeaponPriority weapon = WeaponPriority.Cooling)
    {
        if (LocalRobotSlot == RobotSlotId.Spectator) return;
        SendCombat(new P.NetEnvelope
        {
            PlayerAction = new P.PlayerActionReq
            {
                ReqId = (uint)Interlocked.Increment(ref _actionSequence),
                RobotId = (uint)LocalRobotSlot,
                Action = action,
                Amount = amount,
                ChassisPriority = (uint)chassis,
                WeaponPriority = (uint)weapon
            }
        });
    }

    private static string DefaultRoomName =>
        string.IsNullOrWhiteSpace(Environment.MachineName) ? "SimMaster" : Environment.MachineName.Trim();

    private static string DefaultUserName =>
        string.IsNullOrWhiteSpace(Environment.UserName) ? L.Format("roomSessionService.Player", Environment.ProcessId % 1000) : Environment.UserName.Trim();

    public SessionMode Mode { get; private set; } = SessionMode.Solo;
    public bool IsWanSession { get; private set; }
    public bool IsMultiplayer => Mode != SessionMode.Solo;
    public RoomNetworkMode ActiveNetworkMode => CurrentRoom.NetworkMode;
    public string LocalPeerId { get; private set; } = $"SOLO-{Environment.ProcessId}";
    public string LocalDisplayName { get; set; } = DefaultUserName;
    public SeatRole LocalRole { get; private set; } = SeatRole.Spectator;
    public RobotSlotId LocalRobotSlot { get; private set; } = RobotSlotId.Spectator;
    public bool IsHost => Mode is SessionMode.Solo or SessionMode.LanHost;
    public bool IsAdmin => CurrentRoom.Members.FirstOrDefault(m => m.PeerId == LocalPeerId)?.IsAdmin == true;
    public bool CanManageRoom => IsHost || IsAdmin;
    public bool CanEditRobotParameters => !CurrentRoom.Rules.FollowHostRobotParams || CanManageRoom;
    public RobotParameters LocalRobotParameters { get; private set; }
    public RobotParameters EffectiveRobotParameters => CurrentRoom is { Rules.FollowHostRobotParams: true } room
        ? room.RobotParameters : LocalRobotParameters;
    public double CurrentRttMs => _client?.RttMs ?? 0.0;
    public double CurrentPacketLossPercent => _client?.PacketLossPercent ?? 0.0;
    public bool HostUnresponsive => _client is { HostUnresponsive: true };
    public bool IsReconnecting => _client is { IsReconnecting: true };
    public string? ConnectedHostEndpoint => Mode == SessionMode.NetworkClient ? _client?.EndpointLabel : null;
    public int HostedPort => _host?.BoundPort ?? 0;

    public string HostRoomPassword => Mode == SessionMode.Solo
        ? _soloHostPassword
        : _host?.CurrentRoomPassword ?? (IsAdmin ? CurrentRoom.RoomPassword : string.Empty);

    public RoomSnapshot CurrentRoom
    {
        get
        {
            var raw = Mode == SessionMode.Solo
                ? _soloSnapshot
                : (_client?.LatestSnapshot ?? _host?.BuildSnapshot() ?? _soloSnapshot);
            if (_verificationExtraMembers.Count == 0) return raw;
            lock (_demoMembersLock)
            {
                if (_verificationExtraMembers.Count == 0) return raw;
                var existing = new HashSet<string>(raw.Members.Select(m => m.PeerId), StringComparer.Ordinal);
                var merged = raw.Members.ToList();
                foreach (var ex in _verificationExtraMembers)
                {
                    if (!existing.Contains(ex.PeerId)) merged.Add(ex);
                }
                return raw with { Members = merged };
            }
        }
    }

    public string ModeDisplayLabel => CurrentRoom.NetworkMode switch
    {
        RoomNetworkMode.Wan => L.Get("roomSessionService.Online"),
        RoomNetworkMode.Lan => L.Get("roomSessionService.Lan"),
        _ when Mode == SessionMode.NetworkClient => IsWanSession ? L.Get("roomSessionService.Online") : L.Get("roomSessionService.Lan"),
        _ => L.Get("roomSessionService.Solo")
    };

    public string NetworkSummary => Mode switch
    {
        SessionMode.Solo => L.Get("roomSessionService.Solo"),
        SessionMode.LanHost when CurrentRoom.NetworkMode == RoomNetworkMode.Wan => L.Format("roomSessionService.OnlineHost", HostedPort),
        SessionMode.LanHost when CurrentRoom.NetworkMode == RoomNetworkMode.Lan => L.Format("roomSessionService.LanHost", HostedPort),
        SessionMode.LanHost => L.Format("roomSessionService.Host", HostedPort),
        SessionMode.NetworkClient when IsWanSession => L.Format("roomSessionService.Online2", _client?.EndpointLabel),
        SessionMode.NetworkClient => L.Format("roomSessionService.Lan2", _client?.EndpointLabel),
        _ => L.Get("matchModels.Offline")
    };

    public event Action<RoomSnapshot>? RoomUpdated;
    public event Action<IReadOnlyList<DiscoveredLanRoom>>? DiscoveredRoomsUpdated;
    public event Action<string>? ConnectionNotice;
    public event Action<double, double>? NetworkQualityUpdated;

    private readonly byte[] _identitySecret;
    private readonly string _networkPeerId;

    public RoomSessionService(RollingLogger logger, IMdnsLobbyDirectory? lobbyDirectory = null, Guid? identity = null,
        RobotParameters? localRobotParameters = null)
    {
        LocalRobotParameters = localRobotParameters?.Normalize() ?? new();
        _identitySecret = (identity ?? Guid.NewGuid()).ToByteArray();
        _networkPeerId = Convert.ToHexString(System.Security.Cryptography.SHA256.HashData(_identitySecret));
        _logger = logger;
        _discovery = lobbyDirectory ?? new MdnsLobbyDirectory(logger);
        _discovery.RoomsUpdated += rooms => DiscoveredRoomsUpdated?.Invoke(rooms);

        _soloSnapshot = CreateSoloSnapshot(
            ArenaMapId.Arena7v7,
            new LobbyRules(),
            new SimulationConfig(),
            RobotSlotId.Spectator,
            inArena: false,
            roomPassword: "",
            roomName: DefaultRoomName);
        ResetSoloCombat();
    }

    public void EnsureDiscoveryActive(bool lanVisible = false) => _discovery.StartListening(lanVisible);
    public void StopDiscoveryListening() => _discovery.StopListening();
    public IReadOnlyList<DiscoveredLanRoom> GetDiscoveredLanRooms() => _discovery.GetDiscoveredRooms();

    public Task UpdateRobotParametersAsync(RobotParameters next, RobotParameters? previous = null)
    {
        var room = CurrentRoom;
        next = next.Normalize();
        if (!room.Rules.FollowHostRobotParams)
        {
            LocalRobotParameters = next;
            return Task.CompletedTask;
        }
        if (!CanManageRoom) return Task.CompletedTask;
        if (Mode != SessionMode.Solo)
            return _client?.UpdateRobotParametersAsync(next, previous ?? room.RobotParameters) ?? Task.CompletedTask;

        lock (_soloLock)
            _soloSnapshot = _soloSnapshot with { RobotParameters = next };
        RoomUpdated?.Invoke(_soloSnapshot);
        return Task.CompletedTask;
    }

    public async Task UpdateRoomConfigAsync(
        ArenaMapId mapId,
        LobbyRules rules,
        SimulationConfig simConfig,
        string? roomPassword = null)
    {
        if (!CanManageRoom) return;
        simConfig = simConfig with { TargetSimSpeed = 1.0 };
        var lockedFormat = ArenaMapMetadata.GetLockedFormat(mapId);

        if (Mode == SessionMode.Solo)
        {
            lock (_soloLock)
            {
                if (_soloSnapshot.MatchState.InMatch && simConfig.VehicleLayoutKey != _soloSnapshot.SimConfig.VehicleLayoutKey)
                    throw new InvalidOperationException(L.Get("globalTopChrome.VehicleLocked"));
                if (IsHost && roomPassword is not null) _soloHostPassword = roomPassword.Trim();
                var prevRules = _soloSnapshot.Rules;
                var mapChanged = mapId != _soloSnapshot.MapId;
                rules = rules.TrackChanges(_soloSnapshot.Rules);
                if (mapChanged) rules = rules.ForConfiguration(RoomNetworkMode.Solo, mapId);
                var match = mapChanged
                    ? MatchStateMachine.CreateInitial(mapId)
                    : _soloSnapshot.MatchState;

                var slot = LocalRobotSlot;
                if (slot != RobotSlotId.Spectator && !RobotRoster2027.IsSlotSelectable(slot, mapId, rules))
                {
                    slot = RobotSlotId.Spectator;
                    LocalRobotSlot = slot;
                    LocalRole = SeatRole.Spectator;
                }

                var nextMembers = _soloSnapshot.Members.Select(m =>
                    m.PeerId == LocalPeerId ? m with { Role = LocalRole, RobotSlot = slot } : m).ToList();
                lock (_demoMembersLock)
                {
                    for (var i = 0; i < _verificationExtraMembers.Count; i++)
                    {
                        var ex = _verificationExtraMembers[i];
                        if (ex.RobotSlot != RobotSlotId.Spectator && !RobotRoster2027.IsSlotSelectable(ex.RobotSlot, mapId, rules))
                            _verificationExtraMembers[i] = ex with { RobotSlot = RobotSlotId.Spectator, Role = SeatRole.Spectator };
                    }
                }
                List<RobotSlotId> onlineSlots;
                lock (_demoMembersLock)
                {
                    onlineSlots = nextMembers
                        .Concat(_verificationExtraMembers)
                        .Where(m => m.IsOnline && m.RobotSlot != RobotSlotId.Spectator)
                        .Select(m => m.RobotSlot)
                        .Distinct()
                        .ToList();
                }
                match = MatchStateMachine.SyncUnitParticipation(
                    match,
                    mapId,
                    onlineSlots,
                    resetEverJoined: mapChanged);

                if (mapChanged) _soloCombat.Reset(mapId, ref match);
                else _soloCombat.Synchronize(ref match);
                if (!mapChanged)
                {
                    foreach (var change in rules.DescribeChangesFrom(prevRules))
                        RecordSoloEventLocked(ref match, change);
                }
                _soloSnapshot = WithSoloMatch(match) with
                {
                    MapId = mapId,
                    Format = lockedFormat,
                    Rules = rules,
                    RobotParameters = prevRules.FollowHostRobotParams ? _soloSnapshot.RobotParameters : LocalRobotParameters,
                    SimConfig = simConfig,
                    HasPassword = !string.IsNullOrEmpty(_soloHostPassword),
                    Members = nextMembers,
                    SystemEvents = _soloEvents.ToArray()
                };
            }
            RoomUpdated?.Invoke(_soloSnapshot);
            return;
        }

        if (_client is { } client)
        {
            if (IsHost && simConfig.SelectedVehiclePackageId != CurrentRoom.SimConfig.SelectedVehiclePackageId)
                await SelectVehicleAsync(RobotSlotId.Spectator, simConfig.SelectedVehiclePackageId);
            if (_client == client) await client.UpdateRoomConfigAsync(mapId, rules, simConfig, roomPassword: roomPassword);
        }
    }

    public async Task SetStageAsync(bool inArena)
    {
        if (!IsHost) return;
        if (Mode == SessionMode.Solo)
        {
            lock (_soloLock) _soloSnapshot = _soloSnapshot with { InArena = inArena };
            RoomUpdated?.Invoke(_soloSnapshot);
            return;
        }

        if (_client is { } client)
            await client.RequestStageChangeAsync(inArena);
    }

    public async Task SendRefereeCommandAsync(
        RefereeCommandKind command,
        RobotSlotId? targetSlot = null,
        int? intValue = null)
    {
        if (!CanManageRoom) return;

        if (Mode == SessionMode.Solo)
        {
            lock (_soloLock)
            {
                var nextMs = _soloSnapshot.MatchState;
                _soloCombat.Command(ref nextMs, command, targetSlot, intValue);
                nextMs = MatchStateMachine.SyncUnitParticipation(
                    nextMs,
                    _soloSnapshot.MapId,
                    _soloSnapshot.Members.Where(m => m.IsOnline).Select(m => m.RobotSlot),
                    resetEverJoined: command == RefereeCommandKind.Reset);
                _soloCombat.Synchronize(ref nextMs);
                CaptureSoloEventsLocked(nextMs);
                _soloSnapshot = WithSoloMatch(nextMs, restart: command == RefereeCommandKind.StartCountdown)
                    with { SystemEvents = _soloEvents.ToArray() };
            }
            RoomUpdated?.Invoke(_soloSnapshot);
            return;
        }

        if (_client is { } client)
            await client.SendRefereeCommandAsync(command, targetSlot, intValue);
    }

    /// <summary>
    /// Leaves the current room. Under the single authoritative host model, leaving as host
    /// immediately closes the room and disconnects all remote members.
    /// </summary>
    public void LeaveToSolo(RobotSlotId? keepSlot = null, bool destroyRoom = true)
    {
        _ = destroyRoom;
        var current = CurrentRoom;
        StartSolo(current.MapId, keepSlot ?? LocalRobotSlot, current.Rules, current.SimConfig, inArena: false, roomName: current.RoomName);
    }

    /// <summary>
    /// Seeds synthetic members for headless UI/management verification without needing extra sockets.
    /// </summary>
    public void UpsertDemoMembersForVerification(IEnumerable<RoomSeatMember> extraMembers)
    {
        lock (_demoMembersLock)
        {
            _verificationExtraMembers.Clear();
            _verificationExtraMembers.AddRange(extraMembers);
        }
        RoomUpdated?.Invoke(CurrentRoom);
    }
}
