using SimMaster.Core;
using SimMaster.Proto;
using SimMaster.Referee;

namespace SimMaster.Net;

public static class CombatCodec
{
    public static MatchWinReasonCode EncodeWinReason(MatchWinReason reason, bool aborted = false)
    {
        if (aborted) return MatchWinReasonCode.MatchWinReasonAborted;
        return reason switch
        {
            MatchWinReason.None => MatchWinReasonCode.MatchWinReasonNone,
            MatchWinReason.BaseDestroyed => MatchWinReasonCode.MatchWinReasonBaseDestroyed,
            MatchWinReason.AllAnnihilated => MatchWinReasonCode.MatchWinReasonAllAnnihilated,
            MatchWinReason.VpZero => MatchWinReasonCode.MatchWinReasonVpZero,
            MatchWinReason.HigherControl => MatchWinReasonCode.MatchWinReasonHigherControl,
            MatchWinReason.HigherVp => MatchWinReasonCode.MatchWinReasonHigherVp,
            MatchWinReason.HigherBaseHp => MatchWinReasonCode.MatchWinReasonHigherBaseHp,
            MatchWinReason.HigherOutpostHp => MatchWinReasonCode.MatchWinReasonHigherOutpostHp,
            MatchWinReason.HigherDamage => MatchWinReasonCode.MatchWinReasonHigherDamage,
            MatchWinReason.HigherLivingHp => MatchWinReasonCode.MatchWinReasonHigherLivingHp,
            MatchWinReason.EarlierFirstDamage => MatchWinReasonCode.MatchWinReasonEarlierFirstDamage,
            MatchWinReason.HigherAmmoFired => MatchWinReasonCode.MatchWinReasonHigherAmmoFired,
            MatchWinReason.EarlierFirstShot => MatchWinReasonCode.MatchWinReasonEarlierFirstShot,
            MatchWinReason.Draw => MatchWinReasonCode.MatchWinReasonDraw,
            MatchWinReason.Aborted => MatchWinReasonCode.MatchWinReasonAborted,
            MatchWinReason.ManualDecision => MatchWinReasonCode.MatchWinReasonManualDecision,
            _ => MatchWinReasonCode.MatchWinReasonNone
        };
    }

    public static MatchWinReason DecodeWinReasonEnum(MatchWinReasonCode code) => code switch
    {
        MatchWinReasonCode.MatchWinReasonBaseDestroyed => MatchWinReason.BaseDestroyed,
        MatchWinReasonCode.MatchWinReasonAllAnnihilated => MatchWinReason.AllAnnihilated,
        MatchWinReasonCode.MatchWinReasonVpZero => MatchWinReason.VpZero,
        MatchWinReasonCode.MatchWinReasonHigherControl => MatchWinReason.HigherControl,
        MatchWinReasonCode.MatchWinReasonHigherVp => MatchWinReason.HigherVp,
        MatchWinReasonCode.MatchWinReasonHigherBaseHp => MatchWinReason.HigherBaseHp,
        MatchWinReasonCode.MatchWinReasonHigherOutpostHp => MatchWinReason.HigherOutpostHp,
        MatchWinReasonCode.MatchWinReasonHigherDamage => MatchWinReason.HigherDamage,
        MatchWinReasonCode.MatchWinReasonHigherLivingHp => MatchWinReason.HigherLivingHp,
        MatchWinReasonCode.MatchWinReasonEarlierFirstDamage => MatchWinReason.EarlierFirstDamage,
        MatchWinReasonCode.MatchWinReasonHigherAmmoFired => MatchWinReason.HigherAmmoFired,
        MatchWinReasonCode.MatchWinReasonEarlierFirstShot => MatchWinReason.EarlierFirstShot,
        MatchWinReasonCode.MatchWinReasonDraw => MatchWinReason.Draw,
        MatchWinReasonCode.MatchWinReasonAborted => MatchWinReason.Aborted,
        MatchWinReasonCode.MatchWinReasonManualDecision => MatchWinReason.ManualDecision,
        _ => MatchWinReason.None
    };

    public static string DecodeWinReason(MatchWinReasonCode code) =>
        MatchWinReasonText.ToDisplayText(DecodeWinReasonEnum(code));

    private static TeamStats Team(RefereeTeamSnapshot team, double lambda, bool shield)
    {
        var stats = new TeamStats
        {
            Control = team.Control, Damage = team.DamageDealt, Shots = team.AmmoFired,
            Hp = team.LivingInfantryHp, Logistics = lambda, Shield = shield,
            AmmoPurchased = team.AmmoPurchased, ControlRemainder = team.ControlRemainder
        };
        if (team.MinimumBaseHp is { } lowest) stats.MinimumBaseHp = lowest;
        if (team.FirstDamageTimeSeconds is { } damage) stats.FirstDamage = damage;
        if (team.FirstShotTimeSeconds is { } shot) stats.FirstShot = shot;
        if (team.DartWindowSeconds is { } remaining) stats.DartWindowSeconds = remaining;
        return stats;
    }

    private static RuneSideTick EncodeRune(RuneSide side) => new()
    {
        Stage = (int)side.Stage, Large = side.Large, NoTimeout = side.NoTimeout,
        InStepMode = side.InStepMode, AutoStepRemaining = side.AutoStepRemaining,
        Opportunities = side.Opportunities, CompletedLarge = side.CompletedLarge,
        Lit = side.Lit, Locked = side.Locked, Groups = side.Groups, Remaining = side.Remaining,
        ArmTime = side.ArmTime, Blanking = side.Blanking, BonusExperience = side.BonusExperience,
        Rings = { side.Rings }, Average = side.Average
    };

    private static RuneSide DecodeRune(RuneSideTick side) => new()
    {
        Stage = (RuneStage)side.Stage, Large = side.Large, NoTimeout = side.NoTimeout,
        InStepMode = side.InStepMode, AutoStepRemaining = side.AutoStepRemaining,
        Opportunities = side.Opportunities, CompletedLarge = side.CompletedLarge,
        Lit = side.Lit, Locked = side.Locked, Groups = side.Groups, Remaining = side.Remaining,
        ArmTime = side.ArmTime, Blanking = side.Blanking, BonusExperience = side.BonusExperience,
        Rings = side.Rings.Count == 10 ? side.Rings.ToArray() : new int[10]
    };

    public static MatchTick Encode(MatchStateSnapshot s, bool participantsOnly = false)
    {
        var result = new MatchTick
        {
            Format = (int)s.Format, Stage = (uint)s.Phase, PhaseRemainingSeconds = s.RemainingSeconds,
            Elapsed = s.MatchElapsedSeconds, TotalSeconds = s.TotalSeconds, PausedFromPhase = (uint)s.PausedFromPhase,
            RedScore = s.RedScore, BlueScore = s.BlueScore,
            Sequence = s.Sequence, EventSequence = s.EventSequence, ResetSequence = s.ResetSequence,
            CurrentRound = s.CurrentRound, TotalRounds = s.TotalRounds, LastEventSeverity = (uint)s.LastEventSeverity,
            RedGold = s.Red.Gold, BlueGold = s.Blue.Gold, RedBaseHp = s.Red.BaseHp, BlueBaseHp = s.Blue.BaseHp,
            RedOutpostHp = s.Red.OutpostHp, BlueOutpostHp = s.Blue.OutpostHp,
            WinReasonCode = EncodeWinReason(s.WinReason, s.Aborted),
            WinnerTeam = s.Aborted ? 4 : s.Winner.HasValue ? (int)s.Winner.Value + 1 : s.Phase == MatchPhase.Finished ? 3 : 0,
            Red = Team(s.Red, s.RedLogisticsLambda, s.RedBaseInvulnerable),
            Blue = Team(s.Blue, s.BlueLogisticsLambda, s.BlueBaseInvulnerable),
            StoppedOutposts = s.StoppedOutposts, RedRebuilds = s.RedRebuilds, BlueRebuilds = s.BlueRebuilds,
            OpenBaseMask = s.OpenBaseMask,
            RedFortressSpent = s.RedFortressSpent, BlueFortressSpent = s.BlueFortressSpent,
            RedFortressSeconds = s.RedFortressSeconds, BlueFortressSeconds = s.BlueFortressSeconds,
            RedOutpostOwner = (uint)s.RedOutpostOwner + 1u,
            BlueOutpostOwner = (uint)s.BlueOutpostOwner + 1u
        };
        if (s.Rune is { } rune)
        {
            result.Rune = new PowerRuneTick
            {
                Angle = rune.Motion.Angle, Direction = rune.Motion.Direction, Time = rune.Motion.Time,
                Frequency = rune.Motion.Frequency, Amplitude = rune.Motion.Amplitude,
                Red = EncodeRune(rune.Red), Blue = EncodeRune(rune.Blue), Granted = rune.Granted,
                PracticeLarge = rune.PracticeLarge, Stopped = rune.Stopped
            };
        }
        foreach (var r in s.Robots)
        {
            if (participantsOnly && !r.IsOnline && !r.HasEverJoined) continue;
            result.Robots.Add(new RobotMatchStatus
            {
                RobotId = r.RobotId, Hp = r.Hp, MaxHp = r.MaxHp, CurrentHeat = r.Heat,
                HeatLimit = r.HeatLimit, Cooling = r.CoolingPerSecond, AmmoRemaining = r.AllowedAmmo, Reserve = r.ReserveAmmo,
                Level = (uint)r.Level, Experience = (int)r.Experience,
                ExperienceTenths = (uint)Math.Round((r.Experience % 1) * 10), Online = r.IsOnline,
                FireLockRemainingSeconds = r.FireLockRemainingSeconds, FireLockTotalSeconds = r.FireLockTotalSeconds,
                IsMatchFireLocked = r.IsMatchFireLocked, IsHeatLocked = r.IsHeatLocked, IsLoggedOut = r.IsLoggedOut,
                HeatAtLock = r.HeatAtLock, LastAcceptedShot = r.LastAcceptedShot,
                Locked = r.IsFireLocked, Disabled = r.IsFpvDisabled, Combat = r.OutOfCombatRemainingSeconds,
                Respawn = r.RespawnRemainingSeconds, Invulnerable = r.InvulnerableRemainingSeconds,
                Chassis = (int)r.ChassisPriority, Weapon = (int)r.WeaponPriority, Damage = r.DamageDealt,
                Kills = r.Kills, Supply = r.CanBuyHere, Delivery = r.DeliverySeconds,
                RfidMask1 = (uint)r.RfidMask, RfidMask2 = (uint)(r.RfidMask >> 32), ChassisPowerWatts = (uint)r.ChassisPowerWatts,
                IsWeak = r.IsWeak, InvulnerableElapsed = r.InvulnerableElapsedSeconds,
                CaptureSeconds = r.CaptureSeconds, CaptureHoldSeconds = r.CaptureHoldSeconds,
                RespawnPowerBoost = r.RespawnPowerBoostSeconds, IsFortressActive = r.IsFortressActive,
                PenaltyPercent = r.PenaltyPercent, PenaltyOffenderId = (uint)r.PenaltyOffender,
                SentryMinutesCollected = r.SentryMinutesCollected,
                WeaknessRemaining = r.WeaknessRemainingSeconds, WeaknessTotal = r.WeaknessTotalSeconds,
                InvulnerableTotal = r.InvulnerableTotalSeconds,
                PendingAmmoDelay = r.PendingAmmoDelaySeconds, PendingHealDelay = r.PendingHealDelaySeconds,
                RespawnTotal = r.RespawnTotalSeconds, PendingAmmo = r.PendingAmmo,
                PendingHealAmount = r.PendingHealAmount, ReadBarRespawn = r.ReadBarRespawn,
                RedCardEjected = r.IsRedCardEjected, YellowCards = (uint)r.YellowCards, HasEverJoined = r.HasEverJoined,
                YellowWindowSeconds = r.YellowWindowSeconds, ScreenBlockSeconds = r.ScreenBlockSeconds,
                ChassisCutSeconds = r.ChassisCutSeconds, OverpowerRemainingSeconds = r.OverpowerRemainingSeconds
            });
            foreach (var b in r.Buffs)
            {
                var srcCode = b.SourceCode != RefereeBuffSource.None ? b.SourceCode : RefereeBuffSourceText.Parse(b.Source);
                var totalDuration = b.TotalDurationSeconds > 0 ? b.TotalDurationSeconds : b.RemainingSeconds;
                result.RobotBuffs.Add(new RobotBuffSnapshot
                {
                    RobotId = r.RobotId, BuffKind = (uint)b.Kind, SourceCode = (uint)srcCode,
                    Value = (float)b.Value, RemainingSeconds = (float)b.RemainingSeconds,
                    TotalDurationSeconds = (float)totalDuration, SustainedActive = b.IsSustainedActive,
                    OutpostSide = b.OutpostSide.HasValue ? (uint)b.OutpostSide.Value + 1 : 0
                });
            }
        }
        foreach (var t in s.Territories)
            result.Territories.Add(new TerritoryControlState
            {
                Team = (uint)t.Team, TerritoryKind = (uint)t.Kind, FullOwner = (uint)t.FullOwner,
                TemporaryOwner = t.TemporaryOwner.HasValue ? (uint)t.TemporaryOwner.Value + 1 : 0,
                CaptureProgressSeconds = (float)t.CaptureProgressSeconds, FullControlProgressSeconds = (float)t.FullControlProgressSeconds,
                RedActive = t.RedActive, BlueActive = t.BlueActive,
                HighGroundHolder = t.HighGroundHolder.HasValue ? (uint)t.HighGroundHolder.Value + 1 : 0
            });
        foreach (var z in s.ControlZones)
            result.Zones.Add(new ZoneState
            {
                Id = z.Id, Owner = z.Owner.HasValue ? (int)z.Owner.Value + 1 : 0,
                Red = z.RedCaptureProgressSeconds, Blue = z.BlueCaptureProgressSeconds,
                RedActive = z.RedActive, BlueActive = z.BlueActive
            });
        return result;
    }

    private static RefereeTeamSnapshot Team(TeamStats t, RefereeTeam side, int gold, int hp, int post) =>
        new(side, gold, t.Control, hp, post, t.Damage, t.Shots, t.Hp,
            t.HasFirstDamage ? t.FirstDamage : null, t.HasFirstShot ? t.FirstShot : null,
            t.AmmoPurchased)
        {
            DartWindowSeconds = t.HasDartWindowSeconds ? t.DartWindowSeconds : null,
            MinimumBaseHp = t.HasMinimumBaseHp ? t.MinimumBaseHp : null,
            ControlRemainder = t.ControlRemainder
        };

    public static MatchStateSnapshot Decode(MatchTick s)
    {
        var winReason = DecodeWinReasonEnum(s.WinReasonCode);
        var buffs = s.RobotBuffs.ToLookup(b => b.RobotId, DecodeBuff);
        return new MatchStateSnapshot(
            Enum.IsDefined((MatchPhase)s.Stage) ? (MatchPhase)s.Stage : MatchPhase.Waiting,
            s.PhaseRemainingSeconds, s.TotalSeconds,
            Enum.IsDefined((MatchPhase)s.PausedFromPhase) ? (MatchPhase)s.PausedFromPhase : MatchPhase.Running,
            s.RedScore, s.BlueScore, default, s.Sequence, s.EventSequence, s.CurrentRound, s.TotalRounds,
            Enum.IsDefined((RoomEventSeverity)s.LastEventSeverity) ? (RoomEventSeverity)s.LastEventSeverity : RoomEventSeverity.Info,
            s.ResetSequence)
        {
            Rune = s.Rune is { Red: not null, Blue: not null } rune ? new PowerRuneState(
                new(rune.Angle, rune.Direction, rune.Time, rune.Amplitude, rune.Frequency),
                DecodeRune(rune.Red), DecodeRune(rune.Blue), rune.Granted, rune.PracticeLarge, rune.Stopped) : null,
            Format = (MatchFormat)s.Format, MatchElapsedSeconds = s.Elapsed,
            Winner = s.WinnerTeam is 1 or 2 ? (RefereeTeam)(s.WinnerTeam - 1) : null,
            Red = Team(s.Red, RefereeTeam.Red, s.RedGold, s.RedBaseHp, s.RedOutpostHp),
            Blue = Team(s.Blue, RefereeTeam.Blue, s.BlueGold, s.BlueBaseHp, s.BlueOutpostHp),
            Robots = s.Robots.Select(r => DecodeRobot(r, buffs[r.RobotId].ToArray())).ToArray(),
            ControlZones = s.Zones.Select(z => new RefereeControlZoneSnapshot(z.Id, z.Owner == 0 ? null : (RefereeTeam)(z.Owner - 1),
                z.Red, z.Blue, z.RedActive, z.BlueActive)).ToArray(),
            Territories = s.Territories.Select(t => new RefereeTerritorySnapshot((RefereeTeam)t.Team, (RefereeTerritoryKind)t.TerritoryKind,
                (RefereeTeam)t.FullOwner, t.TemporaryOwner == 0 ? null : (RefereeTeam)(t.TemporaryOwner - 1),
                t.CaptureProgressSeconds, t.FullControlProgressSeconds, t.RedActive, t.BlueActive,
                t.HighGroundHolder is 1 or 2 ? (RefereeTeam)(t.HighGroundHolder - 1) : null)).ToArray(),
            RedLogisticsLambda = s.Red.Logistics, BlueLogisticsLambda = s.Blue.Logistics,
            RedBaseInvulnerable = s.Red.Shield, BlueBaseInvulnerable = s.Blue.Shield,
            WinReason = winReason, Aborted = s.WinnerTeam == 4,
            StoppedOutposts = s.StoppedOutposts, RedRebuilds = s.RedRebuilds, BlueRebuilds = s.BlueRebuilds, OpenBaseMask = s.OpenBaseMask,
            RedFortressSpent = s.RedFortressSpent, BlueFortressSpent = s.BlueFortressSpent,
            RedFortressSeconds = s.RedFortressSeconds, BlueFortressSeconds = s.BlueFortressSeconds,
            RedOutpostOwner = DecodeOutpostOwner(s.RedOutpostOwner, RefereeTeam.Red),
            BlueOutpostOwner = DecodeOutpostOwner(s.BlueOutpostOwner, RefereeTeam.Blue)
        };
    }

    private static RefereeBuff DecodeBuff(RobotBuffSnapshot b)
    {
        var code = Enum.IsDefined((RefereeBuffSource)b.SourceCode) ? (RefereeBuffSource)b.SourceCode : RefereeBuffSource.None;
        var source = code switch
        {
            RefereeBuffSource.Highland when b.Value == .25f => "terrain.CentralHighGround",
            RefereeBuffSource.OutpostTerritory => "terrain.OutpostPoint",
            RefereeBuffSource.Fortress when (RefereeBuffKind)b.BuffKind == RefereeBuffKind.Vulnerability => "terrain.EnemyFortress",
            RefereeBuffSource.Fortress => "refereeModels.Fortress",
            _ => RefereeBuffSourceText.ToDisplayText(code)
        };
        return new((RefereeBuffKind)b.BuffKind, b.Value, b.RemainingSeconds, source, code, b.TotalDurationSeconds, b.SustainedActive)
        {
            OutpostSide = b.OutpostSide is 1 or 2 ? (RefereeTeam)(b.OutpostSide - 1) : null
        };
    }

    private static RobotMatchUnitState DecodeRobot(RobotMatchStatus r, RefereeBuff[] buffs) =>
        new(Enum.IsDefined((RobotSlotId)r.RobotId) ? (RobotSlotId)r.RobotId : RobotSlotId.Spectator,
            r.Hp, r.MaxHp, (int)r.YellowCards, r.RedCardEjected, r.Online, (int)r.Level, r.HasEverJoined,
            r.YellowWindowSeconds, r.ScreenBlockSeconds, r.ChassisCutSeconds)
        {
            Heat = r.CurrentHeat, HeatLimit = r.HeatLimit, CoolingPerSecond = r.Cooling,
            OverpowerRemainingSeconds = r.OverpowerRemainingSeconds,
            AllowedAmmo = r.AmmoRemaining, ReserveAmmo = r.Reserve, Experience = r.Experience + r.ExperienceTenths / 10.0,
            FireLockRemainingSeconds = r.FireLockRemainingSeconds, FireLockTotalSeconds = r.FireLockTotalSeconds,
            IsMatchFireLocked = r.IsMatchFireLocked, IsHeatLocked = r.IsHeatLocked, IsLoggedOut = r.IsLoggedOut,
            HeatAtLock = r.HeatAtLock, LastAcceptedShot = r.LastAcceptedShot,
            IsFireLocked = r.Locked, IsFpvDisabled = r.Disabled, OutOfCombatRemainingSeconds = r.Combat,
            RespawnRemainingSeconds = r.Respawn, InvulnerableRemainingSeconds = r.Invulnerable,
            ChassisPriority = (ChassisPriority)r.Chassis, WeaponPriority = (WeaponPriority)r.Weapon,
            Buffs = buffs, DamageDealt = r.Damage, Kills = r.Kills, CanBuyHere = r.Supply, DeliverySeconds = r.Delivery,
            RfidMask = r.RfidMask1 | (ulong)r.RfidMask2 << 32, ChassisPowerWatts = (int)r.ChassisPowerWatts,
            IsWeak = r.IsWeak, InvulnerableElapsedSeconds = r.InvulnerableElapsed, RespawnPowerBoostSeconds = r.RespawnPowerBoost,
            PenaltyPercent = r.PenaltyPercent, PenaltyOffender = (RobotSlotId)r.PenaltyOffenderId,
            CaptureSeconds = r.CaptureSeconds, CaptureHoldSeconds = r.CaptureHoldSeconds,
            IsFortressActive = r.IsFortressActive, SentryMinutesCollected = r.SentryMinutesCollected,
            WeaknessRemainingSeconds = r.WeaknessRemaining, WeaknessTotalSeconds = r.WeaknessTotal,
            InvulnerableTotalSeconds = r.InvulnerableTotal, PendingAmmoDelaySeconds = r.PendingAmmoDelay,
            PendingHealDelaySeconds = r.PendingHealDelay, RespawnTotalSeconds = r.RespawnTotal,
            PendingAmmo = r.PendingAmmo, PendingHealAmount = r.PendingHealAmount, ReadBarRespawn = r.ReadBarRespawn
        };

    private static RefereeTeam DecodeOutpostOwner(uint encoded, RefereeTeam defaultOwner) => encoded switch
    {
        1 => RefereeTeam.Red,
        2 => RefereeTeam.Blue,
        _ => defaultOwner
    };
}
