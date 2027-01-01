import {
  SMIC_HEADER_BYTES, SMIC_MAGIC, SMLD_HEADER_BYTES, SMLD_MAGIC, SmicCodec, SmldFlags,
  type Mid360FrameBatch, type Mid360FramePoint,
} from '@/contracts';
import { bytesToBase64 } from '@/identity/cryptoPrimitives';

export const SMIC_CODEC = {
  Mjpeg: SmicCodec.Mjpeg,
  H264: SmicCodec.H264,
  Rgba8: SmicCodec.Rgba8,
  BayerRg8: SmicCodec.BayerRg8,
} as const;
export type SmicCodecValue = (typeof SMIC_CODEC)[keyof typeof SMIC_CODEC];

export const SMLD_FLAGS = {
  XyzFloat32: SmldFlags.XyzFloat32,
  XyzReflectivityTag: SmldFlags.XyzReflectivityTag,
} as const;
export type SmldFlagsValue = (typeof SMLD_FLAGS)[keyof typeof SMLD_FLAGS];

export interface SmldFrameHeader {
  magic: number;
  flags: SmldFlagsValue;
  sensorIndex: number;
  pointCount: number;
  timestampNs: bigint;
  seq: number;
  payloadLength: number;
}

export type { Mid360FramePoint, Mid360ImuSample, Mid360FrameBatch } from '@/contracts';

/**
 * Encodes a binary SMLD frame (`32-byte little-endian header + packed points`)
 * matching `backend/engine/sensors/scan_input.cpp`.
 */
export function encodeSmldFrame(
  sensorIndex: number,
  timestampNs: bigint,
  seq: number,
  points: readonly Mid360FramePoint[],
  includeReflectivity = true
): Uint8Array {
  const flags: SmldFlagsValue = includeReflectivity
    ? SMLD_FLAGS.XyzReflectivityTag
    : SMLD_FLAGS.XyzFloat32;
  const stride = includeReflectivity ? 16 : 12;
  const pointCount = points.length >>> 0;
  const payloadLength = pointCount * stride;
  const frame = new Uint8Array(SMLD_HEADER_BYTES + payloadLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, SMLD_MAGIC, true);
  view.setUint32(4, flags, true);
  view.setUint32(8, sensorIndex >>> 0, true);
  view.setUint32(12, pointCount, true);
  view.setBigUint64(16, timestampNs >= 0n ? timestampNs : 0n, true);
  view.setUint32(24, seq >>> 0, true);
  view.setUint32(28, payloadLength >>> 0, true);

  for (let i = 0; i < pointCount; i++) {
    const pt = points[i];
    const off = SMLD_HEADER_BYTES + i * stride;
    view.setFloat32(off, Number.isFinite(pt.x) ? pt.x : 0, true);
    view.setFloat32(off + 4, Number.isFinite(pt.y) ? pt.y : 0, true);
    view.setFloat32(off + 8, Number.isFinite(pt.z) ? pt.z : 0, true);
    if (includeReflectivity) {
      const refl = pt.reflectivity ?? (pt.x === 0 && pt.y === 0 && pt.z === 0 ? 0 : 100);
      frame[off + 12] = Math.max(0, Math.min(255, Math.round(refl)));
      frame[off + 13] = Math.max(0, Math.min(255, Math.round(pt.tag ?? 0)));
    }
  }
  return frame;
}

export function decodeSmldHeader(frame: Uint8Array): SmldFrameHeader | null {
  if (frame.byteLength < SMLD_HEADER_BYTES) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, SMLD_HEADER_BYTES);
  const magic = view.getUint32(0, true);
  if (magic !== SMLD_MAGIC) return null;
  const flags = view.getUint32(4, true);
  if (flags !== 0 && flags !== 1) return null;
  const sensorIndex = view.getUint32(8, true);
  const pointCount = view.getUint32(12, true);
  const timestampNs = view.getBigUint64(16, true);
  const seq = view.getUint32(24, true);
  const payloadLength = view.getUint32(28, true);
  const stride = flags === 1 ? 16 : 12;
  if (payloadLength < pointCount * stride) return null;
  if (frame.byteLength < SMLD_HEADER_BYTES + payloadLength) return null;
  return { magic, flags, sensorIndex, pointCount, timestampNs, seq, payloadLength };
}

export interface SmicFrameHeader {
  magic: number;
  codec: SmicCodecValue;
  width: number;
  height: number;
  timestampNs: bigint;
  seq: number;
  payloadLength: number;
}

/**
 * Encodes a binary SMIC frame (`32-byte little-endian header + payload`) for the
 * Three.js secondary industrial camera -> `SimMaster.Engine` / Sensors bridge.
 */
export function encodeSmicFrame(
  codec: SmicCodecValue,
  width: number,
  height: number,
  timestampNs: bigint,
  seq: number,
  payload: Uint8Array
): Uint8Array {
  const frame = new Uint8Array(SMIC_HEADER_BYTES + payload.byteLength);
  const view = new DataView(frame.buffer);
  view.setUint32(0, SMIC_MAGIC, true);
  view.setUint32(4, codec, true);
  view.setUint32(8, width >>> 0, true);
  view.setUint32(12, height >>> 0, true);
  view.setBigUint64(16, timestampNs, true);
  view.setUint32(24, seq >>> 0, true);
  view.setUint32(28, payload.byteLength >>> 0, true);
  frame.set(payload, SMIC_HEADER_BYTES);
  return frame;
}

export function decodeSmicHeader(frame: Uint8Array): SmicFrameHeader | null {
  if (frame.byteLength < SMIC_HEADER_BYTES) return null;
  const view = new DataView(frame.buffer, frame.byteOffset, SMIC_HEADER_BYTES);
  const magic = view.getUint32(0, true);
  if (magic !== SMIC_MAGIC) return null;
  const codec = view.getUint32(4, true);
  if (codec !== 1 && codec !== 2 && codec !== 3 && codec !== 4) return null;
  const width = view.getUint32(8, true);
  const height = view.getUint32(12, true);
  const timestampNs = view.getBigUint64(16, true);
  const seq = view.getUint32(24, true);
  const payloadLength = view.getUint32(28, true);
  if (frame.byteLength !== SMIC_HEADER_BYTES + payloadLength) return null;
  return { magic, codec, width, height, timestampNs, seq, payloadLength };
}

export function buildMid360Payload(frame: Mid360FrameBatch) {
  const sensorIndex = frame.sensorIndex ?? 0;
  const seq = frame.seq ?? 0;
  const tsBig =
    typeof frame.timestampNs === 'bigint'
      ? frame.timestampNs
      : BigInt(Math.max(0, Math.round(frame.timestampNs ?? Date.now() * 1_000_000)));
  const smldBase64 =
    frame.smldBase64 ??
    (frame.points && frame.points.length > 0
      ? bytesToBase64(encodeSmldFrame(sensorIndex, tsBig, seq, frame.points, true))
      : undefined);
  if (!smldBase64 && !frame.imu) return null;
  return {
    sensorIndex,
    timestampNs: Number(tsBig),
    seq,
    ...(smldBase64 ? { smldBase64 } : {}),
    ...(frame.imu ? { imu: frame.imu } : {}),
  };
}
