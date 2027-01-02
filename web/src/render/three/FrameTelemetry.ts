import type * as THREE from 'three';
import type { RenderBackendId, RenderStats } from '@/contracts';
import { resolveWebGlPlatformProfile } from '@/platform';
import type { ThreeDevice, UnifiedRenderer } from './ThreeDevice';

interface WebGlDisjointTimerQueryExt {
  readonly TIME_ELAPSED_EXT: number;
  readonly GPU_DISJOINT_EXT: number;
}

const GPU_TIMER_POLL_STRIDE = 10;

/** Frame cadence is measured separately from CPU work and optional GPU timer queries. */
export class FrameTelemetry {
  private lastRenderPerfMs?: number;
  readonly resetFrameClock = () => { this.lastRenderPerfMs = undefined; };
  private smoothedFrameMs = 16.67;
  private smoothedFps = 60;
  private smoothedRenderWorkMs: number | null = null;
  private webglTimerExt: WebGlDisjointTimerQueryExt | null = null;
  private webglTimerQueries: WebGLQuery[] = [];
  private webglGpuTimeMs: number | null = null;
  private lastDrawCalls = 0;
  private lastTriangles = 0;
  private webglRenderer: THREE.WebGLRenderer | null = null;
  private activeQuery: WebGLQuery | null = null;
  private workStart = 0;
  private statsReadPending = false;
  private framesSinceLastPoll = 0;

  attach(glRenderer: THREE.WebGLRenderer): void {
    this.webglRenderer = glRenderer;
    try {
      const gl = glRenderer.getContext() as WebGL2RenderingContext | null;
      if (!gl || !resolveWebGlPlatformProfile(gl).supportsTimerQueries) {
        this.webglTimerExt = null;
        return;
      }
      const ext =
        typeof gl.createQuery === 'function'
          ? (gl.getExtension('EXT_disjoint_timer_query_webgl2') as WebGlDisjointTimerQueryExt | null)
          : null;
      this.webglTimerExt = ext && typeof ext.TIME_ELAPSED_EXT === 'number' ? ext : null;
    } catch {
      this.webglTimerExt = null;
    }
  }

  beginFrame(canvas: HTMLCanvasElement | null): number {
    const perfStart = performance.now();
    // A suspended tab did not render a slow frame. Preserve both moving averages.
    const dt = perfStart - (this.lastRenderPerfMs ?? perfStart);
    if (dt > 0 && dt <= 250) {
      this.smoothedFrameMs = this.smoothedFrameMs * 0.9 + dt * 0.1;
      const instFps = 1000 / Math.max(1, this.smoothedFrameMs);
      this.smoothedFps = this.smoothedFps * 0.85 + instFps * 0.15;
    }
    this.lastRenderPerfMs = canvas?.ownerDocument?.hidden ? undefined : perfStart;
    return perfStart;
  }

  beginWork(): void {
    this.pollWebGlTimerQueries();
    this.activeQuery = null;
    if (
      this.webglRenderer &&
      this.webglTimerExt &&
      this.webglTimerQueries.length < 6
    ) {
      try {
        const gl = this.webglRenderer.getContext() as WebGL2RenderingContext;
        const query = gl.createQuery();
        if (query) {
          gl.beginQuery(this.webglTimerExt.TIME_ELAPSED_EXT, query);
          this.activeQuery = query;
        }
      } catch {
        this.activeQuery = null;
      }
    }
    this.workStart = performance.now();
  }

  endWork(): void {
    if (this.activeQuery && this.webglRenderer && this.webglTimerExt) {
      const gl = this.webglRenderer.getContext() as WebGL2RenderingContext;
      try {
        gl.endQuery(this.webglTimerExt.TIME_ELAPSED_EXT);
        this.webglTimerQueries.push(this.activeQuery);
      } catch {
        try {
          gl.deleteQuery(this.activeQuery);
        } catch { /* intentionally ignored: cleanup failure on lost context */ }
      }
    }
    const renderWorkElapsedMs = performance.now() - this.workStart;
    if (Number.isFinite(renderWorkElapsedMs) && renderWorkElapsedMs > 0) {
      this.smoothedRenderWorkMs =
        this.smoothedRenderWorkMs === null
          ? renderWorkElapsedMs
          : this.smoothedRenderWorkMs * 0.85 + renderWorkElapsedMs * 0.15;
    }
    this.activeQuery = null;
  }

  recordDraw(renderer: Pick<UnifiedRenderer, 'info'>): void {
    const renderInfo = renderer.info?.render;
    if (renderInfo) {
      // WebGPURenderer reports per-frame draw calls in `render.drawCalls` (`render.calls` is cumulative);
      // WebGLRenderer reports per-frame draw calls in `render.calls`.
      this.lastDrawCalls = renderInfo.drawCalls ?? renderInfo.calls ?? this.lastDrawCalls;
      this.lastTriangles = renderInfo.triangles ?? this.lastTriangles;
    }
  }

  stats(backendId: RenderBackendId, device: Pick<ThreeDevice, 'backendBadge' | 'gpuName'>, activeArenaId: string): RenderStats {
    this.statsReadPending = true;
    const measuredRenderWorkMs =
      this.webglGpuTimeMs !== null && this.webglGpuTimeMs > 0
        ? this.webglGpuTimeMs
        : this.smoothedRenderWorkMs !== null && this.smoothedRenderWorkMs > 0
          ? this.smoothedRenderWorkMs
          : null;
    return {
      backendId,
      backendBadge: device.backendBadge,
      gpuName: device.gpuName,
      fps: Math.round(this.smoothedFps * 10) / 10,
      frameTimeMs: Math.round(this.smoothedFrameMs * 100) / 100,
      gpuUtilizationPct: null,
      renderWorkMs:
        measuredRenderWorkMs !== null ? Math.round(measuredRenderWorkMs * 100) / 100 : null,
      drawCalls: this.lastDrawCalls,
      triangles: this.lastTriangles,
      activeArenaId,
    };
  }

  private pollWebGlTimerQueries(): void {
    if (!this.webglRenderer || !this.webglTimerExt || this.webglTimerQueries.length === 0) {
      return;
    }
    this.framesSinceLastPoll += 1;
    if (!this.statsReadPending && this.framesSinceLastPoll < GPU_TIMER_POLL_STRIDE) {
      return;
    }
    this.statsReadPending = false;
    this.framesSinceLastPoll = 0;
    try {
      const gl = this.webglRenderer.getContext() as WebGL2RenderingContext;
      let disjoint: boolean | null = null;
      while (this.webglTimerQueries.length > 0) {
        const query = this.webglTimerQueries[0];
        const available = Boolean(gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE));
        if (!available) break;
        // Lazily check GPU_DISJOINT_EXT only when at least one query result is actually ready.
        if (disjoint === null) {
          disjoint = Boolean(gl.getParameter(this.webglTimerExt.GPU_DISJOINT_EXT));
        }
        this.webglTimerQueries.shift();
        if (!disjoint) {
          const elapsedNs = Number(gl.getQueryParameter(query, gl.QUERY_RESULT));
          if (Number.isFinite(elapsedNs) && elapsedNs > 0) {
            const elapsedMs = elapsedNs / 1e6;
            this.webglGpuTimeMs =
              this.webglGpuTimeMs === null
                ? elapsedMs
                : this.webglGpuTimeMs * 0.85 + elapsedMs * 0.15;
          }
        }
        gl.deleteQuery(query);
      }
    } catch { /* intentionally ignored: webGL2 timer query readback quirks */ }
  }

  dispose(): void {
    if (this.webglRenderer && this.webglTimerQueries.length > 0) {
      try {
        const gl = this.webglRenderer.getContext() as WebGL2RenderingContext;
        for (const q of this.webglTimerQueries) {
          gl.deleteQuery(q);
        }
      } catch { /* intentionally ignored: timer query cleanup errors */ }
    }
    this.webglTimerQueries = [];
    this.webglTimerExt = null;
    this.webglGpuTimeMs = null;
    this.smoothedRenderWorkMs = null;
    this.webglRenderer = null;
  }
}
