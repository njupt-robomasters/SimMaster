import { TWO_PI } from '../math3d';
import { MATCH_STAGE, type RefereeEngine2027 } from '../referee/RefereeEngine2027';
import { teamIdx, type PropOverrides } from './propOverrides';
import type { ArenaPropTeamSide, EnergyCommand, PropMatchState, TeamPair } from './propTypes';

const STEP_SECONDS = 0.8;

interface EnergyLightsSideState {
  order: [number, number, number, number, number];
  custom: boolean;
  customLitMask: number;
  customLockedMask: number;
  waiting: boolean;
  awaitingResetStep: boolean;
  large: boolean;
  stage: number; // 0 = idle/dark, 1 = activating, 2 = completed
  mask: number; // currently lit target blades
  completed: number; // locked blades
  progress: number; // 0..5
  action: number; // 0 = none, 4 = small demo, 5 = large demo
  elapsed: number;
}

interface EnergyProps {
  spec: 0 | 1;
  running: boolean;
  reverse: boolean;
  angleRad: number;
  timeSec: number;
  activeTeam: 'none' | ArenaPropTeamSide;
  lights: TeamPair<EnergyLightsSideState>;
}

function createEnergyLightsSide(): EnergyLightsSideState {
  return {
    order: [0, 1, 2, 3, 4],
    custom: false,
    customLitMask: 0,
    customLockedMask: 0,
    waiting: false,
    awaitingResetStep: false,
    large: false,
    stage: 0,
    mask: 0,
    completed: 0,
    progress: 0,
    action: 0,
    elapsed: 0,
  };
}

export function createEnergyProps(): EnergyProps {
  return {
    spec: 0,
    running: true,
    reverse: false,
    angleRad: 0,
    timeSec: 0,
    activeTeam: 'none',
    lights: [createEnergyLightsSide(), createEnergyLightsSide()],
  };
}

export function clearEnergyLights(energy: EnergyProps): void {
  energy.activeTeam = 'none';
  energy.lights = [createEnergyLightsSide(), createEnergyLightsSide()];
}

export function resetEnergy(energy: EnergyProps, overrides: PropOverrides, team: ArenaPropTeamSide): void {
  energy.lights[teamIdx(team)] = createEnergyLightsSide();
  if (!overrides.hasEnergy()) {
    energy.running = true;
    energy.reverse = false;
    energy.spec = 0;
    energy.angleRad = 0;
    energy.timeSec = 0;
    energy.activeTeam = 'none';
  } else if (energy.activeTeam === team) {
    energy.activeTeam = 'none';
  }
}

export function advanceEnergyLights(e: EnergyLightsSideState, dt: number): void {
  if (!e.action || e.waiting) return;
  e.elapsed += dt;
  e.progress = Math.min(5, Math.floor((e.elapsed + 1e-9) / STEP_SECONDS));
  e.completed = 0;
  for (let i = 0; i < e.progress; ++i) e.completed |= 1 << e.order[i];
  if (e.progress === 5) {
    e.stage = 2;
    e.action = 0;
    e.mask = 0;
    return;
  }
  e.mask = 1 << e.order[e.progress];
  if (e.action === 5) e.mask |= 1 << e.order[(e.progress + 2) % 5];
}

function startEnergyDemo(
  energy: EnergyProps,
  overrides: PropOverrides,
  team: ArenaPropTeamSide,
  automatic: boolean,
  isLarge: boolean | undefined,
  rng: () => number,
): void {
  const s = teamIdx(team);
  const e = energy.lights[s];
  const large = isLarge ?? energy.spec === 1;
  energy.spec = large ? 1 : 0;
  energy.running = true;
  energy.activeTeam = team;
  // Clear opposite side's active lights so only the selected team face lights up
  const opp = energy.lights[1 - s];
  opp.custom = false;
  opp.action = 0;
  opp.waiting = false;
  opp.awaitingResetStep = false;
  opp.stage = 0;
  opp.mask = 0;
  opp.completed = 0;
  opp.progress = 0;

  // Fisher-Yates shuffle of [0..4] for fresh random blade order
  const order: [number, number, number, number, number] = [0, 1, 2, 3, 4];
  for (let i = 4; i > 0; --i) {
    const j = Math.min(i, Math.floor(rng() * (i + 1)));
    const tmp = order[i];
    order[i] = order[j];
    order[j] = tmp;
  }
  e.order = order;
  e.custom = false;
  e.large = large;
  e.elapsed = 0;
  e.progress = 0;
  e.completed = 0;
  e.stage = 1;
  e.action = large ? 5 : 4;
  e.mask = (1 << order[0]) | (large ? 1 << order[2] : 0);
  e.waiting = !automatic;
  e.awaitingResetStep = false;
  overrides.mark(team, 'energy');
}

function setBlades(
  energy: EnergyProps,
  cmd: Extract<EnergyCommand, { type: 'setEnergyBlades' }>,
): void {
  const s = teamIdx(cmd.team);
  const lit = cmd.litMask & 0x1f;
  const locked = cmd.lockedMask & 0x1f;
  const e = energy.lights[s];
  e.action = 0;
  e.waiting = false;
  e.awaitingResetStep = false;
  e.custom = true;
  e.customLitMask = lit | locked;
  e.customLockedMask = locked;
  let lockedCount = 0;
  for (let i = 0; i < 5; ++i) {
    if ((locked & (1 << i)) !== 0) lockedCount += 1;
  }
  e.progress = lockedCount;
  e.stage = locked === 0x1f ? 2 : (lit | locked) !== 0 ? 1 : 0;
  energy.activeTeam = (lit | locked) !== 0 ? cmd.team : 'none';
}

function runDemo(
  energy: EnergyProps,
  overrides: PropOverrides,
  cmd: Extract<EnergyCommand, { type: 'energyStep' | 'energyAuto' }>,
  rng: () => number,
): void {
  const s = teamIdx(cmd.team);
  const e = energy.lights[s];
  const automatic = cmd.type === 'energyAuto';
  if (e.awaitingResetStep) {
    energy.lights[s] = createEnergyLightsSide();
    if (!automatic) {
      energy.activeTeam = 'none';
      overrides.mark(cmd.team, 'energy');
      return;
    }
  }
  if (e.action !== 0) {
    if (!e.waiting) return;
    e.waiting = false;
    if (!automatic) {
      advanceEnergyLights(e, STEP_SECONDS);
      if (e.stage === 2) e.awaitingResetStep = true;
      else e.waiting = e.action !== 0;
    }
    return;
  }
  startEnergyDemo(energy, overrides, cmd.team, automatic, cmd.isLarge, rng);
}

export function applyEnergyCommand(
  energy: EnergyProps,
  overrides: PropOverrides,
  cmd: EnergyCommand,
  rng: () => number,
): void {
  switch (cmd.type) {
    case 'setEnergySpec':
      energy.spec = cmd.isLarge ? 1 : 0;
      energy.lights[teamIdx(cmd.team)].large = cmd.isLarge;
      break;
    case 'setEnergyMotion':
      energy.running = cmd.spinDir !== 'stop';
      if (cmd.spinDir !== 'stop') energy.reverse = (cmd.spinDir === 'ccw') !== (cmd.team === 'blue');
      break;
    case 'setEnergyTeam':
      if (cmd.team === 'none') {
        clearEnergyLights(energy);
        overrides.mark('red', 'energy');
        overrides.mark('blue', 'energy');
        return;
      }
      energy.activeTeam = cmd.team;
      overrides.mark(cmd.team, 'energy');
      return;
    case 'setEnergyBlades':
      setBlades(energy, cmd);
      break;
    case 'energyStep':
    case 'energyAuto':
      runDemo(energy, overrides, cmd, rng);
      return;
  }
  overrides.mark(cmd.team, 'energy');
}

/** Live play follows the referee clock. A manual demo integrates its own rotor phase. */
export function advanceEnergyRotor(
  energy: EnergyProps,
  overrides: PropOverrides,
  snap: PropMatchState,
  referee: Pick<RefereeEngine2027, 'currentStage' | 'getRuneMotion'>,
  worldDtSec: number,
): void {
  if (!overrides.hasEnergy()) {
    const pausedOrFinished =
      referee.currentStage === MATCH_STAGE.Paused ||
      referee.currentStage === MATCH_STAGE.Settlement;
    energy.angleRad = snap.rune.angleRad;
    energy.running = !pausedOrFinished && !snap.rune.isStopped;
    energy.reverse = referee.getRuneMotion().direction < 0;
  } else if (energy.running) {
    const large = energy.spec === 1;
    const freq = large ? 1.942 : 0;
    const amp = 0.9;
    const delta =
      freq <= 0
        ? (worldDtSec * Math.PI) / 3.0
        : (2.09 - amp) * worldDtSec +
          (amp / freq) *
            (Math.cos(freq * energy.timeSec) -
              Math.cos(freq * (energy.timeSec + worldDtSec)));
    energy.angleRad = (energy.angleRad + (energy.reverse ? -delta : delta)) % TWO_PI;
    energy.timeSec += worldDtSec;
  }
}
