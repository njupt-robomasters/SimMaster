import type { GpuPreference } from '@/contracts';
import { webGpuRecoveryReason } from '@/app/WebGpuRecovery';

export { retryWebGpu, webGpuRecoveryReason } from '@/app/WebGpuRecovery';

/**
 * A newly built context must use the running Chromium process's preference, even
 * before hydration or when another preference is awaiting restart confirmation.
 */
export function contextPowerPreference(preference: GpuPreference): GpuPreference {
  const bridge = typeof window === 'undefined' ? undefined : window.simmasterDesktop;
  return bridge?.appliedGpuPreference ?? preference;
}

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
