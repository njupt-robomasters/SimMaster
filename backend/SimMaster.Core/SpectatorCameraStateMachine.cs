namespace SimMaster.Core;

public readonly record struct SpectatorTabResult(
    bool Handled,
    CameraMode TargetMode,
    RobotSlotId TargetSlot,
    bool PreserveTpvOrbit);

public readonly record struct ArenaSwitchCameraResult(
    CameraMode TargetMode,
    RobotSlotId TargetObservedSlot,
    bool ClearCardSelection);

/// <summary>
/// UI-1.8 authoritative camera & Tab-cycling state machine for players and spectators:
/// - Logged-in players: NEVER Tab-cycle to other robots, NEVER left-click select top roster cards.
/// - Spectators in 3/4/5 pressing Tab: returns to last attached robot + last attached mode (1 FPV or 2 TPV);
///   if no memory or target vanished/dead, attaches to first alive online robot (Red->Blue, number ascending) in 1 FPV.
/// - Spectators in 1/2 pressing Tab: keeps current person (1 or 2) and cycles alive online robots in Red->Blue
///   ascending order, preserving relative TPV orbit pose when in mode 2. No-op when 0 alive online robots exist.
/// - Arena switch (treated as match reset):
///   * Player whose slot exists in new map keeps seat; if missing, drops to Spectator + 3 Broadcast.
///   * Spectator whose attached robot is gone/unoccupied in new map auto-falls back to 3 Broadcast and clears stale memory.
/// </summary>
public sealed class SpectatorCameraStateMachine
{
    public RobotSlotId? LastAttachedSlot { get; private set; }
    public CameraMode LastAttachedMode { get; private set; } = CameraMode.Fpv;

    public void ResetMemory()
    {
        LastAttachedSlot = null;
        LastAttachedMode = CameraMode.Fpv;
    }

    public void RecordAttachment(bool isPlayer, RobotSlotId slot, CameraMode mode)
    {
        if (isPlayer || slot == RobotSlotId.Spectator) return;
        if (mode is not (CameraMode.Fpv or CameraMode.Tpv)) return;
        LastAttachedSlot = slot;
        LastAttachedMode = mode;
    }

    public SpectatorTabResult HandleTabPressed(
        bool isPlayer,
        CameraMode currentMode,
        RobotSlotId currentObservedSlot,
        IReadOnlyList<RobotSlotId> aliveOnlineSlotsOrdered)
    {
        if (isPlayer)
            return new SpectatorTabResult(false, currentMode, currentObservedSlot, false);

        if (aliveOnlineSlotsOrdered is null || aliveOnlineSlotsOrdered.Count == 0)
            return new SpectatorTabResult(false, currentMode, RobotSlotId.Spectator, false);

        if (currentMode is CameraMode.Fpv or CameraMode.Tpv)
        {
            var idx = -1;
            for (var i = 0; i < aliveOnlineSlotsOrdered.Count; i++)
            {
                if (aliveOnlineSlotsOrdered[i] == currentObservedSlot)
                {
                    idx = i;
                    break;
                }
            }
            var nextSlot = idx < 0
                ? aliveOnlineSlotsOrdered[0]
                : aliveOnlineSlotsOrdered[(idx + 1) % aliveOnlineSlotsOrdered.Count];
            LastAttachedSlot = nextSlot;
            LastAttachedMode = currentMode;
            return new SpectatorTabResult(
                Handled: true,
                TargetMode: currentMode,
                TargetSlot: nextSlot,
                PreserveTpvOrbit: currentMode == CameraMode.Tpv);
        }

        // Non-attached spectator views (3 Broadcast / 4 TopDown / 5 FreeFly)
        if (LastAttachedSlot.HasValue && aliveOnlineSlotsOrdered.Contains(LastAttachedSlot.Value))
        {
            var restoreMode = LastAttachedMode is CameraMode.Fpv or CameraMode.Tpv
                ? LastAttachedMode
                : CameraMode.Fpv;
            return new SpectatorTabResult(
                Handled: true,
                TargetMode: restoreMode,
                TargetSlot: LastAttachedSlot.Value,
                PreserveTpvOrbit: restoreMode == CameraMode.Tpv);
        }

        var firstSlot = aliveOnlineSlotsOrdered[0];
        LastAttachedSlot = firstSlot;
        LastAttachedMode = CameraMode.Fpv;
        return new SpectatorTabResult(
            Handled: true,
            TargetMode: CameraMode.Fpv,
            TargetSlot: firstSlot,
            PreserveTpvOrbit: false);
    }

    public ArenaSwitchCameraResult ResolveAfterArenaSwitch(
        bool wasPlayer,
        RobotSlotId nextLocalSlot,
        CameraMode currentMode,
        RobotSlotId currentObservedSlot,
        IReadOnlyList<RobotSlotId> aliveOnlineSlotsInNewMap)
    {
        var nextIsPlayer = nextLocalSlot != RobotSlotId.Spectator;
        if (nextIsPlayer)
        {
            // Logged-in player kept seat on new map
            ResetMemory();
            var keepMode = currentMode is CameraMode.OrbitMenu ? CameraMode.Fpv : currentMode;
            return new ArenaSwitchCameraResult(keepMode, nextLocalSlot, ClearCardSelection: true);
        }

        if (wasPlayer)
        {
            // Player's slot does not exist on new map -> dropped to Spectator + 3 Broadcast
            ResetMemory();
            return new ArenaSwitchCameraResult(CameraMode.Broadcast, RobotSlotId.Spectator, ClearCardSelection: true);
        }

        // Spectator across arena switch
        var validSet = aliveOnlineSlotsInNewMap ?? Array.Empty<RobotSlotId>();
        if (LastAttachedSlot.HasValue && !validSet.Contains(LastAttachedSlot.Value))
        {
            LastAttachedSlot = null;
            LastAttachedMode = CameraMode.Fpv;
        }

        if (currentMode is CameraMode.Fpv or CameraMode.Tpv)
        {
            if (currentObservedSlot != RobotSlotId.Spectator && validSet.Contains(currentObservedSlot))
            {
                RecordAttachment(isPlayer: false, currentObservedSlot, currentMode);
                return new ArenaSwitchCameraResult(currentMode, currentObservedSlot, ClearCardSelection: false);
            }

            // Attached robot no longer exists or is unoccupied -> fall back cleanly to 3 Broadcast
            ResetMemory();
            return new ArenaSwitchCameraResult(CameraMode.Broadcast, RobotSlotId.Spectator, ClearCardSelection: true);
        }

        var nextObs = currentObservedSlot != RobotSlotId.Spectator && validSet.Contains(currentObservedSlot)
            ? currentObservedSlot
            : RobotSlotId.Spectator;
        return new ArenaSwitchCameraResult(currentMode, nextObs, ClearCardSelection: nextObs == RobotSlotId.Spectator);
    }
}
