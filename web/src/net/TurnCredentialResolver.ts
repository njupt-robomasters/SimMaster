import { SIGNAL_OFFLINE_MS } from './netConstants';

const stun: RTCIceServer = { urls: [
  'stun:stun.miwifi.com:3478', 'stun:stun.hitv.com:3478',
  'stun:stun.chat.bilibili.com:3478', 'stun:stun.cloudflare.com:3478',
] };

/** The hot path reads only cached ICE servers. No credentials are persisted or shared with peers. */
export class TurnCredentialResolver {
  private turn: RTCIceServer[] = [];
  private expires = 0;
  private requesting?: Promise<void>;

  iceServers(): RTCIceServer[] {
    return performance.now() < this.expires ? [stun, ...this.turn] : [stun];
  }

  async prefetch(): Promise<void> {
    if (import.meta.env.VITE_ENABLE_CF_TURN !== 'true' || performance.now() < this.expires) return;
    return this.requesting ??= this.request().finally(() => { this.requesting = undefined; });
  }

  private async request(): Promise<void> {
    const started = performance.now();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SIGNAL_OFFLINE_MS / 3);
    try {
      const web = /^https?:$/.test(globalThis.location?.protocol ?? 'https:');
      const endpoint = (web ? '' : 'https://simmaster.app') + '/api/turn-credentials';
      const result = await fetch(endpoint, { method: 'POST', signal: controller.signal });
      if (!result.ok) return;
      const { iceServers, ttlSeconds } = await result.json();
      if (!Array.isArray(iceServers)) return;
      this.turn = iceServers.flatMap(({ urls, username, credential }) => {
        if (!username || !credential) return [];
        const turnUrls = [urls].flat().filter(url => typeof url === 'string' && /^turns?:[^\s]+$/.test(url));
        return turnUrls.length ? [{ urls: turnUrls, username, credential }] : [];
      });
      if (this.turn.length) this.expires = started + Math.min(ttlSeconds ?? 3600, 3600) * 1000;
    } catch { /* The official endpoint is optional. Keep STUN and LAN candidates. */ }
    finally { clearTimeout(timer); }
  }
}

export const turnCredentialResolver = new TurnCredentialResolver();
