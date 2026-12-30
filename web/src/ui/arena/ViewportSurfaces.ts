import type { RenderBackendId } from '@/contracts';
import type { ViewportLayers } from '@/app/runtime/ViewportHandoff';

/** The input element never moves. Only its pointer-transparent children change. */
export class ViewportSurfaces implements ViewportLayers {
  private front?: HTMLCanvasElement;
  private backup?: HTMLCanvasElement;
  private ready = false;
  private pinned = false;
  private pendingPin?: AbortSignal;

  constructor(
    private readonly host: HTMLElement,
    private readonly freezeCanvas: HTMLCanvasElement,
    private readonly showFreeze: (visible: boolean) => void,
    private readonly copyLastFrame: (canvas: HTMLCanvasElement) => boolean,
  ) {}

  create(id: RenderBackendId): HTMLCanvasElement {
    const canvas = document.createElement('canvas');
    canvas.className = 'absolute inset-0 w-full h-full pointer-events-none';
    canvas.dataset.renderBackend = id;
    canvas.style.visibility = 'hidden';
    if (!this.front) canvas.dataset.arenaVisualReady = 'false';
    this.host.append(canvas);
    return canvas;
  }

  reveal(canvas: HTMLCanvasElement): void {
    this.front?.removeAttribute('data-arena-visual-ready');
    this.front = canvas;
    canvas.dataset.arenaVisualReady = String(this.ready);
    canvas.style.visibility = 'visible';
    this.pendingPin = undefined;
    this.pinned = false;
    this.showFreeze(false);
  }

  remember(canvas: HTMLCanvasElement): void {
    // Keep one small, GPU-independent recovery image. Capture only on a view change,
    // while the drawing buffer is valid, never on every simulation tick.
    const backup = document.createElement('canvas');
    backup.width = Math.min(640, canvas.width);
    backup.height = Math.max(1, Math.round(backup.width * canvas.height / canvas.width));
    try {
      const ctx = backup.getContext('2d');
      if (ctx) {
        ctx.drawImage(canvas, 0, 0, backup.width, backup.height);
        this.backup = backup;
      }
    } catch {
      // A protected drawing buffer cannot be copied. The live layer stays visible.
      this.backup = undefined;
    }
  }

  syncArenaReady(ready: boolean): void {
    this.ready = ready;
    if (this.front) this.front.dataset.arenaVisualReady = String(ready);
  }

  markReady(ready: boolean): void {
    this.syncArenaReady(ready);
    if (ready) this.showFreeze(false);
    else if (this.front && !this.pinned) {
      // The camera may have moved since the view changed. Prefer the latest
      // presentation, keeping the independent image for a lost GPU context.
      if (!this.copyLastFrame(this.freezeCanvas)) {
        if (!this.backup) return;
        const ctx = this.freezeCanvas.getContext('2d');
        if (!ctx) return;
        this.freezeCanvas.width = this.backup.width;
        this.freezeCanvas.height = this.backup.height;
        ctx.drawImage(this.backup, 0, 0);
      }
      this.showFreeze(true);
    }
  }

  async freeze(signal: AbortSignal): Promise<boolean> {
    const memory = (navigator as Navigator & { deviceMemory?: number }).deviceMemory;
    if (!memory || memory > 4 || !this.front || signal.aborted) return false;
    if (!this.copyLastFrame(this.freezeCanvas)) return false;
    this.pendingPin = signal;
    this.pinned = true;
    this.showFreeze(true);
    // Keep the old context until the compositor has shown the freeze canvas.
    await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())));
    if (this.pendingPin !== signal) return false;
    this.pendingPin = undefined;
    const visible = !signal.aborted && this.freezeCanvas.isConnected && Number(getComputedStyle(this.freezeCanvas).opacity) >= 1;
    if (!visible) {
      this.pinned = false;
      this.showFreeze(false);
    }
    return visible;
  }

  discard(canvas: HTMLCanvasElement): void {
    canvas.remove();
    if (this.front === canvas) {
      this.front = undefined;
      const remaining = this.host.querySelector<HTMLCanvasElement>('canvas[data-render-backend]');
      if (remaining) remaining.dataset.arenaVisualReady = 'false';
    }
  }
}
