import { minEngineApiVersion } from '@/contracts';

export interface EngineLanStatus {
  enabled: boolean;
  addresses: string[];
  pairingCode: string | null;
}

export function pairedEndpoint(address: string, token: string) {
  const [host, port, ...extra] = address.trim().split(':');
  const octets = host.split('.');
  if (extra.length || octets.length !== 4 || octets.some(n => !/^(0|[1-9]\d{0,2})$/.test(n) || Number(n) > 255)
      || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535 || !/^[a-f0-9]{64}$/i.test(token)) {
    throw new Error('Invalid pairing address or code');
  }
  return { host, port: Number(port), token };
}

const httpOptions = { credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer' } as const;

// Only called for an explicitly selected local engine. No cookies or persistent credentials.
export async function requestLocalSession(port: number, timeoutMs: number): Promise<string> {
  const root = `http://127.0.0.1:${port}`;
  const options = { ...httpOptions, signal: AbortSignal.timeout(timeoutMs) };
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
  const { token, engineApiVersion } = await response.json();
  if (!Number.isInteger(engineApiVersion) || engineApiVersion < minEngineApiVersion) {
    throw new Error('ENGINE_UPGRADE_REQUIRED');
  }
  if (!/^[a-f0-9]{64}$/i.test(token)) throw new Error('Invalid engine session');
  return token;
}

export class EngineHttpClient {
  constructor(private readonly address: string, private readonly token: string) {}

  async request(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    headers.set('Authorization', 'Bearer ' + this.token);
    const res = await fetch('http://' + this.address + '/v1/' + path, {
      signal: AbortSignal.timeout(15_000), ...init, ...httpOptions, headers,
    });
    if (!res.ok) throw new Error('Engine request failed (' + res.status + ')');
    return res;
  }

  async lan(enabled?: boolean): Promise<EngineLanStatus> {
    const response = await this.request('lan', enabled === undefined ? {} : {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }),
    });
    return response.json();
  }
}
