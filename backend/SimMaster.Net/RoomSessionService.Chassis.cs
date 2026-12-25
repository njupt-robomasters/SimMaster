using SimMaster.Core;
using P = SimMaster.Proto;

namespace SimMaster.Net;

public sealed partial class RoomSessionService
{
    private RobotSlotId _trippedSlot;

    // Observe the local power circuit, not the replicated referee countdown. Warmup
    // still latches the edge so a cut spanning the start signal cannot cost match HP.
    public void ObserveChassisCut(RobotSlotId slot, double remainingSeconds)
    {
        if (slot != LocalRobotSlot || !double.IsFinite(remainingSeconds)) return;
        if (remainingSeconds <= 0 || slot == RobotSlotId.Spectator || EffectiveRobotParameters.ChassisUnlimitedPower)
        {
            _trippedSlot = RobotSlotId.Spectator;
            return;
        }
        if (_trippedSlot == slot) return;
        _trippedSlot = slot;
        var room = CurrentRoom;
        if (room.MatchState.Phase is not (MatchPhase.Preparation or MatchPhase.Running) || room.MapId == ArenaMapId.LabFlat) return;
        SendCombat(new()
        {
            PlayerAction = new()
            {
                ReqId = (uint)Interlocked.Increment(ref _actionSequence),
                RobotId = (uint)slot,
                Action = P.PlayerActionType.PlayerActionChassisOverpower,
                Overpower = new() { MapId = (uint)room.MapId, ResetSequence = room.MatchState.ResetSequence }
            }
        });
    }
}
