import { webGpuRecoveryReason } from '@/platform/WebGpuRecovery';

export { retryWebGpu, webGpuRecoveryReason } from '@/platform/WebGpuRecovery';

export interface WebGpuAttempt {
  ready(): void;
  dispose(): void;
}

let nextId = 0;

/**
 * Arm before importing Three's WebGPU backend. The main process must acknowledge the
 * disk write before Chromium can start the device. Concurrent viewports have separate
 * lifetimes so disposing an older context cannot disarm a pending replacement.
 */
export function beginWebGpuAttempt(): WebGpuAttempt | null {
  if (webGpuRecoveryReason()) return null;
  const notify = typeof window === 'undefined' ? undefined : window.simmasterDesktop?.webGpuAttempt;
  const id = ++nextId;
  if (notify && !notify('begin', id)) return null;
  let pending = true;
  let disposed = false;
  return {
    ready() {
      if (!pending || disposed) return;
      pending = false;
      notify?.('ready', id);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      notify?.('dispose', id);
    },
  };
}
