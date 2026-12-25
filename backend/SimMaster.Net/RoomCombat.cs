using System.Numerics;
using Google.Protobuf;
using SimMaster.Core;
using SimMaster.Referee;
using P = SimMaster.Proto;

namespace SimMaster.Net;

public static class CombatWire
{
    public static Vector3 ToVector(this P.Vec3 v) => new(v.X, v.Y, v.Z);
    public static P.Vec3 ToWire(this Vector3 v) => new() { X = v.X, Y = v.Y, Z = v.Z };
    public static bool IsFresh(ulong sent, ulong now) => sent >= now || now - sent <= 250;
    public static ulong Now => (ulong)DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
    // The codec's unsigned millimetres include a bias for centred arenas and below-grade geometry.
    public static readonly Vector3 Bias = new(32, 32, 8);

    // A late joint packet can arrive after the room switched vehicles on the reliable channel.
    public static bool MatchesJoints(P.JointFrame frame, RobotPackageDescriptor profile)
    {
        return frame.ProfileId == profile.ProfileId && frame.Angles.Count == profile.SyncJoints.Count + 2
            && frame.Angles.All(float.IsFinite);
    }
}

// Accessed under the session's state lock, for both local and networked games.
public sealed class RoomCombat
{
    private readonly Dictionary<uint, Vector3> _positions = [];
    private readonly Dictionary<uint, P.ClientFrame> _poses = [];
    private readonly Dictionary<uint, P.JointFrame> _joints = [];
    private readonly Dictionary<(uint, uint), (long Time, P.AmmoType Ammo)> _shots = [];
    private readonly HashSet<(uint, uint)> _hits = [];
    private readonly HashSet<(uint, uint)> _landed = [];
    private readonly Dictionary<(uint, uint), (P.NetEnvelope Packet, long At)> _earlyHits = [];

    // Ch2 can deliver a hit before the matching shot. Only an accepted shot can release it.
    internal bool DeferEarlyHit(uint shooter, P.NetEnvelope packet)
    {
        if (packet.HitReport is not { } hit || hit.AttackerId != shooter) return false;
        var key = (shooter, hit.ShotId);
        if (_shots.ContainsKey(key)) return false;
        if (_earlyHits.Count >= 256) _earlyHits.Remove(_earlyHits.Keys.First());
        _earlyHits.TryAdd(key, (packet, Environment.TickCount64));
        return true;
    }

    internal P.NetEnvelope? TakeEarlyHit(uint shooter, uint shot) =>
        _earlyHits.Remove((shooter, shot), out var hit) && Environment.TickCount64 - hit.At <= 500
            ? hit.Packet : null;

    private readonly Dictionary<(uint, uint), long> _plates = [];
    private readonly Dictionary<uint, (ulong Pilot, uint Sequence)> _lastRequest = [];
    private readonly Queue<P.RestingShot> _resting = [];
    private readonly List<P.PropPoseState> _props = [];
    private readonly Queue<RoomEvent> _pendingRoomEvents = new();
    private uint _manualOverrideMask;
    private readonly Queue<(uint RobotId, P.PlayerFeedback Feedback)> _deliveries = new();

    public bool TryDequeueDelivery(out (uint RobotId, P.PlayerFeedback Feedback) delivery) =>
        _deliveries.TryDequeue(out delivery);

    private void OnSupplyDelivered(uint id, int ammo, int healing)
    {
        _deliveries.Enqueue((id, new P.PlayerFeedback
        {
            Kind = P.PlayerFeedback.Types.Kind.Delivered,
            Action = ammo > 0 ? P.PlayerActionType.PlayerActionRemoteAmmo : P.PlayerActionType.PlayerActionBuyHp,
            Amount = ammo + healing
        }));
    }

    internal static P.PlayerFeedback ActionResult(P.PlayerActionReq action, bool accepted, MatchStateSnapshot state)
    {
        var kind = accepted ? P.PlayerFeedback.Types.Kind.Accepted : P.PlayerFeedback.Types.Kind.Rejected;
        if (!accepted && action.Action == P.PlayerActionType.PlayerActionRemoteAmmo
            && state.Format == MatchFormat.Rmuc7v7
            && state.Robots.FirstOrDefault(r => r.RobotId == action.RobotId) is { } robot)
        {
            var team = robot.Team == RefereeTeam.Red ? state.Red : state.Blue;
            if (team.AmmoPurchased + RuleSet2027.RemoteAmmoAmount > RefereeTeamSnapshot.RmucAmmoQuota)
                kind = P.PlayerFeedback.Types.Kind.QuotaExceeded;
        }
        return new P.PlayerFeedback { Kind = kind, Action = action.Action, Amount = action.Amount };
    }

    public IReadOnlyList<RoomEvent> DrainPendingRoomEvents()
    {
        if (_pendingRoomEvents.Count == 0) return Array.Empty<RoomEvent>();
        var list = _pendingRoomEvents.ToArray();
        _pendingRoomEvents.Clear();
        return list;
    }

    private void FlushEngineEvents(ref MatchStateSnapshot state)
    {
        if (_engine is null) return;
        foreach (var ev in _engine.DrainEvents())
        {
            _pendingRoomEvents.Enqueue(ev);
            if (ev.TargetTeam == 0)
                state = state with { LastMessage = ev.Message, LastEventSeverity = ev.Severity, EventSequence = state.EventSequence + 1 };
        }
    }
    private readonly Dictionary<(uint Team, P.FieldDevice Device), int> _automaticHp = [];
    private RefereeEngine? _engine;
    private ArenaMapId _map;
    private uint _revision;
    private int _tick;
    private int _nextJoint;

    public void Reset(ArenaMapId map, ref MatchStateSnapshot state, bool restoreCombat = false)
    {
        _map = map;
        _engine = map == ArenaMapId.LabFlat ? null : new(ArenaMapMetadata.GetLockedFormat(map));
        _pendingRoomEvents.Clear();
        _deliveries.Clear();
        if (_engine is not null) _engine.SupplyDelivered += OnSupplyDelivered;
        _poses.Clear();
        _positions.Clear();
        _joints.Clear();
        _shots.Clear();
        _hits.Clear();
        _landed.Clear();
        _earlyHits.Clear();
        _plates.Clear();
        _lastRequest.Clear();
        _props.Clear();
        _manualOverrideMask = 0;
        _automaticHp.Clear();
        _resting.Clear();
        if (restoreCombat && _engine is not null && state.Format == _engine.Format && state.Robots.Any(r => r.HeatLimit > 0))
            RestoreMatch(state, ref state);
        else
            Synchronize(ref state);
    }

    public void RestoreField(P.WorldFrame? world, P.FloorAmmoHeatmap? floor, IReadOnlyList<P.PropPoseState>? props = null)
    {
        if (world != null) _manualOverrideMask = world.ManualOverrideMask;
        if (props != null)
        {
            _props.AddRange(props.Select(p => p.Clone()));
            _revision = _props.Select(p => p.Revision).DefaultIfEmpty().Max();
        }
        if (floor != null) foreach (var contact in floor.Contacts.TakeLast(1500)) _resting.Enqueue(contact.Clone());
    }

    public void RestoreMatch(MatchStateSnapshot snapshot, ref MatchStateSnapshot state)
    {
        if (_engine == null) return;
        _engine.SynchronizeFromRoomSnapshot(snapshot);
        _engine.RestoreCombat(snapshot);
        state = _engine.Publish(snapshot);
    }

    private void ClearOutpostOverride(RefereeTeam team)
    {
        var side = (uint)team;
        _manualOverrideMask &= ~(1u << ((int)team * 5 + (int)P.FieldDevice.Outpost));
        _props.RemoveAll(p => p.Team == side && p.Device == P.FieldDevice.Outpost);
        _automaticHp.Remove((side, P.FieldDevice.Outpost));
    }

    public void Synchronize(ref MatchStateSnapshot state, RefereeCommandKind? command = null, RobotSlotId? reviveSlot = null)
    {
        if (_engine is null)
        {
            if (state.Phase == MatchPhase.Finished)
                state = state with { Robots = state.Robots.Select(u => u with { AllowedAmmo = 0, ReserveAmmo = 0 }).ToArray() };
            return;
        }
        _engine.SynchronizeFromRoomSnapshot(state, command == RefereeCommandKind.ReviveAll, reviveSlot);
        if (_map == ArenaMapId.Arena7v7)
        {
            // The command already carries the one public event for this edit.
            if (command is RefereeCommandKind.SetRedOutpostHp or RefereeCommandKind.SetBlueOutpostHp)
            {
                var side = command == RefereeCommandKind.SetRedOutpostHp ? state.Red : state.Blue;
                if (side.OutpostHp == 0)
                {
                    _engine.RecordOutpostDestroyed(side.Team, announce: false);
                    ClearOutpostOverride(side.Team);
                }
                else _engine.RepairOutpost(side.Team);
            }
            if (command is RefereeCommandKind.SetRedBaseHp or RefereeCommandKind.SetBlueBaseHp)
                _engine.UpdateField(_positions, state.Robots);
        }
        bool manual = command is RefereeCommandKind.DeclareRedLoss
            or RefereeCommandKind.DeclareBlueLoss
            or RefereeCommandKind.AbortMatch;
        state = _engine.Publish(state, manual, command switch
        {
            RefereeCommandKind.DeclareRedLoss => RefereeTeam.Blue,
            RefereeCommandKind.DeclareBlueLoss => RefereeTeam.Red,
            _ => null
        });
        FlushEngineEvents(ref state);
    }

    public void Command(ref MatchStateSnapshot state, RefereeCommandKind kind, RobotSlotId? slot, int? value)
    {
        if (state.Phase == MatchPhase.Finished && kind is RefereeCommandKind.StartMatch or RefereeCommandKind.StartPreparation)
            Command(ref state, RefereeCommandKind.Reset, null, null);
        var next = MatchStateMachine.ApplyCommand(state, _map, kind, slot, value);
        if (ReferenceEquals(next, state)) return;
        if (kind == RefereeCommandKind.StartMatch && state.IsPractice)
            ResetAtStart(ref next);
        if (kind is RefereeCommandKind.IssueYellowCard or RefereeCommandKind.BothYellowCard)
        {
            foreach (var unit in next.Robots ?? [])
            {
                var before = state.Robots.FirstOrDefault(u => u.Slot == unit.Slot);
                if (before is not null && unit.Hp < before.Hp) _engine?.RecordPenalty((uint)unit.Slot);
            }
        }
        state = next;
        if (kind == RefereeCommandKind.Reset) Reset(_map, ref state);
        else Synchronize(ref state, kind, kind == RefereeCommandKind.ReviveRobot ? slot : null);
    }

    private void ResetAtStart(ref MatchStateSnapshot state)
    {
        var initial = MatchStateMachine.CreateInitial(_map);
        if (_engine is null)
        {
            state = state with { Robots = state.Robots.Select(u => u with { AllowedAmmo = 0, LastAcceptedShot = 0 }).ToArray() };
            Reset(_map, ref state);
            return;
        }
        var setup = _engine.Snapshot.Robots;
        var rules = RuleSet2027.For(ArenaMapMetadata.GetLockedFormat(_map));
        state = state with
        {
            Robots = state.Robots.Select(u =>
            {
                var robot = setup.FirstOrDefault(r => r.RobotId == (uint)u.Slot);
                var max = robot is not null && robot.RobotId % 100 is 3 or 4
                    ? rules.GetInfantryAttributes(1, robot.ChassisPriority, robot.WeaponPriority).MaxHp
                    : RobotRoster2027.GetDefaultMaxHpForMap(_map, u.Slot);
                return u with { Level = 1, Hp = u.IsRedCardEjected ? 0 : max, MaxHp = max };
            }).ToArray(),
            Red = initial.Red,
            Blue = initial.Blue
        };
        Reset(_map, ref state);
        _engine.RestorePerformance(setup);
        state = _engine.Publish(state);
    }

    public void Advance(ref MatchStateSnapshot state, double dt)
    {
        bool starting = state.IsPractice;
        if (_engine is null)
        {
            state = MatchStateMachine.Tick(state, _map, dt, out _);
            if (starting && state.Phase == MatchPhase.Running) ResetAtStart(ref state);
            return;
        }
        state = CardPenalty.Advance(state, dt);
        _engine.UpdateField(_positions, state.Robots);
        if (state.Phase == MatchPhase.Paused) return;
        if (state.Phase == MatchPhase.Waiting && _positions.Count == 0 && !_engine.NeedsFieldTick
            && state.Robots.Any(r => r.Heat > 0 || r.IsFireLocked) != true) return;
        _engine.Advance(dt);
        state = _engine.Publish(state);
        FlushEngineEvents(ref state);
        if (starting && state.Phase == MatchPhase.Running) ResetAtStart(ref state);
    }

    public void Pose(uint id, P.ClientFrame frame)
    {
        if (id == 0 || frame.PackedRobot.Length != PackedRobotPoseCodec.BaseSize || frame.PackedRobot[0] != id) return;
        _poses[id] = frame;
        _positions[id] = PackedRobotPoseCodec.Decode(frame.PackedRobot.Span).PositionMeters - CombatWire.Bias;
        if (_joints.TryGetValue(id, out var prior) && prior.ProfileId != frame.ProfileId) _joints.Remove(id);
        if (frame.Joints.Count > 0 && RobotVehicleCatalog.Find(frame.ProfileId) is { } vehicle &&
            frame.Joints.Count == vehicle.Descriptor.SyncJoints.Count + 2 && frame.Joints.All(float.IsFinite))
        {
            var joints = new P.JointFrame { RobotId = id, ProfileId = frame.ProfileId };
            joints.Angles.Add(frame.Joints);
            _joints[id] = joints;
        }
    }

    public P.WorldFrame World(MatchStateSnapshot state)
    {
        var world = new P.WorldFrame { MapId = (uint)_map, ServerTimeUs = CombatWire.Now * 1000 };
        foreach (var unit in state.Robots ?? [])
        {
            uint id = (uint)unit.Slot;
            if (!unit.IsOnline && (state.IsPractice || !unit.HasEverJoined))
            {
                _positions.Remove(id);
                _poses.Remove(id);
                _joints.Remove(id);
                continue;
            }
            if (!_poses.TryGetValue(id, out var frame)) continue;
            world.PackedRobots = ByteString.CopyFrom(world.PackedRobots.Concat(frame.PackedRobot).ToArray());
        }
        if (_map == ArenaMapId.Arena7v7)
        {
            world.ManualOverrideMask = _manualOverrideMask;
            world.BaseOpenMask = (uint)(_engine?.OpenBaseMask ?? 0);
        }
        if (_tick++ % 3 == 0 && _joints.Count > 0)
        {
            // Unreliable sequenced frames cannot be fragmented. Keep every root pose
            // and rotate large joint payloads fairly across subsequent snapshots.
            var frames = _joints.Values.ToArray();
            var remaining = LanUdpRoomTransport.SafeMtu - 64 - world.CalculateSize();
            for (var i = 0; i < frames.Length; i++)
            {
                var index = (_nextJoint + i) % frames.Length;
                var joint = frames[index];
                var size = joint.CalculateSize() + 3;
                if (size > remaining)
                {
                    _nextJoint = index;
                    break;
                }
                world.Joints.Add(joint);
                remaining -= size;
            }
        }
        return world;
    }

    public IReadOnlyList<P.PropPoseState> Props => _props;

    public bool Patch(P.PropPoseState prop, ref MatchStateSnapshot state)
    {
        if (_map != ArenaMapId.Arena7v7 || prop.Team > 1 || !Enum.IsDefined(prop.Device) || !Enum.IsDefined(prop.Operation)) return false;
        uint bit = 1u << ((int)prop.Team * 5 + (int)prop.Device);
        prop.Revision = ++_revision;
        if (prop.Operation == P.FieldOperation.PreviewHp)
        {
            return prop.Device switch
            {
                P.FieldDevice.Base => !prop.HasOutpostHp && prop.BaseHp is >= 0 and <= 10000,
                P.FieldDevice.Outpost => !prop.HasBaseHp && prop.OutpostHp is >= 0 and <= 1000,
                _ => false
            };
        }
        if (_engine != null && prop.Operation == P.FieldOperation.ResetAll)
        {
            _engine.SetDartGate(RefereeTeam.Red, false);
            _engine.SetDartGate(RefereeTeam.Blue, false);
        }
        else if (_engine != null && prop.Device == P.FieldDevice.Station &&
                 (prop.HasStationDoor || prop.Operation == P.FieldOperation.ResetDevice))
        {
            _engine.SetDartGate((RefereeTeam)prop.Team, prop.Operation == P.FieldOperation.Edit && prop.StationDoor >= 1);
            state = _engine.Publish(state);
        }
        if (_engine != null && (prop.Device == P.FieldDevice.Energy || prop.Operation == P.FieldOperation.ResetAll))
        {
            bool all = prop.Operation == P.FieldOperation.ResetAll;
            for (int team = 0; team < 2; team++)
            {
                if (!all && prop.Team != team) continue;
                if (prop.Operation is P.FieldOperation.NextStep or P.FieldOperation.ResumeAuto)
                {
                    if (!_engine.AdvanceRuneDemo(team, prop.Operation == P.FieldOperation.ResumeAuto)) return false;
                }
                else
                    _engine.SetRuneDevice(team, prop.HasEnergySpec ? prop.EnergySpec : null,
                        prop.HasEnergyMotion ? prop.EnergyMotion : null,
                        prop.Operation is P.FieldOperation.InteractStep or P.FieldOperation.InteractAuto,
                        all || prop.Operation == P.FieldOperation.ResetDevice, prop.Operation == P.FieldOperation.InteractStep);
            }
            state = _engine.Publish(state);
        }
        if (prop.Operation == P.FieldOperation.ResetAll)
        {
            foreach (var entry in _automaticHp) RestorePropHp(entry.Key.Team, entry.Key.Device, entry.Value, ref state);
            _automaticHp.Clear();
            _props.Clear();
            _manualOverrideMask = 0;
            return true;
        }
        if (prop.Operation == P.FieldOperation.ResetDevice)
        {
            if (_automaticHp.Remove((prop.Team, prop.Device), out int automaticHp)) RestorePropHp(prop.Team, prop.Device, automaticHp, ref state);
            _props.RemoveAll(p => p.Team == prop.Team && p.Device == prop.Device);
            _manualOverrideMask &= ~bit;
            return true;
        }
        _manualOverrideMask |= bit;
        bool blue = prop.Team == 1;
        if (prop.HasBaseHp) _automaticHp.TryAdd((prop.Team, P.FieldDevice.Base), blue ? state.Blue.BaseHp : state.Red.BaseHp);
        if (prop.HasOutpostHp) _automaticHp.TryAdd((prop.Team, P.FieldDevice.Outpost), blue ? state.Blue.OutpostHp : state.Red.OutpostHp);
        if (prop.HasBaseHp) Command(ref state, blue ? RefereeCommandKind.SetBlueBaseHp : RefereeCommandKind.SetRedBaseHp, null, prop.BaseHp);
        if (prop.HasOutpostHp) Command(ref state, blue ? RefereeCommandKind.SetBlueOutpostHp : RefereeCommandKind.SetRedOutpostHp, null, prop.OutpostHp);
        if (prop.HasOutpostHp && prop.OutpostHp == 0)
        {
            // A rebuild supersedes the manual color, even for late joiners replaying prop edits.
            prop.Operation = P.FieldOperation.ResetDevice;
            prop.ClearOutpostColor();
            prop.ClearOutpostHp();
            return true;
        }
        if (prop.HasOutpostHp) prop.OutpostHp = blue ? state.Blue.OutpostHp : state.Red.OutpostHp;
        // Replay durable values on join. Step/animation commands are delivered once on the reliable channel.
        RememberProp(_props, prop);
        return true;
    }

    internal static void RememberProp(List<P.PropPoseState> props, P.PropPoseState prop)
    {
        if (prop.Operation == P.FieldOperation.ResetAll) props.Clear();
        if (prop.Operation == P.FieldOperation.ResetDevice)
            props.RemoveAll(p => p.Team == prop.Team && p.Device == prop.Device);
        if (prop.Operation == P.FieldOperation.Edit)
        {
            var previous = props.FirstOrDefault(p => p.Team == prop.Team && p.Device == prop.Device &&
                p.HasCorePoseIndex == prop.HasCorePoseIndex && p.CorePoseIndex == prop.CorePoseIndex);
            if (previous == null) props.Add(prop.Clone());
            else previous.MergeFrom(prop);
        }
    }

    private void RestorePropHp(uint team, P.FieldDevice device, int hp, ref MatchStateSnapshot state)
    {
        var kind = device == P.FieldDevice.Base
            ? team == 0 ? RefereeCommandKind.SetRedBaseHp : RefereeCommandKind.SetBlueBaseHp
            : team == 0 ? RefereeCommandKind.SetRedOutpostHp : RefereeCommandKind.SetBlueOutpostHp;
        Command(ref state, kind, null, hp);
    }

    public bool Handle(uint id, P.NetEnvelope e, ref MatchStateSnapshot state, ulong joinSequence = 0)
    {
        if (id == 0 || state.Robots.Any(u => (uint)u.Slot == id && u.IsOnline && !u.IsRedCardEjected) != true)
        {
            return false;
        }
        if (state.Phase == MatchPhase.Finished && (e.FireShot != null || e.HitReport != null)) return false;
        var now = Environment.TickCount64;
        if (e.FireShot is { MuzzleVel: { } v, MuzzlePos: not null } shot && shot.ShooterId == id)
        {
            var key = (id, shot.ShotId);
            var speed = v.ToVector().Length();
            if (shot.ServerTimeMs != 0 && !CombatWire.IsFresh(shot.ServerTimeMs, CombatWire.Now)) return false;
            if (_shots.ContainsKey(key) || !float.IsFinite(speed) || speed <= 0 || !float.IsFinite(shot.MuzzlePos.ToVector().Length())) return false;
            if (state.Robots.First(u => (uint)u.Slot == id).Hp <= 0) return false;
            if (_engine is not null)
            {
                if (shot.AmmoType is not (P.AmmoType.Ammo17Mm or P.AmmoType.Ammo42Mm)) return false;
                var heavy = shot.AmmoType == P.AmmoType.Ammo42Mm;
                // A float velocity vector can land a few ulps above the configured muzzle speed.
                if (!_engine.TryFire(id, Math.Round(speed, 4), heavy, shot.ShotId, shot.ProtectHeat, shot.MeasuredDischarge).Allowed) return false;
                state = _engine.Publish(state);
                FlushEngineEvents(ref state);
            }
            else
            {
                state = state with { Robots = state.Robots.Select(u => u.RobotId == id
                    ? u with { AllowedAmmo = u.AllowedAmmo - 1, LastAcceptedShot = shot.ShotId } : u).ToArray() };
            }
            _shots[key] = (now, shot.AmmoType);
            if (_shots.Count > 512)
            {
                foreach (var old in _shots.Where(pair => now - pair.Value.Time > 10000).Select(pair => pair.Key).ToArray())
                {
                    _shots.Remove(old);
                    _hits.Remove(old);
                    _landed.Remove(old);
                }
            }
            return true;
        }
        if (e.RestingShots is { } batch)
        {
            var accepted = new P.RestingShots { MapId = (uint)_map, ResetSequence = state.ResetSequence };
            foreach (var floor in batch.Contacts.Take(20))
            {
                if (floor.ShooterId != id || floor.Position == null || !float.IsFinite(floor.Position.ToVector().Length())
                    || !_shots.TryGetValue((id, floor.ShotId), out var firedAt) || !_landed.Add((id, floor.ShotId))) continue;
                if (_resting.Count == 1500) _resting.Dequeue();
                floor.FiredAtMs = CombatWire.Now - (ulong)Math.Max(0, now - firedAt.Time);
                _resting.Enqueue(floor.Clone());
                accepted.Contacts.Add(floor);
            }
            e.RestingShots = accepted;
            return accepted.Contacts.Count != 0;
        }
        if (_engine is null) return false;
        if (e.HitReport is { HitWorldPos: not null } hit && hit.AttackerId == id)
        {
            var key = (id, hit.ShotId);
            if (!_shots.TryGetValue(key, out var fired) || now - fired.Time > 5000 || !_hits.Add(key) || !(hit.ImpactSpeed > 12)) return false;
            if (hit.TargetType == P.HitTargetType.HitTargetRune)
            {
                if (!_engine.HitPowerRune(id, hit.VictimId, hit.ArmorId, hit.HitPosXMm, hit.HitPosYMm,
                    hit.ImpactSpeed, fired.Ammo == P.AmmoType.Ammo17Mm && hit.AmmoType == fired.Ammo)) return false;
                state = _engine.Publish(state);
                FlushEngineEvents(ref state);
                return true;
            }
            var plate = (hit.VictimId, hit.ArmorId);
            var impact = fired.Time + (long)(hit.FlightTimeS * 1000);
            if (_plates.TryGetValue(plate, out long previous) && impact - previous < 50) return false;
            var defender = hit.VictimId < 100 ? RefereeTeam.Red : RefereeTeam.Blue;
            var damage = RuleSet2027.Get17MmRawDamage(hit.VictimId);
            switch (hit.VictimId)
            {
                case 11 or 111:
                    var previousHp = defender == RefereeTeam.Red ? state.Red.OutpostHp : state.Blue.OutpostHp;
                    var applied = _engine.ApplyOutpostDamage(defender, damage, id);
                    if (applied == 0) return false;
                    if (applied >= previousHp) ClearOutpostOverride(defender);
                    break;
                case 10 or 110:
                    if (_engine.ApplyBaseDamage(defender, damage, id) == 0) return false;
                    break;
                default:
                    if (_engine.ApplyRobotDamage(id, hit.VictimId, damage) == 0) return false;
                    break;
            }
            _plates[plate] = impact;
        }
        else if (e.PlayerAction is { } action && action.RobotId == id)
        {
            if (action.Action == P.PlayerActionType.PlayerActionChassisOverpower &&
                (action.Overpower is not { } trip || trip.MapId != (uint)_map || trip.ResetSequence != state.ResetSequence))
                return false;
            // A replacement pilot starts a fresh request stream for the same slot.
            if (action.ReqId == 0 || (_lastRequest.TryGetValue(id, out var last)
                && last.Pilot == joinSequence && last.Sequence >= action.ReqId)) return false;
            _lastRequest[id] = (joinSequence, action.ReqId);
            _engine.UpdateField(_positions, state.Robots);
            var robot = _engine.Snapshot.Robots.FirstOrDefault(r => r.RobotId == id);
            if (robot is null || state.Phase is MatchPhase.Finished or MatchPhase.Paused) return false;
            bool accepted = action.Action switch
            {
                P.PlayerActionType.PlayerActionChassisOverpower => ApplyChassisOverpower(id, ref state),
                P.PlayerActionType.PlayerActionSelectPracticeRune => _engine.SelectPracticeRune(id, action.Amount),
                P.PlayerActionType.PlayerActionTriggerPowerRune => _engine.TriggerPowerRune(id),
                P.PlayerActionType.PlayerActionBuyAmmo => _engine.BuyAmmo(id, robot.CanBuyHere, amount: action.Amount),
                P.PlayerActionType.PlayerActionRemoteAmmo => _engine.BuyAmmo(id, false, true, true),
                P.PlayerActionType.PlayerActionBuyHp => _engine.BuyRemoteHealth(id).Accepted,
                P.PlayerActionType.PlayerActionConfirmRespawn => state.Format == MatchFormat.Rmul1v1
                    ? _engine.RespawnOutsideMatch(id) : _engine.BeginRespawn(id),
                P.PlayerActionType.PlayerActionBuyRespawn => _engine.BuyRespawn(id).Accepted,
                P.PlayerActionType.PlayerActionSelectPerformance => _engine.SetPerformance(id,
                    (ChassisPriority)action.ChassisPriority, (WeaponPriority)action.WeaponPriority),
                _ => false
            };
            if (!accepted) return false;
        }
        else return false;
        state = _engine.Publish(state);
        FlushEngineEvents(ref state);
        return true;
    }

    private bool ApplyChassisOverpower(uint id, ref MatchStateSnapshot state)
    {
        var unit = state.Robots.First(r => r.RobotId == id);
        if (_engine is null || !_engine.ApplyChassisOverpower(unit, out var penalized)) return false;
        state = state with { Robots = state.Robots.Select(r => r.RobotId == id ? penalized : r).ToArray() };
        return true;
    }

    public P.FloorAmmoHeatmap Floor()
    {
        var heatmap = new FloorAmmoHeatmap();
        foreach (var contact in _resting)
        {
            int x = Math.Clamp((int)MathF.Floor(contact.Position.X + 14), 0, 27);
            int y = Math.Clamp((int)MathF.Floor(contact.Position.Y + 7.5f), 0, 14);
            heatmap.Add(x, y);
        }
        var result = new P.FloorAmmoHeatmap { Cells = ByteString.CopyFrom(heatmap.Cells) };
        result.Contacts.Add(_resting);
        return result;
    }
}
