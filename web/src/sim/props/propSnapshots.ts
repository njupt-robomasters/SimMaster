import type { CoreLightColors, RenderPropState } from '@/contracts';
import type { RefereeEngine2027, RuneSideState } from '../referee/RefereeEngine2027';
import { RuneStage } from '../referee/RuleSet2027';
import { displayedOutpostMotion, displayedOutpostOwner } from './buildingProps';
import type { CoreSideState } from './coreMotion';
import { teamIdx } from './propOverrides';
import type { PropState } from './propState';
import type { ArenaPropSpinDir, ArenaPropTeamSide, ArenaPropUiSnapshot, PropMatchState } from './propTypes';

// The alignment scale is dark at rest, team-colored at the target and green once
// aligned. Other active stages use white, with the blink/flow pattern set by stage.
function coreLightColors(stage: number): CoreLightColors {
  const scale = stage === 0 ? 0 : stage === 6 ? 1 : stage === 7 ? 3 : 4;
  return [scale, 1, 1];
}

function coreJoints(c: CoreSideState) {
  return {
    shoulder: c.shoulderDeg,
    elbow: c.elbowDeg,
    wrist: c.wristDeg,
    yaw: c.yawDeg,
    spin: c.spinDeg,
    roll: c.rollDeg,
    lift: c.liftMm,
    pitch: c.pitchDeg,
  };
}

type EnergyLights = PropState['energy']['lights'][number];

function manualLights(e: EnergyLights) {
  if (e.custom) return { lit: e.customLitMask & 0x1f, locked: e.customLockedMask & 0x1f };
  if (e.stage === 2) return { lit: 0x1f, locked: 0x1f };
  return { lit: e.stage === 1 ? (e.mask | e.completed) & 0x1f : 0, locked: e.completed & 0x1f };
}

function runeFace(side: RuneSideState, manual: boolean) {
  const dark = manual || side.blanking > 0;
  return {
    stage: dark ? 0 : side.stage,
    lit: dark ? 0 : side.lit,
    locked: dark ? 0 : side.locked,
    large: side.large,
    progress: manual ? 0 : side.groups,
  };
}

function projectRunes(
  energy: PropState['energy'],
  manual: boolean,
  [redRune, blueRune]: [RuneSideState, RuneSideState],
) {
  let red = runeFace(redRune, manual);
  let blue = runeFace(blueRune, manual);
  let team: ArenaPropTeamSide | 'none' = 'none';
  let active = { stage: 0, lit: 0, locked: 0, large: energy.spec === 1, progress: 0 };
  if (!manual) {
    // Blanking hides the lights for 150 ms without releasing the active team's target.
    if (redRune.stage !== RuneStage.Idle) {
      team = 'red';
      active = red;
    } else if (blueRune.stage !== RuneStage.Idle) {
      team = 'blue';
      active = blue;
    }
  } else if (energy.activeTeam !== 'none') {
    const side = energy.lights[teamIdx(energy.activeTeam)];
    const { lit, locked } = manualLights(side);
    active = {
      stage: locked === 0x1f ? 2 : 1,
      lit,
      locked,
      large: energy.spec === 1 || side.large,
      progress: side.progress,
    };
    if ((lit | locked) !== 0) {
      team = energy.activeTeam;
      if (team === 'red') red = active;
      else blue = active;
    }
  }
  return { red, blue, team, active };
}

export function buildRenderPropState(
  { buildings, core, energy, overrides }: PropState,
  matchSnap: PropMatchState,
  referee: Pick<RefereeEngine2027, 'getRuneSides' | 'getOutpostOwner' | 'getRuneMotion' | 'isInMatch'>,
): RenderPropState {
  const { base, outpost, station } = buildings;
  const { arms } = core;
  const manual = overrides.hasEnergy();
  const { red, blue, team, active } = projectRunes(energy, manual, referee.getRuneSides());
  const redHpBase = base[0].hpPreview ?? matchSnap.redBaseHp;
  const blueHpBase = base[1].hpPreview ?? matchSnap.blueBaseHp;
  const redHpOutpost = outpost[0].hpPreview ?? matchSnap.redOutpostHp;
  const blueHpOutpost = outpost[1].hpPreview ?? matchSnap.blueOutpostHp;
  const refRedOwner = referee.getOutpostOwner('red');
  const refBlueOwner = referee.getOutpostOwner('blue');
  const redOwner = displayedOutpostOwner(buildings, overrides, 0, refRedOwner, matchSnap.redOutpostRebuilds);
  const blueOwner = displayedOutpostOwner(buildings, overrides, 1, refBlueOwner, matchSnap.blueOutpostRebuilds);
  const redMotion = displayedOutpostMotion(buildings, overrides, matchSnap, referee, 0);
  const blueMotion = displayedOutpostMotion(buildings, overrides, matchSnap, referee, 1);

  return {
    redBaseOpening: base[0].opening,
    blueBaseOpening: base[1].opening,
    redBaseHp: redHpBase,
    blueBaseHp: blueHpBase,
    redBaseCrownOffsetMm: base[0].offsetMm,
    blueBaseCrownOffsetMm: base[1].offsetMm,
    redOutpostAngleRad: redMotion.angleRad,
    blueOutpostAngleRad: blueMotion.angleRad,
    redOutpostAngularSpeedRadS: redMotion.speedRadS * redMotion.normalizedSpeed,
    blueOutpostAngularSpeedRadS: blueMotion.speedRadS * blueMotion.normalizedSpeed,
    redOutpostSpinning: redMotion.spinning,
    blueOutpostSpinning: blueMotion.spinning,
    redOutpostHp: redHpOutpost,
    blueOutpostHp: blueHpOutpost,
    redOutpostOwner: redOwner,
    blueOutpostOwner: blueOwner,
    powerRuneAngleRad: manual ? energy.angleRad : matchSnap.rune.angleRad,
    powerRuneDirection: !energy.running ? 0 : energy.reverse ? -1 : 1,
    powerRuneLitMask: active.lit,
    powerRuneLockedMask: active.locked,
    powerRuneTeam: team,
    powerRuneLargeMode: active.large,
    powerRuneProgress: active.progress,
    redPowerRuneStage: red.stage,
    redPowerRuneLitMask: red.lit,
    redPowerRuneLockedMask: red.locked,
    redPowerRuneLargeMode: red.large,
    redPowerRuneProgress: red.progress,
    bluePowerRuneStage: blue.stage,
    bluePowerRuneLitMask: blue.lit,
    bluePowerRuneLockedMask: blue.locked,
    bluePowerRuneLargeMode: blue.large,
    bluePowerRuneProgress: blue.progress,
    stationDoorOpenRed: station[0].door,
    stationDoorOpenBlue: station[1].door,
    redCoreTurnDeg: arms[0].turnDeg,
    blueCoreTurnDeg: arms[1].turnDeg,
    redCoreJoints: coreJoints(arms[0]),
    blueCoreJoints: coreJoints(arms[1]),
    redCoreStage: arms[0].stage,
    blueCoreStage: arms[1].stage,
    redCoreLevel: arms[0].level,
    blueCoreLevel: arms[1].level,
    redCoreTargetDeg: arms[0].targetDeg,
    blueCoreTargetDeg: arms[1].targetDeg,
    redCorePose: [...arms[0].pose],
    blueCorePose: [...arms[1].pose],
    redCoreColor: coreLightColors(arms[0].stage),
    blueCoreColor: coreLightColors(arms[1].stage),
  };
}

function buildEnergySide(e: EnergyLights): ArenaPropUiSnapshot['energy'][number] {
  const inStepMode = (e.action !== 0 && e.waiting) || e.awaitingResetStep;
  const masks = manualLights(e);
  return {
    stage: e.stage,
    litMask: masks.lit,
    lockedMask: masks.locked,
    progress: e.progress,
    inStepMode,
    canStep: inStepMode,
    awaitingResetStep: e.awaitingResetStep,
    locked: e.action !== 0 || e.awaitingResetStep,
    stepCurrent: Math.min(5, e.progress + (e.awaitingResetStep ? 0 : 1)),
    stepTotal: 5,
  };
}

function buildCoreSide(c: CoreSideState): ArenaPropUiSnapshot['core'][number] {
  const stepTotal = c.level === 1 ? 2 : c.level === 2 ? 3 : c.level >= 3 ? 5 : 0;
  let stepCurrent = stepTotal;
  if (c.pauseAt > 0) {
    if (c.pauseAt <= 1.85) stepCurrent = 1;
    else if (c.pauseAt <= 3.45) stepCurrent = 2;
    else if (c.pauseAt <= 4.65) stepCurrent = 3;
    else if (c.pauseAt <= 5.96) stepCurrent = 4;
    else stepCurrent = 5;
  }
  const inStepMode = c.level !== 0 && c.pauseAt > 0;
  const canStep = inStepMode && c.elapsed >= c.pauseAt - 1e-6;
  return {
    level: c.level,
    stage: c.stage,
    targetDeg: c.targetDeg,
    residualMm: c.residualMm,
    pose: [...c.pose],
    turnDeg: c.turnDeg,
    shoulderDeg: c.shoulderDeg,
    elbowDeg: c.elbowDeg,
    wristDeg: c.wristDeg,
    yawDeg: c.yawDeg,
    spinDeg: c.spinDeg,
    rollDeg: c.rollDeg,
    liftMm: c.liftMm,
    pitchDeg: c.pitchDeg,
    inStepMode,
    canStep,
    locked: c.level !== 0,
    stepCurrent: Math.min(stepCurrent, stepTotal),
    stepTotal,
  };
}

export function buildPropUiSnapshot(
  { buildings: { base, station, outpost }, core, energy, overrides }: PropState,
  render: RenderPropState,
): ArenaPropUiSnapshot {
  const buildOutpostSide = (s: 0 | 1) => {
    const o = outpost[s];
    const spinning = s === 0 ? render.redOutpostSpinning : render.blueOutpostSpinning;
    const angularSpeedRadS = (s === 0 ? render.redOutpostAngularSpeedRadS : render.blueOutpostAngularSpeedRadS)
      ?? o.speedRadS * o.normalizedSpeed;
    // At the first instant of the ramp the commanded direction is already known.
    const reverse = angularSpeedRadS < 0 || Object.is(angularSpeedRadS, -0);
    const spinDir: ArenaPropSpinDir = !spinning ? 'stop' : reverse ? 'ccw' : 'cw';
    return {
      hp: s === 0 ? render.redOutpostHp : render.blueOutpostHp,
      owner: s === 0 ? render.redOutpostOwner : render.blueOutpostOwner,
      spinDir,
      speedRadS: o.speedRadS,
      angleRad: s === 0 ? render.redOutpostAngleRad : render.blueOutpostAngleRad,
      angularSpeedRadS,
    };
  };

  return {
    manualOverrideMask: overrides.mask,
    energySpec: energy.spec,
    energyRunning: energy.running,
    energyReverse: energy.reverse,
    energyAngleRad: render.powerRuneAngleRad,
    energyTeam: render.powerRuneTeam,
    difficulty: core.difficulty,
    base: [
      {
        hp: render.redBaseHp,
        opening: base[0].opening,
        offsetMm: base[0].offsetMm,
        moving: base[0].direction !== 0,
      },
      {
        hp: render.blueBaseHp,
        opening: base[1].opening,
        offsetMm: base[1].offsetMm,
        moving: base[1].direction !== 0,
      },
    ],
    station: [
      { door: station[0].door, moving: station[0].direction !== 0 },
      { door: station[1].door, moving: station[1].direction !== 0 },
    ],
    outpost: [buildOutpostSide(0), buildOutpostSide(1)],
    energy: [buildEnergySide(energy.lights[0]), buildEnergySide(energy.lights[1])],
    core: [buildCoreSide(core.arms[0]), buildCoreSide(core.arms[1])],
  };
}
