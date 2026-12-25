using SimMaster.Core;

namespace SimMaster.Net;

// Operates on the authoritative roster so teaching mode and seats without a physics model share the same rules.
internal static class CardPenalty
{
    internal static MatchStateSnapshot Apply(MatchStateSnapshot state, IReadOnlyList<RobotMatchUnitState> units, RobotSlotId? target)
    {
        var offender = units.FirstOrDefault(u => u.Slot == target);
        if (target.HasValue && (offender is null || offender.IsRedCardEjected)) return state;
        var count = (offender?.YellowCards ?? 0) + 1;
        var eject = count >= 3;
        var message = RoomMessage.Get("cardPenalty.YellowCardsForBothTeams");
        if (offender is not null)
        {
            var name = offender.Slot;
            message = eject ? RoomMessage.Format("cardPenalty.EjectedAfterThreeYellowCards", name) : RoomMessage.Format("cardPenalty.YellowCard3", name, count);
        }

        RobotMatchUnitState Penalize(RobotMatchUnitState unit)
        {
            if (unit.IsRedCardEjected) return unit;
            if (offender is not null && RobotRoster2027.GetSeatRole(unit.Slot) != RobotRoster2027.GetSeatRole(offender.Slot))
                return unit;
            var responsible = unit.Slot == target;
            if (responsible && eject)
                return unit with { YellowCards = count, Hp = 0, IsRedCardEjected = true, ScreenBlockSeconds = 0, ChassisCutSeconds = 0, OverpowerRemainingSeconds = 0 };
            var sentry = responsible && unit.Slot is RobotSlotId.Red7Sentry or RobotSlotId.Blue7Sentry;
            int percent = responsible ? (unit.YellowWindowSeconds > 0 ? 30 : 15) : 5;
            int loss = (unit.MaxHp * percent + 50) / 100;
            return unit with
            {
                Hp = unit.Hp > 0 ? Math.Max(1, unit.Hp - loss) : 0,
                PenaltyPercent = percent,
                PenaltyOffender = target ?? RobotSlotId.Spectator,
                YellowCards = responsible ? count : unit.YellowCards,
                YellowWindowSeconds = responsible ? 30 : unit.YellowWindowSeconds,
                ScreenBlockSeconds = unit.ScreenBlockSeconds + (sentry ? 0 : responsible ? 5 : 2),
                ChassisCutSeconds = unit.ChassisCutSeconds + (sentry ? 2 : 0)
            };
        }

        return state with
        {
            Robots = units.Select(Penalize).ToArray(),
            LastEventSeverity = eject ? RoomEventSeverity.Error : RoomEventSeverity.Warn,
            LastMessage = message,
            Sequence = state.Sequence + 1,
            EventSequence = state.EventSequence + 1
        };
    }

    internal static MatchStateSnapshot Advance(MatchStateSnapshot state, double seconds)
    {
        if (state.Phase == MatchPhase.Paused || !double.IsFinite(seconds) || seconds <= 0)
            return state;
        RobotMatchUnitState[]? updated = null;
        for (int i = 0; i < state.Robots.Count; i++)
        {
            var unit = state.Robots[i];
            if (unit.YellowWindowSeconds <= 0 && unit.ScreenBlockSeconds <= 0 && unit.ChassisCutSeconds <= 0) continue;
            updated ??= state.Robots.ToArray();
            updated[i] = unit with
            {
                YellowWindowSeconds = Math.Max(0, unit.YellowWindowSeconds - seconds),
                ScreenBlockSeconds = Math.Max(0, unit.ScreenBlockSeconds - seconds),
                ChassisCutSeconds = Math.Max(0, unit.ChassisCutSeconds - seconds),
                OverpowerRemainingSeconds = Math.Max(0, unit.OverpowerRemainingSeconds - seconds)
            };
        }
        return updated is null ? state : state with { Robots = updated, Sequence = state.Sequence + 1 };
    }
}
