import type { RobotManifest, RobotParameters } from './types';

export const RM_17MM_SPEED_LIMIT_MPS = 25;
export const RM_42MM_SPEED_LIMIT_MPS = 16.5;

export function isHeavyId(id: number): boolean {
  return id > 0 && id % 100 === 1;
}

/**
 * Resolves the launcher caliber (`'42mm' | '17mm'`) from weapon capability slots
 * (`Launcher42mm` / `42mm`) or 2027 Heavy robot seat rules (slot #1 = 42mm launcher).
 */
export function resolveWeaponAmmoType(
  robotId: number,
  manifest?: Pick<RobotManifest, 'capabilitySlots'> | null,
): '17mm' | '42mm' {
  const slots = manifest?.capabilitySlots;
  if (Array.isArray(slots) && slots.some((s) => /launcher42mm|\b42mm\b/i.test(s))) {
    return '42mm';
  }
  return isHeavyId(robotId) ? '42mm' : '17mm';
}

type ViewedLauncher = { robotId: number; launcherCaliberMm?: 17 | 42 };

export function hasHeavyLauncher(robot: ViewedLauncher): boolean {
  return robot.launcherCaliberMm === undefined ? isHeavyId(robot.robotId) : robot.launcherCaliberMm === 42;
}

export function launcherSpeedLimitMps(robot?: ViewedLauncher): number {
  return robot && hasHeavyLauncher(robot) ? RM_42MM_SPEED_LIMIT_MPS : RM_17MM_SPEED_LIMIT_MPS;
}

export const LAUNCHER_FIELDS = {
  '17mm': { speed: 'projectileMuzzleSpeedMps', range: 'projectileSpeedRangeMps' },
  '42mm': { speed: 'heavyMuzzleSpeedMps', range: 'heavySpeedRangeMps' },
} as const;

/** Local edits use the selected launcher. Full preferences and room packets carry both profiles. */
export function selectedLauncherPatch(
  patch: Partial<RobotParameters>,
  ammoType: keyof typeof LAUNCHER_FIELDS,
): Partial<RobotParameters> {
  if (ammoType === '17mm') return patch;
  const result = { ...patch };
  if (patch.projectileMuzzleSpeedMps !== undefined && patch.heavyMuzzleSpeedMps === undefined) {
    result.heavyMuzzleSpeedMps = patch.projectileMuzzleSpeedMps;
    delete result.projectileMuzzleSpeedMps;
  }
  if (patch.projectileSpeedRangeMps !== undefined && patch.heavySpeedRangeMps === undefined) {
    result.heavySpeedRangeMps = patch.projectileSpeedRangeMps;
    delete result.projectileSpeedRangeMps;
  }
  return result;
}

/** RoomCombat rounds direct-mode shots to 0.0001 m/s. HIL readings retain their measured precision. */
export function recordedShotSpeed(vectorSpeedMps: number, measuredSpeedMps = 0): number {
  if (!Number.isFinite(vectorSpeedMps)) return NaN;
  if (measuredSpeedMps === 0) return Math.round(vectorSpeedMps * 10000) / 10000;
  // Check that the float32 projection belongs to this sample. This tolerance
  // is never applied to the referee's speed limit.
  const matches = Math.abs(vectorSpeedMps - measuredSpeedMps) <= vectorSpeedMps * 5e-7;
  return matches && measuredSpeedMps > 0 ? measuredSpeedMps : NaN;
}
