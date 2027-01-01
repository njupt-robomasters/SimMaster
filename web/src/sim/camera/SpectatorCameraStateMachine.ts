import type { CameraMode } from '@/contracts';

export interface SpectatorTabResult {
  handled: boolean;
  targetMode: CameraMode;
  targetRobotId: number; // 0 = Spectator (unattached)
  preserveTpvOrbit: boolean;
}

export interface SpectatorModeChangeResult {
  allowed: boolean;
  targetMode: CameraMode;
  targetObservedRobotId: number;
  clearCardSelection: boolean;
  resetTpvOrbit: boolean;
}

export interface ArenaSwitchCameraResult {
  targetMode: CameraMode;
  targetObservedRobotId: number;
  clearCardSelection: boolean;
}

/** Sorts 2027 robot IDs in official Red->Blue, number ascending order. */
export function sortRobotIdsOfficial(robotIds: readonly number[]): number[] {
  return [...robotIds].sort((a, b) => {
    const aBlue = a >= 100 ? 1 : 0;
    const bBlue = b >= 100 ? 1 : 0;
    if (aBlue !== bBlue) return aBlue - bBlue;
    return a - b;
  });
}

/**
 * Authoritative spectator camera & `Tab`-cycling state machine mirroring native `SimMaster`:
 * - Logged-in players NEVER Tab-cycle to other robots.
 * - Spectators in Modes 3/4/5 pressing `Tab` return to last attached robot + last attached mode (1 FPV or 2 TPV);
 *   if no memory or target vanished/dead, attaches to first alive online robot (Red->Blue ascending) in 1 FPV.
 * - Spectators in Modes 1/2 pressing `Tab` keep current person (1 or 2) and cycle alive online robots,
 *   preserving relative TPV orbit pose when in Mode 2.
 */
export class SpectatorCameraStateMachine {
  private lastAttachedRobotId: number | null = null;
  private lastAttachedMode: CameraMode = 1;

  get lastAttached(): { robotId: number | null; mode: CameraMode } {
    return { robotId: this.lastAttachedRobotId, mode: this.lastAttachedMode };
  }

  resetMemory(): void {
    this.lastAttachedRobotId = null;
    this.lastAttachedMode = 1;
  }

  recordAttachment(isPlayer: boolean, robotId: number, mode: CameraMode): void {
    if (isPlayer || robotId <= 0) return;
    if (mode !== 1 && mode !== 2) return;
    this.lastAttachedRobotId = robotId;
    this.lastAttachedMode = mode;
  }

  handleTabPressed(
    isPlayer: boolean,
    currentMode: CameraMode,
    currentObservedRobotId: number,
    aliveOnlineRobotIdsOrdered: readonly number[],
  ): SpectatorTabResult {
    if (isPlayer) {
      return {
        handled: false,
        targetMode: currentMode,
        targetRobotId: currentObservedRobotId,
        preserveTpvOrbit: false,
      };
    }

    if (aliveOnlineRobotIdsOrdered.length === 0) {
      return {
        handled: false,
        targetMode: currentMode,
        targetRobotId: 0,
        preserveTpvOrbit: false,
      };
    }

    if (currentMode === 1 || currentMode === 2) {
      const idx = aliveOnlineRobotIdsOrdered.indexOf(currentObservedRobotId);
      const nextId =
        idx < 0
          ? aliveOnlineRobotIdsOrdered[0]
          : aliveOnlineRobotIdsOrdered[(idx + 1) % aliveOnlineRobotIdsOrdered.length];
      this.lastAttachedRobotId = nextId;
      this.lastAttachedMode = currentMode;
      return {
        handled: true,
        targetMode: currentMode,
        targetRobotId: nextId,
        preserveTpvOrbit: currentMode === 2,
      };
    }

    // Non-attached spectator views (3 Broadcast / 4 TopDown / 5 FreeFly)
    if (
      this.lastAttachedRobotId !== null &&
      aliveOnlineRobotIdsOrdered.includes(this.lastAttachedRobotId)
    ) {
      const restoreMode: CameraMode =
        this.lastAttachedMode === 1 || this.lastAttachedMode === 2 ? this.lastAttachedMode : 1;
      return {
        handled: true,
        targetMode: restoreMode,
        targetRobotId: this.lastAttachedRobotId,
        preserveTpvOrbit: restoreMode === 2,
      };
    }

    const firstId = aliveOnlineRobotIdsOrdered[0];
    this.lastAttachedRobotId = firstId;
    this.lastAttachedMode = 1;
    return {
      handled: true,
      targetMode: 1,
      targetRobotId: firstId,
      preserveTpvOrbit: false,
    };
  }

  /**
   * Resolves a mode switch (`1..5`) for players and spectators:
   * - Switching to Broadcast (3) / TopDown (4) / FreeFly (5) clears active spectator target
   *   selection (`targetObservedRobotId = 0`, `clearCardSelection = true`) while preserving
   *   `lastAttached` memory so `Tab` can return to the previous robot.
   * - Spectators pressing 1/2 when 0 alive online robots exist is a no-op (`allowed: false`).
   */
  resolveModeChange(
    isPlayer: boolean,
    nextMode: CameraMode,
    currentMode: CameraMode,
    currentObservedRobotId: number,
    aliveOnlineRobotIdsOrdered: readonly number[],
  ): SpectatorModeChangeResult {
    if (isPlayer) {
      return {
        allowed: true,
        targetMode: nextMode,
        targetObservedRobotId: currentObservedRobotId,
        clearCardSelection: true,
        resetTpvOrbit: false,
      };
    }

    if (nextMode === 3 || nextMode === 4 || nextMode === 5) {
      return {
        allowed: true,
        targetMode: nextMode,
        targetObservedRobotId: 0,
        clearCardSelection: true,
        resetTpvOrbit: false,
      };
    }

    if (
      currentObservedRobotId <= 0 ||
      !aliveOnlineRobotIdsOrdered.includes(currentObservedRobotId)
    ) {
      return {
        allowed: false,
        targetMode: currentMode,
        targetObservedRobotId: 0,
        clearCardSelection: true,
        resetTpvOrbit: false,
      };
    }

    this.recordAttachment(false, currentObservedRobotId, nextMode);
    return {
      allowed: true,
      targetMode: nextMode,
      targetObservedRobotId: currentObservedRobotId,
      clearCardSelection: false,
      resetTpvOrbit: nextMode === 2,
    };
  }

  resolveAfterArenaSwitch(
    wasPlayer: boolean,
    nextLocalRobotId: number,
    currentMode: CameraMode,
    currentObservedRobotId: number,
    aliveOnlineRobotIdsInNewMap: readonly number[],
  ): ArenaSwitchCameraResult {
    const nextIsPlayer = nextLocalRobotId > 0;
    if (nextIsPlayer) {
      this.resetMemory();
      return {
        targetMode: currentMode,
        targetObservedRobotId: nextLocalRobotId,
        clearCardSelection: true,
      };
    }

    if (wasPlayer) {
      this.resetMemory();
      return {
        targetMode: 3, // Broadcast
        targetObservedRobotId: 0,
        clearCardSelection: true,
      };
    }

    if (
      this.lastAttachedRobotId !== null &&
      !aliveOnlineRobotIdsInNewMap.includes(this.lastAttachedRobotId)
    ) {
      this.lastAttachedRobotId = null;
      this.lastAttachedMode = 1;
    }

    if (currentMode === 1 || currentMode === 2) {
      if (currentObservedRobotId > 0 && aliveOnlineRobotIdsInNewMap.includes(currentObservedRobotId)) {
        this.recordAttachment(false, currentObservedRobotId, currentMode);
        return {
          targetMode: currentMode,
          targetObservedRobotId: currentObservedRobotId,
          clearCardSelection: false,
        };
      }

      this.resetMemory();
      return {
        targetMode: 3, // Broadcast
        targetObservedRobotId: 0,
        clearCardSelection: true,
      };
    }

    const nextObs =
      currentObservedRobotId > 0 && aliveOnlineRobotIdsInNewMap.includes(currentObservedRobotId)
        ? currentObservedRobotId
        : 0;
    return {
      targetMode: currentMode,
      targetObservedRobotId: nextObs,
      clearCardSelection: nextObs === 0,
    };
  }
}
