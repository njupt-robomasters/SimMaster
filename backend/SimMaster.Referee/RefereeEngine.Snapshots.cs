using L = SimMaster.Core.LocalizationService;
using SimMaster.Core;

namespace SimMaster.Referee;

public sealed partial class RefereeEngine
{
    public void SynchronizeFromRoomSnapshot(MatchStateSnapshot snapshot, bool reviveAll = false, RobotSlotId? reviveSlot = null)
    {
        ArgumentNullException.ThrowIfNull(snapshot);
        if (_phase != snapshot.Phase && snapshot.Phase is MatchPhase.Preparation or MatchPhase.SelfCheck or MatchPhase.Countdown)
            ResetPracticeRune();
        _phase = snapshot.Phase;
        _pausedFrom = snapshot.PausedFromPhase;
        _phaseRemaining = Math.Max(0.0, snapshot.RemainingSeconds);
        _matchRemaining = Math.Clamp(snapshot.MatchRemainingSeconds, 0, _rules.MatchSeconds);
        _matchElapsed = _rules.MatchSeconds - _matchRemaining;
        UpdateOpportunities();
        _red.Gold = snapshot.Red.Gold;
        _blue.Gold = snapshot.Blue.Gold;
        if (Format == MatchFormat.Rmul3v3)
        {
            if ((int)Math.Ceiling(_red.Control) != snapshot.Red.Control) _red.Control = snapshot.Red.Control;
            if ((int)Math.Ceiling(_blue.Control) != snapshot.Blue.Control) _blue.Control = snapshot.Blue.Control;
        }
        if (Format == MatchFormat.Rmuc7v7)
        {
            _minimumBaseHp[0] = Math.Min(_minimumBaseHp[0], snapshot.Red.BaseHp);
            _minimumBaseHp[1] = Math.Min(_minimumBaseHp[1], snapshot.Blue.BaseHp);
        }
        _red.BaseHp = snapshot.Red.BaseHp;
        _blue.BaseHp = snapshot.Blue.BaseHp;
        _red.OutpostHp = snapshot.Red.OutpostHp;
        _blue.OutpostHp = snapshot.Blue.OutpostHp;

        foreach (var unit in snapshot.Robots)
        {
            if (!_robots.TryGetValue((uint)unit.Slot, out var robot))
                continue;
            robot.Hp = unit.IsRedCardEjected ? 0 : Math.Clamp(unit.Hp, 0, unit.MaxHp);
            robot.MaxHp = Math.Max(1, unit.MaxHp);
            var level = Math.Clamp(unit.Level, 1, _rules.MaximumInfantryLevel);
            if (robot.IsInfantry && level != robot.Level)
            {
                robot.Level = level;
                robot.Experience = _rules.GetExperienceThreshold(level);
                ApplyAttributes(robot, _rules.GetInfantryAttributes(level, robot.ChassisPriority, robot.WeaponPriority), preserveHpRatio: true);
            }
            robot.IsOnline = unit.IsOnline;
            robot.Participated = unit.HasEverJoined || unit.IsOnline;
            robot.Ejected = unit.IsRedCardEjected;
            if (robot.IsAlive || robot.Ejected) robot.RespawnRemaining = robot.RespawnTotal = 0;
            if (reviveAll || reviveSlot == unit.Slot)
            {
                robot.WeaknessRemaining = robot.WeaknessTotal = 0;
                robot.InvulnerableFromReadBarRespawn = false;
                robot.Heat = robot.HeatAtLock = robot.FireLockRemaining = robot.FireLockTotal = 0;
                robot.HeatLockActive = robot.MatchLockActive = false;
            }
        }
    }

    public void RestorePerformance(IReadOnlyList<RobotMatchUnitState> robots)
    {
        foreach (var item in robots)
        {
            if (!_robots.TryGetValue(item.RobotId, out var robot) || !robot.IsInfantry) continue;
            robot.ChassisPriority = item.ChassisPriority;
            robot.WeaponPriority = item.WeaponPriority;
            ApplyAttributes(robot, _rules.GetInfantryAttributes(robot.Level, item.ChassisPriority, item.WeaponPriority), false);
        }
    }

    public void RestoreCombat(MatchStateSnapshot snapshot)
    {
        _phase = snapshot.Phase;
        _pausedFrom = snapshot.PausedFromPhase;
        _matchRemaining = snapshot.MatchRemainingSeconds;
        _matchElapsed = snapshot.MatchElapsedSeconds;
        if (snapshot.Rune is { } rune)
        {
            _motion = rune.Motion;
            _runes[0] = rune.Red;
            _runes[1] = rune.Blue;
            _granted = rune.Granted;
            _practiceLarge = rune.PracticeLarge;
            _stopped = rune.Stopped;
        }
        UpdateOpportunities();
        _phaseRemaining = snapshot.RemainingSeconds;
        _outpostSpinStoppedMask = snapshot.StoppedOutposts;
        _rebuildCounts[0] = snapshot.RedRebuilds;
        _rebuildCounts[1] = snapshot.BlueRebuilds;
        OpenBaseMask = snapshot.OpenBaseMask;
        _enemyVisit[0] = snapshot.RedFortressSeconds;
        _enemyVisit[1] = snapshot.BlueFortressSeconds;
        _fortressQueue.Clear();
        Array.Clear(_fortressOwner);
        _fortressSpent[0] = snapshot.RedFortressSpent;
        _fortressSpent[1] = snapshot.BlueFortressSpent;
        _aborted = snapshot.Aborted;
        _winner = snapshot.Winner;
        _winReason = snapshot.WinReason;
        foreach (var team in new[] { snapshot.Red, snapshot.Blue })
        {
            var restored = GetTeam(team.Team);
            restored.Gold = team.Gold;
            restored.Control = team.Control + team.ControlRemainder;
            restored.BaseHp = team.BaseHp;
            _minimumBaseHp[(int)team.Team] = Math.Min(team.BaseHp, team.MinimumBaseHp ?? team.BaseHp);
            restored.OutpostHp = team.OutpostHp;
            restored.DamageDealt = team.DamageDealt;
            restored.AmmoFired = team.AmmoFired;
            restored.AmmoPurchased = team.AmmoPurchased;
            restored.DartWindowSeconds = team.DartWindowSeconds;
            restored.FirstDamageTime = team.FirstDamageTimeSeconds;
            restored.FirstShotTime = team.FirstShotTimeSeconds;
        }
        foreach (var item in snapshot.Robots)
            if (_robots.TryGetValue(item.RobotId, out var infantry) && infantry.IsInfantry)
                infantry.Level = Math.Clamp(item.Level, 1, _rules.MaximumInfantryLevel);
        RestorePerformance(snapshot.Robots);
        foreach (var zone in snapshot.ControlZones)
        {
            if ((uint)zone.Id >= _controlZones.Count) continue;
            var restored = _controlZones[zone.Id];
            restored.Owner = zone.Owner;
            restored.RedProgress = zone.RedCaptureProgressSeconds;
            restored.BlueProgress = zone.BlueCaptureProgressSeconds;
            restored.RedActive = zone.RedActive;
            restored.BlueActive = zone.BlueActive;
        }
        foreach (var r in snapshot.Robots)
        {
            if (!_robots.TryGetValue(r.RobotId, out var robot)) continue;
            robot.Ejected = r.IsRedCardEjected;
            robot.IsOnline = r.IsOnline;
            robot.Participated = r.HasEverJoined || r.IsOnline;
            robot.CanBuyHere = r.CanBuyHere;
            robot.AtSupply = (r.RfidMask & 1UL) != 0;
            robot.Hp = robot.Ejected ? 0 : Math.Clamp(r.Hp, 0, robot.MaxHp);
            robot.LastCombatActionTime = snapshot.Phase == MatchPhase.Finished || r.OutOfCombatRemainingSeconds <= 0
                ? null
                : FieldTime + Math.Clamp(r.OutOfCombatRemainingSeconds, 0.0, OutOfCombatDelaySeconds) - OutOfCombatDelaySeconds;
            robot.AllowedAmmo = r.AllowedAmmo;
            robot.SentryMinutesCollected = r.SentryMinutesCollected;
            robot.ReserveAmmo = r.IsFortressActive ? r.ReserveAmmo : 0;
            robot.CaptureSeconds = r.CaptureSeconds;
            robot.CaptureHoldSeconds = r.CaptureHoldSeconds;
            if (r.IsFortressActive)
            {
                _fortressOwner[(int)robot.Team] = robot.Id;
                _fortressQueue.Add(robot);
            }
            robot.Heat = r.Heat;
            robot.CoolingPerSecond = r.CoolingPerSecond;
            robot.HeatLimit = r.HeatLimit;
            robot.RespawnRemaining = r.RespawnRemainingSeconds;
            robot.RespawnTotal = r.RespawnTotalSeconds > 0 ? r.RespawnTotalSeconds : r.RespawnRemainingSeconds;
            robot.InvulnerableRemaining = r.InvulnerableRemainingSeconds;
            robot.InvulnerableTotal = r.InvulnerableTotalSeconds > 0 ? r.InvulnerableTotalSeconds : r.InvulnerableRemainingSeconds;
            robot.InvulnerableElapsed = r.InvulnerableElapsedSeconds;
            robot.WeaknessRemaining = r.WeaknessRemainingSeconds > 0 ? r.WeaknessRemainingSeconds : (r.IsWeak ? Math.Max(0.1, r.InvulnerableRemainingSeconds) : 0.0);
            robot.WeaknessTotal = r.WeaknessTotalSeconds > 0 ? r.WeaknessTotalSeconds : robot.WeaknessRemaining;
            robot.RespawnPowerBoostRemaining = r.RespawnPowerBoostSeconds;
            robot.PendingAmmoDelay = r.PendingAmmoDelaySeconds;
            robot.PendingHealDelay = r.PendingHealDelaySeconds;
            robot.InvulnerableFromReadBarRespawn = r.ReadBarRespawn || r.WeaknessTotalSeconds > 3;
            robot.PendingAmmo = r.PendingAmmoDelaySeconds > 0 && r.PendingAmmo == 0
                ? RuleSet2027.RemoteAmmoAmount : r.PendingAmmo;
            robot.PendingHealAmount = r.PendingHealDelaySeconds > 0 && r.PendingHealAmount == 0
                ? RemoteHealing(robot) : r.PendingHealAmount;
            robot.Experience = r.Experience;
            robot.RfidMask = r.RfidMask;
            robot.Damage = r.DamageDealt;
            robot.Kills = r.Kills;
            robot.MatchLockActive = r.IsMatchFireLocked;
            robot.HeatLockActive = r.IsHeatLocked || (r.IsOnline && !r.IsRedCardEjected && r.IsFpvDisabled && r.Heat > 0);
            robot.FireLockRemaining = r.FireLockRemainingSeconds;
            robot.FireLockTotal = r.FireLockTotalSeconds;
            robot.HeatAtLock = r.HeatAtLock;
            robot.LastAcceptedShot = r.LastAcceptedShot;
            robot.Buffs.Clear();
            foreach (var buff in r.Buffs)
                robot.Buffs.Add(buff.TotalDurationSeconds > 0 ? buff : buff with { TotalDurationSeconds = buff.RemainingSeconds });
        }
        foreach (var t in snapshot.Territories)
        {
            var restored = _territories.First(x => x.Kind == t.Kind && x.Team == t.Team);
            restored.FullOwner = t.FullOwner;
            restored.TemporaryOwner = t.TemporaryOwner;
            restored.CaptureProgress = t.CaptureProgressSeconds;
            restored.FullControlProgress = t.FullControlProgressSeconds;
            restored.HighGroundHolder = t.HighGroundHolder;
            restored.RedActive = t.RedActive;
            restored.BlueActive = t.BlueActive;
        }
    }

    private MatchStateSnapshot CreateSnapshot(MatchStateSnapshot? room = null)
    {
        var phaseTime = _phase is MatchPhase.Running or MatchPhase.Finished ? _matchRemaining : _phaseRemaining;
        var robots = room is { Robots.Count: > 0 }
            ? room.Robots.Select(unit => _robots.TryGetValue(unit.RobotId, out var robot)
                ? SnapshotRobot(robot, unit)
                : room.Phase == MatchPhase.Preparation && _phase == MatchPhase.SelfCheck ? unit.ResetHealth() : unit)
            : _robots.Values.OrderBy(r => r.Id).Select(r => SnapshotRobot(r, new((RobotSlotId)r.Id, r.Hp, r.MaxHp)));
        return (room ?? new MatchStateSnapshot()) with
        {
            Format = Format, Phase = _phase, RemainingSeconds = phaseTime,
            TotalSeconds = _phase switch
            {
                MatchPhase.Preparation => _rules.PreparationSeconds,
                MatchPhase.Countdown => 5,
                MatchPhase.SelfCheck => 15,
                MatchPhase.Paused => room?.TotalSeconds ?? _rules.MatchSeconds,
                _ => _rules.MatchSeconds
            },
            Rune = Format == MatchFormat.Rmuc7v7
                ? new PowerRuneState(_motion, _runes[0], _runes[1], _granted, _practiceLarge, _stopped) : null,
            MatchElapsedSeconds = _matchElapsed, Winner = _winner,
            Red = CreateTeamSnapshot(_red), Blue = CreateTeamSnapshot(_blue), Robots = robots.ToArray(),
            ControlZones = _controlZones.Select(z => new RefereeControlZoneSnapshot(z.Id, z.Owner, z.RedProgress,
                z.BlueProgress, z.RedActive, z.BlueActive)).ToArray(),
            Territories = _territories.Select(t => new RefereeTerritorySnapshot(t.Team, t.Kind, t.FullOwner,
                t.TemporaryOwner, t.CaptureProgress, t.FullControlProgress, t.RedActive, t.BlueActive, t.HighGroundHolder)).ToArray(),
            RedLogisticsLambda = GetLogisticsLambda(RefereeTeam.Red), BlueLogisticsLambda = GetLogisticsLambda(RefereeTeam.Blue),
            RedBaseInvulnerable = IsBaseInvulnerableCore(RefereeTeam.Red), BlueBaseInvulnerable = IsBaseInvulnerableCore(RefereeTeam.Blue),
            Aborted = _aborted, StoppedOutposts = _outpostSpinStoppedMask,
            RedFortressSpent = _fortressSpent[0], BlueFortressSpent = _fortressSpent[1],
            RedFortressSeconds = _enemyVisit[0], BlueFortressSeconds = _enemyVisit[1],
            RedRebuilds = _rebuildCounts[0], BlueRebuilds = _rebuildCounts[1], OpenBaseMask = OpenBaseMask,
            RedOutpostOwner = OutpostOwner(RefereeTeam.Red), BlueOutpostOwner = OutpostOwner(RefereeTeam.Blue), WinReason = _winReason
        };
    }

    private RefereeTeam OutpostOwner(RefereeTeam team) =>
        _territories.FirstOrDefault(t => t.Team == team && t.Kind == RefereeTerritoryKind.Outpost)?.FullOwner ?? team;

    private RobotMatchUnitState SnapshotRobot(RobotState r, RobotMatchUnitState unit) => unit with
    {
        Hp = r.Hp, MaxHp = r.MaxHp, Heat = r.Heat, HeatLimit = r.HeatLimit, CoolingPerSecond = r.CoolingPerSecond,
        AllowedAmmo = _phase == MatchPhase.Finished ? 0 : r.AllowedAmmo,
        SentryMinutesCollected = r.SentryMinutesCollected,
        ReserveAmmo = _phase != MatchPhase.Finished && _fortressOwner[(int)r.Team] == r.Id
            && r.IsAlive && r.WeaknessRemaining <= 0 ? r.ReserveAmmo : 0,
        Level = r.Level, Experience = r.Experience,
        IsOnline = r.IsOnline, HasEverJoined = r.Participated, IsRedCardEjected = r.Ejected,
        IsFireLocked = r.IsFireLocked || r.WeaknessRemaining > 0 || r.Participated && !r.IsOnline,
        IsFpvDisabled = r.IsFpvDisabled || r.Participated && !r.IsOnline,
        IsHeatLocked = r.HeatLockActive, IsMatchFireLocked = r.MatchLockActive,
        FireLockRemainingSeconds = r.FireLockRemaining, FireLockTotalSeconds = r.FireLockTotal,
        HeatAtLock = r.HeatAtLock, LastAcceptedShot = r.LastAcceptedShot,
        OutOfCombatRemainingSeconds = OutOfCombatRemaining(r), RespawnRemainingSeconds = r.RespawnRemaining,
        InvulnerableRemainingSeconds = r.InvulnerableRemaining, ChassisPriority = r.ChassisPriority, WeaponPriority = r.WeaponPriority,
        Buffs = r.Buffs.ToArray(), DamageDealt = r.Damage, Kills = r.Kills, CanBuyHere = r.CanBuyHere,
        DeliverySeconds = Math.Max(r.PendingAmmoDelay, r.PendingHealDelay), RfidMask = r.RfidMask,
        ChassisPowerWatts = EffectiveChassisPowerWatts(r), IsWeak = r.WeaknessRemaining > 0,
        InvulnerableElapsedSeconds = r.InvulnerableElapsed, RespawnPowerBoostSeconds = r.RespawnPowerBoostRemaining,
        CaptureSeconds = r.CaptureSeconds, CaptureHoldSeconds = r.CaptureHoldSeconds,
        IsFortressActive = _fortressOwner[(int)r.Team] == r.Id && r.IsAlive && r.WeaknessRemaining <= 0,
        WeaknessRemainingSeconds = r.WeaknessRemaining, WeaknessTotalSeconds = r.WeaknessTotal,
        InvulnerableTotalSeconds = r.InvulnerableTotal, PendingAmmoDelaySeconds = r.PendingAmmoDelay,
        PendingHealDelaySeconds = r.PendingHealDelay, RespawnTotalSeconds = r.RespawnTotal,
        PendingAmmo = r.PendingAmmo, PendingHealAmount = r.PendingHealAmount, ReadBarRespawn = r.InvulnerableFromReadBarRespawn
    };

    private RefereeTeamSnapshot CreateTeamSnapshot(TeamState team)
    {
        int score = Format == MatchFormat.Rmul3v3 ? (int)Math.Ceiling(team.Control - 1e-8) : (int)Math.Floor(team.Control + 1e-8);
        return new(team.Team, team.Gold, score, team.BaseHp, team.OutpostHp, team.DamageDealt, team.AmmoFired,
            _robots.Values.Where(robot => robot.Team == team.Team).Sum(robot => robot.Hp),
            team.FirstDamageTime, team.FirstShotTime, team.AmmoPurchased)
        {
            DartWindowSeconds = team.DartWindowSeconds,
            MinimumBaseHp = Format == MatchFormat.Rmuc7v7 ? _minimumBaseHp[(int)team.Team] : null,
            ControlRemainder = Math.Abs(team.Control - score) > 1e-8 ? team.Control - score : 0
        };
    }
}
