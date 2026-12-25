export interface RelayProbeResult {
  ok: boolean;
  latencyMs: number | null;
}

/**
 * Validates that a custom relay endpoint uses a WebSocket scheme (`wss://` or `ws://`).
 */
export function isValidRelayWebSocketUrl(url: string): boolean {
  const trimmed = url.trim();
  return trimmed.startsWith('wss://') || trimmed.startsWith('ws://');
}

/**
 * Probes a WebSocket relay endpoint and measures handshake latency in milliseconds.
 * Isolated from React views so network probing stays headless-testable (Gate 3).
 */
export function probeRelayWebSocket(
  url: string,
  timeoutMs = 4000,
): Promise<RelayProbeResult> {
  return new Promise((resolve) => {
    const start =
      typeof performance !== 'undefined' && typeof performance.now === 'function'
        ? performance.now()
        : Date.now();
    let settled = false;
    let ws: WebSocket | null = null;

    const finish = (ok: boolean, latencyMs: number | null) => {
      if (settled) return;
      settled = true;
      globalThis.clearTimeout(timer);
      try {
        ws?.close();
      } catch {
        // Ignore socket teardown errors
      }
      resolve({ ok, latencyMs });
    };

    const timer = globalThis.setTimeout(() => finish(false, null), timeoutMs);
    try {
      ws = new WebSocket(url);
      ws.onopen = () => {
        const now =
          typeof performance !== 'undefined' && typeof performance.now === 'function'
            ? performance.now()
            : Date.now();
        finish(true, Math.max(1, Math.round(now - start)));
      };
      ws.onerror = () => finish(false, null);
    } catch {
      finish(false, null);
    }
  });
}

export const defaultProbeWebSocket = probeRelayWebSocket;
