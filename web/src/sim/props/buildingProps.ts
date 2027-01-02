import { clamp, TWO_PI } from '../math3d';
import { MATCH_STAGE, type RefereeEngine2027 } from '../referee/RefereeEngine2027';
import { DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S, outpostMotionAt, type OutpostMotion } from './outpostMotion';
import { TEAMS, teamIdx, type PropOverrides } from './propOverrides';
import type {
  ArenaPropSpinDir,
  ArenaPropTeamSide,
  BuildingCommand,
  PropCommandResult,
  PropMatchState,
  RefereeCommit,
  TeamPair,
} from './propTypes';

export { DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S };
const PRACTICE_BRAKE_SEC = 1.5;
const SLIDE_RATE_PER_SEC = 0.5; // 2.0s full travel for Base petals & Station doors
const MAX_HP = { base: 10000, outpost: 1000 } as const;
const PREVIEW_SECONDS = 1.5;

interface BuildingHealth {
  hp: number;
  hpPreview: number | null;
  hpPreviewRemainingSec: number;
}

interface BaseSideState extends BuildingHealth {
  opening: number;
  direction: -1 | 0 | 1;
  offsetMm: number;
}

interface StationSideState {
  door: number;
  direction: -1 | 0 | 1;
}

interface OutpostSideState extends BuildingHealth, OutpostMotion {
  owner: ArenaPropTeamSide;
  matchDriven: boolean;
}

interface SyncedOutpost {
  hp: number | null;
  owner: ArenaPropTeamSide | null;
  rebuilds: number;
}

interface BuildingProps {
  base: TeamPair<BaseSideState>;
  station: TeamPair<StationSideState>;
  outpost: TeamPair<OutpostSideState>;
  syncedOutpost: TeamPair<SyncedOutpost>;
}

function createBaseSide(): BaseSideState {
  return { hp: MAX_HP.base, hpPreview: null, hpPreviewRemainingSec: 0, opening: 0, direction: 0, offsetMm: 0 };
}

function createStationSide(): StationSideState {
  return { door: 0, direction: 0 };
}

function createOutpostSide(side: 0 | 1): OutpostSideState {
  return {
    hp: MAX_HP.outpost,
    hpPreview: null,
    hpPreviewRemainingSec: 0,
    owner: side === 0 ? 'red' : 'blue',
    angleRad: 0,
    normalizedSpeed: 1,
    speedRadS: DEFAULT_OUTPOST_ANGULAR_SPEED_RAD_S,
    spinning: true,
    reverse: false,
    matchDriven: false,
  };
}

export function createBuildingProps(): BuildingProps {
  return {
    base: [createBaseSide(), createBaseSide()],
    station: [createStationSide(), createStationSide()],
    outpost: [createOutpostSide(0), createOutpostSide(1)],
    syncedOutpost: [
      { hp: null, owner: null, rebuilds: 0 },
      { hp: null, owner: null, rebuilds: 0 },
    ],
  };
}

function hpCommit(team: ArenaPropTeamSide, device: keyof typeof MAX_HP, hp: number): RefereeCommit {
  return { refereeAction: `set-${team}-${device}-hp`, refereeValue: hp };
}

export function resetAllBuildingCommits(): RefereeCommit[] {
  return [
    hpCommit('red', 'base', MAX_HP.base),
    hpCommit('blue', 'base', MAX_HP.base),
    { refereeAction: 'reset-red-outpost', refereeValue: MAX_HP.outpost },
    { refereeAction: 'reset-blue-outpost', refereeValue: MAX_HP.outpost },
  ];
}

export function resetBuilding(
  props: BuildingProps,
  team: ArenaPropTeamSide,
  device: 'base' | 'outpost' | 'station',
): PropCommandResult {
  const s = teamIdx(team);
  if (device === 'station') {
    props.station[s] = createStationSide();
    return {};
  }
  if (device === 'base') {
    props.base[s] = createBaseSide();
    return hpCommit(team, 'base', MAX_HP.base);
  }
  props.outpost[s] = createOutpostSide(s);
  props.syncedOutpost[s] = { hp: null, owner: null, rebuilds: 0 };
  return { refereeAction: `reset-${team}-outpost`, refereeValue: MAX_HP.outpost };
}

function clearPreview(target: BuildingHealth): void {
  target.hpPreview = null;
  target.hpPreviewRemainingSec = 0;
}

function expirePreview(target: BuildingHealth, dt: number): void {
  if (target.hpPreview === null) return;
  target.hpPreviewRemainingSec -= dt;
  if (target.hpPreviewRemainingSec <= 0) clearPreview(target);
}

function editHitPoints(
  props: BuildingProps,
  overrides: PropOverrides,
  cmd: Extract<BuildingCommand, { type: 'setBaseHp' | 'setOutpostHp' }>,
): PropCommandResult {
  const s = teamIdx(cmd.team);
  const device = cmd.type === 'setBaseHp' ? 'base' : 'outpost';
  const target = props[device][s];
  const hp = Math.round(clamp(cmd.hp, 0, MAX_HP[device]));
  // Drag previews never brake the rotor, claim manual control or mutate referee HP.
  if (cmd.commit === false) {
    target.hpPreview = hp;
    target.hpPreviewRemainingSec = PREVIEW_SECONDS;
    return {};
  }
  clearPreview(target);
  target.hp = hp;
  if (device === 'outpost' && hp <= 0) {
    props.outpost[s].spinning = false;
    overrides.clear(cmd.team, 'outpost');
  }
  return cmd.commit ? hpCommit(cmd.team, device, hp) : {};
}

function setOutpostSpinManual(o: OutpostSideState, spinDir: ArenaPropSpinDir): void {
  const spinning = spinDir !== 'stop';
  const reverse = spinDir === 'ccw';
  o.spinning = spinning;
  o.reverse = reverse;
  // Dragging the angle or stopping the rotor manually brakes it immediately.
  o.normalizedSpeed = spinning ? (reverse ? -1 : 1) : 0;
}

function slideDirection(value: number, open: boolean): -1 | 0 | 1 {
  if (Math.abs(value - (open ? 1 : 0)) < 1e-6) return 0;
  return open ? 1 : -1;
}

export function applyBuildingCommand(
  props: BuildingProps,
  overrides: PropOverrides,
  cmd: BuildingCommand,
): PropCommandResult {
  const s = teamIdx(cmd.team);
  const base = props.base[s];
  const station = props.station[s];
  const post = props.outpost[s];
  switch (cmd.type) {
    case 'setBaseHp':
    case 'setOutpostHp':
      return editHitPoints(props, overrides, cmd);
    case 'setBaseOpening':
      base.opening = clamp(cmd.opening, 0, 1);
      base.direction = 0;
      overrides.mark(cmd.team, 'base');
      break;
    case 'setBaseOpenSmooth':
      base.direction = slideDirection(base.opening, cmd.open);
      overrides.mark(cmd.team, 'base');
      break;
    case 'setBaseCrownOffsetMm':
      base.offsetMm = clamp(cmd.offsetMm, -280, 280);
      overrides.mark(cmd.team, 'base');
      break;
    case 'setStationDoor':
      station.door = clamp(cmd.door, 0, 1);
      station.direction = 0;
      overrides.mark(cmd.team, 'station');
      break;
    case 'setStationDoorSmooth':
      station.direction = slideDirection(station.door, cmd.open);
      overrides.mark(cmd.team, 'station');
      break;
    case 'setOutpostSpin':
      setOutpostSpinManual(post, cmd.spinDir);
      overrides.mark(cmd.team, 'outpost');
      break;
    case 'setOutpostBrakeSmooth':
      post.spinning = false;
      overrides.mark(cmd.team, 'outpost');
      break;
    case 'setOutpostSpeed':
      post.speedRadS = clamp(cmd.speedRadS, 0, 5.0);
      overrides.mark(cmd.team, 'outpost');
      break;
    case 'setOutpostAngle':
      post.angleRad = cmd.angleRad;
      setOutpostSpinManual(post, 'stop');
      overrides.mark(cmd.team, 'outpost');
      break;
    case 'setOutpostOwner':
      post.owner = cmd.owner;
      overrides.mark(cmd.team, 'outpost');
      break;
  }
  return {};
}

type BuildingReferee = Pick<RefereeEngine2027,
  'getOutpostOwner' | 'openBaseBitmask' | 'isOutpostRotationStopped' | 'currentStage' | 'getRuneMotion' | 'isInMatch'
>;

/** Match snapshots can arrive before the next physics tick. */
export function displayedOutpostMotion(
  props: BuildingProps, overrides: PropOverrides, snap: PropMatchState,
  referee: Pick<BuildingReferee, 'isInMatch' | 'getRuneMotion'>, s: 0 | 1,
): OutpostMotion {
  if (!referee.isInMatch || overrides.has(TEAMS[s], 'outpost')) return props.outpost[s];
  const stopTime = s === 0 ? snap.redOutpostStoppedAt : snap.blueOutpostStoppedAt;
  return outpostMotionAt(snap.elapsedSeconds, referee.getRuneMotion().direction < 0 ? -1 : 1, stopTime);
}

function syncOutpost(
  props: BuildingProps,
  overrides: PropOverrides,
  snap: PropMatchState,
  referee: BuildingReferee,
  s: 0 | 1,
): void {
  const team = TEAMS[s];
  const post = props.outpost[s];
  const previous = props.syncedOutpost[s];
  const hp = s === 0 ? snap.redOutpostHp : snap.blueOutpostHp;
  const owner = referee.getOutpostOwner(team);
  const rebuilds = (s === 0 ? snap.redOutpostRebuilds : snap.blueOutpostRebuilds) ?? 0;
  const changed = (previous.owner ?? team) !== owner || previous.rebuilds !== rebuilds ||
    (hp <= 0 && (previous.hp ?? post.hp) > 0);
  const stopped = rebuilds > 0 || referee.isOutpostRotationStopped(team) || owner !== team;

  post.hp = hp;
  if (changed) clearPreview(post);
  const manual = overrides.has(team, 'outpost');
  if (!manual || changed) {
    if (manual) overrides.clear(team, 'outpost');
    post.owner = owner;
    if (!referee.isInMatch) {
      post.spinning = !stopped && hp > 0 && referee.currentStage === MATCH_STAGE.NotStarted;
      if (post.spinning) post.reverse = false;
    }
  }
  post.matchDriven = referee.isInMatch && !overrides.has(team, 'outpost');
  if (post.matchDriven) Object.assign(post, displayedOutpostMotion(props, overrides, snap, referee, s));

  previous.owner = owner;
  previous.rebuilds = rebuilds;
  previous.hp = hp;
}

/** A rebuild can arrive after the last step and before the next render. */
export function displayedOutpostOwner(
  props: BuildingProps,
  overrides: PropOverrides,
  s: 0 | 1,
  owner: ArenaPropTeamSide,
  rebuilds = 0,
): ArenaPropTeamSide {
  const previous = props.syncedOutpost[s];
  const changed = previous.rebuilds !== rebuilds || (previous.owner !== null && previous.owner !== owner);
  return overrides.has(TEAMS[s], 'outpost') && !changed ? props.outpost[s].owner : owner;
}

export function syncBuildings(
  props: BuildingProps,
  overrides: PropOverrides,
  snap: PropMatchState,
  referee: BuildingReferee,
  dt: number,
): void {
  for (const s of [0, 1] as const) {
    const base = props.base[s];
    expirePreview(base, dt);
    expirePreview(props.outpost[s], dt);

    // Manual base control only affects the petals and the crown.
    base.hp = s === 0 ? snap.redBaseHp : snap.blueBaseHp;
    if (!overrides.has(TEAMS[s], 'base')) {
      const open = (referee.openBaseBitmask & (1 << s)) !== 0;
      if (open && base.opening < 1) base.direction = 1;
      else if (!open && base.opening > 0 && base.direction >= 0) base.direction = -1;
    }
    syncOutpost(props, overrides, snap, referee, s);
  }
}

function advanceSlide(value: number, slider: BaseSideState | StationSideState, dt: number): number {
  if (slider.direction === 0) return value;
  const next = clamp(value + slider.direction * dt * SLIDE_RATE_PER_SEC, 0, 1);
  if (next < 1e-9 || next > 1 - 1e-9) {
    slider.direction = 0;
    return Math.round(next);
  }
  return next;
}

export function advanceBuildings(
  props: BuildingProps,
  s: 0 | 1,
  worldDtSec: number,
  referee: Pick<RefereeEngine2027, 'setDartGate'>,
): void {
  const base = props.base[s];
  const station = props.station[s];
  base.opening = advanceSlide(base.opening, base, worldDtSec);
  station.door = advanceSlide(station.door, station, worldDtSec);
  referee.setDartGate(TEAMS[s], station.door >= 1 - 1e-6);

  const o = props.outpost[s];
  if (o.matchDriven) return;
  if (o.hp <= 0) o.spinning = false;
  if (o.spinning) {
    const dir = o.reverse ? -1 : 1;
    o.normalizedSpeed = dir;
    o.angleRad = (o.angleRad + o.speedRadS * dir * worldDtSec) % TWO_PI;
  } else if (Math.abs(o.normalizedSpeed) > 1e-9) {
    // Keep the practice console's 1.5s brake independent of the official motion.
    const before = o.normalizedSpeed;
    const remaining = Math.abs(before) * PRACTICE_BRAKE_SEC;
    const dt = Math.min(worldDtSec, remaining);
    const nextMag = Math.max(0, (remaining - dt) / PRACTICE_BRAKE_SEC);
    o.normalizedSpeed = nextMag <= 1e-9 ? 0 : Math.sign(before) * nextMag;
    o.angleRad = (o.angleRad + o.speedRadS * (before + o.normalizedSpeed) * 0.5 * dt) % TWO_PI;
  }
}
