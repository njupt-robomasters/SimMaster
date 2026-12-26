import type { DataChannelIndex, PeerConnectionPath } from '@/contracts';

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

export function toUint8Array(data: unknown): Uint8Array | null {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return null;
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

export function registerQuietDataChannel(pc: object | undefined, dc: RTCDataChannel): void {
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

export function silenceAndDetachDataChannel(dc: RTCDataChannel | undefined, closeChannel: boolean): void {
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

export function markPeerConnectionClosing(pc: object | undefined): void {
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
 * Builds an `RTCPeerConnection` subclass so all internal and negotiated
 * `RTCDataChannel`s suppress benign SCTP close aborts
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

const quietCtorCache = new WeakMap<typeof RTCPeerConnection, typeof RTCPeerConnection>();

export function getQuietRtcPeerConnectionCtor(
  overrideBase?: typeof RTCPeerConnection,
): typeof RTCPeerConnection | undefined {
  const base =
    overrideBase ??
    (typeof globalThis !== 'undefined' && typeof globalThis.RTCPeerConnection === 'function'
      ? globalThis.RTCPeerConnection
      : undefined);
  if (!base) return undefined;
  let cached = quietCtorCache.get(base);
  if (!cached) {
    cached = createQuietRtcPeerConnectionClass(base);
    quietCtorCache.set(base, cached);
  }
  return cached;
}
