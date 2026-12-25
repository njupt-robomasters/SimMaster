using L = SimMaster.Core.LocalizationService;
using SimMaster.Core;

namespace SimMaster.Referee;

public sealed partial class RefereeEngine
{
    public bool SetPerformance(uint robotId, ChassisPriority chassisPriority, WeaponPriority weaponPriority)
    {
        if (!_robots.TryGetValue(robotId, out var robot) || !robot.IsInfantry || !IsPractice)
            return false;
        var changed = robot.ChassisPriority != chassisPriority;
        robot.ChassisPriority = chassisPriority;
        robot.WeaponPriority = weaponPriority;
        ApplyAttributes(robot, _rules.GetInfantryAttributes(robot.Level, chassisPriority, weaponPriority), preserveHpRatio: false);
        robot.Heat = Math.Min(robot.Heat, robot.HeatLimit);
        if (changed && !robot.Ejected) robot.Hp = robot.MaxHp;
        return true;
    }

    public void SetRobotOnline(uint robotId, bool online)
    {
        if (!_robots.TryGetValue(robotId, out var robot))
            return;
        robot.IsOnline = online;
        if (online) return;
        robot.RfidMask = 0;
        robot.AtSupply = robot.CanBuyHere = false;
        robot.Buffs.RemoveAll(b => b.IsSustainedActive);
        _lastCard.Remove(robotId);
        _crossings.Remove(robotId);
        if (Format == MatchFormat.Rmuc7v7)
        {
            UpdateHighGround();
            UpdateFortresses();
        }
    }

    public ShotPermission TryFire(uint robotId, double muzzleSpeedMetersPerSecond, bool heavy = false, uint shotId = 0,
        bool protectHeat = false, bool measuredDischarge = false)
    {
        if (!_robots.TryGetValue(robotId, out var robot) || !robot.IsAlive || _phase == MatchPhase.Finished)
            return new ShotPermission(false, "Robot unavailable or match finished.", false, 0.0);
        if (robot.IsFireLocked || !robot.IsOnline || robot.WeaknessRemaining > 0)
            return new ShotPermission(false, "Launcher is locked.", robot.IsFpvDisabled, robot.FireLockRemaining);
        var reserveCost = heavy ? 10 : 1;
        var heat = robot.Heat + (heavy ? 100 : _rules.HeatPer17MmShot);
        if (!IsPractice && protectHeat && heat > robot.HeatLimit)
            return new ShotPermission(false, "Heat protection.", false, 0);
        // A signed allowance can offset unspent fortress reserve. After cutoff,
        // a measured projectile adds debt without consuming the team's reserve.
        bool empty = !IsPractice && !heavy && (long)robot.AllowedAmmo + robot.ReserveAmmo <= 0;
        if (!empty && robot.ReserveAmmo >= reserveCost)
        {
            robot.ReserveAmmo -= reserveCost;
            if (_fortressOwner[(int)robot.Team] == robot.Id) _fortressSpent[(int)robot.Team] += reserveCost;
        }
        else if (IsPractice || robot.AllowedAmmo > 0 || (measuredDischarge && !heavy && _phase == MatchPhase.Running))
            robot.AllowedAmmo--;
        else return new ShotPermission(false, "No permitted ammunition remains.", false, 0.0);
        robot.LastAcceptedShot = shotId;
        robot.Heat = IsPractice ? Math.Min(robot.HeatLimit, heat) : heat;
        var team = GetTeam(robot.Team);
        team.AmmoFired++;
        team.FirstShotTime ??= _matchElapsed;
        EnterCombat(robot);
        if (_rules.Format == MatchFormat.Rmuc7v7)
            AddExperience(robot, 1);

        if (IsPractice) return new ShotPermission(true, string.Empty, false, 0);
        var penalty = _rules.SpeedPenalty(muzzleSpeedMetersPerSecond, heavy);
        if (penalty.Permanent || penalty.Seconds > 0)
        {
            EmitEvent(RoomMessage.Format("refereeEngine.LauncherLockedOverspeed", (RobotSlotId)robot.Id), RoomEventSeverity.Warn);
            robot.MatchLockActive = penalty.Permanent;
            robot.FireLockTotal = robot.FireLockRemaining = penalty.Seconds;
        }
        if (robot.Heat > robot.HeatLimit)
        {
            EmitEvent(RoomMessage.Format("refereeEngine.LauncherLockedOverheated", (RobotSlotId)robot.Id), RoomEventSeverity.Warn);
            robot.MatchLockActive |= robot.Heat >= robot.HeatLimit + (heavy ? 200 : 100);
            robot.HeatLockActive = true;
            robot.HeatAtLock = robot.Heat;
        }
        return new ShotPermission(true, robot.IsFireLocked ? "Launcher penalty applied." : string.Empty,
            robot.IsFpvDisabled, robot.MatchLockActive ? _matchRemaining : robot.FireLockRemaining);
    }

    // 2027 UC §5.1.4 / UL §3.3.1.4 specify a five-second power cut. SimMaster
    // adds a one-HP penalty, following the same nonlethal floor as a card.
    public bool ApplyChassisOverpower(RobotMatchUnitState unit, out RobotMatchUnitState penalized)
    {
        penalized = unit;
        if (_phase is not (MatchPhase.Preparation or MatchPhase.Running) || unit.ChassisCutSeconds > 0 || !unit.IsAlive || !unit.IsOnline
            || !_robots.TryGetValue(unit.RobotId, out var robot) || !robot.IsAlive || !robot.IsOnline) return false;
        if (_phase == MatchPhase.Running && robot.Hp > 1)
        {
            robot.Hp--;
            EnterCombat(robot);
        }
        penalized = unit with { Hp = robot.Hp, ChassisCutSeconds = 5, OverpowerRemainingSeconds = 5 };
        EmitEvent(RoomMessage.Format("refereeEngine.ChassisOverpower", unit.Slot), RoomEventSeverity.Warn);
        return true;
    }

    public int ApplyRobotDamage(uint attackerId, uint victimId, int rawDamage)
    {
        if (rawDamage <= 0 || !_robots.TryGetValue(attackerId, out var attacker) || !_robots.TryGetValue(victimId, out var victim)
            || attackerId == victimId || !victim.IsAlive || victim.InvulnerableRemaining > 0.0)
            return 0;

        var buffs = GetEffectiveBuffs(victim);
        var damage = RuleSet2027.ApplyBuffDamage(rawDamage, GetAttackMultiplier(attacker), buffs.Defense, buffs.Vulnerability);
        if (damage > 0) EnterCombat(victim);
        EnterCombat(attacker);
        damage = Math.Min(damage, victim.Hp);
        victim.Hp -= damage;
        if (_phase == MatchPhase.Running)
            GetTeam(victim.Team).FirstDamageTime ??= _matchElapsed;
        CreditDamage(attacker, victim.Team, damage, damage * 4);
        if (attacker.Team != victim.Team && attacker.IsAlive && _rules.AllowsHealingVampire)
            attacker.Hp = Math.Min(attacker.MaxHp, attacker.Hp + (int)Math.Round(damage * 0.5, MidpointRounding.AwayFromZero));
        if (!victim.IsAlive) OnRobotDeath(victim, attacker);
        return damage;
    }

    public int ApplyBaseDamage(RefereeTeam defender, int rawDamage, uint? attackerId = null)
    {
        if (_rules.Format != MatchFormat.Rmuc7v7 || rawDamage <= 0 || IsBaseInvulnerable(defender))
            return 0;
        var baseOwner = GetTeam(defender);
        var damage = BuildingDamage(defender, rawDamage, attackerId);
        damage = Math.Min(damage, baseOwner.BaseHp);
        baseOwner.BaseHp -= damage;
        _minimumBaseHp[(int)defender] = Math.Min(_minimumBaseHp[(int)defender], baseOwner.BaseHp);
        foreach (var robot in _robots.Values)
            if (robot.Team == defender) UpdateHealingRate(robot);
        UpdateFortresses();
        if (damage > 0 && baseOwner.BaseHp == 0)
            EmitEvent(defender == RefereeTeam.Red ? RoomMessage.Get("refereeEngine.RedBaseDestroyed") : RoomMessage.Get("refereeEngine.BlueBaseDestroyed"));
        CreditDamage(_robots.GetValueOrDefault(attackerId ?? 0), defender, damage, (damage + 1) / 2);
        return damage;
    }

    public int ApplyOutpostDamage(RefereeTeam defender, int rawDamage, uint? attackerId = null)
    {
        if (_rules.Format != MatchFormat.Rmuc7v7 || rawDamage <= 0)
            return 0;
        var outpost = GetTeam(defender);
        var owner = _territories.First(t => t.Team == defender && t.Kind == RefereeTerritoryKind.Outpost).FullOwner;
        var damage = Math.Min(outpost.OutpostHp, BuildingDamage(owner, rawDamage, attackerId));
        outpost.OutpostHp -= damage;
        CreditDamage(_robots.GetValueOrDefault(attackerId ?? 0), owner, damage, damage * 2);
        if (damage > 0 && outpost.OutpostHp == 0)
            RecordOutpostDestroyed(defender);
        return damage;
    }

    public bool BuyAmmo(uint robotId, bool atSupplyOrBuffPoint, bool remote = false, bool isOutOfCombat = false, int amount = 0)
    {
        if (!_robots.TryGetValue(robotId, out var robot) || !_rules.AllowsRespawn || !robot.IsAlive || !robot.IsOnline
            || !robot.IsInfantry || _phase is MatchPhase.Paused or MatchPhase.Finished)
            return false;
        if (amount == 0) amount = remote ? RuleSet2027.RemoteAmmoAmount : RuleSet2027.SupplyAmmoStep;
        if (remote && amount != RuleSet2027.RemoteAmmoAmount) return false;
        if (amount <= 0 || amount % RuleSet2027.SupplyAmmoStep != 0) return false;
        var cost = remote ? RuleSet2027.RemoteAmmoCost : amount;
        if (remote && (_rules.Format != MatchFormat.Rmuc7v7 || !isOutOfCombat || !IsOutOfCombat(robot) || robot.PendingAmmoDelay > 0))
            return false;
        if (!remote && (!atSupplyOrBuffPoint || !robot.CanBuyHere || !CanActivate(robot)))
            return false;
        var team = GetTeam(robot.Team);
        var teamQuota = _rules.Format == MatchFormat.Rmul3v3 ? int.MaxValue : RefereeTeamSnapshot.RmucAmmoQuota;
        if ((!IsPractice && team.Gold < cost) || (long)team.AmmoPurchased + amount > teamQuota)
            return false;
        if (!IsPractice) team.Gold -= cost;
        team.AmmoPurchased += amount;
        if (remote)
        {
            robot.PendingAmmo += amount;
            robot.PendingAmmoDelay = 6.0;
        }
        else
        {
            robot.AllowedAmmo += amount;
        }
        return true;
    }

    public RefereeActionResult BuyRemoteHealth(uint robotId)
    {
        if (_rules.Format != MatchFormat.Rmuc7v7 || !_robots.TryGetValue(robotId, out var robot) || !robot.IsAlive
            || !robot.IsInfantry || !robot.IsOnline || _phase is MatchPhase.Paused or MatchPhase.Finished
            || robot.PendingHealDelay > 0.0 || !IsOutOfCombat(robot))
            return new RefereeActionResult(false, "Remote health purchase unavailable.");
        var cost = RuleSet2027.RemoteHealthCost(_matchElapsed);
        var team = GetTeam(robot.Team);
        if (!IsPractice && team.Gold < cost)
            return new RefereeActionResult(false, "Insufficient gold.");
        if (!IsPractice) team.Gold -= cost;
        robot.PendingHealCost = IsPractice ? 0 : cost;
        robot.PendingHealAmount = RemoteHealing(robot);
        robot.PendingHealDelay = 6.0;
        return new RefereeActionResult(true, string.Empty, robot.PendingHealAmount, 6.0);
    }

    private int RemoteHealing(RobotState robot) =>
        (int)Math.Round(robot.MaxHp * 0.6 * GetLogisticsLambda(robot.Team), MidpointRounding.AwayFromZero);

    public bool RespawnOutsideMatch(uint robotId)
    {
        if (!IsPractice || Format != MatchFormat.Rmul1v1 || !_robots.TryGetValue(robotId, out var robot)
            || robot.IsAlive || !robot.IsOnline || robot.Ejected) return false;
        robot.Hp = robot.MaxHp;
        robot.RespawnRemaining = 0;
        robot.RespawnTotal = 0;
        robot.InvulnerableRemaining = 0;
        robot.InvulnerableTotal = 0;
        robot.InvulnerableElapsed = 0;
        robot.InvulnerableFromReadBarRespawn = false;
        robot.WeaknessRemaining = 0;
        robot.WeaknessTotal = 0;
        robot.RespawnPowerBoostRemaining = 0;
        AnnounceRespawn(robotId);
        return true;
    }

    private void AnnounceRespawn(uint robotId) =>
        EmitEvent(RoomMessage.Format("matchStateMachine.Respawned", (RobotSlotId)robotId), RoomEventSeverity.Success);

    public bool BeginRespawn(uint robotId)
    {
        if (!_robots.TryGetValue(robotId, out var robot) || robot.IsAlive || robot.Ejected || !robot.IsOnline || !_rules.AllowsRespawn || robot.RespawnRemaining > 0.0)
            return false;
        var revivedFraction = _rules.Format == MatchFormat.Rmul3v3 ? 0.2 : 0.1;
        robot.Hp = Math.Max(1, (int)Math.Round(robot.MaxHp * revivedFraction, MidpointRounding.AwayFromZero));
        robot.RespawnTotal = 0.0;
        robot.InvulnerableRemaining = 30.0;
        robot.InvulnerableTotal = 30.0;
        robot.InvulnerableElapsed = 0.0;
        robot.InvulnerableFromReadBarRespawn = true;
        robot.WeaknessRemaining = 30.0;
        robot.WeaknessTotal = 30.0;
        robot.RespawnPowerBoostRemaining = 0.0;
        if (Format == MatchFormat.Rmul3v3) robot.RespawnCount++;
        AnnounceRespawn(robotId);
        return true;
    }

    public RefereeActionResult BuyRespawn(uint robotId)
    {
        if (_phase is MatchPhase.Finished or MatchPhase.Paused || _rules.Format != MatchFormat.Rmuc7v7
            || !_robots.TryGetValue(robotId, out var robot) || robot.IsAlive || robot.Ejected || !robot.IsOnline)
            return new RefereeActionResult(false, "Immediate respawn is unavailable.");
        var cost = RefereeTeamSnapshot.ImmediateRespawnCost(_matchElapsed, robot.Level);
        var team = GetTeam(robot.Team);
        if (!IsPractice && team.Gold < cost)
            return new RefereeActionResult(false, "Insufficient gold.");
        if (!IsPractice) team.Gold -= cost;
        robot.RespawnRemaining = 0.0;
        robot.RespawnTotal = 0.0;
        robot.Hp = robot.MaxHp;
        robot.InvulnerableRemaining = 3.0;
        robot.InvulnerableTotal = 3.0;
        robot.InvulnerableElapsed = 0.0;
        robot.InvulnerableFromReadBarRespawn = false;
        robot.WeaknessRemaining = 3.0;
        robot.WeaknessTotal = 3.0;
        robot.RespawnPowerBoostRemaining = 4.0;
        robot.RespawnCount++;
        AnnounceRespawn(robotId);
        return new RefereeActionResult(true, string.Empty, cost);
    }

    public void AddBuff(uint robotId, RefereeBuff buff)
    {
        if (!_robots.TryGetValue(robotId, out var robot) || buff.RemainingSeconds <= 0.0 ||
            robot.WeaknessRemaining > 0.0 && buff.SourceCode != RefereeBuffSource.PowerRune)
            return;
        var normalized = buff.TotalDurationSeconds > 0.0
            ? buff
            : buff with { TotalDurationSeconds = buff.RemainingSeconds };
        robot.Buffs.RemoveAll(existing => existing.Kind == normalized.Kind && existing.Source == normalized.Source
            && existing.OutpostSide == normalized.OutpostSide);
        robot.Buffs.Add(normalized);
    }
}
