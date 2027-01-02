import { isNatType } from '@/contracts/NatTypes';
import protobuf from 'protobufjs';
import type { DataChannelIndex } from '@/contracts';
import protoDescriptor from '@/contracts/proto-descriptor.json';
import { MAX_ENVELOPE_BYTES, ProtoCodecError, ProtoVersionMismatchError, validateAppVersion } from './wire/protocol';
import type { MatchTickMsg } from './wire/matchMessages';
import type {
  JoinMsg, JoinRejectedMsg, MembershipEndedMsg, ParticipantNoticeMsg, RoomCommandMsg,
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
  presence?: ParticipantNoticeMsg;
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

type ScalarKind =
  | 'uint32' | 'int32' | 'sint32' | 'int64' | 'uint64'
  | 'float' | 'double' | 'bool' | 'string' | 'bytes' | 'enum';

interface FieldPlan {
  name: string;
  id: number;
  kind: ScalarKind | 'message';
  tag: number;
  packedTag: number;
  repeated: boolean;
  packed: boolean;
  map: boolean;
  mapKeyKind?: ScalarKind;
  mapValKind?: ScalarKind;
  keepZero: boolean;
  defaultScalar?: 0 | false;
  subPlan?: TypePlan;
}

interface TypePlan {
  fullName: string;
  fields: FieldPlan[];
}

// Partial MatchTick fixtures omit arena/round metadata; keep explicit zero on wire and do not backfill on decode.
const MATCH_TICK_EXPLICIT_PRESENCE = new Set(['format', 'currentRound', 'totalRounds']);

const WIRE_TYPE: Record<ScalarKind | 'message', number> = {
  uint32: 0, int32: 0, sint32: 0, int64: 0, uint64: 0, bool: 0, enum: 0,
  double: 1,
  string: 2, bytes: 2, message: 2,
  float: 5,
};

let cachedProtoRoot: protobuf.Root | null = null;
let cachedNetEnvelopeType: protobuf.Type | null = null;
let cachedEnvelopePlan: TypePlan | null = null;
const typePlanCache = new Map<protobuf.Type, TypePlan>();

export function getProtoRoot(): protobuf.Root {
  if (!cachedProtoRoot) {
    cachedProtoRoot = protobuf.Root.fromJSON(protoDescriptor as protobuf.INamespace);
    cachedProtoRoot.resolveAll();
  }
  return cachedProtoRoot;
}

function getNetEnvelopeType(): protobuf.Type {
  if (!cachedNetEnvelopeType) {
    cachedNetEnvelopeType = getProtoRoot().lookupType('simmaster.NetEnvelope');
  }
  return cachedNetEnvelopeType;
}

function resolveScalarKind(typeName: string, resolved: protobuf.ReflectionObject | null): ScalarKind | 'message' {
  if (resolved instanceof protobuf.Enum) return 'enum';
  if (resolved instanceof protobuf.Type) return 'message';
  return typeName as ScalarKind;
}

function compileTypePlan(type: protobuf.Type): TypePlan {
  const existing = typePlanCache.get(type);
  if (existing) return existing;

  const plan: TypePlan = { fullName: type.name, fields: [] };
  typePlanCache.set(type, plan);

  for (const field of type.fieldsArray) {
    field.resolve();
    const isMap = Boolean(field.map);
    const kind = isMap ? 'message' : resolveScalarKind(field.type, field.resolvedType);
    const wireType = WIRE_TYPE[kind];
    const isOptional = Boolean(field.options?.proto3_optional || (field.partOf && !field.options?.proto3_optional));
    const isMatchTickSpecial = type.name === 'MatchTick' && MATCH_TICK_EXPLICIT_PRESENCE.has(field.name);
    const keepZero = isOptional || isMatchTickSpecial;
    const packed = field.repeated && !isMap && kind !== 'message' && kind !== 'string' && kind !== 'bytes';

    let defaultScalar: 0 | false | undefined;
    if (!field.repeated && !isMap && !keepZero && kind !== 'message' && kind !== 'string' && kind !== 'bytes') {
      defaultScalar = kind === 'bool' ? false : 0;
    }

    const entry: FieldPlan = {
      name: field.name,
      id: field.id,
      kind,
      tag: (field.id << 3) | wireType,
      packedTag: (field.id << 3) | 2,
      repeated: field.repeated,
      packed,
      map: isMap,
      keepZero,
      defaultScalar,
    };

    if (isMap) {
      const mapField = field as unknown as protobuf.MapField;
      entry.mapKeyKind = mapField.keyType as ScalarKind;
      entry.mapValKind = resolveScalarKind(mapField.type, mapField.resolvedType) as ScalarKind;
    } else if (kind === 'message' && field.resolvedType instanceof protobuf.Type) {
      entry.subPlan = compileTypePlan(field.resolvedType);
    }

    plan.fields.push(entry);
  }
  plan.fields.sort((a, b) => a.id - b.id);
  return plan;
}

function getEnvelopePlan(): TypePlan {
  if (!cachedEnvelopePlan) {
    cachedEnvelopePlan = compileTypePlan(getNetEnvelopeType());
  }
  return cachedEnvelopePlan;
}

function writeScalar(writer: protobuf.Writer, kind: ScalarKind, value: unknown): void {
  switch (kind) {
    case 'uint32': writer.uint32(value as number); break;
    case 'int32':
    case 'enum': writer.int32(value as number); break;
    case 'sint32': writer.sint32(value as number); break;
    case 'int64': writer.int64(value as number); break;
    case 'uint64': writer.uint64(value as number); break;
    case 'float': writer.float(value as number); break;
    case 'double': writer.double(value as number); break;
    case 'bool': writer.bool(Boolean(value)); break;
    case 'string': writer.string(value as string); break;
    case 'bytes': writer.bytes(value as Uint8Array); break;
  }
}

function isZeroDefault(kind: ScalarKind, value: unknown): boolean {
  if (kind === 'bool') return value === false;
  if (kind === 'string') return value === '';
  if (kind === 'bytes') return (value as Uint8Array).byteLength === 0;
  return value === 0;
}

function writeMessage(plan: TypePlan, obj: Record<string, unknown>, writer: protobuf.Writer): void {
  const fields = plan.fields;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const val = obj[f.name];
    if (val === undefined || val === null) continue;

    if (f.map) {
      const rec = val as Record<string, unknown>;
      const keyKind = f.mapKeyKind!;
      const valKind = f.mapValKind!;
      const keyTag = (1 << 3) | WIRE_TYPE[keyKind];
      const valTag = (2 << 3) | WIRE_TYPE[valKind];
      const keys = Object.keys(rec);
      for (let k = 0; k < keys.length; k++) {
        const rawKey = keys[k];
        const v = rec[rawKey];
        if (v === undefined || v === null) continue;
        writer.uint32(f.tag).fork();
        const keyVal = keyKind === 'string' ? rawKey : Number(rawKey);
        if (!isZeroDefault(keyKind, keyVal)) {
          writer.uint32(keyTag);
          writeScalar(writer, keyKind, keyVal);
        }
        if (!isZeroDefault(valKind, v)) {
          writer.uint32(valTag);
          writeScalar(writer, valKind, v);
        }
        writer.ldelim();
      }
      continue;
    }

    if (f.repeated) {
      const arr = val as unknown[];
      const len = arr.length;
      if (len === 0) continue;
      if (f.packed) {
        writer.uint32(f.packedTag).fork();
        const kind = f.kind as ScalarKind;
        for (let j = 0; j < len; j++) writeScalar(writer, kind, arr[j]);
        writer.ldelim();
      } else if (f.kind === 'message') {
        const sub = f.subPlan!;
        for (let j = 0; j < len; j++) {
          const item = arr[j];
          if (item !== undefined && item !== null) {
            writer.uint32(f.tag).fork();
            writeMessage(sub, item as Record<string, unknown>, writer);
            writer.ldelim();
          }
        }
      } else {
        const kind = f.kind as ScalarKind;
        for (let j = 0; j < len; j++) {
          writer.uint32(f.tag);
          writeScalar(writer, kind, arr[j]);
        }
      }
      continue;
    }

    if (f.kind === 'message') {
      writer.uint32(f.tag).fork();
      writeMessage(f.subPlan!, val as Record<string, unknown>, writer);
      writer.ldelim();
      continue;
    }

    if (!f.keepZero && isZeroDefault(f.kind, val)) continue;
    writer.uint32(f.tag);
    writeScalar(writer, f.kind, val);
  }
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

/**
 * Encodes a strongly-typed `simmaster.NetEnvelope` payload directly to Proto3 wire bytes
 * without recursive deep cloning, production schema reflection `verify()`, or redundant `.slice()`.
 * Non-optional Proto3 zero/false/empty defaults are omitted uniformly across all message types.
 */
export function encodeEnvelope(payload: NetEnvelopePayload): Uint8Array {
  if (payload.join && !validateAppVersion(payload.join.appVersion)) {
    throw new ProtoVersionMismatchError(payload.join.appVersion);
  }
  const writer = new protobuf.Writer();
  writeMessage(getEnvelopePlan(), payload as Record<string, unknown>, writer);
  return writer.finish();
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
      `NetEnvelope buffer exceeds maximum allowed size (${view.byteLength} > ${MAX_ENVELOPE_BYTES} bytes)`,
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
      `Failed to decode NetEnvelope: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/** Descriptor-driven Proto3 scalar default backfill for decoded messages (`defaults: false`). */
function fillMessageDefaults(plan: TypePlan, obj: Record<string, unknown>): void {
  const fields = plan.fields;
  for (let i = 0; i < fields.length; i++) {
    const f = fields[i];
    const val = obj[f.name];
    if (val === undefined) {
      if (f.defaultScalar !== undefined) obj[f.name] = f.defaultScalar;
      continue;
    }
    if (f.kind === 'message' && f.subPlan && !f.map) {
      if (f.repeated) {
        const arr = val as Array<Record<string, unknown>>;
        for (let j = 0; j < arr.length; j++) {
          if (arr[j]) fillMessageDefaults(f.subPlan, arr[j]);
        }
      } else {
        fillMessageDefaults(f.subPlan, val as Record<string, unknown>);
      }
    }
  }
}

const subPlanByEnvelopeField = new Map<string, TypePlan>();
function getEnvelopeSubPlan(fieldName: string): TypePlan {
  let sub = subPlanByEnvelopeField.get(fieldName);
  if (!sub) {
    const field = getEnvelopePlan().fields.find((f) => f.name === fieldName);
    sub = field!.subPlan!;
    subPlanByEnvelopeField.set(fieldName, sub);
  }
  return sub;
}

function normalizeDecodedMatchTick(tick: MatchTickMsg): void {
  // Preserve explicit legacy `customOverride: true` without explicit mask before filling defaults.
  if (tick.robots) {
    for (const robot of tick.robots) {
      if (robot.customOverride && robot.customOverrideMask === undefined) {
        robot.customOverrideMask = 0x0f;
      }
    }
  }
  fillMessageDefaults(getEnvelopeSubPlan('matchTick'), tick as Record<string, unknown>);
  if (tick.red?.armor && tick.red.armor.hits === undefined) tick.red.armor.hits = [];
  if (tick.blue?.armor && tick.blue.armor.hits === undefined) tick.blue.armor.hits = [];
  // A wire-decoded MatchTick carrying `robots` is an authoritative snapshot whose empty
  // `robotBuffs` must explicitly clear stale Guest buffs.
  if (tick.robots && tick.robotBuffs === undefined) {
    tick.robotBuffs = [];
  }
}

function normalizeDecodedRoomMeta(meta: RoomMetaMsg): void {
  fillMessageDefaults(getEnvelopeSubPlan('roomMeta'), meta as Record<string, unknown>);
  if (meta.members) {
    for (const m of meta.members) {
      if (!isNatType(m.natType)) m.natType = 'unknown';
    }
  }
}

function toPlainU8(v: Uint8Array | undefined): Uint8Array | undefined {
  if (!v) return v;
  return v.constructor === Uint8Array
    ? v
    : new Uint8Array(v.buffer, v.byteOffset, v.byteLength).slice();
}

function normalizeDecodedEnvelope(env: DecodedNetEnvelope): void {
  if (env.welcome?.roomMeta) normalizeDecodedRoomMeta(env.welcome.roomMeta);
  if (env.welcome?.matchTick) normalizeDecodedMatchTick(env.welcome.matchTick);
  if (env.join) env.join.pwdHash ??= '';
  if (env.joinRejected) fillMessageDefaults(getEnvelopeSubPlan('joinRejected'), env.joinRejected as Record<string, unknown>);
  if (env.seatRejected) fillMessageDefaults(getEnvelopeSubPlan('seatRejected'), env.seatRejected as Record<string, unknown>);
  if (env.membershipEnded) fillMessageDefaults(getEnvelopeSubPlan('membershipEnded'), env.membershipEnded as Record<string, unknown>);
  if (env.roomCommand) fillMessageDefaults(getEnvelopeSubPlan('roomCommand'), env.roomCommand as Record<string, unknown>);
  if (env.roomMeta) normalizeDecodedRoomMeta(env.roomMeta);
  if (env.updateConfig?.rules) {
    const rulesPlan = compileTypePlan(getProtoRoot().lookupType('simmaster.LobbyRulesState'));
    fillMessageDefaults(rulesPlan, env.updateConfig.rules as Record<string, unknown>);
  }
  if (env.clientFrame) {
    if (env.clientFrame.packedRobot) env.clientFrame.packedRobot = toPlainU8(env.clientFrame.packedRobot);
    if (env.clientFrame.packedJoints) env.clientFrame.packedJoints = toPlainU8(env.clientFrame.packedJoints);
  }
  if (env.worldFrame) {
    if (env.worldFrame.packedRobots) env.worldFrame.packedRobots = toPlainU8(env.worldFrame.packedRobots);
    if (env.worldFrame.joints) {
      for (const jf of env.worldFrame.joints) {
        if (jf?.packedAngles) jf.packedAngles = toPlainU8(jf.packedAngles);
      }
    }
  }
  if (env.matchTick) normalizeDecodedMatchTick(env.matchTick);
}
