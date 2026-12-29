import type { IIndustrialCameraSource, IndustrialCameraConfig } from '@/contracts';
import type { NativeRenderSettings } from '@/contracts/RenderProtocol';
import { unpackSmicFrame } from './SmicPacker';

type Listener = Parameters<IIndustrialCameraSource['subscribe']>[0];

/** Native capture emits standard RGBA8 SMIC packets on the session socket for either viewport transport. */
export class NativeIndustrialCamera implements IIndustrialCameraSource {
  private readonly listeners = new Set<Listener>();
  private bytes = 0;
  private since = 0;
  private mbps = 0;
  settings?: NativeRenderSettings['industrial'];

  constructor(private readonly changed: () => void) {}

  configure(config: IndustrialCameraConfig): void {
    const { enabled, width, height, targetFps } = config;
    // A browser preview can request a larger image than the native sensor's active area.
    // Use the same even dimensions for negotiation and SMIC validation.
    this.settings = {
      enabled, width: Math.max(64, Math.min(1440, width)) & ~1,
      height: Math.max(64, Math.min(1080, height)) & ~1, targetFps,
    };
    this.bytes = this.mbps = 0;
    this.since = performance.now();
    this.changed();
  }

  receive(bytes: ArrayBuffer): void {
    const cfg = this.settings;
    if (!cfg?.enabled || !this.listeners.size) return;
    const smic = new Uint8Array(bytes);
    const packet = unpackSmicFrame(smic, { borrowPayload: true });
    if (packet.width !== cfg.width || packet.height !== cfg.height) return;
    if (packet.codec !== 'rgba' || packet.payload.byteLength !== packet.width * packet.height * 4) {
      throw new Error('Invalid native SMIC readback');
    }
    const now = performance.now();
    this.bytes += bytes.byteLength;
    if (now - this.since >= 500) {
      this.mbps = this.bytes * .008 / (now - this.since);
      this.since = now;
      this.bytes = 0;
    }
    for (const listener of this.listeners) listener(packet, smic);
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  getBandwidthMbps(): number {
    return performance.now() - this.since > 1500 ? 0 : this.mbps;
  }

  dispose(): void {
    this.listeners.clear();
  }
}
