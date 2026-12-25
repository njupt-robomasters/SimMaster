using SimMaster.Referee;
using SimMaster.Core;

namespace SimMaster.Net;

public static class MatchStateMachine
{
    public const int DefaultBaseHp2027 = 10000;
    public const int DefaultOutpostHp2027 = 1000;
    public const int DefaultEconomy2027 = 800;
    public const int Default3v3Economy2027 = 200;
    public const int Default3v3ControlVp2027 = 600;
    public const int Default1v1InfantryHp2027 = 200;

    /// <summary>
    /// UI-1.4: Manual match verdict (Red Loss / Blue Loss / Abort) is strictly forbidden during
    /// Waiting / Preparation / SelfCheck / Countdown (and pauses from pre-match stages) or Finished.
    /// Enabled ONLY once the 5s countdown has completed and the match is Running (or Paused mid-Running).
    /// </summary>
    public static bool CanJudgeManually(MatchStateSnapshot ms) =>
        ms.Phase == MatchPhase.Running
        || (ms.Phase == MatchPhase.Paused && ms.PausedFromPhase == MatchPhase.Running);

    /// <summary>
    /// UI-1.8: Unified top-center clock formatter.
    /// In FreeRoam (LabFlat), displays countdown ONLY during Preparation / SelfCheck / Countdown
    /// (or Paused from Preparation/SelfCheck); all other phases (Waiting, Running, Finished, Paused from Running)
    /// ALWAYS display "FREE" so 999s / 16:39 never leaks to the HUD.
    /// </summary>
    public static string FormatClockText(MatchFormat format, MatchStateSnapshot ms)
    {
        if (format == MatchFormat.FreeRoam)
        {
            var isPreMatchCountdown = ms.Phase is MatchPhase.Preparation or MatchPhase.SelfCheck or MatchPhase.Countdown
                || (ms.Phase == MatchPhase.Paused && ms.PausedFromPhase is MatchPhase.Preparation or MatchPhase.SelfCheck);
            if (!isPreMatchCountdown)
                return "FREE";
        }
        var secs = Math.Max(0, (int)Math.Ceiling(ms.RemainingSeconds));
        return $"{secs / 60:D2}:{secs % 60:D2}";
    }

    public static bool IsUrgentCountdown(MatchFormat format, MatchStateSnapshot ms)
    {
        if (ms.Phase == MatchPhase.Countdown) return true;
        if (format == MatchFormat.FreeRoam) return false;
        var secs = Math.Max(0, (int)Math.Ceiling(ms.RemainingSeconds));
        return ms.Phase == MatchPhase.Running && secs <= 10;
    }

    public static MatchStateSnapshot CreateInitial(ArenaMapId mapId)
    {
        var format = ArenaMapMetadata.GetLockedFormat(mapId);
        var duration = ArenaMapMetadata.GetDefaultDurationSeconds(format);
        var hasBase = mapId is ArenaMapId.Arena7v7 or ArenaMapId.LabFlat;
        var is3v3 = mapId == ArenaMapId.Arena3v3;
        var is1v1 = mapId == ArenaMapId.Arena1v1;
        var initEcon = is3v3 ? Default3v3Economy2027 : (is1v1 || mapId == ArenaMapId.LabFlat) ? 0 : DefaultEconomy2027;
        var red = new RefereeTeamSnapshot(RefereeTeam.Red, initEcon, is3v3 ? Default3v3ControlVp2027 : 0,
            hasBase ? DefaultBaseHp2027 : 0, hasBase ? DefaultOutpostHp2027 : 0, 0, 0, 0, null, null);
        return new MatchStateSnapshot(RemainingSeconds: duration, TotalSeconds: duration,
            LastMessage: RoomMessage.Get("matchStateMachine.StandingBy"), Sequence: 1, EventSequence: 1)
        {
            Format = format,
            Red = red,
            Blue = red with { Team = RefereeTeam.Blue },
            Robots = RobotRoster2027.CreateDefaultUnits(mapId)
        };
    }

    public static MatchStateSnapshot SyncUnitParticipation(
        MatchStateSnapshot ms,
        ArenaMapId mapId,
        IEnumerable<RobotSlotId> onlineSlots,
        bool resetEverJoined = false, RobotSlotId loggedOutSlot = RobotSlotId.Spectator)
    {
        var online = new HashSet<RobotSlotId>(onlineSlots.Where(s => s != RobotSlotId.Spectator));
        var existing = EnsureUnits(ms.Robots, mapId);
        var next = new List<RobotMatchUnitState>(existing.Count);
        var changed = false;
        foreach (var u in existing)
        {
            var isOnline = online.Contains(u.Slot);
            var everJoined = resetEverJoined || ms.IsPractice ? isOnline : (u.HasEverJoined || isOnline);
            var loggedOut = !isOnline && everJoined && (u.Slot == loggedOutSlot || u.IsLoggedOut);
            if (u.IsOnline != isOnline || u.HasEverJoined != everJoined || u.IsLoggedOut != loggedOut)
            {
                changed = true;
                next.Add(u with { IsOnline = isOnline, HasEverJoined = everJoined, IsLoggedOut = loggedOut });
            }
            else
            {
                next.Add(u);
            }
        }
        return changed ? ms with { Robots = next } : ms;
    }

    private static RobotMatchUnitState Revive(RobotMatchUnitState u) => u with
                {
        YellowCards = 0, YellowWindowSeconds = 0, PenaltyPercent = 0, PenaltyOffender = RobotSlotId.Spectator,
        IsRedCardEjected = false, Hp = u.MaxHp, RespawnRemainingSeconds = 0, RespawnTotalSeconds = 0,
        ScreenBlockSeconds = 0, ChassisCutSeconds = 0, OverpowerRemainingSeconds = 0, IsWeak = false, WeaknessRemainingSeconds = 0,
        WeaknessTotalSeconds = 0, ReadBarRespawn = false, Heat = 0, HeatAtLock = 0, IsHeatLocked = false,
        IsFireLocked = false, IsFpvDisabled = false, FireLockRemainingSeconds = 0, FireLockTotalSeconds = 0,
        IsMatchFireLocked = false
    };

    public static MatchStateSnapshot ApplyCommand(
        MatchStateSnapshot ms,
        ArenaMapId mapId,
        RefereeCommandKind cmd,
        RobotSlotId? targetSlot = null,
        int? intValue = null)
    {
        var format = ArenaMapMetadata.GetLockedFormat(mapId);
        var defaultDur = ArenaMapMetadata.GetDefaultDurationSeconds(format);
        var units = EnsureUnits(ms.Robots, mapId);

        MatchStateSnapshot WithEvent(MatchStateSnapshot next, RoomMessage log) => next with
        {
            LastMessage = log,
            LastEventSeverity = cmd switch
            {
                RefereeCommandKind.EjectAll => RoomEventSeverity.Error,
                RefereeCommandKind.ReviveAll => RoomEventSeverity.Success,
                _ => RoomEventSeverity.Info
            },
            Sequence = ms.Sequence + 1,
            EventSequence = ms.EventSequence + 1
        };

        return cmd switch
        {
            RefereeCommandKind.StartPreparation => WithEvent(ms with
            {
                Phase = MatchPhase.Preparation,
                RemainingSeconds = mapId == ArenaMapId.Arena1v1 ? 120.0 : 180.0,
                TotalSeconds = mapId == ArenaMapId.Arena1v1 ? 120.0 : 180.0,
                Robots = units
            }, mapId == ArenaMapId.Arena1v1 ? RoomMessage.Get("matchStateMachine.2MinPreparationStarted") : RoomMessage.Get("matchStateMachine.3MinPreparationStarted")),

            RefereeCommandKind.SkipToSelfCheck => WithEvent(ms with
            {
                Phase = MatchPhase.SelfCheck,
                RemainingSeconds = 15.0,
                TotalSeconds = 15.0,
                Robots = units.Select(u => u.ResetHealth()).ToArray()
            }, RoomMessage.Get("matchStateMachine.15SRefereeCheckStarted")),

            RefereeCommandKind.StartCountdown => WithEvent(ms with
            {
                Phase = MatchPhase.Countdown,
                RemainingSeconds = 5.0,
                TotalSeconds = 5.0,
                Robots = units
            }, RoomMessage.Get("matchStateMachine.5SCountdownStarted")),

            RefereeCommandKind.StartMatch => WithEvent(ms with
            {
                Phase = MatchPhase.Running,
                RemainingSeconds = ms.IsPractice || ms.Phase == MatchPhase.Finished ? defaultDur : ms.RemainingSeconds,
                MatchElapsedSeconds = ms.IsPractice ? 0 : ms.MatchElapsedSeconds,
                TotalSeconds = defaultDur,
                Robots = units
            }, RoomMessage.Get("matchStateMachine.MatchStarted")),

            // UI-1.2: 5s countdown (MatchPhase.Countdown) MUST NOT be paused!
            RefereeCommandKind.Pause when ms.Phase is MatchPhase.Preparation or MatchPhase.SelfCheck or MatchPhase.Running => WithEvent(ms with
            {
                Phase = MatchPhase.Paused,
                PausedFromPhase = ms.Phase
            }, RoomMessage.Format("matchStateMachine.Paused", ArenaMapMetadata.GetPhaseMessage(ms.Phase, format))),

            RefereeCommandKind.Resume when ms.Phase == MatchPhase.Paused => WithEvent(ms with
            {
                Phase = ms.PausedFromPhase
            }, RoomMessage.Format("matchStateMachine.Resumed", ArenaMapMetadata.GetPhaseMessage(ms.PausedFromPhase, format))),

            // UI-1.4: Manual verdict strictly enabled ONLY in Running or Paused-from-Running!
            RefereeCommandKind.AbortMatch when CanJudgeManually(ms) => WithEvent(ms with
            {
                Phase = MatchPhase.Finished
            }, RoomMessage.Get("matchStateMachine.MatchAborted")),

            RefereeCommandKind.DeclareRedLoss when CanJudgeManually(ms) => WithEvent(ms with
            {
                Phase = MatchPhase.Finished,
                BlueScore = ms.BlueScore + 1
            }, RoomMessage.Get("matchStateMachine.BlueWinsByDecision1")),

            RefereeCommandKind.DeclareBlueLoss when CanJudgeManually(ms) => WithEvent(ms with
            {
                Phase = MatchPhase.Finished,
                RedScore = ms.RedScore + 1
            }, RoomMessage.Get("matchStateMachine.RedWinsByDecision1")),

            RefereeCommandKind.Reset => CreateInitial(mapId) with
            {
                RedScore = ms.RedScore,
                BlueScore = ms.BlueScore,
                CurrentRound = Math.Clamp(ms.CurrentRound + (ms.Phase == MatchPhase.Finished ? 1 : 0), 1, Math.Max(1, ms.TotalRounds)),
                TotalRounds = Math.Max(1, ms.TotalRounds),
                ResetSequence = ms.ResetSequence + 1,
                LastMessage = RoomMessage.Get("lanRoomClient.MatchReset"),
                Sequence = ms.Sequence + 1,
                EventSequence = ms.EventSequence + 1
            },

            RefereeCommandKind.IssueYellowCard when targetSlot.HasValue => CardPenalty.Apply(ms, units, targetSlot.Value),

            RefereeCommandKind.IssueRedCard when targetSlot.HasValue => ApplyUnitUpdate(
                ms, units, targetSlot.Value,
                u => u with { Hp = 0, IsRedCardEjected = true, ScreenBlockSeconds = 0, ChassisCutSeconds = 0, OverpowerRemainingSeconds = 0 },
                RoomMessage.Format("matchStateMachine.EjectedByRedCard", targetSlot.Value), RoomEventSeverity.Error),

            RefereeCommandKind.ReviveRobot when targetSlot.HasValue && units.Any(u => u.Slot == targetSlot) => ApplyUnitUpdate(
                ms, units, targetSlot.Value,
                Revive,
                RoomMessage.Format("matchStateMachine.Respawned", targetSlot.Value), RoomEventSeverity.Success),

            RefereeCommandKind.SetRobotLevel when targetSlot.HasValue && RobotRoster2027.SupportsLevel(targetSlot.Value) =>
                ApplyUnitUpdate(
                    ms, units, targetSlot.Value,
                    u => u with { Level = Math.Clamp(intValue ?? u.Level, 1, 10) },
                    RoomMessage.Format("matchStateMachine.SetToLevel", targetSlot.Value, Math.Clamp(intValue ?? 1, 1, 10))),

            RefereeCommandKind.BothYellowCard => CardPenalty.Apply(ms, units, null),

            RefereeCommandKind.EjectAll => WithEvent(ms with
            {
                Robots = units.Select(u => u with { Hp = 0, IsRedCardEjected = true, ScreenBlockSeconds = 0, ChassisCutSeconds = 0, OverpowerRemainingSeconds = 0 }).ToList()
            }, RoomMessage.Get("matchStateMachine.AllRobotsEjected")),

            RefereeCommandKind.ReviveAll => WithEvent(ms with
            {
                Robots = units.Select(Revive).ToList()
            }, RoomMessage.Get("matchStateMachine.AllRobotsRespawned")),

            RefereeCommandKind.SetRedEconomy => WithEvent(ms with
            {
                Red = ms.Red with { Gold = Math.Clamp(intValue ?? ms.Red.Gold, 0, 99999) }
            }, RoomMessage.Format("matchStateMachine.RedCoinsSetTo", Math.Clamp(intValue ?? ms.Red.Gold, 0, 99999))),

            RefereeCommandKind.SetBlueEconomy => WithEvent(ms with
            {
                Blue = ms.Blue with { Gold = Math.Clamp(intValue ?? ms.Blue.Gold, 0, 99999) }
            }, RoomMessage.Format("matchStateMachine.BlueCoinsSetTo", Math.Clamp(intValue ?? ms.Blue.Gold, 0, 99999))),

            RefereeCommandKind.SetRedBaseHp when mapId == ArenaMapId.Arena3v3 => WithEvent(ms with
            {
                Red = ms.Red with { Control = Math.Clamp(intValue ?? ms.Red.Control, 0, Default3v3ControlVp2027) }
            }, RoomMessage.Format("matchStateMachine.RedControlPointsSetTo", Math.Clamp(intValue ?? ms.Red.Control, 0, Default3v3ControlVp2027))),

            RefereeCommandKind.SetBlueBaseHp when mapId == ArenaMapId.Arena3v3 => WithEvent(ms with
            {
                Blue = ms.Blue with { Control = Math.Clamp(intValue ?? ms.Blue.Control, 0, Default3v3ControlVp2027) }
            }, RoomMessage.Format("matchStateMachine.BlueControlPointsSetTo", Math.Clamp(intValue ?? ms.Blue.Control, 0, Default3v3ControlVp2027))),

            RefereeCommandKind.SetRedBaseHp when mapId == ArenaMapId.Arena1v1 => ApplyUnitUpdate(
                ms, units, RobotSlotId.Red3Infantry,
                u => u.IsRedCardEjected ? u : u with { Hp = Math.Clamp(intValue ?? u.Hp, 0, u.MaxHp) },
                RoomMessage.Format("matchStateMachine.RedInfantry3HpSetTo", Math.Clamp(intValue ?? Default1v1InfantryHp2027, 0, Default1v1InfantryHp2027))),

            RefereeCommandKind.SetBlueBaseHp when mapId == ArenaMapId.Arena1v1 => ApplyUnitUpdate(
                ms, units, RobotSlotId.Blue3Infantry,
                u => u.IsRedCardEjected ? u : u with { Hp = Math.Clamp(intValue ?? u.Hp, 0, u.MaxHp) },
                RoomMessage.Format("matchStateMachine.BlueInfantry3HpSetTo", Math.Clamp(intValue ?? Default1v1InfantryHp2027, 0, Default1v1InfantryHp2027))),

            RefereeCommandKind.SetRedBaseHp => WithEvent(ms with
            {
                Red = ms.Red with { BaseHp = Math.Clamp(intValue ?? ms.Red.BaseHp, 0, DefaultBaseHp2027) }
            }, RoomMessage.Format("matchStateMachine.RedBaseHpSetTo", Math.Clamp(intValue ?? ms.Red.BaseHp, 0, DefaultBaseHp2027))),

            RefereeCommandKind.SetBlueBaseHp => WithEvent(ms with
            {
                Blue = ms.Blue with { BaseHp = Math.Clamp(intValue ?? ms.Blue.BaseHp, 0, DefaultBaseHp2027) }
            }, RoomMessage.Format("matchStateMachine.BlueBaseHpSetTo", Math.Clamp(intValue ?? ms.Blue.BaseHp, 0, DefaultBaseHp2027))),

            RefereeCommandKind.SetRedOutpostHp => WithEvent(ms with
            {
                Red = ms.Red with { OutpostHp = Math.Clamp(intValue ?? ms.Red.OutpostHp, 0, DefaultOutpostHp2027) }
            }, RoomMessage.Format("matchStateMachine.RedOutpostHpSetTo", Math.Clamp(intValue ?? ms.Red.OutpostHp, 0, DefaultOutpostHp2027))),

            RefereeCommandKind.SetBlueOutpostHp => WithEvent(ms with
            {
                Blue = ms.Blue with { OutpostHp = Math.Clamp(intValue ?? ms.Blue.OutpostHp, 0, DefaultOutpostHp2027) }
            }, RoomMessage.Format("matchStateMachine.BlueOutpostHpSetTo", Math.Clamp(intValue ?? ms.Blue.OutpostHp, 0, DefaultOutpostHp2027))),

            RefereeCommandKind.SetRedScore => WithEvent(ms with
            {
                RedScore = Math.Clamp(intValue ?? ms.RedScore, 0, 99)
            }, RoomMessage.Format("matchStateMachine.RedWinsSetTo", Math.Clamp(intValue ?? ms.RedScore, 0, 99))),

            RefereeCommandKind.SetBlueScore => WithEvent(ms with
            {
                BlueScore = Math.Clamp(intValue ?? ms.BlueScore, 0, 99)
            }, RoomMessage.Format("matchStateMachine.BlueWinsSetTo", Math.Clamp(intValue ?? ms.BlueScore, 0, 99))),

            RefereeCommandKind.SetTotalRounds => ApplyTotalRounds(ms, Math.Clamp(intValue ?? ms.TotalRounds, 1, 99)),

            RefereeCommandKind.SetCurrentRound => WithEvent(ms with
            {
                CurrentRound = Math.Clamp(intValue ?? ms.CurrentRound, 1, Math.Max(1, ms.TotalRounds))
            }, RoomMessage.Format("matchStateMachine.Round", Math.Clamp(intValue ?? ms.CurrentRound, 1, Math.Max(1, ms.TotalRounds)), Math.Max(1, ms.TotalRounds))),

            _ => ms
        };
    }

    public static MatchStateSnapshot Tick(
        MatchStateSnapshot ms,
        ArenaMapId mapId,
        double dtSeconds,
        out bool changed)
    {
        changed = false;
        if (dtSeconds <= 0) return ms;
        var advanced = CardPenalty.Advance(ms, dtSeconds);
        changed = !ReferenceEquals(ms, advanced);
        ms = advanced;

        var format = ArenaMapMetadata.GetLockedFormat(mapId);
        var defaultDur = ArenaMapMetadata.GetDefaultDurationSeconds(format);

        switch (ms.Phase)
        {
            case MatchPhase.Preparation:
            {
                changed = true;
                var next = ms.RemainingSeconds - dtSeconds;
                if (next <= 0)
                {
                    return ms with
                    {
                        Phase = MatchPhase.SelfCheck,
                        RemainingSeconds = 15.0,
                        TotalSeconds = 15.0,
                        Robots = ms.Robots.Select(u => u.ResetHealth()).ToArray(),
                        LastMessage = RoomMessage.Get("matchStateMachine.PreparationComplete15SCheck"),
                        LastEventSeverity = RoomEventSeverity.Info,
                        Sequence = ms.Sequence + 1,
                        EventSequence = ms.EventSequence + 1
                    };
                }
                // Clock tick ONLY advances Sequence, NEVER EventSequence (prevents 1Hz duplicate log spam!)
                return ms with { RemainingSeconds = next, Sequence = ms.Sequence + 1 };
            }

            case MatchPhase.SelfCheck:
            {
                changed = true;
                var next = ms.RemainingSeconds - dtSeconds;
                if (next <= 0)
                {
                    return ms with
                    {
                        Phase = MatchPhase.Countdown,
                        RemainingSeconds = 5.0,
                        TotalSeconds = 5.0,
                        LastMessage = RoomMessage.Get("matchStateMachine.CheckComplete5SCountdown"),
                        LastEventSeverity = RoomEventSeverity.Info,
                        Sequence = ms.Sequence + 1,
                        EventSequence = ms.EventSequence + 1
                    };
                }
                return ms with { RemainingSeconds = next, Sequence = ms.Sequence + 1 };
            }

            case MatchPhase.Countdown:
            {
                changed = true;
                var next = ms.RemainingSeconds - dtSeconds;
                if (next <= 0)
                {
                    return ms with
                    {
                        Phase = MatchPhase.Running,
                        RemainingSeconds = defaultDur,
                        TotalSeconds = defaultDur,
                        MatchElapsedSeconds = 0,
                        LastMessage = RoomMessage.Get("matchStateMachine.MatchStarted"),
                        LastEventSeverity = RoomEventSeverity.Info,
                        Sequence = ms.Sequence + 1,
                        EventSequence = ms.EventSequence + 1
                    };
                }
                return ms with { RemainingSeconds = next, Sequence = ms.Sequence + 1 };
            }

            case MatchPhase.Running when format == MatchFormat.FreeRoam:
                // Advance the opening cue without starting a countdown on the practice field.
                changed = true;
                return ms with { MatchElapsedSeconds = ms.MatchElapsedSeconds + dtSeconds, Sequence = ms.Sequence + 1 };

            case MatchPhase.Running:
            {
                changed = true;
                var next = Math.Max(0, ms.RemainingSeconds - dtSeconds);
                var baseDestroyed = ms.Red.BaseHp <= 0 || ms.Blue.BaseHp <= 0;
                var finished = next <= 0 || baseDestroyed;
                if (!finished)
                {
                    return ms with
                    {
                        Phase = MatchPhase.Running,
                        RemainingSeconds = next,
                        Sequence = ms.Sequence + 1
                    };
                }

                // Auto +1 winner score on normal match completion (Base HP -> Outpost HP -> Total Unit HP)
                var winner = DetermineWinner(ms);
                var redScore = ms.RedScore + (winner > 0 ? 1 : 0);
                var blueScore = ms.BlueScore + (winner < 0 ? 1 : 0);
                var logText = winner > 0 ? RoomMessage.Get("matchStateMachine.RedWins1")
                    : winner < 0 ? RoomMessage.Get("matchStateMachine.BlueWins1")
                    : RoomMessage.Get("matchStateMachine.Draw");
                return ms with
                {
                    Phase = MatchPhase.Finished,
                    RemainingSeconds = next,
                    RedScore = redScore,
                    BlueScore = blueScore,
                    LastMessage = logText,
                    LastEventSeverity = RoomEventSeverity.Info,
                    Sequence = ms.Sequence + 1,
                    EventSequence = ms.EventSequence + 1
                };
            }

            default:
                return ms;
        }
    }

    private static IReadOnlyList<RobotMatchUnitState> EnsureUnits(IReadOnlyList<RobotMatchUnitState>? units, ArenaMapId mapId)
    {
        if (units is { Count: > 0 }) return units;
        return RobotRoster2027.CreateDefaultUnits(mapId);
    }

    private static MatchStateSnapshot ApplyTotalRounds(MatchStateSnapshot ms, int totalRounds)
    {
        var cur = Math.Clamp(ms.CurrentRound, 1, totalRounds);
        return ms with
        {
            LastEventSeverity = RoomEventSeverity.Info,
            TotalRounds = totalRounds,
            CurrentRound = cur,
            LastMessage = RoomMessage.Format("matchStateMachine.BoRound", totalRounds, cur, totalRounds),
            Sequence = ms.Sequence + 1,
            EventSequence = ms.EventSequence + 1
        };
    }

    private static int DetermineWinner(MatchStateSnapshot ms)
    {
        if (ms.Red.BaseHp != ms.Blue.BaseHp) return ms.Red.BaseHp > ms.Blue.BaseHp ? 1 : -1;
        if (ms.Red.OutpostHp != ms.Blue.OutpostHp) return ms.Red.OutpostHp > ms.Blue.OutpostHp ? 1 : -1;
        var redUnitHp = ms.Robots.Where(u => (int)u.Slot is > 0 and < 100).Sum(u => Math.Max(0, u.Hp));
        var blueUnitHp = ms.Robots.Where(u => (int)u.Slot >= 100).Sum(u => Math.Max(0, u.Hp));
        if (redUnitHp != blueUnitHp) return redUnitHp > blueUnitHp ? 1 : -1;
        return 0;
    }

    private static MatchStateSnapshot ApplyUnitUpdate(
        MatchStateSnapshot ms,
        IReadOnlyList<RobotMatchUnitState> units,
        RobotSlotId targetSlot,
        Func<RobotMatchUnitState, RobotMatchUnitState> updater,
        RoomMessage logText, RoomEventSeverity severity = RoomEventSeverity.Info)
    {
        var updated = new List<RobotMatchUnitState>(units.Count);
        foreach (var u in units)
        {
            updated.Add(u.Slot == targetSlot ? updater(u) : u);
        }

        return ms with
        {
            Robots = updated,
            LastMessage = logText,
            LastEventSeverity = severity,
            Sequence = ms.Sequence + 1,
            EventSequence = ms.EventSequence + 1
        };
    }
}
