import type { ActionSender, Room as TrysteroRoom } from 'trystero';
import type {
  DataChannelIndex,
  PeerConnectionPath,
  RoomDirectoryEntry,
} from '@/contracts';
import { bytesToHex, bytesToUtf8, getRandomBytes, utf8ToBytes } from '@/identity/cryptoPrimitives';
import { APP_VERSION } from './ProtoCodec';

export function isWebCryptoSubtleAvailable(): boolean {
  return (
    typeof globalThis.crypto !== 'undefined' &&
    typeof globalThis.crypto.subtle !== 'undefined' &&
    typeof globalThis.crypto.subtle.digest === 'function'
  );
}

export const TRYSTERO_APP_ID = `simmaster-web-${APP_VERSION}`;
export const ROOM_TOPIC_PREFIX = 'simmaster-v1-';
export const PUBLIC_LOBBY_ROOM_ID = 'simmaster-v1-lobby';

export interface DataChannelSpec {
  index: DataChannelIndex;
  label: 'ch0-pose' | 'ch1-state' | 'ch2-combat' | 'ch3-control';
  ordered: boolean;
  maxRetransmits?: number;
  negotiatedId: number;
}

/**
 * 4 logical channels matching `proto/README.md` and `proto/common.proto`.
 */
export const DATA_CHANNEL_SPECS: Record<DataChannelIndex, DataChannelSpec> = {
  0: {
    index: 0,
    label: 'ch0-pose',
    ordered: false,
    maxRetransmits: 0,
    negotiatedId: 10,
  },
  1: {
    index: 1,
    label: 'ch1-state',
    ordered: false,
    maxRetransmits: 0,
    negotiatedId: 11,
  },
  2: {
    index: 2,
    label: 'ch2-combat',
    ordered: false,
    negotiatedId: 12,
  },
  3: {
    index: 3,
    label: 'ch3-control',
    ordered: true,
    negotiatedId: 13,
  },
};

export function formatRoomTopic(roomCode: string): string {
  const digits = roomCode.trim();
  return digits.startsWith(ROOM_TOPIC_PREFIX) ? digits : `${ROOM_TOPIC_PREFIX}${digits}`;
}

/**
 * Generates a cryptographically random 6-digit numeric room code (`100000`..`999999`).
 */
export function generateRoomCode(): string {
  const bytes = getRandomBytes(4);
  const value =
    ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
  return String(100000 + (value % 900000));
}

// ============================================================================
// Connection Path Diagnosis (`RTCPeerConnection.getStats()`)
// ============================================================================

export interface CandidatePairStatsLike {
  type?: string;
  id?: string;
  state?: string;
  nominated?: boolean;
  selected?: boolean;
  localCandidateId?: string;
  remoteCandidateId?: string;
  currentRoundTripTime?: number;
  roundTripTime?: number;
}

export interface IceCandidateStatsLike {
  type?: string;
  id?: string;
  candidateType?: string;
  address?: string | null;
  ip?: string | null;
  protocol?: string;
  relayProtocol?: string;
  port?: number;
}

export interface PeerPathDiagnosis {
  path: PeerConnectionPath;
  /** Round-trip time in milliseconds (`currentRoundTripTime * 1000`), or `-1` if not yet measured. */
  rttMs: number;
  localCandidateType?: string;
  remoteCandidateType?: string;
  localAddress?: string;
  remoteAddress?: string;
  protocol?: string;
  inspectedAtMs: number;
}

function stripAddressDecoration(raw: string | null | undefined): string {
  if (!raw) return '';
  let addr = raw.trim().toLowerCase();
  if (addr.startsWith('[') && addr.endsWith(']')) {
    addr = addr.slice(1, -1);
  }
  // Strip IPv6 zone index (e.g. fe80::1%eth0)
  const zoneIdx = addr.indexOf('%');
  if (zoneIdx >= 0) {
    addr = addr.slice(0, zoneIdx);
  }
  // Unwrap IPv4-mapped IPv6 addresses (e.g. ::ffff:192.168.1.5)
  if (addr.startsWith('::ffff:')) {
    const tail = addr.slice(7);
    if (/^\d+\.\d+\.\d+\.\d+$/.test(tail)) {
      return tail;
    }
  }
  return addr;
}

export function isMdnsHostname(address: string | null | undefined): boolean {
  const addr = stripAddressDecoration(address);
  return addr.endsWith('.local');
}

export function isIpv4Address(address: string | null | undefined): boolean {
  const addr = stripAddressDecoration(address);
  const parts = addr.split('.');
  if (parts.length !== 4) return false;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return false;
    const n = Number(p);
    if (n < 0 || n > 255) return false;
  }
  return true;
}

export function isPrivateOrLinkLocalIpv4(address: string | null | undefined): boolean {
  const addr = stripAddressDecoration(address);
  if (!isIpv4Address(addr)) return false;
  const [a, b] = addr.split('.').map(Number);
  if (a === 10) return true; // 10.0.0.0/8 (RFC 1918)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12 (RFC 1918)
  if (a === 192 && b === 168) return true; // 192.168.0.0/16 (RFC 1918)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (Link-Local)
  if (a === 127) return true; // 127.0.0.0/8 (Loopback)
  return false;
}

export function isPrivateOrLinkLocalIpv6(address: string | null | undefined): boolean {
  const addr = stripAddressDecoration(address);
  if (!addr.includes(':')) return false;
  if (addr === '::1' || addr === '::') return true;
  // Link-local fe80::/10 (fe80..febf)
  if (/^fe[89ab][0-9a-f]:/i.test(addr)) return true;
  // Unique Local Address fc00::/7 (fc.. / fd..)
  if (/^f[cd][0-9a-f]{2}:/i.test(addr)) return true;
  return false;
}

export function isGlobalIpv6(address: string | null | undefined): boolean {
  const addr = stripAddressDecoration(address);
  if (!addr.includes(':')) return false;
  if (isIpv4Address(addr)) return false;
  if (isPrivateOrLinkLocalIpv6(addr)) return false;
  // Multicast ff00::/8 is never a unicast peer address
  if (addr.startsWith('ff')) return false;
  return true;
}

function isLocalLanAddress(address: string | null | undefined): boolean {
  return (
    isMdnsHostname(address) ||
    isPrivateOrLinkLocalIpv4(address) ||
    isPrivateOrLinkLocalIpv6(address)
  );
}

/**
 * Classifies an active ICE candidate pair into a SimMaster connection path label
 * and extracts exact RTT in milliseconds (`currentRoundTripTime * 1000`).
 */
export function classifyCandidatePair(
  pair: CandidatePairStatsLike | null | undefined,
  localCandidate: IceCandidateStatsLike | null | undefined,
  remoteCandidate: IceCandidateStatsLike | null | undefined,
  nowMs = Date.now()
): PeerPathDiagnosis {
  const rttSec =
    typeof pair?.currentRoundTripTime === 'number'
      ? pair.currentRoundTripTime
      : typeof pair?.roundTripTime === 'number'
        ? pair.roundTripTime
        : undefined;
  const rttMs =
    typeof rttSec === 'number' && Number.isFinite(rttSec) && rttSec >= 0
      ? Math.round(rttSec * 1000 * 100) / 100
      : -1;

  const localType = localCandidate?.candidateType?.toLowerCase();
  const remoteType = remoteCandidate?.candidateType?.toLowerCase();
  const localAddr = stripAddressDecoration(localCandidate?.address ?? localCandidate?.ip);
  const remoteAddr = stripAddressDecoration(remoteCandidate?.address ?? remoteCandidate?.ip);
  const protocol = localCandidate?.protocol ?? remoteCandidate?.protocol;

  const base: Omit<PeerPathDiagnosis, 'path'> = {
    rttMs,
    localCandidateType: localType,
    remoteCandidateType: remoteType,
    localAddress: localAddr || undefined,
    remoteAddress: remoteAddr || undefined,
    protocol,
    inspectedAtMs: nowMs,
  };

  if (!pair || (!localCandidate && !remoteCandidate)) {
    return { ...base, path: 'connecting' };
  }

  if (pair.state && pair.state !== 'succeeded' && !pair.selected) {
    return { ...base, path: 'connecting' };
  }

  // 1. TURN Relay
  if (localType === 'relay' || remoteType === 'relay') {
    return { ...base, path: 'turn-relay' };
  }

  // 2. Global IPv6 Direct (host/srflx/prflx using global IPv6 address)
  const localIsGlobalV6 = isGlobalIpv6(localAddr);
  const remoteIsGlobalV6 = isGlobalIpv6(remoteAddr);
  if (
    (localIsGlobalV6 || remoteIsGlobalV6) &&
    (localType === 'host' || localType === 'srflx' || localType === 'prflx' || !localType) &&
    (remoteType === 'host' || remoteType === 'srflx' || remoteType === 'prflx' || !remoteType)
  ) {
    return { ...base, path: 'ipv6-direct' };
  }

  // 3. LAN Direct (host/prflx with RFC1918, link-local, loopback, ULA, or .local mDNS)
  const localIsHostOrPrflx = localType === 'host' || localType === 'prflx';
  const remoteIsHostOrPrflx = remoteType === 'host' || remoteType === 'prflx';
  const localIsLan = isLocalLanAddress(localAddr);
  const remoteIsLan = isLocalLanAddress(remoteAddr);

  if (
    localIsHostOrPrflx &&
    remoteIsHostOrPrflx &&
    ((localIsLan && remoteIsLan) ||
      (localIsLan && !remoteAddr) ||
      (remoteIsLan && !localAddr))
  ) {
    return { ...base, path: 'lan-direct' };
  }

  // 4. IPv4 STUN / NAT traversal (`srflx` / `prflx`, or direct public IPv4)
  if (
    localType === 'srflx' ||
    remoteType === 'srflx' ||
    localType === 'prflx' ||
    remoteType === 'prflx' ||
    (isIpv4Address(localAddr) && !localIsLan) ||
    (isIpv4Address(remoteAddr) && !remoteIsLan)
  ) {
    return { ...base, path: 'ipv4-stun' };
  }

  // Fallback when both are host candidates without exposed IP addresses (e.g. privacy-redacted local host)
  if (localType === 'host' && remoteType === 'host') {
    return { ...base, path: 'lan-direct' };
  }

  return { ...base, path: 'connecting' };
}

/**
 * Inspects a live `RTCPeerConnection` via `getStats()` to classify the active
 * ICE candidate pair (`lan-direct` / `ipv6-direct` / `ipv4-stun` / `turn-relay`)
 * and extract exact RTT in ms.
 */
export async function inspectPeerConnectionPath(
  pc: Pick<RTCPeerConnection, 'getStats'>
): Promise<PeerPathDiagnosis> {
  try {
    const stats = await pc.getStats();
    let selectedPairId: string | undefined;
    const candidatePairs: CandidatePairStatsLike[] = [];
    const candidatesById = new Map<string, IceCandidateStatsLike>();

    stats.forEach((report: Record<string, unknown>) => {
      const type = report.type as string | undefined;
      if (type === 'transport' && typeof report.selectedCandidatePairId === 'string') {
        selectedPairId = report.selectedCandidatePairId;
      } else if (type === 'candidate-pair') {
        candidatePairs.push(report as unknown as CandidatePairStatsLike);
      } else if (type === 'local-candidate' || type === 'remote-candidate') {
        const id = report.id as string | undefined;
        if (id) {
          candidatesById.set(id, report as unknown as IceCandidateStatsLike);
        }
      }
    });

    let activePair: CandidatePairStatsLike | undefined;
    if (selectedPairId) {
      activePair = candidatePairs.find((p) => p.id === selectedPairId);
    }
    if (!activePair) {
      activePair = candidatePairs.find((p) => p.state === 'succeeded' && p.nominated);
    }
    if (!activePair) {
      activePair = candidatePairs.find((p) => p.state === 'succeeded');
    }

    if (!activePair) {
      return { path: 'connecting', rttMs: -1, inspectedAtMs: Date.now() };
    }

    const localCandidate = activePair.localCandidateId
      ? candidatesById.get(activePair.localCandidateId)
      : undefined;
    const remoteCandidate = activePair.remoteCandidateId
      ? candidatesById.get(activePair.remoteCandidateId)
      : undefined;

    return classifyCandidatePair(activePair, localCandidate, remoteCandidate);
  } catch {
    return { path: 'connecting', rttMs: -1, inspectedAtMs: Date.now() };
  }
}

// ============================================================================
// Graceful WebRTC Teardown & Benign SCTP Abort Suppression
// ============================================================================

const closingPeerConnections = new WeakSet<object>();
const trackedChannelsByPc = new WeakMap<object, Set<RTCDataChannel>>();
const quietWrappedChannels = new WeakSet<object>();

/**
 * Returns true when an `RTCErrorEvent` (or error-like payload) represents an expected
 * SCTP user-initiated abort emitted by Chromium/WebRTC during intentional peer teardown
 * (`User-Initiated Abort, reason=Close called`, SCTP cause code 12).
 */
export function isBenignRtcCloseError(ev: unknown): boolean {
  if (!ev || typeof ev !== 'object') return false;
  const record = ev as {
    message?: unknown;
    error?: {
      errorDetail?: unknown;
      sctpCauseCode?: unknown;
      message?: unknown;
    };
  };
  const err = record.error;
  if (err && typeof err === 'object') {
    const detail = typeof err.errorDetail === 'string' ? err.errorDetail.toLowerCase() : '';
    const msg = typeof err.message === 'string' ? err.message : '';
    if (
      detail === 'sctp-failure' &&
      (err.sctpCauseCode === 12 || /user-initiated abort|close called/i.test(msg))
    ) {
      return true;
    }
    if (/user-initiated abort|close called/i.test(msg)) {
      return true;
    }
  }
  if (typeof record.message === 'string' && /user-initiated abort|close called/i.test(record.message)) {
    return true;
  }
  return false;
}

function installQuietErrorHandler(
  dc: RTCDataChannel,
  isIntentionalClose: () => boolean,
): void {
  if (!dc || typeof dc !== 'object' || quietWrappedChannels.has(dc)) return;
  quietWrappedChannels.add(dc);

  const proto = Object.getPrototypeOf(dc);
  const protoDesc = proto ? Object.getOwnPropertyDescriptor(proto, 'onerror') : undefined;
  const hasProtoAccessor = Boolean(protoDesc && typeof protoDesc.set === 'function');

  let currentUserHandler: ((this: RTCDataChannel, ev: Event) => unknown) | null = null;
  let underlyingHandler: ((this: RTCDataChannel, ev: Event) => unknown) | null = null;

  const applyUnderlying = (
    handler: ((this: RTCDataChannel, ev: Event) => unknown) | null,
  ) => {
    const guarded = (ev: Event) => {
      if (isIntentionalClose() || isBenignRtcCloseError(ev)) {
        return;
      }
      if (handler) {
        handler.call(dc, ev);
      }
    };
    underlyingHandler = guarded;
    if (hasProtoAccessor) {
      try {
        protoDesc!.set!.call(dc, guarded);
      } catch {
        // Ignore host errors when attaching guarded error handler.
      }
    }
  };

  try {
    const existing = dc.onerror as ((this: RTCDataChannel, ev: Event) => unknown) | null;
    if (typeof existing === 'function') {
      currentUserHandler = existing;
    }
    Object.defineProperty(dc, 'onerror', {
      configurable: true,
      get: () => (hasProtoAccessor ? currentUserHandler : underlyingHandler),
      set: (fn: ((this: RTCDataChannel, ev: Event) => unknown) | null) => {
        currentUserHandler = typeof fn === 'function' ? fn : null;
        applyUnderlying(currentUserHandler);
      },
    });
    applyUnderlying(currentUserHandler);
  } catch {
    dc.onerror = () => {};
  }
}

function registerQuietDataChannel(pc: object | undefined, dc: RTCDataChannel): void {
  if (pc && typeof pc === 'object') {
    let set = trackedChannelsByPc.get(pc);
    if (!set) {
      set = new Set<RTCDataChannel>();
      trackedChannelsByPc.set(pc, set);
    }
    set.add(dc);
  }
  installQuietErrorHandler(dc, () => Boolean(pc && closingPeerConnections.has(pc)));
}

function silenceAndDetachDataChannel(dc: RTCDataChannel | undefined, closeChannel: boolean): void {
  if (!dc) return;
  try {
    dc.onerror = () => {};
    if (closeChannel) {
      dc.onmessage = null;
      dc.onopen = null;
      dc.onclose = null;
      if (dc.readyState !== 'closed') {
        dc.close();
      }
    }
  } catch {
    // Ignore close/detach errors during intentional teardown.
  }
}

function markPeerConnectionClosing(pc: object | undefined): void {
  if (!pc || typeof pc !== 'object') return;
  closingPeerConnections.add(pc);
  const tracked = trackedChannelsByPc.get(pc);
  if (tracked) {
    for (const dc of tracked) {
      silenceAndDetachDataChannel(dc, false);
    }
  }
}

/**
 * Builds an `RTCPeerConnection` subclass for Trystero's `rtcPolyfill` hook so all
 * internal and negotiated `RTCDataChannel`s suppress benign SCTP close aborts
 * (`User-Initiated Abort, reason=Close called`) without masking genuine errors.
 */
export function createQuietRtcPeerConnectionClass(
  BaseCtor: typeof RTCPeerConnection,
): typeof RTCPeerConnection {
  class QuietRtcPeerConnection extends BaseCtor {
    constructor(configuration?: RTCConfiguration) {
      super(configuration);
      const protoOndc = Object.getOwnPropertyDescriptor(BaseCtor.prototype, 'ondatachannel');
      if (protoOndc?.set) {
        let userHandler: ((this: RTCPeerConnection, ev: RTCDataChannelEvent) => unknown) | null =
          null;
        try {
          Object.defineProperty(this, 'ondatachannel', {
            configurable: true,
            get: () => userHandler,
            set: (
              fn: ((this: RTCPeerConnection, ev: RTCDataChannelEvent) => unknown) | null,
            ) => {
              userHandler = typeof fn === 'function' ? fn : null;
              protoOndc.set!.call(
                this,
                userHandler
                  ? (ev: RTCDataChannelEvent) => {
                      if (ev?.channel) {
                        registerQuietDataChannel(this, ev.channel);
                      }
                      return userHandler!.call(this, ev);
                    }
                  : null,
              );
            },
          });
        } catch {
          // Ignore if environment forbids shadowing ondatachannel.
        }
      }
    }

    override createDataChannel(
      label: string,
      dataChannelDict?: RTCDataChannelInit,
    ): RTCDataChannel {
      const dc = super.createDataChannel(label, dataChannelDict);
      registerQuietDataChannel(this, dc);
      return dc;
    }

    override close(): void {
      markPeerConnectionClosing(this);
      super.close();
    }
  }

  return QuietRtcPeerConnection as unknown as typeof RTCPeerConnection;
}

let cachedQuietRtcPeerConnectionCtor: typeof RTCPeerConnection | undefined;
let cachedQuietRtcBase: unknown;

function getQuietRtcPeerConnectionCtor(): typeof RTCPeerConnection | undefined {
  const base =
    typeof globalThis !== 'undefined' && typeof globalThis.RTCPeerConnection === 'function'
      ? globalThis.RTCPeerConnection
      : undefined;
  if (!base) return undefined;
  if (cachedQuietRtcBase !== base) {
    cachedQuietRtcBase = base;
    cachedQuietRtcPeerConnectionCtor = createQuietRtcPeerConnectionClass(base);
  }
  return cachedQuietRtcPeerConnectionCtor;
}

// ============================================================================
// Trystero Dynamic Strategy Loader & 4-Channel WebRTC Room Transport
// ============================================================================

type SignalingStrategyKind = 'mqtt' | 'nostr';

interface LoadedStrategy {
  kind: SignalingStrategyKind;
  selfId: string;
  joinRoom: (
    config: {
      appId: string;
      password?: string;
      rtcConfig?: RTCConfiguration;
      rtcPolyfill?: typeof RTCPeerConnection;
      relayUrls?: string[];
      relayRedundancy?: number;
    },
    roomId: string,
    onJoinError?: (details: { error: string; appId: string; roomId: string; peerId: string }) => void
  ) => TrysteroRoom;
}

async function loadSignalingStrategy(kind: SignalingStrategyKind): Promise<LoadedStrategy | null> {
  try {
    if (kind === 'mqtt') {
      const mod = await import('trystero/mqtt');
      return {
        kind: 'mqtt',
        selfId: mod.selfId,
        joinRoom: mod.joinRoom as LoadedStrategy['joinRoom'],
      };
    }
    const mod = await import('trystero/nostr');
    return {
      kind: 'nostr',
      selfId: mod.selfId,
      joinRoom: mod.joinRoom as LoadedStrategy['joinRoom'],
    };
  } catch {
    return null;
  }
}

export interface WebRtcRoomTransportOptions {
  roomCode: string;
  password?: string;
  iceServers: RTCIceServer[];
  mqttRelayUrls?: string[];
  nostrRelayUrls?: string[];
  /** Strategies to activate in parallel for signaling redundancy. Default: ['mqtt', 'nostr']. */
  strategies?: SignalingStrategyKind[];
  statsPollIntervalMs?: number;
  appId?: string;
  /** Optional custom strategy loader for tests. */
  strategyLoader?: (kind: SignalingStrategyKind) => Promise<LoadedStrategy | null>;
}

interface AttachedStrategyRoom {
  kind: SignalingStrategyKind;
  room: TrysteroRoom;
  senders: Record<DataChannelIndex, ActionSender<Uint8Array>>;
}

interface PeerChannelBundle {
  peerId: string;
  strategy: SignalingStrategyKind;
  pc?: RTCPeerConnection;
  channels: Partial<Record<DataChannelIndex, RTCDataChannel>>;
  diagnosis: PeerPathDiagnosis;
}

export interface WebRtcRoomCallbacks {
  onSelfIdReady?: (selfId: string) => void;
  onPeerJoin?: (peerId: string) => void;
  onPeerLeave?: (peerId: string) => void;
  onMessage?: (peerId: string, channel: DataChannelIndex, payload: Uint8Array) => void;
  onPeerPathUpdated?: (peerId: string, diagnosis: PeerPathDiagnosis) => void;
  onWarning?: (message: string) => void;
}

function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
}

export class WebRtcRoomTransport {
  private readonly options: WebRtcRoomTransportOptions;
  private readonly callbacks: WebRtcRoomCallbacks;
  private readonly attachedRooms: AttachedStrategyRoom[] = [];
  private readonly peers = new Map<string, PeerChannelBundle>();
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private localSelfId = '';
  private closed = false;

  constructor(options: WebRtcRoomTransportOptions, callbacks: WebRtcRoomCallbacks = {}) {
    this.options = options;
    this.callbacks = callbacks;
  }

  get selfId(): string {
    return this.localSelfId;
  }

  get roomTopic(): string {
    return formatRoomTopic(this.options.roomCode);
  }

  get activeStrategies(): SignalingStrategyKind[] {
    return this.attachedRooms.map((r) => r.kind);
  }

  getPeerIds(): string[] {
    return Array.from(this.peers.keys());
  }

  getPeerDiagnosis(peerId: string): PeerPathDiagnosis | null {
    return this.peers.get(peerId)?.diagnosis ?? null;
  }

  getAllPeerDiagnoses(): Record<string, PeerPathDiagnosis> {
    const out: Record<string, PeerPathDiagnosis> = {};
    for (const [peerId, bundle] of this.peers.entries()) {
      out[peerId] = bundle.diagnosis;
    }
    return out;
  }

  /**
   * Returns a lightweight direct reachability map (`peerId -> rttMs`) of all currently
   * connected WebRTC peers for full-mesh host migration gossip.
   */
  getConnectedPeerRtts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const [peerId, bundle] of this.peers.entries()) {
      const pcState = bundle.pc?.connectionState;
      if (pcState === 'failed' || pcState === 'closed' || pcState === 'disconnected') {
        continue;
      }
      out[peerId] = bundle.diagnosis.rttMs;
    }
    return out;
  }

  /**
   * Requests WebRTC ICE restart (`RTCPeerConnection.restartIce()`) for specified peers
   * (typically `unreachablePeerIds` under degraded partial-mesh host migration) to
   * promote P2P / TURN reconnect recovery. Returns peer IDs where restart was requested.
   */
  requestIceRestart(peerIds: readonly string[]): string[] {
    const restarted: string[] = [];
    for (const peerId of peerIds) {
      const bundle = this.peers.get(peerId);
      if (bundle?.pc && typeof bundle.pc.restartIce === 'function') {
        try {
          bundle.pc.restartIce();
          restarted.push(peerId);
        } catch {
          this.callbacks.onWarning?.(
            `ICE restart failed for peer ${peerId}; peer may require TURN reconnect.`
          );
        }
      } else {
        this.callbacks.onWarning?.(
          `Peer ${peerId} has no active RTCPeerConnection for ICE restart; awaiting signaling/TURN reconnect.`
        );
      }
    }
    return restarted;
  }

  async connect(): Promise<void> {
    if (this.closed) {
      throw new Error('WebRtcRoomTransport has been closed');
    }

    if (!isWebCryptoSubtleAvailable()) {
      if (!this.localSelfId) {
        this.localSelfId = `lan_${bytesToHex(getRandomBytes(8))}`;
        this.callbacks.onSelfIdReady?.(this.localSelfId);
      }
      this.callbacks.onWarning?.(
        'WebCrypto crypto.subtle unavailable (plain HTTP LAN context); skipping Trystero WebRTC signaling and falling back to BroadcastChannel / LanWsClient.'
      );
      return;
    }

    const strategyKinds = this.options.strategies ?? ['mqtt', 'nostr'];
    const loader = this.options.strategyLoader ?? loadSignalingStrategy;
    const loaded = await Promise.all(strategyKinds.map((kind) => loader(kind)));

    const topic = this.roomTopic;
    const appId = this.options.appId ?? TRYSTERO_APP_ID;
    const rtcConfig: RTCConfiguration = {
      iceServers: this.options.iceServers,
    };
    const rtcPolyfill = getQuietRtcPeerConnectionCtor();

    for (const strat of loaded) {
      if (!strat) continue;
      if (!this.localSelfId) {
        this.localSelfId = strat.selfId;
        this.callbacks.onSelfIdReady?.(this.localSelfId);
      }

      const relayUrls =
        strat.kind === 'mqtt' ? this.options.mqttRelayUrls : this.options.nostrRelayUrls;

      try {
        const room = strat.joinRoom(
          {
            appId,
            ...(this.options.password ? { password: this.options.password } : {}),
            rtcConfig,
            ...(rtcPolyfill ? { rtcPolyfill } : {}),
            ...(relayUrls && relayUrls.length > 0 ? { relayUrls } : {}),
            relayRedundancy: Math.min(4, Math.max(2, relayUrls?.length ?? 3)),
          },
          topic,
          (details) => {
            this.callbacks.onWarning?.(
              `Signaling (${strat.kind}) join error for room ${details.roomId}: ${details.error}`
            );
          }
        );

        const senders = this.bindTrysteroActions(room);
        this.attachedRooms.push({ kind: strat.kind, room, senders });

        room.onPeerJoin((peerId) => {
          this.handlePeerJoin(peerId, strat.kind, room);
        });
        room.onPeerLeave((peerId) => {
          this.handlePeerLeave(peerId, strat.kind);
        });
      } catch (err) {
        this.callbacks.onWarning?.(
          `Failed to initialize ${strat.kind} signaling strategy: ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
    }

    if (this.attachedRooms.length === 0) {
      throw new Error('No WebRTC signaling strategy could be initialized');
    }

    const pollMs = Math.max(500, this.options.statsPollIntervalMs ?? 2000);
    this.statsTimer = setInterval(() => {
      void this.refreshAllPeerStats();
    }, pollMs);
  }

  /**
   * Sends a binary payload on logical channel 0..3.
   * Uses the native pre-negotiated `RTCDataChannel` (`ordered`/`maxRetransmits` exact match)
   * when open, falling back seamlessly to Trystero's channel action if still opening.
   */
  send(channel: DataChannelIndex, payload: Uint8Array, targetPeerId?: string): void {
    if (this.closed) return;

    if (targetPeerId) {
      this.sendToPeer(targetPeerId, channel, payload);
      return;
    }

    for (const peerId of this.peers.keys()) {
      this.sendToPeer(peerId, channel, payload);
    }
  }

  private sendToPeer(peerId: string, channel: DataChannelIndex, payload: Uint8Array): void {
    const bundle = this.peers.get(peerId);
    if (!bundle) return;

    const nativeDc = bundle.channels[channel];
    if (nativeDc && nativeDc.readyState === 'open') {
      try {
        const copy = new Uint8Array(payload.byteLength);
        copy.set(payload);
        nativeDc.send(copy);
        return;
      } catch {
        // Fall through to Trystero action transport if the negotiated DC closed unexpectedly.
      }
    }

    const attached = this.attachedRooms.find((r) => r.kind === bundle.strategy);
    if (attached) {
      void attached.senders[channel](payload, peerId).catch(() => {
        // Peer may disconnect mid-send.
      });
    }
  }

  async refreshAllPeerStats(): Promise<void> {
    if (this.closed) return;
    await Promise.all(
      Array.from(this.peers.values()).map(async (bundle) => {
        if (!bundle.pc) return;
        const diagnosis = await inspectPeerConnectionPath(bundle.pc);
        bundle.diagnosis = diagnosis;
        this.callbacks.onPeerPathUpdated?.(bundle.peerId, diagnosis);
      })
    );
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    if (this.statsTimer !== null) {
      clearInterval(this.statsTimer);
      this.statsTimer = null;
    }

    // Mark every active RTCPeerConnection across all signaling strategies as intentionally
    // closing BEFORE closing channels or calling room.leave() so benign SCTP abort errors
    // never leak to console.error.
    for (const attached of this.attachedRooms) {
      try {
        const peers = attached.room.getPeers?.();
        if (peers) {
          for (const pc of Object.values(peers)) {
            markPeerConnectionClosing(pc);
          }
        }
      } catch {
        // Ignore peer inspection errors during teardown.
      }
    }

    for (const bundle of this.peers.values()) {
      markPeerConnectionClosing(bundle.pc);
      for (const dc of Object.values(bundle.channels)) {
        silenceAndDetachDataChannel(dc, true);
      }
    }
    this.peers.clear();

    const roomsToLeave = this.attachedRooms.splice(0, this.attachedRooms.length);
    await Promise.all(
      roomsToLeave.map(async (attached) => {
        try {
          await attached.room.leave();
        } catch {
          // Ignore strategy leave errors.
        }
      })
    );
  }

  private bindTrysteroActions(
    room: TrysteroRoom
  ): Record<DataChannelIndex, ActionSender<Uint8Array>> {
    const senders = {} as Record<DataChannelIndex, ActionSender<Uint8Array>>;
    const indices: DataChannelIndex[] = [0, 1, 2, 3];

    for (const ch of indices) {
      const spec = DATA_CHANNEL_SPECS[ch];
      const [sendAction, receiveAction] = room.makeAction<Uint8Array>(spec.label);
      senders[ch] = sendAction;
      receiveAction((rawData, peerId) => {
        if (this.closed) return;
        const bytes = toUint8Array(rawData);
        if (bytes) {
          this.callbacks.onMessage?.(peerId, ch, bytes);
        }
      });
    }
    return senders;
  }

  private handlePeerJoin(
    peerId: string,
    strategy: SignalingStrategyKind,
    room: TrysteroRoom
  ): void {
    if (this.closed) return;
    // Deduplicate peers discovered simultaneously across MQTT and Nostr strategies.
    if (this.peers.has(peerId)) {
      return;
    }

    const pc = room.getPeers?.()[peerId];
    const channels: Partial<Record<DataChannelIndex, RTCDataChannel>> = {};

    if (pc && typeof pc.createDataChannel === 'function') {
      const indices: DataChannelIndex[] = [0, 1, 2, 3];
      for (const ch of indices) {
        const spec = DATA_CHANNEL_SPECS[ch];
        try {
          const dcInit: RTCDataChannelInit = {
            negotiated: true,
            id: spec.negotiatedId,
            ordered: spec.ordered,
            ...(spec.maxRetransmits !== undefined
              ? { maxRetransmits: spec.maxRetransmits }
              : {}),
          };
          const dc = pc.createDataChannel(spec.label, dcInit);
          dc.binaryType = 'arraybuffer';
          registerQuietDataChannel(pc, dc);
          dc.onerror = () => {};
          dc.onmessage = (ev: MessageEvent) => {
            if (this.closed) return;
            const bytes = toUint8Array(ev.data);
            if (bytes) {
              this.callbacks.onMessage?.(peerId, ch, bytes);
            }
          };
          channels[ch] = dc;
        } catch {
          // Negotiated DataChannel creation is optional; Trystero action fallback remains active.
        }
      }
    }

    const bundle: PeerChannelBundle = {
      peerId,
      strategy,
      pc,
      channels,
      diagnosis: { path: 'connecting', rttMs: -1, inspectedAtMs: Date.now() },
    };
    this.peers.set(peerId, bundle);
    this.callbacks.onPeerJoin?.(peerId);

    if (pc) {
      void inspectPeerConnectionPath(pc).then((diagnosis) => {
        if (!this.closed && this.peers.get(peerId) === bundle) {
          bundle.diagnosis = diagnosis;
          this.callbacks.onPeerPathUpdated?.(peerId, diagnosis);
        }
      });
    }
  }

  private handlePeerLeave(peerId: string, strategy: SignalingStrategyKind): void {
    const bundle = this.peers.get(peerId);
    if (!bundle || bundle.strategy !== strategy) return;

    markPeerConnectionClosing(bundle.pc);
    for (const dc of Object.values(bundle.channels)) {
      silenceAndDetachDataChannel(dc, true);
    }
    this.peers.delete(peerId);
    if (!this.closed) {
      this.callbacks.onPeerLeave?.(peerId);
    }
  }
}

// ============================================================================
// Public Lobby Directory Discovery (`simmaster-v1-lobby` + Direct MQTT WS)
// ============================================================================

export interface MqttLobbyWebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  send(data: Uint8Array | ArrayBuffer | string): void;
  close(code?: number, reason?: string): void;
}

export type MqttLobbyWebSocketConstructorLike = new (
  url: string,
  protocols?: string | string[],
) => MqttLobbyWebSocketLike;

const MQTT_LOBBY_TOPIC_ROOT = `simmaster/v1/lobby/${APP_VERSION}`;
const MQTT_LOBBY_ROOMS_WILDCARD = `${MQTT_LOBBY_TOPIC_ROOT}/rooms/+`;
const MQTT_LOBBY_QUERY_TOPIC = `${MQTT_LOBBY_TOPIC_ROOT}/query`;

function encodeMqttRemainingLength(len: number): number[] {
  const out: number[] = [];
  let x = len;
  do {
    let digit = x % 128;
    x = Math.floor(x / 128);
    if (x > 0) digit |= 0x80;
    out.push(digit);
  } while (x > 0);
  return out;
}

function encodeMqttUtf8String(text: string): Uint8Array {
  const bytes = utf8ToBytes(text);
  const out = new Uint8Array(2 + bytes.byteLength);
  out[0] = (bytes.byteLength >> 8) & 0xff;
  out[1] = bytes.byteLength & 0xff;
  out.set(bytes, 2);
  return out;
}

function buildMqttConnectPacket(clientId: string, keepAliveSec = 30): Uint8Array {
  const protoName = encodeMqttUtf8String('MQTT');
  const idBytes = encodeMqttUtf8String(clientId);
  const bodyLen = protoName.byteLength + 4 + idBytes.byteLength;
  const rem = encodeMqttRemainingLength(bodyLen);
  const out = new Uint8Array(1 + rem.length + bodyLen);
  let off = 0;
  out[off++] = 0x10; // CONNECT
  for (const b of rem) out[off++] = b;
  out.set(protoName, off); off += protoName.byteLength;
  out[off++] = 0x04; // Protocol level 4 (MQTT 3.1.1)
  out[off++] = 0x02; // Clean session
  out[off++] = (keepAliveSec >> 8) & 0xff;
  out[off++] = keepAliveSec & 0xff;
  out.set(idBytes, off);
  return out;
}

function buildMqttSubscribePacket(packetId: number, topics: readonly string[]): Uint8Array {
  const encodedTopics = topics.map((t) => encodeMqttUtf8String(t));
  const bodyLen = 2 + encodedTopics.reduce((sum, b) => sum + b.byteLength + 1, 0);
  const rem = encodeMqttRemainingLength(bodyLen);
  const out = new Uint8Array(1 + rem.length + bodyLen);
  let off = 0;
  out[off++] = 0x82; // SUBSCRIBE (QoS 1 fixed flags)
  for (const b of rem) out[off++] = b;
  out[off++] = (packetId >> 8) & 0xff;
  out[off++] = packetId & 0xff;
  for (const tb of encodedTopics) {
    out.set(tb, off); off += tb.byteLength;
    out[off++] = 0x00; // Requested QoS 0
  }
  return out;
}

function buildMqttPublishPacket(topic: string, payloadUtf8: string): Uint8Array {
  const topicBytes = encodeMqttUtf8String(topic);
  const payloadBytes = utf8ToBytes(payloadUtf8);
  const bodyLen = topicBytes.byteLength + payloadBytes.byteLength;
  const rem = encodeMqttRemainingLength(bodyLen);
  const out = new Uint8Array(1 + rem.length + bodyLen);
  let off = 0;
  out[off++] = 0x30; // PUBLISH QoS 0
  for (const b of rem) out[off++] = b;
  out.set(topicBytes, off); off += topicBytes.byteLength;
  out.set(payloadBytes, off);
  return out;
}

const MQTT_PINGREQ_PACKET = new Uint8Array([0xc0, 0x00]);
const MQTT_DISCONNECT_PACKET = new Uint8Array([0xe0, 0x00]);

/**
 * Lightweight zero-dependency MQTT 3.1.1-over-WebSocket pub/sub client for fast WAN room
 * directory discovery (<200ms) without requiring N×M WebRTC handshakes just to browse rooms.
 */
class DirectMqttLobbyClient {
  private readonly url: string;
  private readonly wsCtor: MqttLobbyWebSocketConstructorLike;
  private readonly clientId: string;
  private readonly onPublish: (topic: string, payloadUtf8: string) => void;
  private readonly onConnected: () => void;
  private readonly subackFallbackMs: number;
  private ws: MqttLobbyWebSocketLike | null = null;
  private connected = false;
  private subscribed = false;
  private readyNotified = false;
  private closed = false;
  private lastConnectAttemptMs = 0;
  private pingTimer: ReturnType<typeof setInterval> | null = null;
  private subackFallbackTimer: ReturnType<typeof setTimeout> | null = null;
  private rxBuf = new Uint8Array(0);

  constructor(params: {
    url: string;
    wsCtor: MqttLobbyWebSocketConstructorLike;
    clientId: string;
    onPublish: (topic: string, payloadUtf8: string) => void;
    onConnected: () => void;
    subackFallbackMs?: number;
  }) {
    this.url = params.url;
    this.wsCtor = params.wsCtor;
    this.clientId = params.clientId;
    this.onPublish = params.onPublish;
    this.onConnected = params.onConnected;
    this.subackFallbackMs = Math.max(50, params.subackFallbackMs ?? 250);
  }

  get isConnected(): boolean {
    return !this.closed && this.connected && this.ws?.readyState === 1;
  }

  get isReady(): boolean {
    return this.isConnected && this.subscribed;
  }

  start(): void {
    if (this.closed || this.ws) return;
    this.lastConnectAttemptMs = Date.now();
    try {
      const ws = new this.wsCtor(this.url, ['mqtt']);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;
      ws.onopen = () => {
        if (this.closed || this.ws !== ws) return;
        try {
          ws.send(buildMqttConnectPacket(this.clientId, 30));
        } catch {
          // Ignore send failures on closing sockets.
        }
      };
      ws.onmessage = (ev) => {
        if (this.closed || this.ws !== ws) return;
        const chunk = toUint8Array(ev.data);
        if (chunk && chunk.byteLength > 0) {
          this.ingestBytes(chunk);
        }
      };
      ws.onerror = () => {
        if (this.ws !== ws) return;
        this.connected = false;
        this.subscribed = false;
        this.readyNotified = false;
        this.clearSubackFallback();
      };
      ws.onclose = () => {
        if (this.ws !== ws) return;
        this.ws = null;
        this.connected = false;
        this.subscribed = false;
        this.readyNotified = false;
        this.rxBuf = new Uint8Array(0);
        this.clearPing();
        this.clearSubackFallback();
      };
    } catch {
      this.ws = null;
      this.connected = false;
      this.subscribed = false;
      this.readyNotified = false;
    }
  }

  reconnectIfNeeded(minCooldownMs = 2000): void {
    if (this.closed) return;
    if (this.ws && (this.ws.readyState === 0 || this.ws.readyState === 1)) return;
    if (this.ws && this.ws.readyState > 1) {
      this.ws = null;
      this.connected = false;
      this.subscribed = false;
      this.readyNotified = false;
      this.rxBuf = new Uint8Array(0);
      this.clearPing();
      this.clearSubackFallback();
    }
    if (Date.now() - this.lastConnectAttemptMs < minCooldownMs) return;
    this.start();
  }

  publish(topic: string, payloadUtf8: string, options?: { allowBeforeSuback?: boolean }): boolean {
    const canSend = options?.allowBeforeSuback ? this.isConnected : this.isReady;
    if (!canSend || !this.ws) return false;
    try {
      this.ws.send(buildMqttPublishPacket(topic, payloadUtf8));
      return true;
    } catch {
      return false;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearPing();
    this.clearSubackFallback();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      if (this.connected && ws.readyState === 1) {
        try {
          ws.send(MQTT_DISCONNECT_PACKET);
        } catch {
          // ignore
        }
      }
      ws.onopen = null;
      ws.onmessage = null;
      ws.onerror = null;
      ws.onclose = null;
      try {
        ws.close(1000, 'lobby-close');
      } catch {
        // ignore
      }
    }
    this.connected = false;
    this.subscribed = false;
    this.readyNotified = false;
    this.rxBuf = new Uint8Array(0);
  }

  private clearPing(): void {
    if (this.pingTimer !== null) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
  }

  private clearSubackFallback(): void {
    if (this.subackFallbackTimer !== null) {
      clearTimeout(this.subackFallbackTimer);
      this.subackFallbackTimer = null;
    }
  }

  private markSubscribedAndReady(): void {
    if (this.closed || !this.connected || this.readyNotified) return;
    this.subscribed = true;
    this.readyNotified = true;
    this.onConnected();
  }

  private ingestBytes(chunk: Uint8Array): void {
    const merged = new Uint8Array(this.rxBuf.byteLength + chunk.byteLength);
    merged.set(this.rxBuf, 0);
    merged.set(chunk, this.rxBuf.byteLength);
    let offset = 0;

    while (offset + 2 <= merged.byteLength) {
      const header = merged[offset];
      let multiplier = 1;
      let remLen = 0;
      let pos = offset + 1;
      let lenComplete = false;
      while (pos < merged.byteLength) {
        const digit = merged[pos++];
        remLen += (digit & 0x7f) * multiplier;
        if ((digit & 0x80) === 0) {
          lenComplete = true;
          break;
        }
        multiplier *= 128;
        if (multiplier > 128 * 128 * 128) {
          this.rxBuf = new Uint8Array(0);
          return;
        }
      }
      if (!lenComplete || pos + remLen > merged.byteLength) break;

      const body = merged.subarray(pos, pos + remLen);
      this.handlePacket(header, body);
      offset = pos + remLen;
    }

    this.rxBuf = offset < merged.byteLength ? merged.slice(offset) : new Uint8Array(0);
  }

  private handlePacket(header: number, body: Uint8Array): void {
    const packetType = (header >> 4) & 0x0f;
    if (packetType === 2) {
      // CONNACK
      if (body.byteLength >= 2 && body[1] === 0 && !this.connected) {
        this.connected = true;
        this.subscribed = false;
        this.readyNotified = false;
        try {
          this.ws?.send(buildMqttSubscribePacket(1, [MQTT_LOBBY_ROOMS_WILDCARD, MQTT_LOBBY_QUERY_TOPIC]));
        } catch {
          // ignore
        }
        this.clearPing();
        this.pingTimer = setInterval(() => {
          if (this.isConnected) {
            try {
              this.ws?.send(MQTT_PINGREQ_PACKET);
            } catch {
              // ignore
            }
          }
        }, 20_000);
        // Wait for broker SUBACK before issuing initial query/announce so the broker
        // does not drop host replies before our rooms/+ subscription is registered.
        this.clearSubackFallback();
        this.subackFallbackTimer = setTimeout(() => {
          this.subackFallbackTimer = null;
          this.markSubscribedAndReady();
        }, this.subackFallbackMs);
      }
      return;
    }

    if (packetType === 9) {
      // SUBACK — broker confirmed rooms/+ & query subscriptions are active.
      if (this.connected && body.byteLength >= 2) {
        this.clearSubackFallback();
        this.markSubscribedAndReady();
      }
      return;
    }

    if (packetType === 3) {
      // PUBLISH
      if (body.byteLength < 2) return;
      const topicLen = (body[0] << 8) | body[1];
      if (2 + topicLen > body.byteLength) return;
      const topic = bytesToUtf8(body.subarray(2, 2 + topicLen));
      const qos = (header >> 1) & 0x03;
      const payloadStart = 2 + topicLen + (qos > 0 ? 2 : 0);
      if (payloadStart > body.byteLength) return;
      const payloadText = bytesToUtf8(body.subarray(payloadStart));
      this.onPublish(topic, payloadText);
    }
  }
}

interface LobbyBeaconMessage {
  kind: 'announce' | 'withdraw' | 'query';
  fromId?: string;
  entry?: RoomDirectoryEntry;
  roomId?: string;
}

export interface WebRtcLobbyDirectoryOptions {
  iceServers: RTCIceServer[];
  mqttRelayUrls?: string[];
  nostrRelayUrls?: string[];
  strategies?: SignalingStrategyKind[];
  staleThresholdMs?: number;
  announceIntervalMs?: number;
  strategyLoader?: (kind: SignalingStrategyKind) => Promise<LoadedStrategy | null>;
  /** Optional WebSocket constructor override for direct MQTT pub/sub lobby discovery tests. */
  mqttWebSocketImpl?: MqttLobbyWebSocketConstructorLike;
}

export class WebRtcLobbyDirectory {
  private readonly options: WebRtcLobbyDirectoryOptions;
  private readonly instanceId = `wld_${bytesToHex(getRandomBytes(6))}`;
  private readonly rooms: Array<{
    kind: SignalingStrategyKind;
    room: TrysteroRoom;
    sendBeacon: ActionSender<string>;
  }> = [];
  private readonly mqttClients: DirectMqttLobbyClient[] = [];
  private readonly discovered = new Map<string, RoomDirectoryEntry>();
  private readonly listeners = new Set<(entries: RoomDirectoryEntry[]) => void>();
  private hostedEntry: RoomDirectoryEntry | null = null;
  private announceTimer: ReturnType<typeof setInterval> | null = null;
  private pruneTimer: ReturnType<typeof setInterval> | null = null;
  private started = false;

  constructor(options: WebRtcLobbyDirectoryOptions) {
    this.options = options;
  }

  subscribe(listener: (entries: RoomDirectoryEntry[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getDiscoveredRooms(): RoomDirectoryEntry[] {
    return Array.from(this.discovered.values());
  }

  async start(): Promise<void> {
    if (this.started) {
      this.queryNow();
      return;
    }
    this.started = true;

    // 1. Direct lightweight MQTT WebSocket pub/sub lobby channel (<200ms WAN discovery without WebRTC handshakes!)
    this.startDirectMqttLobbyClients();

    // 2. Trystero public lobby room fallback (requires WebCrypto subtle)
    if (isWebCryptoSubtleAvailable()) {
      const strategyKinds = this.options.strategies ?? ['mqtt', 'nostr'];
      const loader = this.options.strategyLoader ?? loadSignalingStrategy;
      const loaded = await Promise.all(strategyKinds.map((k) => loader(k)));
      const rtcPolyfill = getQuietRtcPeerConnectionCtor();

      for (const strat of loaded) {
        if (!strat) continue;
        const relayUrls =
          strat.kind === 'mqtt' ? this.options.mqttRelayUrls : this.options.nostrRelayUrls;
        try {
          const room = strat.joinRoom(
            {
              appId: TRYSTERO_APP_ID,
              rtcConfig: { iceServers: this.options.iceServers },
              ...(rtcPolyfill ? { rtcPolyfill } : {}),
              ...(relayUrls && relayUrls.length > 0 ? { relayUrls } : {}),
              relayRedundancy: Math.min(4, Math.max(2, relayUrls?.length ?? 3)),
            },
            PUBLIC_LOBBY_ROOM_ID
          );

          const [sendBeacon, onBeacon] = room.makeAction<string>('lobby-dir');
          onBeacon((rawJson) => {
            this.handleBeacon(rawJson);
          });
          room.onPeerJoin((peerId) => {
            if (this.hostedEntry) {
              const payload = JSON.stringify({
                kind: 'announce',
                fromId: this.instanceId,
                entry: { ...this.hostedEntry, lastSeenMs: Date.now() },
              } satisfies LobbyBeaconMessage);
              void sendBeacon(payload, peerId).catch(() => {});
            }
            const queryPayload = JSON.stringify({
              kind: 'query',
              fromId: this.instanceId,
            } satisfies LobbyBeaconMessage);
            void sendBeacon(queryPayload, peerId).catch(() => {});
          });
          this.rooms.push({ kind: strat.kind, room, sendBeacon });
        } catch {
          // Ignore individual strategy errors in public lobby discovery.
        }
      }
    }

    const announceMs = Math.max(1500, this.options.announceIntervalMs ?? 5000);
    this.announceTimer = setInterval(() => {
      this.broadcastHostedEntry();
    }, announceMs);

    const staleMs = Math.max(5000, this.options.staleThresholdMs ?? 15000);
    this.pruneTimer = setInterval(() => {
      this.pruneStale(staleMs);
    }, 3000);
  }

  /**
   * Immediately sends a lobby query probe over direct MQTT WebSocket & Trystero lobby rooms,
   * and re-broadcasts the hosted room entry if currently hosting publicly.
   */
  queryNow(): void {
    const queryMsg: LobbyBeaconMessage = { kind: 'query', fromId: this.instanceId };
    const serialized = JSON.stringify(queryMsg);
    for (const c of this.mqttClients) {
      c.reconnectIfNeeded();
      c.publish(MQTT_LOBBY_QUERY_TOPIC, serialized);
    }
    this.broadcastTrysteroMessage(queryMsg);
    if (this.hostedEntry) {
      this.broadcastHostedEntry();
    }
  }

  setHostedRoom(entry: RoomDirectoryEntry | null): void {
    const previousRoomId = this.hostedEntry?.roomId;
    this.hostedEntry = entry ? { ...entry, source: 'webrtc-public' } : null;

    if (previousRoomId && (!entry || entry.roomId !== previousRoomId)) {
      this.broadcastMessage({ kind: 'withdraw', fromId: this.instanceId, roomId: previousRoomId });
      this.discovered.delete(previousRoomId);
    }

    if (this.hostedEntry) {
      this.broadcastHostedEntry();
    }
    this.emit();
  }

  async stop(): Promise<void> {
    if (!this.started) return;
    this.started = false;

    if (this.hostedEntry) {
      this.broadcastMessage({ kind: 'withdraw', fromId: this.instanceId, roomId: this.hostedEntry.roomId });
      this.hostedEntry = null;
    }

    if (this.announceTimer !== null) {
      clearInterval(this.announceTimer);
      this.announceTimer = null;
    }
    if (this.pruneTimer !== null) {
      clearInterval(this.pruneTimer);
      this.pruneTimer = null;
    }

    for (const client of this.mqttClients) {
      client.close();
    }
    this.mqttClients.length = 0;

    const roomsToLeave = this.rooms.splice(0, this.rooms.length);
    for (const r of roomsToLeave) {
      try {
        const peers = r.room.getPeers?.();
        if (peers) {
          for (const pc of Object.values(peers)) {
            markPeerConnectionClosing(pc);
          }
        }
      } catch {
        // Ignore peer inspection errors during teardown.
      }
    }
    await Promise.all(
      roomsToLeave.map(async (r) => {
        try {
          await r.room.leave();
        } catch {
          // Ignore close errors.
        }
      })
    );
    this.discovered.clear();
  }

  private startDirectMqttLobbyClients(): void {
    const wsCtor: MqttLobbyWebSocketConstructorLike | undefined =
      this.options.mqttWebSocketImpl ??
      (this.options.strategyLoader === undefined &&
      typeof window !== 'undefined' &&
      typeof WebSocket !== 'undefined'
        ? (WebSocket as unknown as MqttLobbyWebSocketConstructorLike)
        : undefined);
    if (!wsCtor) return;

    const urls = (this.options.mqttRelayUrls ?? [])
      .filter((u) => typeof u === 'string' && (u.startsWith('wss://') || u.startsWith('ws://')))
      .slice(0, 3);
    for (const url of urls) {
      const client = new DirectMqttLobbyClient({
        url,
        wsCtor,
        clientId: `sm_${this.instanceId}_${bytesToHex(getRandomBytes(3))}`,
        onPublish: (_topic, payloadUtf8) => {
          this.handleBeacon(payloadUtf8);
        },
        onConnected: () => {
          client.publish(
            MQTT_LOBBY_QUERY_TOPIC,
            JSON.stringify({ kind: 'query', fromId: this.instanceId } satisfies LobbyBeaconMessage),
          );
          if (this.hostedEntry) {
            this.publishHostedToMqttClient(client, this.hostedEntry);
          }
        },
      });
      this.mqttClients.push(client);
      client.start();
    }
  }

  private publishHostedToMqttClient(client: DirectMqttLobbyClient, entry: RoomDirectoryEntry): void {
    const safeRoomSeg = entry.roomId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'room';
    const topic = `${MQTT_LOBBY_TOPIC_ROOT}/rooms/${safeRoomSeg}`;
    const payload = JSON.stringify({
      kind: 'announce',
      fromId: this.instanceId,
      entry: { ...entry, source: 'webrtc-public', lastSeenMs: Date.now() },
    } satisfies LobbyBeaconMessage);
    client.publish(topic, payload);
  }

  private broadcastHostedEntry(): void {
    if (!this.hostedEntry) return;
    const fresh: RoomDirectoryEntry = {
      ...this.hostedEntry,
      source: 'webrtc-public',
      lastSeenMs: Date.now(),
    };
    this.broadcastMessage({ kind: 'announce', fromId: this.instanceId, entry: fresh });
  }

  private broadcastTrysteroMessage(msg: LobbyBeaconMessage): void {
    const serialized = JSON.stringify(msg);
    for (const r of this.rooms) {
      void r.sendBeacon(serialized).catch(() => {});
    }
  }

  private broadcastMessage(msg: LobbyBeaconMessage): void {
    this.broadcastTrysteroMessage(msg);
    const serialized = JSON.stringify(msg);
    if (msg.kind === 'announce' && msg.entry) {
      const safeRoomSeg = msg.entry.roomId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'room';
      const topic = `${MQTT_LOBBY_TOPIC_ROOT}/rooms/${safeRoomSeg}`;
      for (const c of this.mqttClients) {
        c.reconnectIfNeeded();
        c.publish(topic, serialized, { allowBeforeSuback: true });
      }
    } else if (msg.kind === 'withdraw' && msg.roomId) {
      const safeRoomSeg = msg.roomId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'room';
      const topic = `${MQTT_LOBBY_TOPIC_ROOT}/rooms/${safeRoomSeg}`;
      for (const c of this.mqttClients) {
        c.publish(topic, serialized, { allowBeforeSuback: true });
      }
    } else if (msg.kind === 'query') {
      for (const c of this.mqttClients) {
        c.reconnectIfNeeded();
        c.publish(MQTT_LOBBY_QUERY_TOPIC, serialized);
      }
    }
  }

  private handleBeacon(rawJson: string): void {
    try {
      const parsed = JSON.parse(rawJson) as LobbyBeaconMessage;
      if (parsed.fromId && parsed.fromId === this.instanceId) return;
      if (parsed.kind === 'query') {
        if (this.hostedEntry) this.broadcastHostedEntry();
        return;
      }
      if (parsed.kind === 'withdraw' && typeof parsed.roomId === 'string') {
        if (this.discovered.delete(parsed.roomId)) {
          this.emit();
        }
        return;
      }
      if (
        parsed.kind === 'announce' &&
        parsed.entry &&
        typeof parsed.entry.roomId === 'string' &&
        typeof parsed.entry.roomCode === 'string'
      ) {
        if (this.hostedEntry && parsed.entry.roomId === this.hostedEntry.roomId) return;
        this.discovered.set(parsed.entry.roomId, {
          ...parsed.entry,
          source: 'webrtc-public',
          lastSeenMs: Date.now(),
        });
        this.emit();
      }
    } catch {
      // Ignore malformed beacon JSON.
    }
  }

  private pruneStale(staleMs: number): void {
    const now = Date.now();
    let changed = false;
    for (const [roomId, entry] of this.discovered.entries()) {
      if (now - entry.lastSeenMs > staleMs) {
        this.discovered.delete(roomId);
        changed = true;
      }
    }
    if (changed) {
      this.emit();
    }
  }

  private emit(): void {
    const snapshot = this.getDiscoveredRooms();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }
}
