import type { RenderPropState } from '@/contracts';
import { createLanguageTranslator, type I18nContextValue } from '@/i18n';
import type { ArenaPropUiSnapshot } from '@/sim';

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

export interface TechCorePoseState {
  pose: [number, number, number, number, number, number];
  targetDeg: number;
  residualMm: number;
  level: number;
  stage: number;
  inStepMode: boolean;
  canStep: boolean;
  locked: boolean;
  stepCurrent: number;
  stepTotal: number;
}

export interface EnergyDemoState {
  stage: number;
  inStepMode: boolean;
  canStep: boolean;
  awaitingResetStep: boolean;
  locked: boolean;
  stepCurrent: number;
  stepTotal: number;
}

export interface PropsConsoleState {
  activeProp: PropTabId;
  team: PropTeamSide;
  manualOverrideMask: number;
  outpost: {
    red: { hp: number; speedRadS: number; spinDir: SpinDirMode; owner: PropTeamSide };
    blue: { hp: number; speedRadS: number; spinDir: SpinDirMode; owner: PropTeamSide };
  };
  base: {
    red: { hp: number; openingPct: number; crownOffsetMm: number; shieldOn: boolean; moving?: boolean };
    blue: { hp: number; openingPct: number; crownOffsetMm: number; shieldOn: boolean; moving?: boolean };
  };
  energy: {
    team: PropTeamSide;
    activeTeam: 'none' | PropTeamSide;
    isLarge: boolean;
    spinDir: SpinDirMode;
    blades: [RuneBladeState, RuneBladeState, RuneBladeState, RuneBladeState, RuneBladeState];
    demo: { red: EnergyDemoState; blue: EnergyDemoState };
  };
  core: {
    difficulty: 1 | 2 | 3 | 4;
    autoDemo: boolean;
    red: TechCoreJointsState;
    blue: TechCoreJointsState;
    redMeta: TechCorePoseState;
    blueMeta: TechCorePoseState;
  };
  station: {
    redDoorPct: number;
    blueDoorPct: number;
    redMoving?: boolean;
    blueMoving?: boolean;
    dartTarget: 'outpost' | 'base-fixed' | 'base-random';
    launchCount: number;
  };
}

export const PROP_TAB_KEYS: Readonly<Record<PropTabId, string>> = {
  outpost: 'web.props.outpost',
  base: 'web.props.base',
  energy: 'web.props.energy',
  core: 'web.props.core',
  station: 'web.props.station',
};

export function getPropTabs(t: I18nContextValue['t'] = createLanguageTranslator()): Array<{ value: PropTabId; label: string }> {
  return (['outpost', 'base', 'energy', 'core', 'station'] as const).map((value) => ({
    value,
    label: t(PROP_TAB_KEYS[value]),
  }));
}

export function getPropTabLabel(id: PropTabId, t: I18nContextValue['t'] = createLanguageTranslator()): string {
  return t(PROP_TAB_KEYS[id]);
}

const CORE_POSE_LABEL_KEYS: Readonly<Record<0 | 1 | 2 | 3 | 4 | 5, string>> = {
  0: 'web.props.corePose.0',
  1: 'web.props.corePose.1',
  2: 'web.props.corePose.2',
  3: 'web.props.corePose.3',
  4: 'web.props.corePose.4',
  5: 'web.props.corePose.5',
};

const CORE_JOINT_LABEL_KEYS: Readonly<Record<keyof TechCoreJointsState, string>> = {
  turnDeg: 'web.props.coreJoint.turnDeg',
  shoulderDeg: 'web.props.coreJoint.shoulderDeg',
  elbowDeg: 'web.props.coreJoint.elbowDeg',
  wristDeg: 'web.props.coreJoint.wristDeg',
  yawDeg: 'web.props.coreJoint.yawDeg',
  spinDeg: 'web.props.coreJoint.spinDeg',
  rollDeg: 'web.props.coreJoint.rollDeg',
  liftMm: 'web.props.coreJoint.liftMm',
  pitchDeg: 'web.props.coreJoint.pitchDeg',
};

export function getCorePoseSliderDefs(t: I18nContextValue['t'] = createLanguageTranslator()) {
  return CORE_POSE_SLIDER_DEFS.map((sl) => ({
    ...sl,
    label: t(CORE_POSE_LABEL_KEYS[sl.index]),
  }));
}

export function getCoreSliderDefs(t: I18nContextValue['t'] = createLanguageTranslator()) {
  return CORE_SLIDER_DEFS.map((sl) => ({
    ...sl,
    label: t(CORE_JOINT_LABEL_KEYS[sl.key]),
  }));
}

export const PROP_TABS: ReadonlyArray<{ value: PropTabId; label: string }> = [
  { value: 'outpost', label: '前哨站' },
  { value: 'base', label: '基地' },
  { value: 'energy', label: '能量机关' },
  { value: 'core', label: '科技核心' },
  { value: 'station', label: '飞镖站' },
];

export const PROP_TAB_LABELS: Readonly<Record<PropTabId, string>> = {
  outpost: '前哨站',
  base: '基地',
  energy: '能量机关',
  core: '科技核心',
  station: '飞镖站',
};

export const CORE_POSE_SLIDER_DEFS: ReadonlyArray<{
  index: 0 | 1 | 2 | 3 | 4 | 5;
  label: string;
  min: number;
  max: number;
  step: number;
  unit: string;
  decimals: number;
}> = [
  { index: 0, label: 'X 位移', min: -200, max: 0, step: 1, unit: 'mm', decimals: 0 },
  { index: 1, label: 'Y 位移', min: 100, max: 300, step: 1, unit: 'mm', decimals: 0 },
  { index: 2, label: 'Z 高度', min: 500, max: 800, step: 1, unit: 'mm', decimals: 0 },
  { index: 3, label: 'θ 方位', min: -90, max: 90, step: 0.5, unit: '°', decimals: 1 },
  { index: 4, label: 'φ 倾角', min: 0, max: 90, step: 0.5, unit: '°', decimals: 1 },
  { index: 5, label: 'α 自转', min: -45, max: 45, step: 0.5, unit: '°', decimals: 1 },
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
  { key: 'rollDeg', label: 'Roll 翻滚', min: -90, max: 90, unit: '°' },
  { key: 'liftMm', label: 'Lift 升降', min: 0, max: 100, unit: 'mm' },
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
    pitchDeg: 0,
  };
}

export function createDefaultCorePoseMeta(): TechCorePoseState {
  return {
    pose: [-200, 200, 800, 0, 90, 0],
    targetDeg: 45,
    residualMm: 0,
    level: 0,
    stage: 0,
    inStepMode: false,
    canStep: false,
    locked: false,
    stepCurrent: 0,
    stepTotal: 0,
  };
}

function createDefaultEnergyDemoState(): EnergyDemoState {
  return {
    stage: 0,
    inStepMode: false,
    canStep: false,
    awaitingResetStep: false,
    locked: false,
    stepCurrent: 0,
    stepTotal: 5,
  };
}

export function createInitialPropsConsoleState(): PropsConsoleState {
  return {
    activeProp: 'outpost',
    team: 'red',
    manualOverrideMask: 0,
    outpost: {
      red: { hp: 1000, speedRadS: 2.51, spinDir: 'cw', owner: 'red' },
      blue: { hp: 1000, speedRadS: 2.51, spinDir: 'cw', owner: 'blue' },
    },
    base: {
      red: { hp: 10000, openingPct: 0, crownOffsetMm: 0, shieldOn: false, moving: false },
      blue: { hp: 10000, openingPct: 0, crownOffsetMm: 0, shieldOn: false, moving: false },
    },
    energy: {
      team: 'red',
      activeTeam: 'none',
      isLarge: false,
      spinDir: 'cw',
      blades: ['off', 'off', 'off', 'off', 'off'],
      demo: {
        red: createDefaultEnergyDemoState(),
        blue: createDefaultEnergyDemoState(),
      },
    },
    core: {
      difficulty: 1,
      autoDemo: false,
      red: createDefaultCoreJoints(),
      blue: createDefaultCoreJoints(),
      redMeta: createDefaultCorePoseMeta(),
      blueMeta: createDefaultCorePoseMeta(),
    },
    station: {
      redDoorPct: 0,
      blueDoorPct: 0,
      redMoving: false,
      blueMoving: false,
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

export function masksToRuneBlades(
  litMask: number,
  lockedMask: number,
): PropsConsoleState['energy']['blades'] {
  const out: RuneBladeState[] = [];
  for (let i = 0; i < 5; ++i) {
    const bit = 1 << i;
    if ((lockedMask & bit) !== 0) out.push('locked');
    else if ((litMask & bit) !== 0) out.push('lit');
    else out.push('off');
  }
  return out as PropsConsoleState['energy']['blades'];
}

export function runeBladesToMasks(blades: PropsConsoleState['energy']['blades']): {
  litMask: number;
  lockedMask: number;
  lockedCount: number;
} {
  let litMask = 0;
  let lockedMask = 0;
  let lockedCount = 0;
  blades.forEach((b, idx) => {
    if (b === 'lit') litMask |= 1 << idx;
    if (b === 'locked') {
      litMask |= 1 << idx;
      lockedMask |= 1 << idx;
      lockedCount += 1;
    }
  });
  return { litMask, lockedMask, lockedCount };
}

/** Synchronizes UI console state from authoritative `WebLocalSession.getArenaPropUiSnapshot()`. */
export function syncPropsConsoleFromSnapshot(
  prev: PropsConsoleState,
  snap: ArenaPropUiSnapshot,
): PropsConsoleState {
  const teamIdx = prev.team === 'blue' ? 1 : 0;
  const energyMotion: SpinDirMode = !snap.energyRunning
    ? 'stop'
    : snap.energyReverse !== (teamIdx === 1)
      ? 'ccw'
      : 'cw';
  const activeEnergySide = snap.energy[teamIdx];
  const activeBlades = masksToRuneBlades(activeEnergySide.litMask, activeEnergySide.lockedMask);

  const mapCoreJoints = (s: 0 | 1): TechCoreJointsState => ({
    turnDeg: Math.round(snap.core[s].turnDeg * 10) / 10,
    shoulderDeg: Math.round(snap.core[s].shoulderDeg * 10) / 10,
    elbowDeg: Math.round(snap.core[s].elbowDeg * 10) / 10,
    wristDeg: Math.round(snap.core[s].wristDeg * 10) / 10,
    yawDeg: Math.round(snap.core[s].yawDeg * 10) / 10,
    spinDeg: Math.round(snap.core[s].spinDeg * 10) / 10,
    rollDeg: Math.round(snap.core[s].rollDeg * 10) / 10,
    liftMm: Math.round(snap.core[s].liftMm * 10) / 10,
    pitchDeg: Math.round(snap.core[s].pitchDeg * 10) / 10,
  });

  const mapCoreMeta = (s: 0 | 1): TechCorePoseState => ({
    pose: [...snap.core[s].pose] as [number, number, number, number, number, number],
    targetDeg: snap.core[s].targetDeg,
    residualMm: snap.core[s].residualMm,
    level: snap.core[s].level,
    stage: snap.core[s].stage,
    inStepMode: snap.core[s].inStepMode,
    canStep: snap.core[s].canStep,
    locked: snap.core[s].locked,
    stepCurrent: snap.core[s].stepCurrent,
    stepTotal: snap.core[s].stepTotal,
  });

  return {
    ...prev,
    manualOverrideMask: snap.manualOverrideMask,
    outpost: {
      red: {
        hp: snap.outpost[0].hp,
        speedRadS: Number(snap.outpost[0].speedRadS.toFixed(2)),
        spinDir: snap.outpost[0].spinDir,
        owner: snap.outpost[0].owner,
      },
      blue: {
        hp: snap.outpost[1].hp,
        speedRadS: Number(snap.outpost[1].speedRadS.toFixed(2)),
        spinDir: snap.outpost[1].spinDir,
        owner: snap.outpost[1].owner,
      },
    },
    base: {
      red: {
        ...prev.base.red,
        hp: snap.base[0].hp,
        openingPct: Math.round(snap.base[0].opening * 100),
        crownOffsetMm: Math.round(snap.base[0].offsetMm),
        moving: snap.base[0].moving,
      },
      blue: {
        ...prev.base.blue,
        hp: snap.base[1].hp,
        openingPct: Math.round(snap.base[1].opening * 100),
        crownOffsetMm: Math.round(snap.base[1].offsetMm),
        moving: snap.base[1].moving,
      },
    },
    energy: {
      team: prev.team,
      activeTeam: snap.energyTeam,
      isLarge: snap.energySpec === 1,
      spinDir: energyMotion,
      blades: activeBlades,
      demo: {
        red: {
          stage: snap.energy[0].stage,
          inStepMode: snap.energy[0].inStepMode,
          canStep: snap.energy[0].canStep,
          awaitingResetStep: snap.energy[0].awaitingResetStep,
          locked: snap.energy[0].locked,
          stepCurrent: snap.energy[0].stepCurrent,
          stepTotal: snap.energy[0].stepTotal,
        },
        blue: {
          stage: snap.energy[1].stage,
          inStepMode: snap.energy[1].inStepMode,
          canStep: snap.energy[1].canStep,
          awaitingResetStep: snap.energy[1].awaitingResetStep,
          locked: snap.energy[1].locked,
          stepCurrent: snap.energy[1].stepCurrent,
          stepTotal: snap.energy[1].stepTotal,
        },
      },
    },
    core: {
      difficulty: (snap.difficulty + 1) as 1 | 2 | 3 | 4,
      autoDemo: snap.core[teamIdx].level !== 0 && !snap.core[teamIdx].inStepMode,
      red: mapCoreJoints(0),
      blue: mapCoreJoints(1),
      redMeta: mapCoreMeta(0),
      blueMeta: mapCoreMeta(1),
    },
    station: {
      ...prev.station,
      redDoorPct: Math.round(snap.station[0].door * 100),
      blueDoorPct: Math.round(snap.station[1].door * 100),
      redMoving: snap.station[0].moving,
      blueMoving: snap.station[1].moving,
    },
  };
}

/** Maps `PropsConsoleState` into a partial `RenderPropState` for immediate 3D prop sync. */
export function buildPropStatePatch(state: PropsConsoleState): Partial<RenderPropState> {
  const { litMask, lockedMask, lockedCount } = runeBladesToMasks(state.energy.blades);
  const hasLitRune = (litMask | lockedMask) !== 0;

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
    powerRuneTeam: hasLitRune ? state.energy.team : 'none',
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
    redCoreStage: state.core.redMeta.stage,
    blueCoreStage: state.core.blueMeta.stage,
    redCoreLevel: state.core.redMeta.level,
    blueCoreLevel: state.core.blueMeta.level,
    redCoreTargetDeg: state.core.redMeta.targetDeg,
    blueCoreTargetDeg: state.core.blueMeta.targetDeg,
  };
}
