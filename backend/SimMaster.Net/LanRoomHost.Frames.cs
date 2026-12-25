using P = SimMaster.Proto;
using SimMaster.Core;

namespace SimMaster.Net;

public sealed partial class LanRoomHost
{
    private void OnTransportPeerConnected(RoomTransportPeer transportPeer)
    {
        if (_disposed) return;
        var peer = new ConnectedPeer
        {
            AccountId = transportPeer.AccountId,
            SessionId = transportPeer.SessionId,
            ConnectionId = transportPeer.PeerId,
            Address = transportPeer.EndPoint?.Address.ToString() ?? string.Empty,
            TransportPeerId = transportPeer.PeerId
        };
        _peers[peer.ConnectionId] = peer;
        var token = _cts.Token;
        StartWorker(() => ProcessPeerMessagesAsync(peer, token));
    }

    private void OnTransportMessageReceived(RoomTransportMessage message)
    {
        if (_disposed || !_peers.TryGetValue(message.SenderPeerId, out var peer)) return;
        var packet = message.Envelope;
        if (packet.PayloadCase is P.NetEnvelope.PayloadOneofCase.ClientFrame or P.NetEnvelope.PayloadOneofCase.FireShot
            or P.NetEnvelope.PayloadOneofCase.HitReport or P.NetEnvelope.PayloadOneofCase.RestingShots
            or P.NetEnvelope.PayloadOneofCase.PlayerAction or P.NetEnvelope.PayloadOneofCase.PropOverride
            or P.NetEnvelope.PayloadOneofCase.SightState)
        {
            lock (_stateLock)
            {
                if (string.IsNullOrEmpty(peer.PeerId) || peer.Offline || !_peers.ContainsKey(peer.ConnectionId)) return;
                if (packet.RestingShots is { } shots && (shots.MapId != (uint)_mapId || shots.ResetSequence != _matchState.ResetSequence)) return;
                var id = (uint)peer.RobotSlot;
                if (packet.SightState is { } sight)
                {
                    if (message.Channel != RoomTransportChannel.ReliableOrdered || !peer.Admitted || id == 0
                        || sight.RobotId != id || sight.RoomId != _roomId || sight.MapId != (uint)_mapId
                        || sight.ResetSequence != _matchState.ResetSequence || !ValidSight(sight)) return;
                    sight.JoinSeq = peer.JoinSequence;
                    foreach (var viewer in _peers.Values)
                        if (viewer.Admitted && !viewer.Offline && viewer.RobotSlot == RobotSlotId.Spectator)
                            _transport?.SendToPeer(viewer.TransportPeerId, packet);
                    return;
                }
                if (packet.PlayerAction?.Action == P.PlayerActionType.PlayerActionChassisOverpower
                    && _rules.FollowHostRobotParams && _robotParameters.ChassisUnlimitedPower) return;
                if (packet.FireShot is not null && !_rules.AllowsSentryInput(peer.RobotSlot)) return;
                if (message.Channel == RoomTransportChannel.UnreliableSequenced)
                {
                    // Wheel power cuts leave joint motion, gimbal aim and passive coasting visible.
                    if (packet.ClientFrame is { } frame && (frame.Joints.Count == 0 || frame.ProfileId == _simConfig.VehicleFor(peer.RobotSlot)))
                        _combat.Pose(id, frame);
                    return;
                }
                if (packet.PropOverride?.State is { } prop)
                {
                    if (!(peer.IsHost || peer.IsAdmin) || !_combat.Patch(prop, ref _matchState)) return;
                    BroadcastCombat(packet);
                    if (prop.Operation == P.FieldOperation.PreviewHp) return;
                }
                else
                {
                    if (_combat.DeferEarlyHit(id, packet)) return;
                    var accepted = _combat.Handle(id, packet, ref _matchState, peer.JoinSequence);
                    if (packet.PlayerAction is { } action)
                    {
                        var result = RoomCombat.ActionResult(action, accepted, _matchState);
                        _transport?.SendToPeer(peer.TransportPeerId, new() { PlayerFeedback = result });
                    }
                    if (!accepted) return;
                    if (packet.FireShot is not null || packet.RestingShots is not null)
                    {
                        BroadcastCombat(packet, peer.TransportPeerId);
                        if (packet.FireShot is { } fired)
                        {
                            _combatDirty = true;
                            if (_combat.TakeEarlyHit(id, fired.ShotId) is { } early && _combat.Handle(id, early, ref _matchState))
                                BroadcastCombat(early);
                        }
                        return;
                    }
                    if (packet.HitReport is not null)
                    {
                        BroadcastCombat(packet);
                        _combatDirty = true;
                        return;
                    }
                }
                BroadcastRoomState();
            }
            return;
        }
        if (message.Channel != RoomTransportChannel.ReliableOrdered && packet.RoomPing == null) return;
        peer.Incoming.Writer.TryWrite(packet);
    }

    // Same bit widths and palette as the 0x0301 referee graphic payload.
    internal static bool ValidSight(P.SightState state) =>
        (!state.HasMuzzleSpeed || float.IsFinite(state.MuzzleSpeed) && state.MuzzleSpeed >= 0)
        && state.Graphics.Count <= 512 && state.Graphics.All(g =>
            g.Name <= 0xffffff && g.Type <= 7 && g.Layer <= 9 && g.Color <= 8 && g.Width <= 1023
            && g.X <= 2047 && g.Y <= 2047 && g.EndX <= 2047 && g.EndY <= 2047 && g.Radius <= 1023
            && g.StartAngle <= 511 && g.EndAngle <= 511 && g.FontSize <= 511 && g.Text.Length <= 30);

    private void BroadcastCombat(P.NetEnvelope packet, string? except = null)
    {
        foreach (var peer in _peers.Values)
            if (!peer.Offline && peer.PeerId.Length > 0 && peer.TransportPeerId != except)
                _transport?.SendToPeer(peer.TransportPeerId, packet);
    }

    private async Task MatchTickLoopAsync(CancellationToken ct)
    {
        var timer = System.Diagnostics.Stopwatch.StartNew();
        var deadline = 0.0;
        var lastStatus = 0.0;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                deadline = Math.Max(deadline + 1000.0 / 30, timer.Elapsed.TotalMilliseconds);
                await Task.Delay(Math.Max(1, (int)(deadline - timer.Elapsed.TotalMilliseconds)), ct);
                var shouldBroadcast = false;
                lock (_stateLock)
                {
                    var now = DateTime.UtcNow;
                    var dt = (now - _lastTickUtc).TotalSeconds;
                    _lastTickUtc = now;

                    var phase = _matchState.Phase;
                    var prevEventSeq = _matchState.EventSequence;
                    var cooling = _matchState.Robots.Any(r => r.Heat > 0 || r.IsFireLocked);
                    _combat.Advance(ref _matchState, dt);
                    var delivered = false;
                    while (_combat.TryDequeueDelivery(out var delivery))
                    {
                        delivered = true;
                        var recipient = _peers.Values.FirstOrDefault(p => (uint)p.RobotSlot == delivery.RobotId);
                        if (recipient != null)
                            _transport?.SendToPeer(recipient.TransportPeerId, new() { PlayerFeedback = delivery.Feedback });
                    }
                    var pendingEvents = _combat.DrainPendingRoomEvents();
                    var pendingHasLastEvent = false;
                    foreach (var pendingEvent in pendingEvents)
                    {
                        EnqueueSystemEventLocked(pendingEvent.Message, pendingEvent.Severity, pendingEvent.TargetTeam);
                        if (pendingEvent.TargetTeam == 0 && pendingEvent.Message == _matchState.LastMessage)
                            pendingHasLastEvent = true;
                    }
                    if (pendingHasLastEvent) _recordedEvent = _matchState.EventSequence;
                    else CaptureSystemEventLocked();
                    shouldBroadcast = delivered || phase != _matchState.Phase
                                      || _matchState.EventSequence != prevEventSeq
                                      || timer.Elapsed.TotalMilliseconds - lastStatus >= (_combatDirty || cooling ? 98 : 490);
                    if (shouldBroadcast) lastStatus = timer.Elapsed.TotalMilliseconds;
                    SendRecentShotsLocked();
                    if (_inArena)
                    {
                        var world = new P.NetEnvelope { WorldFrame = _combat.World(_matchState) };
                        foreach (var peer in _peers.Values)
                            if (!peer.Offline && peer.PeerId.Length > 0) _transport?.SendToPeer(peer.TransportPeerId, world);
                    }
                }

                if (shouldBroadcast) BroadcastRoomState();
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception ex) { _logger.Error("LAN-HOST", "Match tick or state broadcast failed", ex); }
        }
    }

    private P.RoomMeta? _lastMeta;
    private string _lastPassword = "";
    private ulong _tickId;

    private void BroadcastRoomState(ConnectedPeer? admission = null)
    {
        lock (_stateLock)
        {
            if (_disposed) return;
            _combatDirty = false;
            var snapshot = BuildSnapshot();
            var meta = RoomSnapshotMapper.EncodeMeta(snapshot);
            meta.Revision = _lastMeta?.Revision ?? 0;
            var changed = !meta.Equals(_lastMeta) || _lastPassword != _roomPassword;
            if (changed)
            {
                meta.Revision++;
                _lastMeta = meta;
                _lastPassword = _roomPassword;
            }
            var tick = RoomSnapshotMapper.EncodeTick(snapshot, meta.Revision);
            var packets = TickFrames.Encode(tick, ++_tickId);
            foreach (var member in _peers.Values)
            {
                if (member.Offline || member.PeerId.Length == 0) continue;
                if (changed || member == admission)
                {
                    var visible = meta;
                    if (member.IsAdmin)
                    {
                        visible = meta.Clone();
                        visible.RoomPassword = _roomPassword;
                    }
                    _transport?.SendToPeer(member.TransportPeerId, new() { RoomMeta = visible });
                }
                foreach (var packet in packets) _transport?.SendToPeer(member.TransportPeerId, packet);
            }
        }
    }

    private void SendAdmissionLocked(ConnectedPeer peer, bool skipFloor = false, ulong lastEventId = 0)
    {
        CaptureSystemEventLocked();
        var route = peer.TransportPeerId;
        var id = _eventId - (ulong)_systemEvents.Count;
        foreach (var item in _systemEvents)
        {
            if (++id > lastEventId && item.IsVisibleTo(peer.RobotSlot)) _transport?.SendToPeer(route, EncodeEvent(item, id));
        }
        peer.Admitted = true;
        BroadcastRoomState(peer);
        if (!skipFloor)
        {
            var floor = _combat.Floor();
            _transport?.SendToPeer(route, new() { FloorAmmoHeatmap = new() { Cells = floor.Cells } });
            foreach (var shot in floor.Contacts.TakeLast(48)) peer.RecentShots.Enqueue(shot);
            peer.NextShotsAt = Environment.TickCount64 + 200;
            peer.FloorMap = _mapId;
            peer.FloorReset = _matchState.ResetSequence;
        }
        foreach (var prop in _combat.Props)
            _transport?.SendToPeer(route, new() { PropOverride = new() { State = prop } });
        _logger.Info("LAN-HOST", $"admitted={peer.Address} members={ConnectedMemberCount} skipFloor={skipFloor} recent={peer.RecentShots.Count} props={_combat.Props.Count}");
    }

    private void SendRecentShotsLocked()
    {
        var now = Environment.TickCount64;
        foreach (var peer in _peers.Values)
        {
            if (peer.RecentShots.Count == 0) continue;
            if (peer.Offline || peer.FloorMap != _mapId || peer.FloorReset != _matchState.ResetSequence)
            {
                peer.RecentShots.Clear();
                continue;
            }
            if (now < peer.NextShotsAt) continue;
            peer.NextShotsAt = now + 200;
            var batch = new P.RestingShots { ResetSequence = peer.FloorReset, MapId = (uint)peer.FloorMap };
            while (batch.Contacts.Count < 16 && peer.RecentShots.TryDequeue(out var shot)) batch.Contacts.Add(shot);
            _transport?.SendToPeer(peer.TransportPeerId, new() { RestingShots = batch });
        }
    }
}
