import type { RobotManifest } from './types';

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
