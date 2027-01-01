import { FieldDevice, FieldOperation, type PropPoseStateMsg } from '@/net/ProtoCodec';
import { clamp } from '../math3d';
import { TEAMS, teamIdx } from './propOverrides';
import type { PropState } from './propState';
import type { ArenaPropCommand, ArenaPropDeviceId, ArenaPropSpinDir } from './propTypes';

const DEVICE_CODE = {
  base: FieldDevice.BASE,
  station: FieldDevice.STATION,
  energy: FieldDevice.ENERGY,
  outpost: FieldDevice.OUTPOST,
  core: FieldDevice.CORE,
} as const;

function deviceId(code: number | undefined): ArenaPropDeviceId {
  switch (code) {
    case FieldDevice.STATION: return 'station';
    case FieldDevice.ENERGY: return 'energy';
    case FieldDevice.OUTPOST: return 'outpost';
    case FieldDevice.CORE: return 'core';
    default: return 'base';
  }
}

function spinCode(spin: ArenaPropSpinDir): number {
  return spin === 'stop' ? 0 : spin === 'ccw' ? 2 : 1;
}

function spinDirection(code: number): ArenaPropSpinDir {
  return code === 0 ? 'stop' : code === 2 ? 'ccw' : 'cw';
}

/** Only manually controlled devices are included. A manual IK pose requires all six axes. */
export function exportPropStates(
  { buildings: { base, station, outpost }, core, energy, overrides }: PropState,
  revision: number,
): PropPoseStateMsg[] {
  const out: PropPoseStateMsg[] = [];
  for (const s of [0, 1] as const) {
    const team = TEAMS[s];
    const edit = { team: s, operation: FieldOperation.EDIT, revision: Math.max(1, revision) };
    if (overrides.has(team, 'base')) {
      out.push({
        ...edit,
        device: FieldDevice.BASE,
        baseHp: Math.round(base[s].hp),
        baseOpening: base[s].opening,
        baseOffsetMm: base[s].offsetMm,
      });
    }
    if (overrides.has(team, 'station')) {
      out.push({ ...edit, device: FieldDevice.STATION, stationDoor: station[s].door });
    }
    if (overrides.has(team, 'energy')) {
      out.push({
        ...edit,
        device: FieldDevice.ENERGY,
        energySpec: energy.spec,
        energyMotion: !energy.running ? 0 : energy.reverse !== (s === 1) ? 2 : 1,
      });
    }
    if (overrides.has(team, 'outpost')) {
      const o = outpost[s];
      out.push({
        ...edit,
        device: FieldDevice.OUTPOST,
        outpostHp: Math.round(o.hp),
        outpostSpin: !o.spinning ? 0 : o.reverse ? 2 : 1,
        outpostColor: teamIdx(o.owner),
      });
    }
    if (overrides.has(team, 'core')) {
      const c = core.arms[s];
      const coreEdit = { ...edit, device: FieldDevice.CORE, difficulty: core.difficulty };
      out.push({ ...coreEdit, coreTarget: c.targetDeg });
      if (c.manualPose) {
        for (let i = 0; i < c.pose.length; i++) {
          out.push({ ...coreEdit, corePoseIndex: i, corePoseValue: c.pose[i] });
        }
      }
    }
  }
  return out;
}

function finite(value: number | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/** A wire edit may include HP and motion together. Preserve their application order. */
export function decodePropCommands(prop: PropPoseStateMsg): ArenaPropCommand[] {
  const op = prop.operation ?? FieldOperation.EDIT;
  if (op === FieldOperation.RESET_ALL) return [{ type: 'resetAll' }];
  const team = prop.team === 1 ? 'blue' : 'red';
  const device = deviceId(prop.device);
  if (op === FieldOperation.RESET_DEVICE) return [{ type: 'resetDevice', device, team }];

  const difficulty = typeof prop.difficulty === 'number'
    ? clamp(Math.round(prop.difficulty), 0, 3) as 0 | 1 | 2 | 3
    : undefined;
  const step = op === FieldOperation.INTERACT_STEP || op === FieldOperation.NEXT_STEP;
  const auto = op === FieldOperation.INTERACT_AUTO || op === FieldOperation.RESUME_AUTO;
  if (step || auto) {
    if (device === 'energy') {
      const isLarge = typeof prop.energySpec === 'number' ? prop.energySpec === 1 : undefined;
      return [{ type: step ? 'energyStep' : 'energyAuto', team, isLarge }];
    }
    if (device === 'core') {
      return [{ type: step ? 'coreStep' : 'coreAuto', team, difficulty }];
    }
    return [];
  }

  const commands: ArenaPropCommand[] = [];
  const commit = op !== FieldOperation.PREVIEW_HP;
  switch (device) {
    case 'base':
      if (finite(prop.baseHp)) commands.push({ type: 'setBaseHp', team, hp: prop.baseHp, commit });
      if (finite(prop.baseOpening)) commands.push({ type: 'setBaseOpening', team, opening: prop.baseOpening });
      if (finite(prop.baseOffsetMm)) commands.push({ type: 'setBaseCrownOffsetMm', team, offsetMm: prop.baseOffsetMm });
      break;
    case 'station':
      if (finite(prop.stationDoor)) commands.push({ type: 'setStationDoor', team, door: prop.stationDoor });
      break;
    case 'energy':
      if (typeof prop.energySpec === 'number') {
        commands.push({ type: 'setEnergySpec', team, isLarge: prop.energySpec === 1 });
      }
      if (typeof prop.energyMotion === 'number') {
        commands.push({ type: 'setEnergyMotion', team, spinDir: spinDirection(prop.energyMotion) });
      }
      break;
    case 'outpost':
      if (finite(prop.outpostHp)) commands.push({ type: 'setOutpostHp', team, hp: prop.outpostHp, commit });
      if (typeof prop.outpostSpin === 'number') {
        commands.push({ type: 'setOutpostSpin', team, spinDir: spinDirection(prop.outpostSpin) });
      }
      if (typeof prop.outpostColor === 'number') {
        commands.push({ type: 'setOutpostOwner', team, owner: prop.outpostColor === 1 ? 'blue' : 'red' });
      }
      break;
    case 'core': {
      if (difficulty !== undefined) commands.push({ type: 'setCoreDifficulty', difficulty });
      if (finite(prop.coreTarget)) commands.push({ type: 'setCoreTarget', team, targetDeg: prop.coreTarget });
      const index = prop.corePoseIndex;
      if (finite(index) && Number.isInteger(index) && index >= 0 && index <= 5 && finite(prop.corePoseValue)) {
        commands.push({ type: 'setCorePose', team, index: index as 0 | 1 | 2 | 3 | 4 | 5, value: prop.corePoseValue });
      }
      break;
    }
  }
  return commands;
}

/** Commands without a field in PropPoseState stay local. */
export function arenaPropCommandToProto(cmd: ArenaPropCommand, revision = 1): PropPoseStateMsg | null {
  const team = 'team' in cmd && cmd.team === 'blue' ? 1 : 0;
  const edit = { team, operation: FieldOperation.EDIT, revision };
  switch (cmd.type) {
    case 'resetAll':
      return { team, device: FieldDevice.BASE, operation: FieldOperation.RESET_ALL, revision };
    case 'resetDevice':
      return { team, device: DEVICE_CODE[cmd.device], operation: FieldOperation.RESET_DEVICE, revision };
    case 'setBaseHp':
    case 'setOutpostHp': {
      const operation = cmd.commit === false ? FieldOperation.PREVIEW_HP : FieldOperation.EDIT;
      const hp = Math.round(cmd.hp);
      return cmd.type === 'setBaseHp'
        ? { team, device: FieldDevice.BASE, operation, revision, baseHp: hp }
        : { team, device: FieldDevice.OUTPOST, operation, revision, outpostHp: hp };
    }
    case 'setBaseOpening':
      return { ...edit, device: FieldDevice.BASE, baseOpening: cmd.opening };
    case 'setBaseOpenSmooth':
      return { ...edit, device: FieldDevice.BASE, baseOpening: cmd.open ? 1 : 0 };
    case 'setBaseCrownOffsetMm':
      return { ...edit, device: FieldDevice.BASE, baseOffsetMm: cmd.offsetMm };
    case 'setStationDoor':
      return { ...edit, device: FieldDevice.STATION, stationDoor: cmd.door };
    case 'setStationDoorSmooth':
      return { ...edit, device: FieldDevice.STATION, stationDoor: cmd.open ? 1 : 0 };
    case 'setOutpostSpin':
      return { ...edit, device: FieldDevice.OUTPOST, outpostSpin: spinCode(cmd.spinDir) };
    case 'setOutpostBrakeSmooth':
      return { ...edit, device: FieldDevice.OUTPOST, outpostSpin: 0 };
    case 'setOutpostOwner':
      return { ...edit, device: FieldDevice.OUTPOST, outpostColor: teamIdx(cmd.owner) };
    case 'setEnergySpec':
      return { ...edit, device: FieldDevice.ENERGY, energySpec: cmd.isLarge ? 1 : 0 };
    case 'setEnergyMotion':
      return { ...edit, device: FieldDevice.ENERGY, energyMotion: spinCode(cmd.spinDir) };
    case 'energyStep':
    case 'energyAuto':
      return {
        team,
        device: FieldDevice.ENERGY,
        operation: cmd.type === 'energyStep' ? FieldOperation.INTERACT_STEP : FieldOperation.INTERACT_AUTO,
        revision,
        ...(cmd.isLarge !== undefined ? { energySpec: cmd.isLarge ? 1 : 0 } : {}),
      };
    case 'setCoreDifficulty':
      return { ...edit, device: FieldDevice.CORE, difficulty: cmd.difficulty };
    case 'coreStep':
    case 'coreAuto':
      return {
        team,
        device: FieldDevice.CORE,
        operation: cmd.type === 'coreStep' ? FieldOperation.INTERACT_STEP : FieldOperation.INTERACT_AUTO,
        revision,
        ...(cmd.difficulty !== undefined ? { difficulty: cmd.difficulty } : {}),
      };
    case 'setCoreTarget':
      return { ...edit, device: FieldDevice.CORE, coreTarget: cmd.targetDeg };
    case 'setCorePose':
      return { ...edit, device: FieldDevice.CORE, corePoseIndex: cmd.index, corePoseValue: cmd.value };
    default:
      return null;
  }
}
