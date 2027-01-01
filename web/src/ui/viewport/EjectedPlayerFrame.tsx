import { useLayoutEffect, useRef, type RefObject } from 'react';
import type { ArenaViewportController } from '@/app/ArenaViewportController';

type FrameSource = Pick<ArenaViewportController, 'drawLastFrameToCanvas'>;

/** Red cards disconnect the player's video. Keep this copy independent of the
 * backend switch overlay, which may refresh while the penalty is still active. */
export function EjectedPlayerFrame({ source, ejected, ready }: {
  source: RefObject<FrameSource | null>;
  ejected: boolean;
  ready: boolean;
}) {
  const frame = useRef<HTMLCanvasElement>(null);
  const hadPicture = useRef(false);
  useLayoutEffect(() => {
    if (!ejected) hadPicture.current = ready;
  }, [ejected, ready]);
  useLayoutEffect(() => {
    if (!ejected) return;
    const canvas = frame.current!;
    const copied = hadPicture.current && source.current?.drawLastFrameToCanvas(canvas);
    // A new client joining an ejected seat has no eligible previous image.
    if (!copied) canvas.width = 1;
    canvas.dataset.ejectedFrame = copied ? 'held' : 'disconnected';
  }, [source, ejected]);

  if (!ejected) return null;
  return (
    <canvas ref={frame} aria-hidden="true"
      className="pointer-events-none fixed inset-0 z-[2] block h-full w-full bg-[#3E4348] grayscale" />
  );
}
