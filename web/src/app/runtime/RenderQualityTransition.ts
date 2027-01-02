import type { IRenderBackend, RenderQualityConfig } from '@/contracts';

function pipelineKey(q: RenderQualityConfig): string {
  return [q.preset, q.msaa, q.renderScale, q.planarReflections].join('|');
}

/**
 * Keep submitting the active pipeline while a new preset settles. Camera ISP,
 * FPS and the shadow intensity switch remain live during the debounce.
 */
export class RenderQualityTransition {
  private pending?: {
    key: string;
    cancel: AbortController;
    timer?: ReturnType<typeof setTimeout>;
    ready: boolean;
  };

  constructor(
    private readonly backend: IRenderBackend,
    private applied: RenderQualityConfig,
    private readonly progress: (fraction: number | null) => void,
    private readonly fail: (error: unknown) => void,
  ) {}

  request(next: RenderQualityConfig): void {
    const key = pipelineKey(next);
    if (this.pending?.key === key) return;
    this.cancel();
    if (key === pipelineKey(this.applied) || !this.backend.prepareQuality) {
      this.applied = next;
      this.backend.setQuality(next);
      return;
    }
    const cancel = new AbortController();
    // Scaling alone reuses all passes. Coalesce requests until the next draw:
    // resizing the live canvas any earlier would clear its last presented image.
    if (pipelineKey({ ...next, renderScale: this.applied.renderScale }) === pipelineKey(this.applied)) {
      this.pending = { key, cancel, ready: true };
      return;
    }
    const timer = setTimeout(async () => {
      if (cancel.signal.aborted) return;
      this.progress(45);
      try {
        await this.backend.prepareQuality!(next, cancel.signal);
        if (this.pending?.cancel === cancel) {
          this.pending.ready = true;
          this.progress(90);
        }
      } catch (error) {
        if (!cancel.signal.aborted) {
          if (this.pending?.cancel === cancel) {
            this.pending = undefined;
            cancel.abort();
            this.progress(null);
          }
          this.fail(error);
        }
      }
    }, 150);
    this.pending = { key, timer, cancel, ready: false };
    this.progress(10);
  }

  beforeDraw(next: RenderQualityConfig): RenderQualityConfig {
    const key = pipelineKey(next);
    if (key !== (this.pending?.key ?? pipelineKey(this.applied))) this.request(next);
    if (!this.pending) return next;
    if (this.pending.ready) {
      this.backend.setQuality(next);
      this.applied = next;
      this.pending = undefined;
      this.progress(null);
      return next;
    }
    const { preset, msaa, renderScale, planarReflections } = this.applied;
    return { ...next, preset, msaa, renderScale, planarReflections };
  }

  cancel(): void {
    if (!this.pending) return;
    clearTimeout(this.pending.timer);
    this.pending.cancel.abort();
    this.pending = undefined;
    this.progress(null);
  }
}
