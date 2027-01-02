import { isNatType } from '@/contracts/NatTypes';
import protobuf from 'protobufjs';
import type { DataChannelIndex } from '@/contracts';
import type { ParticipantNotice } from './multiplayer/ParticipantPresence';
import protoDescriptor from '@/contracts/proto-descriptor.json';
import { MAX_ENVELOPE_BYTES, ProtoCodecError, ProtoVersionMismatchError, validateAppVersion } from './wire/protocol';
import { normalizeDecodedMatchTick } from './wire/matchDefaults';
import type { MatchTickMsg } from './wire/matchMessages';
import type {
  JoinMsg, JoinRejectedMsg, LobbyRulesStateMsg, MembershipEndedMsg, RoomCommandMsg,
  RoomMetaMsg, SeatRejectedMsg, UpdateConfigMsg, WelcomeMsg,
} from './wire/roomMessages';
import type {
  ClientFrameMsg, FireShotMsg, HitReportMsg, PlayerActionReqMsg, PropOverrideCommandMsg,
  RefereeCommandMsg, RestingShotsMsg, SightStateMsg, WorldFrameMsg,
} from './wire/gameplayMessages';

export * from './wire/protocol';
export * from './wire/roomMessages';
export * from './wire/matchMessages';
export * from './wire/gameplayMessages';
export * from './wire/packedRobotPose';

export interface NetEnvelopePayload {
  join?: JoinMsg;
  welcome?: WelcomeMsg;
  presence?: ParticipantNotice;
  roomMeta?: RoomMetaMsg;
  matchTick?: MatchTickMsg;
  sightState?: SightStateMsg;
  clientFrame?: ClientFrameMsg;
  worldFrame?: WorldFrameMsg;
  hitReport?: HitReportMsg;
  playerAction?: PlayerActionReqMsg;
  refereeCmd?: RefereeCommandMsg;
  fireShot?: FireShotMsg;
  propOverride?: PropOverrideCommandMsg;
  joinRejected?: JoinRejectedMsg;
  roomCommand?: RoomCommandMsg;
  seatRejected?: SeatRejectedMsg;
  updateConfig?: UpdateConfigMsg;
  membershipEnded?: MembershipEndedMsg;
  restingShots?: RestingShotsMsg;
}

export type NetEnvelopePayloadKind = keyof NetEnvelopePayload;

export interface DecodedNetEnvelope extends NetEnvelopePayload {
  payload?: NetEnvelopePayloadKind;
}

let cachedProtoRoot: protobuf.Root | null = null;
let cachedNetEnvelopeType: protobuf.Type | null = null;

export function getProtoRoot(): protobuf.Root {
  if (!cachedProtoRoot) {
    cachedProtoRoot = protobuf.Root.fromJSON(protoDescriptor as protobuf.INamespace);
  }
  return cachedProtoRoot;
}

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

export function getChannelForEnvelope(payloadKind: NetEnvelopePayloadKind | undefined): DataChannelIndex {
  switch (payloadKind) {
    case 'clientFrame':
    case 'worldFrame':
      return 0;
    case 'matchTick':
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

// MatchTick decoders restore scalar defaults. Preserve optional presence and round/arena metadata.
const KEEP_TICK_ZERO = new Set([
  'firstDamage', 'firstShot', 'dartWindowSeconds', 'minimumBaseHp', 'customCoolingRate', 'outpostStoppedAt',
  'format', 'currentRound', 'totalRounds',
]);

/**
 * Prepares a payload clone for protobufjs `verify`/`create`:
 * - Strips synthetic `_fieldName` proto3-optional oneof discriminator properties left by `decodeEnvelope`.
 * - Bridges `rfidMask1`/`rfidMask2` onto protobufjs descriptor names `rfidMask_1`/`rfidMask_2`.
 */
function sanitizePayloadForEncode(value: unknown, inTick = false): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Uint8Array) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizePayloadForEncode(item, inTick));
  }

  const src = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(src)) {
    if (val === undefined) continue;
    // Skip protobufjs oneof wrapper / proto3_optional synthetic fields (`_fieldName` or `payload`)
    if (key === 'payload' || key.startsWith('_')) continue;
    if (inTick && (val === 0 || val === false) && !KEEP_TICK_ZERO.has(key)) continue;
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
    out[key] = sanitizePayloadForEncode(val, inTick || key === 'matchTick');
  }
  return out;
}

/**
 * Encodes a strongly-typed `simmaster.NetEnvelope` payload to Proto3 wire bytes.
 */
export function encodeEnvelope(payload: NetEnvelopePayload): Uint8Array {
  if (payload.join && !validateAppVersion(payload.join.appVersion)) {
    throw new ProtoVersionMismatchError(payload.join.appVersion);
  }
  const netEnvelopeType = getNetEnvelopeType();
  const wirePayload = sanitizePayloadForEncode(payload) as Record<string, unknown>;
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

function normalizeDecodedLobbyRules(rules: LobbyRulesStateMsg): void {
  if (rules.allowExtraCameras === undefined) rules.allowExtraCameras = false;
  if (rules.allowManualSentryControl === undefined) rules.allowManualSentryControl = false;
  if (rules.allowDirectControl === undefined) rules.allowDirectControl = false;
  if (rules.allowRobotUpright === undefined) rules.allowRobotUpright = false;
  if (rules.allowDebugMode === undefined) rules.allowDebugMode = false;
  if (rules.minimapVisibility === undefined) rules.minimapVisibility = 0;
  if (rules.allowOverheadHealthBars === undefined) rules.allowOverheadHealthBars = false;
  if (rules.showEnemyInfo === undefined) rules.showEnemyInfo = false;
  if (rules.allowReturnToSpawn === undefined) rules.allowReturnToSpawn = false;
}

function normalizeDecodedRoomMeta(meta: RoomMetaMsg): void {
  if (meta.revision === undefined) meta.revision = 0;
  if (meta.hasPassword === undefined) meta.hasPassword = false;
  if (meta.acceptsNewConnections === undefined) meta.acceptsNewConnections = false;
  if (meta.broadcastInLobby === undefined) meta.broadcastInLobby = false;
  if (meta.bgmEpochUnixMs === undefined) meta.bgmEpochUnixMs = 0;
  if (meta.rules) {
    normalizeDecodedLobbyRules(meta.rules);
  }
  if (meta.members) {
    for (const m of meta.members) {
      if (!isNatType(m.natType)) m.natType = 'unknown';
      if (m.role === undefined) m.role = 0;
      if (m.robotId === undefined) m.robotId = 0;
      if (m.isReady === undefined) m.isReady = false;
      if (m.joinSeq === undefined) m.joinSeq = 0;
      if (m.isAdmin === undefined) m.isAdmin = false;
      if (m.isOnline === undefined) m.isOnline = false;
    }
  }
}

/**
 * Normalizes decoded `bytes` fields to plain `Uint8Array`, backfills Proto3 zero/false defaults
 * stripped on the wire (`defaults: false`), and bridges `rfidMask_1`/`rfidMask_2`
 * to canonical camelCase `rfidMask1`/`rfidMask2` across Node and Browser runtimes.
 */
function normalizeDecodedEnvelope(env: DecodedNetEnvelope): void {
  const toPlainU8 = (v: Uint8Array | undefined): Uint8Array | undefined => {
    if (!v) return v;
    return v.constructor === Uint8Array
      ? v
      : new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
  };

  if (env.welcome?.roomMeta) normalizeDecodedRoomMeta(env.welcome.roomMeta);
  if (env.welcome?.matchTick) normalizeDecodedMatchTick(env.welcome.matchTick);
  if (env.join) env.join.pwdHash ??= '';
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
  if (env.updateConfig?.rules) {
    normalizeDecodedLobbyRules(env.updateConfig.rules);
  }
  if (env.clientFrame?.packedRobot) {
    env.clientFrame.packedRobot = toPlainU8(env.clientFrame.packedRobot);
  }
  if (env.clientFrame?.packedJoints) {
    env.clientFrame.packedJoints = toPlainU8(env.clientFrame.packedJoints);
  }
  if (env.worldFrame?.packedRobots) {
    env.worldFrame.packedRobots = toPlainU8(env.worldFrame.packedRobots);
  }
  if (env.worldFrame?.joints) {
    for (const jf of env.worldFrame.joints) {
      if (jf?.packedAngles) {
        jf.packedAngles = toPlainU8(jf.packedAngles);
      }
    }
  }
  if (env.matchTick) {
    normalizeDecodedMatchTick(env.matchTick);
  }
}
