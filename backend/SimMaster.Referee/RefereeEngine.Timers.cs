using L = SimMaster.Core.LocalizationService;
using SimMaster.Core;

namespace SimMaster.Referee;

public sealed partial class RefereeEngine
{
    private void AdvanceRunning(double elapsedSeconds)
    {
        if (elapsedSeconds <= 0.0)
            return;
        var previousRemaining = _matchRemaining;
        _matchElapsed += elapsedSeconds;
        _matchRemaining = Math.Max(0.0, _matchRemaining - elapsedSeconds);
        AdvancePeriodicGold(previousRemaining, _matchRemaining);
        AdvanceField(elapsedSeconds);
        if (Format == MatchFormat.Rmuc7v7)
        {
            CollectSentryAmmo(_robots[7]);
            CollectSentryAmmo(_robots[107]);
        }
        AdvanceRobotTimers(elapsedSeconds);
        AdvanceTerritories(elapsedSeconds);
        AdvanceHeat(elapsedSeconds);
        AwardDisadvantageCompensation();

        if (_rules.Format == MatchFormat.Rmuc7v7 && _matchElapsed >= 180.0 - 1e-8)
            StopOutpostRotation(RefereeTeam.Red, RefereeTeam.Blue);
        var immediateWinner = DetermineImmediateWinner();
        if (immediateWinner.HasValue)
        {
            _winner = immediateWinner;
            _winReason = ImmediateWinReason;
            _phase = MatchPhase.Finished;
            _phaseRemaining = 0.0;
        }
        else if (_matchRemaining <= 0.0)
        {
            _phase = MatchPhase.Finished;
            _phaseRemaining = 0.0;
            _winner = DetermineTimedWinner();
        }
    }

    private void AdvancePhase()
    {
        switch (_phase)
        {
            case MatchPhase.Preparation:
                _phase = MatchPhase.SelfCheck;
                _phaseRemaining = 15.0;
                foreach (var robot in _robots.Values)
                    if (!robot.Ejected)
                    {
                        robot.Hp = robot.MaxHp;
                        robot.RespawnRemaining = robot.RespawnTotal = 0;
                    }
                break;
            case MatchPhase.SelfCheck:
                _phase = MatchPhase.Countdown;
                _phaseRemaining = 5.0;
                break;
            case MatchPhase.Countdown:
                ClearWarmupField();
                _phase = MatchPhase.Running;
                UpdateOpportunities();
                _phaseRemaining = _rules.MatchSeconds;
                _matchRemaining = _rules.MatchSeconds;
                break;
            case MatchPhase.Running:
                _phase = MatchPhase.Finished;
                _phaseRemaining = 0.0;
                _winner ??= DetermineTimedWinner();
                break;
            default:
                _phaseRemaining = 0.0;
                break;
        }
    }

    private void AdvancePeriodicGold(double previousRemaining, double remaining)
    {
        if (_rules.Format == MatchFormat.Rmul3v3)
        {
            AwardAtRemaining(previousRemaining, remaining, 239, 200);
            AwardAtRemaining(previousRemaining, remaining, 179, 200);
            AwardAtRemaining(previousRemaining, remaining, 119, 300);
            AwardAtRemaining(previousRemaining, remaining, 59, 300);
        }
        else if (_rules.Format == MatchFormat.Rmuc7v7)
        {
            foreach (var threshold in new[] { 359, 299, 239, 179, 119 })
                AwardAtRemaining(previousRemaining, remaining, threshold, 100);
            AwardAtRemaining(previousRemaining, remaining, 59, 300);
        }
    }

    private void AwardAtRemaining(double previous, double remaining, int threshold, int amount)
    {
        if (previous > threshold + 1e-8 && remaining <= threshold + 1e-8)
        {
            _red.Gold += amount;
            _blue.Gold += amount;
            EmitEvent(RoomMessage.Format("refereeEngine.PeriodicIncome", amount), RoomEventSeverity.Success);
            EmitEvent(RoomMessage.Format("refereeEngine.TeamReceivedCoins", amount), RoomEventSeverity.Success, 3);
        }
    }

    private void AdvanceControl(double dt)
    {
        foreach (var z in _controlZones)
        {
            if (z.Owner is { } side)
            {
                var opponent = GetTeam(Opposite(side));
                opponent.Control = Math.Max(0, opponent.Control - dt);
                if (opponent.Control < 1e-8) opponent.Control = 0;
            }
            var red = z.RedActive;
            var blue = z.BlueActive;
            if (red && blue) continue;
            if (red && z.BlueProgress == 0)
                z.RedProgress = Math.Min(5, z.RedProgress + dt);
            else if (red && z.BlueProgress > 0)
                z.BlueProgress = Math.Max(0, z.BlueProgress - dt);
            else if (blue && z.RedProgress == 0)
                z.BlueProgress = Math.Min(5, z.BlueProgress + dt);
            else if (blue && z.RedProgress > 0)
                z.RedProgress = Math.Max(0, z.RedProgress - dt);
            else if (z.RedProgress > 0 || z.BlueProgress > 0)
            {
                z.RedProgress = Math.Max(0, z.RedProgress - dt);
                z.BlueProgress = Math.Max(0, z.BlueProgress - dt);
            }
            if (z.RedProgress < 1e-6) z.RedProgress = 0;
            if (z.BlueProgress < 1e-6) z.BlueProgress = 0;
            if (z.RedProgress >= 5 - 1e-8) z.Owner = RefereeTeam.Red;
            else if (z.BlueProgress >= 5 - 1e-8) z.Owner = RefereeTeam.Blue;
            else if (z.RedProgress == 0 && z.BlueProgress == 0) z.Owner = null;
        }
    }

    private void AdvanceRobotTimers(double elapsedSeconds)
    {
        foreach (var robot in _robots.Values)
        {
            if (robot.FireLockRemaining > 0)
            {
                robot.FireLockRemaining -= elapsedSeconds;
                if (robot.FireLockRemaining < 1e-8) robot.FireLockRemaining = robot.FireLockTotal = 0;
            }
            if (robot.InvulnerableRemaining > 0.0)
            {
                robot.InvulnerableElapsed += elapsedSeconds;
                robot.InvulnerableRemaining = Math.Max(0.0, robot.InvulnerableRemaining - elapsedSeconds);
                if (robot.InvulnerableRemaining <= 1e-8)
                {
                    robot.InvulnerableRemaining = robot.InvulnerableTotal = 0;
                    if (robot.WeaknessRemaining <= 0.0) robot.InvulnerableFromReadBarRespawn = false;
                }
            }
            if (robot.WeaknessRemaining > 0.0 && !robot.InvulnerableFromReadBarRespawn)
            {
                robot.WeaknessRemaining = Math.Max(0.0, robot.WeaknessRemaining - elapsedSeconds);
                if (robot.WeaknessRemaining <= 1e-8)
                    robot.WeaknessRemaining = robot.WeaknessTotal = 0;
            }
            robot.RespawnPowerBoostRemaining = Math.Max(0.0, robot.RespawnPowerBoostRemaining - elapsedSeconds);

            if (_phase == MatchPhase.Running && robot.Participated && !robot.IsOnline && robot.IsAlive)
            {
                robot.OfflineDamageAccumulator += elapsedSeconds * robot.MaxHp * 0.05;
                var offlineDamage = (int)Math.Floor(robot.OfflineDamageAccumulator + 1e-8);
                if (offlineDamage > 0)
                {
                    robot.OfflineDamageAccumulator -= offlineDamage;
                    robot.Hp = Math.Max(0, robot.Hp - offlineDamage);
                    if (!robot.IsAlive)
                        OnRobotDeath(robot, null);
                }
            }

            // Charge healing only for the part of this interval for which the strongest buff was active.
            var healing = 0.0;
            for (var i = robot.Buffs.Count - 1; i >= 0; i--)
            {
                var buff = robot.Buffs[i];
                if (buff.Kind == RefereeBuffKind.Healing)
                {
                    double interval = buff.IsSustainedActive ? elapsedSeconds : Math.Min(elapsedSeconds, buff.RemainingSeconds);
                    healing = Math.Max(healing, buff.Value * interval);
                }
                if (buff.IsSustainedActive) continue;
                buff = buff with { RemainingSeconds = buff.RemainingSeconds - elapsedSeconds };
                if (buff.RemainingSeconds <= 1e-8)
                    robot.Buffs.RemoveAt(i);
                else
                    robot.Buffs[i] = buff;
            }

            if (_fortressOwner[(int)robot.Team] == robot.Id && !robot.Buffs.Exists(IsFortressShield))
                ReleaseFortress(robot);
            UpdateHealingRate(robot);
            if (CanActivate(robot) && healing > 0 && robot.Hp < robot.MaxHp)
            {
                robot.HealingAccumulator += healing;
                var rounding = Format == MatchFormat.Rmuc7v7 ? .5 : 0;
                int amount = (int)Math.Floor(robot.HealingAccumulator + rounding + 1e-8);
                robot.HealingAccumulator -= amount;
                robot.Hp = Math.Min(robot.MaxHp, robot.Hp + amount);
            }
            else
            {
                robot.HealingAccumulator = 0.0;
            }

            if (robot.PendingAmmoDelay > 0.0)
            {
                robot.PendingAmmoDelay = Math.Max(0.0, robot.PendingAmmoDelay - elapsedSeconds);
                if (robot.PendingAmmoDelay <= 1e-9)
                {
                    var ammo = robot.PendingAmmo;
                    robot.AllowedAmmo += ammo;
                    robot.PendingAmmo = 0;
                    robot.PendingAmmoDelay = 0;
                    SupplyDelivered?.Invoke(robot.Id, ammo, 0);
                }
            }

            if (robot.PendingHealDelay > 0.0)
            {
                robot.PendingHealDelay = Math.Max(0.0, robot.PendingHealDelay - elapsedSeconds);
                if (robot.PendingHealDelay <= 1e-9)
                {
                    var before = robot.Hp;
                    if (robot.IsOnline && robot.IsAlive)
                        robot.Hp = Math.Min(robot.MaxHp, robot.Hp + RemoteHealing(robot));
                    robot.PendingHealDelay = 0;
                    robot.PendingHealAmount = 0;
                    robot.PendingHealCost = 0;
                    if (robot.IsOnline && robot.IsAlive) SupplyDelivered?.Invoke(robot.Id, 0, robot.Hp - before);
                }
            }

            if (robot.IsOnline && !robot.Ejected && !robot.IsAlive && robot.RespawnRemaining > 0.0)
            {
                robot.RespawnRemaining = Math.Max(0.0, robot.RespawnRemaining - elapsedSeconds * (Format == MatchFormat.Rmuc7v7 && (robot.AtSupply || GetTeam(robot.Team).BaseHp < 4000) ? 4 : 1));
                if (robot.RespawnRemaining < 1e-8) robot.RespawnRemaining = 0;
            }
        }
    }

    private void AdvanceHeat(double elapsedSeconds)
    {
        _heatAccumulator += elapsedSeconds;
        var ticks = Math.Floor((_heatAccumulator + 1e-9) * 10);
        if (ticks < 1) return;
        _heatAccumulator -= ticks / 10;
        foreach (var robot in _robots.Values)
        {
            if (robot.Heat <= 0 && !robot.HeatLockActive) continue;
            var buffs = GetEffectiveBuffs(robot);
            var cooling = Math.Max(robot.CoolingPerSecond * buffs.CoolingMultiplier, robot.CoolingPerSecond + buffs.CoolingBonus);
            robot.Heat = Math.Max(0, robot.Heat - ticks * cooling / 10);
            if (!robot.HeatLockActive || robot.Heat > 1e-9) continue;
            robot.Heat = 0;
            robot.HeatLockActive = false;
            robot.HeatAtLock = 0;
        }
    }

    private void AwardDisadvantageCompensation()
    {
        if (_rules.Format != MatchFormat.Rmul3v3)
            return;
        var difference = Math.Abs(_red.Control - _blue.Control);
        var thresholds = difference >= 400 ? 2 : difference >= 200 ? 1 : 0;
        var trailing = _red.Control < _blue.Control ? _red : _blue;
        while (trailing.CompensationSteps < thresholds)
        {
            trailing.Gold += 200;
            trailing.CompensationSteps++;
            var teamLabel = trailing.Team == RefereeTeam.Red ? RoomMessage.Get("refereeEngine.Red") : RoomMessage.Get("refereeEngine.Blue");
            var teamMask = trailing.Team == RefereeTeam.Red ? 1 : 2;
            EmitEvent(RoomMessage.Format("refereeEngine.ComebackBonus200", teamLabel), RoomEventSeverity.Success);
            EmitEvent(RoomMessage.Get("refereeEngine.TeamReceived200BonusCoins"), RoomEventSeverity.Success, teamMask);
        }
    }
}
