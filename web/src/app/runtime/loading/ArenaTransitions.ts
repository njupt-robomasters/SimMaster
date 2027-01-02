import type { AssetManager, BundleLoadResult } from '@/assets';
import { isAbortError } from '@/assets/assetLoad';
import type { ArenaId, CameraMode, VenueId } from '@/contracts';
import { isCameraModeAllowed } from '@/contracts/CameraPermissions';
import { createLanguageTranslator } from '@/i18n';
import { localizeRuntimeError } from '@/i18n/localizeRuntimeError';
import { logUserAction, offlineLogger } from '@/logging';
import type { LocalEngineClient, MultiplayerSnapshot, UnifiedMultiplayerManager } from '@/net';
import type { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import type { PlatformShellAdapter } from '../../PlatformShellAdapter';
import {
  getArenaDisplayLabel, makeVisualKey, parseVisualKey, resolveArenaEntryBundleRoots,
  resolveArenaSwitchBundleRoots, waitOneAnimationFrame,
} from '../bundleCatalogResolver';
import type { StartSoloCommandParams } from '../RuntimeCommandRegistrar';
import type { LoadProgress } from './LoadProgress';
import type { ViewportReadiness } from './ViewportReadiness';

interface ArenaDependencies {
  session: Pick<WebLocalSession,
    'startArena' | 'setCameraMode' | 'setRenderQuality' | 'getLatestMatchSnapshot' | 'getPerformanceStats'>;
  assets: Pick<AssetManager,
    'cancelActiveLoad' | 'getManifest' | 'prefetchStage3Audio' | 'getCacheSummary' | 'loadBundlesWithDeps'>;
  localEngine: Pick<LocalEngineClient, 'isConnected' | 'getControlLease' | 'prepareAssets'>;
  multiplayer: Pick<UnifiedMultiplayerManager, 'getSelfPeerId' | 'getSnapshot' | 'getArenaEpoch' | 'leaveRoom'>;
  shell: Pick<PlatformShellAdapter, 'isElectron'>;
  lifetime: AbortSignal;
  customProfiles: () => ReadonlySet<string>;
  onEntered: () => void;
}

/** A preview and a match entry may share the same in-flight load and GPU commit. */
export class ArenaTransitions {
  private activeSwitchKey: string | null = null;
  private activeSwitchPromise: Promise<void> | null = null;
  private activeSwitchSeq = 0;
  private entryAssets?: AbortSignal;
  private activeAbortController: AbortController | null = null;
  private activePreviewCancelFlag: { cancelled: boolean } | null = null;

  constructor(
    private readonly deps: ArenaDependencies,
    private readonly viewport: ViewportReadiness,
    private readonly progress: LoadProgress,
  ) {}

  get previewPending(): boolean {
    return !!this.activeSwitchPromise;
  }

  get entrySignal(): AbortSignal | undefined {
    return this.entryAssets;
  }

  beginBackendSwitch(arenaId: ArenaId, venueId: VenueId): void {
    this.abortInFlightSwitch();
    this.progress.beginBackendSwitch(arenaId, venueId);
  }

  cancelActiveAssetLoad(): void {
    if (this.activePreviewCancelFlag) {
      this.activePreviewCancelFlag.cancelled = true;
    }
    this.activeSwitchSeq += 1;
    this.progress.stopTasks();
    this.abortInFlightSwitch();
    this.deps.assets.cancelActiveLoad();
    this.progress.emit(null);
  }

  /**
   * Single generational queue for live multiplayer arena switches: downloads the target
   * arena/venue bundles BEFORE invoking `session.startArena`, discarding superseded switches.
   */
  async syncMultiplayerArena(params: {
    arenaId: ArenaId;
    venueId: VenueId;
    profileId: string;
    robotId: number;
    cameraMode: CameraMode;
    minResetSequence: number;
  }): Promise<void> {
    if (this.deps.lifetime.aborted) return;
    this.progress.stopRestoreVisualProgress(false);
    this.abortInFlightSwitch();

    const seq = ++this.activeSwitchSeq;
    const abortCtrl = new AbortController();
    this.activeAbortController = abortCtrl;
    const targetKey = makeVisualKey(params.arenaId, params.venueId);
    const arenaLabel = getArenaDisplayLabel(params.arenaId);
    const isSameVisual = this.viewport.activeKey === targetKey;

    try {
      const { roots, arenaBundle } = resolveArenaSwitchBundleRoots(
        this.deps.assets.getManifest(),
        params.arenaId,
        params.venueId,
      );

      if (!isSameVisual) {
        const t = createLanguageTranslator(useAppStore.getState().language);
        this.progress.beginSwitchProgress(seq, targetKey, arenaBundle, t('web.loading.switchingArena', arenaLabel));
        await waitOneAnimationFrame();
        if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted || this.deps.lifetime.aborted) return;
        this.reportCacheCheck(seq);
      }

      const loadResult = await this.loadNonBlockingBundles(
        roots,
        arenaBundle,
        this.getArenaAssetLoadLabel(arenaLabel),
        abortCtrl.signal,
      );
      if (
        seq !== this.activeSwitchSeq ||
        loadResult?.cancelled ||
        abortCtrl.signal.aborted ||
        this.deps.lifetime.aborted
      ) {
        return;
      }

      if (!isSameVisual) {
        this.reportAssembly(seq, params.arenaId, loadResult);
      }

      await this.prepareNativeScene();
      if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted || this.deps.lifetime.aborted) return;

      if (!isSameVisual) {
        this.viewport.emitArenaAssetsReady(params.arenaId, params.venueId);
      }

      const stNow = useAppStore.getState();
      if (stNow.screen !== 'arena') return;
      await this.deps.session.startArena(
        params.arenaId,
        params.venueId,
        stNow.selectedProfileId || params.profileId,
        params.robotId,
        params.cameraMode,
        { minResetSequence: params.minResetSequence },
      );
      if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted || this.deps.lifetime.aborted) return;

      const latestStore = useAppStore.getState();
      if (latestStore.screen === 'arena') {
        latestStore.setMatchSnapshot(this.deps.session.getLatestMatchSnapshot());
      }
      if (!isSameVisual) {
        const ready = await this.viewport.waitForArenaVisualReady(params.arenaId, params.venueId, this.viewport.timeoutMs);
        if (seq === this.activeSwitchSeq && ready) {
          this.reportFirstFrame(seq, params.arenaId, arenaLabel);
        }
      }
      void this.syncCacheSummary();
    } catch (err) {
      if (!isAbortError(err) && seq === this.activeSwitchSeq && !abortCtrl.signal.aborted && !this.deps.lifetime.aborted) {
        offlineLogger.warn(
          'ARENA',
          `Remote arena sync failed (${params.arenaId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } finally {
      if (this.activeAbortController === abortCtrl) this.activeAbortController = null;
      if (seq === this.activeSwitchSeq) {
        this.progress.clearSwitchProgress(seq);
      }
    }
  }

  /** A cache hit still needs the active Engine root before sending scene commands. */
  private async prepareNativeScene(): Promise<void> {
    if (useAppStore.getState().activeRenderBackendId !== 'render-shm' || !this.deps.localEngine.isConnected() ||
        !this.deps.localEngine.getControlLease().isSelfActiveController) return;
    try {
      await this.deps.localEngine.prepareAssets();
    } catch (error) {
      // Losing the native lease can switch the viewport back to Web rendering.
      if (useAppStore.getState().activeRenderBackendId === 'render-shm' || !isAbortError(error)) throw error;
    }
  }

  async switchArenaPreview(arenaId: ArenaId, venueId: VenueId): Promise<void> {
    if (this.progress.isBootstrapping || this.progress.entering) return;
    const targetKey = makeVisualKey(arenaId, venueId);
    if (this.activeSwitchPromise && this.activeSwitchKey === targetKey) return this.activeSwitchPromise;
    if (this.viewport.activeKey === targetKey) {
      if (this.activeSwitchKey) {
        ++this.activeSwitchSeq;
        this.cancelActiveAssetLoad();
      }
      return;
    }

    this.progress.stopRestoreVisualProgress(false);
    this.abortInFlightSwitch();
    this.activeSwitchKey = targetKey;

    const seq = ++this.activeSwitchSeq;
    const prevVisual = parseVisualKey(this.viewport.activeKey);
    const isVenueOnlyToggle = Boolean(prevVisual && prevVisual.arenaId === arenaId && prevVisual.venueId !== venueId);
    const arenaLabel = getArenaDisplayLabel(arenaId);
    const abortCtrl = new AbortController();
    const cancelFlag = { cancelled: false };
    this.activeAbortController = abortCtrl;
    this.activePreviewCancelFlag = cancelFlag;

    const revertStoreToPrevVisual = () => {
      if (!prevVisual) return;
      const st = useAppStore.getState();
      if ((isVenueOnlyToggle || st.screen !== 'arena') && st.arenaId === arenaId && st.venueId === venueId) {
        if (!isVenueOnlyToggle) st.setArenaId(prevVisual.arenaId);
        st.setVenueId(prevVisual.venueId);
      }
    };

    this.activeSwitchPromise = (async () => {
      try {
        const { roots, arenaBundle } = resolveArenaSwitchBundleRoots(this.deps.assets.getManifest(), arenaId, venueId);

        if (!isVenueOnlyToggle) {
          // Let the first overlay frame paint before touching the cache.
          const t = createLanguageTranslator(useAppStore.getState().language);
          this.progress.beginSwitchProgress(seq, targetKey, arenaBundle, t('web.loading.switchingArena', arenaLabel));
          await waitOneAnimationFrame();
          if (cancelFlag.cancelled) {
            revertStoreToPrevVisual();
            this.progress.clearSwitchProgress(seq);
            return;
          }
          if (seq !== this.activeSwitchSeq) return;
          if (abortCtrl.signal.aborted) {
            revertStoreToPrevVisual();
            this.progress.clearSwitchProgress(seq);
            return;
          }
          this.reportCacheCheck(seq);
        }

        const loadResult = await this.loadNonBlockingBundles(
          roots,
          arenaBundle,
          this.getArenaAssetLoadLabel(arenaLabel),
          abortCtrl.signal,
        );
        if (cancelFlag.cancelled) {
          revertStoreToPrevVisual();
          this.progress.clearSwitchProgress(seq);
          return;
        }
        if (seq !== this.activeSwitchSeq) return;
        if (loadResult?.cancelled || abortCtrl.signal.aborted) {
          revertStoreToPrevVisual();
          this.progress.clearSwitchProgress(seq);
          return;
        }

        if (!isVenueOnlyToggle) {
          this.reportAssembly(seq, arenaId, loadResult);
        }

        await this.prepareNativeScene();
        if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted) return;
        this.viewport.emitArenaAssetsReady(arenaId, venueId);
        const visualReady = await this.viewport.waitForArenaVisualReady(arenaId, venueId, this.viewport.timeoutMs);
        if (seq !== this.activeSwitchSeq) return;
        if (!visualReady && isVenueOnlyToggle && this.viewport.failure?.key === targetKey) revertStoreToPrevVisual();

        if (!isVenueOnlyToggle && visualReady && !this.progress.entering) {
          this.reportFirstFrame(seq, arenaId, arenaLabel);
        }
        void this.syncCacheSummary();
      } catch (err) {
        if (isAbortError(err)) {
          if (cancelFlag.cancelled || (seq === this.activeSwitchSeq && abortCtrl.signal.aborted)) {
            revertStoreToPrevVisual();
          }
        } else if (seq === this.activeSwitchSeq && !abortCtrl.signal.aborted && !cancelFlag.cancelled) {
          if (isVenueOnlyToggle) revertStoreToPrevVisual();
          offlineLogger.warn('ASSETS', `Arena switch failed (${arenaId}): ${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        if (this.activeAbortController === abortCtrl) this.activeAbortController = null;
        if (this.activePreviewCancelFlag === cancelFlag) this.activePreviewCancelFlag = null;
        if (seq === this.activeSwitchSeq) {
          this.activeSwitchKey = null;
          this.activeSwitchPromise = null;
          this.progress.finishPreview(seq);
        }
      }
    })();
    return this.activeSwitchPromise;
  }

  async handleStartSolo(params: StartSoloCommandParams): Promise<void> {
    const screen = useAppStore.getState().screen;
    const unsubscribe = useAppStore.subscribe((state, previous) => {
      if (state.screen !== previous.screen && state.screen === 'menu' && screen !== 'menu') {
        this.cancelActiveAssetLoad();
      }
    });
    this.progress.beginEntry(this.activeSwitchKey);
    let seq = this.activeSwitchSeq;
    try {
      if (!params.joiningRoomCode && !params.silentRestore) {
        const room = this.deps.multiplayer.getSnapshot();
        if (room.roomCode || room.status === 'joining' || room.connectionNotice) {
          await this.deps.multiplayer.leaveRoom();
          if (seq !== this.activeSwitchSeq || this.deps.multiplayer.getSnapshot().roomCode ||
              useAppStore.getState().screen !== screen) return;
        }
        useAppStore.getState().setCurrentRoom(null);
      }
      // Keep the last reader of a menu preview alive, including its GPU commit.
      if (this.activeSwitchPromise && this.activeSwitchKey === makeVisualKey(params.arenaId, params.venueId)) {
        const preview = this.activeAbortController;
        await this.activeSwitchPromise;
        if (seq !== this.activeSwitchSeq || preview?.signal.aborted) return;
      }
      seq = ++this.activeSwitchSeq;
      if (!params.joiningRoomCode) return await this.enterArena(params, seq);

      // Map or seat ownership can change while the assets are loading.
      const uid = this.deps.multiplayer.getSelfPeerId();
      const confirmedSeat = (room: MultiplayerSnapshot) => room.members.find(m =>
        m.uid === uid && m.isOnline && m.isVerifiedIdentity && m.role === 0 && m.robotId > 0);
      while (seq === this.activeSwitchSeq && !this.deps.lifetime.aborted) {
        const room = this.deps.multiplayer.getSnapshot();
        if (room.roomCode !== params.joiningRoomCode) return;
        const seat = confirmedSeat(room);
        const robotId = seat?.robotId ?? 0;
        const target: StartSoloCommandParams = {
          ...params, arenaId: room.arenaId, venueId: room.venueId, robotId,
          team: !robotId ? 'spectator' : robotId >= 100 ? 'blue' : 'red',
          profileId: seat?.profileId || params.profileId,
        };
        const isCurrent = () => {
          const latest = this.deps.multiplayer.getSnapshot();
          const next = confirmedSeat(latest);
          return latest.roomCode === room.roomCode && latest.arenaId === room.arenaId &&
            latest.venueId === room.venueId && next?.robotId === seat?.robotId && next?.profileId === seat?.profileId;
        };
        await this.enterArena(target, seq, isCurrent);
        if (isCurrent() || useAppStore.getState().screen !== screen) return;
      }
    } finally {
      unsubscribe();
      if (seq === this.activeSwitchSeq) this.progress.finishEntry();
    }
  }

  private async enterArena(params: StartSoloCommandParams, seq: number, isCurrent = () => true): Promise<void> {
    if (!params.silentRestore) this.progress.stopRestoreVisualProgress(false);
    this.abortInFlightSwitch();

    const abortCtrl = new AbortController();
    this.activeAbortController = abortCtrl;
    const targetKey = makeVisualKey(params.arenaId, params.venueId);
    const prevVisual = parseVisualKey(this.viewport.activeKey);
    const isVenueOnlyToggle = Boolean(
      prevVisual && prevVisual.arenaId === params.arenaId && prevVisual.venueId !== params.venueId,
    );
    // Keep one progress bar through any room map change during asset loading.
    const showSwitchProgress = !params.silentRestore && (!!params.joiningRoomCode || this.progress.switching ||
      (!isVenueOnlyToggle && this.viewport.activeKey !== targetKey));
    const arenaLabel = getArenaDisplayLabel(params.arenaId);

    const st = useAppStore.getState();
    const t = createLanguageTranslator(st.language);
    const sameScene = this.viewport.activeKey === targetKey;
    const preparing = t('web.loading.preparingMatchAssets');

    try {
      const { roots, arenaBundle, primaryBundleId } = resolveArenaEntryBundleRoots(
        this.deps.assets.getManifest(), params.arenaId, params.venueId, params.profileId, this.deps.customProfiles(),
      );

      if (showSwitchProgress) {
        // Paint before starting cache, model and physics work.
        this.progress.beginSwitchProgress(seq, targetKey, arenaBundle, sameScene ? preparing : t('web.loading.switchingArena', arenaLabel));
        await waitOneAnimationFrame();
        if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted) return;
        this.reportCacheCheck(seq);
      }

      const loadResult = await this.loadNonBlockingBundles(
        roots,
        primaryBundleId,
        preparing,
        abortCtrl.signal,
      );
      if (seq !== this.activeSwitchSeq || loadResult?.cancelled || abortCtrl.signal.aborted || !isCurrent()) return;
      this.entryAssets = abortCtrl.signal;
      st.setPlayerSelection(params);
      // The same home field may still have a scene-only native asset root. Add
      // vehicles before the viewport asks that process for the first match frame.
      await this.prepareNativeScene();
      if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted || !isCurrent()) return;

      if (!showSwitchProgress && !params.silentRestore && this.progress.current?.bundleId === primaryBundleId) {
        this.progress.emit({ ...this.progress.current, canCancel: false });
      }
      if (showSwitchProgress) {
        this.reportAssembly(seq, params.arenaId, loadResult, sameScene ? preparing : undefined);
      }

      const needsVisualWait =
        !params.silentRestore &&
        this.viewport.hasArenaListeners &&
        this.viewport.activeKey !== targetKey;
      if (needsVisualWait) {
        this.viewport.switchSession.begin();
      }
      if (this.viewport.activeKey !== targetKey) {
        this.viewport.emitArenaAssetsReady(params.arenaId, params.venueId);
      }

      const effectiveRobotId = params.team === 'spectator' ? 0 : params.robotId;
      const rawNextCamMode: CameraMode = params.initialCameraMode ?? (effectiveRobotId > 0 ? 1 : 3);
      const isSpectator = effectiveRobotId <= 0;
      const nextCamMode = isCameraModeAllowed(rawNextCamMode, {
        isSpectator, hasSpectatorTarget: false, allowExtraCameras: useAppStore.getState().lobbyRules.assistInfoEnhanced,
      }) ? rawNextCamMode : isSpectator ? 3 : 1;
      const options = params.joiningRoomCode ? { minResetSequence: this.deps.multiplayer.getArenaEpoch() }
        : params.slotVehicles ? { slotVehicles: params.slotVehicles } : undefined;
      await Promise.all([
        this.deps.session.startArena(params.arenaId, params.venueId, params.profileId, effectiveRobotId, nextCamMode, options),
        ...this.viewport.prepareEntryModels(params.profileId),
      ]);
      if (seq !== this.activeSwitchSeq) return;
      this.viewport.switchSession.resolve();

      if (needsVisualWait) {
        const ready = await this.viewport.waitForArenaVisualReady(params.arenaId, params.venueId, this.viewport.timeoutMs);
        if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted || !isCurrent()) return;
        if (!ready) throw new Error(this.viewport.failure?.message ?? t('web.loading.firstFrameFailed'));
      }
      if (seq !== this.activeSwitchSeq || abortCtrl.signal.aborted || !isCurrent()) return;

      const sNow = useAppStore.getState();
      this.deps.session.setCameraMode(nextCamMode);
      sNow.setCameraMode(nextCamMode);
      this.deps.session.setRenderQuality(sNow.renderQuality);
      sNow.setMatchSnapshot(this.deps.session.getLatestMatchSnapshot());
      sNow.setPerfStats(this.deps.session.getPerformanceStats());
      sNow.setScreen('arena');
      if (params.silentRestore) this.viewport.restoreSession.resolve();

      if (showSwitchProgress) {
        this.reportFirstFrame(seq, params.arenaId, arenaLabel);
      }

      if (!params.silentRestore) {
        logUserAction('arena.enter', {
          arenaId: params.arenaId,
          venueId: params.venueId,
          profileId: params.profileId,
          robotId: effectiveRobotId,
          team: params.team,
          controlSource: params.controlSource,
          cameraMode: nextCamMode,
        });
      }
      offlineLogger.info('ARENA', `Entered arena=${params.arenaId} venue=${params.venueId} robot=${params.profileId}#${effectiveRobotId} cam=${nextCamMode}`);
      void this.syncCacheSummary();
      void this.deps.assets.prefetchStage3Audio({ deferToIdle: true, signal: this.deps.lifetime });
      this.deps.onEntered();
    } catch (err) {
      const superseded = seq !== this.activeSwitchSeq || abortCtrl.signal.aborted || !isCurrent();
      if (!isAbortError(err) && !superseded) {
        const msg = err instanceof Error ? err.message : String(err);
        offlineLogger.error('ARENA', `Failed to enter arena: ${msg}`);
        const cur = useAppStore.getState();
        const tCur = createLanguageTranslator(cur.language);
        cur.pushToast('error', tCur('web.loading.enterArenaFailed', localizeRuntimeError(err, '请稍后重试', cur.language)));
      }
    } finally {
      if (this.entryAssets === abortCtrl.signal) this.entryAssets = undefined;
      if (seq === this.activeSwitchSeq) this.viewport.switchSession.resolve();
      if (this.activeAbortController === abortCtrl) this.activeAbortController = null;
      if (params.silentRestore) this.viewport.restoreSession.resolve();
    }
  }

  private reportCacheCheck(seq: number): void {
    const t = createLanguageTranslator(useAppStore.getState().language);
    this.progress.advanceSwitchProgress(seq, {
      percent: 30,
      phaseLabel: this.deps.shell.isElectron() ? t('web.loading.readingLocalManifest') : t('web.loading.verifyingLocalCache'),
      currentFile: 'manifest.json',
    });
  }

  private reportAssembly(
    seq: number, arenaId: ArenaId, result: BundleLoadResult | null, sameSceneLabel?: string,
  ): void {
    const t = createLanguageTranslator(useAppStore.getState().language);
    const readyFiles = (result?.cachedFileCount ?? 0) + (result?.downloadedFileCount ?? 0);
    this.progress.advanceSwitchProgress(seq, {
      percent: 55,
      phaseLabel: sameSceneLabel ?? t('web.loading.assemblingArenaMaterials'),
      currentFile: sameSceneLabel || arenaId === 'lab_flat' ? '' : `arenas/${arenaId}/field.glb`,
      cachedFileCount: readyFiles,
      totalFileCount: result?.totalFileCount ?? readyFiles,
      canCancel: false,
    });
  }

  private reportFirstFrame(seq: number, _arenaId: ArenaId, arenaLabel: string): void {
    const t = createLanguageTranslator(useAppStore.getState().language);
    this.progress.advanceSwitchProgress(seq, {
      percent: 100,
      phaseLabel: t('web.loading.firstFrameReadyArena', arenaLabel),
      currentFile: '',
      canCancel: false,
    });
  }

  private getArenaAssetLoadLabel(arenaLabel: string): string {
    const t = createLanguageTranslator(useAppStore.getState().language);
    return this.deps.shell.isElectron()
      ? t('web.loading.loadingLocalArena', arenaLabel)
      : t('web.loading.downloadingArena', arenaLabel);
  }

  private abortInFlightSwitch(): void {
    this.activeAbortController?.abort();
    this.activeAbortController = null;
    this.activePreviewCancelFlag = null;
    this.activeSwitchKey = null;
    this.activeSwitchPromise = null;
  }

  private async syncCacheSummary(): Promise<void> {
    const summary = await this.deps.assets.getCacheSummary().catch(() => null);
    if (summary) useAppStore.getState().setAssetCacheSummary(summary);
  }

  private loadNonBlockingBundles(
    roots: string[], primaryBundleId: string, phaseLabel: string, signal: AbortSignal,
  ): Promise<BundleLoadResult | null> {
    if (roots.length === 0) return Promise.resolve(null);
    return this.deps.assets.loadBundlesWithDeps(roots, {
      blocking: false, forceManifestRefresh: false, signal, primaryBundleId, phaseLabel,
      maxPercent: 95, clearOnComplete: false, skipEmitWhenFullyCached: true,
    });
  }
}
