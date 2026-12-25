import { normalizeRelayUrl, probeRelay } from './RelayPool';

export interface RelayProbeResult {
  ok: boolean;
  latencyMs: number | null;
}

/**
 * Validates that a custom relay endpoint is a well-formed WebSocket URL (`wss://` or `ws://`).
 */
export function isValidRelayWebSocketUrl(url: string): boolean {
  try {
    normalizeRelayUrl(url);
    return true;
  } catch {
    return false;
  }
}

/**
 * Probes a WebSocket relay endpoint and measures handshake latency in milliseconds.
 * Delegates to `RelayPool.probeRelay` for unified URL normalization, MQTT subprotocol
 * negotiation, and clean `onclose`/`onerror`/timeout teardown.
 */
export async function probeRelayWebSocket(
  url: string,
  timeoutMs = 4000,
): Promise<RelayProbeResult> {
  const kind = url.toLowerCase().includes('mqtt') ? 'mqtt' : 'nostr';
  const result = await probeRelay(
    { id: 'ad-hoc-probe', kind, url, enabled: true, latencyMs: null, status: 'checking' },
    { timeoutMs },
  );
  return { ok: result.status === 'online', latencyMs: result.latencyMs };
}

export const defaultProbeWebSocket = probeRelayWebSocket;
