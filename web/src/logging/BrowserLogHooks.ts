interface BrowserLogSink {
  fatal(category: string, message: string, context?: unknown): void;
  error(category: string, message: string, context?: unknown): void;
  warn(category: string, message: string): void;
  flush(): Promise<void>;
}

/** Owns a single registration for the lifetime of one logger. */
export class BrowserLogHooks {
  private uninstall: (() => void) | null = null;

  install(logger: BrowserLogSink): () => void {
    if (this.uninstall) {
      return this.uninstall;
    }
    if (typeof globalThis.addEventListener !== 'function') {
      return () => {};
    }

    const onError = (event: Event) => {
      const errEvent = event as ErrorEvent;
      const err = errEvent.error;
      const msg = errEvent.message || (err instanceof Error ? err.message : 'Uncaught window error');
      const location =
        errEvent.filename ? ` (${errEvent.filename}:${errEvent.lineno}:${errEvent.colno})` : '';
      logger.fatal('WindowError', `${msg}${location}`, err instanceof Error ? err : undefined);
    };

    const onUnhandledRejection = (event: Event) => {
      const rej = event as PromiseRejectionEvent;
      const reason = rej.reason;
      const msg = reason instanceof Error ? reason.message : String(reason);
      logger.error(
        'UnhandledRejection',
        msg,
        reason instanceof Error ? reason : { reason: String(reason) },
      );
    };

    const onWebGlContextLost = (event: Event) => {
      const target = event.target as HTMLElement | null;
      const label = target?.id || target?.tagName || 'canvas';
      const message = `WebGL context lost on ${label}`;
      if (!event.cancelable) logger.fatal('WebGL', message);
      else {
        // Capture runs before the canvas can opt into context recovery.
        setTimeout(() => {
          if (event.defaultPrevented) logger.warn('WebGL', message);
          else logger.fatal('WebGL', message);
        }, 0);
      }
    };

    const onPageHide = () => {
      void logger.flush();
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
        void logger.flush();
      }
    };

    globalThis.addEventListener('error', onError);
    globalThis.addEventListener('unhandledrejection', onUnhandledRejection);
    globalThis.addEventListener('webglcontextlost', onWebGlContextLost, true);
    globalThis.addEventListener('pagehide', onPageHide);
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    const uninstall = () => {
      globalThis.removeEventListener('error', onError);
      globalThis.removeEventListener('unhandledrejection', onUnhandledRejection);
      globalThis.removeEventListener('webglcontextlost', onWebGlContextLost, true);
      globalThis.removeEventListener('pagehide', onPageHide);
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
      if (this.uninstall === uninstall) {
        this.uninstall = null;
      }
    };

    this.uninstall = uninstall;
    return uninstall;
  }

  dispose(): void {
    this.uninstall?.();
  }
}
