import protobuf from 'protobufjs';
import type { DataChannelIndex } from '@/contracts';
import protoDescriptor from '@/contracts/proto-descriptor.json';

/**
 * Single authoritative application version enforced during room handshake.
 * Matches `proto/common.proto` and `proto/README.md`.
 */
export const APP_VERSION = '0.13.0';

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
} as const;
export type MembershipEndCodeValue = (typeof MembershipEndCode)[keyof typeof MembershipEndCode];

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
}

export interface HelloRespMsg {
  accepted?: boolean;
  serverAppVersion?: string;
  rejectCode?: number;
  assignedPeerId?: string;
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
  allowReturnToSpawn?: boolean;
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
  renodeMips?: number;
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
  roomPassword?: string;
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
  roomPassword?: string;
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

export interface UpdateConfigMsg {
  mapId?: number;
  rules?: LobbyRulesStateMsg;
  simConfig?: SimulationConfigStateMsg;
  roomName?: string;
  roomPassword?: string;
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

export interface RobotMatchStatusMsg {
  robotId?: number;
  hp?: number;
  maxHp?: number;
  heatLimit?: number;
  ammoRemaining?: number;
  level?: number;
  rfidMask1?: number;
  rfidMask2?: number;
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
  measuredDischarge?: boolean;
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
}

export interface RestingShotMsg {
  shooterId?: number;
  shotId?: number;
  position?: Vec3Proto;
  firedAtMs?: number;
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
// Root Initialization & Encode/Decode API
// ============================================================================

const protoRoot = protobuf.Root.fromJSON(protoDescriptor as protobuf.INamespace);
const NetEnvelopeType = protoRoot.lookupType('simmaster.NetEnvelope');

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

export function validateAppVersion(version: string | undefined | null): boolean {
  return typeof version === 'string' && version === APP_VERSION;
}

export function validateHelloReq(req: HelloReqMsg | undefined): {
  ok: boolean;
  rejectCode: HelloRejectCodeValue;
  reason?: string;
} {
  if (!req) {
    return { ok: false, rejectCode: HelloRejectCode.APP_VERSION_MISMATCH, reason: 'MISSING_HELLO_REQ' };
  }
  if (!validateAppVersion(req.appVersion)) {
    return {
      ok: false,
      rejectCode: HelloRejectCode.APP_VERSION_MISMATCH,
      reason: `Expected version ${APP_VERSION}, received ${req.appVersion ?? ''}`,
    };
  }
  return { ok: true, rejectCode: HelloRejectCode.NONE };
}

export function validateHelloResp(resp: HelloRespMsg | undefined): {
  ok: boolean;
  reason?: string;
} {
  if (!resp) {
    return { ok: false, reason: 'MISSING_HELLO_RESP' };
  }
  if (!validateAppVersion(resp.serverAppVersion)) {
    return {
      ok: false,
      reason: `Host version mismatch: expected ${APP_VERSION}, got ${resp.serverAppVersion ?? ''}`,
    };
  }
  if (!resp.accepted) {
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

  const verifyErr = NetEnvelopeType.verify(normalized);
  if (verifyErr) {
    throw new ProtoCodecError(`Invalid NetEnvelope payload: ${verifyErr}`);
  }

  const msg = NetEnvelopeType.create(normalized);
  const encoded = NetEnvelopeType.encode(msg).finish();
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
  try {
    const decoded = NetEnvelopeType.decode(view);
    const obj = NetEnvelopeType.toObject(decoded, DECODE_TO_OBJECT_OPTIONS) as DecodedNetEnvelope;
    normalizeDecodedBytes(obj);
    return obj;
  } catch (err) {
    throw new ProtoCodecError(
      `Failed to decode NetEnvelope: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Ensures `bytes` fields are plain `Uint8Array` instances across Node (`Buffer`) and Browser runtimes.
 */
function normalizeDecodedBytes(env: DecodedNetEnvelope): void {
  const toPlainU8 = (v: Uint8Array | undefined): Uint8Array | undefined => {
    if (!v) return v;
    return v.constructor === Uint8Array
      ? v
      : new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
  };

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
  if (env.reliableBatch?.envelopes) {
    for (const nested of env.reliableBatch.envelopes) {
      normalizeDecodedBytes(nested as DecodedNetEnvelope);
    }
  }
}

export function getProtoRoot(): protobuf.Root {
  return protoRoot;
}
