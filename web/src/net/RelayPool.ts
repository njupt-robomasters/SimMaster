import type { RelayEndpointConfig } from '@/contracts';

export const RELAY_POOL_STORAGE_KEY = 'simmaster.relays.v1';

export const DEFAULT_RELAY_ENDPOINTS: readonly RelayEndpointConfig[] = [
  {
    id: 'mqtt-emqx',
    kind: 'mqtt',
    url: 'wss://broker.emqx.io:8084/mqtt',
    enabled: true,
    latencyMs: null,
    status: 'unknown',
  },
  {
    id: 'mqtt-hivemq',
    kind: 'mqtt',
    url: 'wss://broker.hivemq.com:8884/mqtt',
    enabled: true,
    latencyMs: null,
    status: 'unknown',
  },
  {
    id: 'mqtt-mosquitto',
    kind: 'mqtt',
    url: 'wss://test.mosquitto.org:8081/mqtt',
    enabled: true,
    latencyMs: null,
    status: 'unknown',
  },
  {
    id: 'nostr-damus',
    kind: 'nostr',
    url: 'wss://relay.damus.io',
    enabled: true,
    latencyMs: null,
    status: 'unknown',
  },
  {
    id: 'nostr-noslol',
    kind: 'nostr',
    url: 'wss://nos.lol',
    enabled: true,
    latencyMs: null,
    status: 'unknown',
  },
  {
    id: 'nostr-yabu',
    kind: 'nostr',
    url: 'wss://yabu.me/v2',
    enabled: true,
    latencyMs: null,
    status: 'unknown',
  },
  {
    id: 'nostr-nostrband',
    kind: 'nostr',
    url: 'wss://relay.nostr.band',
    enabled: true,
    latencyMs: null,
    status: 'unknown',
  },
  {
    id: 'nostr-primal',
    kind: 'nostr',
    url: 'wss://relay.primal.net',
    enabled: true,
    latencyMs: null,
    status: 'unknown',
  },
];

export interface WebSocketLike {
  readonly readyState: number;
  onopen: ((ev: unknown) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  close(code?: number, reason?: string): void;
}

export type WebSocketConstructorLike = new (
  url: string,
  protocols?: string | string[]
) => WebSocketLike;

export interface ProbeRelayOptions {
  timeoutMs?: number;
  WebSocketImpl?: WebSocketConstructorLike;
  nowFn?: () => number;
}

export function normalizeRelayUrl(url: string): string {
  const trimmed = url.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid relay URL: "${url}"`);
  }
  if (parsed.protocol !== 'wss:' && parsed.protocol !== 'ws:') {
    throw new Error(`Relay URL must use wss:// or ws:// protocol: "${url}"`);
  }
  return parsed.toString().replace(/\/$/, parsed.pathname === '/' ? '' : '/');
}

function cloneEndpoints(list: readonly RelayEndpointConfig[]): RelayEndpointConfig[] {
  return list.map((item) => ({ ...item }));
}

function defaultNowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Measures real WebSocket handshake latency against a signaling relay endpoint.
 * Returns updated `RelayEndpointConfig` with `status: 'online' | 'offline'` and `latencyMs`.
 */
export async function probeRelay(
  endpoint: RelayEndpointConfig,
  options: ProbeRelayOptions = {}
): Promise<RelayEndpointConfig> {
  const timeoutMs = Math.max(500, options.timeoutMs ?? 4500);
  const nowFn = options.nowFn ?? defaultNowMs;
  const WsCtor =
    options.WebSocketImpl ??
    (typeof WebSocket !== 'undefined'
      ? (WebSocket as unknown as WebSocketConstructorLike)
      : undefined);

  if (!WsCtor) {
    return {
      ...endpoint,
      status: 'offline',
      latencyMs: null,
    };
  }

  let normalizedUrl: string;
  try {
    normalizedUrl = normalizeRelayUrl(endpoint.url);
  } catch {
    return {
      ...endpoint,
      status: 'offline',
      latencyMs: null,
    };
  }

  const startMs = nowFn();

  return new Promise<RelayEndpointConfig>((resolve) => {
    let settled = false;
    let ws: WebSocketLike | null = null;

    const finish = (status: 'online' | 'offline', latencyMs: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (ws) {
        ws.onopen = null;
        ws.onerror = null;
        ws.onclose = null;
        try {
          ws.close(1000, 'probe');
        } catch {
          // Ignore close errors on aborted sockets.
        }
      }
      resolve({
        ...endpoint,
        status,
        latencyMs,
      });
    };

    const timer = setTimeout(() => {
      finish('offline', null);
    }, timeoutMs);

    try {
      ws = endpoint.kind === 'mqtt' ? new WsCtor(normalizedUrl, ['mqtt']) : new WsCtor(normalizedUrl);
      ws.onopen = () => {
        const elapsed = Math.max(1, Math.round(nowFn() - startMs));
        finish('online', elapsed);
      };
      ws.onerror = () => {
        finish('offline', null);
      };
      ws.onclose = () => {
        finish('offline', null);
      };
    } catch {
      finish('offline', null);
    }
  });
}

export async function probeAllRelays(
  endpoints: readonly RelayEndpointConfig[],
  options: ProbeRelayOptions & { onlyEnabled?: boolean } = {}
): Promise<RelayEndpointConfig[]> {
  const onlyEnabled = options.onlyEnabled ?? false;
  const results = await Promise.all(
    endpoints.map((ep) => {
      if (onlyEnabled && !ep.enabled) {
        return Promise.resolve({ ...ep });
      }
      return probeRelay(ep, options);
    })
  );
  return results;
}

export function loadRelayPool(): RelayEndpointConfig[] {
  try {
    const raw = globalThis.localStorage?.getItem(RELAY_POOL_STORAGE_KEY);
    if (!raw) return cloneEndpoints(DEFAULT_RELAY_ENDPOINTS);
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) || parsed.length === 0) {
      return cloneEndpoints(DEFAULT_RELAY_ENDPOINTS);
    }
    const valid: RelayEndpointConfig[] = [];
    for (const item of parsed) {
      if (
        item &&
        typeof item === 'object' &&
        typeof (item as RelayEndpointConfig).id === 'string' &&
        ((item as RelayEndpointConfig).kind === 'mqtt' ||
          (item as RelayEndpointConfig).kind === 'nostr') &&
        typeof (item as RelayEndpointConfig).url === 'string'
      ) {
        const ep = item as RelayEndpointConfig;
        valid.push({
          id: ep.id,
          kind: ep.kind,
          url: ep.url,
          enabled: typeof ep.enabled === 'boolean' ? ep.enabled : true,
          latencyMs: typeof ep.latencyMs === 'number' ? ep.latencyMs : null,
          status:
            ep.status === 'online' || ep.status === 'offline' || ep.status === 'checking'
              ? ep.status
              : 'unknown',
        });
      }
    }
    return valid.length > 0 ? valid : cloneEndpoints(DEFAULT_RELAY_ENDPOINTS);
  } catch {
    return cloneEndpoints(DEFAULT_RELAY_ENDPOINTS);
  }
}

export function saveRelayPool(relays: readonly RelayEndpointConfig[]): void {
  try {
    // Do not persist transient 'checking' status.
    const serialized = relays.map((r) => ({
      ...r,
      status: r.status === 'checking' ? 'unknown' : r.status,
    }));
    globalThis.localStorage?.setItem(RELAY_POOL_STORAGE_KEY, JSON.stringify(serialized));
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

export class RelayPool {
  private relays: RelayEndpointConfig[];
  private readonly listeners = new Set<(relays: RelayEndpointConfig[]) => void>();
  private readonly persist: boolean;
  private readonly runtimeFailureCooldownUntil = new Map<string, number>();

  constructor(initialRelays?: readonly RelayEndpointConfig[], persist = true) {
    this.persist = persist;
    this.relays = initialRelays ? cloneEndpoints(initialRelays) : loadRelayPool();
  }

  /**
   * Reports a transient runtime failure against a relay URL so `getEnabledUrls()` automatically
   * deprioritizes unhealthy/stalled brokers behind healthy backups during failover.
   */
  reportRelayFailure(url: string, cooldownMs = 30_000, nowMs = Date.now()): void {
    const key = url.trim().toLowerCase();
    if (!key) return;
    this.runtimeFailureCooldownUntil.set(key, nowMs + Math.max(1000, cooldownMs));
  }

  /**
   * Clears runtime failure cooldown for a relay URL after a successful connection/handshake.
   */
  reportRelaySuccess(url: string, latencyMs?: number): void {
    const key = url.trim().toLowerCase();
    if (!key) return;
    this.runtimeFailureCooldownUntil.delete(key);
    const target = this.relays.find((r) => r.url.trim().toLowerCase() === key);
    if (target) {
      target.status = 'online';
      if (typeof latencyMs === 'number' && Number.isFinite(latencyMs) && latencyMs >= 0) {
        target.latencyMs = Math.max(1, Math.round(latencyMs));
      }
    }
  }

  isRelayCoolingDown(url: string, nowMs = Date.now()): boolean {
    const key = url.trim().toLowerCase();
    const until = this.runtimeFailureCooldownUntil.get(key);
    if (until === undefined) return false;
    if (nowMs >= until) {
      this.runtimeFailureCooldownUntil.delete(key);
      return false;
    }
    return true;
  }

  private notify(): void {
    if (this.persist) {
      saveRelayPool(this.relays);
    }
    const snapshot = this.getRelays();
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isolate subscriber errors.
      }
    }
  }

  subscribe(listener: (relays: RelayEndpointConfig[]) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  getRelays(): RelayEndpointConfig[] {
    return cloneEndpoints(this.relays);
  }

  getEnabledUrls(kind: 'mqtt' | 'nostr', nowMs = Date.now()): string[] {
    return this.relays
      .filter((r) => r.kind === kind && r.enabled)
      .sort((a, b) => {
        const aCool = this.isRelayCoolingDown(a.url, nowMs) ? 1 : 0;
        const bCool = this.isRelayCoolingDown(b.url, nowMs) ? 1 : 0;
        if (aCool !== bCool) return aCool - bCool;
        // Prioritize online relays with lowest latency while retaining unknown relays ahead of offline.
        const rank = (s: RelayEndpointConfig['status']) =>
          s === 'online' ? 0 : s === 'unknown' || s === 'checking' ? 1 : 2;
        const rDiff = rank(a.status) - rank(b.status);
        if (rDiff !== 0) return rDiff;
        const lA = a.latencyMs ?? Number.MAX_SAFE_INTEGER;
        const lB = b.latencyMs ?? Number.MAX_SAFE_INTEGER;
        return lA - lB;
      })
      .map((r) => r.url);
  }

  addCustomRelay(kind: 'mqtt' | 'nostr', url: string): RelayEndpointConfig {
    const normalized = normalizeRelayUrl(url);
    const existing = this.relays.find(
      (r) => r.kind === kind && r.url.toLowerCase() === normalized.toLowerCase()
    );
    if (existing) {
      existing.enabled = true;
      this.notify();
      return { ...existing };
    }
    const entry: RelayEndpointConfig = {
      id: `custom-${kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      kind,
      url: normalized,
      enabled: true,
      latencyMs: null,
      status: 'unknown',
    };
    this.relays.push(entry);
    this.notify();
    return { ...entry };
  }

  removeRelay(id: string): boolean {
    const before = this.relays.length;
    this.relays = this.relays.filter((r) => r.id !== id);
    if (this.relays.length !== before) {
      this.notify();
      return true;
    }
    return false;
  }

  toggleRelay(id: string, enabled?: boolean): RelayEndpointConfig | null {
    const target = this.relays.find((r) => r.id === id);
    if (!target) return null;
    target.enabled = enabled ?? !target.enabled;
    this.notify();
    return { ...target };
  }

  resetDefaults(): RelayEndpointConfig[] {
    this.relays = cloneEndpoints(DEFAULT_RELAY_ENDPOINTS);
    this.notify();
    return this.getRelays();
  }

  replaceRelays(relays: readonly RelayEndpointConfig[]): RelayEndpointConfig[] {
    const valid: RelayEndpointConfig[] = [];
    for (const item of relays) {
      if (!item || typeof item.id !== 'string' || (item.kind !== 'mqtt' && item.kind !== 'nostr') || typeof item.url !== 'string') {
        continue;
      }
      try {
        valid.push({
          id: item.id,
          kind: item.kind,
          url: normalizeRelayUrl(item.url),
          enabled: Boolean(item.enabled),
          latencyMs: typeof item.latencyMs === 'number' && Number.isFinite(item.latencyMs) ? item.latencyMs : null,
          status: item.status === 'online' || item.status === 'offline' || item.status === 'checking' ? item.status : 'unknown',
        });
      } catch {
        // Skip invalid relay URL entries
      }
    }
    this.relays = valid.length > 0 ? valid : cloneEndpoints(DEFAULT_RELAY_ENDPOINTS);
    this.notify();
    return this.getRelays();
  }

  async probeOne(id: string, options?: ProbeRelayOptions): Promise<RelayEndpointConfig | null> {
    const idx = this.relays.findIndex((r) => r.id === id);
    if (idx < 0) return null;
    this.relays[idx] = { ...this.relays[idx], status: 'checking' };
    this.notify();

    const result = await probeRelay(this.relays[idx], options);
    const latestIdx = this.relays.findIndex((r) => r.id === id);
    if (latestIdx >= 0) {
      this.relays[latestIdx] = result;
      this.notify();
    }
    return result;
  }

  async probeAll(
    options?: ProbeRelayOptions & { onlyEnabled?: boolean }
  ): Promise<RelayEndpointConfig[]> {
    const onlyEnabled = options?.onlyEnabled ?? false;
    this.relays = this.relays.map((r) =>
      onlyEnabled && !r.enabled ? r : { ...r, status: 'checking' }
    );
    this.notify();

    const results = await probeAllRelays(this.relays, options);
    this.relays = results;
    this.notify();
    return this.getRelays();
  }
}

export const relayPool = new RelayPool();
