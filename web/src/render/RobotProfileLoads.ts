import type { RobotModelProgress } from '@/contracts';
import type { AssetModelLoader } from './AssetModelLoader';
import type { LoadedRobotProfile } from './RobotVisualRig';

interface PackageSlot {
  loader: AssetModelLoader;
  cancel: AbortController;
  model?: LoadedRobotProfile;
  pending?: Promise<void>;
  failed?: boolean;
  progress?: RobotModelProgress;
}

/** An imported package can replace every path under the same profile ID.
 * Keep each revision's JSON, XML, GLB and live GPU resources together. */
export class RobotProfileLoads {
  private readonly slots = new Map<string, PackageSlot>();
  private disposed = false;

  constructor(
    private readonly shared: AssetModelLoader,
    private readonly create: (profileId: string) => AssetModelLoader,
    private readonly read: (
      id: string, loader: AssetModelLoader, signal: AbortSignal, decoded: () => void,
    ) => Promise<LoadedRobotProfile | null>,
  ) {}

  private slot(id: string): PackageSlot {
    let slot = this.slots.get(id);
    if (!slot) {
      slot = { loader: this.create(id), cancel: new AbortController() };
      this.slots.set(id, slot);
    }
    return slot;
  }

  visible(id: string, placeholder: boolean): LoadedRobotProfile | undefined {
    if (!id || placeholder || this.disposed) return;
    const slot = this.slot(id);
    if (!slot.model && !slot.pending && !slot.failed) void this.load(id, slot);
    return slot.model;
  }

  async ensure(id: string, progress?: RobotModelProgress): Promise<void> {
    while (!this.disposed && id) {
      const slot = this.slot(id);
      if (slot.model) break;
      progress?.('loading');
      if (progress) slot.progress = progress;
      await this.load(id, slot);
      if (slot.cancel.signal.aborted) {
        // Keep a prewarm waiter attached to the newest revision without
        // replacing its foreground progress callback.
        progress = undefined;
        continue;
      }
      if (slot.progress === progress) slot.progress = undefined;
      if (!slot.model) {
        progress?.('failed');
        throw new Error(`Missing robot model: ${id}`);
      }
      break;
    }
    if (!this.disposed) progress?.('ready');
  }

  private load(id: string, slot: PackageSlot): Promise<void> {
    if (slot.pending) return slot.pending;
    const { signal } = slot.cancel;
    const read = () => this.read(id, slot.loader, signal, () => slot.progress?.('decoding'));
    const result = read().catch(async () => {
      if (signal.aborted) return null;
      await new Promise(done => setTimeout(done, 250));
      return signal.aborted ? null : read();
    });
    const cancelled = new Promise<null>(resolve => {
      signal.addEventListener('abort', () => resolve(null), { once: true });
    });
    slot.pending = Promise.race([result, cancelled]).then(model => {
      if (!signal.aborted && model) slot.model = model;
    }).catch(error => {
      if (signal.aborted) return;
      slot.failed = true;
      console.warn(`[RobotVisualRig] Failed to load robot profile '${id}':`, error);
    }).finally(() => { slot.pending = undefined; });
    return slot.pending;
  }

  invalidate(id: string): void {
    const slot = this.slots.get(id);
    if (!slot) return;
    this.slots.delete(id);
    slot.progress = undefined;
    slot.cancel.abort();
    for (const geometry of slot.model?.ownedGeometries ?? []) geometry.dispose();
    if (slot.loader !== this.shared) slot.loader.dispose();
  }

  dispose(): void {
    this.disposed = true;
    for (const id of this.slots.keys()) this.invalidate(id);
  }
}
