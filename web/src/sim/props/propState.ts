import { createBuildingProps, resetBuilding } from './buildingProps';
import { createCoreProps, resetCore } from './coreProps';
import { createEnergyProps, resetEnergy } from './energyProps';
import { PropOverrides } from './propOverrides';
import type { ArenaPropDeviceId, ArenaPropTeamSide, PropCommandResult } from './propTypes';

/** A fresh match clears every device and manual flag. Wire revisions belong to the session. */
export function createPropState() {
  return {
    overrides: new PropOverrides(),
    buildings: createBuildingProps(),
    core: createCoreProps(),
    energy: createEnergyProps(),
  };
}

export type PropState = ReturnType<typeof createPropState>;

export function resetDeviceState(
  { buildings, core, energy, overrides }: PropState,
  device: ArenaPropDeviceId,
  team: ArenaPropTeamSide,
): PropCommandResult {
  overrides.clear(team, device);
  switch (device) {
    case 'energy':
      resetEnergy(energy, overrides, team);
      return {};
    case 'core':
      resetCore(core, overrides, team);
      return {};
    default:
      return resetBuilding(buildings, team, device);
  }
}

/** Continuous background rotation does not keep the prop controls animating. */
export function isPropAnimating({ buildings, core, energy }: PropState): boolean {
  for (const s of [0, 1] as const) {
    const arm = core.arms[s];
    const post = buildings.outpost[s];
    const lights = energy.lights[s];
    if (arm.level !== 0 && (arm.pauseAt <= 0 || arm.elapsed + 1e-4 < arm.pauseAt)) return true;
    if (!post.spinning && Math.abs(post.normalizedSpeed) > 1e-6) return true;
    if (buildings.base[s].direction !== 0 || buildings.station[s].direction !== 0) return true;
    if (lights.action !== 0 && !lights.waiting) return true;
  }
  return false;
}
