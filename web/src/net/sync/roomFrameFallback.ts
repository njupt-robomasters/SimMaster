import { HOST_LOST_MS } from '../netConstants';

/** Background tabs can throttle both animation frames and the main-thread timer. */
export function startRoomFrameFallback(advance: () => void, timeSincePoseMs: () => number): () => void {
  const interval = HOST_LOST_MS / 12;
  const tick = () => {
    if (Math.round(timeSincePoseMs()) >= interval) advance();
  };
  const timer = setInterval(tick, interval);
  let worker: Worker | null = null;
  let workerUrl: string | null = null;

  const disposeWorker = () => {
    try { worker?.terminate(); } catch { /* already stopped */ }
    worker = null;
    if (workerUrl) {
      try { URL.revokeObjectURL(workerUrl); } catch { /* already released */ }
      workerUrl = null;
    }
  };

  if (typeof Worker === 'function' && typeof Blob === 'function' && typeof URL?.createObjectURL === 'function') {
    try {
      const script = `setInterval(() => postMessage(0), ${Math.max(50, Math.round(interval))});`;
      workerUrl = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
      worker = new Worker(workerUrl);
      worker.onmessage = tick;
    } catch {
      disposeWorker();
    }
  }

  return () => {
    clearInterval(timer);
    disposeWorker();
  };
}
