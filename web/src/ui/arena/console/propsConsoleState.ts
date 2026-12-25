import type { RenderPropState } from '@/contracts';

export type PropTabId = 'outpost' | 'base' | 'energy' | 'core' | 'station';
export type PropTeamSide = 'red' | 'blue';
export type SpinDirMode = 'stop' | 'ccw' | 'cw';
export type VerdictChoice = 'red-win' | 'blue-win' | 'draw';
export type RuneBladeState = 'off' | 'lit' | 'locked';

export interface TechCoreJointsState {
  turnDeg: number;
  shoulderDeg: number;
  elbowDeg: number;
  wristDeg: number;
  yawDeg: number;
  spinDeg: number;
  rollDeg: number;
  liftMm: number;
  pitchDeg: number;
}

export interface PropsConsoleState {
  activeProp: PropTabId;
  team: PropTeamSide;
  outpost: {
    red: { hp: number; speedRadS: number; spinDir: SpinDirMode; owner: PropTeamSide };
    blue: { hp: number; speedRadS: number; spinDir: SpinDirMode; owner: PropTeamSide };
  };
  base: {
    red: { hp: number; openingPct: number; crownOffsetMm: number; shieldOn: boolean };
    blue: { hp: number; openingPct: number; crownOffsetMm: number; shieldOn: boolean };
  };
  energy: {
    team: PropTeamSide;
    isLarge: boolean;
    spinDir: SpinDirMode;
    blades: [RuneBladeState, RuneBladeState, RuneBladeState, RuneBladeState, RuneBladeState];
  };
  core: {
    difficulty: 1 | 2 | 3 | 4;
    autoDemo: boolean;
    red: TechCoreJointsState;
    blue: TechCoreJointsState;
  };
  station: {
    redDoorPct: number;
    blueDoorPct: number;
    dartTarget: 'outpost' | 'base-fixed' | 'base-random';
    launchCount: number;
  };
}

export const PROP_TABS: ReadonlyArray<{ value: PropTabId; label: string }> = [
  { value: 'outpost', label: '前哨站' },
  { value: 'base', label: '基地' },
  { value: 'energy', label: '能量机关' },
  { value: 'core', label: '科技核心' },
  { value: 'station', label: '飞镖站' },
];

export const CORE_SLIDER_DEFS: ReadonlyArray<{
  key: keyof TechCoreJointsState;
  label: string;
  min: number;
  max: number;
  unit: string;
}> = [
  { key: 'turnDeg', label: 'Turn 旋转', min: -180, max: 180, unit: '°' },
  { key: 'shoulderDeg', label: 'Shoulder 肩', min: -90, max: 90, unit: '°' },
  { key: 'elbowDeg', label: 'Elbow 肘', min: -120, max: 120, unit: '°' },
  { key: 'wristDeg', label: 'Wrist 腕', min: -90, max: 90, unit: '°' },
  { key: 'yawDeg', label: 'Yaw 偏航', min: -90, max: 90, unit: '°' },
  { key: 'spinDeg', label: 'Spin 自转', min: -180, max: 180, unit: '°' },
  { key: 'rollDeg', label: 'Roll 翻滚', min: -45, max: 45, unit: '°' },
  { key: 'liftMm', label: 'Lift 升降', min: 0, max: 300, unit: 'mm' },
  { key: 'pitchDeg', label: 'Pitch 俯仰', min: 0, max: 90, unit: '°' },
];

export function createDefaultCoreJoints(): TechCoreJointsState {
  return {
    turnDeg: 0,
    shoulderDeg: 0,
    elbowDeg: 0,
    wristDeg: 0,
    yawDeg: 0,
    spinDeg: 0,
    rollDeg: 0,
    liftMm: 0,
    pitchDeg: 45,
  };
}

export function createInitialPropsConsoleState(): PropsConsoleState {
  return {
    activeProp: 'outpost',
    team: 'red',
    outpost: {
      red: { hp: 1000, speedRadS: 2.51, spinDir: 'cw', owner: 'red' },
      blue: { hp: 1000, speedRadS: 2.51, spinDir: 'cw', owner: 'blue' },
    },
    base: {
      red: { hp: 10000, openingPct: 0, crownOffsetMm: 0, shieldOn: false },
      blue: { hp: 10000, openingPct: 0, crownOffsetMm: 0, shieldOn: false },
    },
    energy: {
      team: 'red',
      isLarge: false,
      spinDir: 'cw',
      blades: ['lit', 'off', 'off', 'off', 'off'],
    },
    core: {
      difficulty: 1,
      autoDemo: false,
      red: createDefaultCoreJoints(),
      blue: createDefaultCoreJoints(),
    },
    station: {
      redDoorPct: 0,
      blueDoorPct: 0,
      dartTarget: 'outpost',
      launchCount: 0,
    },
  };
}

/** Cycles a Power Rune blade between off -> lit -> locked -> off. */
export function cycleRuneBladeState(
  blades: PropsConsoleState['energy']['blades'],
  index: number,
): PropsConsoleState['energy']['blades'] {
  const next = [...blades] as PropsConsoleState['energy']['blades'];
  if (index < 0 || index >= 5) return next;
  const cur = next[index];
  next[index] = cur === 'off' ? 'lit' : cur === 'lit' ? 'locked' : 'off';
  return next;
}

/** Resets only the currently selected prop tab for the active team back to defaults. */
export function resetActivePropState(prev: PropsConsoleState): PropsConsoleState {
  const defaults = createInitialPropsConsoleState();
  const team = prev.team;
  switch (prev.activeProp) {
    case 'outpost':
      return { ...prev, outpost: { ...prev.outpost, [team]: defaults.outpost[team] } };
    case 'base':
      return { ...prev, base: { ...prev.base, [team]: defaults.base[team] } };
    case 'energy':
      return { ...prev, energy: defaults.energy };
    case 'core':
      return { ...prev, core: { ...prev.core, [team]: createDefaultCoreJoints() } };
    case 'station':
      return {
        ...prev,
        station:
          team === 'red'
            ? { ...prev.station, redDoorPct: 0 }
            : { ...prev.station, blueDoorPct: 0 },
      };
  }
}

/** Maps `PropsConsoleState` into a partial `RenderPropState` for immediate 3D prop sync. */
export function buildPropStatePatch(state: PropsConsoleState): Partial<RenderPropState> {
  let litMask = 0;
  let lockedMask = 0;
  let lockedCount = 0;
  state.energy.blades.forEach((b, idx) => {
    if (b === 'lit') litMask |= 1 << idx;
    if (b === 'locked') {
      litMask |= 1 << idx;
      lockedMask |= 1 << idx;
      lockedCount += 1;
    }
  });

  return {
    redOutpostHp: state.outpost.red.hp,
    blueOutpostHp: state.outpost.blue.hp,
    redOutpostOwner: state.outpost.red.owner,
    blueOutpostOwner: state.outpost.blue.owner,
    redBaseHp: state.base.red.hp,
    blueBaseHp: state.base.blue.hp,
    redBaseOpening: state.base.red.openingPct / 100,
    blueBaseOpening: state.base.blue.openingPct / 100,
    redBaseCrownOffsetMm: state.base.red.crownOffsetMm,
    blueBaseCrownOffsetMm: state.base.blue.crownOffsetMm,
    powerRuneTeam: state.energy.team,
    powerRuneLargeMode: state.energy.isLarge,
    powerRuneLitMask: litMask,
    powerRuneLockedMask: lockedMask,
    powerRuneProgress: lockedCount,
    stationDoorOpenRed: state.station.redDoorPct / 100,
    stationDoorOpenBlue: state.station.blueDoorPct / 100,
    redCoreTurnDeg: state.core.red.turnDeg,
    blueCoreTurnDeg: state.core.blue.turnDeg,
    redCoreJoints: {
      shoulder: state.core.red.shoulderDeg,
      elbow: state.core.red.elbowDeg,
      wrist: state.core.red.wristDeg,
      yaw: state.core.red.yawDeg,
      spin: state.core.red.spinDeg,
      roll: state.core.red.rollDeg,
      lift: state.core.red.liftMm,
      pitch: state.core.red.pitchDeg,
    },
    blueCoreJoints: {
      shoulder: state.core.blue.shoulderDeg,
      elbow: state.core.blue.elbowDeg,
      wrist: state.core.blue.wristDeg,
      yaw: state.core.blue.yawDeg,
      spin: state.core.blue.spinDeg,
      roll: state.core.blue.rollDeg,
      lift: state.core.blue.liftMm,
      pitch: state.core.blue.pitchDeg,
    },
  };
}
