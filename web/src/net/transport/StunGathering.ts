import type { NatCandidateError } from '@/contracts/NatTypes';
import { isGlobalIpv6, isIpv4Address, isPrivateOrLinkLocalIpv4 } from './webRtcChannelHelpers';

const PROBE_TIMEOUT_MS = 4500;
const SINGLE_REPLY_GRACE_MS = 150;

interface Observation {
  type: string;
  foundation: string;
  address: string;
  port: number;
  protocol: string;
  relatedAddress: string;
  relatedPort: number;
  url: string;
  elapsedMs: number;
}

export interface Gathering {
  finished: boolean;
  candidates: Observation[];
  errors: NatCandidateError[];
  elapsedMs: number;
  failure: string | null;
}

export function gathering(): Gathering {
  return { finished: false, candidates: [], errors: [], elapsedMs: 0, failure: null };
}

export function publicIPv4(address: string): boolean {
  if (address.toLowerCase().startsWith('::ffff:')) address = address.slice(7);
  if (!isIpv4Address(address) || isPrivateOrLinkLocalIpv4(address)) return false;
  const [a, b, c] = address.split('.').map(Number);
  // Shared address space, test networks, protocol assignments, multicast and reserved blocks.
  if (a === 0 || a >= 224 || (a === 100 && b >= 64 && b <= 127)) return false;
  if (a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  return !(a === 203 && b === 0 && c === 113);
}

export function publicIPv6(address: string): boolean {
  if (!isGlobalIpv6(address) || !/^[23][0-9a-f]{3}:/i.test(address)) return false;
  try {
    const ip = new URL('http://[' + address + ']').hostname;
    return !/^\[(2001:db8:|3fff:[0-9a-f]{0,3}:)/i.test(ip);
  } catch {
    return false;
  }
}

export function stunKey(url: string): string {
  const match = /^(stuns?):(\[[^\]]+\]|[^:/?\s@]+)(?::(\d+))?(?:\?.*)?$/.exec(url.toLowerCase());
  if (!match) return '';
  const [, scheme, hostname, portText] = match;
  const host = hostname.replace(/\.$/, '');
  const port = portText ? Number(portText) : scheme === 'stuns' ? 5349 : 3478;
  return host && validPort(port) ? scheme + ':' + host + ':' + port : '';
}

export function isIPv4Reflection(c: Observation): boolean {
  return c.type === 'srflx' && c.protocol === 'udp' && isIpv4Address(c.address) &&
    c.address !== '0.0.0.0' && validPort(c.port);
}

/** A foundation is meaningful only within the common PeerConnection. Never compare isolated ports. */
export function compareMappings(common: Gathering, urls: Set<string>, isolatedIPv4: Set<string>): boolean | null {
  const sockets = new Map<string, { endpoint: string; servers: Set<string> }>();
  const reflections = common.candidates.filter(isIPv4Reflection);
  for (const c of reflections) {
    const socket = isIpv4Address(c.relatedAddress) && c.relatedAddress !== '0.0.0.0' && validPort(c.relatedPort)
      ? c.relatedAddress + ':' + c.relatedPort
      : c.foundation && 'foundation:' + c.foundation;
    if (!socket) continue;
    const endpoint = c.address + ':' + c.port;
    const previous = sockets.get(socket);
    if (previous && previous.endpoint !== endpoint) return false;
    const servers = previous?.servers ?? new Set<string>();
    const key = stunKey(c.url);
    if (key && urls.has(key)) servers.add(key);
    sockets.set(socket, { endpoint, servers });
  }
  // Two independently attributed replies from one socket are sufficient. Completion can lag
  // by a full timeout on an unrelated interface. Only implicit duplicate suppression needs it.
  if ([...sockets.values()].some(s => s.servers.size >= 2)) return true;
  if (!common.finished || common.failure || !reflections.length) return null;
  // Chromium may emit just one srflx for the same mapping through several STUN servers.
  const deduplicated = isolatedIPv4.size >= 2 && reflections.every((c) =>
    c.address === reflections[0].address && c.port === reflections[0].port);
  return deduplicated ? true : null;
}

function validPort(port: number): boolean {
  return Number.isInteger(port) && port > 0 && port <= 65535;
}

function observe(candidate: RTCIceCandidate, elapsedMs: number, eventUrl?: string): Observation {
  const fields = candidate.candidate?.split(/\s+/) ?? [];
  const relatedAddress = fields.indexOf('raddr');
  const relatedPort = fields.indexOf('rport');
  return {
    type: candidate.type ?? fields[7],
    foundation: candidate.foundation || /^(?:a=)?candidate:(.+)$/i.exec(fields[0])?.[1] || '',
    address: candidate.address ?? fields[4] ?? '',
    port: candidate.port ?? Number(fields[5]),
    protocol: (candidate.protocol ?? fields[2] ?? '').toLowerCase(),
    relatedAddress: candidate.relatedAddress ?? (relatedAddress > 0 ? fields[relatedAddress + 1] : ''),
    relatedPort: candidate.relatedPort ?? (relatedPort > 0 ? Number(fields[relatedPort + 1]) : 0),
    url: (candidate as RTCIceCandidate & { url?: string }).url || eventUrl || '',
    elapsedMs,
  };
}

/** Some browsers only expose the source STUN URL in local-candidate stats. */
function addStats(candidates: Observation[], report: RTCStatsReport, elapsedMs: number): void {
  const events = candidates.filter((c) => c.type === 'srflx');
  report.forEach((s) => {
    if (s.type !== 'local-candidate' || s.candidateType !== 'srflx' || !s.url) return;
    const address = s.address ?? s.ip;
    if (!address || !validPort(s.port)) return;
    const matches = events.filter((c) => c.address === address && c.port === s.port);
    // A unique local socket must be identifiable even when two interfaces share the same public IP.
    const base = matches.length === 1 ? matches[0] : undefined;
    candidates.push({
      type: 'srflx', address, port: s.port, protocol: (s.protocol ?? base?.protocol ?? '').toLowerCase(),
      foundation: s.foundation || base?.foundation || '',
      relatedAddress: s.relatedAddress ?? base?.relatedAddress ?? '',
      relatedPort: s.relatedPort ?? base?.relatedPort ?? 0,
      url: s.url, elapsedMs: base?.elapsedMs ?? elapsedMs,
    });
  });
}

export function gather(
  iceServers: RTCIceServer[], signal: AbortSignal, state: Gathering, onProgress: () => void, relayOnly = false,
): Promise<void> {
  const { candidates, errors } = state;
  const started = performance.now();
  const elapsed = () => Math.round(performance.now() - started);
  return new Promise((resolve) => {
    let pc: RTCPeerConnection | undefined;
    let grace: ReturnType<typeof setTimeout> | undefined;
    let readingStats = false;
    const cancel = () => finish('cancelled');
    // Optional stats may lag an already completed ICE gathering. Keep its events usable.
    const timer = setTimeout(() => finish(readingStats ? null : 'timeout'), PROBE_TIMEOUT_MS);
    function finish(failure: string | null = null): void {
      if (state.finished) return;
      state.finished = true;
      state.failure = failure;
      state.elapsedMs = elapsed();
      clearTimeout(grace);
      clearTimeout(timer);
      signal.removeEventListener('abort', cancel);
      if (pc) {
        pc.onicecandidate = null;
        pc.onicecandidateerror = null;
        pc.onicegatheringstatechange = null;
        pc.close();
      }
      resolve();
      if (failure !== 'cancelled') onProgress();
    }
    async function complete(): Promise<void> {
      if (state.finished || readingStats) return;
      readingStats = true;
      if (pc && iceServers.length > 1 && !relayOnly && typeof pc.getStats === 'function') {
        try {
          const stats = await pc.getStats();
          if (!state.finished) addStats(candidates, stats, elapsed());
        } catch {
          // Candidate events are still usable when local stats are unavailable.
        }
      }
      finish();
    }
    if (signal.aborted) return cancel();
    if (typeof RTCPeerConnection === 'undefined') return finish('unsupported');
    signal.addEventListener('abort', cancel, { once: true });
    try {
      pc = new RTCPeerConnection({ iceServers, iceTransportPolicy: relayOnly ? 'relay' : 'all' });
      pc.onicecandidateerror = ({ url, errorCode, errorText }) => {
        errors.push({ url, errorCode, errorText });
      };
      pc.onicecandidate = (event) => {
        if (!event.candidate) {
          void complete();
          return;
        }
        if (event.candidate.candidate === '') return;
        const candidate = observe(event.candidate, elapsed(), (event as { url?: string }).url);
        if (!candidate.address || !validPort(candidate.port)) return;
        candidates.push(candidate);
        if (relayOnly && candidate.type === 'relay') return finish();
        if (candidate.type !== 'srflx' && candidate.type !== 'host') return;
        if (iceServers.length === 1 && !grace && isIPv4Reflection(candidate)) {
          // Allow a second interface or IPv6 response without waiting for an idle server.
          grace = setTimeout(() => finish(), SINGLE_REPLY_GRACE_MS);
        }
        if (candidate.type === 'srflx' || publicIPv4(candidate.address) || publicIPv6(candidate.address)) onProgress();
      };
      pc.onicegatheringstatechange = () => {
        if (pc?.iceGatheringState === 'complete') void complete();
      };
      pc.createDataChannel('diagnostics');
      void pc.createOffer().then((offer) => {
        if (!state.finished) return pc?.setLocalDescription(offer);
      }).catch((error) => finish(error instanceof Error ? error.name : 'no-srflx'));
    } catch (error) {
      finish(error instanceof Error && error.name === 'SyntaxError' ? 'invalid-url' : 'unsupported');
    }
  });
}
