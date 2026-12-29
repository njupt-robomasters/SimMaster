/** A non-blocking fence for the first submitted image on a newly created device. */
export class FramePresentation {
  private sync: WebGLSync | null = null;
  private waiting = false;
  private complete = false;
  private generation = 0;
  private lost = false;
  private readonly listeners = new Set<(error: Error) => void>();

  watch(listener: (error: Error) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  fail(error: Error): void {
    if (this.lost) return;
    this.lost = true;
    this.complete = false;
    for (const listener of this.listeners) listener(error);
  }

  reset(gl?: WebGL2RenderingContext): void {
    if (this.sync) gl?.deleteSync(this.sync);
    this.sync = null;
    this.generation++;
    this.waiting = false;
    this.complete = false;
    this.lost = false;
  }

  submitted(gl?: WebGL2RenderingContext, queue?: Pick<GPUQueue, 'onSubmittedWorkDone'>): void {
    if (this.complete || this.waiting || this.lost) return;
    const generation = this.generation;
    if (queue) {
      this.waiting = true;
      void queue.onSubmittedWorkDone().then(() => {
        if (generation === this.generation && !this.lost) this.complete = true;
      }, error => {
        if (generation === this.generation) this.fail(new Error(String(error)));
      });
    } else if (gl?.fenceSync) {
      this.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!this.sync) throw new Error('WebGL2 frame fence unavailable');
      this.waiting = true;
      gl.flush();
    } else {
      this.complete = true;
    }
  }

  presented(gl?: WebGL2RenderingContext): boolean {
    if (this.lost || gl?.isContextLost?.()) return false;
    if (this.sync && gl) {
      const result = gl.clientWaitSync(this.sync, 0, 0);
      if (result === gl.WAIT_FAILED) throw new Error('WebGL2 frame submission failed');
      if (result === gl.TIMEOUT_EXPIRED) return false;
      gl.deleteSync(this.sync);
      this.sync = null;
      this.complete = true;
    }
    return this.complete;
  }
}
