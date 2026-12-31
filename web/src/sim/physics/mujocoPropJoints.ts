import type { RenderPropState } from '@/contracts';
import { clamp, DEG_TO_RAD } from '../math3d';
import type { PropJointBinding } from './mujocoWorkerTypes';

export function updatePropTargets(propJoints: PropJointBinding[], props: RenderPropState): boolean {
  let changed = false;
  for (const pj of propJoints) {
    let val = 0;
    const coreJoints = pj.side === 0 ? props.redCoreJoints : props.blueCoreJoints;
    switch (pj.channel) {
      case 'energy':
        val = props.powerRuneAngleRad;
        break;
      case 'outpost':
        val = pj.side === 0 ? props.redOutpostAngleRad : props.blueOutpostAngleRad;
        break;
      case 'base':
        val = clamp(pj.side === 0 ? props.redBaseOpening : props.blueBaseOpening, 0, 1);
        break;
      case 'door':
        val = clamp(pj.side === 0 ? props.stationDoorOpenRed : props.stationDoorOpenBlue, 0, 1);
        break;
      case 'crown':
        val =
          ((pj.side === 0 ? props.redBaseCrownOffsetMm : props.blueBaseCrownOffsetMm) ?? 0) * 0.001;
        break;
      case 'core_turn':
        val = ((pj.side === 0 ? props.redCoreTurnDeg : props.blueCoreTurnDeg) ?? 0) * DEG_TO_RAD;
        break;
      case 'core_shoulder':
        val = (coreJoints?.shoulder ?? 0) * DEG_TO_RAD;
        break;
      case 'core_elbow':
        val = (coreJoints?.elbow ?? 0) * DEG_TO_RAD;
        break;
      case 'core_wrist':
        val = (coreJoints?.wrist ?? 0) * DEG_TO_RAD;
        break;
      case 'core_yaw':
        val = (coreJoints?.yaw ?? 0) * DEG_TO_RAD;
        break;
      case 'core_spin':
        val = (coreJoints?.spin ?? 0) * DEG_TO_RAD;
        break;
      case 'core_roll':
        val = (coreJoints?.roll ?? 0) * DEG_TO_RAD;
        break;
      case 'core_lift':
        val = (coreJoints?.lift ?? 0) * 0.001;
        break;
      case 'core_pitch':
        val = -(coreJoints?.pitch ?? 0) * DEG_TO_RAD;
        break;
      default:
        continue;
    }
    if (Number.isFinite(val)) {
      let target = pj.offset + pj.scale * val;
      if (pj.minTarget !== undefined && pj.maxTarget !== undefined) {
        target = clamp(target, pj.minTarget, pj.maxTarget);
      }
      if (pj.target !== target) {
        pj.target = target;
        changed = true;
      }
    }
  }
  return changed;
}

export function restorePropJoints(
  propJoints: readonly PropJointBinding[],
  qpos: Float64Array,
  qvel: Float64Array,
): void {
  for (const pj of propJoints) {
    qpos[pj.qposAdr] = pj.target;
    qvel[pj.dofAdr] = 0;
  }
}
