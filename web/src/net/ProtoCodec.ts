import protobuf from 'protobufjs';
import type { DataChannelIndex } from '@/contracts';
import { isNatType, type NatType } from '@/contracts/NatTypes';
import protoDescriptor from '@/contracts/proto-descriptor.json';

/**
 * Single authoritative application version enforced during room handshake.
 * Matches `proto/common.proto` and `proto/README.md`.
 */
export const APP_VERSION = '0.13.0';

/** Upper bound on a single serialized `simmaster.NetEnvelope` wire packet (2 MiB DoS guard). */
export const MAX_ENVELOPE_BYTES = 2 * 1024 * 1024;
/** Upper bound on packed robot poses inside a single `WorldFrame` (7v7 is 14; 64 gives ample margin). */
export const MAX_PACKED_ROBOTS = 64;
/** Upper bound on articulated joint floats per robot frame. */
export const MAX_JOINT_ANGLES = 128;
/** Upper bound on ore entries in a single `WorldFrame` / `ClientFrame`. */
export const MAX_ORES_PER_FRAME = 256;

// ============================================================================
// Proto3 Enum Constants (1:1 with proto/*.proto)
// ============================================================================

export const HelloRejectCode = {
  NONE: 0,
  APP_VERSION_MISMATCH: 1,
  DUPLICATE_IDENTITY: 2,
  ROOM_CODE_MISMATCH: 3,
} as const;
export type HelloRejectCodeValue = (typeof HelloRejectCode)[keyof typeof HelloRejectCode];

export const JoinRejectCode = {
  NONE: 0,
  ROOM_LOCKED: 1,
  WRONG_PASSWORD: 2,
  MEMBERSHIP_ENDED: 3,
  MISSING_ROBOT: 4,
  ROOM_CHANGED: 5,
} as const;
export type JoinRejectCodeValue = (typeof JoinRejectCode)[keyof typeof JoinRejectCode];

export const SeatRejectCode = {
  NONE: 0,
  UNAVAILABLE: 1,
  OCCUPIED: 2,
  MISSING_ROBOT: 3,
} as const;
export type SeatRejectCodeValue = (typeof SeatRejectCode)[keyof typeof SeatRejectCode];

export const MembershipEndCode = {
  UNKNOWN: 0,
  HOST_CLOSED: 1,
  KICKED: 2,
  KICKED_SPECTATOR: 3,
  SESSION_REPLACED: 4,
} as const;
export type MembershipEndCodeValue = (typeof MembershipEndCode)[keyof typeof MembershipEndCode];

export const JoinIntent = { EXPLICIT: 1, RELOAD: 2, AUTOMATIC: 3 } as const;
export type JoinIntentValue = (typeof JoinIntent)[keyof typeof JoinIntent];

export const RoomCommandKind = {
  NONE: 0,
  SEAT_UPDATE: 1,
  RENAME_MEMBER: 2,
  SET_READY: 3,
  STAGE_CHANGE: 4,
  KICK_MEMBER: 5,
  KICK_ALL_MEMBERS: 6,
  KICK_ALL_SPECTATORS: 7,
  SET_ADMIN: 8,
  REVOKE_ADMINS: 9,
  SELECT_VEHICLE: 10,
} as const;
export type RoomCommandKindValue = (typeof RoomCommandKind)[keyof typeof RoomCommandKind];

export const AmmoType = {
  AMMO_17MM: 0,
  AMMO_42MM: 1,
} as const;
export type AmmoTypeValue = (typeof AmmoType)[keyof typeof AmmoType];

export const HitTargetType = {
  HIT_TARGET_ARMOR: 0,
  HIT_TARGET_RUNE: 1,
} as const;
export type HitTargetTypeValue = (typeof HitTargetType)[keyof typeof HitTargetType];

export const FieldDevice = {
  BASE: 0,
  STATION: 1,
  ENERGY: 2,
  OUTPOST: 3,
  CORE: 4,
} as const;
export type FieldDeviceValue = (typeof FieldDevice)[keyof typeof FieldDevice];

export const FieldOperation = {
  EDIT: 0,
  RESET_DEVICE: 1,
  RESET_ALL: 2,
  INTERACT_STEP: 3,
  NEXT_STEP: 4,
  INTERACT_AUTO: 5,
  RESUME_AUTO: 6,
  PREVIEW_HP: 7,
} as const;
export type FieldOperationValue = (typeof FieldOperation)[keyof typeof FieldOperation];

export const PlayerActionType = {
  NONE: 0,
  BUY_AMMO: 1,
  BUY_HP: 2,
  CONFIRM_RESPAWN: 3,
  BUY_RESPAWN: 4,
  SELECT_PERFORMANCE: 5,
  REMOTE_AMMO: 6,
  TRIGGER_POWER_RUNE: 7,
  SELECT_PRACTICE_RUNE: 8,
  CHASSIS_OVERPOWER: 9,
} as const;
export type PlayerActionTypeValue = (typeof PlayerActionType)[keyof typeof PlayerActionType];

export const PlayerFeedbackKind = {
  REJECTED: 0,
  ACCEPTED: 1,
  DELIVERED: 2,
  ADMIN_GRANTED: 3,
  ADMIN_REVOKED: 4,
  QUOTA_EXCEEDED: 5,
} as const;
export type PlayerFeedbackKindValue = (typeof PlayerFeedbackKind)[keyof typeof PlayerFeedbackKind];

export const MatchWinReasonCode = {
  NONE: 0,
  BASE_DESTROYED: 1,
  ALL_ANNIHILATED: 2,
  VP_ZERO: 3,
  HIGHER_VP: 4,
  HIGHER_BASE_HP: 5,
  HIGHER_OUTPOST_HP: 6,
  HIGHER_DAMAGE: 7,
  HIGHER_LIVING_HP: 8,
  EARLIER_FIRST_DAMAGE: 9,
  HIGHER_AMMO_FIRED: 10,
  EARLIER_FIRST_SHOT: 11,
  DRAW: 12,
  ABORTED: 13,
  MANUAL_DECISION: 14,
  HIGHER_CONTROL: 15,
} as const;
export type MatchWinReasonCodeValue = (typeof MatchWinReasonCode)[keyof typeof MatchWinReasonCode];

// ============================================================================
// Strongly-Typed Proto3 Message Shapes (MuJoCo Z-up meters, quat (x,y,z,w))
// ============================================================================

export interface Vec3Proto {
  x?: number;
  y?: number;
  z?: number;
}

export interface QuatProto {
  x?: number;
  y?: number;
  z?: number;
  w?: number;
}

export interface OrePoseStateProto {
  oreId?: number;
  oreLevel?: number;
  position?: Vec3Proto;
  orientation?: QuatProto;
  holderRobotId?: number;
}

export interface HelloReqMsg {
  appVersion?: string;
  accountId?: string;
  displayName?: string;
  authToken?: string;
  platformKind?: string;
  platformId?: string;
  roomCode?: string;
  natType?: NatType;
  resumeRoomId?: string;
  supportsPasswordProof?: boolean;
  joinIntent?: JoinIntentValue;
  previousPeerId?: string;
}

export interface HelloRespMsg {
  accepted?: boolean;
  serverAppVersion?: string;
  rejectCode?: number;
  assignedPeerId?: string;
  joinIntent?: JoinIntentValue;
}

export interface RoomMemberMsg {
  peerId?: string;
  accountId?: string;
  displayName?: string;
  role?: number;
  robotId?: number;
  isReady?: boolean;
  isOwner?: boolean;
  platformKind?: string;
  platformId?: string;
  joinSeq?: number;
  isAdmin?: boolean;
  processId?: number;
  isOnline?: boolean;
  address?: string;
  natType?: NatType;
}

export interface MemberNetworkUpdateMsg {
  natType?: NatType;
}

export interface LobbyRulesStateMsg {
  allowExtraCameras?: boolean;
  allowManualSentryControl?: boolean;
  allowDirectControl?: boolean;
  allowRobotUpright?: boolean;
  allowDebugMode?: boolean;
  minimapVisibility?: number;
  allowOverheadHealthBars?: boolean;
  showEnemyInfo?: boolean;
  manualRules?: number;
  followHostRobotParams?: boolean;
}

export interface RobotParametersStateMsg {
  directControlMoveSpeedMps?: number;
  directControlSpinRateRadS?: number;
  jumpHeightM?: number;
  wheelFriction?: number;
  superCapEnabled?: boolean;
  chassisUnlimitedPower?: boolean;
  projectileMuzzleSpeedMps?: number;
  directControlFireRateHz?: number;
  projectileSpeedRangeMps?: number;
  heavyMuzzleSpeedMps?: number;
  heavySpeedRangeMps?: number;
  dispersionDistanceM?: number;
  directControlHeatProtectionEnabled?: boolean;
  autoAimMode?: number;
  autoAimFovDeg?: number;
  supplyVoltage?: number;
  batteryResistanceMilliOhm?: number;
  directControlMoveAccelMps2?: number;
  directControlSpinAccelRadS2?: number;
}

export interface SimulationConfigStateMsg {
  controlSource?: number;
  firmwarePath?: string;
  enableGdbDebug?: boolean;
  gdbPort?: number;
  visionNav?: number;
  selectedWslDistro?: string;
  selectedDockerTarget?: string;
  dockerTarImportPath?: string;
  virtualVideoDevice?: string;
  virtualSerialDevice?: string;
  selectedVehiclePackageId?: string;
  targetSimSpeed?: number;
  openOcdBoardId?: string;
  slotVehicles?: Record<string, string>;
}

export interface RoomMetaMsg {
  roomId?: string;
  roomName?: string;
  hostAddress?: string;
  hostPort?: number;
  mapId?: string;
  format?: string;
  rules?: LobbyRulesStateMsg;
  simConfig?: SimulationConfigStateMsg;
  inArena?: boolean;
  members?: RoomMemberMsg[];
  revision?: number;
  allowLanJoin?: boolean;
  allowWanJoin?: boolean;
  hasPassword?: boolean;
  networkMode?: number;
  acceptsNewConnections?: boolean;
  roomCode?: string;
  broadcastInLobby?: boolean;
  bgmEpochUnixMs?: number;
  robotParameters?: RobotParametersStateMsg;
}

export interface RoomEventMsg {
  id?: number;
  unixMs?: number;
  text?: string;
  textEn?: string;
  severity?: number;
  targetTeam?: number;
}

export type ProbeRoomMsg = Record<string, never>;

export interface ProbeResultMsg {
  serverName?: string;
  memberCount?: number;
  hasPassword?: boolean;
}

export interface JoinRoomReqMsg {
  localOwnerToken?: string;
  resumeRoomId?: string;
  resumeResetSequence?: number;
  resumeMap?: number;
  lastEventId?: number;
  robotProfiles?: string[];
  displayName?: string;
  robotId?: number;
  processId?: number;
}

export interface JoinRejectedMsg {
  code?: number;
}

export interface RoomCommandMsg {
  kind?: number;
  targetPeerId?: string;
  value?: number;
  flag?: boolean;
  text?: string;
}

export interface SeatRejectedMsg {
  robotId?: number;
  code?: number;
}

export interface PasswordRotationMsg {
  round?: number;
  exchangeKey?: Uint8Array;
  identityKey?: string;
  algorithm?: string;
  signature?: string;
  sealedPassword?: string;
  sealedReceipt?: string;
}

export interface UpdateConfigMsg {
  passwordRotation?: PasswordRotationMsg;
  mapId?: number;
  changeMap?: boolean;
  rules?: LobbyRulesStateMsg;
  simConfig?: SimulationConfigStateMsg;
  roomName?: string;
  networkMode?: number;
  acceptsNewConnections?: boolean;
  broadcastInLobby?: boolean;
  allowLanJoin?: boolean;
  allowWanJoin?: boolean;
  robotParameters?: RobotParametersStateMsg;
}

export interface MembershipEndedMsg {
  code?: number;
}

export interface RoomPingMsg {
  timestampMs?: number;
  pingSeq?: number;
  lastRttMs?: number;
}

export interface RoomPongMsg {
  timestampMs?: number;
  pingSeq?: number;
}

export interface TerrainSyncState {
  awards?: number;
  lastCard?: number;
  startCard?: number;
  elapsed?: number;
  middle?: boolean;
  roadCooldown?: number;
}

export interface RobotMatchStatusMsg {
  terrain?: TerrainSyncState;
  robotId?: number;
  hp?: number;
  maxHp?: number;
  heatLimit?: number;
  ammoRemaining?: number;
  level?: number;
  rfidMask1?: number;
  rfidMask2?: number;
  /** ProtobufJS wire alias for `rfid_mask_1`; automatically synchronized with `rfidMask1`. */
  rfidMask_1?: number;
  /** ProtobufJS wire alias for `rfid_mask_2`; automatically synchronized with `rfidMask2`. */
  rfidMask_2?: number;
  currentHeat?: number;
  cooling?: number;
  reserve?: number;
  experience?: number;
  online?: boolean;
  locked?: boolean;
  disabled?: boolean;
  combat?: number;
  respawn?: number;
  invulnerable?: number;
  chassis?: number;
  weapon?: number;
  damage?: number;
  kills?: number;
  supply?: boolean;
  delivery?: number;
  chassisPowerWatts?: number;
  experienceTenths?: number;
  isWeak?: boolean;
  invulnerableElapsed?: number;
  respawnPowerBoost?: number;
  respawnCount?: number;
  baseChassisPowerLimitWatts?: number;
  isFortressActive?: boolean;
  weaknessRemaining?: number;
  weaknessTotal?: number;
  invulnerableTotal?: number;
  pendingAmmoDelay?: number;
  pendingHealDelay?: number;
  respawnTotal?: number;
  pendingAmmo?: number;
  pendingHealAmount?: number;
  readBarRespawn?: boolean;
  redCardEjected?: boolean;
  yellowCards?: number;
  hasEverJoined?: boolean;
  yellowWindowSeconds?: number;
  screenBlockSeconds?: number;
  chassisCutSeconds?: number;
  sentryMinutesCollected?: number;
  penaltyPercent?: number;
  penaltyOffenderId?: number;
  fireLockRemainingSeconds?: number;
  fireLockTotalSeconds?: number;
  isMatchFireLocked?: boolean;
  isHeatLocked?: boolean;
  isLoggedOut?: boolean;
  heatAtLock?: number;
  lastAcceptedShot?: number;
  captureSeconds?: number;
  captureHoldSeconds?: number;
  overpowerRemainingSeconds?: number;
  customOverride?: boolean;
  chassisPowerLimitWatts?: number;
  customCoolingRate?: number;
}

export interface TeamStatsMsg {
  control?: number;
  damage?: number;
  shots?: number;
  hp?: number;
  firstDamage?: number;
  firstShot?: number;
  logistics?: number;
  shield?: boolean;
  ammoPurchased?: number;
  dartWindowSeconds?: number;
  minimumBaseHp?: number;
  controlRemainder?: number;
  compensationSteps?: number;
}

export interface ZoneStateMsg {
  id?: number;
  owner?: number;
  red?: number;
  blue?: number;
  redActive?: boolean;
  blueActive?: boolean;
}

export interface RuneSideTickMsg {
  stage?: number;
  large?: boolean;
  noTimeout?: boolean;
  opportunities?: number;
  completedLarge?: number;
  lit?: number;
  locked?: number;
  groups?: number;
  remaining?: number;
  armTime?: number;
  blanking?: number;
  bonusExperience?: number;
  rings?: number[];
  average?: number;
  inStepMode?: boolean;
  autoStepRemaining?: number;
}

export interface PowerRuneTickMsg {
  angle?: number;
  direction?: number;
  time?: number;
  amplitude?: number;
  frequency?: number;
  red?: RuneSideTickMsg;
  blue?: RuneSideTickMsg;
  granted?: number;
  practiceLarge?: boolean;
  stopped?: boolean;
}

export interface RobotBuffSnapshotMsg {
  robotId?: number;
  buffKind?: number;
  value?: number;
  remainingSeconds?: number;
  sourceCode?: number;
  totalDurationSeconds?: number;
  sustainedActive?: boolean;
  outpostSide?: number;
  sourceId?: number;
  customSource?: string;
}

export interface TerritoryControlStateMsg {
  team?: number;
  territoryKind?: number;
  fullOwner?: number;
  temporaryOwner?: number;
  captureProgressSeconds?: number;
  fullControlProgressSeconds?: number;
  redActive?: boolean;
  blueActive?: boolean;
  highGroundHolder?: number;
}

export interface MatchTickMsg {
  stage?: number;
  phaseRemainingSeconds?: number;
  redGold?: number;
  blueGold?: number;
  redBaseHp?: number;
  blueBaseHp?: number;
  redOutpostHp?: number;
  blueOutpostHp?: number;
  winnerTeam?: number;
  robots?: RobotMatchStatusMsg[];
  robotBuffs?: RobotBuffSnapshotMsg[];
  territories?: TerritoryControlStateMsg[];
  winReasonCode?: number;
  elapsed?: number;
  red?: TeamStatsMsg;
  blue?: TeamStatsMsg;
  zones?: ZoneStateMsg[];
  format?: number;
  stoppedOutposts?: number;
  redRebuilds?: number;
  blueRebuilds?: number;
  openBaseMask?: number;
  redOutpostOwner?: number;
  blueOutpostOwner?: number;
  totalSeconds?: number;
  pausedFromPhase?: number;
  redScore?: number;
  blueScore?: number;
  sequence?: number;
  eventSequence?: number;
  heatAccumulator?: number;
  currentRound?: number;
  totalRounds?: number;
  lastEventSeverity?: number;
  resetSequence?: number;
  redFortressSeconds?: number;
  blueFortressSeconds?: number;
  serverUnixMs?: number;
  metaRevision?: number;
  memberRttMs?: number[];
  redFortressSpent?: number;
  blueFortressSpent?: number;
  rune?: PowerRuneTickMsg;
}

export interface TickPartMsg {
  frameId?: number;
  index?: number;
  count?: number;
  data?: Uint8Array;
}

export interface FireShotMsg {
  shotId?: number;
  shooterId?: number;
  delayMs?: number;
  muzzlePos?: Vec3Proto;
  muzzleVel?: Vec3Proto;
  ammoType?: number;
  serverTimeMs?: number;
  protectHeat?: boolean;
  measuredSpeedMps?: number;
}

export interface ClientFrameMsg {
  clientTick?: number;
  packedRobot?: Uint8Array;
  ores?: OrePoseStateProto[];
  joints?: number[];
  profileId?: string;
}

export interface JointFrameMsg {
  robotId?: number;
  angles?: number[];
  profileId?: string;
}

export interface WorldFrameMsg {
  serverTimeUs?: number;
  packedRobots?: Uint8Array;
  ores?: OrePoseStateProto[];
  joints?: JointFrameMsg[];
  mapId?: number;
  manualOverrideMask?: number;
  baseOpenMask?: number;
}

export interface HitReportMsg {
  shotId?: number;
  attackerId?: number;
  targetType?: number;
  victimId?: number;
  armorId?: number;
  impactSpeed?: number;
  hitPosXMm?: number;
  hitPosYMm?: number;
  hitWorldPos?: Vec3Proto;
  flightTimeS?: number;
  ammoType?: number;
}

export interface PropPoseStateMsg {
  team?: number;
  device?: number;
  operation?: number;
  revision?: number;
  baseHp?: number;
  baseOpening?: number;
  baseOffsetMm?: number;
  stationDoor?: number;
  energySpec?: number;
  energyMotion?: number;
  outpostHp?: number;
  outpostSpin?: number;
  outpostColor?: number;
  difficulty?: number;
  coreTarget?: number;
  corePoseIndex?: number;
  corePoseValue?: number;
}

export interface PropOverrideCommandMsg {
  state?: PropPoseStateMsg;
  arenaEpoch?: number;
}

export interface RestingShotMsg {
  shooterId?: number;
  shotId?: number;
  position?: Vec3Proto;
  firedAtMs?: number;
  ammoType?: AmmoTypeValue;
}

export interface RestingShotsMsg {
  contacts?: RestingShotMsg[];
  resetSequence?: number;
  mapId?: number;
}

export interface SightGraphicMsg {
  name?: number;
  type?: number;
  layer?: number;
  color?: number;
  width?: number;
  x?: number;
  y?: number;
  endX?: number;
  endY?: number;
  radius?: number;
  startAngle?: number;
  endAngle?: number;
  fontSize?: number;
  text?: string;
}

export interface SightStateMsg {
  robotId?: number;
  mapId?: number;
  resetSequence?: number;
  roomId?: string;
  joinSeq?: number;
  muzzleSpeed?: number;
  graphics?: SightGraphicMsg[];
}

export interface FloorAmmoHeatmapMsg {
  cells?: Uint8Array;
  contacts?: RestingShotMsg[];
}

export interface ChassisOverpowerMsg {
  mapId?: number;
  resetSequence?: number;
}

export interface PlayerActionReqMsg {
  reqId?: number;
  robotId?: number;
  action?: number;
  amount?: number;
  chassisPriority?: number;
  weaponPriority?: number;
  overpower?: ChassisOverpowerMsg;
}

export interface RefereeCommandMsg {
  action?: number;
  targetId?: number;
  value?: number;
}

export interface PlayerFeedbackMsg {
  kind?: number;
  action?: number;
  amount?: number;
}

export interface ReliableEnvelopeBatchMsg {
  envelopes?: NetEnvelopePayload[];
}

export interface NetEnvelopePayload {
  helloReq?: HelloReqMsg;
  helloResp?: HelloRespMsg;
  roomMeta?: RoomMetaMsg;
  matchTick?: MatchTickMsg;
  roomEvent?: RoomEventMsg;
  tickPart?: TickPartMsg;
  sightState?: SightStateMsg;
  memberNetworkUpdate?: MemberNetworkUpdateMsg;
  clientFrame?: ClientFrameMsg;
  worldFrame?: WorldFrameMsg;
  hitReport?: HitReportMsg;
  playerAction?: PlayerActionReqMsg;
  refereeCmd?: RefereeCommandMsg;
  fireShot?: FireShotMsg;
  propOverride?: PropOverrideCommandMsg;
  floorAmmoHeatmap?: FloorAmmoHeatmapMsg;
  probeRoom?: ProbeRoomMsg;
  probeResult?: ProbeResultMsg;
  joinRoomReq?: JoinRoomReqMsg;
  joinRejected?: JoinRejectedMsg;
  roomCommand?: RoomCommandMsg;
  seatRejected?: SeatRejectedMsg;
  updateConfig?: UpdateConfigMsg;
  membershipEnded?: MembershipEndedMsg;
  roomPing?: RoomPingMsg;
  roomPong?: RoomPongMsg;
  reliableBatch?: ReliableEnvelopeBatchMsg;
  restingShots?: RestingShotsMsg;
  playerFeedback?: PlayerFeedbackMsg;
}

export type NetEnvelopePayloadKind = keyof NetEnvelopePayload;

export interface DecodedNetEnvelope extends NetEnvelopePayload {
  payload?: NetEnvelopePayloadKind;
}

export class ProtoCodecError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProtoCodecError';
  }
}

export class ProtoVersionMismatchError extends ProtoCodecError {
  readonly actualVersion: string;
  readonly expectedVersion: string;

  constructor(actualVersion: string, expectedVersion = APP_VERSION) {
    super(`App version mismatch: expected "${expectedVersion}", got "${actualVersion}"`);
    this.name = 'ProtoVersionMismatchError';
    this.actualVersion = actualVersion;
    this.expectedVersion = expectedVersion;
  }
}

// ============================================================================
// Lazy Root Initialization & Encode/Decode API
// ============================================================================

let cachedProtoRoot: protobuf.Root | null = null;
let cachedNetEnvelopeType: protobuf.Type | null = null;

function getNetEnvelopeType(): protobuf.Type {
  if (!cachedNetEnvelopeType) {
    cachedNetEnvelopeType = getProtoRoot().lookupType('simmaster.NetEnvelope');
  }
  return cachedNetEnvelopeType;
}

const DECODE_TO_OBJECT_OPTIONS: protobuf.IConversionOptions = {
  longs: Number,
  enums: Number,
  bytes: Uint8Array,
  defaults: false,
  oneofs: true,
};

export interface EncodeEnvelopeOptions {
  /**
   * When true (default), `helloReq` must carry `APP_VERSION` (`0.13.0`)
   * (automatically filled when omitted) and mismatches throw `ProtoVersionMismatchError`.
   */
  enforceVersionGate?: boolean;
}

export type VersionMismatchErrorCode =
  | 'VERSION_LOCAL_OUTDATED'
  | 'VERSION_REMOTE_OUTDATED'
  | 'APP_VERSION_MISMATCH';

/**
 * Compares two semantic version strings (`major.minor.patch`).
 * Returns `-1` if `localVersion < remoteVersion`, `1` if `localVersion > remoteVersion`,
 * `0` if numerically equal, or `null` if either string cannot be parsed.
 */
export function compareSemver(localVersion: string, remoteVersion: string): -1 | 0 | 1 | null {
  const parse = (raw: string): [number, number, number] | null => {
    const clean = raw.trim().replace(/^v/i, '').split(/[-+]/)[0] ?? '';
    const m = /^(\d+)\.(\d+)(?:\.(\d+))?$/.exec(clean);
    if (!m) return null;
    return [Number(m[1]), Number(m[2]), m[3] !== undefined ? Number(m[3]) : 0];
  };
  const a = parse(localVersion);
  const b = parse(remoteVersion);
  if (!a || !b) return null;
  for (let i = 0; i < 3; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

export function classifyVersionMismatch(
  localVersion: string,
  remoteVersion: string | undefined | null,
): VersionMismatchErrorCode {
  if (!remoteVersion || typeof remoteVersion !== 'string') {
    return 'VERSION_REMOTE_OUTDATED';
  }
  const cmp = compareSemver(localVersion, remoteVersion);
  if (cmp === -1) return 'VERSION_LOCAL_OUTDATED';
  if (cmp === 1) return 'VERSION_REMOTE_OUTDATED';
  return 'APP_VERSION_MISMATCH';
}

export function validateAppVersion(version: string | undefined | null): boolean {
  return typeof version === 'string' && version === APP_VERSION;
}

function validIntent(value: unknown): value is JoinIntentValue {
  return value === JoinIntent.AUTOMATIC || value === JoinIntent.EXPLICIT || value === JoinIntent.RELOAD;
}

export function validateHelloReq(req: HelloReqMsg | undefined): {
  ok: boolean;
  rejectCode: HelloRejectCodeValue;
  errorCode?: VersionMismatchErrorCode;
  reason?: string;
} {
  if (!req) {
    return {
      ok: false,
      rejectCode: HelloRejectCode.APP_VERSION_MISMATCH,
      errorCode: 'VERSION_REMOTE_OUTDATED',
      reason: 'MISSING_HELLO_REQ',
    };
  }
  if (!validateAppVersion(req.appVersion)) {
    const errorCode = classifyVersionMismatch(APP_VERSION, req.appVersion);
    return {
      ok: false,
      rejectCode: HelloRejectCode.APP_VERSION_MISMATCH,
      errorCode,
      reason: `${errorCode}: local=${APP_VERSION}, remote=${req.appVersion ?? ''}`,
    };
  }
  if (!validIntent(req.joinIntent) || (req.joinIntent === JoinIntent.RELOAD
    ? !req.resumeRoomId || !req.previousPeerId || req.previousPeerId.length > 256
    : !!req.previousPeerId)) {
    return {
      ok: false, rejectCode: HelloRejectCode.APP_VERSION_MISMATCH,
      errorCode: 'VERSION_REMOTE_OUTDATED', reason: 'VERSION_REMOTE_OUTDATED',
    };
  }
  return { ok: true, rejectCode: HelloRejectCode.NONE };
}

export function validateHelloResp(resp: HelloRespMsg | undefined, expected?: JoinIntentValue): {
  ok: boolean;
  errorCode?: VersionMismatchErrorCode;
  reason?: string;
} {
  if (!resp) {
    return { ok: false, reason: 'MISSING_HELLO_RESP' };
  }
  if (!validateAppVersion(resp.serverAppVersion)) {
    const errorCode = classifyVersionMismatch(APP_VERSION, resp.serverAppVersion);
    return {
      ok: false,
      errorCode,
      reason: `${errorCode}: local=${APP_VERSION}, remote=${resp.serverAppVersion ?? ''}`,
    };
  }
  if (!validIntent(resp.joinIntent) || (expected !== undefined && expected !== resp.joinIntent)) {
    return { ok: false, errorCode: 'VERSION_REMOTE_OUTDATED', reason: 'VERSION_REMOTE_OUTDATED' };
  }
  if (!resp.accepted) {
    if (resp.rejectCode === HelloRejectCode.APP_VERSION_MISMATCH) {
      const errorCode = classifyVersionMismatch(APP_VERSION, resp.serverAppVersion);
      return {
        ok: false,
        errorCode,
        reason: `${errorCode}: local=${APP_VERSION}, remote=${resp.serverAppVersion ?? ''}`,
      };
    }
    return {
      ok: false,
      reason: `Handshake rejected (code=${resp.rejectCode ?? 0})`,
    };
  }
  return { ok: true };
}

/**
 * Maps a `simmaster.NetEnvelope` payload variant to its canonical 4-channel assignment.
 */
export function getChannelForEnvelope(payloadKind: NetEnvelopePayloadKind | undefined): DataChannelIndex {
  switch (payloadKind) {
    case 'clientFrame':
    case 'worldFrame':
      return 0;
    case 'matchTick':
    case 'tickPart':
    case 'roomPing':
    case 'roomPong':
    case 'restingShots':
      return 1;
    case 'fireShot':
    case 'hitReport':
      return 2;
    default:
      return 3;
  }
}

export function getEnvelopePayloadKind(envelope: NetEnvelopePayload): NetEnvelopePayloadKind | undefined {
  const keys = Object.keys(envelope) as NetEnvelopePayloadKind[];
  for (const key of keys) {
    if (key !== ('payload' as string) && envelope[key] !== undefined) {
      return key;
    }
  }
  return undefined;
}

/**
 * Prepares a payload clone for protobufjs `verify`/`create`:
 * - Strips synthetic `_fieldName` proto3-optional oneof discriminator properties left by `decodeEnvelope`.
 * - Bridges `rfidMask1`/`rfidMask2` onto protobufjs descriptor names `rfidMask_1`/`rfidMask_2`.
 */
function sanitizePayloadForEncode(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePayloadForEncode(item));
  }

  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(src)) {
    if (val === undefined) continue;
    // Skip protobufjs oneof wrapper / proto3_optional synthetic fields (`_fieldName` or `payload`)
    if (key === 'payload' || key.startsWith('_')) continue;
    if (key === 'rfidMask1') {
      if (src.rfidMask_1 === undefined) {
        out.rfidMask_1 = val;
      }
      continue;
    }
    if (key === 'rfidMask2') {
      if (src.rfidMask_2 === undefined) {
        out.rfidMask_2 = val;
      }
      continue;
    }
    out[key] = sanitizePayloadForEncode(val);
  }
  return out;
}

/**
 * Encodes a strongly-typed `simmaster.NetEnvelope` payload to Proto3 wire bytes.
 */
export function encodeEnvelope(
  payload: NetEnvelopePayload,
  options: EncodeEnvelopeOptions = {}
): Uint8Array {
  const enforceVersionGate = options.enforceVersionGate ?? true;
  let normalized: NetEnvelopePayload = payload;

  if (payload.helloReq && enforceVersionGate) {
    const ver = payload.helloReq.appVersion;
    if (ver === undefined || ver === '') {
      normalized = {
        ...payload,
        helloReq: { ...payload.helloReq, appVersion: APP_VERSION },
      };
    } else if (!validateAppVersion(ver)) {
      throw new ProtoVersionMismatchError(ver, APP_VERSION);
    }
  }

  if (payload.helloResp && enforceVersionGate) {
    const ver = payload.helloResp.serverAppVersion;
    if (ver === undefined || ver === '') {
      normalized = {
        ...normalized,
        helloResp: { ...payload.helloResp, serverAppVersion: APP_VERSION },
      };
    } else if (!validateAppVersion(ver)) {
      throw new ProtoVersionMismatchError(ver, APP_VERSION);
    }
  }

  const netEnvelopeType = getNetEnvelopeType();
  const wirePayload = sanitizePayloadForEncode(normalized) as Record<string, unknown>;
  const verifyErr = netEnvelopeType.verify(wirePayload);
  if (verifyErr) {
    throw new ProtoCodecError(`Invalid NetEnvelope payload: ${verifyErr}`);
  }

  const msg = netEnvelopeType.create(wirePayload);
  const encoded = netEnvelopeType.encode(msg).finish();
  return new Uint8Array(encoded.buffer, encoded.byteOffset, encoded.byteLength).slice();
}

/**
 * Decodes Proto3 wire bytes into a strongly-typed `simmaster.NetEnvelope`.
 */
export function decodeEnvelope(bytes: Uint8Array | ArrayBuffer): DecodedNetEnvelope {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.byteLength === 0) {
    throw new ProtoCodecError('Cannot decode empty NetEnvelope buffer');
  }
  if (view.byteLength > MAX_ENVELOPE_BYTES) {
    throw new ProtoCodecError(
      `NetEnvelope buffer exceeds maximum allowed size (${view.byteLength} > ${MAX_ENVELOPE_BYTES} bytes)`
    );
  }
  try {
    const netEnvelopeType = getNetEnvelopeType();
    const decoded = netEnvelopeType.decode(view);
    const obj = netEnvelopeType.toObject(decoded, DECODE_TO_OBJECT_OPTIONS) as DecodedNetEnvelope;
    normalizeDecodedEnvelope(obj);
    return obj;
  } catch (err) {
    throw new ProtoCodecError(
      `Failed to decode NetEnvelope: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

const MAX_RELIABLE_BATCH_DEPTH = 4;

function normalizeDecodedLobbyRules(rules: LobbyRulesStateMsg): void {
  if (rules.allowExtraCameras === undefined) rules.allowExtraCameras = false;
  if (rules.allowManualSentryControl === undefined) rules.allowManualSentryControl = false;
  if (rules.allowDirectControl === undefined) rules.allowDirectControl = false;
  if (rules.allowRobotUpright === undefined) rules.allowRobotUpright = false;
  if (rules.allowDebugMode === undefined) rules.allowDebugMode = false;
  if (rules.minimapVisibility === undefined) rules.minimapVisibility = 0;
  if (rules.allowOverheadHealthBars === undefined) rules.allowOverheadHealthBars = false;
  if (rules.showEnemyInfo === undefined) rules.showEnemyInfo = false;
  if (rules.manualRules === undefined) rules.manualRules = 0;
  if (rules.followHostRobotParams === undefined) rules.followHostRobotParams = false;
}

function normalizeDecodedTeamStats(stats: TeamStatsMsg): void {
  if (stats.control === undefined) stats.control = 0;
  if (stats.damage === undefined) stats.damage = 0;
  if (stats.shots === undefined) stats.shots = 0;
  if (stats.hp === undefined) stats.hp = 0;
  if (stats.logistics === undefined) stats.logistics = 0;
  if (stats.shield === undefined) stats.shield = false;
  if (stats.ammoPurchased === undefined) stats.ammoPurchased = 0;
  if (stats.controlRemainder === undefined) stats.controlRemainder = 0;
  if (stats.compensationSteps === undefined) stats.compensationSteps = 0;
  // proto3_optional fields (`firstDamage`, `firstShot`, `dartWindowSeconds`, `minimumBaseHp`)
  // intentionally remain `undefined` when absent on the wire.
}

function normalizeDecodedRobotMatchStatus(robot: RobotMatchStatusMsg): void {
  if (robot.rfidMask_1 !== undefined && robot.rfidMask1 === undefined) {
    robot.rfidMask1 = robot.rfidMask_1;
  }
  if (robot.rfidMask_2 !== undefined && robot.rfidMask2 === undefined) {
    robot.rfidMask2 = robot.rfidMask_2;
  }
  if (robot.robotId === undefined) robot.robotId = 0;
  if (robot.hp === undefined) robot.hp = 0;
  if (robot.maxHp === undefined) robot.maxHp = 0;
  if (robot.heatLimit === undefined) robot.heatLimit = 0;
  if (robot.ammoRemaining === undefined) robot.ammoRemaining = 0;
  if (robot.level === undefined) robot.level = 0;
  if (robot.rfidMask1 === undefined) robot.rfidMask1 = 0;
  if (robot.rfidMask2 === undefined) robot.rfidMask2 = 0;
  if (robot.currentHeat === undefined) robot.currentHeat = 0;
  if (robot.cooling === undefined) robot.cooling = 0;
  if (robot.reserve === undefined) robot.reserve = 0;
  if (robot.experience === undefined) robot.experience = 0;
  if (robot.online === undefined) robot.online = false;
  if (robot.locked === undefined) robot.locked = false;
  if (robot.disabled === undefined) robot.disabled = false;
  if (robot.combat === undefined) robot.combat = 0;
  if (robot.respawn === undefined) robot.respawn = 0;
  if (robot.invulnerable === undefined) robot.invulnerable = 0;
  if (robot.chassis === undefined) robot.chassis = 0;
  if (robot.weapon === undefined) robot.weapon = 0;
  if (robot.damage === undefined) robot.damage = 0;
  if (robot.kills === undefined) robot.kills = 0;
  if (robot.supply === undefined) robot.supply = false;
  if (robot.delivery === undefined) robot.delivery = 0;
  if (robot.chassisPowerWatts === undefined) robot.chassisPowerWatts = 0;
  if (robot.experienceTenths === undefined) robot.experienceTenths = 0;
  if (robot.isWeak === undefined) robot.isWeak = false;
  if (robot.invulnerableElapsed === undefined) robot.invulnerableElapsed = 0;
  if (robot.respawnPowerBoost === undefined) robot.respawnPowerBoost = 0;
  if (robot.respawnCount === undefined) robot.respawnCount = 0;
  if (robot.baseChassisPowerLimitWatts === undefined) robot.baseChassisPowerLimitWatts = 0;
  if (robot.isFortressActive === undefined) robot.isFortressActive = false;
  if (robot.weaknessRemaining === undefined) robot.weaknessRemaining = 0;
  if (robot.weaknessTotal === undefined) robot.weaknessTotal = 0;
  if (robot.invulnerableTotal === undefined) robot.invulnerableTotal = 0;
  if (robot.pendingAmmoDelay === undefined) robot.pendingAmmoDelay = 0;
  if (robot.pendingHealDelay === undefined) robot.pendingHealDelay = 0;
  if (robot.respawnTotal === undefined) robot.respawnTotal = 0;
  if (robot.pendingAmmo === undefined) robot.pendingAmmo = 0;
  if (robot.pendingHealAmount === undefined) robot.pendingHealAmount = 0;
  if (robot.readBarRespawn === undefined) robot.readBarRespawn = false;
  if (robot.redCardEjected === undefined) robot.redCardEjected = false;
  if (robot.yellowCards === undefined) robot.yellowCards = 0;
  if (robot.hasEverJoined === undefined) robot.hasEverJoined = false;
  if (robot.yellowWindowSeconds === undefined) robot.yellowWindowSeconds = 0;
  if (robot.screenBlockSeconds === undefined) robot.screenBlockSeconds = 0;
  if (robot.chassisCutSeconds === undefined) robot.chassisCutSeconds = 0;
  if (robot.sentryMinutesCollected === undefined) robot.sentryMinutesCollected = 0;
  if (robot.penaltyPercent === undefined) robot.penaltyPercent = 0;
  if (robot.penaltyOffenderId === undefined) robot.penaltyOffenderId = 0;
  if (robot.fireLockRemainingSeconds === undefined) robot.fireLockRemainingSeconds = 0;
  if (robot.fireLockTotalSeconds === undefined) robot.fireLockTotalSeconds = 0;
  if (robot.isMatchFireLocked === undefined) robot.isMatchFireLocked = false;
  if (robot.isHeatLocked === undefined) robot.isHeatLocked = false;
  if (robot.isLoggedOut === undefined) robot.isLoggedOut = false;
  if (robot.heatAtLock === undefined) robot.heatAtLock = 0;
  if (robot.lastAcceptedShot === undefined) robot.lastAcceptedShot = 0;
  if (robot.captureSeconds === undefined) robot.captureSeconds = 0;
  if (robot.captureHoldSeconds === undefined) robot.captureHoldSeconds = 0;
  if (robot.overpowerRemainingSeconds === undefined) robot.overpowerRemainingSeconds = 0;
  if (robot.customOverride === undefined) robot.customOverride = false;
  if (robot.chassisPowerLimitWatts === undefined) robot.chassisPowerLimitWatts = 0;
  // proto3_optional `customCoolingRate` intentionally remains `undefined` when absent.
}

function normalizeDecodedZoneState(zone: ZoneStateMsg): void {
  if (zone.id === undefined) zone.id = 0;
  if (zone.owner === undefined) zone.owner = 0;
  if (zone.red === undefined) zone.red = 0;
  if (zone.blue === undefined) zone.blue = 0;
  if (zone.redActive === undefined) zone.redActive = false;
  if (zone.blueActive === undefined) zone.blueActive = false;
}

function normalizeDecodedTerritory(t: TerritoryControlStateMsg): void {
  if (t.team === undefined) t.team = 0;
  if (t.territoryKind === undefined) t.territoryKind = 0;
  if (t.fullOwner === undefined) t.fullOwner = 0;
  if (t.temporaryOwner === undefined) t.temporaryOwner = 0;
  if (t.captureProgressSeconds === undefined) t.captureProgressSeconds = 0;
  if (t.fullControlProgressSeconds === undefined) t.fullControlProgressSeconds = 0;
  if (t.redActive === undefined) t.redActive = false;
  if (t.blueActive === undefined) t.blueActive = false;
  if (t.highGroundHolder === undefined) t.highGroundHolder = 0;
}

function normalizeDecodedRobotBuff(b: RobotBuffSnapshotMsg): void {
  if (b.robotId === undefined) b.robotId = 0;
  if (b.buffKind === undefined) b.buffKind = 0;
  if (b.value === undefined) b.value = 0;
  if (b.remainingSeconds === undefined) b.remainingSeconds = 0;
  if (b.sourceCode === undefined) b.sourceCode = 0;
  if (b.totalDurationSeconds === undefined) b.totalDurationSeconds = 0;
  if (b.sustainedActive === undefined) b.sustainedActive = false;
  if (b.outpostSide === undefined) b.outpostSide = 0;
}

function normalizeDecodedRuneSide(side: RuneSideTickMsg): void {
  if (side.stage === undefined) side.stage = 0;
  if (side.large === undefined) side.large = false;
  if (side.noTimeout === undefined) side.noTimeout = false;
  if (side.opportunities === undefined) side.opportunities = 0;
  if (side.completedLarge === undefined) side.completedLarge = 0;
  if (side.lit === undefined) side.lit = 0;
  if (side.locked === undefined) side.locked = 0;
  if (side.groups === undefined) side.groups = 0;
  if (side.remaining === undefined) side.remaining = 0;
  if (side.armTime === undefined) side.armTime = 0;
  if (side.blanking === undefined) side.blanking = 0;
  if (side.bonusExperience === undefined) side.bonusExperience = 0;
  if (side.average === undefined) side.average = 0;
  if (side.inStepMode === undefined) side.inStepMode = false;
  if (side.autoStepRemaining === undefined) side.autoStepRemaining = 0;
}

function normalizeDecodedPowerRune(rune: PowerRuneTickMsg): void {
  if (rune.angle === undefined) rune.angle = 0;
  if (rune.direction === undefined) rune.direction = 0;
  if (rune.time === undefined) rune.time = 0;
  if (rune.amplitude === undefined) rune.amplitude = 0;
  if (rune.frequency === undefined) rune.frequency = 0;
  if (rune.granted === undefined) rune.granted = 0;
  if (rune.practiceLarge === undefined) rune.practiceLarge = false;
  if (rune.stopped === undefined) rune.stopped = false;
  if (rune.red) normalizeDecodedRuneSide(rune.red);
  if (rune.blue) normalizeDecodedRuneSide(rune.blue);
}

function normalizeDecodedMatchTick(tick: MatchTickMsg): void {
  if (tick.stage === undefined) tick.stage = 0;
  if (tick.phaseRemainingSeconds === undefined) tick.phaseRemainingSeconds = 0;
  if (tick.redGold === undefined) tick.redGold = 0;
  if (tick.blueGold === undefined) tick.blueGold = 0;
  if (tick.redBaseHp === undefined) tick.redBaseHp = 0;
  if (tick.blueBaseHp === undefined) tick.blueBaseHp = 0;
  if (tick.redOutpostHp === undefined) tick.redOutpostHp = 0;
  if (tick.blueOutpostHp === undefined) tick.blueOutpostHp = 0;
  if (tick.winnerTeam === undefined) tick.winnerTeam = 0;
  if (tick.winReasonCode === undefined) tick.winReasonCode = 0;
  if (tick.elapsed === undefined) tick.elapsed = 0;
  if (tick.stoppedOutposts === undefined) tick.stoppedOutposts = 0;
  if (tick.redRebuilds === undefined) tick.redRebuilds = 0;
  if (tick.blueRebuilds === undefined) tick.blueRebuilds = 0;
  if (tick.openBaseMask === undefined) tick.openBaseMask = 0;
  if (tick.redOutpostOwner === undefined) tick.redOutpostOwner = 0;
  if (tick.blueOutpostOwner === undefined) tick.blueOutpostOwner = 0;
  if (tick.totalSeconds === undefined) tick.totalSeconds = 0;
  if (tick.pausedFromPhase === undefined) tick.pausedFromPhase = 0;
  if (tick.redScore === undefined) tick.redScore = 0;
  if (tick.blueScore === undefined) tick.blueScore = 0;
  if (tick.sequence === undefined) tick.sequence = 0;
  if (tick.eventSequence === undefined) tick.eventSequence = 0;
  if (tick.heatAccumulator === undefined) tick.heatAccumulator = 0;
  if (tick.lastEventSeverity === undefined) tick.lastEventSeverity = 0;
  if (tick.resetSequence === undefined) tick.resetSequence = 0;
  if (tick.redFortressSeconds === undefined) tick.redFortressSeconds = 0;
  if (tick.blueFortressSeconds === undefined) tick.blueFortressSeconds = 0;
  if (tick.serverUnixMs === undefined) tick.serverUnixMs = 0;
  if (tick.metaRevision === undefined) tick.metaRevision = 0;
  if (tick.redFortressSpent === undefined) tick.redFortressSpent = 0;
  if (tick.blueFortressSpent === undefined) tick.blueFortressSpent = 0;

  if (tick.red) normalizeDecodedTeamStats(tick.red);
  if (tick.blue) normalizeDecodedTeamStats(tick.blue);
  if (tick.zones) {
    for (const zone of tick.zones) normalizeDecodedZoneState(zone);
  }
  if (tick.territories) {
    for (const t of tick.territories) normalizeDecodedTerritory(t);
  }
  if (tick.robotBuffs) {
    for (const b of tick.robotBuffs) normalizeDecodedRobotBuff(b);
  }
  if (tick.rune) normalizeDecodedPowerRune(tick.rune);
  if (tick.robots) {
    // Proto3 omits empty repeated fields on the wire (`defaults: false`).
    // A wire-decoded MatchTick carrying `robots` is an authoritative snapshot whose empty
    // `robotBuffs` must explicitly clear stale Guest buffs.
    if (tick.robotBuffs === undefined) {
      tick.robotBuffs = [];
    }
    for (const robot of tick.robots) {
      normalizeDecodedRobotMatchStatus(robot);
    }
  }
}

function normalizeDecodedRoomMeta(meta: RoomMetaMsg): void {
  if (meta.hostPort === undefined) meta.hostPort = 0;
  if (meta.inArena === undefined) meta.inArena = false;
  if (meta.revision === undefined) meta.revision = 0;
  if (meta.allowLanJoin === undefined) meta.allowLanJoin = false;
  if (meta.allowWanJoin === undefined) meta.allowWanJoin = false;
  if (meta.hasPassword === undefined) meta.hasPassword = false;
  if (meta.networkMode === undefined) meta.networkMode = 0;
  if (meta.acceptsNewConnections === undefined) meta.acceptsNewConnections = false;
  if (meta.broadcastInLobby === undefined) meta.broadcastInLobby = false;
  if (meta.bgmEpochUnixMs === undefined) meta.bgmEpochUnixMs = 0;
  if (meta.rules) {
    normalizeDecodedLobbyRules(meta.rules);
  }
  if (meta.members) {
    for (const m of meta.members) {
      if (m.natType !== undefined && !isNatType(m.natType)) delete m.natType;
      if (m.role === undefined) m.role = 0;
      if (m.robotId === undefined) m.robotId = 0;
      if (m.isReady === undefined) m.isReady = false;
      if (m.isOwner === undefined) m.isOwner = false;
      if (m.joinSeq === undefined) m.joinSeq = 0;
      if (m.isAdmin === undefined) m.isAdmin = false;
      if (m.processId === undefined) m.processId = 0;
      if (m.isOnline === undefined) m.isOnline = false;
    }
  }
}

/**
 * Normalizes decoded `bytes` fields to plain `Uint8Array`, backfills Proto3 zero/false defaults
 * stripped on the wire (`defaults: false`), and bridges `rfidMask_1`/`rfidMask_2`
 * to canonical camelCase `rfidMask1`/`rfidMask2` across Node and Browser runtimes.
 */
function normalizeDecodedEnvelope(env: DecodedNetEnvelope, depth = 0): void {
  const toPlainU8 = (v: Uint8Array | undefined): Uint8Array | undefined => {
    if (!v) return v;
    return v.constructor === Uint8Array
      ? v
      : new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
  };

  if (env.helloReq?.natType !== undefined && !isNatType(env.helloReq.natType)) delete env.helloReq.natType;
  if (env.memberNetworkUpdate && !isNatType(env.memberNetworkUpdate.natType)) delete env.memberNetworkUpdate;
  if (env.helloResp) {
    if (env.helloResp.accepted === undefined) env.helloResp.accepted = false;
    if (env.helloResp.rejectCode === undefined) env.helloResp.rejectCode = 0;
  }
  if (env.joinRejected) {
    if (env.joinRejected.code === undefined) env.joinRejected.code = 0;
  }
  if (env.seatRejected) {
    if (env.seatRejected.robotId === undefined) env.seatRejected.robotId = 0;
    if (env.seatRejected.code === undefined) env.seatRejected.code = 0;
  }
  if (env.membershipEnded) {
    if (env.membershipEnded.code === undefined) env.membershipEnded.code = 0;
  }
  if (env.roomCommand) {
    if (env.roomCommand.kind === undefined) env.roomCommand.kind = 0;
    if (env.roomCommand.value === undefined) env.roomCommand.value = 0;
    if (env.roomCommand.flag === undefined) env.roomCommand.flag = false;
  }
  if (env.roomMeta) {
    normalizeDecodedRoomMeta(env.roomMeta);
  }
  if (env.updateConfig?.passwordRotation?.exchangeKey) {
    env.updateConfig.passwordRotation.exchangeKey = toPlainU8(env.updateConfig.passwordRotation.exchangeKey);
  }
  if (env.updateConfig?.rules) {
    normalizeDecodedLobbyRules(env.updateConfig.rules);
  }
  if (env.probeResult) {
    if (env.probeResult.memberCount === undefined) env.probeResult.memberCount = 0;
    if (env.probeResult.hasPassword === undefined) env.probeResult.hasPassword = false;
  }
  if (env.clientFrame?.packedRobot) {
    env.clientFrame.packedRobot = toPlainU8(env.clientFrame.packedRobot);
  }
  if (env.worldFrame?.packedRobots) {
    env.worldFrame.packedRobots = toPlainU8(env.worldFrame.packedRobots);
  }
  if (env.tickPart?.data) {
    env.tickPart.data = toPlainU8(env.tickPart.data);
  }
  if (env.floorAmmoHeatmap?.cells) {
    env.floorAmmoHeatmap.cells = toPlainU8(env.floorAmmoHeatmap.cells);
  }
  if (env.matchTick) {
    normalizeDecodedMatchTick(env.matchTick);
  }
  if (env.reliableBatch?.envelopes) {
    if (depth >= MAX_RELIABLE_BATCH_DEPTH) {
      throw new ProtoCodecError(
        `ReliableEnvelopeBatch exceeds maximum nesting depth (${MAX_RELIABLE_BATCH_DEPTH})`
      );
    }
    for (const nested of env.reliableBatch.envelopes) {
      normalizeDecodedEnvelope(nested as DecodedNetEnvelope, depth + 1);
    }
  }
}

export function getProtoRoot(): protobuf.Root {
  if (!cachedProtoRoot) {
    cachedProtoRoot = protobuf.Root.fromJSON(protoDescriptor as protobuf.INamespace);
  }
  return cachedProtoRoot;
}

// ============================================================================
// Native 0.13.0 22-Byte Packed Robot Pose Codec (SimMaster.Net.PackedRobotPoseCodec)
// ============================================================================

/** Exact byte length of one packed robot pose in `ClientFrame.packedRobot` / `WorldFrame.packedRobots`. */
export const PACKED_ROBOT_POSE_BYTES = 22;

/**
 * Unsigned millimeter position bias matching `SimMaster.Net.CombatWire.Bias = (32, 32, 8)` meters.
 * Allows centered negative arena coordinates (e.g. X in [-14, 14], Y in [-7.5, 7.5], Z >= -8)
 * to encode cleanly into uint16 millimeters `[0..65.535 m]`.
 */
export const COMBAT_WIRE_BIAS = Object.freeze({ x: 32, y: 32, z: 8 });

const INV_SQRT2 = Math.SQRT1_2;

export interface PackedRobotPose {
  robotId: number;
  flags: number;
  /** World chassis position in MuJoCo right-handed Z-up meters */
  position: { x: number; y: number; z: number };
  /** Unit orientation quaternion `(x, y, z, w)` */
  orientation: { x: number; y: number; z: number; w: number };
  /** Linear velocity in Z-up meters/second */
  linearVelocity: { x: number; y: number; z: number };
  /** Yaw angular velocity around Z in rad/s */
  angularVelocityZ: number;
}

export interface PackedPoseCodecOptions {
  /**
   * When `true` (default), adds/subtracts `COMBAT_WIRE_BIAS` (`32, 32, 8` m)
   * matching `SimMaster.Shell.Simulation.ArenaNetwork` wire convention.
   * Pass `false` for raw unsigned-mm positions.
   */
  applyBias?: boolean;
  /** Maximum packed robot poses permitted by `decodePackedRobotPoseList` (default `MAX_PACKED_ROBOTS = 64`). */
  maxPoses?: number;
}

function clampInt(value: number, min: number, max: number, nanFallback = 0): number {
  if (Number.isNaN(value)) return nanFallback;
  if (value === Number.POSITIVE_INFINITY) return max;
  if (value === Number.NEGATIVE_INFINITY) return min;
  const rounded = Math.round(value);
  return rounded < min ? min : rounded > max ? max : rounded;
}

function normalizeQuat(q: { x: number; y: number; z: number; w: number } | undefined): [number, number, number, number] {
  if (!q) return [0, 0, 0, 1];
  const x = Number.isFinite(q.x) ? q.x : 0;
  const y = Number.isFinite(q.y) ? q.y : 0;
  const z = Number.isFinite(q.z) ? q.z : 0;
  const w = Number.isFinite(q.w) ? q.w : 1;
  const len = Math.hypot(x, y, z, w);
  if (!Number.isFinite(len) || len < 1e-9) return [0, 0, 0, 1];
  return [x / len, y / len, z / len, w / len];
}

/**
 * Encodes one robot pose into the exact 22-byte little-endian `PackedRobotPoseCodec` wire format.
 */
export function encodePackedRobotPose(
  pose: PackedRobotPose,
  options: PackedPoseCodecOptions = {}
): Uint8Array {
  const applyBias = options.applyBias ?? true;
  const out = new Uint8Array(PACKED_ROBOT_POSE_BYTES);
  const view = new DataView(out.buffer);

  const safeId = Number.isFinite(pose.robotId) ? pose.robotId : 0;
  out[0] = safeId & 0xff;

  const components = normalizeQuat(pose.orientation);
  let largestIndex = 0;
  for (let i = 1; i < 4; i++) {
    if (Math.abs(components[i]) > Math.abs(components[largestIndex])) {
      largestIndex = i;
    }
  }
  if (components[largestIndex] < 0) {
    for (let i = 0; i < 4; i++) components[i] = -components[i];
  }

  const flags = ((pose.flags ?? 0) & 0xcf) | ((largestIndex & 0x03) << 4);
  out[1] = flags;

  const bx = applyBias ? COMBAT_WIRE_BIAS.x : 0;
  const by = applyBias ? COMBAT_WIRE_BIAS.y : 0;
  const bz = applyBias ? COMBAT_WIRE_BIAS.z : 0;

  const px = pose.position?.x ?? 0;
  const py = pose.position?.y ?? 0;
  const pz = pose.position?.z ?? 0;
  view.setUint16(2, clampInt((px + bx) * 1000, 0, 65535, Math.round(bx * 1000)), true);
  view.setUint16(4, clampInt((py + by) * 1000, 0, 65535, Math.round(by * 1000)), true);
  view.setUint16(6, clampInt((pz + bz) * 1000, 0, 65535, Math.round(bz * 1000)), true);

  let dest = 0;
  for (let i = 0; i < 4; i++) {
    if (i === largestIndex) continue;
    const quantized = clampInt((components[i] / INV_SQRT2) * 32767, -32768, 32767, 0);
    view.setInt16(8 + dest * 2, quantized, true);
    dest++;
  }

  const vx = pose.linearVelocity?.x ?? 0;
  const vy = pose.linearVelocity?.y ?? 0;
  const vz = pose.linearVelocity?.z ?? 0;
  const wz = pose.angularVelocityZ ?? 0;
  view.setInt16(14, clampInt((vx / 32.767) * 32767, -32768, 32767, 0), true);
  view.setInt16(16, clampInt((vy / 32.767) * 32767, -32768, 32767, 0), true);
  view.setInt16(18, clampInt((vz / 32.767) * 32767, -32768, 32767, 0), true);
  view.setInt16(20, clampInt((wz / 32.767) * 32767, -32768, 32767, 0), true);

  return out;
}

/**
 * Decodes one 22-byte `PackedRobotPose` slice starting at `offset`.
 */
export function decodePackedRobotPose(
  data: Uint8Array,
  offset = 0,
  options: PackedPoseCodecOptions = {}
): PackedRobotPose {
  if (!Number.isSafeInteger(offset) || offset < 0 || data.byteLength - offset < PACKED_ROBOT_POSE_BYTES) {
    throw new ProtoCodecError(
      `Packed robot pose requires ${PACKED_ROBOT_POSE_BYTES} bytes (got ${
        Number.isFinite(offset) ? Math.max(0, data.byteLength - offset) : 0
      })`
    );
  }
  const applyBias = options.applyBias ?? true;
  const view = new DataView(data.buffer, data.byteOffset + offset, PACKED_ROBOT_POSE_BYTES);

  const robotId = view.getUint8(0);
  const flags = view.getUint8(1);
  const largestIndex = (flags >> 4) & 0x03;

  const components: [number, number, number, number] = [0, 0, 0, 0];
  let sumSq = 0;
  let src = 0;
  for (let i = 0; i < 4; i++) {
    if (i === largestIndex) continue;
    const v = (view.getInt16(8 + src * 2, true) / 32767) * INV_SQRT2;
    components[i] = v;
    sumSq += v * v;
    src++;
  }
  components[largestIndex] = Math.sqrt(Math.max(0, 1 - sumSq));
  const [qx, qy, qz, qw] = normalizeQuat({
    x: components[0],
    y: components[1],
    z: components[2],
    w: components[3],
  });

  const bx = applyBias ? COMBAT_WIRE_BIAS.x : 0;
  const by = applyBias ? COMBAT_WIRE_BIAS.y : 0;
  const bz = applyBias ? COMBAT_WIRE_BIAS.z : 0;

  return {
    robotId,
    flags,
    position: {
      x: view.getUint16(2, true) / 1000 - bx,
      y: view.getUint16(4, true) / 1000 - by,
      z: view.getUint16(6, true) / 1000 - bz,
    },
    orientation: { x: qx, y: qy, z: qz, w: qw },
    linearVelocity: {
      x: view.getInt16(14, true) / 1000,
      y: view.getInt16(16, true) / 1000,
      z: view.getInt16(18, true) / 1000,
    },
    angularVelocityZ: view.getInt16(20, true) / 1000,
  };
}

/**
 * Encodes a list of robot poses tightly concatenated (`22 * N` bytes) for `WorldFrame.packedRobots`.
 */
export function encodePackedRobotPoseList(
  poses: readonly PackedRobotPose[],
  options: PackedPoseCodecOptions = {}
): Uint8Array {
  const out = new Uint8Array(poses.length * PACKED_ROBOT_POSE_BYTES);
  for (let i = 0; i < poses.length; i++) {
    out.set(encodePackedRobotPose(poses[i], options), i * PACKED_ROBOT_POSE_BYTES);
  }
  return out;
}

/**
 * Decodes all tightly-packed 22-byte robot poses from `WorldFrame.packedRobots`.
 */
export function decodePackedRobotPoseList(
  packedRobots: Uint8Array | undefined,
  options: PackedPoseCodecOptions = {}
): PackedRobotPose[] {
  if (!packedRobots || packedRobots.byteLength < PACKED_ROBOT_POSE_BYTES) {
    return [];
  }
  const maxPoses = options.maxPoses ?? MAX_PACKED_ROBOTS;
  const count = Math.floor(packedRobots.byteLength / PACKED_ROBOT_POSE_BYTES);
  if (count > maxPoses) {
    throw new ProtoCodecError(
      `Packed robot pose list exceeds maximum allowed count (${count} > ${maxPoses})`
    );
  }
  const result: PackedRobotPose[] = [];
  for (let i = 0; i < count; i++) {
    result.push(decodePackedRobotPose(packedRobots, i * PACKED_ROBOT_POSE_BYTES, options));
  }
  return result;
}
