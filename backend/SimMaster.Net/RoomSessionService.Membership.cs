using L = SimMaster.Core.LocalizationService;
using P = SimMaster.Proto;
using System.Diagnostics;
using System.Net;
using SimMaster.Core;
using SimMaster.Referee;

namespace SimMaster.Net;

public sealed partial class RoomSessionService
{
    public async Task SetLocalDisplayNameAsync(string remark)
    {
        var clean = string.IsNullOrWhiteSpace(remark) ? DefaultUserName : remark.Trim();
        LocalDisplayName = clean;
        if (Mode == SessionMode.Solo)
        {
            lock (_soloLock)
            {
                _soloSnapshot = _soloSnapshot with
                {
                    Members = _soloSnapshot.Members.Select(m => m.PeerId == LocalPeerId ? m with { DisplayName = clean } : m).ToList()
                };
            }
            RoomUpdated?.Invoke(_soloSnapshot);
            return;
        }

        if (_client is { } client)
            await client.UpdateDisplayNameAsync(clean);
    }

    public Task SwitchRobotSlotAsync(RobotSlotId slot) => TryLoginRobotSlotAsync(slot);

    public Task SelectVehicleAsync(RobotSlotId slot, string profileId)
    {
        var room = CurrentRoom;
        if (room.MatchState.InMatch) throw new InvalidOperationException(L.Get("globalTopChrome.VehicleLocked"));
        if (!IsHost && (slot == RobotSlotId.Spectator || LocalRobotSlot != slot))
            throw new InvalidOperationException(L.Get("roomSessionService.RobotUnavailableOrManualControlDisabled"));
        var next = room.SimConfig.WithVehicle(slot, profileId);
        if (Mode == SessionMode.Solo) return UpdateRoomConfigAsync(room.MapId, room.Rules, next);
        var client = _client ?? throw new InvalidOperationException(L.Get("roomSessionService.ConnectToARoomFirst"));
        return client.SelectVehicleAsync(slot, next.VehicleFor(slot));
    }

    /// <summary>
    /// Attempts to log into a robot seat (or log out to Spectator).
    /// Explicitly rejects without displacing existing occupants when the seat is taken by another player.
    /// </summary>
    public async Task<(bool Succeeded, string Message)> TryLoginRobotSlotAsync(RobotSlotId slot)
    {
        if (slot != RobotSlotId.Spectator && !RobotRoster2027.IsSlotSelectable(slot, CurrentRoom.MapId, CurrentRoom.Rules))
            return (false, L.Get("roomSessionService.RobotUnavailableOrManualControlDisabled"));

        // Pre-check current room members (covers both real multiplayer & verification demo members)
        if (slot != RobotSlotId.Spectator)
        {
            var occupant = CurrentRoom.Members.FirstOrDefault(m =>
                m.RobotSlot == slot && !string.Equals(m.PeerId, LocalPeerId, StringComparison.Ordinal));
            if (occupant is not null)
                return (false, L.Format("roomSessionService.SeatOccupiedBy", occupant.DisplayName));
        }

        if (Mode == SessionMode.Solo)
        {
            lock (_soloLock)
            {
                if (Mode != SessionMode.Solo || _closing != null)
                    return (false, L.Get("roomSessionService.ConnectToARoomFirst"));
                LocalRobotSlot = slot;
                LocalRole = RobotRoster2027.GetSeatRole(slot);
                var nextMembers = _soloSnapshot.Members.Select(m =>
                    m.PeerId == LocalPeerId ? m with { Role = LocalRole, RobotSlot = slot } : m).ToList();
                var player = _soloSnapshot.Members.First(m => m.PeerId == LocalPeerId);
                var oldSlot = player.RobotSlot;
                var nextMatch = MatchStateMachine.SyncUnitParticipation(
                    _soloSnapshot.MatchState,
                    _soloSnapshot.MapId,
                    nextMembers.Where(m => m.IsOnline).Select(m => m.RobotSlot), loggedOutSlot: oldSlot);
                _soloCombat.Synchronize(ref nextMatch);
                if (oldSlot != slot && oldSlot != RobotSlotId.Spectator)
                    RecordSoloEventLocked(ref nextMatch, RoomMessage.Format("room.RobotLoggedOut", oldSlot), RoomEventSeverity.Warn);
                if (oldSlot != slot && slot != RobotSlotId.Spectator)
                    RecordSoloEventLocked(ref nextMatch, RoomMessage.Format("room.RobotLogin", player.DisplayName, slot), RoomEventSeverity.Success);
                _soloSnapshot = _soloSnapshot with
                {
                    SystemEvents = _soloEvents.ToArray(),
                    Members = nextMembers,
                    MatchState = nextMatch
                };
            }
            RoomUpdated?.Invoke(CurrentRoom);
            return (true, slot == RobotSlotId.Spectator ? L.Get("roomSessionService.LoggedOutSpectating") : L.Format("roomSessionService.Controlling", RobotRoster2027.GetSlotDisplayName(slot)));
        }

        if (_client is not { } client)
            return (false, L.Get("roomSessionService.ConnectToARoomFirst"));

        var prevRejectSeq = Interlocked.Read(ref _seatRejectSeq);
        await client.SwitchRobotSlotAsync(slot);

        var deadline = DateTime.UtcNow.AddMilliseconds(600);
        while (true)
        {
            lock (_soloLock)
            {
                if (_client != client) return (false, L.Get("roomSessionService.ConnectToARoomFirst"));
                if (Interlocked.Read(ref _seatRejectSeq) != prevRejectSeq)
                    return (false, _lastSeatRejectMessage ?? L.Get("roomSessionService.SeatAlreadyOccupied"));
                // Only the active transport's snapshot handler writes the confirmed network seat.
                if (LocalRobotSlot == slot)
                    return (true, slot == RobotSlotId.Spectator ? L.Get("roomSessionService.LoggedOutSpectating") : L.Format("roomSessionService.Controlling", RobotRoster2027.GetSlotDisplayName(slot)));
                if (DateTime.UtcNow >= deadline) return (false, L.Get("roomSessionService.SeatAlreadyOccupied"));
            }
            await Task.Delay(15);
        }
    }

    public async Task ToggleReadyAsync()
    {
        if (Mode == SessionMode.Solo) return;
        var currentReady = CurrentRoom.Members.FirstOrDefault(m => m.PeerId == LocalPeerId)?.IsReady ?? false;
        if (_client is { } client)
            await client.SetReadyAsync(!currentReady);
    }

    public async Task KickMemberAsync(string targetPeerId)
    {
        if (!CanManageRoom || string.IsNullOrWhiteSpace(targetPeerId)) return;
        if (Mode == SessionMode.Solo)
        {
            string? kickedName = null;
            lock (_demoMembersLock)
            {
                var idx = _verificationExtraMembers.FindIndex(m =>
                    m.PeerId == targetPeerId && RoomManagementPolicy.CanKickMember(IsHost, IsAdmin, LocalPeerId, m));
                if (idx >= 0)
                {
                    kickedName = _verificationExtraMembers[idx].DisplayName;
                    _verificationExtraMembers.RemoveAt(idx);
                }
            }
            lock (_soloLock)
            {
                var target = _soloSnapshot.Members.FirstOrDefault(m =>
                    m.PeerId == targetPeerId && RoomManagementPolicy.CanKickMember(IsHost, IsAdmin, LocalPeerId, m));
                if (target is not null)
                {
                    kickedName ??= target.DisplayName;
                    _soloSnapshot = _soloSnapshot with
                    {
                        Members = _soloSnapshot.Members.Where(m => m.PeerId != targetPeerId).ToList()
                    };
                }
                if (kickedName is null) return;
                _soloSnapshot = _soloSnapshot with
                {
                    MatchState = _soloSnapshot.MatchState with
                    {
                        LastMessage = RoomMessage.Format("roomSessionService.WasRemoved", kickedName),
                        LastEventSeverity = RoomEventSeverity.Error,
                        Sequence = _soloSnapshot.MatchState.Sequence + 1,
                        EventSequence = _soloSnapshot.MatchState.EventSequence + 1
                    }
                };
            }
            RoomUpdated?.Invoke(CurrentRoom);
            return;
        }
        if (_client is { } client)
            await client.KickMemberAsync(targetPeerId);
    }

    public async Task KickAllMembersAsync()
    {
        if (!RoomManagementPolicy.CanKickRegularMembers(IsHost, IsAdmin)) return;
        if (Mode == SessionMode.Solo)
        {
            var removedCount = 0;
            lock (_demoMembersLock)
            {
                removedCount += _verificationExtraMembers.RemoveAll(RoomManagementPolicy.IsRegularMemberKickTarget);
            }
            lock (_soloLock)
            {
                var regulars = _soloSnapshot.Members.Count(RoomManagementPolicy.IsRegularMemberKickTarget);
                removedCount += regulars;
                if (removedCount == 0) return;
                _soloSnapshot = _soloSnapshot with
                {
                    Members = _soloSnapshot.Members.Where(m => !RoomManagementPolicy.IsRegularMemberKickTarget(m)).ToList(),
                    MatchState = _soloSnapshot.MatchState with
                    {
                        LastMessage = RoomMessage.Format("roomSessionService.RemovedMembers", removedCount),
                        LastEventSeverity = RoomEventSeverity.Error,
                        Sequence = _soloSnapshot.MatchState.Sequence + 1,
                        EventSequence = _soloSnapshot.MatchState.EventSequence + 1
                    }
                };
            }
            RoomUpdated?.Invoke(CurrentRoom);
            return;
        }
        if (_client is { } client)
            await client.KickAllMembersAsync();
    }

    public async Task KickAllSpectatorsAsync()
    {
        if (!RoomManagementPolicy.CanKickSpectators(IsHost, IsAdmin)) return;
        if (Mode == SessionMode.Solo)
        {
            var removedCount = 0;
            lock (_demoMembersLock)
            {
                removedCount += _verificationExtraMembers.RemoveAll(RoomManagementPolicy.IsSpectatorKickTarget);
            }
            lock (_soloLock)
            {
                var specs = _soloSnapshot.Members.Count(RoomManagementPolicy.IsSpectatorKickTarget);
                removedCount += specs;
                if (removedCount == 0) return;
                _soloSnapshot = _soloSnapshot with
                {
                    Members = _soloSnapshot.Members.Where(m => !RoomManagementPolicy.IsSpectatorKickTarget(m)).ToList(),
                    MatchState = _soloSnapshot.MatchState with
                    {
                        LastMessage = RoomMessage.Format("roomSessionService.RemovedSpectators", removedCount),
                        LastEventSeverity = RoomEventSeverity.Error,
                        Sequence = _soloSnapshot.MatchState.Sequence + 1,
                        EventSequence = _soloSnapshot.MatchState.EventSequence + 1
                    }
                };
            }
            RoomUpdated?.Invoke(CurrentRoom);
            return;
        }
        if (_client is { } client)
            await client.KickAllSpectatorsAsync();
    }

    public async Task SetMemberAdminAsync(string targetPeerId, bool isAdmin)
    {
        if (!IsHost || string.IsNullOrWhiteSpace(targetPeerId)) return;
        if (Mode == SessionMode.Solo)
        {
            string? targetName = null;
            lock (_demoMembersLock)
            {
                var idx = _verificationExtraMembers.FindIndex(m => m.PeerId == targetPeerId && !m.IsHost);
                if (idx >= 0)
                {
                    targetName = _verificationExtraMembers[idx].DisplayName;
                    _verificationExtraMembers[idx] = _verificationExtraMembers[idx] with { IsAdmin = isAdmin };
                }
            }
            lock (_soloLock)
            {
                var target = _soloSnapshot.Members.FirstOrDefault(m => m.PeerId == targetPeerId && !m.IsHost);
                if (target is not null)
                {
                    targetName ??= target.DisplayName;
                    _soloSnapshot = _soloSnapshot with
                    {
                        Members = _soloSnapshot.Members.Select(m => m.PeerId == targetPeerId ? m with { IsAdmin = isAdmin } : m).ToList()
                    };
                }
                if (targetName is null) return;
                _soloSnapshot = _soloSnapshot with
                {
                    MatchState = _soloSnapshot.MatchState with
                    {
                        LastMessage = isAdmin ? RoomMessage.Format("roomSessionService.IsNowAnAdmin", targetName) : RoomMessage.Format("roomSessionService.RevokedAdminAccessFor", targetName),
                        LastEventSeverity = RoomEventSeverity.Info,
                        Sequence = _soloSnapshot.MatchState.Sequence + 1,
                        EventSequence = _soloSnapshot.MatchState.EventSequence + 1
                    }
                };
            }
            RoomUpdated?.Invoke(CurrentRoom);
            return;
        }
        if (_client is { } client)
            await client.SetMemberAdminAsync(targetPeerId, isAdmin);
    }

    public async Task RevokeAllAdminsAsync()
    {
        if (!IsHost) return;
        if (Mode == SessionMode.Solo)
        {
            var count = 0;
            lock (_demoMembersLock)
            {
                for (var i = 0; i < _verificationExtraMembers.Count; i++)
                {
                    if (_verificationExtraMembers[i].IsAdmin && !_verificationExtraMembers[i].IsHost)
                    {
                        _verificationExtraMembers[i] = _verificationExtraMembers[i] with { IsAdmin = false };
                        count++;
                    }
                }
            }
            lock (_soloLock)
            {
                count += _soloSnapshot.Members.Count(m => m.IsAdmin && !m.IsHost);
                if (count == 0) return;
                _soloSnapshot = _soloSnapshot with
                {
                    Members = _soloSnapshot.Members.Select(m => m.IsHost ? m : m with { IsAdmin = false }).ToList(),
                    MatchState = _soloSnapshot.MatchState with
                    {
                        LastMessage = RoomMessage.Format("roomSessionService.RevokedAccessForAdmins", count),
                        LastEventSeverity = RoomEventSeverity.Info,
                        Sequence = _soloSnapshot.MatchState.Sequence + 1,
                        EventSequence = _soloSnapshot.MatchState.EventSequence + 1
                    }
                };
            }
            RoomUpdated?.Invoke(CurrentRoom);
            return;
        }
        if (_client is { } client)
            await client.RevokeAllAdminsAsync();
    }
}
