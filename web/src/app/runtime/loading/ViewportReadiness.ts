import type { ArenaId, VenueId } from '@/contracts';
import { makeVisualKey } from '../bundleCatalogResolver';

export type ArenaAssetsReadyListener = (arenaId: ArenaId, venueId: VenueId) => void;

/** Restore and in-session switches have independent simulation readiness barriers. */
class SessionGate {
  private blocked = false;
  private readonly waiters = new Set<() => void>();

  get pending(): boolean {
    return this.blocked;
  }

  begin(): void {
    this.blocked = true;
  }

  resolve(): void {
    this.blocked = false;
    for (const done of this.waiters) done();
  }

  async wait(timeoutMs: number): Promise<void> {
    if (!this.blocked) return;
    await new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.waiters.add(done);
    });
  }
}

interface VisualWaiter {
  key: string;
  resolve: (ready: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** One visual key belongs to one arena and venue. Unrelated presentations never release its waiters. */
export class ViewportReadiness {
  readonly restoreSession = new SessionGate();
  readonly switchSession = new SessionGate();
  readonly timeoutMs: number;
  readonly coldBootTimeoutMs: number;

  private bootAssetsReady = false;
  private readonly bootAssetsReadyResolvers: Array<() => void> = [];
  private readonly visualReadyWaiters: VisualWaiter[] = [];
  private activeVisualReadyKey: string | null = null;
  private failedVisual: { key: string; message: string } | null = null;
  private readonly arenaAssetsReadyListeners = new Set<ArenaAssetsReadyListener>();
  private readonly entryModelLoaders = new Set<(profileId: string) => Promise<void>>();
  private viewportBootDrivers = 0;

  constructor(timeoutMs?: number) {
    this.timeoutMs = Math.max(50, timeoutMs ?? 8000);
    this.coldBootTimeoutMs = Math.max(50, timeoutMs ?? 30_000);
  }

  get activeKey(): string | null {
    return this.activeVisualReadyKey;
  }

  get failure(): Readonly<{ key: string; message: string }> | null {
    return this.failedVisual;
  }

  get hasArenaListeners(): boolean {
    return this.arenaAssetsReadyListeners.size > 0;
  }

  get assetsReady(): boolean {
    return this.bootAssetsReady;
  }

  dispose(): void {
    this.resolveBootAssetsReady();
    this.restoreSession.resolve();
    this.switchSession.resolve();
    for (const waiter of this.visualReadyWaiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve(false);
    }
    this.arenaAssetsReadyListeners.clear();
    this.entryModelLoaders.clear();
  }

  subscribeArenaAssetsReady(listener: ArenaAssetsReadyListener, prepareModel?: (profileId: string) => Promise<void>): () => void {
    this.arenaAssetsReadyListeners.add(listener);
    if (prepareModel) this.entryModelLoaders.add(prepareModel);
    return () => {
      this.arenaAssetsReadyListeners.delete(listener);
      if (prepareModel) this.entryModelLoaders.delete(prepareModel);
    };
  }

  prepareEntryModels(profileId: string): Promise<void>[] {
    return Array.from(this.entryModelLoaders, prepare => prepare(profileId));
  }

  emitArenaAssetsReady(arenaId: ArenaId, venueId: VenueId): void {
    for (const listener of this.arenaAssetsReadyListeners) {
      try { listener(arenaId, venueId); } catch { /* Keep independent viewport listeners isolated. */ }
    }
  }

  resolveBootAssetsReady(): void {
    if (this.bootAssetsReady) return;
    this.bootAssetsReady = true;
    for (const resolve of this.bootAssetsReadyResolvers.splice(0)) resolve();
  }

  async waitForBootAssetsReady(initialized: () => boolean): Promise<void> {
    if (this.bootAssetsReady) return;
    await Promise.resolve();
    if (!initialized() || this.bootAssetsReady) return;
    // Startup always releases this gate in finally. A slow download must not trigger a
    // second, uncached request for the same HDR or GLB from the viewport.
    await new Promise<void>((resolve) => this.bootAssetsReadyResolvers.push(resolve));
  }

  private settleVisualWaiters(key: string, ready: boolean): void {
    for (let i = this.visualReadyWaiters.length - 1; i >= 0; i -= 1) {
      const waiter = this.visualReadyWaiters[i];
      if (waiter.key !== key) continue;
      clearTimeout(waiter.timer);
      this.visualReadyWaiters.splice(i, 1);
      waiter.resolve(ready);
    }
  }

  invalidateArenaVisualReady(): void {
    this.activeVisualReadyKey = null;
    this.failedVisual = null;
  }

  notifyArenaVisualFailure(arenaId: ArenaId, venueId: VenueId, message: string): void {
    const key = makeVisualKey(arenaId, venueId);
    this.failedVisual = { key, message };
    this.settleVisualWaiters(key, false);
  }

  notifyArenaVisualReady(arenaId: ArenaId, venueId: VenueId): string {
    const key = makeVisualKey(arenaId, venueId);
    this.activeVisualReadyKey = key;
    this.failedVisual = null;
    this.settleVisualWaiters(key, true);
    return key;
  }

  waitForArenaVisualReady(arenaId: ArenaId, venueId: VenueId, timeoutMs = this.timeoutMs): Promise<boolean> {
    const key = makeVisualKey(arenaId, venueId);
    if (this.failedVisual?.key === key) return Promise.resolve(false);
    if (this.activeVisualReadyKey === key) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const waiter = {
        key, resolve,
        timer: setTimeout(() => {
          const i = this.visualReadyWaiters.indexOf(waiter);
          if (i >= 0) this.visualReadyWaiters.splice(i, 1);
          resolve(false);
        }, timeoutMs),
      };
      this.visualReadyWaiters.push(waiter);
    });
  }

  /** Registers an active 3D viewport controller driving real monotonic boot progress milestones. */
  attachViewportBootDriver(): () => void {
    this.viewportBootDrivers += 1;
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      this.viewportBootDrivers = Math.max(0, this.viewportBootDrivers - 1);
    };
  }

  hasViewportBootDriver(): boolean {
    return this.viewportBootDrivers > 0;
  }
}
