/** One non-blocking first-frame receipt per arena and drawing buffer. */
export class FramePresentation {
  private sync: WebGLSync | null = null;
  private state: 'empty' | 'pending' | 'complete' | 'lost' = 'empty';
  private generation = 0;
  private readonly listeners = new Set<(error: Error) => void>();

  get lost(): boolean { return this.state === 'lost'; }
  get hasSubmission(): boolean { return this.state === 'pending' || this.state === 'complete'; }

  watch(listener: (error: Error) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  fail(error: Error): void {
    if (this.lost) return;
    this.state = 'lost';
    for (const listener of this.listeners) listener(error);
  }

  reset(gl?: WebGL2RenderingContext): void {
    if (this.sync) gl?.deleteSync(this.sync);
    this.sync = null;
    this.generation++;
    this.state = 'empty';
  }

  submitted(gl?: WebGL2RenderingContext, queue?: Pick<GPUQueue, 'onSubmittedWorkDone'>): void {
    if (this.state !== 'empty') return;
    const generation = this.generation;
    if (queue) {
      this.state = 'pending';
      void queue.onSubmittedWorkDone().then(() => {
        if (generation === this.generation && !this.lost) this.state = 'complete';
      }, error => {
        if (generation === this.generation) this.fail(new Error(String(error)));
      });
    } else if (gl?.fenceSync) {
      this.sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
      if (!this.sync) {
        this.fail(new Error('WebGL2 frame fence unavailable'));
        return;
      }
      this.state = 'pending';
      gl.flush();
    } else {
      this.state = 'complete';
    }
  }

  presented(gl?: WebGL2RenderingContext): boolean {
    if (this.lost || gl?.isContextLost?.()) return false;
    if (this.sync && gl) {
      const result = gl.clientWaitSync(this.sync, 0, 0);
      if (result === gl.WAIT_FAILED) {
        gl.deleteSync(this.sync);
        this.sync = null;
        this.fail(new Error('WebGL2 frame submission failed'));
        return false;
      }
      if (result === gl.TIMEOUT_EXPIRED) return false;
      gl.deleteSync(this.sync);
      this.sync = null;
      this.state = 'complete';
    }
    return this.state === 'complete';
  }
}
