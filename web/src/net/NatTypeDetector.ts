import type { NatType, StunServer } from '@/contracts/NatTypes';
import { classifyNat, DEFAULT_STUN_SERVERS, isStunUrl, probeStun, type ProbeResult } from './StunProbe';

const key = 'simmaster.stun.v1';
function readServers(): StunServer[] {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? 'null');
    if (Array.isArray(saved) && saved.every(s => typeof s?.enabled === 'boolean' && isStunUrl(s.url))) return saved;
  } catch { /* Storage may be disabled. */ }
  return DEFAULT_STUN_SERVERS;
}

interface NatSnapshot {
  natType: NatType;
  testing: boolean;
  measured: boolean;
  ipv6: boolean;
}
const empty: NatSnapshot = { natType: 'unknown', measured: false, testing: false, ipv6: false };

/** Shared by lobby, room and tools. Retain only the classification, never raw addresses. */
export class NatTypeDetector {
  private state = empty;
  private readonly listeners = new Set<() => void>();
  private active?: AbortController;
  private readonly connection = (globalThis.navigator as Navigator & { connection?: EventTarget })?.connection;
  constructor(private servers = readServers(), private readonly probe = probeStun) {}
  snapshot = () => this.state;
  configuration = () => this.servers;
  urls = () => this.servers.filter(server => server.enabled).map(server => server.url);
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };
  private publish(state: NatSnapshot) {
    this.state = state;
    this.listeners.forEach(listener => listener());
  }
  save(servers: StunServer[]) {
    localStorage.setItem(key, JSON.stringify(servers));
    this.servers = servers;
    this.changed();
  }
  private readonly offline = () => {
    this.active?.abort();
    this.active = undefined;
    this.publish(empty);
  };
  private readonly changed = () => {
    this.offline();
    this.ensure();
  };
  ensure() {
    globalThis.addEventListener?.('online', this.changed);
    globalThis.addEventListener?.('offline', this.offline);
    this.connection?.addEventListener('change', this.changed);
    if (this.state.testing || this.state.natType !== 'unknown' || globalThis.navigator?.onLine === false) return;
    void this.measure(this.urls());
  }
  stop() {
    globalThis.removeEventListener?.('online', this.changed);
    globalThis.removeEventListener?.('offline', this.offline);
    this.connection?.removeEventListener('change', this.changed);
    this.offline();
  }
  async measure(urls: string[], onResult?: (url: string, result: ProbeResult) => void) {
    this.active?.abort();
    const controller = this.active = new AbortController();
    const { signal } = controller;
    this.publish({ ...this.state, testing: true });
    const singles = new Map<string, ProbeResult>();
    const [shared] = await Promise.all([
      this.probe(urls.length > 1 ? urls : [], signal),
      ...urls.map(async url => {
        const result = await this.probe([url], signal);
        if (signal.aborted) return;
        singles.set(url, result);
        onResult?.(url, result);
      }),
    ]);
    if (signal.aborted) return;
    this.active = undefined;
    const ipv6 = [shared, ...singles.values()].some(r => r.mappings.some(m => m.address.includes(':')));
    this.publish({ natType: classifyNat(shared.mappings, singles), ipv6, measured: true, testing: false });
  }
}

export const natDetector = new NatTypeDetector();
