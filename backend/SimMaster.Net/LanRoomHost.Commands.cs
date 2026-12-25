using L = SimMaster.Core.LocalizationService;
using P = SimMaster.Proto;
using System.Collections.Concurrent;
using System.Threading.Channels;
using SimMaster.Core;

namespace SimMaster.Net;

public sealed partial class LanRoomHost
{
    private async Task<bool> ProcessEnvelopeAsync(ConnectedPeer peer, P.NetEnvelope env, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(peer.PeerId) && env.ProbeRoom is null && env.JoinRoomReq is null) return false;
        switch (env.PayloadCase)
        {
            case P.NetEnvelope.PayloadOneofCase.ProbeRoom:
            {
                P.NetEnvelope reply;
                lock (_stateLock)
                {
                    reply = new P.NetEnvelope { ProbeResult = new()
                    {
                        ServerName = _roomName,
                        MemberCount = _peers.Values.Count(p => !string.IsNullOrEmpty(p.PeerId)),
                        HasPassword = _passwordVerifier.Length != 0
                    } };
                }
                return _transport?.SendImmediate(peer.TransportPeerId, reply) == true;
            }

            case P.NetEnvelope.PayloadOneofCase.JoinRoomReq:
            {
                var rejectCode = P.JoinRejectCode.JoinRejectNone;
                lock (_stateLock)
                {
                    if (!_peers.TryGetValue(peer.ConnectionId, out var active) || active != peer) return true;
                    if (peer.PeerId.Length > 0) return false;
                    peer.RobotProfiles.UnionWith(env.JoinRoomReq.RobotProfiles.Where(RobotPackageValidator.IsIdentifier));
                    if (!peer.RobotProfiles.Contains(_simConfig.SelectedVehiclePackageId) ||
                        _simConfig.SlotVehicles?.Values.Any(id => !peer.RobotProfiles.Contains(id)) == true)
                        return _transport?.SendImmediate(peer.TransportPeerId, new()
                        {
                            JoinRejected = new() { Code = P.JoinRejectCode.JoinRejectMissingRobot }
                        }) == true;
                    var previous = _peers.Values.FirstOrDefault(p => p.PeerId == peer.AccountId);
                    var detached = previous is null && env.JoinRoomReq.ResumeRoomId.Length > 0;
                    if (detached) _warmupResumes.TryGetValue(peer.AccountId, out previous);
                    if (env.JoinRoomReq.ResumeRoomId.Length > 0 || previous != null)
                    {
                        if (previous == null || env.JoinRoomReq.ResumeRoomId != _roomId ||
                            peer.SessionId.Length == 0 || previous.SessionId != peer.SessionId)
                            return _transport?.SendImmediate(peer.TransportPeerId, new()
                            {
                                MembershipEnded = new() { Code = P.MembershipEndCode.MembershipEndHostClosed }
                            }) == true;

                        _warmupResumes.Remove(peer.AccountId);
                        _peers.TryRemove(previous.ConnectionId, out _);
                        previous.Incoming.Writer.TryComplete();
                        _transport?.DisconnectPeer(previous.TransportPeerId, P.MembershipEndCode.MembershipEndUnknown);
                        peer.PeerId = previous.PeerId;
                        peer.DisplayName = previous.DisplayName;
                        peer.ProcessId = previous.ProcessId;
                        peer.IsHost = previous.IsHost;
                        peer.IsAdmin = previous.IsAdmin;
                        peer.IsReady = previous.IsReady;
                        peer.RobotSlot = detached && (IsSlotOccupiedByOtherLocked(previous.RobotSlot, peer.ConnectionId)
                            || !RobotRoster2027.IsSlotSelectable(previous.RobotSlot, _mapId, _rules))
                            ? RobotSlotId.Spectator : previous.RobotSlot;
                        peer.Role = RobotRoster2027.GetSeatRole(peer.RobotSlot);
                        peer.JoinSequence = previous.JoinSequence;
                        SyncUnitParticipationLocked();
                        SendAdmissionLocked(peer, skipFloor: env.JoinRoomReq.ResumeResetSequence == _matchState.ResetSequence
                            && env.JoinRoomReq.ResumeMap == (uint)_mapId, lastEventId: env.JoinRoomReq.LastEventId);
                        return true;
                    }
                    var isLocalHostProcess = !_peers.Values.Any(p => p.IsHost && p.ConnectionId != peer.ConnectionId)
                                             && env.JoinRoomReq.LocalOwnerToken == _localOwnerToken;
                    if (!isLocalHostProcess && !_acceptNewConnections)
                    {
                        rejectCode = P.JoinRejectCode.JoinRejectRoomLocked;
                    }
                    else if (!isLocalHostProcess && _passwordVerifier.Length != 0)
                    {
                        var supplied = (env.JoinRoomReq.RoomPassword ?? string.Empty).Trim();
                        if (!System.Security.Cryptography.CryptographicOperations.FixedTimeEquals(DerivePassword(supplied), _passwordVerifier))
                            rejectCode = P.JoinRejectCode.JoinRejectWrongPassword;
                    }

                    if (rejectCode == P.JoinRejectCode.JoinRejectNone)
                    {
                        _warmupResumes.Remove(peer.AccountId);
                        peer.PeerId = peer.AccountId;
                        peer.DisplayName = string.IsNullOrWhiteSpace(env.JoinRoomReq.DisplayName) ? L.Format("lanRoomHost.Player", peer.ConnectionId[..4]) : env.JoinRoomReq.DisplayName.Trim();
                        peer.ProcessId = env.JoinRoomReq.ProcessId;
                        peer.IsHost = isLocalHostProcess;
                        peer.IsReady = peer.IsHost;
                        peer.RobotSlot = ResolveAvailableSlotLocked((RobotSlotId)env.JoinRoomReq.RobotId, peer.ConnectionId);
                        peer.Role = RobotRoster2027.GetSeatRole(peer.RobotSlot);
                        peer.JoinSequence = ++_nextJoinSequence;
                        SyncUnitParticipationLocked();
                        if (!peer.IsHost)
                            RecordSystemEventLocked(RoomMessage.Format("lanRoomHost.JoinedTheRoom", peer.DisplayName));
                        SendAdmissionLocked(peer);
                        return true;
                    }
                    return _transport?.SendImmediate(peer.TransportPeerId,
                        new() { JoinRejected = new() { Code = rejectCode } }) == true;
                }
            }

            case P.NetEnvelope.PayloadOneofCase.RoomCommand:
                return await ProcessCommandAsync(peer, env.RoomCommand, ct);

            case P.NetEnvelope.PayloadOneofCase.UpdateConfig:
                if (env.UpdateConfig.RobotParameters is { } patch)
                {
                    // Merge only edited fields under the same lock as promotion, revocation and rule changes.
                    lock (_stateLock)
                    {
                        if ((!peer.IsHost && !peer.IsAdmin) || !_rules.FollowHostRobotParams) return true;
                        _robotParameters = RoomSnapshotMapper.DecodeParameters(patch, _robotParameters);
                    }
                    BroadcastRoomState();
                    return true;
                }
                if (peer.IsHost || peer.IsAdmin)
                {
                    lock (_stateLock)
                    {
                        if (!Enum.IsDefined((ArenaMapId)env.UpdateConfig.MapId)) return false;
                        var prevRules = _rules;
                        var mapChanged = (ArenaMapId)env.UpdateConfig.MapId != _mapId;
                        if (mapChanged)
                        {
                            _mapId = (ArenaMapId)env.UpdateConfig.MapId;
                            _format = ArenaMapMetadata.GetLockedFormat(_mapId);
                        }
                        if (env.UpdateConfig.Rules is not null)
                            _rules = RoomSnapshotMapper.DecodeRules(env.UpdateConfig.Rules).TrackChanges(_rules);
                        if (mapChanged) _rules = _rules.ForConfiguration(_networkMode, _mapId);
                        if (_rules.FollowHostRobotParams && !prevRules.FollowHostRobotParams)
                            _robotParameters = _hostParameters?.Invoke() ?? _robotParameters;
                        if (!mapChanged)
                        {
                            foreach (var change in _rules.DescribeChangesFrom(prevRules))
                                RecordSystemEventLocked(change);
                        }
                        if (env.UpdateConfig.HasRoomPassword && env.UpdateConfig.RoomPassword.Trim() != _roomPassword)
                        {
                            SetPassword(env.UpdateConfig.RoomPassword);
                            RecordSystemEventLocked(peer.IsHost ? RoomMessage.Get("lanRoomHost.HostChangedThePassword") : RoomMessage.Get("lanRoomHost.AdminChangedThePassword"));
                        }
                        if (peer.IsHost)
                        {
                            if (env.UpdateConfig.SimConfig is { } settings)
                            {
                                // A settings patch can race a seat's vehicle selection on a different connection.
                                // Only explicit per-seat commands mutate the layout after admission.
                                _simConfig = RoomSnapshotMapper.DecodeSimulation(settings) with
                                {
                                    SlotVehicles = _simConfig.SlotVehicles,
                                    SelectedVehiclePackageId = _simConfig.SelectedVehiclePackageId
                                };
                            }
                            if (!string.IsNullOrWhiteSpace(env.UpdateConfig.RoomName)) _roomName = env.UpdateConfig.RoomName.Trim();

                            if (env.UpdateConfig.HasNetworkMode)
                            {
                                _networkMode = (RoomNetworkMode)env.UpdateConfig.NetworkMode;
                                _acceptNewConnections = env.UpdateConfig.HasAcceptsNewConnections ? env.UpdateConfig.AcceptsNewConnections : (_networkMode != RoomNetworkMode.Solo);
                            }
                            else if (env.UpdateConfig.HasAllowLanJoin || env.UpdateConfig.HasAllowWanJoin)
                            {
                                var wan = env.UpdateConfig.HasAllowWanJoin ? env.UpdateConfig.AllowWanJoin : (_networkMode == RoomNetworkMode.Wan);
                                var lan = env.UpdateConfig.HasAllowLanJoin ? env.UpdateConfig.AllowLanJoin : (_networkMode == RoomNetworkMode.Lan);
                                _networkMode = wan ? RoomNetworkMode.Wan : (lan ? RoomNetworkMode.Lan : RoomNetworkMode.Solo);
                                _acceptNewConnections = env.UpdateConfig.HasAcceptsNewConnections ? env.UpdateConfig.AcceptsNewConnections : (_networkMode != RoomNetworkMode.Solo);
                            }
                            else if (env.UpdateConfig.HasAcceptsNewConnections)
                            {
                                var nextAllow = _networkMode != RoomNetworkMode.Solo && env.UpdateConfig.AcceptsNewConnections;
                                if (_acceptNewConnections != nextAllow)
                                {
                                    _acceptNewConnections = nextAllow;
                                    RecordSystemEventLocked(nextAllow
                                        ? RoomMessage.Get("lanRoomHost.HostOpenedTheRoom")
                                        : RoomMessage.Get("lanRoomHost.HostClosedAdmission"));
                                }
                            }
                            if (env.UpdateConfig.HasBroadcastInLobby)
                                _broadcastInLobby = _networkMode == RoomNetworkMode.Lan && env.UpdateConfig.BroadcastInLobby;
                        }

                        if (mapChanged)
                        {
                            _matchState = MatchStateMachine.CreateInitial(_mapId) with
                            {
                                Sequence = _matchState.Sequence + 1,
                                EventSequence = _matchState.EventSequence + 1
                            };
                            _combat.Reset(_mapId, ref _matchState);
                            RecordSystemEventLocked(RoomMessage.Format("lanRoomHost.HostSwitchedTo", _mapId == ArenaMapId.LabFlat ? RoomMessage.Get("arenaModels.FlatArena2") : ArenaMapMetadata.GetShortName(_mapId)));
                        }

                        foreach (var p in _peers.Values.Where(x => !string.IsNullOrEmpty(x.PeerId)))
                        {
                            if (p.RobotSlot != RobotSlotId.Spectator && !RobotRoster2027.IsSlotSelectable(p.RobotSlot, _mapId, _rules))
                            {
                                p.RobotSlot = RobotSlotId.Spectator;
                                p.Role = SeatRole.Spectator;
                            }
                        }
                        SyncUnitParticipationLocked(resetEverJoined: mapChanged);
                    }
                    BroadcastRoomState();
                }
                return true;

            case P.NetEnvelope.PayloadOneofCase.RefereeCmd:
                if ((peer.IsHost || peer.IsAdmin) && Enum.IsDefined((RefereeCommandKind)env.RefereeCmd.Action))
                {
                    lock (_stateLock)
                    {
                        _lastTickUtc = DateTime.UtcNow;
                        var cmdKind = (RefereeCommandKind)env.RefereeCmd.Action;
                        _combat.Command(ref _matchState,
                            cmdKind,
                            env.RefereeCmd.HasTargetId ? (RobotSlotId)env.RefereeCmd.TargetId : null,
                            env.RefereeCmd.HasValue ? env.RefereeCmd.Value : null);
                        if (cmdKind == RefereeCommandKind.StartCountdown)
                        {
                            _audioTrack = MatchPhase.Countdown;
                            _bgmEpochUnixMs = RoomAudioClock.NextEpoch(_bgmEpochUnixMs);
                        }
                        SyncUnitParticipationLocked(resetEverJoined: cmdKind == RefereeCommandKind.Reset);
                    }
                    BroadcastRoomState();
                }
                return true;

            case P.NetEnvelope.PayloadOneofCase.RoomPing:
                lock (_stateLock) peer.RttMs = Math.Clamp(env.RoomPing.LastRttMs, 0.0, 9999.0);
                await SendToPeerAsync(peer, new P.NetEnvelope { RoomPong = new() { TimestampMs = env.RoomPing.TimestampMs, PingSeq = env.RoomPing.PingSeq } }, ct);
                return true;
        }

        return true;
    }

    private async Task<bool> ProcessCommandAsync(ConnectedPeer peer, P.RoomCommand command, CancellationToken ct)
    {
        switch (command.Kind)
        {
            case P.RoomCommand.Types.Kind.SelectVehicle:
            {
                var slot = (RobotSlotId)command.Value;
                var rejection = P.SeatRejectCode.SeatRejectNone;
                lock (_stateLock)
                {
                    if (_matchState.InMatch || (!peer.IsHost && (slot == RobotSlotId.Spectator || slot != peer.RobotSlot)) ||
                        (slot != RobotSlotId.Spectator && RobotRoster2027.FindDescriptor(slot) is not { ShowInArenaTopBar: true }))
                        rejection = P.SeatRejectCode.SeatRejectUnavailable;
                    else if (RobotVehicleCatalog.Find(command.Text) is not { } package ||
                        _peers.Values.Any(member => member.PeerId.Length > 0 && !member.RobotProfiles.Contains(package.Id)))
                        rejection = P.SeatRejectCode.SeatRejectMissingRobot;
                    else
                        _simConfig = _simConfig.WithVehicle(slot, package.Id);
                }
                if (rejection == P.SeatRejectCode.SeatRejectNone) BroadcastRoomState();
                else await SendToPeerAsync(peer, new P.NetEnvelope
                {
                    SeatRejected = new() { RobotId = command.Value, Code = rejection }
                }, ct);
                return true;
            }

            case P.RoomCommand.Types.Kind.SeatUpdate:
            {
                var seatReject = P.SeatRejectCode.SeatRejectNone;
                lock (_stateLock)
                {
                    var requestedSlot = (RobotSlotId)command.Value;
                    if (!RobotRoster2027.IsSlotSelectable(requestedSlot, _mapId, _rules))
                    {
                        seatReject = P.SeatRejectCode.SeatRejectUnavailable;
                    }
                    else if (IsSlotOccupiedByOtherLocked(requestedSlot, peer.ConnectionId))
                    {
                        seatReject = P.SeatRejectCode.SeatRejectOccupied;
                    }
                    else
                    {
                        var previousSlot = peer.RobotSlot;
                        if (!_matchState.IsPractice && previousSlot != requestedSlot && previousSlot != RobotSlotId.Spectator)
                            _loggedOutOwners[previousSlot] = peer.AccountId;
                        _loggedOutOwners.Remove(requestedSlot);
                        peer.RobotSlot = requestedSlot;
                        peer.Role = RobotRoster2027.GetSeatRole(requestedSlot);
                        SyncUnitParticipationLocked(loggedOutSlot: previousSlot);
                        if (previousSlot != requestedSlot && requestedSlot != RobotSlotId.Spectator)
                            RecordSystemEventLocked(RoomMessage.Format("room.RobotLogin", peer.DisplayName, requestedSlot), RoomEventSeverity.Success);
                    }
                }
                if (seatReject != P.SeatRejectCode.SeatRejectNone)
                {
                    await SendToPeerAsync(peer, new P.NetEnvelope { SeatRejected = new() { RobotId = command.Value, Code = seatReject } }, ct);
                }
                else
                {
                    BroadcastRoomState();
                }
                return true;
            }

            case P.RoomCommand.Types.Kind.RenameMember:
                if (!string.IsNullOrWhiteSpace(command.Text))
                {
                    lock (_stateLock)
                    {
                        peer.DisplayName = command.Text.Trim();
                    }
                    BroadcastRoomState();
                }
                return true;

            case P.RoomCommand.Types.Kind.SetReady:
                lock (_stateLock) peer.IsReady = command.Flag;
                BroadcastRoomState();
                return true;

            case P.RoomCommand.Types.Kind.StageChange:
                if (peer.IsHost)
                {
                    lock (_stateLock) _inArena = command.Flag;
                    BroadcastRoomState();
                }
                return true;

            case P.RoomCommand.Types.Kind.KickMember:
                if ((peer.IsHost || peer.IsAdmin) && !string.IsNullOrWhiteSpace(command.TargetPeerId))
                {
                    ConnectedPeer? target = null;
                    lock (_stateLock)
                    {
                        target = _peers.Values.FirstOrDefault(p =>
                            string.Equals(p.PeerId, command.TargetPeerId, StringComparison.Ordinal) &&
                            !p.IsHost &&
                            (peer.IsHost || !p.IsAdmin));
                        if (target is not null)
                            RecordSystemEventLocked(RoomMessage.Format("lanRoomHost.WasRemoved", target.DisplayName), RoomEventSeverity.Error);
                        if (target is not null) RemoveMember(target.ConnectionId, P.MembershipEndCode.MembershipEndKicked);
                    }
                }
                return true;

            case P.RoomCommand.Types.Kind.KickAllMembers:
                if (peer.IsHost || peer.IsAdmin)
                {
                    List<ConnectedPeer> targets;
                    lock (_stateLock)
                    {
                        targets = _peers.Values
                            .Where(p => !string.IsNullOrEmpty(p.PeerId) && !p.IsHost && !p.IsAdmin)
                            .ToList();
                        if (targets.Count > 0)
                            RecordSystemEventLocked(RoomMessage.Format("lanRoomHost.RemovedMembers", targets.Count), RoomEventSeverity.Error);
                        foreach (var t in targets)
                            RemoveMember(t.ConnectionId, P.MembershipEndCode.MembershipEndKicked);
                    }
                }
                return true;

            case P.RoomCommand.Types.Kind.KickAllSpectators:
                if (peer.IsHost || peer.IsAdmin)
                {
                    List<ConnectedPeer> targets;
                    lock (_stateLock)
                    {
                        targets = _peers.Values
                            .Where(p => !string.IsNullOrEmpty(p.PeerId) && !p.IsHost && !p.IsAdmin && p.RobotSlot == RobotSlotId.Spectator)
                            .ToList();
                        if (targets.Count > 0)
                            RecordSystemEventLocked(RoomMessage.Format("lanRoomHost.RemovedSpectators", targets.Count), RoomEventSeverity.Error);
                        foreach (var t in targets)
                            RemoveMember(t.ConnectionId, P.MembershipEndCode.MembershipEndKickedSpectator);
                    }
                }
                return true;

            case P.RoomCommand.Types.Kind.SetAdmin:
                if (peer.IsHost && !string.IsNullOrWhiteSpace(command.TargetPeerId))
                {
                    bool changed = false;
                    lock (_stateLock)
                    {
                        var target = _peers.Values.FirstOrDefault(p =>
                            string.Equals(p.PeerId, command.TargetPeerId, StringComparison.Ordinal) && !p.IsHost);
                        if (target is not null && target.IsAdmin != command.Flag)
                        {
                            SetAdminLocked(target, command.Flag);
                            changed = true;
                            RecordSystemEventLocked(target.IsAdmin
                                ? RoomMessage.Format("lanRoomHost.IsNowAnAdmin", target.DisplayName)
                                : RoomMessage.Format("lanRoomHost.RevokedAdminAccessFor", target.DisplayName));
                        }
                    }
                    if (changed) BroadcastRoomState();
                }
                return true;

            case P.RoomCommand.Types.Kind.RevokeAdmins:
                if (peer.IsHost)
                {
                    int revoked = 0;
                    lock (_stateLock)
                    {
                        foreach (var p in _peers.Values.Where(x => x.IsAdmin && !x.IsHost))
                        {
                            SetAdminLocked(p, false);
                            revoked++;
                        }
                        if (revoked > 0)
                            RecordSystemEventLocked(RoomMessage.Format("lanRoomHost.RevokedAccessForAdmins", revoked));
                    }
                    if (revoked > 0) BroadcastRoomState();
                }
                return true;

        }
        return false;
    }

    private bool IsSlotOccupiedByOtherLocked(RobotSlotId slot, string excludeConnId)
    {
        if (slot == RobotSlotId.Spectator) return false;
        if (_loggedOutOwners.TryGetValue(slot, out var owner) &&
            (!_peers.TryGetValue(excludeConnId, out var requester) || requester.AccountId != owner)) return true;
        return _peers.Values.Any(p =>
            p.ConnectionId != excludeConnId &&
            !string.IsNullOrEmpty(p.PeerId) &&
            p.RobotSlot == slot);
    }

    private RobotSlotId ResolveAvailableSlotLocked(RobotSlotId desired, string connId)
    {
        if (RobotRoster2027.IsSlotSelectable(desired, _mapId, _rules) && !IsSlotOccupiedByOtherLocked(desired, connId))
            return desired;

        foreach (var desc in RobotRoster2027.GetFullRosterForMap(_mapId))
        {
            if (RobotRoster2027.IsSlotSelectable(desc.Slot, _mapId, _rules) && !IsSlotOccupiedByOtherLocked(desc.Slot, connId))
                return desc.Slot;
        }

        return RobotSlotId.Spectator;
    }
}
