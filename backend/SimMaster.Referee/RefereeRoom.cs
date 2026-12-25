using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Referee;

public sealed partial class RefereeEngine
{
    private double _fieldClockSeconds;
    private double FieldTime => _fieldClockSeconds;

    public void RecordPenalty(uint id)
    {
        if (_robots.TryGetValue(id, out var robot)) EnterCombat(robot);
    }

    private void EnterCombat(RobotState robot)
    {
        robot.LastCombatActionTime = FieldTime;
        UpdateHealingRate(robot);
    }

    private void ClearWarmupField()
    {
        _crossings.Clear();
        _lastCard.Clear();
        _roadCooldown.Clear();
        _terrainAwards.Clear();
        Array.Clear(_fortressOwner);
        Array.Clear(_fortressSpent);
        Array.Clear(_enemyVisit);
        _fortressQueue.Clear();
        Array.Fill(_minimumBaseHp, _rules.BaseHp);
        Array.Clear(_baseShields);
        Array.Clear(_rebuildCounts);
        _heatAccumulator = _fieldClockSeconds = _matchElapsed = 0;
        _outpostSpinStoppedMask = OpenBaseMask = 0;
        _territories.Clear();
        _controlZones.Clear();
        var previous = _robots.Values.ToArray();
        _robots.Clear();
        InitializeRound();
        foreach (var old in previous)
        {
            var robot = _robots[old.Id];
            robot.IsOnline = old.IsOnline;
            robot.Participated = old.Participated;
            robot.Ejected = old.Ejected;
            SetPerformance(old.Id, old.ChassisPriority, old.WeaponPriority);
            robot.Hp = robot.Ejected ? 0 : robot.MaxHp;
        }
    }

    public void UpdateField(IReadOnlyDictionary<uint, Vector3> positions, IReadOnlyList<RobotMatchUnitState>? units)
    {
        foreach (var unit in units ?? [])
        {
            if (!_robots.TryGetValue((uint)unit.Slot, out var robot)) continue;
            robot.IsOnline = unit.IsOnline;
            robot.Participated = unit.HasEverJoined || unit.IsOnline;
        }
        if (Phase == MatchPhase.Paused) return;
        foreach (var zone in _controlZones)
        {
            zone.RedActive = zone.BlueActive = false;
        }

        // Map-local metres, Z up. The two halves are related by a half-turn.
        var zones = ArenaZoneTable2027.For(Format);
        foreach (var r in _robots.Values)
        {
            // A card refresh below renews the two-second grace period only while occupied.
            for (int i = 0; i < r.Buffs.Count; i++)
                if (r.Buffs[i].IsSustainedActive)
                    r.Buffs[i] = r.Buffs[i] with { IsSustainedActive = false };
            r.AtSupply = r.CanBuyHere = false;
            r.RfidMask = 0;
            if (!r.IsOnline || !positions.TryGetValue(r.Id, out var p))
            {
                _crossings.Remove(r.Id);
                _lastCard.Remove(r.Id);
                continue;
            }
            var red = r.Team == RefereeTeam.Red;
            var seven = Format == MatchFormat.Rmuc7v7;
            r.RfidMask = ArenaZoneTable2027.ReadCards(Format, new Vector2(p.X, p.Y) * (red ? 1 : -1), red, p.Z);
            r.AtSupply = (r.RfidMask & 1UL) != 0;
            if (!r.IsAlive) continue;
            UpdateSupply(r);
            if (r.WeaknessRemaining > 0) continue;
            CollectSentryAmmo(r);
            if (seven && (r.RfidMask & (1UL << 10)) != 0)
            {
                AddBuff(r.Id, new(RefereeBuffKind.Defense, 0.5, 2, "terrain.SniperPoint", RefereeBuffSource.Highland, IsSustainedActive: true));
                if (_terrainAwards.Add((r.Id, "terrain.SniperPoint"))) AddExperience(r, 300);
            }
            if (Format != MatchFormat.Rmul1v1) UpdateTerrain(r, zones, p, seven);
            foreach (var z in _controlZones)
            {
                var sign = 1 - z.Id * 2;
                if (!(z.Id == 2 ? Math.Abs(p.X) <= 1.5 && Math.Abs(p.Y) <= 1.5 : ArenaZoneTable2027.Has(zones, ZoneKind.Control, new Vector2(p.X, p.Y) * sign))) continue;
                if (red) z.RedActive = true;
                else z.BlueActive = true;
                if (z.Id != 2) AddBuff(r.Id, new(RefereeBuffKind.Defense, 0.25, 2, "refereeModels.HighGround", RefereeBuffSource.Highland, IsSustainedActive: true));
            }
        }
        if (Format != MatchFormat.Rmuc7v7) return;
        UpdateHighGround();
        UpdateFortresses();
    }

    private void CollectSentryAmmo(RobotState robot)
    {
        if (Phase != MatchPhase.Running || Format != MatchFormat.Rmuc7v7 || robot.Id % 100 != 7
            || !robot.AtSupply || !robot.IsOnline || !robot.IsAlive) return;
        var minutes = (int)Math.Floor((_matchElapsed + 1e-8) / 60);
        var amount = (minutes - robot.SentryMinutesCollected) * 100;
        if (amount <= 0) return;
        robot.SentryMinutesCollected = minutes;
        robot.AllowedAmmo += amount;
        EmitEvent(RoomMessage.Format("refereeEngine.SentryAmmo", (RobotSlotId)robot.Id, amount),
            RoomEventSeverity.Success, targetTeam: robot.Team == RefereeTeam.Red ? 1 : 2);
        SupplyDelivered?.Invoke(robot.Id, amount, 0);
    }

    private sealed record Crossing(int Side, int Route, ZoneKind First, double Time, bool Middle = false);
    private readonly Dictionary<uint, Crossing> _crossings = [];
    private readonly Dictionary<uint, (int Side, ArenaZone? Card)> _lastCard = [];
    private readonly Dictionary<uint, double> _roadCooldown = [];
    private readonly HashSet<(uint, string)> _terrainAwards = [];
    private readonly uint?[] _fortressOwner = new uint?[2];
    private readonly int[] _minimumBaseHp = [10000, 10000];
    private readonly int[] _fortressSpent = new int[2];
    private readonly double[] _enemyVisit = new double[2];
    private readonly List<RobotState> _fortressQueue = [];
    public int OpenBaseMask { get; private set; }

    private void UpdateTerrain(RobotState r, IReadOnlyList<ArenaZone> zones, Vector3 p, bool seven)
    {
        var local = new Vector2(p.X, p.Y) * (r.Team == RefereeTeam.Red ? 1 : -1);
        ArenaZone? card = null;
        int side = 1;
        foreach (int sign in seven ? new[] { 1, -1 } : new[] { 1 })
        {
            card = zones.FirstOrDefault(z => z.Route != 0 && z.Contains(local * sign, p.Z));
            if (card != null) { side = sign; break; }
        }
        if (card == null && r.RfidMask != 0) _crossings.Remove(r.Id);
        if (_lastCard.GetValueOrDefault(r.Id) == (side, card)) return;
        _lastCard[r.Id] = (side, card);
        if (card == null) return;
        if (_crossings.TryGetValue(r.Id, out var c) && c.Route == card.Route && c.Side == side
            && FieldTime - c.Time <= (c.First == ZoneKind.HighlandLow ? 5 : 3))
        {
            if (card.Kind == ZoneKind.TunnelMiddle) { _crossings[r.Id] = c with { Middle = true }; return; }
            string? source = (c.First, card.Kind) switch
            {
                (ZoneKind.RoadLow, ZoneKind.RoadHigh) when _roadCooldown.GetValueOrDefault(r.Id) <= FieldTime => "terrain.RoadCrossing",
                (ZoneKind.HighlandLow, ZoneKind.HighGround) => "terrain.HighGroundCrossing",
                (ZoneKind.TunnelA, ZoneKind.TunnelB) or (ZoneKind.TunnelB, ZoneKind.TunnelA) => c.Middle || !seven ? "terrain.TunnelPassage" : "terrain.TunnelCrossing",
                _ => null
            };
            if (source != null)
            {
                double duration = source switch { "terrain.RoadCrossing" => 5, "terrain.TunnelPassage" => seven ? 120 : 60, _ => 30 };
                double other = r.Buffs.Where(b => b.Source != source && b.Source is "terrain.RoadCrossing" or "terrain.HighGroundCrossing" or "terrain.TunnelPassage" or "terrain.TunnelCrossing")
                    .Select(b => b.RemainingSeconds).DefaultIfEmpty().Max();
                if (source == "terrain.RoadCrossing") _roadCooldown[r.Id] = FieldTime + 15;
                AddBuff(r.Id, source == "terrain.TunnelPassage" ? new(RefereeBuffKind.CoolingMultiplier, 1.5, duration, source, RefereeBuffSource.TerrainLeap)
                    : new(RefereeBuffKind.Defense, 0.25, duration, source, RefereeBuffSource.TerrainLeap));
                if (seven && other > 0) AddBuff(r.Id, new(RefereeBuffKind.Defense, 0.5, Math.Max(duration, other), "terrain.DoubleCrossing", RefereeBuffSource.TerrainLeap));
                var category = source is "terrain.TunnelPassage" or "terrain.TunnelCrossing" ? "terrain.Tunnel" : source;
                if (seven && _terrainAwards.Add((r.Id, category))) AddExperience(r, 300);
            }
        }
        if (card.Kind is ZoneKind.RoadLow or ZoneKind.HighlandLow or ZoneKind.TunnelA or ZoneKind.TunnelB)
            _crossings[r.Id] = new(side, card.Route, card.Kind, FieldTime);
        else _crossings.Remove(r.Id);
    }

    private static bool OnFortress(RobotState robot, RefereeTeam half) =>
        CanActivate(robot) && (robot.RfidMask & (1UL << (4 + (int)half))) != 0;

    private static bool IsFortressShield(RefereeBuff buff) =>
        buff.SourceCode == RefereeBuffSource.Fortress && buff.Kind == RefereeBuffKind.Defense;

    private static bool IsEnemyFortress(RefereeBuff buff) =>
        buff.SourceCode == RefereeBuffSource.Fortress && buff.Kind == RefereeBuffKind.Vulnerability;

    private void ReleaseFortress(RobotState owner)
    {
        owner.ReserveAmmo = 0;
        owner.Buffs.RemoveAll(b => b.SourceCode == RefereeBuffSource.Fortress && !IsEnemyFortress(b));
        _fortressOwner[(int)owner.Team] = null;
    }

    private void RefreshReserveAmmo(RobotState owner)
    {
        int i = (int)owner.Team;
        int damage = _rules.BaseHp - _minimumBaseHp[i];
        owner.ReserveAmmo = Math.Max(0, Math.Min(500, 100 + damage / 15) - _fortressSpent[i]);
    }

    private void UpdateFortresses()
    {
        // Track arrival order even when control changes while several defenders are on the pad.
        _fortressQueue.RemoveAll(r => !OnFortress(r, r.Team));
        foreach (var robot in _robots.Values)
            if (OnFortress(robot, robot.Team) && !_fortressQueue.Contains(robot)) _fortressQueue.Add(robot);

        foreach (var post in _territories)
        {
            if (post.Kind != RefereeTerritoryKind.Outpost) continue;
            var side = post.Team;
            int i = (int)side;
            bool active = post.Controller != side;
            bool enemyAllowed = RefereeTerritorySnapshot.CanActivateFortress(side, post.Controller, Opposite(side), IsPractice, _matchElapsed);
            // Only active gain points count towards territorial control. The base card itself is always open.
            var sector = _territories.First(t => t.Team == side && t.Kind == RefereeTerritoryKind.Base);
            sector.RedActive = sector.BlueActive = false;
            foreach (var robot in _robots.Values)
            {
                if (!CanActivate(robot)) continue;
                bool onBase = (robot.RfidMask & (1UL << (2 + i))) != 0;
                bool onFortress = (robot.Team == side ? active : enemyAllowed) && OnFortress(robot, side);
                if (!onBase && !onFortress) continue;
                if (robot.Team == RefereeTeam.Red) sector.RedActive = true;
                else sector.BlueActive = true;
            }
            var owner = active ? _fortressQueue.FirstOrDefault(r => r.Team == side) : null;
            if (_fortressOwner[i] is { } old && old != owner?.Id)
            {
                var previous = _robots[old];
                // Without a successor the pool stays with the holder until the shield expires.
                if (!active || owner != null || !CanActivate(previous))
                    ReleaseFortress(previous);
            }
            if (owner != null)
            {
                _fortressOwner[i] = owner.Id;
                int delta = _rules.BaseHp - _minimumBaseHp[i];
                AddBuff(owner.Id, new(RefereeBuffKind.Defense, .5, 2, "refereeModels.Fortress", RefereeBuffSource.Fortress, IsSustainedActive: true));
                if (delta >= 80)
                    AddBuff(owner.Id, new(RefereeBuffKind.CoolingBonus, Math.Min(75, delta / 80), 2, "refereeModels.Fortress", RefereeBuffSource.Fortress, IsSustainedActive: true));
                else
                    owner.Buffs.RemoveAll(b => b.SourceCode == RefereeBuffSource.Fortress && b.Kind == RefereeBuffKind.CoolingBonus);
                RefreshReserveAmmo(owner);
            }
            if (!enemyAllowed)
            {
                foreach (var enemy in _robots.Values)
                    if (enemy.Team != side) enemy.Buffs.RemoveAll(IsEnemyFortress);
                continue;
            }
            if ((OpenBaseMask & (1 << i)) != 0) continue;
            foreach (var robot in _robots.Values)
                if (robot.Team != side && OnFortress(robot, side))
                    AddBuff(robot.Id, new(RefereeBuffKind.Vulnerability, 1, 2, "terrain.EnemyFortress", RefereeBuffSource.Fortress, IsSustainedActive: true));
        }
    }

    // RMUC 5.7.3: a fully open gate starts a single 30 s firing window.
    // Null means closed. An expired open gate stays at zero until it closes.
    public void SetDartGate(RefereeTeam team, bool fullyOpen)
    {
        var side = GetTeam(team);
        if (fullyOpen) side.DartWindowSeconds ??= 30;
        else side.DartWindowSeconds = null;
    }

    private void AdvanceField(double seconds)
    {
        AdvanceControl(seconds);
        if (Format != MatchFormat.Rmuc7v7) return;
        if (_red.DartWindowSeconds is { } red) _red.DartWindowSeconds = Math.Max(0, red - seconds);
        if (_blue.DartWindowSeconds is { } blue) _blue.DartWindowSeconds = Math.Max(0, blue - seconds);
        for (int i = 0; i < _enemyVisit.Length; i++)
        {
            if ((OpenBaseMask & (1 << i)) != 0) continue;
            _enemyVisit[i] = 0;
            foreach (var robot in _robots.Values)
            {
                if ((int)robot.Team == i) continue;
                if (robot.IsAlive && robot.Buffs.Any(b => IsEnemyFortress(b) && b.IsSustainedActive))
                {
                    robot.CaptureSeconds += seconds;
                    robot.CaptureHoldSeconds = 3;
                }
                else if (robot.CaptureSeconds > 0)
                {
                    robot.CaptureHoldSeconds -= seconds;
                    if (robot.CaptureHoldSeconds <= 1e-8) robot.CaptureSeconds = robot.CaptureHoldSeconds = 0;
                }
                _enemyVisit[i] = Math.Max(_enemyVisit[i], robot.CaptureSeconds);
            }
            if (_enemyVisit[i] < 10 - 1e-8) continue;
            _enemyVisit[i] = 10;
            OpenBaseMask |= 1 << i;
            StopOutpostRotation(Opposite((RefereeTeam)i));
            var captor = RoomMessage.Get(i == 0 ? "refereeEngine.Blue" : "refereeEngine.Red");
            EmitEvent(RoomMessage.Format("refereeEngine.FortressCaptured", captor));
            foreach (var robot in _robots.Values)
            {
                if ((int)robot.Team == i) continue;
                robot.Buffs.RemoveAll(IsEnemyFortress);
                robot.CaptureSeconds = robot.CaptureHoldSeconds = 0;
            }
        }
    }

    public MatchStateSnapshot Publish(MatchStateSnapshot state, bool manual = false, RefereeTeam? winnerTeam = null)
    {
        if (manual)
        {
            _aborted = !winnerTeam.HasValue;
            _winner = winnerTeam;
            _winReason = _aborted ? MatchWinReason.Aborted : MatchWinReason.ManualDecision;
        }
        if (state.Phase != MatchPhase.Finished && DetermineImmediateWinner() is { } winner)
        {
            _phase = MatchPhase.Finished;
            _winner = winner;
            _winReason = ImmediateWinReason;
        }
        bool finished = Phase == MatchPhase.Finished && state.Phase != MatchPhase.Finished;
        var phase = Phase;
        var changed = phase != state.Phase;
        return CreateSnapshot(state) with
        {
            RedScore = state.RedScore + (finished && _winner == RefereeTeam.Red ? 1 : 0),
            BlueScore = state.BlueScore + (finished && _winner == RefereeTeam.Blue ? 1 : 0),
            LastEventSeverity = manual || changed ? RoomEventSeverity.Info : state.LastEventSeverity,
            LastMessage = finished || manual ? MatchWinReasonText.Message(_winReason)
                : changed ? ArenaMapMetadata.GetPhaseMessage(phase, Format) : state.LastMessage,
            EventSequence = state.EventSequence + (changed ? 1 : 0),
            Sequence = state.Sequence + 1
        };
    }
}
