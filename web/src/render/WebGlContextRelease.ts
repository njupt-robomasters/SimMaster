const pending = new WeakMap<HTMLCanvasElement, () => void>();

/** A detached canvas can be reused before it is inserted into the DOM again. */
export function cancelWebGlRelease(canvas: HTMLCanvasElement): void {
  pending.get(canvas)?.();
}

/** Let the compositor consume the retired canvas before invalidating its shared image. */
export function releaseWebGlContext(canvas: HTMLCanvasElement, loseContext: () => void): void {
  cancelWebGlRelease(canvas);
  const page = canvas.ownerDocument;
  const view = page?.defaultView;
  if (canvas.isConnected || !view?.requestAnimationFrame || page.visibilityState !== 'visible') {
    loseContext();
    return;
  }

  const cancel = () => {
    pending.delete(canvas);
    view.cancelAnimationFrame(frame);
    view.clearTimeout(timer);
    page.removeEventListener('visibilitychange', finish);
    view.removeEventListener('pagehide', finish);
  };
  const finish = () => {
    if (pending.get(canvas) !== cancel) return;
    cancel();
    if (!canvas.isConnected) loseContext();
  };

  // rAF runs before paint and can pause indefinitely on an occluded window.
  let frame = view.requestAnimationFrame(() => { frame = view.requestAnimationFrame(finish); });
  const timer = view.setTimeout(finish, 250);
  pending.set(canvas, cancel);
  page.addEventListener('visibilitychange', finish);
  view.addEventListener('pagehide', finish);
}
