import type { NatCandidateError, NatReport, StunProbeResult } from '@/contracts/NatTypes';
import { DEFAULT_STUN_URLS } from './TurnCredentialResolver';
import { safeNotifyListeners } from './multiplayer/roomShareAndDirectory';
import { OnlineNetworkWatcher } from './transport/ReconnectBackoff';
import { isGlobalIpv6, isIpv4Address, isPrivateOrLinkLocalIpv4 } from './transport/webRtcChannelHelpers';

export type { NatReport } from '@/contracts/NatTypes';

const PROBE_TIMEOUT_MS = 4500;
const SINGLE_REPLY_GRACE_MS = 150;
const CACHE_MS = 5 * 60_000;
const MAX_PARALLEL_PROBES = 4;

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

interface Gathering {
  finished: boolean;
  candidates: Observation[];
  errors: NatCandidateError[];
  elapsedMs: number;
  failure: string | null;
}

function gathering(): Gathering {
  return { finished: false, candidates: [], errors: [], elapsedMs: 0, failure: null };
}

function publicIPv4(address: string): boolean {
  if (address.toLowerCase().startsWith('::ffff:')) address = address.slice(7);
  if (!isIpv4Address(address) || isPrivateOrLinkLocalIpv4(address)) return false;
  const [a, b, c] = address.split('.').map(Number);
  // Shared address space, test networks, protocol assignments, multicast and reserved blocks.
  if (a === 0 || a >= 224 || (a === 100 && b >= 64 && b <= 127)) return false;
  if (a === 192 && ((b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) return false;
  if (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) return false;
  return !(a === 203 && b === 0 && c === 113);
}

function publicIPv6(address: string): boolean {
  if (!isGlobalIpv6(address) || !/^[23][0-9a-f]{3}:/i.test(address)) return false;
  try {
    const ip = new URL('http://[' + address + ']').hostname;
    return !/^\[(2001:db8:|3fff:[0-9a-f]{0,3}:)/i.test(ip);
  } catch {
    return false;
  }
}

function stunKey(url: string): string {
  const match = /^(stuns?):(\[[^\]]+\]|[^:/?\s@]+)(?::(\d+))?(?:\?.*)?$/.exec(url.toLowerCase());
  if (!match) return '';
  const [, scheme, hostname, portText] = match;
  const host = hostname.replace(/\.$/, '');
  const port = portText ? Number(portText) : scheme === 'stuns' ? 5349 : 3478;
  return host && validPort(port) ? scheme + ':' + host + ':' + port : '';
}

function isIPv4Reflection(c: Observation): boolean {
  return c.type === 'srflx' && c.protocol === 'udp' && isIpv4Address(c.address) &&
    c.address !== '0.0.0.0' && validPort(c.port);
}

/** A foundation is meaningful only within the common PeerConnection. Never compare isolated ports. */
function compareMappings(common: Gathering, urls: Set<string>, isolatedIPv4: Set<string>): boolean | null {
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
  if (!common.finished || common.failure || !reflections.length) return null;
  // Chromium may emit just one srflx for the same mapping through several STUN servers.
  const deduplicated = isolatedIPv4.size >= 2 && reflections.every((c) =>
    c.address === reflections[0].address && c.port === reflections[0].port);
  return deduplicated || [...sockets.values()].some((s) => s.servers.size >= 2) ? true : null;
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

function gather(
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

interface ProbeConfig {
  stunUrls: string[];
  turnServers: RTCIceServer[];
}

function splitServers(iceServers: RTCIceServer[]): ProbeConfig {
  const stunUrls = new Set<string>();
  const turnServers: RTCIceServer[] = [];
  for (const server of iceServers) {
    const urls = [server.urls].flat().filter((url) => typeof url === 'string').map((url) => url.trim());
    const turn = urls.filter((url) => /^turns?:/i.test(url));
    if (turn.length) turnServers.push({ urls: turn, username: server.username, credential: server.credential });
    for (const url of urls) {
      if (/^stuns?:/i.test(url)) stunUrls.add(url);
    }
  }
  return { stunUrls: stunUrls.size ? [...stunUrls] : [...DEFAULT_STUN_URLS], turnServers };
}

function buildReport(
  stunUrls: string[], common: Gathering, isolated: Gathering[], turn: Gathering | null, probing: boolean,
): NatReport {
  const all = [common, ...isolated];
  const candidates = all.flatMap((g) => g.candidates);
  const publicHost = candidates.some((c) => c.type === 'host' && publicIPv4(c.address));
  const isolatedIPv4 = new Set(stunUrls.filter((_, i) => isolated[i].candidates.some(isIPv4Reflection)).map(stunKey));
  const mappingConsistent = compareMappings(common, new Set(stunUrls.map(stunKey)), isolatedIPv4);
  const reachableIPv4 = new Set(isolatedIPv4);
  for (const c of common.candidates) {
    if (isIPv4Reflection(c) && stunKey(c.url)) reachableIPv4.add(stunKey(c.url));
  }
  const stunResults = stunUrls.map((url, i): StunProbeResult => {
    const single = isolated[i];
    // Prefer the shared endpoint for display, so the displayed ports describe the comparison.
    const key = stunKey(url);
    const sharedForServer = common.candidates.filter((c) => key && stunKey(c.url) === key);
    const replies = [...sharedForServer, ...single.candidates].filter((c) => c.type === 'srflx');
    const reply = replies.find((c) => isIpv4Address(c.address)) ?? replies[0];
    const failure = single.errors[0];
    return {
      url, reachable: Boolean(reply),
      elapsedMs: reply?.elapsedMs ?? single.elapsedMs,
      address: reply?.address ?? null,
      port: reply?.port ?? null,
      error: reply || !single.finished ? null : failure ? failure.errorCode + ' ' + failure.errorText : single.failure ?? 'no-srflx',
    };
  });
  const errors = new Map<string, NatCandidateError>();
  if (turn) all.push(turn);
  for (const gathering of all) {
    for (const error of gathering.errors) {
      if (error.errorCode === 701 && /STUN host lookup received error/i.test(error.errorText) &&
          reachableIPv4.has(stunKey(error.url))) continue;
      errors.set(JSON.stringify(error), error);
    }
  }
  return {
    probing,
    natType: mappingConsistent === false ? 'symmetric' : publicHost || mappingConsistent ? 'cone' : 'unknown',
    stunResults,
    hasPublicIPv6: candidates.some((c) => (c.type === 'host' || c.type === 'srflx') && publicIPv6(c.address)),
    relayAvailable: turn ? turn.candidates.some((c) => c.type === 'relay') : null,
    mappingConsistent,
    iceCandidateErrors: [...errors.values()],
    measuredAtMs: Date.now(),
  };
}

async function probe(
  { stunUrls, turnServers }: ProbeConfig, signal: AbortSignal, onProgress: (report: NatReport) => void,
): Promise<NatReport> {
  const servers = stunUrls.filter(stunKey).map((urls) => ({ urls }));
  const common = gathering();
  const isolated = stunUrls.map((url) => servers.length === 1 && stunKey(url) ? common : gathering());
  const turn = turnServers.length ? gathering() : null;
  const stun = new AbortController();
  const cancel = () => stun.abort();
  signal.addEventListener('abort', cancel, { once: true });
  const publish = () => {
    if (signal.aborted) return;
    const report = buildReport(stunUrls, common, isolated, turn, true);
    // One socket with different mappings is conclusive. Leave an independent TURN check running.
    if (report.natType === 'symmetric') stun.abort();
    onProgress(report);
  };
  let index = 0;
  async function measureServers() {
    while (index < stunUrls.length) {
      const i = index++;
      const url = stunUrls[i];
      if (!stunKey(url)) {
        isolated[i].finished = true;
        isolated[i].failure = 'invalid-url';
      } else if (isolated[i] !== common) {
        await gather([{ urls: url }], stun.signal, isolated[i], publish);
      }
    }
  }
  try {
    await Promise.all([
      gather(servers, stun.signal, common, publish),
      turn && gather(turnServers, signal, turn, publish, true),
      ...Array.from({ length: Math.min(MAX_PARALLEL_PROBES, stunUrls.length) }, measureServers),
    ]);
    return buildReport(stunUrls, common, isolated, turn, false);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

export class NatTypeDetector {
  private readonly liveListeners = new Set<(report: NatReport | null) => void>();
  private liveSnapshot: NatReport | null = null;
  private readonly listeners = new Set<(report: NatReport) => void>();
  private readonly cache = new Map<string, NatReport>();
  private snapshot: NatReport | null = null;
  private config: ProbeConfig | null = null;
  private pending: { key: string; task: Promise<NatReport>; controller: AbortController } | null = null;
  private watcher: OnlineNetworkWatcher | null = null;
  private connection?: EventTarget;

  /** Room subscribers only receive completed results. Diagnostic views opt in to live progress. */
  getSnapshot(mode: 'result' | 'live' = 'result'): NatReport | null {
    return mode === 'live' ? this.liveSnapshot : this.snapshot;
  }

  subscribe(listener: (report: NatReport) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  subscribeLive(listener: (report: NatReport | null) => void): () => void {
    this.liveListeners.add(listener);
    return () => this.liveListeners.delete(listener);
  }

  detect(iceServers: RTCIceServer[], force = false): Promise<NatReport> {
    if (!this.watcher) {
      this.watcher = new OnlineNetworkWatcher({ onOnline: this.refresh, onOffline: this.invalidate });
      this.connection = (globalThis.navigator as Navigator & { connection?: EventTarget } | undefined)?.connection;
      this.connection?.addEventListener('change', this.refresh);
    }
    return this.start(splitServers(iceServers), force);
  }

  private start(config: ProbeConfig, force: boolean): Promise<NatReport> {
    const key = JSON.stringify(config);
    if (!force && this.pending?.key === key) return this.pending.task;
    this.pending?.controller.abort();
    this.pending = null;
    this.config = config;
    const cached = this.cache.get(key);
    if (!force && cached && Date.now() - cached.measuredAtMs < CACHE_MS) {
      if (cached !== this.snapshot) this.publish(cached);
      return Promise.resolve(cached);
    }
    this.snapshot = null;
    this.updateLive(null);
    const controller = new AbortController();
    const task = probe(config, controller.signal, (report) => this.publish(report)).catch((error): NatReport => {
      const reason = error instanceof Error ? error.name : 'unsupported';
      return {
        natType: 'unknown', measuredAtMs: Date.now(), mappingConsistent: null,
        hasPublicIPv6: false, relayAvailable: config.turnServers.length ? false : null,
        iceCandidateErrors: [],
        stunResults: config.stunUrls.map((url) => ({
          url, reachable: false, elapsedMs: 0, address: null, port: null, error: reason,
        })),
      };
    }).then((report) => {
      if (controller.signal.aborted) return report;
      this.pending = null;
      this.cache.delete(key);
      if (this.cache.size >= 4) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, report);
      this.publish(report);
      return report;
    });
    this.pending = { key, task, controller };
    return task;
  }

  private updateLive(report: NatReport | null): void {
    if (this.liveSnapshot === report) return;
    this.liveSnapshot = report;
    safeNotifyListeners(this.liveListeners, (listener) => listener(report));
  }

  private publish(report: NatReport): void {
    this.updateLive(report);
    if (report.probing) return;
    this.snapshot = report;
    safeNotifyListeners(this.listeners, (listener) => listener(report));
  }

  private readonly invalidate = () => {
    this.pending?.controller.abort();
    this.pending = null;
    this.cache.clear();
    this.snapshot = null;
    this.updateLive(null);
  };

  private readonly refresh = () => {
    this.invalidate();
    if (this.config && globalThis.navigator?.onLine !== false) void this.start(this.config, true);
  };

  dispose(): void {
    this.invalidate();
    this.watcher?.dispose();
    this.watcher = null;
    this.connection?.removeEventListener('change', this.refresh);
    this.config = null;
    this.listeners.clear();
    this.liveListeners.clear();
  }
}

export const natTypeDetector = new NatTypeDetector();
