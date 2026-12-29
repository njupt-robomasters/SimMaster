import type { NatCandidateError, NatReport, StunProbeResult } from '@/contracts/NatTypes';
import { DEFAULT_STUN_URLS } from './TurnCredentialResolver';
import { safeNotifyListeners } from './multiplayer/roomShareAndDirectory';
import { OnlineNetworkWatcher } from './transport/ReconnectBackoff';
import { isIpv4Address } from './transport/webRtcChannelHelpers';

export type { NatReport } from '@/contracts/NatTypes';

import {
  type Gathering, compareMappings, gather, gathering, isIPv4Reflection, publicIPv4, publicIPv6, stunKey,
} from './transport/StunGathering';

const CACHE_MS = 5 * 60_000;
const UNKNOWN_CACHE_MS = 15_000;
const HEDGE_MS = 250;

interface SharedProbe {
  state: Gathering;
  keys: Set<string>;
}

interface ProbeConfig {
  stunUrls: string[];
  turnServers: RTCIceServer[];
  relay?: { endpoint: string; servers: Promise<RTCIceServer[]> };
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
  stunUrls: string[], shared: SharedProbe[], isolated: Gathering[], turn: Gathering | null, probing: boolean,
): NatReport {
  const all = [...shared.map(s => s.state), ...isolated];
  const candidates = all.flatMap((g) => g.candidates);
  const publicHost = candidates.some((c) => c.type === 'host' && publicIPv4(c.address));
  const isolatedIPv4 = new Set(stunUrls.filter((_, i) => isolated[i].candidates.some(isIPv4Reflection)).map(stunKey));
  const results = shared.map(({ state, keys }) =>
    compareMappings(state, keys, new Set([...isolatedIPv4].filter(key => keys.has(key)))));
  const mappingConsistent = results.includes(false) ? false : results.includes(true) ? true : null;
  const common = shared.flatMap(s => s.state.candidates);
  const reachableIPv4 = new Set(isolatedIPv4);
  for (const c of common) {
    if (isIPv4Reflection(c) && stunKey(c.url)) reachableIPv4.add(stunKey(c.url));
  }
  const stunResults = stunUrls.map((url, i): StunProbeResult => {
    const single = isolated[i];
    // Prefer the shared endpoint for display, so the displayed ports describe the comparison.
    const key = stunKey(url);
    const sharedForServer = common.filter((c) => key && stunKey(c.url) === key);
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
  const natType = mappingConsistent === false ? 'symmetric' : publicHost || mappingConsistent ? 'cone' : 'unknown';
  return {
    probing, natType,
    ...(natType === 'unknown' && !probing ? {
      missingEvidence: !reachableIPv4.size ? 'no-reply' : reachableIPv4.size === 1 ? 'single-server' : 'no-common-socket',
    } as const : {}),
    relayPending: Boolean(turn && !turn.finished),
    stunResults,
    hasPublicIPv6: candidates.some((c) => (c.type === 'host' || c.type === 'srflx') && publicIPv6(c.address)),
    relayAvailable: turn ? turn.candidates.some((c) => c.type === 'relay') : null,
    mappingConsistent,
    iceCandidateErrors: [...errors.values()],
    measuredAtMs: Date.now(),
  };
}

function probeOrder(urls: string[], previous?: NatReport): number[] {
  const timings = new Map(previous?.stunResults.filter(s => s.reachable).map(s => [s.url, s.elapsedMs]));
  const sorted = urls.map((_, i) => i).filter(i => stunKey(urls[i]))
    .sort((a, b) => (timings.get(urls[a]) ?? Infinity) - (timings.get(urls[b]) ?? Infinity));
  const hosts = new Set<string>();
  const distinct: number[] = [], remaining: number[] = [];
  for (const i of sorted) {
    const host = stunKey(urls[i]).replace(/^stuns?:|:\d+$/g, '');
    (hosts.has(host) ? remaining : distinct).push(i);
    hosts.add(host);
  }
  return [...distinct, ...remaining];
}

function waitForHedge(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => {
    const timer = setTimeout(finish, HEDGE_MS);
    function finish() {
      signal.removeEventListener('abort', finish);
      clearTimeout(timer);
      resolve();
    }
    signal.addEventListener('abort', finish, { once: true });
  });
}

async function probe(
  { stunUrls, turnServers, relay }: ProbeConfig, signal: AbortSignal, onProgress: (report: NatReport) => void,
  onTurn: (report: NatReport) => void, full: boolean, previous?: NatReport,
): Promise<NatReport> {
  const order = probeOrder(stunUrls, previous);
  const shared: SharedProbe[] = [];
  const isolated = stunUrls.map(url => {
    const state = gathering();
    if (!stunKey(url)) { state.failure = 'invalid-url'; state.finished = true; }
    return state;
  });
  let turn = turnServers.length || relay ? gathering() : null;
  const stun = new AbortController();
  const cancel = () => stun.abort();
  signal.addEventListener('abort', cancel, { once: true });
  const report = (probing: boolean) => buildReport(stunUrls, shared, isolated, turn, probing);
  const publish = () => {
    if (signal.aborted || stun.signal.aborted) return;
    const current = report(true);
    onProgress(current);
    if (current.mappingConsistent !== null) stun.abort();
  };
  let settled = false;
  if (turn) {
    const checkRelay = async () => {
      const servers = relay ? splitServers(await relay.servers.catch(() => [])).turnServers : turnServers;
      if (!servers.length || signal.aborted) { turn = null; return; }
      if (turn) await gather(servers, signal, turn, () => {}, true);
    };
    void checkRelay().then(() => {
      if (signal.aborted) return;
      if (settled) onTurn(report(false));
      else publish();
    });
  }
  const jobs: Promise<void>[] = [];
  function launch(indices: number[], newServers: number[]): void {
    // ICE cannot add a server to a completed gathering without restarting it. Keep each
    // comparison on a single connection, even after a hedge starts a new generation.
    if (indices.length > 1) {
      const state = gathering();
      shared.push({ state, keys: new Set(indices.map(i => stunKey(stunUrls[i]))) });
      jobs.push(gather(indices.map(i => ({ urls: stunUrls[i] })), stun.signal, state, publish));
    }
    for (const i of newServers) {
      jobs.push(gather([{ urls: stunUrls[i] }], stun.signal, isolated[i], publish));
    }
  }
  try {
    const first = order.slice(0, 2);
    launch(first, first);
    const cap = Math.min(order.length, full ? 4 : 3);
    for (let i = 2; i < cap && !stun.signal.aborted; i++) {
      if (typeof RTCPeerConnection !== 'undefined') await waitForHedge(stun.signal);
      if (stun.signal.aborted) break;
      launch(order.slice(0, i + 1), [order[i]]);
    }
    await Promise.all(jobs);
    for (const state of isolated) {
      if (!state.finished) {
        state.finished = true;
        state.failure = typeof RTCPeerConnection === 'undefined' ? 'unsupported' : 'cancelled';
      }
    }
    settled = true;
    return report(false);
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
  private pending: { key: string; task: Promise<NatReport> } | null = null;
  private active: AbortController | null = null;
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

  detect(iceServers: RTCIceServer[], force = false, relay?: ProbeConfig['relay']): Promise<NatReport> {
    if (!this.watcher) {
      this.watcher = new OnlineNetworkWatcher({ onOnline: this.refresh, onOffline: this.invalidate });
      this.connection = (globalThis.navigator as Navigator & { connection?: EventTarget } | undefined)?.connection;
      this.connection?.addEventListener('change', this.refresh);
    }
    return this.start({ ...splitServers(iceServers), relay }, force);
  }

  private start(config: ProbeConfig, force: boolean): Promise<NatReport> {
    const key = JSON.stringify(config);
    if (!force && this.pending?.key === key) return this.pending.task;
    const cached = this.cache.get(key);
    if (!force && cached?.relayPending && cached === this.snapshot) return Promise.resolve(cached);
    this.active?.abort();
    this.active = null;
    this.pending = null;
    this.config = config;
    if (!force && cached && !cached.relayPending && Date.now() - cached.measuredAtMs < (cached.natType === 'unknown' ? UNKNOWN_CACHE_MS : CACHE_MS)) {
      if (cached !== this.snapshot) this.publish(cached);
      return Promise.resolve(cached);
    }
    this.snapshot = null;
    this.updateLive(null);
    const controller = new AbortController();
    this.active = controller;
    let settledTurn: NatReport | undefined;
    const updateRelay = (report: NatReport) => {
      if (controller.signal.aborted) return;
      settledTurn = report;
      if (this.pending) return;
      this.cache.set(key, report);
      this.snapshot = report;
      this.updateLive(report);
    };
    const task = probe(config, controller.signal, report => this.publish(report), updateRelay, force, cached)
    .catch((error): NatReport => {
      const reason = error instanceof Error ? error.name : 'unsupported';
      return {
        natType: 'unknown', measuredAtMs: Date.now(), mappingConsistent: null,
        hasPublicIPv6: false, relayAvailable: config.turnServers.length ? false : null,
        iceCandidateErrors: [],
        stunResults: config.stunUrls.map((url) => ({
          url, reachable: false, elapsedMs: 0, address: null, port: null, error: reason,
        })),
      };
    }).then((initial) => {
      const report = settledTurn ?? initial;
      if (controller.signal.aborted) return report;
      this.pending = null;
      this.cache.delete(key);
      if (this.cache.size >= 4) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(key, report);
      this.publish(report);
      return report;
    });
    this.pending = { key, task };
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
    this.active?.abort();
    this.active = null;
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
