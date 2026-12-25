using SimMaster.Core;

namespace SimMaster.Referee;

public sealed partial class RefereeEngine
{
    private static bool CanActivate(RobotState robot) =>
        robot.IsOnline && robot.IsAlive && robot.WeaknessRemaining <= 0;

    private RefereeTeam? FriendlyOutpost(RobotState robot)
    {
        foreach (var territory in _territories)
        {
            if (territory.Kind == RefereeTerritoryKind.Outpost && territory.FullyControlledBy(robot.Team)
                && (robot.RfidMask & (1UL << (8 + (int)territory.Team))) != 0) return territory.Team;
        }
        return null;
    }

    private void UpdateSupply(RobotState robot)
    {
        var seven = Format == MatchFormat.Rmuc7v7;
        bool atBase = seven && (robot.RfidMask & (1UL << (2 + (int)robot.Team))) != 0;
        var post = FriendlyOutpost(robot);
        if (robot.WeaknessRemaining > 0)
        {
            if (!robot.AtSupply && !atBase && !post.HasValue) return;
            robot.WeaknessRemaining = robot.WeaknessTotal = 0;
            // §5.3.2: a paid revive keeps its 3 s protection. The free revive has a 10 s minimum.
            if (!seven || robot.InvulnerableFromReadBarRespawn)
            {
                double minimum = seven ? 10 : 0;
                robot.InvulnerableRemaining = Math.Min(robot.InvulnerableRemaining, Math.Max(0, minimum - robot.InvulnerableElapsed));
                if (robot.InvulnerableRemaining <= 1e-8)
                {
                    robot.InvulnerableRemaining = robot.InvulnerableTotal = 0;
                    robot.InvulnerableFromReadBarRespawn = false;
                }
                else robot.InvulnerableTotal = minimum;
            }
        }
        robot.CanBuyHere = robot.AtSupply || atBase || post.HasValue || seven && (robot.RfidMask & (1UL << 10)) != 0;
        if (atBase)
            AddBuff(robot.Id, new(RefereeBuffKind.Defense, .5, 2, "renderOptionsSchema.Base", RefereeBuffSource.BaseTerritory, IsSustainedActive: true));
        if (robot.AtSupply)
            AddBuff(robot.Id, new(RefereeBuffKind.Healing, HealingRate(robot), 2, "refereeModels.SupplyZone", RefereeBuffSource.Supply, IsSustainedActive: true));
        if (post.HasValue)
            AddBuff(robot.Id, new(RefereeBuffKind.Healing, HealingRate(robot) / 2, 2, "terrain.OutpostPoint",
                RefereeBuffSource.OutpostTerritory, IsSustainedActive: true) { OutpostSide = post });
    }

    private double HealingRate(RobotState robot)
    {
        if (Format == MatchFormat.Rmuc7v7)
        {
            var rate = _matchElapsed >= 240 - 1e-8 && IsOutOfCombat(robot) ? .25 : .10;
            return robot.MaxHp * rate * GetLogisticsLambda(robot.Team);
        }
        var deficit = GetTeam(Opposite(robot.Team)).Control - GetTeam(robot.Team).Control;
        return robot.MaxHp * (deficit >= 400 ? .50 : deficit >= 200 ? .33 : .25);
    }

    private void UpdateHealingRate(RobotState robot)
    {
        // Base HP, experience, combat and the 4 min threshold can all change without a new RFID sample.
        for (int i = 0; i < robot.Buffs.Count; i++)
        {
            var buff = robot.Buffs[i];
            if (buff.Kind != RefereeBuffKind.Healing || buff.SourceCode is not (RefereeBuffSource.Supply or RefereeBuffSource.OutpostTerritory)) continue;
            double rate = HealingRate(robot) * (buff.SourceCode == RefereeBuffSource.OutpostTerritory ? .5 : 1);
            if (rate != buff.Value) robot.Buffs[i] = buff with { Value = rate };
        }
    }

    private void UpdateHighGround()
    {
        foreach (var robot in _robots.Values)
            robot.Buffs.RemoveAll(b => b.Source == "terrain.CentralHighGround");
        foreach (var territory in _territories)
        {
            if (territory.Kind != RefereeTerritoryKind.Outpost) continue;
            ulong hill = 1UL << (6 + (int)territory.Team);
            ulong tower = 1UL << (8 + (int)territory.Team);
            bool OnHill(RobotState robot) => CanActivate(robot) && (robot.RfidMask & hill) != 0;
            if (!_robots.Values.Any(r => r.Team == territory.HighGroundHolder && OnHill(r)))
                territory.HighGroundHolder = _robots.Values.FirstOrDefault(OnHill)?.Team;
            territory.RedActive = territory.BlueActive = false;
            foreach (var robot in _robots.Values)
            {
                if (!CanActivate(robot)) continue;
                // Only the first side activates [12]. Both sides may activate [9] at the same time.
                if (robot.Team == territory.HighGroundHolder && (robot.RfidMask & hill) != 0)
                    AddBuff(robot.Id, new(RefereeBuffKind.Defense, .25, 2, "terrain.CentralHighGround",
                        RefereeBuffSource.Highland, IsSustainedActive: true));
                else if ((robot.RfidMask & tower) == 0) continue;
                if (robot.Team == RefereeTeam.Red) territory.RedActive = true;
                else territory.BlueActive = true;
            }
        }
    }

    // Split a long step exactly at occupation/expiry boundaries so the new controller
    // receives only the time after the change. Crossing 180 s also unlocks enemy fortresses.
    private double SplitAtFieldBoundary(double step)
    {
        if (_phase == MatchPhase.Running && _matchElapsed < 180 - 1e-8)
            step = Math.Min(step, 180 - _matchElapsed);
        if (_phase == MatchPhase.Running && _matchElapsed < 240 - 1e-8)
            step = Math.Min(step, 240 - _matchElapsed);
        foreach (var territory in _territories)
        {
            double progress = territory.TemporaryOwner.HasValue ? territory.FullControlProgress : territory.CaptureProgress;
            if (progress <= 0 || progress >= 5 - 1e-8) continue;
            bool progressing = territory.TemporaryOwner is { } holder
                ? !territory.Active(holder)
                : !territory.Active(territory.FullOwner) && territory.Active(Opposite(territory.FullOwner));
            if (progressing) step = Math.Min(step, 5 - progress);
        }
        return step;
    }

    private void AdvanceTerritories(double elapsedSeconds)
    {
        if (Format != MatchFormat.Rmuc7v7) return;
        foreach (var territory in _territories)
        {
            if (territory.Team != RefereeTeam.Red) continue;
            var other = _territories.First(t => t.Kind == territory.Kind && t.Team == RefereeTeam.Blue);
            if (territory.Controller == other.Controller)
                GetTeam(territory.Controller).Control += elapsedSeconds * (territory.Kind == RefereeTerritoryKind.Outpost ? 1 : 3);
        }
        // Base sectors depend on the outposts. Apply their interval before changing fortress eligibility.
        for (int index = _territories.Count - 1; index >= 0; index--)
        {
            var territory = _territories[index];
            if (territory.TemporaryOwner is { } holder)
            {
                territory.FullControlProgress = territory.Active(holder) ? 0 : territory.FullControlProgress + elapsedSeconds;
                if (territory.FullControlProgress >= 5 - 1e-8) SetFullControl(territory, Opposite(holder));
                continue;
            }
            if (territory.RedActive && territory.BlueActive) continue;
            var attacker = Opposite(territory.FullOwner);
            if (!territory.Active(attacker))
            {
                territory.CaptureProgress = Math.Max(0, territory.CaptureProgress - elapsedSeconds);
                continue;
            }
            territory.CaptureProgress += elapsedSeconds;
            if (territory.CaptureProgress < 5 - 1e-8) continue;
            territory.TemporaryOwner = attacker;
            territory.CaptureProgress = 0;
            if (territory.Kind == RefereeTerritoryKind.Outpost)
                OutpostChanged(territory);
        }
        if (_phase == MatchPhase.Running && _matchElapsed >= 180 - 1e-8 && _matchElapsed - elapsedSeconds < 180 - 1e-8)
            UpdateFortresses();
    }

    // Table 5-21 distinguishes an intact tower under enemy temporary control from a
    // destroyed tower whose last full owner now has temporary control of the sector.
    public void RecordOutpostDestroyed(RefereeTeam destroyedTeam, bool announce = true)
    {
        if (Format != MatchFormat.Rmuc7v7) return;
        var post = _territories.First(t => t.Team == destroyedTeam && t.Kind == RefereeTerritoryKind.Outpost);
        StopOutpostRotation(destroyedTeam);
        if (post.TemporaryOwner is { } holder && holder != post.FullOwner)
        {
            SetFullControl(post, holder, announce);
            return;
        }
        GetTeam(destroyedTeam).OutpostHp = 0;
        if (post.TemporaryOwner.HasValue) return;
        post.TemporaryOwner = post.FullOwner;
        post.CaptureProgress = post.FullControlProgress = 0;
        OutpostChanged(post, announce);
    }

    // Restoring HP through the referee panel cancels a pending rebuild, not an ongoing enemy occupation.
    public void RepairOutpost(RefereeTeam side)
    {
        if (Format != MatchFormat.Rmuc7v7 || GetTeam(side).OutpostHp <= 0) return;
        var post = _territories.First(t => t.Team == side && t.Kind == RefereeTerritoryKind.Outpost);
        if (post.TemporaryOwner == post.FullOwner) SetFullControl(post, post.FullOwner, announce: false);
    }

    private void SetFullControl(Territory territory, RefereeTeam owner, bool announce = true)
    {
        territory.TemporaryOwner = null;
        territory.CaptureProgress = territory.FullControlProgress = 0;
        if (territory.Kind != RefereeTerritoryKind.Outpost) return;
        bool rebuild = owner != territory.FullOwner;
        if (rebuild)
        {
            territory.FullOwner = owner;
            GetTeam(territory.Team).OutpostHp = 500;
            _rebuildCounts[(int)territory.Team]++;
        }
        OutpostChanged(territory, announce, rebuild);
    }

    private void OutpostChanged(Territory post, bool announce = true, bool rebuilt = false)
    {
        foreach (var robot in _robots.Values)
        {
            // A lost sector revokes healing even during the two-second RFID departure grace.
            if (!post.FullyControlledBy(robot.Team))
                robot.Buffs.RemoveAll(b => b.SourceCode == RefereeBuffSource.OutpostTerritory && (b.OutpostSide == post.Team || !b.OutpostSide.HasValue));
            if (robot.IsOnline && robot.IsAlive) UpdateSupply(robot);
        }
        UpdateHighGround();
        UpdateFortresses();
        if (!announce) return;
        var half = RoomMessage.Get(post.Team == RefereeTeam.Red ? "refereeEngine.Red" : "refereeEngine.Blue");
        var owner = RoomMessage.Get(post.Controller == RefereeTeam.Red ? "refereeEngine.Red" : "refereeEngine.Blue");
        if (rebuilt) EmitEvent(RoomMessage.Format("refereeEngine.OutpostDestroyedRebuiltAt500Hp", half, owner));
        else if (!post.TemporaryOwner.HasValue) EmitEvent(RoomMessage.Format("refereeEngine.OutpostRestored", owner, half));
        else if (post.TemporaryOwner == post.FullOwner) EmitEvent(RoomMessage.Format("refereeEngine.OutpostDestroyedTemporary", owner, half));
        else EmitEvent(RoomMessage.Format("refereeEngine.OutpostCaptured", owner, half));
    }
}
