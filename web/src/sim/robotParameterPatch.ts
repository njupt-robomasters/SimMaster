import { LAUNCHER_FIELDS, selectedLauncherPatch } from './launcherSettings';
import type { RobotParameters } from './types';

const NUMERIC_SETTINGS = [
  'projectileMuzzleSpeedMps', 'projectileSpeedRangeMps', 'heavyMuzzleSpeedMps', 'heavySpeedRangeMps',
  'directControlMoveSpeedMps', 'directControlSpinRateRadS', 'directControlMoveAccelMps2',
  'directControlSpinAccelRadS2', 'jumpHeightM', 'wheelFriction', 'directControlFireRateHz',
  'dispersionDistanceM', 'autoAimFovDeg',
] as const;
const SWITCH_SETTINGS = ['superCapEnabled', 'chassisUnlimitedPower', 'directControlHeatProtectionEnabled'] as const;

/** Editable local settings are explicit. Adding telemetry to RobotParameters never grants write access. */
type EditableSetting = typeof NUMERIC_SETTINGS[number] | typeof SWITCH_SETTINGS[number] | 'autoAimMode';
export type RobotParameterPatch = Partial<Pick<RobotParameters, EditableSetting>>;

/** A local edit updates both the simulation and the live MCU configuration for the selected launcher. */
export function robotParameterPatch(input: RobotParameterPatch, ammoType: keyof typeof LAUNCHER_FIELDS) {
  const patch = selectedLauncherPatch(input, ammoType);
  const simulation: RobotParameterPatch = {};
  for (const key of NUMERIC_SETTINGS) {
    const value = patch[key];
    if (typeof value === 'number') simulation[key] = value;
  }
  for (const key of SWITCH_SETTINGS) {
    const value = patch[key];
    if (typeof value === 'boolean') simulation[key] = value;
  }
  if (patch.autoAimMode === 'off' || patch.autoAimMode === 'enemy' || patch.autoAimMode === 'both') {
    simulation.autoAimMode = patch.autoAimMode;
  }
  const { wheelFriction, chassisUnlimitedPower, superCapEnabled, dispersionDistanceM } = simulation;
  const muzzleSpeedRangeMps = simulation[LAUNCHER_FIELDS[ammoType].range];
  const electrical = {
    ...(wheelFriction !== undefined && { wheelFriction }),
    ...(chassisUnlimitedPower !== undefined && { chassisUnlimitedPower }),
    ...(superCapEnabled !== undefined && { superCapEnabled }),
    ...(muzzleSpeedRangeMps !== undefined && { muzzleSpeedRangeMps }),
    ...(dispersionDistanceM !== undefined && { ballisticDispersionDistM: dispersionDistanceM }),
  };
  return { simulation, electrical: Object.keys(electrical).length ? electrical : undefined };
}
