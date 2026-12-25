using SimMaster.Core;

namespace SimMaster.Referee;

public sealed partial class RefereeEngine
{
    private readonly RuneSide[] _runes = [new(), new()];
    private RuneMotion _motion;
    private int _granted;
    private bool _practiceLarge;
    private bool _stopped;

    private void InitializeRune(int opportunities = 1)
    {
        _motion = new(0, Random.Shared.Next(2) * 2 - 1);
        _granted = 0;
        _practiceLarge = _stopped = false;
        _runes[0] = _runes[1] = new RuneSide { Opportunities = opportunities };
    }

    private void ResetPracticeRune()
    {
        if (Format != MatchFormat.Rmuc7v7) return;
        InitializeRune(0);
        foreach (var robot in _robots.Values)
            robot.Buffs.RemoveAll(b => b.SourceCode == RefereeBuffSource.PowerRune);
    }

    private void UpdateOpportunities()
    {
        if (Format != MatchFormat.Rmuc7v7 || _phase != MatchPhase.Running) return;
        var due = (_matchElapsed + 1e-8) switch { >= 330 => 5, >= 255 => 4, >= 180 => 3, >= 90 => 2, _ => 1 };
        if (due <= _granted) return;
        for (int i = 0; i < 2; ++i)
        {
            var side = _runes[i];
            int count = due >= 3 && _granted < 3 ? due - 2 : _granted == 0 ? due : side.Opportunities + due - _granted;
            _runes[i] = side with { Opportunities = count, Large = side.Stage == RuneStage.Idle ? due >= 3 : side.Large };
        }
        _granted = due;
    }

    public bool SelectPracticeRune(uint id, int spec)
    {
        if (Format != MatchFormat.Rmuc7v7 || _phase != MatchPhase.Waiting || spec is not (0 or 1) ||
            !_robots.TryGetValue(id, out var robot) || !robot.IsInfantry || !robot.IsOnline || robot.Ejected) return false;
        int team = (int)robot.Team;
        if (_runes[team].Large == (spec == 1)) return true;
        ClearRune(team);
        _runes[team] = _runes[team] with { Large = spec == 1 };
        return true;
    }

    public bool TriggerPowerRune(uint id)
    {
        if (Format != MatchFormat.Rmuc7v7 || _phase is not (MatchPhase.Waiting or MatchPhase.Running) ||
            !_robots.TryGetValue(id, out var robot) || !robot.IsInfantry || !robot.IsOnline || !robot.IsAlive) return false;
        int team = (int)robot.Team;
        var side = _runes[team];
        if (side.Stage != RuneStage.Idle || side.Opportunities <= 0) return false;
        StartRune(team, side.Large, false);
        return true;
    }

    public void SetRuneDevice(int team, int? spec, int? motion, bool start, bool reset, bool step = false)
    {
        if (Format != MatchFormat.Rmuc7v7 || team is < 0 or > 1) return;
        if (spec.HasValue) _practiceLarge = spec == 1;
        if (motion.HasValue && IsPractice)
        {
            _stopped = motion == 0;
            if (!_stopped) _motion = _motion with { Direction = (motion == 1) != (team == 1) ? -1 : 1 };
        }
        if (reset)
        {
            _stopped = _practiceLarge = false;
            ClearRune(team);
        }
        if (IsPractice && (spec.HasValue || reset) && _runes[team].Stage == RuneStage.Idle)
            _runes[team] = _runes[team] with { Large = _practiceLarge };
        if (start) StartRune(team, _practiceLarge, true, step);
    }

    private void ClearRune(int team)
    {
        foreach (var robot in _robots.Values)
            if ((int)robot.Team == team) robot.Buffs.RemoveAll(b => b.SourceCode == RefereeBuffSource.PowerRune);
        var side = _runes[team];
        _runes[team] = new RuneSide
        {
            Large = IsPractice ? side.Large : _granted >= 3,
            Opportunities = side.Opportunities, CompletedLarge = side.CompletedLarge
        };
        StopVariableMotionIfIdle();
    }

    private void StopVariableMotionIfIdle()
    {
        if (_motion.Frequency > 0 && !_runes.Any(s => s.Large && s.Stage == RuneStage.Activating))
            _motion = new(_motion.Angle, _motion.Direction);
    }

    private void StartRune(int team, bool large, bool manual, bool step = false)
    {
        ClearRune(team);
        _stopped = false;
        if (large)
            _motion = new(_motion.Angle, _motion.Direction, 0, .780 + Random.Shared.NextDouble() * .265,
                1.884 + Random.Shared.NextDouble() * .116);
        var side = _runes[team];
        _runes[team] = LightNext(side with
        {
            Stage = RuneStage.Activating, Large = large, InStepMode = step, NoTimeout = manual, Remaining = manual ? 0 : 20,
            Opportunities = side.Opportunities - (manual || IsPractice ? 0 : 1)
        });
    }

    public bool AdvanceRuneDemo(int team, bool automatic)
    {
        if (team is < 0 or > 1 || !_runes[team].InStepMode) return false;
        var side = _runes[team];
        if (side.Stage == RuneStage.Active)
            ClearRune(team);
        else if (automatic)
            _runes[team] = side with { InStepMode = false, AutoStepRemaining = .8 };
        else
            _runes[team] = StepRuneDemo(side);
        return true;
    }

    // The fifth display position is the all-lit pose. Demonstration steps never award hits or buffs.
    private static RuneSide StepRuneDemo(RuneSide side)
    {
        if (side.Blanking > 0) return LightNext(side);
        // Advancing by button forfeits the current group, including a partly hit pair.
        if (side.SecondWindow)
        {
            var scores = side.Rings.ToArray();
            scores[side.Groups * 2] = 0;
            side = side with { Rings = scores };
        }
        if (side.Groups >= 3)
            return side with { Stage = RuneStage.Active, Groups = 5, Lit = 0, Locked = 31,
                ArmTime = 0, Blanking = 0, AutoStepRemaining = 0 };
        return LightNext(side with { Groups = side.Groups + 1, Locked = side.Locked | side.Lit });
    }

    private static RuneSide LightNext(RuneSide side)
    {
        int mask = 0;
        int completed = side.Large ? 0 : side.Locked;
        for (int i = 0; i < (side.Large ? 2 : 1); i++)
        {
            int bit;
            do bit = 1 << Random.Shared.Next(5); while (((mask | completed) & bit) != 0);
            mask |= bit;
        }
        return side with { Lit = mask, Locked = completed, ArmTime = 2.5, Blanking = 0 };
    }

    private static RuneSide RestartSequence(RuneSide side) => side with
    {
        Groups = 0, Locked = 0, Lit = 0, Blanking = .15, Rings = new int[10], ArmTime = 0
    };

    private void AdvanceRune(double dt)
    {
        if (Format != MatchFormat.Rmuc7v7 || _phase == MatchPhase.Finished) return;
        if (!_stopped) _motion = _motion with { Angle = _motion.AngleAt(dt) % Math.Tau, Time = _motion.Time + dt };
        for (int team = 0; team < 2; team++)
        {
            var side = _runes[team];
            if (side.Stage == RuneStage.Idle) continue;
            if (!side.NoTimeout)
            {
                side = side with { Remaining = side.Remaining - dt };
                if (side.Remaining <= 1e-8)
                {
                    ClearRune(team);
                    continue;
                }
            }
            if (side.AutoStepRemaining > 0)
            {
                side = side with { AutoStepRemaining = side.AutoStepRemaining - dt };
                if (side.AutoStepRemaining <= 1e-8)
                    side = StepRuneDemo(side with { AutoStepRemaining = .8 });
            }
            if (side.Blanking > 0)
            {
                side = side with { Blanking = side.Blanking - dt };
                if (side.Blanking <= 1e-8) side = LightNext(side);
            }
            else if (side.Stage == RuneStage.Activating && (!side.NoTimeout || (side.SecondWindow && !side.InStepMode)))
            {
                side = side with { ArmTime = side.ArmTime - dt };
                if (side.ArmTime <= 1e-8)
                    side = side.SecondWindow ? FinishGroup(team, side) : RestartSequence(side);
            }
            _runes[team] = side;
        }
        StopVariableMotionIfIdle();
    }

    public static int RuneRing(int xMm, int yMm)
    {
        double radius = Math.Sqrt((double)xMm * xMm + (double)yMm * yMm);
        return radius > 155 ? 0 : Math.Max(1, 10 - (int)(radius * 10 / 155));
    }

    public bool HitPowerRune(uint attacker, uint victim, uint blade, int xMm, int yMm, double normalSpeed, bool is17Mm)
    {
        if (victim is not (12 or 112) || blade >= 5 || !is17Mm || !double.IsFinite(normalSpeed) || normalSpeed <= 12 ||
            _phase is MatchPhase.Paused or MatchPhase.Finished || !_robots.TryGetValue(attacker, out var robot)) return false;
        int team = (int)robot.Team;
        var side = _runes[team];
        int ring = RuneRing(xMm, yMm);
        if (victim != 12 + team * 100 || side.Stage != RuneStage.Activating || side.Blanking > 0 ||
            side.AutoStepRemaining > 0 || ring == 0) return false;
        int bit = 1 << (int)blade;
        if ((side.Lit & bit) == 0)
        {
            _runes[team] = RestartSequence(side);
            return true;
        }
        bool second = side.SecondWindow;
        var scores = side.Rings.ToArray();
        scores[side.Groups * 2 + (second ? 1 : 0)] = ring >= side.MinimumRing ? ring : -1;
        side = side with { Rings = scores };
        if (ring >= side.MinimumRing)
        {
            side = side with { Lit = side.Lit & ~bit, Locked = side.Locked | bit };
            if (!side.Large) side = FinishGroup(team, side);
            else if (!second) side = side with { ArmTime = 1 };
        }
        else if (second) side = side with { Lit = 0 };
        if (side.InStepMode && second) side = FinishGroup(team, side);
        _runes[team] = side;
        return true;
    }

    private RuneSide FinishGroup(int team, RuneSide side)
    {
        side = side with { Groups = side.Groups + 1, Lit = 0, ArmTime = 0 };
        if (side.Groups < 5) return side with { Blanking = .15 };
        // A manual opening changes the timer only. Each of the five groups must have a real first hit.
        if (Enumerable.Range(0, 5).Any(group => side.Rings[group * 2] <= 0))
            return side with { Stage = RuneStage.Active, Locked = 31, AutoStepRemaining = 0 };
        double duration = !side.Large ? 45 : side.Hits == 10 ? 60 : 30 + 5 * (side.Hits - 5);
        side = side with
        {
            Stage = RuneStage.Active, Remaining = duration, NoTimeout = false, InStepMode = false, Locked = 31,
            CompletedLarge = side.CompletedLarge + (side.Large ? 1 : 0)
        };
        var owner = RoomMessage.Get(team == 0 ? "refereeEngine.Red" : "refereeEngine.Blue");
        var announcement = side.Large
            ? RoomMessage.Format("rune.largeResult", RoomMessage.Format("rune.largeActivated", owner), side.Average, side.Hits, duration)
            : RoomMessage.Format("rune.smallActivated", owner);
        EmitEvent(announcement, RoomEventSeverity.Success);
        var members = _robots.Values.Where(r => (int)r.Team == team).ToArray();
        var living = members.Where(r => r.IsInfantry && r.Participated && r.IsAlive).ToArray();
        if (side.Large)
            foreach (var robot in living) AddExperience(robot, 750.0 / living.Length);
        double average = side.Average;
        foreach (var robot in members)
        {
            void Grant(RefereeBuffKind kind, double value) => AddBuff(robot.Id,
                new(kind, value, duration, "renderOptionsSchema.PowerRune", RefereeBuffSource.PowerRune));
            Grant(RefereeBuffKind.Defense, side.Defense);
            if (!side.Large) continue;
            Grant(RefereeBuffKind.Attack, average > 9 ? 3 : average > 7 ? 2 : 1.5);
            if (average > 3) Grant(RefereeBuffKind.CoolingMultiplier, average > 9 ? 5 : average > 8 ? 3 : 2);
        }
        return side;
    }

    private int BuildingDamage(RefereeTeam owner, int damage, uint? attackerId)
    {
        var attacker = _robots.GetValueOrDefault(attackerId ?? 0);
        var multiplier = attacker != null && attacker.Team != owner ? GetAttackMultiplier(attacker) : 1;
        return RuleSet2027.ApplyBuffDamage(damage, multiplier, _runes[(int)owner].Defense, 0);
    }
}
