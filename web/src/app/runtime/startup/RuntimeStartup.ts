import type { AssetManager } from '@/assets';
import { audioManager } from '@/audio';
import { DEFAULT_VENUE_ID, NATIVE_KEY_BINDINGS, type ArenaId, type CameraMode, type VenueId } from '@/contracts';
import {
  createLanguageTranslator,
  detectInitialLanguagePreference,
  resolveLanguagePreference,
  setActiveRuntimeLanguage,
} from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { DEFAULT_AUDIO_CONFIG, DEFAULT_ROBOTS } from '@/store/catalog';
import { clearPersistedSession, fromPersistedScreen, type PersistedSessionState } from '../../SessionPersistence';
import { displayRenderQuality, patchUserPreferences } from '../../UserPreferencesStore';
import { getArenaDisplayLabel, makeVisualKey, runBlockingColdBootPreload } from '../bundleCatalogResolver';
import type { LoadProgress } from '../loading/LoadProgress';
import type { ViewportReadiness } from '../loading/ViewportReadiness';
import type { StartSoloCommandParams } from '../RuntimeCommandRegistrar';
import type { StartupSession } from './StartupSession';

interface StartupOptions {
  assets: AssetManager;
  startup: StartupSession;
  viewport: ViewportReadiness;
  progress: LoadProgress;
  isDesktop: () => boolean;
  startSolo: (params: StartSoloCommandParams) => Promise<void>;
  waitForVisualReady: (arena: ArenaId, venue: VenueId, timeoutMs: number) => Promise<boolean>;
  onReady: (room?: PersistedSessionState) => void;
}

async function resetUpdatedSession(assets: AssetManager, preserveVerifiedAssets: boolean, venueId: VenueId): Promise<void> {
  // The validated manifest already reconciled asset paths. Drop obsolete files and
  // reset the previous build's session and preferences before opening the menu.
  clearPersistedSession();
  await useAppStore.getState().clearNonIdentityWebCaches({
    preserveVerifiedAssets,
    beforeClear: async () => {
      await assets.clearCache(undefined, { staleOnly: preserveVerifiedAssets });
    },
    reload: false,
  });
  // Reset in-memory store prefs and re-sync audioManager without re-persisting cleared keys.
  // The native hardware ID remains valid across application upgrades.
  const { handheld, renderQuality: { selectedAdapterId } } = useAppStore.getState();
  if (selectedAdapterId) {
    patchUserPreferences(handheld ? { mobileRenderQuality: { selectedAdapterId } } : { renderQuality: { selectedAdapterId } });
  }
  const defaultRenderQuality = { ...displayRenderQuality(handheld), selectedAdapterId };
  const defaultAudioConfig = { ...DEFAULT_AUDIO_CONFIG };
  const defaultKeyBindings = { ...NATIVE_KEY_BINDINGS };
  const defaultLanguage = detectInitialLanguagePreference();
  setActiveRuntimeLanguage(defaultLanguage);
  useAppStore.setState({
    renderQuality: defaultRenderQuality,
    audioConfig: defaultAudioConfig,
    keyBindings: defaultKeyBindings,
    language: defaultLanguage,
  });
  if (typeof document !== 'undefined') {
    document.documentElement.lang = resolveLanguagePreference(defaultLanguage);
  }
  audioManager.setBgmVolume(defaultAudioConfig.bgmVolume, { persist: false });
  audioManager.setSfxVolume(defaultAudioConfig.sfxVolume, { persist: false });
  audioManager.setMuted(!defaultAudioConfig.enabled, { persist: false });
  const st = useAppStore.getState();
  st.commands.applyRenderQuality?.(defaultRenderQuality);
  st.commands.syncKeyBindings?.(defaultKeyBindings);
  st.commands.syncLanguage?.(defaultLanguage);
  st.closeAllOverlays();
  st.setCurrentRoom(null);
  st.setRoomMembers([]);
  st.setScreen('menu');
  st.setArenaId('rmuc2027_7v7');
  st.setVenueId(venueId);
  st.setSelectedProfileId(DEFAULT_ROBOTS[0].profileId);
  st.setSelectedTeam('red');
  st.setSelectedRobotId(3);
  st.setControlSource('direct');
  st.setCameraMode(3);
}

/** A warm tab and a same-build refresh reuse the same verified files and GPU milestones. */
async function prepareCachedScene(
  { assets, viewport, progress }: StartupOptions, arenaId: ArenaId, venueId: VenueId,
  counts: { cachedFileCount: number; totalFileCount: number }, mode: 'restore' | 'reopen',
): Promise<void> {
  const targetKey = makeVisualKey(arenaId, venueId);
  const realDriven = viewport.hasViewportBootDriver();
  const lang = useAppStore.getState().language;
  const t = createLanguageTranslator(lang);
  const arenaLabel = getArenaDisplayLabel(arenaId, lang);
  if (viewport.activeKey !== targetKey) {
    progress.startRestoreVisualProgress(arenaId, venueId, counts);
    progress.advanceRestore({
      percent: realDriven ? 15 : 55,
      phaseLabel: realDriven
        ? t('web.loading.cacheVerifiedArena', arenaLabel)
        : t('web.loading.readCachedArena', arenaLabel),
      currentFile: `arenas/${arenaId}/field.glb`,
      ...counts,
    });
  } else if (mode === 'reopen' && progress.current?.isBlocking) {
    progress.emit(null);
  }
  await assets
    .loadStage0Core({
      blocking: false,
      silent: true,
      forceManifestRefresh: false,
      skipEmitWhenFullyCached: true,
    })
    .catch(() => {});
  viewport.resolveBootAssetsReady();
  if (!realDriven && viewport.activeKey !== targetKey) {
    progress.advanceRestore({
      percent: 85,
      phaseLabel: t('web.loading.assemblePropsVenue', arenaLabel),
      currentFile: `arenas/${arenaId}/field.glb`,
    });
  }
}

export async function runStartup(options: StartupOptions): Promise<void> {
  const { assets, startup, viewport, progress } = options;
  let shouldNotifyVersionUpdated = false;
  const startedAt = performance.now();
  let startupMode = 'cold';
  let roomToResume: PersistedSessionState | undefined;
  try {
    const plan = await startup.plan(assets, saved => {
      if (viewport.activeKey !== makeVisualKey(saved.arenaId, saved.venueId)) {
        progress.startRestoreVisualProgress(saved.arenaId, saved.venueId);
      }
    });
    const { decision, manifest, verifiedCounts: counts } = plan;
    startupMode = decision?.mode ?? 'cold';
    if (decision?.mode === 'instant-restore' && decision.skipSplash) {
      const saved = decision.targetState;
      if (saved.roomCode && (saved.screen === 'arena' || saved.screen === 'room')) roomToResume = saved;
      const t = roomToResume
        ? { ...saved, selectedTeam: 'spectator' as const, selectedRobotId: 0, cameraMode: 3 as const }
        : saved;
      const st = useAppStore.getState();
      st.setPlayerSelection({
        arenaId: t.arenaId, venueId: t.venueId, profileId: t.selectedProfileId,
        team: t.selectedTeam, robotId: t.selectedRobotId, controlSource: t.controlSource,
      });
      const restoredCamMode: CameraMode =
        (t.selectedTeam === 'spectator' || t.selectedRobotId <= 0) &&
        (t.cameraMode === 1 || t.cameraMode === 2)
          ? 3
          : t.cameraMode;
      st.setCameraMode(restoredCamMode);

      await prepareCachedScene(options, t.arenaId, t.venueId, counts, 'restore');
      const restoredScreen = roomToResume ? 'arena' : fromPersistedScreen(t.screen);
      if (restoredScreen === 'arena') {
        await options.startSolo({
          arenaId: t.arenaId, venueId: t.venueId, profileId: t.selectedProfileId,
          robotId: t.selectedTeam === 'spectator' ? 0 : t.selectedRobotId, team: t.selectedTeam,
          slotVehicles: t.slotVehicles,
          controlSource: t.controlSource, silentRestore: true, initialCameraMode: restoredCamMode,
        });
        viewport.restoreSession.resolve();
      } else {
        viewport.restoreSession.resolve();
        st.setScreen(restoredScreen);
        viewport.emitArenaAssetsReady(t.arenaId, t.venueId);
      }
      offlineLogger.info('BOOT', `Zero-splash refresh restored screen=${restoredScreen} arena=${t.arenaId}`);
    } else {
      viewport.restoreSession.resolve();
      progress.stopRestoreVisualProgress(false);
      if (decision?.mode === 'full-reload-updated') {
        await resetUpdatedSession(assets, plan.preserveVerifiedAssets, plan.savedVenueId ?? DEFAULT_VENUE_ID);
        shouldNotifyVersionUpdated = plan.wasNonMenuScreen;
      } else if (useAppStore.getState().screen !== 'menu') {
        useAppStore.getState().setScreen('menu');
      }
      const { arenaId, venueId } = useAppStore.getState();
      if (options.isDesktop() && assets.isLocalBundledMode()) {
        // Packaged Electron Desktop ships all assets locally on disk (`./assets/`).
        // Skip redundant blocking download / IndexedDB copy and mount the 3D scene directly.
        const targetKey = makeVisualKey(arenaId, venueId);
        if (viewport.activeKey !== targetKey) {
          const lang = useAppStore.getState().language;
          const t = createLanguageTranslator(lang);
          progress.startRestoreVisualProgress(arenaId, venueId, counts);
          progress.advanceRestore({
            percent: 20,
            phaseLabel: t('web.loading.loadingLocalArena', getArenaDisplayLabel(arenaId, lang)),
            currentFile: `arenas/${arenaId}/field.glb`,
            ...counts,
          });
        }
        viewport.resolveBootAssetsReady();
        viewport.emitArenaAssetsReady(arenaId, venueId);
        offlineLogger.info(
          'BOOT',
          `Electron local bundled assets ready (${counts.totalFileCount} startup files on disk; skipped IndexedDB copy & blocking splash)`,
        );
      } else if (plan.warmCacheReopen) {
        await prepareCachedScene(options, arenaId, venueId, counts, 'reopen');
        viewport.emitArenaAssetsReady(arenaId, venueId);
        offlineLogger.info(
          'BOOT',
          `Warm-cache tab reopen skipped blocking splash (arena=${arenaId}, files=${counts.totalFileCount})`,
        );
      } else {
        await runBlockingColdBootPreload({
          assets, manifest, arenaId, venueId, visualReadyTimeoutMs: viewport.coldBootTimeoutMs,
          emitProgress: (p) => progress.emit(p),
          onBootAssetsReadyForViewport: () => { viewport.resolveBootAssetsReady(); viewport.emitArenaAssetsReady(arenaId, venueId); },
          waitForVisualReady: options.waitForVisualReady,
          onVisualUnavailable: () => progress.holdSplashUntilRendered(arenaId, venueId),
        });
      }
    }

    const summary = await assets.getCacheSummary();
    useAppStore.getState().setAssetCacheSummary(summary);
    offlineLogger.updateEnvironment({ cachedBundlesCount: summary.bundles.filter((b) => b.isComplete).length });
    offlineLogger.info('ASSETS', `Startup bundles ready (${summary.totalCachedFiles} cached files)`);
  } catch (err) {
    offlineLogger.warn('ASSETS', 'Startup preload fallback', {
      mode: startupMode, reason: String(err), stack: err instanceof Error ? err.stack : undefined,
    });
    const { arenaId, venueId, language } = useAppStore.getState();
    progress.holdSplashUntilRendered(arenaId, venueId, localizeRuntimeError(err, '请检查网络连接后重试。', language));
  } finally {
    viewport.resolveBootAssetsReady();
    viewport.restoreSession.resolve();
    progress.finishStartup(() => {
      const { screen, arenaId, activeRenderBackendId, language } = useAppStore.getState();
      offlineLogger.info('BOOT', 'Startup complete', {
        mode: startupMode, screen, arenaId, backend: activeRenderBackendId,
        elapsedMs: Math.round(performance.now() - startedAt), visualReady: viewport.activeKey !== null,
      });
      if (shouldNotifyVersionUpdated) {
        const t = createLanguageTranslator(language);
        useAppStore.getState().pushToast('info', t('web.loading.versionUpdatedBackToMenu'));
      }
      options.onReady(roomToResume);
    });
  }
}
