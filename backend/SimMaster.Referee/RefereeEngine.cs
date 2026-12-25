using L = SimMaster.Core.LocalizationService;
using SimMaster.Core;

namespace SimMaster.Referee;

/// <summary>
/// Deterministic 2027 match state machine. Callers provide authoritative hit reports,
/// control-area occupancy, and lifecycle events from the shared simulation world.
/// </summary>
public sealed partial class RefereeEngine
{
    public event Action<uint, int, int>? SupplyDelivered;


    private const double OutOfCombatDelaySeconds = 6.0;

    private sealed class TeamState(RefereeTeam team, int gold, int control, int baseHp, int outpostHp)
    {
        public RefereeTeam Team { get; } = team;
        public int Gold { get; set; } = gold;
        public double Control { get; set; } = control;
        public int BaseHp { get; set; } = baseHp;
        public int OutpostHp { get; set; } = outpostHp;
        public long DamageDealt { get; set; }
        public int CompensationSteps { get; set; }
        public int AmmoPurchased { get; set; }
        public double? DartWindowSeconds { get; set; }
        public long AmmoFired { get; set; }
        public double? FirstDamageTime { get; set; }
        public double? FirstShotTime { get; set; }
    }

    private sealed class RobotState(uint id, RefereeTeam team, InfantryAttributes attributes, int ammo)
    {
        public uint Id { get; } = id;
        public RefereeTeam Team { get; } = team;
        public int Hp { get; set; } = attributes.MaxHp;
        public int MaxHp { get; set; } = attributes.MaxHp;
        public double Heat { get; set; }
        public int HeatLimit { get; set; } = attributes.HeatLimit;
        public double CoolingPerSecond { get; set; } = attributes.CoolingPerSecond;
        public int ChassisPowerWatts { get; set; } = attributes.ChassisPowerWatts;
        public int AllowedAmmo { get; set; } = ammo;
        public int SentryMinutesCollected { get; set; }
        public int ReserveAmmo { get; set; }
        public double CaptureSeconds { get; set; }
        public double CaptureHoldSeconds { get; set; }
        public int Level { get; set; } = 1;
        public double Experience { get; set; }
        public bool Participated { get; set; } = true;
        public bool AtSupply { get; set; }
        public bool CanBuyHere { get; set; }
        public ulong RfidMask { get; set; }
        public bool IsInfantry => Id % 100 is 3 or 4;
        public bool CanGainExperience => IsInfantry;
        public bool Ejected { get; set; }
        public long Damage { get; set; }
        public int Kills { get; set; }
        public bool IsOnline { get; set; } = true;
        public bool IsFireLocked => MatchLockActive || HeatLockActive || FireLockRemaining > 0;
        public bool IsFpvDisabled => HeatLockActive;
        public double FireLockTotal { get; set; }
        public double HeatAtLock { get; set; }
        public uint LastAcceptedShot { get; set; }
        public bool HeatLockActive { get; set; }
        public bool MatchLockActive { get; set; }
        public double FireLockRemaining { get; set; }
        public double RespawnRemaining { get; set; }
        public double RespawnTotal { get; set; }
        public double InvulnerableRemaining { get; set; }
        public double InvulnerableTotal { get; set; }
        public double InvulnerableElapsed { get; set; }
        public bool InvulnerableFromReadBarRespawn { get; set; }
        public double WeaknessRemaining { get; set; }
        public double WeaknessTotal { get; set; }
        public double RespawnPowerBoostRemaining { get; set; }
        public double? LastCombatActionTime { get; set; }
        public double OfflineDamageAccumulator { get; set; }
        public double HealingAccumulator { get; set; }
        public double PendingAmmoDelay { get; set; }
        public int PendingAmmo { get; set; }
        public double PendingHealDelay { get; set; }
        public int PendingHealCost { get; set; }
        public int PendingHealAmount { get; set; }
        public int RespawnCount { get; set; }
        public ChassisPriority ChassisPriority { get; set; } = ChassisPriority.Health;
        public WeaponPriority WeaponPriority { get; set; } = WeaponPriority.Cooling;
        public List<RefereeBuff> Buffs { get; } = [];
        public bool IsAlive => Hp > 0;
    }

    private sealed class ControlZone(int id)
    {
        public int Id { get; } = id;
        public RefereeTeam? Owner { get; set; }
        public double RedProgress { get; set; }
        public double BlueProgress { get; set; }
        public bool RedActive { get; set; }
        public bool BlueActive { get; set; }
    }

    private sealed class Territory(RefereeTeam team, RefereeTerritoryKind kind)
    {
        public RefereeTeam Team { get; } = team;
        public RefereeTerritoryKind Kind { get; } = kind;
        public RefereeTeam Controller => TemporaryOwner ?? FullOwner;
        public bool FullyControlledBy(RefereeTeam side) => TemporaryOwner is null && FullOwner == side;
        public bool Active(RefereeTeam side) => side == RefereeTeam.Red ? RedActive : BlueActive;
        public RefereeTeam FullOwner { get; set; } = team;
        public RefereeTeam? TemporaryOwner { get; set; }
        public RefereeTeam? HighGroundHolder { get; set; }
        public double CaptureProgress { get; set; }
        public double FullControlProgress { get; set; }
        public bool RedActive { get; set; }
        public bool BlueActive { get; set; }
    }

    private readonly RuleSet2027 _rules;
    private readonly Dictionary<uint, RobotState> _robots = new();
    private TeamState _red;
    private TeamState _blue;
    private readonly List<ControlZone> _controlZones = [];
    private readonly List<Territory> _territories = [];
    private readonly Queue<RoomEvent> _pendingEvents = new();
    private double _heatAccumulator;
    private readonly bool[] _baseShields = new bool[2];
    private MatchPhase _phase = MatchPhase.Waiting;
    private MatchPhase _pausedFrom = MatchPhase.Running;
    private bool IsPractice => (_phase == MatchPhase.Paused ? _pausedFrom : _phase)
        is MatchPhase.Waiting or MatchPhase.Preparation or MatchPhase.SelfCheck or MatchPhase.Countdown;
    private double _phaseRemaining;
    private double _matchElapsed;
    private double _matchRemaining;
    private RefereeTeam? _winner;
    private MatchWinReason _winReason = MatchWinReason.None;
    private bool _aborted;
    private int _outpostSpinStoppedMask;
    private readonly int[] _rebuildCounts = new int[2];

    public RefereeEngine(MatchFormat format)
    {
        _rules = RuleSet2027.For(format);
        InitializeRound();
    }

    [System.Diagnostics.CodeAnalysis.MemberNotNull(nameof(_red), nameof(_blue))]
    private void InitializeRound()
    {
        InitializeRune();
        var format = Format;
        _red = new TeamState(RefereeTeam.Red, _rules.InitialGold, _rules.InitialControl, _rules.BaseHp, _rules.OutpostHp);
        _blue = new TeamState(RefereeTeam.Blue, _rules.InitialGold, _rules.InitialControl, _rules.BaseHp, _rules.OutpostHp);
        for (var zone = 0; zone < _rules.ControlZoneCount; zone++)
            _controlZones.Add(new ControlZone(zone));

        if (format == MatchFormat.Rmuc7v7)
        {
            _territories.Add(new Territory(RefereeTeam.Red, RefereeTerritoryKind.Outpost));
            _territories.Add(new Territory(RefereeTeam.Blue, RefereeTerritoryKind.Outpost));
            _territories.Add(new Territory(RefereeTeam.Red, RefereeTerritoryKind.Base));
            _territories.Add(new Territory(RefereeTeam.Blue, RefereeTerritoryKind.Base));
        }

        foreach (var (id, team) in CreateRobotRoster(format))
        {
            var attributes = id % 100 == 7 ? new InfantryAttributes(400, 100, 260, 30) : _rules.GetInfantryAttributes(1);
            var ammo = _rules.InitialAmmo;
            if (id % 100 == 7) ammo = format == MatchFormat.Rmuc7v7 ? 300 : 750;
            _robots.Add(id, new RobotState(id, team, attributes, ammo));
        }
        _matchRemaining = _rules.MatchSeconds;
    }

    public MatchFormat Format => _rules.Format;
    public MatchPhase Phase => _phase;
    public MatchStateSnapshot Snapshot => CreateSnapshot();
    public bool IsOutpostRotationStopped(RefereeTeam team) => (_outpostSpinStoppedMask & (team == RefereeTeam.Red ? 1 : 2)) != 0;

    public IReadOnlyList<RoomEvent> DrainEvents()
    {
        if (_pendingEvents.Count == 0) return Array.Empty<RoomEvent>();
        var items = _pendingEvents.ToArray();
        _pendingEvents.Clear();
        return items;
    }

    private void EmitEvent(RoomMessage text, RoomEventSeverity severity = RoomEventSeverity.Info, int targetTeam = 0)
    {
        if (!text.IsEmpty)
            _pendingEvents.Enqueue(new RoomEvent(DateTimeOffset.UtcNow.ToUnixTimeMilliseconds(), text, severity, targetTeam));
    }

    public bool StartMatch()
    {
        if (_phase != MatchPhase.Waiting)
            return false;
        _phase = MatchPhase.Preparation;
        ResetPracticeRune();
        _phaseRemaining = _rules.PreparationSeconds;
        return true;
    }

    public void Pause()
    {
        if (_phase == MatchPhase.Running)
            _phase = MatchPhase.Paused;
    }

    public void Resume()
    {
        if (_phase == MatchPhase.Paused)
            _phase = MatchPhase.Running;
    }

    public bool NeedsFieldTick => Format == MatchFormat.Rmuc7v7 || _controlZones.Any(z => z.RedProgress > 0 || z.BlueProgress > 0)
        || _territories.Any(t => t.TemporaryOwner.HasValue || t.FullOwner != t.Team || t.CaptureProgress > 0)
        || _enemyVisit.Any(seconds => seconds > 0 && seconds < 10)
        || _robots.Values.Any(r => r.RespawnRemaining > 0 || r.PendingAmmoDelay > 0 || r.PendingHealDelay > 0 ||
            r.Buffs.Count > 0 || OutOfCombatRemaining(r) > 0.0 || r.InvulnerableRemaining > 0.0 || r.WeaknessRemaining > 0.0 || r.RespawnPowerBoostRemaining > 0.0);

    public void Advance(double elapsedSeconds)
    {
        if (elapsedSeconds <= 0.0 || !double.IsFinite(elapsedSeconds) || _phase == MatchPhase.Paused)
            return;
        var remaining = elapsedSeconds;
        while (remaining > 1e-9)
        {
            var timed = _phase is not (MatchPhase.Waiting or MatchPhase.Finished);
            var step = _phase == MatchPhase.Finished ? remaining : Math.Min(remaining, 0.05);
            if (Format == MatchFormat.Rmuc7v7 && _phase != MatchPhase.Finished) step = SplitAtFieldBoundary(step);
            if (timed) step = Math.Min(step, Math.Max(0, _phaseRemaining));
            _fieldClockSeconds += step;
            if (_phase == MatchPhase.Running)
                AdvanceRunning(step);
            else
            {
                if (IsPractice) AdvanceField(step);
                AdvanceRobotTimers(step);
                if (IsPractice) AdvanceTerritories(step);
                AdvanceHeat(step);
            }
            AdvanceRune(step);
            UpdateOpportunities();
            remaining -= step;
            if (!timed || _phase == MatchPhase.Finished) continue;
            _phaseRemaining = Math.Max(0, _phaseRemaining - step);
            if (_phaseRemaining <= 1e-9) AdvancePhase();
        }
    }

    public void SetControlZoneOccupancy(int zoneId, bool redActive, bool blueActive)
    {
        var zone = _controlZones.FirstOrDefault(item => item.Id == zoneId);
        if (zone is null)
            return;
        zone.RedActive = redActive;
        zone.BlueActive = blueActive;
    }

    public void SetTerritoryPointOccupancy(RefereeTeam team, RefereeTerritoryKind kind, bool active)
    {
        var territory = _territories.FirstOrDefault(item => item.Team == team && item.Kind == kind);
        if (territory is null)
            return;
        if (team == RefereeTeam.Red)
            territory.RedActive = active;
        else
            territory.BlueActive = active;
    }

    public void SetBaseShield(RefereeTeam team, bool enabled) => _baseShields[team == RefereeTeam.Red ? 0 : 1] = enabled;

    public double GetLogisticsLambda(RefereeTeam team)
    {
        var current = GetTeam(team);
        return RuleSet2027.GetLogisticsLambda(_rules.BaseHp - current.BaseHp);
    }

    public bool IsBaseInvulnerable(RefereeTeam team) => IsBaseInvulnerableCore(team);

    public RefereeTeam? DetermineWinner()
    {
        if (_winner.HasValue)
            return _winner;
        _winner = _phase == MatchPhase.Running ? DetermineImmediateWinner()
            : _phase == MatchPhase.Finished ? DetermineTimedWinner()
            : null;
        return _winner;
    }

    private static (double Defense, double CoolingMultiplier, double CoolingBonus, double Vulnerability) GetEffectiveBuffs(RobotState robot)
    {
        var defense = robot.Buffs.Where(buff => buff.Kind == RefereeBuffKind.Defense).Select(buff => buff.Value).DefaultIfEmpty(0.0).Max();
        var coolingMultiplier = robot.Buffs.Where(buff => buff.Kind == RefereeBuffKind.CoolingMultiplier).Select(buff => buff.Value).DefaultIfEmpty(1.0).Max();
        var coolingBonus = robot.Buffs.Where(buff => buff.Kind == RefereeBuffKind.CoolingBonus).Select(buff => buff.Value).DefaultIfEmpty(0.0).Max();
        var vulnerability = robot.Buffs.Where(buff => buff.Kind == RefereeBuffKind.Vulnerability).Select(buff => buff.Value).DefaultIfEmpty(0.0).Max();
        return (defense, coolingMultiplier, coolingBonus, vulnerability);
    }

    private double GetAttackMultiplier(RobotState robot) =>
        robot.Buffs.Where(buff => buff.Kind == RefereeBuffKind.Attack).Select(buff => buff.Value).DefaultIfEmpty(1.0).Max();

    private bool IsOutOfCombat(RobotState robot) => OutOfCombatRemaining(robot) <= 1e-8;

    private double OutOfCombatRemaining(RobotState robot)
    {
        if (_phase == MatchPhase.Finished || !robot.LastCombatActionTime.HasValue)
            return 0.0;
        var elapsed = FieldTime - robot.LastCombatActionTime.Value;
        if (elapsed < 0.0) return 0.0;
        return Math.Clamp(OutOfCombatDelaySeconds - elapsed, 0.0, OutOfCombatDelaySeconds);
    }

    private static int EffectiveChassisPowerWatts(RobotState robot) =>
        robot.RespawnPowerBoostRemaining > 0.0
            ? Math.Min(200, robot.ChassisPowerWatts * 2)
            : robot.ChassisPowerWatts;

    private bool IsBaseInvulnerableCore(RefereeTeam team) =>
        _baseShields[team == RefereeTeam.Red ? 0 : 1] ||
        (_rules.Format == MatchFormat.Rmuc7v7 && _territories.Any(territory => territory.Kind == RefereeTerritoryKind.Outpost
            && territory.Team == team && territory.FullyControlledBy(team)));

    private TeamState GetTeam(RefereeTeam team) => team == RefereeTeam.Red ? _red : _blue;

    private void StopOutpostRotation(params RefereeTeam[] teams)
    {
        foreach (var team in teams)
            _outpostSpinStoppedMask |= team == RefereeTeam.Red ? 1 : 2;
    }

    private static IEnumerable<(uint Id, RefereeTeam Team)> CreateRobotRoster(MatchFormat format)
    {
        yield return (3, RefereeTeam.Red);
        yield return (103, RefereeTeam.Blue);
        if (format == MatchFormat.Rmul1v1) yield break;
        if (format == MatchFormat.Rmuc7v7)
        {
            yield return (4, RefereeTeam.Red);
            yield return (104, RefereeTeam.Blue);
        }
        yield return (7, RefereeTeam.Red);
        yield return (107, RefereeTeam.Blue);
    }

    private static RefereeTeam Opposite(RefereeTeam team) => team == RefereeTeam.Red ? RefereeTeam.Blue : RefereeTeam.Red;

    private static RefereeTeam? Later(double? red, double? blue)
    {
        if (red is null) return blue is null ? null : RefereeTeam.Red;
        if (blue is null) return RefereeTeam.Blue;
        return red == blue ? null : red > blue ? RefereeTeam.Red : RefereeTeam.Blue;
    }

    private static RefereeTeam? Earlier(double? red, double? blue)
    {
        if (red is null) return blue is null ? null : RefereeTeam.Blue;
        if (blue is null) return RefereeTeam.Red;
        return red == blue ? null : red < blue ? RefereeTeam.Red : RefereeTeam.Blue;
    }
}
