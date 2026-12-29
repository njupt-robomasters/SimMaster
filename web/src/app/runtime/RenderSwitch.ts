import { type RenderBackendId, type RenderStatus } from '@/contracts';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { logUserAction, offlineLogger } from '@/logging';
import { defaultRenderBackendRegistry } from '@/render';
import { computeRenderSurfaceSize } from '@/render/RenderShmBackend';
import { useAppStore } from '@/store';
import { readUserPreferences } from '../UserPreferencesStore';
import type { EngineContext } from './EngineContext';
import type { EngineConnection } from './EngineConnection';

export class RenderSwitch {
  constructor(
    private readonly context: EngineContext,
    private readonly connection: EngineConnection,
  ) {}

  openedShmKey: string | null = null;
  lastNonNativeRenderBackendId: RenderBackendId | null = null;
  renderSwitchEpoch = 0;
  renderAbortController: AbortController | null = null;
  renderSwitchInFlight = false;
  intentionalRenderStop = false;
  pendingRenderStopPromise: Promise<void> | null = null;

  private static raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return promise;
    if (signal.aborted) {
      return Promise.reject(new Error('RENDER_SWITCH_ABORTED'));
    }
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(new Error('RENDER_SWITCH_ABORTED'));
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      );
    });
  }

  private waitForRenderStatusPush(
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<import('@/contracts').RenderStatus> {
    if (signal?.aborted) {
      return Promise.reject(new Error('RENDER_SWITCH_ABORTED'));
    }
    const snap =
      typeof this.context.localEngine.getSnapshot === 'function'
        ? this.context.localEngine.getSnapshot()?.render
        : null;
    if (snap?.running && snap.shmName) {
      return Promise.resolve(snap);
    }
    if (typeof this.context.localEngine.onStatePush !== 'function') {
      return Promise.reject(new Error('无法等待光追渲染器就绪状态'));
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      let unsub: (() => void) | null = null;
      const onAbort = () => {
        finish(() => reject(new Error('RENDER_SWITCH_ABORTED')));
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        unsub?.();
        fn();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new Error('光追渲染器初始化超时')));
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, { once: true });

      unsub = this.context.localEngine.onStatePush((push) => {
        const sr = push?.render;
        if (!sr) return;
        if (sr.running && sr.shmName) {
          finish(() => resolve(sr));
        }
      });
    });
  }

  private waitForFirstRenderFrame(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new Error('RENDER_SWITCH_ABORTED'));
    }
    const bridge = this.context.shell.getBridge();
    const useDirectPoll = Boolean(
      bridge &&
        typeof bridge.pollRenderFrame === 'function' &&
        (typeof bridge.isDirectRenderShmOpen === 'function'
          ? bridge.isDirectRenderShmOpen()
          : bridge.hasDirectRenderShm !== false && !bridge.onRenderFrame),
    );
    const onRenderFrame = bridge?.onRenderFrame;
    if (!useDirectPoll && !onRenderFrame) {
      return Promise.resolve();
    }

    const isValidFrame = (
      frame: import('@/render/RenderShmBackend').RenderShmFrame | null | undefined,
    ) => Boolean(frame && (frame.pixels || frame.data) && frame.width > 0 && frame.height > 0);

    const prime = () => bridge?.primeRenderFrame?.() ??
      isValidFrame(bridge?.pollRenderFrame?.({ replayIfNoNew: true }));
    if (useDirectPoll && prime()) return Promise.resolve();

    return new Promise((resolve, reject) => {
      let settled = false;
      let unsubFrame: (() => void) | void;
      let unsubPush: (() => void) | null = null;
      let pollTimer: ReturnType<typeof setInterval> | null = null;

      const onAbort = () => {
        finish(() => reject(new Error('RENDER_SWITCH_ABORTED')));
      };

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (pollTimer !== null) {
          clearInterval(pollTimer);
          pollTimer = null;
        }
        signal?.removeEventListener('abort', onAbort);
        if (typeof unsubFrame === 'function') unsubFrame();
        unsubPush?.();
        fn();
      };

      const timer = setTimeout(() => {
        finish(() => reject(new Error('光追渲染器首帧等待超时')));
      }, timeoutMs);

      signal?.addEventListener('abort', onAbort, { once: true });

      if (useDirectPoll && bridge?.pollRenderFrame) {
        pollTimer = setInterval(() => {
          if (prime()) finish(() => resolve());
        }, 16);
      } else if (onRenderFrame) {
        unsubFrame = onRenderFrame((frame) => {
          if (isValidFrame(frame)) {
            bridge?.ackRenderFrame?.();
            finish(() => resolve());
          }
        });
      }

      if (typeof this.context.localEngine.onStatePush === 'function') {
        unsubPush = this.context.localEngine.onStatePush((push) => {
          if (push?.render && !push.render.running) {
            finish(() => reject(new Error('光追渲染器在加载场景时意外退出')));
          }
        });
      }

      if (!useDirectPoll) {
        bridge?.requestRenderFrameReplay?.();
      }
    });
  }

  private stopRenderResources(epochAtStop: number): Promise<void> {
    this.intentionalRenderStop = true;
    this.openedShmKey = null;
    let stopPromise: Promise<void> | null = null;
    stopPromise = (async () => {
      try {
        try {
          if (this.context.shell.isElectron()) {
            await this.context.shell.closeRenderShm();
          }
        } catch (err) {
          offlineLogger.warn(
            'RENDER',
            `closeRenderShm failed during stop: ${err instanceof Error ? err.message : String(err)}`,
          );
        } finally {
          if (this.context.localEngine.isConnected()) {
            await this.context.localEngine
              .configureRender({ enabled: false, width: 1280, height: 720 })
              .catch(() => {});
          }
        }
      } finally {
        if (epochAtStop === this.renderSwitchEpoch) {
          this.intentionalRenderStop = false;
        }
        if (this.pendingRenderStopPromise === stopPromise) {
          this.pendingRenderStopPromise = null;
        }
      }
    })();
    this.pendingRenderStopPromise = stopPromise;
    return stopPromise;
  }

  async restoreNativeRender(surface: RenderStatus | null): Promise<void> {
    if (readUserPreferences().activeRenderBackendId !== 'render-shm') return;
    // Give the initial scene the GPU before cold shader compilation. F5 can
    // immediately attach to the surface still owned by the desktop engine.
    if (!surface?.running && this.context.waitForInitialViewport) {
      const connection = this.context.engineConnectionSeq;
      const epoch = this.renderSwitchEpoch;
      await this.context.waitForInitialViewport();
      if (this.context.disposed || connection !== this.context.engineConnectionSeq || epoch !== this.renderSwitchEpoch ||
          !useAppStore.getState().lease.isSelfActiveController || readUserPreferences().activeRenderBackendId !== 'render-shm') return;
    }
    await this.switchRenderBackend('render-shm', surface);
  }

  async switchRenderBackend(backendId: RenderBackendId, existingSurface?: RenderStatus | null): Promise<void> {
    let store = useAppStore.getState();
    const prevBackendId = store.activeRenderBackendId;
    const wasStarting = this.renderSwitchInFlight || store.renderStarting;

    if (backendId === 'render-shm') {
      if (!wasStarting && prevBackendId === 'render-shm' && store.renderStatus.running) {
        return;
      }
      if (this.renderSwitchInFlight) {
        return;
      }

      const myEpoch = ++this.renderSwitchEpoch;
      this.renderAbortController?.abort();
      const abortCtrl = new AbortController();
      this.renderAbortController = abortCtrl;
      this.renderSwitchInFlight = true;
      store.setRenderStatus({
        ...store.renderStatus,
        startupStage: null,
        startupProgress: null,
        startupCurrent: null,
        startupTotal: null,
        startupColdCompile: null,
        startupMessage: null,
      });
      store.setRenderStarting(true);

      const isAborted = () =>
        this.context.disposed || myEpoch !== this.renderSwitchEpoch || abortCtrl.signal.aborted;

      try {
        if (this.pendingRenderStopPromise) {
          await RenderSwitch.raceWithAbort(
            this.pendingRenderStopPromise,
            abortCtrl.signal,
          ).catch(() => {});
          if (isAborted()) return;
        }
        this.intentionalRenderStop = false;

        if (this.context.shell.isElectron() && !this.context.localEngine.isConnected()) {
          store.pushToast('info', '正在连接桌面端本地引擎…', 3500, 'render:native-status');
          await RenderSwitch.raceWithAbort(
            this.connection.ensureElectronEngineConnected(8000),
            abortCtrl.signal,
          );
          if (isAborted()) return;
          store = useAppStore.getState();
        }

        if (!store.capabilities.canUseNativeRender) {
          const msg = this.context.shell.isElectron()
            ? (store.capabilities.localEngineConnected
                ? '当前桌面端未启用光追渲染器，请确认原生渲染组件完整'
                : '桌面端本地引擎尚未就绪，请稍候重试')
            : '光追渲染器需使用桌面端';
          store.pushToast('warning', msg, 3200, 'render:native-status');
          return;
        }

        if (prevBackendId !== 'render-shm') {
          this.lastNonNativeRenderBackendId = prevBackendId;
        }

        const dpr = Math.max(1, (typeof window !== 'undefined' ? window.devicePixelRatio : 1) || 1);
        const cssWidth = typeof window !== 'undefined' ? window.innerWidth : 1280;
        const cssHeight = typeof window !== 'undefined' ? window.innerHeight : 720;
        const rawWidth = Math.max(640, Math.round(cssWidth * dpr));
        const rawHeight = Math.max(360, Math.round(cssHeight * dpr));
        const surface = computeRenderSurfaceSize(rawWidth, rawHeight);
        const configurePayload = {
          enabled: true,
          width: surface.width,
          height: surface.height,
          adapterId: store.renderQuality.selectedAdapterId,
          arenaId: store.arenaId,
          venueId: store.venueId,
          quality: store.renderQuality,
        };

        // A page reload keeps the engine alive. Attach to its current surface
        // before the viewport starts sending resize and scene updates again.
        let res;
        try {
          res = existingSurface?.running && existingSurface.shmName
            ? existingSurface
            : await RenderSwitch.raceWithAbort(
                this.context.localEngine.configureRender(configurePayload),
                abortCtrl.signal,
              );
        } catch (cfgErr) {
          if (isAborted()) return;
          const msg = cfgErr instanceof Error ? cfgErr.message : String(cfgErr);
          if (/timed out after/i.test(msg)) {
            // Cold discrete GPU wakeup may exceed the 5s default WS request timeout; wait for status push.
            res = await this.waitForRenderStatusPush(30_000, abortCtrl.signal);
          } else {
            throw cfgErr;
          }
        }

        if (isAborted()) return;
        store.setRenderStatus(res);

        if (!res || !res.running || !res.shmName) {
          throw new Error('未能初始化共享显存画面，请确认光追渲染器及原生资产完整');
        }

        if (this.context.shell.hasRenderShmBridge()) {
          const w = res.width || configurePayload.width;
          const h = res.height || configurePayload.height;
          const nextKey = `${res.shmName}|${w}|${h}`;
          const shmRes = await RenderSwitch.raceWithAbort(
            this.context.shell.openRenderShm(res.shmName, w, h),
            abortCtrl.signal,
          );
          if (isAborted()) {
            void this.context.shell.closeRenderShm();
            return;
          }
          if (shmRes && !shmRes.ok) {
            this.openedShmKey = null;
            this.intentionalRenderStop = true;
            try {
              await this.context.localEngine
                .configureRender({ enabled: false, width: 1280, height: 720 })
                .catch(() => {});
            } finally {
              if (myEpoch === this.renderSwitchEpoch) {
                this.intentionalRenderStop = false;
              }
            }
            throw new Error(shmRes.error || '共享显存打开失败');
          }
          this.openedShmKey = nextKey;

          // Keep Three.js rendering smoothly until native render publishes Frame 1 (zero black screen).
          try {
            await this.waitForFirstRenderFrame(90_000, abortCtrl.signal);
          } catch (frameErr) {
            if (isAborted()) return;
            this.openedShmKey = null;
            this.intentionalRenderStop = true;
            try {
              await this.context.shell.closeRenderShm();
            } catch (closeErr) {
              offlineLogger.warn(
                'RENDER',
                `closeRenderShm failed after render timeout: ${closeErr instanceof Error ? closeErr.message : String(closeErr)}`,
              );
            } finally {
              await this.context.localEngine
                .configureRender({ enabled: false, width: 1280, height: 720 })
                .catch(() => {});
              if (myEpoch === this.renderSwitchEpoch) {
                this.intentionalRenderStop = false;
              }
            }
            throw frameErr;
          }
        }

        if (isAborted()) return;
        const latestStore = useAppStore.getState();
        latestStore.setRenderStatus({
          ...latestStore.renderStatus,
          startupStage: 'ready',
          startupProgress: 1,
          startupCurrent: null,
          startupTotal: null,
        });
        const resolved = defaultRenderBackendRegistry.selectBestBackend(
          backendId,
          latestStore.capabilities,
        );
        if (latestStore.activeRenderBackendId !== resolved) {
          latestStore.setActiveRenderBackendId(resolved);
        }
        logUserAction('render.backend', { from: prevBackendId, to: resolved });
        offlineLogger.info('RENDER', `Render backend switched -> ${resolved}`);
      } catch (err) {
        if (!isAborted()) {
          useAppStore
            .getState()
            .pushToast(
              'error',
              `光追渲染器启动失败：${localizeRuntimeError(err, '请检查桌面端状态')}`,
              4800,
              'render:native-status',
            );
        }
        return;
      } finally {
        if (myEpoch === this.renderSwitchEpoch) {
          this.renderSwitchInFlight = false;
          this.renderAbortController = null;
          useAppStore.getState().setRenderStarting(false);
        }
      }
      return;
    }

    const resolved = defaultRenderBackendRegistry.selectBestBackend(backendId, store.capabilities);
    if (!wasStarting && resolved === prevBackendId) {
      if (readUserPreferences().activeRenderBackendId === 'render-shm') {
        store.setActiveRenderBackendId(resolved);
      }
      return;
    }

    if (wasStarting) {
      // Cancel in-flight 光追渲染器 startup immediately without blocking user switch-back!
      const cancelEpoch = ++this.renderSwitchEpoch;
      this.renderAbortController?.abort();
      this.renderAbortController = null;
      this.renderSwitchInFlight = false;
      store.setRenderStarting(false);
      store.setActiveRenderBackendId(resolved);
      void this.stopRenderResources(cancelEpoch);
      logUserAction('render.backend', { from: prevBackendId, to: resolved, canceledNativeStart: true });
      offlineLogger.info('RENDER', `Canceled native render startup; switched -> ${resolved}`);
      return;
    } else if (prevBackendId === 'render-shm') {
      const stopEpoch = ++this.renderSwitchEpoch;
      store.setRenderStarting(false);
      await this.stopRenderResources(stopEpoch);
    }

    const latestStore = useAppStore.getState();
    if (latestStore.activeRenderBackendId !== resolved) {
      latestStore.setActiveRenderBackendId(resolved);
    }
    logUserAction('render.backend', { from: prevBackendId, to: resolved });
    offlineLogger.info('RENDER', `Render backend switched -> ${resolved}`);
  }
}
