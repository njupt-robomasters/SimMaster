import {
  resolveRobotFormationPose, resolveRobotPowerRails,
  type ArenaId, type CameraMode, type DirectControlInput, type ExtendedDirectControlInput,
  type MatchRobotSnapshot, type MatchSnapshot, type MatchStartingFormations,
  type RenderFrameState, type RenderPropState, type RenderQualityConfig,
  type RenderRobotState, type RobotLedState, type Vec3Tuple, type VenueId,
} from '@/contracts';
import type { WebAutoAimTelemetry } from './autoaim/WebSimpleAutoAim';
import { clamp, vec3 } from './math3d';
import { getDefaultSpawnPose, type RobotSpawnPose } from './physics/KinematicFallbackWorld';
import type { LocalChassisEnergySnapshot } from './physics/PhysicsBridge';
import { MATCH_STAGE, type RefereeEngine2027 } from './referee/RefereeEngine2027';
import { getArenaPlayableBounds, RefereeBuffKind } from './referee/RuleSet2027';
import type { PhysicsRobotState, RobotManifest } from './types';

export {
  applyArmorHitsToReferee, assembleCombatTargets, buildAutoAimUpdateParams,
  computeBallisticsWorldBounds, isSemiAutoLauncher, resolveMuzzleSpeedMps,
} from './frame/combat';
export { resolveWeaponAmmoType } from './launcherSettings';

/** Runtime-safe RobotLedState values matching `@/contracts/IRenderBackend`. */
const LED_STATE = {
  Normal: 0 as RobotLedState, Buff: 1 as RobotLedState, Invulnerable: 2 as RobotLedState,
  CriticalOffline: 3 as RobotLedState, Off: 4 as RobotLedState, Warning: 5 as RobotLedState,
  Healing: 6 as RobotLedState, Respawning: 7 as RobotLedState, Penalty: 8 as RobotLedState,
} as const;

export const EMPTY_DIRECT_INPUT: ExtendedDirectControlInput = {
  moveForward: 0, moveRight: 0, gimbalYawDeltaRad: 0, gimbalPitchDeltaRad: 0,
  firePrimary: false, fireSecondary: false, spinTop: false, spinDirection: 0,
  jump: false, jumpJustPressed: false, crouchOrFold: false, wantFold: false,
  legStance: 'low', boostCap: false, cameraMode: 1,
  freeFlyUp: 0, freeFlyFast: false, wheelDelta: 0,
};

export type LocalChassisEnergyTelemetry = LocalChassisEnergySnapshot & { robotId: number };

/** MatchSnapshot enriched with live Web Simple Auto-Aim & local chassis energy telemetry (backward-compatible). */
export type WebMatchSnapshot = MatchSnapshot & {
  autoAimTelemetry?: WebAutoAimTelemetry;
  localChassisEnergy?: LocalChassisEnergyTelemetry;
};

/** Maps a robot's 2027 referee status to the 10-state LED visual indicator (matches ArenaRobotLifecycleManager.cs). */
export function resolveRobotLedState(r?: MatchRobotSnapshot): RobotLedState {
  if (!r) return LED_STATE.Normal;
  if (r.isRedCardEjected) return LED_STATE.Penalty;
  if (!r.isAlive) return r.respawnTotalSeconds > 0 ? LED_STATE.Respawning : LED_STATE.Off;
  if (!r.isOnline) return LED_STATE.CriticalOffline;
  if (
    (r.yellowWindowSeconds ?? 0) > 0 ||
    (r.screenBlockSeconds ?? 0) > 0 ||
    r.chassisCutSeconds > 0 ||
    Boolean(r.isMatchFireLocked) ||
    r.fireLockRemainingSeconds > 0
  ) {
    return LED_STATE.Penalty;
  }
  if (r.isHeatLocked || r.weaknessRemainingSeconds > 0) {
    return LED_STATE.Warning;
  }

  let boosted = false;
  let defense = 0;
  let vulnerability = 0;
  for (const buff of r.buffs) {
    if (!buff.isSustainedActive && buff.remainingSeconds <= 0) continue;
    switch (buff.kind) {
      case RefereeBuffKind.Healing:
        if (buff.value > 0) return LED_STATE.Healing;
        break;
      case RefereeBuffKind.CoolingBonus:
        if (buff.value > 0) boosted = true;
        break;
      case RefereeBuffKind.CoolingMultiplier:
      case RefereeBuffKind.Attack:
        if (buff.value > 1) boosted = true;
        break;
      case RefereeBuffKind.Defense:
        if (buff.value > defense) defense = buff.value;
        break;
      case RefereeBuffKind.Vulnerability:
        if (buff.value > vulnerability) vulnerability = buff.value;
        break;
      default:
        break;
    }
  }
  if (r.invulnerableSeconds > 0) return LED_STATE.Invulnerable;
  return boosted || defense > vulnerability ? LED_STATE.Buff : LED_STATE.Normal;
}

/** Converts online physics robot states + referee snapshots into `RenderRobotState[]`. */
export function assembleRenderRobots(
  physicsRobots: readonly PhysicsRobotState[],
  matchSnap: MatchSnapshot,
  localRobotId: number,
  isSpectator: boolean,
): RenderRobotState[] {
  const refMap = new Map<number, MatchRobotSnapshot>();
  for (const r of matchSnap.robots) refMap.set(r.robotId, r);

  return physicsRobots
    .filter((phys) => Boolean(refMap.get(phys.robotId)?.isOnline))
    .map((phys) => {
      const rSnap = refMap.get(phys.robotId);
      const hp = rSnap?.hp ?? 200;
      const maxHp = Math.max(1, rSnap?.maxHp ?? 200);
      const isAlive = rSnap?.isAlive ?? true;
      // A heat lock disables the launcher drive, but its speed monitor still warns the operator.
      const monitorOn = rSnap && isAlive && hp > 0 && !rSnap.shooterOffline && !rSnap.isRedCardEjected &&
        rSnap.gimbalPowerOn !== false && (rSnap.shooterPowerOn !== false || rSnap.isHeatLocked);
      const respawnProgress =
        rSnap && !isAlive && rSnap.respawnTotalSeconds > 0
          ? clamp(1 - rSnap.respawnRemainingSeconds / rSnap.respawnTotalSeconds, 0, 1)
          : 0;
      return {
        robotId: phys.robotId,
        team: phys.team,
        profileId: phys.profileId,
        armorNumber: phys.robotId % 100,
        position: { ...phys.position },
        orientation: { ...phys.orientation },
        joints: { ...phys.joints },
        gimbalYawRad: phys.gimbalWorldYawRad,
        gimbalPitchRad: phys.gimbalPitchRad,
        hp,
        maxHp,
        hpRatio: clamp(hp / maxHp, 0, 1),
        heatRatio: monitorOn && rSnap.heatLimit > 0 ? clamp(rSnap.currentHeat / rSnap.heatLimit, 0, 1) : 0,
        isHeatLocked: Boolean(monitorOn && rSnap.isHeatLocked),
        respawnProgress,
        ledState: resolveRobotLedState(rSnap),
        isLocalPlayer: !isSpectator && phys.robotId === localRobotId,
        isAlive,
      };
    });
}

/** Assembles a complete `RenderFrameState` for the active render backend. */
export function assembleRenderFrameState(
  timestampMs: number,
  arenaId: ArenaId,
  venueId: VenueId,
  cameraMode: CameraMode,
  mainCamera: RenderFrameState['mainCamera'],
  industrialCamera: RenderFrameState['industrialCamera'],
  physicsRobots: readonly PhysicsRobotState[],
  matchSnap: MatchSnapshot,
  localRobotId: number,
  isSpectator: boolean,
  viewedRobotId: number | undefined,
  projectiles: RenderFrameState['projectiles'],
  props: RenderPropState,
  quality: RenderQualityConfig,
): RenderFrameState {
  return {
    timestampMs,
    arenaId,
    venueId,
    cameraMode,
    viewedRobotId,
    mainCamera,
    industrialCamera,
    robots: assembleRenderRobots(physicsRobots, matchSnap, localRobotId, isSpectator),
    projectiles,
    props,
    quality,
  };
}

/** Enriches a referee `MatchSnapshot` with live Web Auto-Aim and local chassis energy telemetry. */
export function assembleWebMatchSnapshot(
  snap: MatchSnapshot,
  autoAimTelemetry: WebAutoAimTelemetry,
  localRobotId: number,
  localEnergy: LocalChassisEnergySnapshot | null,
): WebMatchSnapshot {
  return {
    ...snap,
    autoAimTelemetry,
    ...(localEnergy ? { localChassisEnergy: { robotId: localRobotId, ...localEnergy } } : {}),
  };
}

/** Accumulates mouse/wheel/edge-triggered direct control input into the pending frame buffer. */
export function mergeDirectControlInput(
  pending: ExtendedDirectControlInput,
  input: DirectControlInput,
): ExtendedDirectControlInput {
  const ext: ExtendedDirectControlInput = input;
  const prevPan = pending.topDownPanDeltaPx;
  const nextPan = ext.topDownPanDeltaPx
    ? { x: (prevPan?.x ?? 0) + ext.topDownPanDeltaPx.x, y: (prevPan?.y ?? 0) + ext.topDownPanDeltaPx.y }
    : prevPan;
  return {
    ...ext,
    gimbalYawDeltaRad: pending.gimbalYawDeltaRad + input.gimbalYawDeltaRad,
    gimbalPitchDeltaRad: pending.gimbalPitchDeltaRad + input.gimbalPitchDeltaRad,
    wheelDelta: (pending.wheelDelta ?? 0) + (ext.wheelDelta ?? 0),
    jumpJustPressed: Boolean(pending.jumpJustPressed || ext.jumpJustPressed),
    firePrimary: Boolean(pending.firePrimary || input.firePrimary),
    topDownPanDeltaPx: nextPan,
  };
}

/** Snapshots pending input for the current step and clears per-frame deltas & edge flags. */
export function consumePendingDirectInput(pending: ExtendedDirectControlInput): ExtendedDirectControlInput {
  const rawInput: ExtendedDirectControlInput = { ...pending };
  pending.gimbalYawDeltaRad = 0;
  pending.gimbalPitchDeltaRad = 0;
  pending.wheelDelta = 0;
  pending.jumpJustPressed = false;
  pending.firePrimary = false;
  pending.topDownPanDeltaPx = undefined;
  return rawInput;
}

/** Enforces the Driving Mode Gate: neutralizes driving, firing, and gimbal turning outside Modes 1/2 player control. */
export function applyDrivingModeGate(
  rawInput: ExtendedDirectControlInput,
  canDriveRobot: boolean,
): ExtendedDirectControlInput {
  if (canDriveRobot) return rawInput;
  return {
    ...EMPTY_DIRECT_INPUT,
    cameraMode: rawInput.cameraMode,
    wantFold: rawInput.wantFold,
    crouchOrFold: Boolean(rawInput.wantFold),
    legStance: rawInput.legStance ?? 'low',
  };
}

/** Resolves a robot's configured starting formation pose, falling back to default arena spawn. */
export function resolveSessionSpawnPose(
  arenaId: ArenaId,
  robotId: number,
  formations: MatchStartingFormations,
): RobotSpawnPose {
  const slotPose = resolveRobotFormationPose(arenaId, robotId, formations);
  return slotPose ? { position: { ...slotPose.position }, yawRad: slotPose.yawRad } : getDefaultSpawnPose(arenaId, robotId);
}

/** Nudges a spawn pose within playable bounds if another online robot occupies the exact slot. */
export function resolveNonOverlappingSpawnPose(
  arenaId: ArenaId,
  robotId: number,
  baseSpawn: RobotSpawnPose,
  avoidOverlap: boolean,
  physicsRobots: readonly PhysicsRobotState[],
  referee: RefereeEngine2027,
): RobotSpawnPose {
  if (!avoidOverlap) return baseSpawn;
  const bounds = getArenaPlayableBounds(arenaId);
  const others = physicsRobots.filter((r) => {
    if (r.robotId === robotId) return false;
    const ref = referee.getRobotInternal(r.robotId);
    return Boolean(ref && ref.isOnline && ref.hp > 0 && !ref.ejected);
  });
  const isClear = (x: number, y: number) => others.every((o) => Math.hypot(o.position.x - x, o.position.y - y) >= 0.75);
  if (isClear(baseSpawn.position.x, baseSpawn.position.y)) return baseSpawn;
  const sign = robotId < 100 ? 1 : -1;
  for (const [dx, dy] of [[0, 0.9], [0, -0.9], [-0.9 * sign, 0], [0.9 * sign, 0]] as const) {
    const cx = clamp(baseSpawn.position.x + dx, bounds.minX + 0.35, bounds.maxX - 0.35);
    const cy = clamp(baseSpawn.position.y + dy, bounds.minY + 0.35, bounds.maxY - 0.35);
    if (isClear(cx, cy)) return { position: vec3(cx, cy, 0), yawRad: baseSpawn.yawRad };
  }
  return baseSpawn;
}

export function collectOnlineRobotPositions(
  physicsRobots: readonly PhysicsRobotState[],
  referee: RefereeEngine2027,
): Map<number, Vec3Tuple> {
  const map = new Map<number, Vec3Tuple>();
  for (const s of physicsRobots) {
    if (referee.getRobotInternal(s.robotId)?.isOnline) map.set(s.robotId, s.position);
  }
  return map;
}

/** Resolves native `ArenaMcu.cs`-parity 3-rail power policy, chassis limit and overpower-trip flags. */
export function resolveLocalChassisPowerPolicy(
  arenaId: ArenaId,
  stage: RefereeEngine2027['currentStage'],
  localRef: MatchRobotSnapshot | undefined,
  localManifest: RobotManifest,
  pausedFromStage?: RefereeEngine2027['currentStage'],
) {
  const rawPowerLimitW =
    localRef && localRef.chassisPowerLimitWatts > 0 && stage !== MATCH_STAGE.Settlement
      ? localRef.chassisPowerLimitWatts
      : (localManifest.directDrive.powerLimit?.maxPowerW ?? 80);
  const resolvedPowerLimitW = clamp(rawPowerLimitW, 1, 65535);
  const rails = localRef
    ? resolveRobotPowerRails(localRef, { arenaId, stage, pausedFromStage })
    : {
        chassisPowerOn: stage !== MATCH_STAGE.Settlement,
        gimbalPowerOn: stage !== MATCH_STAGE.Settlement,
        shooterPowerOn: stage !== MATCH_STAGE.Settlement,
      };
  const drivePowered = rails.chassisPowerOn;
  const gimbalPowered = rails.gimbalPowerOn;
  const shooterPowered = rails.shooterPowerOn;
  const powerLimitEnabled = true;
  const effectiveStage = stage === MATCH_STAGE.Paused && pausedFromStage !== undefined ? pausedFromStage : stage;
  const powerTripEnabled =
    powerLimitEnabled &&
    arenaId !== 'lab_flat' &&
    (effectiveStage === MATCH_STAGE.Preparation || effectiveStage === MATCH_STAGE.InProgress);
  return {
    resolvedPowerLimitW,
    cutSeconds: localRef?.chassisCutSeconds ?? 0,
    drivePowered,
    gimbalPowered,
    shooterPowered,
    powerLimitEnabled,
    powerTripEnabled,
  };
}
