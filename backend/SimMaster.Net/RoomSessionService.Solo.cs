using P = SimMaster.Proto;
using System.Diagnostics;
using System.Net;
using SimMaster.Core;
using SimMaster.Referee;

namespace SimMaster.Net;

public sealed partial class RoomSessionService
{
    private void ResetSoloCombat()
    {
        var state = _soloSnapshot.MatchState;
        _soloCombat.Reset(_soloSnapshot.MapId, ref state, restoreCombat: true);
        _soloSnapshot = WithSoloMatch(state);
    }
    private string _soloHostPassword = "";
    private string? _lastSeatRejectMessage;
    private long _seatRejectSeq;
    private long _actionSequence;

    public void StartSolo(
        ArenaMapId mapId,
        RobotSlotId robotSlot,
        LobbyRules? rules = null,
        SimulationConfig? simConfig = null,
        bool inArena = false,
        string roomPassword = "",
        MatchStateSnapshot? preserveMatchState = null,
        string? roomName = null)
    {
        var effectiveMap = ArenaMapMetadata.IsSelectable(mapId) ? mapId : ArenaMapId.Arena7v7;
        var defaults = LobbyRules.CreateDefault(RoomNetworkMode.Solo, effectiveMap);
        var effectiveRules = (rules ?? defaults).TrackChanges(defaults);
        var effectiveSimConfig = (simConfig ?? new SimulationConfig()) with { TargetSimSpeed = 1.0 };
        var effectiveSlot = RobotRoster2027.IsSlotSelectable(robotSlot, effectiveMap, effectiveRules) ? robotSlot : RobotSlotId.Spectator;
        lock (_soloLock)
        {
            ObjectDisposedException.ThrowIf(_closing != null, this);
            _connecting?.Cancel();
            RetireNetworkLocked();
            Interlocked.Exchange(ref _clockOffset, 0);
            Mode = SessionMode.Solo;
            IsWanSession = false;
            LocalRobotSlot = effectiveSlot;
            LocalRole = RobotRoster2027.GetSeatRole(effectiveSlot);
            LocalPeerId = $"SOLO-{Environment.ProcessId}";
            _soloHostPassword = (roomPassword ?? string.Empty).Trim();
            _soloSnapshot = CreateSoloSnapshot(
                effectiveMap,
                effectiveRules,
                effectiveSimConfig,
                effectiveSlot,
                inArena,
                _soloHostPassword,
                preserveMatchState,
                roomName);
            ResetSoloCombat();
            EnsureSoloTimerLoop();
        }
        _logger.Info("NET", $"Solo ready map={effectiveMap} slot={effectiveSlot} arena={inArena}");
        RoomUpdated?.Invoke(CurrentRoom);
    }

    private void RecordSoloEventLocked(ref MatchStateSnapshot state, RoomMessage text, RoomEventSeverity severity = RoomEventSeverity.Info, int targetTeam = 0)
    {
        if (text.IsEmpty) return;
        state = state with
        {
            LastMessage = text,
            LastEventSeverity = severity,
            Sequence = state.Sequence + 1,
            EventSequence = state.EventSequence + 1
        };
        _soloRecordedEvent = state.EventSequence;
        _soloEvents.Enqueue(new RoomEvent(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), text, severity, targetTeam));
        while (_soloEvents.Count > 8) _soloEvents.Dequeue();
    }

    // Commands can arrive back-to-back between simulation ticks. Publish each event exactly once.
    private bool CaptureSoloEventsLocked(MatchStateSnapshot state)
    {
        var pending = _soloCombat.DrainPendingRoomEvents();
        foreach (var entry in pending) _soloEvents.Enqueue(entry);
        var changed = _soloRecordedEvent != state.EventSequence && !state.LastMessage.IsEmpty;
        if (changed)
        {
            _soloRecordedEvent = state.EventSequence;
            if (!pending.Any(entry => entry.TargetTeam == 0 && entry.Message == state.LastMessage))
                _soloEvents.Enqueue(new RoomEvent(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), state.LastMessage, state.LastEventSeverity));
        }
        while (_soloEvents.Count > 16) _soloEvents.Dequeue();
        return changed || pending.Count > 0;
    }

    private RoomSnapshot WithSoloMatch(MatchStateSnapshot next, bool restart = false)
    {
        var sameTrack = RoomAudioClock.Track(next) == RoomAudioClock.Track(_soloSnapshot.MatchState);
        return _soloSnapshot with
        {
            MatchState = next,
            BgmEpochUnixMs = sameTrack && !restart ? _soloSnapshot.BgmEpochUnixMs : RoomAudioClock.NextEpoch(_soloSnapshot.BgmEpochUnixMs)
        };
    }

    private RoomSnapshot CreateSoloSnapshot(
        ArenaMapId mapId,
        LobbyRules rules,
        SimulationConfig simConfig,
        RobotSlotId robotSlot,
        bool inArena,
        string roomPassword,
        MatchStateSnapshot? preserveMatchState = null,
        string? roomName = null)
    {
        var format = ArenaMapMetadata.GetLockedFormat(mapId);
        var role = RobotRoster2027.GetSeatRole(robotSlot);
        var cleanPwd = (roomPassword ?? string.Empty).Trim();
        var cleanRoomName = string.IsNullOrWhiteSpace(roomName) ? DefaultRoomName : roomName.Trim();
        var members = new List<RoomSeatMember>
        {
            new(LocalPeerId, LocalDisplayName, role, robotSlot, true, true, Environment.ProcessId, IsAdmin: false, RttMs: 0.0, IsOnline: true)
        };
        var baseMatch = preserveMatchState ?? MatchStateMachine.CreateInitial(mapId);
        var syncedMatch = MatchStateMachine.SyncUnitParticipation(
            baseMatch, mapId, members.Where(m => m.IsOnline).Select(m => m.RobotSlot));
        _soloEvents.Clear();
        _soloRecordedEvent = syncedMatch.EventSequence;
        return new RoomSnapshot(
            RoomId: "LOCAL",
            RoomName: cleanRoomName,
            HostAddress: "127.0.0.1",
            HostPort: 0,
            MapId: mapId,
            Format: format,
            Rules: rules,
            SimConfig: simConfig,
            InArena: inArena,
            Members: members,
            MatchState: syncedMatch,
            ServerUnixMs: DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(),
            RoomPassword: "",
            AllowLanJoin: false,
            AllowWanJoin: false,
            HasPassword: !string.IsNullOrEmpty(cleanPwd),
            NetworkMode: RoomNetworkMode.Solo,
            AcceptsNewConnections: false,
            RoomCode: "",
            BroadcastInLobby: false,
            SystemEvents: _soloEvents.ToArray(),
            BgmEpochUnixMs: DateTimeOffset.UtcNow.ToUnixTimeMilliseconds())
        {
            RobotParameters = LocalRobotParameters
        };
    }

    private void EnsureSoloTimerLoop()
    {
        if (_soloTimerCts is not null) return;

        _soloTimerCts = new CancellationTokenSource();
        var ct = _soloTimerCts.Token;
        Task.Run(async () =>
        {
            var last = DateTime.UtcNow;
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    await Task.Delay(16, ct);
                    var now = DateTime.UtcNow;
                    var dt = (now - last).TotalSeconds;
                    last = now;

                    RoomSnapshot? updated = null;
                    lock (_soloLock)
                    {
                        if (ct.IsCancellationRequested) break;
                        var nextMs = _soloSnapshot.MatchState;
                        _soloCombat.Advance(ref nextMs, dt);
                        while (_soloCombat.TryDequeueDelivery(out var delivery))
                            if (delivery.RobotId == (uint)LocalRobotSlot)
                                CombatReceived?.Invoke(new() { PlayerFeedback = delivery.Feedback });
                        bool receivedEvents = CaptureSoloEventsLocked(nextMs);
                        if (!ReferenceEquals(nextMs, _soloSnapshot.MatchState) || receivedEvents)
                        {
                            _soloSnapshot = WithSoloMatch(nextMs) with { SystemEvents = _soloEvents.ToArray() };
                            updated = _soloSnapshot;
                        }
                    }

                    if (updated is not null && !ct.IsCancellationRequested) RoomUpdated?.Invoke(updated);
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            }
        }, ct).Observe(_logger, "SOLO");
    }

    private void StopSoloTimerLoop()
    {
        using var timer = Interlocked.Exchange(ref _soloTimerCts, null);
        try { timer?.Cancel(); }
        catch (AggregateException ex) { _logger.Warn("SOLO", $"Stopping timer: {ex.Message}"); }
    }
}
