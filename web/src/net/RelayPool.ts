import { DEFAULT_RELAY_ENDPOINTS, type RelayEndpointConfig } from '@/contracts/NetworkTypes';

export const RELAY_POOL_STORAGE_KEY = 'simmaster.relays.v1';

export function isValidRelayWebSocketUrl(url: string): boolean {
  try {
    const { protocol, username, password, hash } = new URL(url);
    return (protocol === 'wss:' || protocol === 'ws:') && !username && !password && !hash;
  } catch {
    return false;
  }
}

function loadRelays(): RelayEndpointConfig[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RELAY_POOL_STORAGE_KEY) ?? '[]');
    if (Array.isArray(raw)) {
      const valid = raw.filter(r => r?.kind === 'mqtt' && typeof r.id === 'string' && isValidRelayWebSocketUrl(r.url));
      if (valid.length) return valid.map(({ id, url, enabled }) => ({ id, kind: 'mqtt', url, enabled: enabled !== false }));
    }
  } catch { /* Private browsing or invalid settings. */ }
  return DEFAULT_RELAY_ENDPOINTS.map(r => ({ ...r }));
}

export class RelayPool {
  private listeners = new Set<() => void>();

  constructor(private relays = loadRelays()) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getRelays(): RelayEndpointConfig[] { return this.relays.map(r => ({ ...r })); }
  getEnabledUrls(): string[] { return this.relays.filter(r => r.enabled).map(r => r.url); }

  replaceRelays(relays: RelayEndpointConfig[]): RelayEndpointConfig[] {
    this.relays = relays.filter(r => isValidRelayWebSocketUrl(r.url));
    try { localStorage.setItem(RELAY_POOL_STORAGE_KEY, JSON.stringify(this.relays)); }
    catch { /* Keep in-memory preferences when persistence is unavailable. */ }
    this.listeners.forEach(listener => listener());
    return this.getRelays();
  }
}
