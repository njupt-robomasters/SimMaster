using L = SimMaster.Core.LocalizationService;
using SimMaster.Core;

namespace SimMaster.Referee;

public sealed partial class RefereeEngine
{
    private double CalculateRespawnSeconds(RobotState robot)
    {
        if (_rules.Format == MatchFormat.Rmul3v3)
        {
            var difference = GetTeam(Opposite(robot.Team)).Control - GetTeam(robot.Team).Control;
            var factor = difference >= 400 ? 0.5 : difference >= 200 ? 0.67 : 1.0;
            return (5.0 + robot.RespawnCount * 5.0) * factor;
        }

        var baseSeconds = 10.0 + Math.Round(_matchElapsed / 10.0, MidpointRounding.AwayFromZero) + robot.RespawnCount * 20.0;
        var lambda = GetLogisticsLambda(robot.Team);
        return baseSeconds / Math.Max(0.5, lambda);
    }

    private void OnRobotDeath(RobotState victim, RobotState? attacker)
    {
        victim.Hp = 0;
        victim.Heat = victim.HeatAtLock = 0;
        victim.HeatLockActive = false;
        victim.PendingAmmo = victim.PendingHealAmount = victim.PendingHealCost = 0;
        victim.PendingAmmoDelay = victim.PendingHealDelay = 0;
        victim.WeaknessRemaining = 0;
        victim.WeaknessTotal = 0;
        victim.InvulnerableRemaining = 0;
        victim.InvulnerableTotal = 0;
        victim.InvulnerableElapsed = 0;
        victim.InvulnerableFromReadBarRespawn = false;
        victim.RespawnPowerBoostRemaining = 0;
        victim.CanBuyHere = false;
        victim.HealingAccumulator = 0;
        victim.Buffs.RemoveAll(b => b.SourceCode != RefereeBuffSource.PowerRune);
        if (Format == MatchFormat.Rmuc7v7)
        {
            UpdateHighGround();
            UpdateFortresses();
        }
        if (attacker != null && attacker.Team != victim.Team) attacker.Kills++;
        var victimLabel = (RobotSlotId)victim.Id;
        RobotSlotId? attackerLabel = attacker is not null ? (RobotSlotId)attacker.Id : null;
        EmitEvent(attackerLabel is not null ? RoomMessage.Format("refereeEngine.Destroyed", victimLabel, attackerLabel.Value) : RoomMessage.Format("refereeEngine.Destroyed2", victimLabel));
        _crossings.Remove(victim.Id);
        _lastCard.Remove(victim.Id);
        if (_rules.Format == MatchFormat.Rmul3v3)
            GetTeam(victim.Team).Control = Math.Max(0, GetTeam(victim.Team).Control - 10);
        if (_rules.Format == MatchFormat.Rmuc7v7)
        {
            var recipients = ExperienceRecipients(attacker, victim.Team);
            if (recipients.Length > 0)
            {
                int level = _rules.GetLevelForExperience((int)recipients.Average(r => r.Experience));
                int experience = 10 * victim.Level * (5 + Math.Max(0, victim.Level - level));
                foreach (var robot in recipients) AddExperience(robot, (double)experience / recipients.Length);
            }
        }
        victim.RespawnRemaining = _rules.AllowsRespawn ? CalculateRespawnSeconds(victim) : 0.0;
        victim.RespawnTotal = victim.RespawnRemaining;
        if (_phase == MatchPhase.Running && !_rules.AllowsRespawn && _robots.Values.Where(item => item.Team == victim.Team).All(item => !item.IsAlive))
            _winner = Opposite(victim.Team);
    }

    private RefereeTeam? DetermineImmediateWinner()
    {
        if (_phase != MatchPhase.Running)
            return null;
        if (_rules.Format == MatchFormat.Rmul1v1)
        {
            var red = _robots.Values.First(robot => robot.Team == RefereeTeam.Red);
            var blue = _robots.Values.First(robot => robot.Team == RefereeTeam.Blue);
            return red.IsAlive == blue.IsAlive ? null : red.IsAlive ? RefereeTeam.Red : RefereeTeam.Blue;
        }
        if (_rules.Format == MatchFormat.Rmul3v3 && ((_red.Control <= 0.0) != (_blue.Control <= 0.0)))
            return _red.Control > 0.0 ? RefereeTeam.Red : RefereeTeam.Blue;
        if (_rules.Format == MatchFormat.Rmuc7v7 && ((_red.BaseHp <= 0) != (_blue.BaseHp <= 0)))
            return _red.BaseHp > 0 ? RefereeTeam.Red : RefereeTeam.Blue;
        return null;
    }

    private MatchWinReason ImmediateWinReason => Format switch
    {
        MatchFormat.Rmuc7v7 => MatchWinReason.BaseDestroyed,
        MatchFormat.Rmul3v3 => MatchWinReason.VpZero,
        _ => MatchWinReason.AllAnnihilated
    };

    private RefereeTeam? DetermineTimedWinner()
    {
        RefereeTeam? Decide(double red, double blue, MatchWinReason reason)
        {
            _winReason = reason;
            return red == blue ? null : red > blue ? RefereeTeam.Red : RefereeTeam.Blue;
        }
        if (Format == MatchFormat.Rmul1v1)
        {
            var red = _robots[3];
            var blue = _robots[103];
            if (red.Hp != blue.Hp) return Decide(red.Hp, blue.Hp, MatchWinReason.HigherLivingHp);
            if (_red.FirstDamageTime != _blue.FirstDamageTime)
            {
                _winReason = MatchWinReason.EarlierFirstDamage;
                return Later(_red.FirstDamageTime, _blue.FirstDamageTime);
            }
            if (red.Hp == red.MaxHp && blue.Hp == blue.MaxHp)
            {
                if (_red.AmmoFired != _blue.AmmoFired) return Decide(_red.AmmoFired, _blue.AmmoFired, MatchWinReason.HigherAmmoFired);
                if (_red.FirstShotTime != _blue.FirstShotTime)
                {
                    _winReason = MatchWinReason.EarlierFirstShot;
                    return Earlier(_red.FirstShotTime, _blue.FirstShotTime);
                }
            }
        }
        else
        {
            var red = CreateTeamSnapshot(_red);
            var blue = CreateTeamSnapshot(_blue);
            if (red.Control != blue.Control)
                return Decide(red.Control, blue.Control, Format == MatchFormat.Rmul3v3 ? MatchWinReason.HigherVp : MatchWinReason.HigherControl);
            if (red.DamageDealt != blue.DamageDealt) return Decide(red.DamageDealt, blue.DamageDealt, MatchWinReason.HigherDamage);
            if (red.LivingInfantryHp != blue.LivingInfantryHp)
                return Decide(red.LivingInfantryHp, blue.LivingInfantryHp, MatchWinReason.HigherLivingHp);
        }
        _winReason = MatchWinReason.Draw;
        return null;
    }

    private RobotState[] ExperienceRecipients(RobotState? attacker, RefereeTeam defender)
    {
        if (attacker is { CanGainExperience: true } && attacker.Team != defender) return [attacker];
        return _robots.Values.Where(r => r.Team != defender && r.IsAlive && r.IsOnline && r.CanGainExperience).ToArray();
    }

    private void CreditDamage(RobotState? attacker, RefereeTeam defender, int damage, int experience)
    {
        if (damage <= 0) return;
        GetTeam(Opposite(defender)).DamageDealt += damage;
        if (attacker is not null && attacker.Team != defender) attacker.Damage += damage;
        if (_rules.Format != MatchFormat.Rmuc7v7) return;
        var recipients = ExperienceRecipients(attacker, defender);
        foreach (var robot in recipients) AddExperience(robot, (double)experience / recipients.Length);
    }

    private void AddExperience(RobotState robot, double amount)
    {
        if (_phase == MatchPhase.Finished || _rules.Format != MatchFormat.Rmuc7v7 || !robot.CanGainExperience || amount <= 0)
            return;
        int team = (int)robot.Team;
        var side = _runes[team];
        if (side is { Stage: RuneStage.Active, Large: false, NoTimeout: false })
        {
            double bonus = Math.Min(amount, 1200 - side.BonusExperience);
            amount += bonus;
            _runes[team] = side with { BonusExperience = side.BonusExperience + bonus };
        }
        robot.Experience = Math.Round(robot.Experience + amount, 1, MidpointRounding.AwayFromZero);
        var level = _rules.GetLevelForExperience((int)robot.Experience);
        if (level <= robot.Level)
            return;
        var previousMax = robot.MaxHp;
        robot.Level = level;
        var attributes = _rules.GetInfantryAttributes(robot.Level, robot.ChassisPriority, robot.WeaponPriority);
        ApplyAttributes(robot, attributes, preserveHpRatio: false);
        if (robot.IsAlive) robot.Hp += Math.Max(0, robot.MaxHp - previousMax);
        UpdateHealingRate(robot);
    }

    private static void ApplyAttributes(RobotState robot, InfantryAttributes attributes, bool preserveHpRatio)
    {
        var ratio = robot.MaxHp <= 0 ? 1.0 : robot.Hp / (double)robot.MaxHp;
        robot.MaxHp = attributes.MaxHp;
        robot.HeatLimit = attributes.HeatLimit;
        robot.CoolingPerSecond = attributes.CoolingPerSecond;
        robot.ChassisPowerWatts = attributes.ChassisPowerWatts;
        robot.Hp = preserveHpRatio
            ? Math.Clamp((int)Math.Round(robot.MaxHp * ratio, MidpointRounding.AwayFromZero), 0, robot.MaxHp)
            : Math.Min(robot.Hp, robot.MaxHp);
    }
}
