import type { EngineCapabilities, RenderBackendId, RenderStatus } from '@/contracts';
import { resolveLanguagePreference } from '@/i18n';
import { logUserAction, offlineLogger } from '@/logging';
import { bindNativeRenderHost, type NativeRenderHost, type NativeRenderWarning } from '@/render/NativeRenderHost';
import { defaultRenderBackendRegistry } from '@/render/RenderBackendRegistry';
import { useAppStore } from '@/store';
import { readUserPreferences } from '../UserPreferencesStore';
import { webGpuRecoveryReason } from '../WebGpuRecovery';
import type { EngineConnection } from './EngineConnection';
import type { EngineContext, EngineServiceLifecycle, EngineWelcomeContext } from './EngineContext';

const warnings = {
  adapter: ['所选显卡不可用，已自动选卡', 'Selected GPU unavailable. Using automatic selection.'],
  ray: ['所选光追模式不可用，已调整画质', 'Selected ray tracing mode unavailable. Quality adjusted.'],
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
  warnings: Set<NativeRenderWarning>;
  status?: RenderStatus;
}

/** The viewport owns the canvases and drives both of them from one simulation tick. */
export class NativeRenderClient implements EngineServiceLifecycle {
  private unbind?: () => void;
  private unsubscribe?: () => void;
  private revision = 0;
  private readonly sessions: Session[] = [];

  constructor(private readonly context: EngineContext, private readonly connection: EngineConnection) {}

  onConnected(welcome: EngineWelcomeContext): void {
    if (welcome.capabilities.canUseNativeRender && welcome.lease.isSelfActiveController) {
      void this.restoreNativeRender();
    }
  }

  onControlGained(capabilities: EngineCapabilities): void {
    if (capabilities.canUseNativeRender) {
      void this.restoreNativeRender();
    }
  }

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
    const session: Session = { lifetime, warnings: new Set() };
    let assetsCurrent = true;
    this.sessions.push(session);
    const current = () => this.sessions.at(-1) === session;
    const active = () => current() && useAppStore.getState().activeRenderBackendId === 'render-shm';
    lifetime.signal.addEventListener('abort', () => {
      const wasCurrent = current();
      this.sessions.splice(this.sessions.indexOf(session), 1);
      // Two overlapping canvases may be using the same fallback.
      const state = useAppStore.getState();
      for (const kind of session.warnings) {
        if (!this.sessions.some(other => other.warnings.has(kind))) state.dismissToastByKey('render:' + kind);
      }
      if (!wasCurrent || this.context.disposed) return;
      const previous = this.sessions.at(-1)?.status;
      state.setRenderStatus(previous ?? {
        available: state.renderStatus.available, adapterDetails: state.renderStatus.adapterDetails,
        running: false, width: 0, height: 0, activeGpu: '', backendName: '', shmName: '',
      });
      state.setRenderStarting(Boolean(previous && previous.startupStage !== 'ready'));
    }, { once: true });
    return {
      bridge: shell.getBridge(),
      get assetsCurrent() { return assetsCurrent; },
      async launch(request) {
        await localEngine.prepareAssets();
        lifetime.signal.throwIfAborted();
        // Subscribe after preparation. Publication during our own prepare must not restart us.
        const off = localEngine.onAssetsCommitted(() => {
          // The viewport still draws the outgoing canvas until its replacement
          // presents. Freeze it before a new scene can reach the previous root.
          assetsCurrent = false;
          if (active()) useAppStore.getState().rebuildRenderContext();
        });
        lifetime.signal.addEventListener('abort', off, { once: true });
        const status = await localEngine.configureRender(request);
        lifetime.signal.throwIfAborted();
        if (!status.running || !status.ticket) throw new Error(status.error || 'Native renderer did not start.');
        return localEngine.openRenderSocket(status.ticket);
      },
      publish(status) {
        const firstFrame = status.startupStage === 'ready' && session.status?.startupStage !== 'ready';
        session.status = status;
        if (!active()) return;
        const state = useAppStore.getState();
        if (firstFrame) {
          state.dismissToastByKey('render:lease');
          state.dismissToastByKey('render:unavailable');
        }
        const adapters = state.renderStatus.adapterDetails;
        state.setRenderStatus(status.adapterDetails || !adapters ? status : { ...status, adapterDetails: adapters });
        state.setRenderStarting(status.startupStage !== 'ready');
      },
      warn(kind: NativeRenderWarning, detail: string) {
        offlineLogger.warn('RENDER', detail);
        if (!active() || kind === 'video') return;
        session.warnings.add(kind);
        warn(kind);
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
