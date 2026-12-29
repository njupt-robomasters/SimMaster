import type { SimMasterDesktopBridge } from '@/contracts/DesktopBridge';

type RecoveryBridge = Pick<SimMasterDesktopBridge, 'isElectron' | 'webGpuRecovery' | 'webGpuAttempt'>;

export interface WebGpuAttempt {
  ready(): void;
  dispose(): void;
}

function desktop(): RecoveryBridge | undefined {
  return typeof window === 'undefined' ? undefined : window.simmasterDesktop;
}

let nextId = 0;
let retryRequested = false;

export function webGpuRecoveryReason() {
  return retryRequested ? null : desktop()?.webGpuRecovery ?? null;
}

/** Only an explicit user request to switch back to WebGPU clears crash recovery. */
export function retryWebGpu(): boolean {
  if (!webGpuRecoveryReason()) return true;
  retryRequested = desktop()?.webGpuAttempt?.('retry', 0) === true;
  return retryRequested;
}

/**
 * Arm before importing Three's WebGPU backend. The main process must acknowledge the
 * disk write before Chromium can start the device. Concurrent viewports have separate
 * lifetimes so disposing an older context cannot disarm a pending replacement.
 */
export function beginWebGpuAttempt(): WebGpuAttempt | null {
  if (webGpuRecoveryReason()) return null;
  const notify = desktop()?.webGpuAttempt;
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
