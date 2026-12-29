import type { ArenaId, IRenderBackend, RenderFrameState, RenderQualityConfig, VenueId } from '@/contracts';
import { computeMenuOrbitPose } from '@/sim';
import { useAppStore } from '@/store';
import type { SimMasterRuntime } from '../SimMasterRuntime';
import {
  BOOT_PREWARM_END, COLD_BOOT_DECODE_END, COLD_BOOT_DOWNLOAD_END, getArenaDisplayLabel,
} from './bundleCatalogResolver';

export type RenderPhase = 'init' | 'decode' | 'compile' | 'present' | 'recover' | 'quality';

export interface PreparedArena {
  arenaId: ArenaId;
  venueId: VenueId;
  profileId?: string;
}

export interface PrewarmableBackend extends IRenderBackend {
  prewarmSceneAsync?(options: {
    coldBoot?: boolean;
    cameraPose: RenderFrameState['mainCamera'];
    robots?: RenderFrameState['robots'];
    onStage(fraction01: number, stageLabel: string, currentFile?: string): void;
  }): Promise<void>;
}

export function effectiveQuality(): RenderQualityConfig {
  const { renderQuality, lobbyRules } = useAppStore.getState();
  if (!renderQuality.showOverheadHealthBars || lobbyRules.allowOverheadHealthBars) return renderQuality;
  return { ...renderQuality, showOverheadHealthBars: false };
}

/** Cold boot shares the download gate. Warm handoffs report only their own progress. */
export async function prepareViewportBackend(
  backend: PrewarmableBackend,
  canvas: HTMLCanvasElement,
  runtime: SimMasterRuntime,
  options: {
    quality: RenderQualityConfig;
    bootAssetsReady: Promise<void>;
    initial: boolean;
    signal: AbortSignal;
    progress: (phase: RenderPhase, percent: number) => void;
    modelFailure: (profile: string, error: unknown) => void;
  },
): Promise<PreparedArena> {
  const { initial, signal, quality } = options;
  const report = (phase: RenderPhase, percent: number, phaseLabel: string, currentFile = '') => {
    if (signal.aborted) return;
    if (initial) runtime.reportRestoreProgress({ percent, phaseLabel, currentFile });
    else options.progress(phase, percent);
  };
  backend.setRobotAppearance?.(useAppStore.getState().robotAppearance);
  const init = backend.init(canvas, quality).then(() => {
    signal.throwIfAborted();
    const { width, height } = canvas.getBoundingClientRect();
    backend.resize(Math.max(1, width), Math.max(1, height), globalThis.devicePixelRatio || 1);
    const stats = backend.getStats();
    report('init', 30, `GPU 渲染后端就绪 · ${stats.backendBadge}`, stats.gpuName);
  });
  await Promise.all([init, options.bootAssetsReady]);
  signal.throwIfAborted();

  const state = useAppStore.getState();
  const { arenaId, venueId, selectedProfileId } = state;
  const label = getArenaDisplayLabel(arenaId);
  const file = `arenas/${arenaId}/field.glb`;
  const coldBoot = initial && !!runtime.getLastLoadProgress?.()?.isBlocking;
  const decodeStart = coldBoot ? COLD_BOOT_DOWNLOAD_END : 35;
  const compileStart = coldBoot ? COLD_BOOT_DECODE_END : 65;
  const preload = state.screen === 'arena' || (initial &&
    state.bootDecision?.mode === 'instant-restore' && state.bootDecision.targetState.screen === 'arena');
  report('decode', decodeStart, preload ? `并行解码赛场与战车 3D 资产 · ${label}` : `解码 3D 赛场与贴图 · ${label}`, file);

  const arena = backend.loadArena(arenaId, venueId, (fraction, currentFile) => {
    report('decode', Math.round(decodeStart + fraction * (compileStart - decodeStart)),
      `解码 3D 赛场与贴图 · ${label}`, currentFile);
  });
  const profiles = new Set<string>();
  if (preload) {
    profiles.add(selectedProfileId);
    if (!initial) {
      for (const robot of runtime.session.getLatestRenderFrame().robots) profiles.add(robot.profileId);
    }
  }
  await Promise.all([arena, ...Array.from(profiles, profile =>
    backend.ensureRobotModel(profile).catch(error => {
      if (!signal.aborted) options.modelFailure(profile, error);
    }))]);
  signal.throwIfAborted();

  report('compile', compileStart, `预热 GPU 着色器管线 · ${label}`, file);
  if (backend.prewarmSceneAsync) {
    const frame = preload ? runtime.session?.getLatestRenderFrame?.() : undefined;
    await backend.prewarmSceneAsync({
      coldBoot,
      cameraPose: frame?.mainCamera ?? computeMenuOrbitPose(arenaId, 0),
      ...(frame?.robots?.length ? { robots: frame.robots } : {}),
      onStage: (fraction, stageLabel, currentFile) => {
        const percent = compileStart + Math.max(0, Math.min(1, fraction)) * (BOOT_PREWARM_END - compileStart);
        report('compile', Math.round(percent), `${stageLabel} · ${label}`, currentFile);
      },
    });
    signal.throwIfAborted();
  }
  if (initial && useAppStore.getState().screen === 'arena' && runtime.isArenaRestoreSessionPending?.()) {
    report('present', BOOT_PREWARM_END, `同步仿真物理与战车出生点 · ${label}`, `arenas/${arenaId}/physics/mujoco.xml`);
    await runtime.waitForArenaSessionReady?.();
    signal.throwIfAborted();
  }
  report('present', BOOT_PREWARM_END, `渲染 3D 赛场首帧 · ${label}`, file);
  return { arenaId, venueId, profileId: preload ? selectedProfileId : undefined };
}
