import type { DataChannelIndex } from '@/contracts';
import { bytesToUtf8, utf8ToBytes } from '@/identity/cryptoPrimitives';
import {
  DEFAULT_MESH_NODE_ROLE, computeNodeTag16,
  type LinkStateAdvertisement, type DeviceRelayClass, type MeshNodeRole,
  type LsaNeighborEntry, type LinkTransportKind, type LinkLossTier,
} from './OverlayTopologyModel';

/** 4-byte ASCII prefix (`SMR1`) for Multi-Hop Overlay Relay & Link-State Gossip frames. */
const RELAY_FRAME_MAGIC = new Uint8Array([0x53, 0x4d, 0x52, 0x31]);
const FRAME_TYPE_UNICAST = 0x01;
const FRAME_TYPE_LSA = 0x02;
const MAX_RELAY_FRAME_BYTES = 2 * 1024 * 1024;
const MAX_PEER_ID_BYTES = 96;
const MAX_LSA_TTL = 6;

export interface DecodedRelayUnicastFrame {
  kind: 'unicast';
  channel: DataChannelIndex;
  ttl: number;
  hops: number;
  packetId: number;
  originId: string;
  targetId: string;
  payload: Uint8Array;
}

export interface DecodedOverlayLsaFrame {
  kind: 'lsa';
  pulse?: number;
  echo?: number;
  lsa: LinkStateAdvertisement;
}

export type DecodedOverlayFrame = DecodedRelayUnicastFrame | DecodedOverlayLsaFrame;

export function isOverlayRelayFrame(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 6) return false;
  for (let i = 0; i < RELAY_FRAME_MAGIC.length; i++) {
    if (bytes[i] !== RELAY_FRAME_MAGIC[i]) return false;
  }
  return true;
}

export function encodeRelayUnicastFrame(params: {
  channel: DataChannelIndex;
  ttl: number;
  hops: number;
  packetId: number;
  originId: string;
  targetId: string;
  payload: Uint8Array;
}): Uint8Array {
  const originBytes = utf8ToBytes(params.originId);
  const targetBytes = utf8ToBytes(params.targetId);
  if (originBytes.byteLength === 0 || originBytes.byteLength > MAX_PEER_ID_BYTES) {
    throw new Error(`Invalid overlay originId length: ${originBytes.byteLength}`);
  }
  if (targetBytes.byteLength === 0 || targetBytes.byteLength > MAX_PEER_ID_BYTES) {
    throw new Error(`Invalid overlay targetId length: ${targetBytes.byteLength}`);
  }

  const totalLen = 13 + originBytes.byteLength + targetBytes.byteLength + params.payload.byteLength;
  const out = new Uint8Array(totalLen);
  const view = new DataView(out.buffer, out.byteOffset, out.byteLength);
  out.set(RELAY_FRAME_MAGIC, 0);
  out[4] = FRAME_TYPE_UNICAST;
  out[5] = ((params.ttl & 0x0f) << 4) | (params.channel & 0x03);
  out[6] = params.hops & 0xff;
  view.setUint32(7, params.packetId >>> 0, false);
  out[11] = originBytes.byteLength;
  out[12] = targetBytes.byteLength;
  let off = 13;
  out.set(originBytes, off);
  off += originBytes.byteLength;
  out.set(targetBytes, off);
  off += targetBytes.byteLength;
  out.set(params.payload, off);
  return out;
}

interface WireOverlayLsaJson {
  originId: string;
  seq: number;
  role: MeshNodeRole;
  deviceClass: DeviceRelayClass;
  activeRelayFlows: number;
  isDualStack: boolean;
  isBackgroundTab: boolean;
  urgent: boolean;
  lsaTtl: number;
  pulse?: number;
  neighbors: Array<{ echo?: number; id: string; rttMs: number; tr: LinkTransportKind; lossTier?: LinkLossTier }>;
}

export function encodeOverlayLsaFrame(
  lsa: LinkStateAdvertisement, direct?: { pulse: number; echoOf: (id: string) => number },
): Uint8Array {
  const wire: WireOverlayLsaJson = {
    originId: lsa.originId,
    pulse: direct?.pulse,
    seq: lsa.seq & 0xffff,
    role: lsa.role ?? DEFAULT_MESH_NODE_ROLE,
    deviceClass: lsa.deviceClass,
    activeRelayFlows: Math.max(0, Math.min(255, Math.round(lsa.activeRelayFlows))),
    isDualStack: Boolean(lsa.isDualStack),
    isBackgroundTab: Boolean(lsa.isBackgroundTab),
    urgent: Boolean(lsa.urgent),
    lsaTtl: Math.max(0, Math.min(MAX_LSA_TTL, Math.floor(lsa.lsaTtl))),
    neighbors: lsa.neighbors.map((n) => ({
      id: n.neighborId,
      echo: direct?.echoOf(n.neighborId),
      rttMs: Number.isFinite(n.rttMs) && n.rttMs >= 0 ? Math.round(n.rttMs) : 20,
      tr: n.transport,
      lossTier: n.lossTier,
    })),
  };
  const body = utf8ToBytes(JSON.stringify(wire));
  const out = new Uint8Array(5 + body.byteLength);
  out.set(RELAY_FRAME_MAGIC, 0);
  out[4] = FRAME_TYPE_LSA;
  out.set(body, 5);
  return out;
}

export function tryDecodeOverlayFrame(bytes: Uint8Array, nowMs = Date.now(), selfId?: string): DecodedOverlayFrame | null {
  if (!isOverlayRelayFrame(bytes) || bytes.byteLength > MAX_RELAY_FRAME_BYTES) return null;
  const frameType = bytes[4];

  if (frameType === FRAME_TYPE_UNICAST) {
    if (bytes.byteLength < 14) return null;
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const meta = bytes[5];
    const ttl = (meta >>> 4) & 0x0f;
    const ch = (meta & 0x03) as DataChannelIndex;
    const hops = bytes[6];
    const packetId = view.getUint32(7, false);
    const originLen = bytes[11];
    const targetLen = bytes[12];
    if (
      originLen === 0 ||
      originLen > MAX_PEER_ID_BYTES ||
      targetLen === 0 ||
      targetLen > MAX_PEER_ID_BYTES ||
      13 + originLen + targetLen > bytes.byteLength
    ) {
      return null;
    }
    const originId = bytesToUtf8(bytes.subarray(13, 13 + originLen));
    const targetId = bytesToUtf8(bytes.subarray(13 + originLen, 13 + originLen + targetLen));
    if (!originId || !targetId) return null;
    const payload = bytes.slice(13 + originLen + targetLen);
    return { kind: 'unicast', channel: ch, ttl, hops, packetId, originId, targetId, payload };
  }

  if (frameType === FRAME_TYPE_LSA) {
    try {
      const parsed = JSON.parse(bytesToUtf8(bytes.subarray(5))) as Partial<WireOverlayLsaJson>;
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        typeof parsed.originId !== 'string' ||
        parsed.originId.length === 0 ||
        parsed.originId.length > MAX_PEER_ID_BYTES ||
        typeof parsed.seq !== 'number' ||
        !Number.isSafeInteger(parsed.seq) ||
        !Array.isArray(parsed.neighbors)
      ) {
        return null;
      }
      const role: MeshNodeRole =
        parsed.role === 'host' || parsed.role === 'admin' || parsed.role === 'player' || parsed.role === 'spectator'
          ? parsed.role
          : DEFAULT_MESH_NODE_ROLE;
      const deviceClass: DeviceRelayClass =
        parsed.deviceClass === 'desktop' || parsed.deviceClass === 'mobile' ? parsed.deviceClass : 'browser-pc';
      const neighbors: LsaNeighborEntry[] = [];
      let echo: number | undefined;
      for (const n of parsed.neighbors.slice(0, 64)) {
        if (!n || typeof n.id !== 'string' || n.id.length === 0 || n.id.length > MAX_PEER_ID_BYTES) continue;
        const tr: LinkTransportKind =
          n.tr === 'lan' || n.tr === 'ipv6' || n.tr === 'ipv4-direct' || n.tr === 'turn' ? n.tr : 'ipv4-direct';
        const rttMs = typeof n.rttMs === 'number' && Number.isFinite(n.rttMs) && n.rttMs >= 0 ? n.rttMs : 20;
        const rawLossTier =
          typeof n.lossTier === 'number' && Number.isFinite(n.lossTier) ? Math.floor(n.lossTier) : 0;
        const lossTier: LinkLossTier =
          rawLossTier === 1 || rawLossTier === 2 || rawLossTier === 3 ? rawLossTier : 0;
        if (n.id === selfId && Number.isSafeInteger(n.echo)) echo = n.echo;
        neighbors.push({
          neighborId: n.id,
          neighborTag: computeNodeTag16(n.id),
          rttMs,
          transport: tr,
          lossTier,
        });
      }
      return {
        kind: 'lsa',
        ...(Number.isSafeInteger(parsed.pulse) ? { pulse: parsed.pulse, echo } : {}),
        lsa: {
          originId: parsed.originId,
          originTag: computeNodeTag16(parsed.originId),
          seq: parsed.seq & 0xffff,
          role,
          deviceClass,
          activeRelayFlows:
            typeof parsed.activeRelayFlows === 'number' && Number.isFinite(parsed.activeRelayFlows)
              ? Math.max(0, Math.min(255, Math.round(parsed.activeRelayFlows)))
              : 0,
          isDualStack: Boolean(parsed.isDualStack),
          isBackgroundTab: Boolean(parsed.isBackgroundTab),
          urgent: Boolean(parsed.urgent),
          lsaTtl:
            typeof parsed.lsaTtl === 'number' && Number.isFinite(parsed.lsaTtl)
              ? Math.max(0, Math.min(MAX_LSA_TTL, Math.floor(parsed.lsaTtl)))
              : MAX_LSA_TTL,
          timestampMs: nowMs,
          neighbors,
        },
      };
    } catch {
      return null;
    }
  }

  return null;
}
