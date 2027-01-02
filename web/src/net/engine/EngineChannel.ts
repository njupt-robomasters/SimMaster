import type { LocalEngineEnvelope } from '@/contracts';
import { offlineLogger } from '@/logging';
import { decodeSmicHeader, decodeSmldHeader } from './sensorFrames';

export const MCU_LONG_REQUEST_TIMEOUT_MS = 35_000;

export interface EngineWebSocketLike {
  readonly readyState: number;
  binaryType: string;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: unknown) => void) | null;
  readonly bufferedAmount?: number;
  send(data: string | Uint8Array | ArrayBuffer): void;
  close(code?: number, reason?: string): void;
}

export type EngineWebSocketConstructor = new (url: string, protocols?: string[]) => EngineWebSocketLike;

const WS_OPEN = 1;
const PERIODIC_SYNC_MAX_BUFFERED_BYTES = 64 * 1024;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export function dialEngineSocket(
  WsCtor: EngineWebSocketConstructor, url: string, token: string | undefined, timeoutMs: number, signal: AbortSignal,
): Promise<EngineWebSocketLike> {
  return new Promise<EngineWebSocketLike>((resolve, reject) => {
    let settled = false;
    let ws: EngineWebSocketLike;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try {
        ws.close();
      } catch { /* intentionally ignored: the dial has already timed out */ }
      reject(new Error(`Timeout connecting to ${url}`));
    }, timeoutMs);

    try {
      ws = new WsCtor(url, token ? ['simmaster', 'auth.' + token] : undefined);
      ws.binaryType = 'arraybuffer';
    } catch (err) {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
      return;
    }

    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
    };
    const abort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      ws.onopen = ws.onerror = ws.onclose = null;
      try {
        ws.close();
      } catch { /* intentionally ignored: close errors on aborted socket */ }
      reject(new Error('Engine connection cancelled'));
    };
    if (signal.aborted) return abort();
    signal.addEventListener('abort', abort, { once: true });
    ws.onopen = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(ws);
    };
    const fail = (message: string) => {
      if (settled) return;
      settled = true;
      cleanup();
      ws.onopen = ws.onerror = ws.onclose = null;
      reject(new Error(message));
    };
    ws.onerror = () => fail(`Failed to connect to ${url}`);
    ws.onclose = () => fail(`Connection closed before open on ${url}`);
  });
}

/** Owns the socket and its outstanding request IDs. Unsolicited pushes and successful replies share one decoder. */
export class EngineChannel {
  private ws: EngineWebSocketLike | null = null;
  private seqCounter = 0;
  private pending = new Map<string, PendingRequest>();
  /** Latest-snapshot single overwrite slots for real-time SMIC/SMLD streams (strictly zero FIFO queue). */
  private latestSensorFrames: Record<'SMIC' | 'SMLD', Uint8Array | null> = { SMIC: null, SMLD: null };
  private sensorDrainTimer: ReturnType<typeof setTimeout> | null = null;
  readonly requestTimeoutMs: number;

  constructor(
    requestTimeoutMs: number | undefined,
    private readonly receive: (type: string, payload: unknown) => void,
  ) {
    this.requestTimeoutMs = Math.max(500, requestTimeoutMs ?? 5000);
  }

  get attached(): boolean {
    return this.ws !== null;
  }

  get open(): boolean {
    return this.ws?.readyState === WS_OPEN;
  }

  attach(socket: EngineWebSocketLike, onError: () => void, onClose: () => void): void {
    this.ws = socket;
    socket.onmessage = (ev) => this.handleMessage(ev.data);
    socket.onerror = onError;
    socket.onclose = () => {
      if (this.ws === socket) onClose();
    };
  }

  close(): void {
    const socket = this.ws;
    this.ws = null;
    if (this.sensorDrainTimer !== null) {
      clearTimeout(this.sensorDrainTimer);
      this.sensorDrainTimer = null;
    }
    this.latestSensorFrames.SMIC = null;
    this.latestSensorFrames.SMLD = null;

    if (socket) {
      socket.onopen = null;
      socket.onmessage = null;
      socket.onerror = null;
      socket.onclose = null;
      try {
        socket.close(1000, 'client_disconnect');
      } catch { /* intentionally ignored: close errors */ }
    }

    for (const [id, pending] of this.pending.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Request ${id} aborted: disconnected from local engine`));
    }
    this.pending.clear();
  }

  isBackpressured(): boolean {
    return typeof this.ws?.bufferedAmount === 'number' && this.ws.bufferedAmount > PERIODIC_SYNC_MAX_BUFFERED_BYTES;
  }

  getPendingSensorFrame(kind: 'SMIC' | 'SMLD'): Uint8Array | null {
    return this.latestSensorFrames[kind];
  }

  /** Flushes at most one latest-snapshot frame per sensor stream when the WS buffer is clear. */
  flushPendingSensorFrames(): number {
    if (this.sensorDrainTimer !== null) {
      clearTimeout(this.sensorDrainTimer);
      this.sensorDrainTimer = null;
    }
    if (!this.ws || this.ws.readyState !== WS_OPEN) return 0;
    let flushed = 0;
    for (const kind of ['SMIC', 'SMLD'] as const) {
      const latest = this.latestSensorFrames[kind];
      if (!latest) continue;
      if (typeof this.ws.bufferedAmount === 'number' && this.ws.bufferedAmount > 0) break;
      this.latestSensorFrames[kind] = null;
      try {
        this.ws.send(latest);
        flushed++;
      } catch (err) {
        offlineLogger.debug('net.engine', 'Failed to flush latest sensor snapshot over engine socket', {
          kind,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return flushed;
  }

  sendSensorFrame(kind: 'SMIC' | 'SMLD', frame: Uint8Array): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false;
    const header = kind === 'SMIC' ? decodeSmicHeader(frame) : decodeSmldHeader(frame);
    if (!header) throw new Error(`Invalid ${kind} binary frame header or length`);
    const buffered = this.ws.bufferedAmount;
    // Enforce zero-queue / latest-snapshot overwrite: never stack sensor frames onto a busy WS buffer.
    if (typeof buffered === 'number' && buffered > 0) {
      this.latestSensorFrames[kind] = frame;
      if (this.sensorDrainTimer === null) {
        this.sensorDrainTimer = setTimeout(() => {
          this.sensorDrainTimer = null;
          this.flushPendingSensorFrames();
        }, 16);
      }
      return true;
    }
    // Buffer is clear: discard any superseded pending snapshot and send the fresh frame directly.
    this.latestSensorFrames[kind] = null;
    try {
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }

  sendRequest<TReq, TResp>(
    type: string,
    payload: TReq,
    timeoutMs?: number
  ): Promise<TResp> {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      return Promise.reject(new Error(`Cannot send "${type}": local engine not connected`));
    }

    const effectiveTimeoutMs =
      timeoutMs ??
      (type === 'mcu.startHil' || type === 'mcu.loadFirmware'
        ? MCU_LONG_REQUEST_TIMEOUT_MS
        : this.requestTimeoutMs);

    const id = `req_${++this.seqCounter}`;
    return new Promise<TResp>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Local engine request "${type}" timed out after ${effectiveTimeoutMs}ms`));
      }, effectiveTimeoutMs);

      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });

      const ok = this.sendEnvelope({ id, type, payload });
      if (!ok) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error(`Failed to send local engine request "${type}"`));
      }
    });
  }

  sendEnvelope<T>(envelope: LocalEngineEnvelope<T>): boolean {
    if (!this.ws || this.ws.readyState !== WS_OPEN) return false;
    try {
      this.ws.send(JSON.stringify(envelope));
      return true;
    } catch {
      return false;
    }
  }

  private handleMessage(rawData: unknown): void {
    if (typeof rawData !== 'string') {
      return;
    }

    let env: LocalEngineEnvelope<unknown>;
    try {
      env = JSON.parse(rawData) as LocalEngineEnvelope<unknown>;
    } catch {
      return;
    }

    // Handle correlated request responses first.
    if (env.id && this.pending.has(env.id)) {
      const pending = this.pending.get(env.id)!;
      this.pending.delete(env.id);
      clearTimeout(pending.timer);
      if (env.type === 'engine.error') {
        const errPayload = env.payload as { message?: string; code?: string } | null;
        pending.reject(new Error(errPayload?.message || errPayload?.code || 'Engine error'));
        return;
      }
      if (env.type === 'control.rejected') {
        const rejPayload = env.payload as { reason?: string; requestType?: string } | null;
        pending.reject(
          new Error(rejPayload?.reason || `Control rejected for ${rejPayload?.requestType ?? 'request'}`),
        );
        return;
      }
      this.receive(env.type, env.payload);
      pending.resolve(env.payload);
      return;
    }

    this.receive(env.type, env.payload);
  }
}
