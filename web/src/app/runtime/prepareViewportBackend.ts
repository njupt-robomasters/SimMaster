import type { ArenaId, IRenderBackend, RenderFrameState, RenderQualityConfig, VenueId } from '@/contracts';
import { shouldShowOverheadHealthBars } from '@/contracts/CameraPermissions';
import { createLanguageTranslator } from '@/i18n';
import { computeMenuOrbitPose } from '@/sim';
import { useAppStore } from '@/store';
import { measureLogicalViewportSize } from '../PhoneViewport';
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
    yieldForBudget?: () => Promise<void>;
    cameraPose: RenderFrameState['mainCamera'];
    robots?: RenderFrameState['robots'];
    onStage(fraction01: number, stageLabel: string, currentFile?: string): void;
  }): Promise<void>;
}

export function effectiveQuality(): RenderQualityConfig {
  const { renderQuality, lobbyRules, selectedTeam, selectedRobotId } = useAppStore.getState();
  const isSpectator = selectedTeam === 'spectator' || selectedRobotId <= 0;
  const showOverheadHealthBars = shouldShowOverheadHealthBars({
    isSpectator,
    renderQualityEnabled: renderQuality.showOverheadHealthBars,
    assistInfoEnhanced: lobbyRules.assistInfoEnhanced,
  });
  if (renderQuality.showOverheadHealthBars === showOverheadHealthBars) return renderQuality;
  return { ...renderQuality, showOverheadHealthBars };
}

// Give the live canvas its frame first, then take one preparation batch.
// A saturated viewport must still make progress without starving input.
function nextCandidateSlice(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (typeof requestAnimationFrame !== 'function') return Promise.resolve();
  return new Promise((resolve, reject) => {
    let idle: number | undefined;
    const abort = () => {
      cancelAnimationFrame(frame);
      if (idle !== undefined) cancelIdleCallback(idle);
      reject(signal.reason);
    };
    const done = () => {
      signal.removeEventListener('abort', abort);
      resolve();
    };
    signal.addEventListener('abort', abort, { once: true });
    const frame = requestAnimationFrame(() => {
      if (typeof requestIdleCallback !== 'function') return done();
      const limit = performance.now() + 50;
      const run = (budget: IdleDeadline) => {
        const left = limit - performance.now();
        if (budget.didTimeout || left <= 0 || budget.timeRemaining() >= 4) return done();
        idle = requestIdleCallback(run, { timeout: Math.ceil(left) });
      };
      idle = requestIdleCallback(run, { timeout: 50 });
    });
  });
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
  const yieldForBudget = !initial && backend.prewarmSceneAsync ? () => nextCandidateSlice(signal) : undefined;
  const report = (phase: RenderPhase, percent: number, phaseLabel: string, currentFile = '') => {
    if (signal.aborted) return;
    if (initial) runtime.reportRestoreProgress({ percent, phaseLabel, currentFile });
    options.progress(phase, percent);
  };
  const t = createLanguageTranslator(useAppStore.getState().language);
  if (yieldForBudget) await yieldForBudget();
  const init = backend.init(canvas, quality).then(() => {
    signal.throwIfAborted();
    const { width, height } = measureLogicalViewportSize(canvas) ?? { width: 1, height: 1 };
    backend.resize(Math.max(1, width), Math.max(1, height), globalThis.devicePixelRatio || 1);
    const stats = backend.getStats();
    report('init', 30, t('web.loading.gpuBackendReady', stats.backendBadge), stats.gpuName);
  });
  await Promise.all([init, options.bootAssetsReady]);
  if (yieldForBudget) await yieldForBudget();
  signal.throwIfAborted();

  const state = useAppStore.getState();
  const { arenaId, venueId, selectedProfileId } = state;
  const label = getArenaDisplayLabel(arenaId, state.language);
  const file = `arenas/${arenaId}/field.glb`;
  const coldBoot = initial && !!runtime.getLastLoadProgress?.()?.isBlocking;
  const decodeStart = coldBoot ? COLD_BOOT_DOWNLOAD_END : 35;
  const compileStart = coldBoot ? COLD_BOOT_DECODE_END : 65;
  const preload = state.screen === 'arena' || (initial &&
    state.bootDecision?.mode === 'instant-restore' && state.bootDecision.targetState.screen === 'arena');
  report('decode', decodeStart, preload ? t('web.loading.decodingArenaAndRobot', label) : t('web.loading.decodingArena', label), file);

  const arena = backend.loadArena(arenaId, venueId, (fraction, currentFile) => {
    report('decode', Math.round(decodeStart + fraction * (compileStart - decodeStart)),
      t('web.loading.decodingArena', label), currentFile);
  });
  const profiles = new Set<string>();
  if (preload) {
    profiles.add(selectedProfileId);
    if (!initial) {
      for (const robot of runtime.session.getLatestRenderFrame().robots) profiles.add(robot.profileId);
    }
  }
  const loadModel = (profile: string) => backend.ensureRobotModel(profile).catch(error => {
    if (!signal.aborted) options.modelFailure(profile, error);
  });
  if (yieldForBudget) {
    // Cached GLBs still need per-device objects. Avoid constructing every rig
    // in the same microtask queue as the arena and its materials.
    await arena;
    for (const profile of profiles) {
      await yieldForBudget();
      await loadModel(profile);
    }
    await yieldForBudget();
  } else {
    await Promise.all([arena, ...Array.from(profiles, loadModel)]);
  }
  signal.throwIfAborted();

  report('compile', compileStart, t('web.loading.prewarmingGpu', label), file);
  if (backend.prewarmSceneAsync) {
    const frame = preload ? runtime.session?.getLatestRenderFrame?.() : undefined;
    await backend.prewarmSceneAsync({
      coldBoot, yieldForBudget,
      cameraPose: frame?.mainCamera ?? computeMenuOrbitPose(arenaId, 0),
      ...(frame?.robots?.length ? { robots: frame.robots } : {}),
      onStage: (fraction, stageLabel, currentFile) => {
        const percent = compileStart + Math.max(0, Math.min(1, fraction)) * (BOOT_PREWARM_END - compileStart);
        const detail = currentFile && currentFile.trim() ? currentFile : stageLabel;
        report('compile', Math.round(percent), t('web.loading.prewarmingGpu', label), detail);
      },
    });
    signal.throwIfAborted();
  }
  if (initial && useAppStore.getState().screen === 'arena' && runtime.isArenaRestoreSessionPending?.()) {
    report('present', BOOT_PREWARM_END, t('web.loading.syncPhysicsSpawns', label), `arenas/${arenaId}/physics/mujoco.xml`);
    await runtime.waitForArenaSessionReady?.();
    signal.throwIfAborted();
  }
  report('present', BOOT_PREWARM_END, t('web.loading.renderingFirstFrame', label), file);
  return { arenaId, venueId, profileId: preload ? selectedProfileId : undefined };
}
