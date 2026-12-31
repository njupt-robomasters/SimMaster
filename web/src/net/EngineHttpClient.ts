import {
  minEngineApiVersion, type EngineAssetDelta, type EngineAssetPlan, type EngineAssetTransport,
} from '@/contracts';

export interface EngineLanStatus {
  enabled: boolean;
  addresses: string[];
  pairingCode: string | null;
}

export const MANUAL_ENGINE_DIAL_TIMEOUT_MS = 4000;

export function isEnginePort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 65535;
}

function parsePort(raw: string): number | null {
  const port = Number(raw);
  return isEnginePort(port) && raw === String(port) ? port : null;
}

/** Never parse a supplied URL or send a loopback credential to aliases or other hosts. */
export function manualLoopbackPort(address: string): number | null {
  const prefix = '127.0.0.1:';
  return address.startsWith(prefix) ? parsePort(address.slice(prefix.length)) : null;
}

export function pairedEndpoint(address: string, token: string) {
  const [host, rawPort, ...extra] = address.trim().split(':');
  const port = parsePort(rawPort);
  const octets = host.split('.');
  if (extra.length || octets.length !== 4 || octets.some(n => !/^(0|[1-9]\d{0,2})$/.test(n) || Number(n) > 255)
      || port === null || !/^[a-f0-9]{64}$/i.test(token)) {
    throw new Error('Invalid pairing address or code');
  }
  return { host, port, token };
}

const httpOptions = { credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' } as const;
const requestTimeout = () => AbortSignal.timeout(15_000);

// Only called for an explicitly selected local engine. No cookies or persistent credentials.
export async function requestLocalSession(
  port: number, timeoutMs: number, signal?: AbortSignal,
): Promise<{ token: string; protocolRegistered: boolean }> {
  if (!isEnginePort(port)) throw new Error('Invalid local engine port');
  const root = `http://127.0.0.1:${port}`;
  const timeout = AbortSignal.timeout(timeoutMs);
  const options = { ...httpOptions, signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
  const response = await fetch(root + '/v1/session', {
    ...options, method: 'POST', headers: { 'X-SimMaster-Client': '1' },
  });
  if (!response.ok) {
    if (response.status === 404) {
      const health = await fetch(root + '/health', options);
      if (health.ok && (await health.json()).engineVersion) throw new Error('ENGINE_UPGRADE_REQUIRED');
    }
    throw new Error('Engine session unavailable');
  }
  const { token, engineApiVersion, protocolRegistered } = await response.json();
  if (!Number.isInteger(engineApiVersion) || engineApiVersion < minEngineApiVersion) {
    throw new Error('ENGINE_UPGRADE_REQUIRED');
  }
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/i.test(token)) throw new Error('Invalid engine session');
  return { token, protocolRegistered: protocolRegistered === true };
}

export class EngineHttpClient implements EngineAssetTransport {
  constructor(
    private readonly address: string,
    private readonly token: string,
    private readonly assetSession?: string,
  ) {}

  async request(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + this.token);
    const res = await fetch('http://' + this.address + '/v1/' + path, {
      ...init, ...httpOptions, headers, signal: init.signal ?? requestTimeout(),
    });
    if (!res.ok) throw new Error('Engine request failed (' + res.status + ')');
    return res;
  }

  private assetRequest(path: string, payload: EngineAssetPlan | Blob, signal: AbortSignal) {
    if (!this.assetSession) throw new Error('Engine asset session unavailable');
    const upload = payload instanceof Blob;
    return this.request('assets/' + path, {
      method: upload ? 'PUT' : 'POST',
      headers: {
        'X-SimMaster-Client': this.assetSession,
        'Content-Type': upload ? 'application/octet-stream' : 'application/json',
      },
      body: upload ? payload : JSON.stringify(payload),
      signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
    });
  }

  async planAssets(plan: EngineAssetPlan, signal: AbortSignal): Promise<EngineAssetDelta> {
    const response = await this.assetRequest('plan', plan, signal);
    return response.json();
  }

  async putAsset(sha256: string, blob: Blob, signal: AbortSignal): Promise<void> {
    if (!/^[0-9a-f]{64}$/.test(sha256)) throw new Error('Invalid asset SHA-256');
    await this.assetRequest('blobs/' + sha256, blob, signal);
  }

  async commitAssets(plan: EngineAssetPlan, signal: AbortSignal): Promise<void> {
    const response = await this.assetRequest('commit', plan, signal);
    if (response.status !== 204) throw new Error('Engine asset commit failed');
  }

  /** The standalone engine exposes this endpoint only on its authenticated loopback listener. */
  async shutdown(): Promise<void> {
    const response = await this.request('exit', { method: 'POST' });
    if (response.status !== 204) throw new Error('Engine shutdown was not acknowledged');
  }

  async lan(enabled?: boolean, signal?: AbortSignal): Promise<EngineLanStatus> {
    const headers = new Headers();
    if (this.assetSession) headers.set('X-SimMaster-Client', this.assetSession);
    if (enabled !== undefined) headers.set('Content-Type', 'application/json');
    const init: RequestInit = { headers };
    if (enabled !== undefined) {
      init.method = 'POST';
      init.body = JSON.stringify({ enabled });
    }
    if (signal) init.signal = AbortSignal.any([signal, requestTimeout()]);
    const response = await this.request('lan', init);
    return response.json();
  }
}
