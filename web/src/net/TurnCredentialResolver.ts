import { offlineLogger } from '@/logging';
import { SIGNAL_OFFLINE_MS } from './netConstants';

import { natDetector } from './NatTypeDetector';

/** Lobby warm-up and connection attempts share one in-memory request. */
export class TurnCredentialResolver {
  private turn: RTCIceServer[] = [];
  private expires = 0;
  private requesting?: Promise<void>;

  iceServers(): RTCIceServer[] {
    const urls = natDetector.urls();
    const stun = urls.length ? [{ urls }] : [];
    return performance.now() < this.expires ? [...stun, ...this.turn] : stun;
  }

  prefetch(): Promise<void> {
    const loc = globalThis.location;
    if (loc?.protocol === 'http:' && /^(localhost$|127\.|\[::1\]$)/.test(loc.hostname)) return Promise.resolve();
    if (performance.now() < this.expires) return Promise.resolve();
    return this.requesting ??= this.request().finally(() => { this.requesting = undefined; });
  }

  private async request(): Promise<void> {
    const started = performance.now();
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>(resolve => {
      timer = setTimeout(() => { controller.abort(); resolve(null); }, SIGNAL_OFFLINE_MS / 3);
    });
    let status: number | undefined;
    let err: string | undefined;
    try {
      const web = /^https?:$/.test(globalThis.location?.protocol ?? 'https:');
      const endpoint = (web ? '' : 'https://simmaster.app') + '/api/turn-credentials?optional=1';
      const response = fetch(endpoint, { method: 'POST', signal: controller.signal });
      const data = await Promise.race([response.then(r => { status = r.status; return r.ok && r.status !== 204 ? r.json() : null; }), timeout]);
      if (!Array.isArray(data?.iceServers)) return;
      const ttl = Math.min(data.ttlSeconds ?? 3600, 3600);
      if (!(ttl > 0)) return;
      this.turn = data.iceServers.flatMap((server: RTCIceServer | null) => {
        if (!server) return [];
        const { urls, username, credential } = server;
        if (typeof username !== 'string' || !username || typeof credential !== 'string' || !credential) return [];
        const turnUrls = [urls].flat().filter(url => typeof url === 'string' && /^turns?:[^\s]+$/.test(url));
        return turnUrls.length ? [{ urls: turnUrls, username, credential }] : [];
      });
      if (this.turn.length) this.expires = started + ttl * 1000 * 0.8;
    } catch (e) { err = e instanceof Error ? e.message : String(e); }
    finally {
      clearTimeout(timer);
      if (performance.now() < this.expires) {
        offlineLogger.info('NET', 'TURN ready', { addresses: this.turn.flatMap(server => server.urls).length });
      } else if (status !== 204) {
        offlineLogger.info('NET', 'TURN unavailable, using STUN', { timeout: controller.signal.aborted, status, err });
      }
    }
  }
}

export const turnCredentialResolver = new TurnCredentialResolver();
