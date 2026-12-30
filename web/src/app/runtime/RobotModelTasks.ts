import type { IRenderBackend, RenderRobotState, RobotModelProgress } from '@/contracts';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { resolveLanguagePreference } from '@/i18n';
import type { SimMasterRuntime } from '../SimMasterRuntime';

/** One foreground request per viewport. Only the latest selection may update its overlay. */
export class RobotModelTasks {
  private active?: { id: string; backend: IRenderBackend; done: Promise<void>; close(): void };
  private warmup?: AbortController;
  private prefetching?: string;
  private readonly queued = new Set<string>();
  private pending: string[] = [];
  private room = '';
  constructor(private readonly runtime: SimMasterRuntime) {}

  load(backend: IRenderBackend, id: string, login?: () => Promise<void>): Promise<void> {
    if (!login && this.active?.id === id && this.active.backend === backend) return this.active.done;
    this.active?.close();
    const en = resolveLanguagePreference(useAppStore.getState().language) === 'en-US';
    const file = `robots/${id}/model/robot.glb`;
    let percent = 0;
    let label = en ? 'Loading robot' : '正在加载战车';
    let token: number | undefined;
    const timer = setTimeout(() => {
      token = this.runtime.beginTransientTaskProgress?.(label, file, percent);
    }, 80);
    let closed = false;
    const update = (value: number, text: string) => {
      if (closed) return;
      label = text;
      percent = value;
      if (token !== undefined) this.runtime.updateTransientTaskProgress?.(percent, label, file, token);
    };
    const unwatch = this.runtime.assets?.watchFile?.(file, (received, total) => {
      if (total) update(80 * received / total, en ? 'Downloading robot' : '正在下载战车');
    });
    const onProgress: RobotModelProgress = (phase) => {
      if (phase === 'decoding') update(85, en ? 'Decoding model' : '正在解析模型');
      if (phase === 'ready') update(95, en ? 'Preparing robot' : '正在部署战车');
    };
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      unwatch?.();
      if (token !== undefined) this.runtime.endTransientTaskProgress?.(token);
      this.active = undefined;
    };
    let failed = false;
    const model = backend.ensureRobotModel(id, onProgress).catch((error) => {
      if (closed) return;
      failed = true;
      this.reportFailure(id, error);
    });
    const done = Promise.all([model, login?.()]).then(() => {
      if (!closed && !failed) update(100, en ? 'Robot ready' : '战车已就绪');
    }).finally(close);
    this.active = { id, backend, done, close };
    return done;
  }

  invalidate(id: string): void {
    if (this.active?.id === id) this.active.close();
    this.queued.delete(id);
    this.pending = this.pending.filter(item => item !== id);
    if (this.prefetching === id) {
      this.warmup?.abort();
      this.warmup = undefined;
      this.prefetching = undefined;
    }
  }

  reportFailure(id: string, error: unknown): void {
    offlineLogger.warn('RENDER', `Robot ${id} unavailable: ${String(error)}`);
    const en = resolveLanguagePreference(useAppStore.getState().language) === 'en-US';
    useAppStore.getState().pushToast('warning', en ? 'Robot model unavailable' : '战车模型加载失败', 3500, 'robot:model');
  }

  afterFrame(room: string, robots: readonly RenderRobotState[]): void {
    if (!this.runtime.assets?.prefetchRobotModel) return;
    if (this.room !== room) this.stopWarmup();
    this.room = room;
    for (const { profileId } of robots) {
      if (!profileId || this.queued.has(profileId)) continue;
      this.queued.add(profileId);
      if (useAppStore.getState().robotCatalog.some(entry => entry.profileId === profileId && entry.isCustomImported)) continue;
      this.pending.push(profileId);
    }
    if (this.warmup || !this.pending.length) return;
    const controller = this.warmup = new AbortController();
    const signal = controller.signal;
    const next = () => {
      if (signal.aborted) return;
      if (!this.pending.length) {
        this.warmup = undefined;
        return;
      }
      const run = async () => {
        if (signal.aborted) return;
        signal.removeEventListener('abort', cancel);
        const id = this.pending.shift();
        if (!id) { next(); return; }
        this.prefetching = id;
        try {
          await this.runtime.assets.prefetchRobotModel(id, signal);
        } catch (error) {
          if (!signal.aborted) offlineLogger.debug('RENDER', `Prefetch ${id}: ${String(error)}`);
        }
        if (!signal.aborted) this.prefetching = undefined;
        next();
      };
      const idle = typeof requestIdleCallback === 'function';
      const handle = idle ? requestIdleCallback(run) : globalThis.setTimeout(run, 500);
      const cancel = () => idle ? cancelIdleCallback(Number(handle)) : clearTimeout(handle);
      signal.addEventListener('abort', cancel, { once: true });
    };
    next();
  }

  stopWarmup(): void {
    if (!this.room) return;
    this.pending.length = 0;
    this.queued.clear();
    this.warmup?.abort();
    this.warmup = undefined;
    this.prefetching = undefined;
    this.room = '';
  }

  dispose(): void {
    this.active?.close();
    this.stopWarmup();
  }
}
