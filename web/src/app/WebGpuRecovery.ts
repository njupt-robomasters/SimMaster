import type { RenderBackendId } from '@/contracts';

function desktop() {
  return typeof window === 'undefined' ? undefined : window.simmasterDesktop;
}

let retryRequested = false;

export function webGpuRecoveryReason() {
  return retryRequested ? null : desktop()?.webGpuRecovery ?? null;
}

const recoveryKeys = {
  'gpu-crash': 'gpu.recovery.gpu-crash',
  'renderer-crash': 'gpu.recovery.renderer-crash',
  interrupted: 'gpu.recovery.interrupted',
} as const;

export function webGpuRecoveryMessageKey() {
  const reason = webGpuRecoveryReason();
  return reason ? recoveryKeys[reason] : null;
}

/** Only an explicit user request to switch back to WebGPU clears crash recovery. */
export function retryWebGpu(): boolean {
  if (!webGpuRecoveryReason()) return true;
  retryRequested = desktop()?.webGpuAttempt?.('retry', 0) === true;
  return retryRequested;
}

export function initialWebBackend(saved?: RenderBackendId): RenderBackendId {
  if (webGpuRecoveryReason()) return 'three-webgl2';
  // Native rendering requires a fresh session, ticket and first camera frame.
  return saved && saved !== 'render-shm' ? saved : 'three-webgpu';
}
