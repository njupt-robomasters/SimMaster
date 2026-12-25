using System.Numerics;
using SimMaster.Core;
using SimMaster.Referee;

namespace SimMaster.Physics;

public enum RobotFieldState
{
    NotSpawned,
    ActiveOnline,
    OfflineOnField,
    EjectedOnField
}

public sealed class FieldRobotEntry
{
    public RobotSlotId Slot { get; }
    public string Id { get; }
    public int Team { get; }
    public IdealRobotController Controller { get; internal set; }
    public RobotFieldState State { get; internal set; }

    public int SpawnOrder { get; internal init; }
    public bool LightsOn => State == RobotFieldState.ActiveOnline;
    public bool CanAcceptControl => State == RobotFieldState.ActiveOnline;

    internal FieldRobotEntry(RobotSlotId slot, string id, int team, IdealRobotController controller, RobotFieldState state)
    {
        Slot = slot;
        Id = id;
        Team = team;
        Controller = controller;
        State = state;
    }
}

/// <summary>
/// Authoritative on-field robot lifecycle & unified MuJoCo multi-robot physics manager:
/// - All spawned robots (online + offline/ejected unlit) + 7V7 dynamic props run inside one single MujocoArenaPhysicsWorld.
/// - NotSpawned: never logged in -> parked out of bounds, zero contact cost.
/// - ActiveOnline: first login spawns at official base-front/box spawn with lightsOn=true & overlap-safe separation.
/// - OfflineOnField / EjectedOnField: keeps its physical chassis on-field with lightsOn=false, no control.
/// - ResetMatch: clears ALL offline empty robots and resets ONLY currently online players to default official spawns.
/// </summary>
public sealed class ArenaRobotLifecycleManager
{
    private readonly Dictionary<RobotSlotId, FieldRobotEntry> _entries = new();
    private readonly Dictionary<RobotSlotId, RobotDriveInput> _stepInputs = new();
    private ArenaMapId _mapId = ArenaMapId.Arena7v7;
    private MujocoArenaPhysicsWorld? _world;
    private float _accumulator;

    public ArenaMapId ActiveMap => _mapId;
    public MujocoArenaPhysicsWorld? ActiveWorld => _world;
    public int SpawnedCount => _entries.Count;
    public IReadOnlyCollection<FieldRobotEntry> Entries => _entries.Values;

    public void ConfigureWorld(ArenaMapId mapId, MujocoArenaPhysicsWorld world, bool clearExisting = false)
    {
        var previous = _world;
        if (!clearExisting && previous == world && mapId == _mapId) return;
        if (!clearExisting && previous != null && mapId == _mapId)
        {
            // Rebuilding a mixed layout must not respawn the other seats.
            foreach (var (slot, entry) in _entries)
            {
                if (!previous.TryGetRobotState(slot, out var pose))
                {
                    _entries.Remove(slot);
                    continue;
                }
                var package = world.PackageFor(slot);
                if (entry.Controller.Package.ProfileId != package.ProfileId)
                {
                    // Keep this seat's pose and spawn order, but initialize joints from its new package.
                    var replacement = new IdealRobotController(package, world, slot);
                    world.RestoreVehiclePose(slot, pose);
                    replacement.SyncFromPhysics();
                    entry.Controller = replacement;
                    continue;
                }
                entry.Controller.SetWorld(world, pose.FootPosition, pose.ChassisYawRad);
                previous.TransferRobotTo(world, slot);
                entry.Controller.SyncFromPhysics();
            }
        }
        else _entries.Clear();
        previous?.ClearAllRobots();
        _accumulator = 0f;
        _mapId = mapId;
        _world = world;
    }

    public bool TryGetEntry(RobotSlotId slot, out FieldRobotEntry entry) =>
        _entries.TryGetValue(slot, out entry!);

    public RobotFieldState GetState(RobotSlotId slot) =>
        _entries.TryGetValue(slot, out var e) ? e.State : RobotFieldState.NotSpawned;

    public bool HasSpawned(RobotSlotId slot) => _entries.ContainsKey(slot);

    public RobotSlotId? GetFirstSpawnedSlot()
    {
        if (_entries.Count == 0) return null;
        return _entries.Keys.OrderBy(s => (int)s).First();
    }

    public bool IsSlotAliveOnField(RobotSlotId slot, MatchStateSnapshot? match = null)
    {
        if (!_entries.TryGetValue(slot, out var entry)) return false;
        if (entry.State != RobotFieldState.ActiveOnline) return false;
        if (match?.Robots is not null)
        {
            var unit = match.Robots.FirstOrDefault(u => u.Slot == slot);
            if (unit is not null && (unit.IsRedCardEjected || unit.Hp <= 0))
                return false;
        }
        return true;
    }

    public IReadOnlyList<RobotSlotId> GetAliveOnlineSlotsOrdered(MatchStateSnapshot? match = null)
    {
        if (_entries.Count == 0) return Array.Empty<RobotSlotId>();
        return _entries.Keys
            .OrderBy(s => (int)s)
            .Where(s => IsSlotAliveOnField(s, match))
            .ToList();
    }

    public RobotSlotId? GetFirstAliveSlot(MatchStateSnapshot? match = null)
    {
        if (_entries.Count == 0) return null;
        foreach (var slot in _entries.Keys.OrderBy(s => (int)s))
        {
            if (IsSlotAliveOnField(slot, match))
                return slot;
        }
        return null;
    }

    public RobotSlotId? GetNextAliveSlot(RobotSlotId? current, MatchStateSnapshot? match = null)
    {
        if (_entries.Count == 0) return null;
        var alive = _entries.Keys
            .OrderBy(s => (int)s)
            .Where(s => IsSlotAliveOnField(s, match))
            .ToList();
        if (alive.Count == 0) return null;
        if (!current.HasValue) return alive[0];
        var idx = alive.IndexOf(current.Value);
        return idx < 0 ? alive[0] : alive[(idx + 1) % alive.Count];
    }

    public RobotSlotId? GetNextSpawnedSlot(RobotSlotId? current)
    {
        if (_entries.Count == 0) return null;
        var ordered = _entries.Keys.OrderBy(s => (int)s).ToList();
        if (!current.HasValue) return ordered[0];
        var idx = ordered.IndexOf(current.Value);
        return idx < 0 ? ordered[0] : ordered[(idx + 1) % ordered.Count];
    }

    /// <summary>
    /// Only a live match keeps disconnected chassis on the field.
    /// </summary>
    public void SyncFromRoom(RoomSnapshot room, ArenaMapId mapId, MujocoArenaPhysicsWorld world)
    {
        ConfigureWorld(mapId, world);

        var onlineSlots = new HashSet<RobotSlotId>();
        var ejectedSlots = room.MatchState?.Robots?.Where(u => u.IsRedCardEjected).Select(u => u.Slot).ToHashSet() ?? [];
        foreach (var member in (room.Members ?? []).OrderBy(m => m.JoinSequence))
        {
            var slot = member.RobotSlot;
            if (slot == RobotSlotId.Spectator) continue;
            if (!member.IsOnline)
            {
                if (room.MatchState?.IsPractice == false) EnsureSpawned(slot, RobotFieldState.OfflineOnField);
                continue;
            }
            if (!onlineSlots.Add(slot)) continue;
            var entry = EnsureSpawned(slot);
            entry.State = ejectedSlots.Contains(slot) ? RobotFieldState.EjectedOnField : RobotFieldState.ActiveOnline;
        }

        // Late joiners also need bodies for robots whose operator returned to spectating.
        if (room.MatchState is { IsPractice: false } match)
            foreach (var unit in match.Robots)
                if (unit.HasEverJoined && !unit.IsOnline) EnsureSpawned(unit.Slot, RobotFieldState.OfflineOnField);

        foreach (var (slot, entry) in _entries)
        {
            if (onlineSlots.Contains(slot)) continue;
            if (room.MatchState?.IsPractice == true)
            {
                world.ReleaseRobot(slot);
                _entries.Remove(slot);
                continue;
            }
            entry.State = ejectedSlots.Contains(slot)
                ? RobotFieldState.EjectedOnField
                : RobotFieldState.OfflineOnField;
        }
    }

    /// <summary>
    /// Official Match Reset: removes ALL offline/empty robots and resets ONLY currently online players
    /// back to their default official base-front/box spawn poses with lights ON.
    /// </summary>
    public void ResetMatch(RoomSnapshot room, ArenaMapId mapId, MujocoArenaPhysicsWorld world)
    {
        if (!ReferenceEquals(_world, world)) _world?.ClearAllRobots();
        _mapId = mapId;
        _world = world;
        _entries.Clear();
        _accumulator = 0f;
        world.ClearAllRobots();

        SyncFromRoom(room, mapId, world);
    }

    public FieldRobotEntry EnsureSpawnedForVerification(RobotSlotId slot, RobotFieldState initialState = RobotFieldState.ActiveOnline) =>
        EnsureSpawned(slot, initialState);

    private FieldRobotEntry EnsureSpawned(RobotSlotId slot, RobotFieldState initialState = RobotFieldState.ActiveOnline)
    {
        if (_entries.TryGetValue(slot, out var existing))
            return existing;
        if (_world is null)
            throw new InvalidOperationException("ArenaRobotLifecycleManager has no configured MujocoArenaPhysicsWorld.");

        // Reuse vacant spawn positions without changing existing vehicles’ return targets.
        int teamIndex = (int)slot < 100 ? 0 : 1;
        int order = 0;
        while (_entries.Values.Any(e => e.Team == teamIndex && e.SpawnOrder == order)) order++;
        var (id, team, posXZ, yawRad) = IdealRobotController.GetOfficialSpawn(_mapId, slot, order);
        var ctrl = new IdealRobotController(_world.PackageFor(slot), _world, slot);
        ctrl.ResetPose(posXZ, yawRad);
        var created = new FieldRobotEntry(slot, id, team, ctrl, initialState) { SpawnOrder = order };
        _entries[slot] = created;
        return created;
    }

    public void SyncProps(FieldPropsStateSnapshot props, double runeAngle = 0)
    {
        _world?.SyncProps(props, runeAngle);
    }

    /// <summary>
    /// Steps all spawned robots (active + offline/ejected unlit) together inside the single MuJoCo world.
    /// </summary>
    public void StepAll(
        float frameDtSeconds,
        RobotSlotId localControlledSlot,
        bool allowLocalDrive,
        in RobotDriveInput localInput)
    {
        if (_entries.Count == 0 || _world is null) return;

        var dt = Math.Clamp(frameDtSeconds, 0f, 0.1f);
        _accumulator += dt;
        var steps = 0;
        var stepInput = localInput;
        while (_accumulator >= IdealRobotController.FixedStepSec && steps < 12)
        {
            StepSingleSubstep(IdealRobotController.FixedStepSec, localControlledSlot, allowLocalDrive, in stepInput);
            stepInput = stepInput with { JumpJustPressed = false };
            _accumulator -= IdealRobotController.FixedStepSec;
            steps++;
        }

        if (steps == 0 && dt > 1e-5f)
        {
            StepSingleSubstep(dt, localControlledSlot, allowLocalDrive, in stepInput);
            _accumulator = 0f;
        }
    }

    public void StepFixedSubstep(
        float dtSeconds,
        RobotSlotId localControlledSlot,
        bool allowLocalDrive,
        in RobotDriveInput localInput)
    {
        if (_entries.Count == 0 || _world is null) return;
        StepSingleSubstep(dtSeconds, localControlledSlot, allowLocalDrive, in localInput);
    }

    private void StepSingleSubstep(
        float stepDt,
        RobotSlotId localControlledSlot,
        bool allowLocalDrive,
        in RobotDriveInput localInput)
    {
        if (_world is null) return;
        _stepInputs.Clear();
        foreach (var (slot, entry) in _entries)
        {
            var canDriveThis = allowLocalDrive && slot == localControlledSlot && entry.CanAcceptControl;
            _stepInputs[slot] = canDriveThis ? localInput : default;
        }

        _world.StepWorld(stepDt, _stepInputs);

        foreach (var entry in _entries.Values)
            entry.Controller.SyncFromPhysics();
    }

    private static RobotLedState ResolveLedState(RobotFieldState state, RobotMatchUnitState? unit, ModuleHealth modules)
    {
        if (state == RobotFieldState.EjectedOnField || unit is { IsRedCardEjected: true })
            return RobotLedState.Penalty;
        if (unit is { IsAlive: false })
            return unit.RespawnTotalSeconds > 0 ? RobotLedState.Respawning : RobotLedState.Off;
        if (modules == ModuleHealth.Offline || state == RobotFieldState.OfflineOnField
            || unit is { IsLoggedOut: true } or { HasEverJoined: true, IsOnline: false })
            return RobotLedState.Offline;
        if (unit is null) return modules == ModuleHealth.Warning ? RobotLedState.Warning : RobotLedState.Normal;
        if (unit.YellowWindowSeconds > 0 || unit.ScreenBlockSeconds > 0 || unit.ChassisCutSeconds > 0
            || unit.IsMatchFireLocked || unit.FireLockRemainingSeconds > 0)
            return RobotLedState.Penalty;
        if (modules == ModuleHealth.Warning || unit.IsHeatLocked || unit.IsFireLocked || unit.IsFpvDisabled)
            return RobotLedState.Warning;

        // Match the referee's strongest defense minus vulnerability, without allocating per frame.
        bool boosted = false;
        double defense = 0, vulnerability = 0;
        foreach (var buff in unit.Buffs)
        {
            if (!buff.IsSustainedActive && buff.RemainingSeconds <= 0) continue;
            switch (buff.Kind)
            {
                case RefereeBuffKind.Healing when buff.Value > 0:
                    return RobotLedState.Healing;
                case RefereeBuffKind.CoolingBonus when buff.Value > 0:
                case RefereeBuffKind.CoolingMultiplier or RefereeBuffKind.Attack when buff.Value > 1:
                    boosted = true;
                    break;
                case RefereeBuffKind.Defense: defense = Math.Max(defense, buff.Value); break;
                case RefereeBuffKind.Vulnerability: vulnerability = Math.Max(vulnerability, buff.Value); break;
            }
        }
        if (unit.InvulnerableRemainingSeconds > 0) return RobotLedState.Invulnerable;
        return boosted || defense > vulnerability ? RobotLedState.Buff : RobotLedState.Normal;
    }

    public IReadOnlyList<RobotRenderPoseSnapshot> BuildRenderSnapshots(
        CameraMode mode,
        RobotSlotId observedSlot,
        MatchStateSnapshot? match = null,
        bool isLoggedInPlayer = false,
        bool allowOverheadHealthBars = true,
        RobotSlotId localSlot = RobotSlotId.Spectator,
        ModuleHealth modules = ModuleHealth.Normal)
    {
        if (mode == CameraMode.OrbitMenu || _entries.Count == 0) return Array.Empty<RobotRenderPoseSnapshot>();
        var list = new List<RobotRenderPoseSnapshot>(_entries.Count);
        foreach (var entry in _entries.Values)
        {
            var isObservedFpv = mode == CameraMode.Fpv && entry.Slot == observedSlot;
            var desc = RobotRoster2027.FindDescriptor(entry.Slot);
            var unitNum = desc?.Number ?? ((int)entry.Slot % 100);
            var defaultMaxHp = RobotRoster2027.GetDefaultMaxHpForMap(_mapId, entry.Slot);
            var unit = match?.Robots.FirstOrDefault(u => u.Slot == entry.Slot);
            var ledState = ResolveLedState(entry.State, unit, entry.Slot == localSlot ? modules : ModuleHealth.Normal);
            var lightsOn = entry.State == RobotFieldState.ActiveOnline && unit is not { IsAlive: false }
                && ledState != RobotLedState.Offline;
            var progress = unit is { IsAlive: false, RespawnTotalSeconds: > 0 }
                ? (float)Math.Clamp(1 - unit.RespawnRemainingSeconds / unit.RespawnTotalSeconds, 0, 1) : 0;
            var showBar = entry.State != RobotFieldState.OfflineOnField && (!isLoggedInPlayer || allowOverheadHealthBars) && !isObservedFpv;
            list.Add(entry.Controller.ToRenderPose(
                id: entry.Id,
                slot: entry.Slot,
                team: entry.Team,
                hidePitchInFpv: isObservedFpv,
                lightsOn: lightsOn,
                unitNumber: unitNum,
                hp: unit?.Hp ?? defaultMaxHp,
                maxHp: Math.Max(1, unit?.MaxHp ?? defaultMaxHp),
                showHealthBar: showBar,
                ledState: ledState, respawnProgress: progress));
        }
        return list;
    }
}
