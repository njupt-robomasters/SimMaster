import { vi } from 'vitest';
import type { SimMasterDesktopBridge } from '@/contracts/DesktopBridge';
import type { RenderControl, RenderSize } from '@/contracts/RenderProtocol';
import type { NativeRenderHost } from '../NativeRenderHost';
import { SMFB_MAGIC } from '../RenderFrameTransport';

export const gpu = {
  index: 0, name: 'Apple M4', id: 'metal:1234', type: 'integrated',
  vendorId: 0x106b, deviceId: 0, hwRtCapable: true, vramMb: 8192,
};

export function canvasFixture(width = 96, height = 64) {
  const ctx = {
    createImageData: (w: number, h: number) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    putImageData: vi.fn(), drawImage: vi.fn(),
  };
  const canvas = {
    width, height, getContext: (kind: string) => kind === '2d' ? ctx : null,
    getBoundingClientRect: () => ({ width, height }),
  } as unknown as HTMLCanvasElement;
  return { canvas, ctx };
}

export function smfb(size: RenderSize, epoch: number, seq: number): ArrayBuffer {
  const { width, height } = size;
  const payload = width * height * 4;
  const bytes = new ArrayBuffer(32 + payload);
  const view = new DataView(bytes);
  [SMFB_MAGIC, 2, width, height, seq, epoch, seq, payload].forEach((v, i) => view.setUint32(i * 4, v, true));
  new Uint8Array(bytes).set([10, 20, 240, 255], 32);
  return bytes;
}

/** A deterministic v2 peer. Real renderer/engine integration is exercised separately. */
export class RenderPeer {
  readyState: number = WebSocket.OPEN;
  binaryType = 'blob';
  bufferedAmount = 0;
  onopen?: () => void;
  onmessage?: (event: { data: string | ArrayBuffer }) => void;
  onerror?: () => void;
  onclose?: () => void;
  readonly outbound: Array<string | Uint8Array> = [];
  readonly close = vi.fn(() => { this.readyState = WebSocket.CLOSED; });
  readonly host: NativeRenderHost;

  constructor(bridge?: SimMasterDesktopBridge) {
    this.host = {
      bridge, assetsCurrent: true, launch: vi.fn(async () => this.asSocket()), publish: vi.fn(), warn: vi.fn(),
    };
  }

  asSocket(): WebSocket {
    return this as unknown as WebSocket;
  }

  send(data: Uint8Array | string): void {
    this.outbound.push(typeof data === 'string' ? data : data.slice());
  }

  get scenes(): DataView[] {
    return this.outbound.flatMap(p => typeof p === 'string' ? [] : [new DataView(p.buffer, p.byteOffset, p.byteLength)]);
  }

  commands<K extends keyof RenderControl>(method: K): RenderControl[K][] {
    return this.outbound.flatMap(p => {
      if (typeof p !== 'string') return [];
      const rpc = JSON.parse(p);
      return rpc.method === method ? [rpc.params] : [];
    });
  }

  get init(): RenderControl['session.init'] {
    return this.commands('session.init')[0];
  }

  notify(method: string, params: unknown): void {
    this.onmessage?.({ data: JSON.stringify({ jsonrpc: '2.0', method, params }) });
  }

  ready(overrides: object = {}, surface: object = {}): void {
    this.notify('session.ready', {
      protocolVersion: 2, backend: 'Metal', adapterDetails: [gpu],
      activeAdapterIndex: 0, adapterFallback: false,
      supportsPlanarReflections: false, supportsSimulatedRayTracing: false, ...overrides,
    });
    this.surface(surface);
  }

  surface(overrides: object = {}): void {
    const { switchEpoch } = this.init;
    const { width, height, transport: kind, surfaceSeq } = this.commands('transport.select').at(-1) ?? this.init;
    const name = 'simmaster_fb_' + surfaceSeq.toString(16).padStart(16, '0');
    this.notify('surface.ready', {
      switchEpoch, surfaceSeq, width, height, format: 'BGRA8', kind, name,
      slotBytes: (width * height * 4 + 63) & ~63, stride: width * 4, ...overrides,
    });
  }

  image(seq = 1, epoch = this.init.switchEpoch, size: RenderSize = this.init): void {
    this.onmessage?.({ data: smfb(size, epoch, seq) });
  }
}
