import type { IRenderBackend, RenderRobotState, RobotModelProgress } from '@/contracts';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { resolveLanguagePreference } from '@/i18n';
import type { SimMasterRuntime } from '../SimMasterRuntime';

/** One foreground request per viewport. Only the latest selection may update its overlay. */
export class RobotModelTasks {
  private active?: { id: string; done: Promise<void>; close(): void };
  private warmup?: AbortController;
  private room = '';
  constructor(private readonly runtime: SimMasterRuntime) {}

  load(backend: IRenderBackend, id: string, login?: () => Promise<void>): Promise<void> {
    if (!login && this.active?.id === id) return this.active.done;
    this.active?.close();
    const en = resolveLanguagePreference(useAppStore.getState().language) === 'en-US';
    const file = `robots/${id}/model/robot.glb`;
    let percent = 0;
    let label = en ? 'Loading robot' : '正在加载战车';
    let token: number | undefined;
    const timer = setTimeout(() => {
      token = this.runtime.beginTransientTaskProgress?.(label, file, percent);
    }, 80);
    const update = (value: number, text: string) => {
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
    let closed = false;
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
      offlineLogger.warn('RENDER', `Robot ${id} unavailable: ${String(error)}`);
      useAppStore.getState().pushToast('warning', en ? 'Robot model unavailable' : '战车模型加载失败', 3500, 'robot:model');
    });
    const done = Promise.all([model, login?.()]).then(() => {
      if (!closed && !failed) update(100, en ? 'Robot ready' : '战车已就绪');
    }).finally(close);
    this.active = { id, done, close };
    return done;
  }

  afterFrame(room: string, robots: readonly RenderRobotState[]): void {
    if (this.room === room || !this.runtime.assets?.prefetchRobotModel) return;
    this.stopWarmup();
    const ids = [...new Set(robots.map((r) => r.profileId).filter(Boolean))];
    if (!ids.length) return;
    this.room = room;
    const controller = this.warmup = new AbortController();
    const signal = controller.signal;
    const next = () => {
      if (!ids.length || signal.aborted) return;
      const run = async () => {
        if (signal.aborted) return;
        signal.removeEventListener('abort', cancel);
        const id = ids.shift()!;
        try {
          await this.runtime.assets.prefetchRobotModel(id, signal);
        } catch (error) {
          if (!signal.aborted) offlineLogger.debug('RENDER', `Prefetch ${id}: ${String(error)}`);
        }
        next();
      };
      const idle = typeof requestIdleCallback === 'function';
      const handle = idle ? requestIdleCallback(run) : window.setTimeout(run, 500);
      const cancel = () => idle ? cancelIdleCallback(handle) : clearTimeout(handle);
      signal.addEventListener('abort', cancel, { once: true });
    };
    next();
  }

  stopWarmup(): void {
    this.warmup?.abort();
    this.warmup = undefined;
    this.room = '';
  }

  dispose(): void {
    this.active?.close();
    this.stopWarmup();
  }
}
