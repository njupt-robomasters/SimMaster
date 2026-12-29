import type { RenderBackendId, RenderStatus } from '@/contracts';
import { resolveLanguagePreference } from '@/i18n';
import { logUserAction, offlineLogger } from '@/logging';
import { bindNativeRenderHost, type NativeRenderHost, type NativeRenderWarning } from '@/render/NativeRenderHost';
import { defaultRenderBackendRegistry } from '@/render/RenderBackendRegistry';
import { useAppStore } from '@/store';
import { readUserPreferences } from '../UserPreferencesStore';
import { webGpuRecoveryReason } from '../WebGpuRecovery';
import type { EngineConnection } from './EngineConnection';
import type { EngineContext } from './EngineContext';

const warnings = {
  adapter: ['所选显卡不可用，已自动选卡', 'Selected GPU unavailable. Using automatic selection.'],
  ray: ['硬件光追不可用，已切换渲染模式', 'Hardware ray tracing unavailable. Rendering mode changed.'],
  shm: ['共享画面不可用，已改用本地视频流', 'Shared framebuffer unavailable. Using the local video stream.'],
  unavailable: ['光追渲染器不可用', 'Native renderer unavailable.'],
  lease: ['请先接管本地引擎', 'Take control of the engine first.'],
} as const;

function warn(kind: keyof typeof warnings): void {
  const state = useAppStore.getState();
  const en = resolveLanguagePreference(state.language) === 'en-US';
  state.pushToast('warning', warnings[kind][en ? 1 : 0], 4000, 'render:' + kind);
}

interface Session {
  lifetime: AbortController;
  status?: RenderStatus;
}

/** The viewport owns the canvases and drives both of them from one simulation tick. */
export class NativeRenderClient {
  private unbind?: () => void;
  private unsubscribe?: () => void;
  private revision = 0;
  private readonly sessions: Session[] = [];

  constructor(private readonly context: EngineContext, private readonly connection: EngineConnection) {}

  bind(): void {
    if (this.unbind) return;
    this.unbind = bindNativeRenderHost(lifetime => this.createHost(lifetime));
    this.unsubscribe = useAppStore.subscribe((state, prev) => {
      if (prev.activeRenderBackendId === 'render-shm' && state.activeRenderBackendId !== 'render-shm') {
        state.setRenderStarting(false);
      }
      if (prev.lease.isSelfActiveController && !state.lease.isSelfActiveController) {
        ++this.revision;
        // A read-only follower can still render locally. Retain the saved preference.
        if (state.activeRenderBackendId === 'render-shm') {
          useAppStore.setState({
            activeRenderBackendId: defaultRenderBackendRegistry.selectBestBackend('three-webgpu', state.capabilities),
            renderStarting: false,
          });
        }
      }
    });
  }

  async restoreNativeRender(): Promise<void> {
    if (webGpuRecoveryReason() || readUserPreferences().activeRenderBackendId !== 'render-shm') return;
    const revision = this.revision;
    const connection = this.context.engineConnectionSeq;
    // A reloaded tab also needs its own single-use ticket and a fresh camera stamp.
    await this.context.waitForInitialViewport?.();
    if (revision !== this.revision || this.context.disposed || connection !== this.context.engineConnectionSeq || webGpuRecoveryReason() ||
        !useAppStore.getState().lease.isSelfActiveController || readUserPreferences().activeRenderBackendId !== 'render-shm') return;
    await this.switchRenderBackend('render-shm');
  }

  async switchRenderBackend(backendId: RenderBackendId): Promise<void> {
    const revision = ++this.revision;
    let state = useAppStore.getState();
    const from = state.activeRenderBackendId;
    if (backendId === 'render-shm') {
      if (from === backendId) return;
      state.setRenderStarting(true);
      if (this.context.shell.isElectron() && !this.context.localEngine.isConnected()) {
        await this.connection.ensureElectronEngineConnected();
        if (revision !== this.revision || this.context.disposed) return;
        state = useAppStore.getState();
      }
      if (!state.capabilities.canUseNativeRender || !state.lease.isSelfActiveController) {
        state.setRenderStarting(false);
        warn(state.capabilities.canUseNativeRender ? 'lease' : 'unavailable');
        return;
      }
    } else {
      state.setRenderStarting(false);
    }
    const to = defaultRenderBackendRegistry.selectBestBackend(backendId, state.capabilities);
    state.setActiveRenderBackendId(to);
    if (from !== to) logUserAction('render.backend', { from, to });
  }

  private createHost(lifetime: AbortController): NativeRenderHost {
    const { localEngine, shell } = this.context;
    const session: Session = { lifetime };
    this.sessions.push(session);
    const current = () => this.sessions.at(-1) === session;
    const active = () => current() && useAppStore.getState().activeRenderBackendId === 'render-shm';
    lifetime.signal.addEventListener('abort', () => {
      const wasCurrent = current();
      this.sessions.splice(this.sessions.indexOf(session), 1);
      if (!wasCurrent || this.context.disposed) return;
      const previous = this.sessions.at(-1)?.status;
      const state = useAppStore.getState();
      state.setRenderStatus(previous ?? {
        available: state.renderStatus.available, adapterDetails: state.renderStatus.adapterDetails,
        running: false, width: 0, height: 0, activeGpu: '', backendName: '', shmName: '',
      });
      state.setRenderStarting(Boolean(previous && previous.startupStage !== 'ready'));
    }, { once: true });
    return {
      bridge: shell.getBridge(),
      async launch(request) {
        await localEngine.prepareAssets();
        lifetime.signal.throwIfAborted();
        // Subscribe after preparation. Publication during our own prepare must not restart us.
        const off = localEngine.onAssetsCommitted(() => {
          if (active()) useAppStore.getState().rebuildRenderContext();
        });
        lifetime.signal.addEventListener('abort', off, { once: true });
        const status = await localEngine.configureRender(request);
        lifetime.signal.throwIfAborted();
        if (!status.running || !status.ticket) throw new Error(status.error || 'Native renderer did not start.');
        return localEngine.openRenderSocket(status.ticket);
      },
      publish(status) {
        session.status = status;
        if (!active()) return;
        const state = useAppStore.getState();
        const adapters = state.renderStatus.adapterDetails;
        state.setRenderStatus(status.adapterDetails || !adapters ? status : { ...status, adapterDetails: adapters });
        state.setRenderStarting(status.startupStage !== 'ready');
      },
      warn(kind: NativeRenderWarning, detail: string) {
        offlineLogger.warn('RENDER', detail);
        if (active()) warn(kind);
      },
    };
  }

  dispose(): void {
    ++this.revision;
    this.unbind?.();
    this.unbind = undefined;
    this.unsubscribe?.();
    this.unsubscribe = undefined;
    for (const { lifetime } of [...this.sessions]) lifetime.abort();
    useAppStore.getState().setRenderStarting(false);
  }
}
