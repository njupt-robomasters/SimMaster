export interface SceneResource {
  dispose(): void;
}

// The assembled scene and its independent decal cache share the same two-entry
// limit. Looking up an entry before an async operation must not change recency.
export class SceneCache<T extends object> {
  private readonly entries = new Map<string, T>();

  constructor(private readonly release: (entry: T) => void) {}

  peek(key: string): T | undefined {
    return this.entries.get(key);
  }

  touch(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (entry) {
      this.entries.delete(key);
      this.entries.set(key, entry);
    }
    return entry;
  }

  set(key: string, entry: T): void {
    const previous = this.entries.get(key);
    if (previous === entry) return;
    this.entries.delete(key);
    if (previous) this.release(previous);
    this.entries.set(key, entry);
    if (this.entries.size <= 2) return;
    const oldest = this.entries.entries().next();
    if (!oldest.done) {
      const [id, evicted] = oldest.value;
      this.entries.delete(id);
      this.release(evicted);
    }
  }

  clear(): void {
    for (const entry of this.entries.values()) this.release(entry);
    this.entries.clear();
  }
}

type Timer = ReturnType<typeof setTimeout>;

// A retired WebGPU resource first waits for the next rendered frame. From
// there it must survive two more animation frames before the device can
// release it. Teardown may interrupt either phase.
export class SceneDisposals {
  private disposed = false;
  private readonly waiting = new Map<Timer, readonly SceneResource[]>();
  private readonly committed = new Set<SceneResource>();
  private readonly frames = new Set<{ id: number }>();
  private readonly fallbackTimers = new Set<Timer>();

  constructor(private readonly isWebGpu: boolean) {}

  retire(resources: readonly SceneResource[]): void {
    if (!resources.length) return;
    if (!this.isWebGpu || this.disposed) {
      for (const resource of resources) resource.dispose();
      return;
    }

    // A background tab may never commit the replacement. Each retirement
    // owns its deadline so one timeout cannot flush a younger batch.
    const timer = setTimeout(() => {
      if (!this.waiting.delete(timer)) return;
      for (const resource of resources) resource.dispose();
    }, 500);
    this.waiting.set(timer, resources);
  }

  notifyFrameRendered(): void {
    if (!this.waiting.size) return;
    const batch: SceneResource[] = [];
    for (const [timer, resources] of this.waiting) {
      clearTimeout(timer);
      for (const resource of resources) {
        this.committed.add(resource);
        batch.push(resource);
      }
    }
    this.waiting.clear();

    const release = () => {
      for (const resource of batch) {
        if (this.committed.delete(resource)) resource.dispose();
      }
    };
    if (typeof requestAnimationFrame !== 'function') {
      const timer = setTimeout(() => {
        this.fallbackTimers.delete(timer);
        release();
      }, 34);
      this.fallbackTimers.add(timer);
      return;
    }

    const frame = { id: 0 };
    this.frames.add(frame);
    frame.id = requestAnimationFrame(() => {
      if (this.disposed) return;
      frame.id = requestAnimationFrame(() => {
        this.frames.delete(frame);
        release();
      });
    });
  }

  dispose(): void {
    this.disposed = true;
    if (typeof cancelAnimationFrame === 'function') {
      for (const frame of this.frames) cancelAnimationFrame(frame.id);
    }
    this.frames.clear();
    for (const timer of this.fallbackTimers) clearTimeout(timer);
    this.fallbackTimers.clear();

    for (const [timer, resources] of this.waiting) {
      clearTimeout(timer);
      for (const resource of resources) resource.dispose();
    }
    this.waiting.clear();
    for (const resource of this.committed) resource.dispose();
    this.committed.clear();
  }
}
