import type { AssetManager } from '@/assets';
import type { AssetLoadProgress } from '@/contracts';
import { createLanguageTranslator } from '@/i18n';
import { offlineLogger } from '@/logging';
import { APP_VERSION, type UnifiedMultiplayerManager } from '@/net';
import type { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import { APP_BUILD_ID } from '@/version';
import {
  attachSessionPersistence, computeManifestHash, evaluateBootRestore, fromPersistedScreen,
  getRequiredBundleIdsForSession, loadBuildStamp, loadFreshPersistedSession, loadPersistedSession,
  saveBuildStamp, toPersistedScreen, type BootRestoreDecision, type PersistedSessionState,
} from '../../SessionPersistence';
import { arenaIdToBundle, getArenaDisplayLabel, resolveTransitiveStartupBundleIds } from '../bundleCatalogResolver';
import { resumeRoom } from '../RoomRestore';

/** Use one build and manifest stamp for the boot decision, the warm-start bar and later snapshots. */
export class StartupSession {
  private readonly buildVersion: string;
  private readonly explicitBuildVersion: boolean;
  private latestManifestHash = '';
  private latestAppVersion = APP_VERSION;
  private unsubscribePersist: (() => void) | null = null;

  constructor(buildVersion?: string) {
    const override = typeof buildVersion === 'string' ? buildVersion.trim() : '';
    this.explicitBuildVersion = override.length > 0;
    this.buildVersion = override || APP_BUILD_ID;
  }

  compatible(saved: PersistedSessionState | null): PersistedSessionState | null {
    if (!saved) return null;
    const baseline = saved.buildVersion || (this.explicitBuildVersion ? saved.appVersion : undefined);
    return baseline && baseline !== this.buildVersion ? null : saved;
  }

  restoreProgress(persisted: PersistedSessionState, desktop: boolean): AssetLoadProgress {
    const lang = useAppStore.getState().language;
    const t = createLanguageTranslator(lang);
    const label = getArenaDisplayLabel(persisted.arenaId, lang);
    return {
      phaseLabel: desktop
        ? t('web.loading.loadLocalArenaShort', label)
        : t('web.loading.verifyLocalCacheArena', label),
      bundleId: arenaIdToBundle(persisted.arenaId),
      currentFile: 'manifest.json',
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      percent: 10,
      cachedFileCount: 1,
      totalFileCount: 1,
      updatedFileCount: 0,
      isBlocking: false,
      canCancel: false,
      error: null,
    };
  }

  /** Predict the blocking layer at frame zero, before async logger and asset setup. */
  initialSplash(local: boolean): AssetLoadProgress | null {
    if (local) return null;
    let updated: boolean;
    const persisted = loadPersistedSession();
    if (persisted && persisted.hadCompletedInitialLoad) {
      const baseline = persisted.buildVersion ?? persisted.appVersion;
      const versionChanged =
        (persisted.buildVersion !== undefined || this.explicitBuildVersion) &&
        baseline !== this.buildVersion;
      if (!versionChanged) return null;
      updated = true;
    } else {
      const buildStamp = loadBuildStamp();
      if (buildStamp?.buildVersion === this.buildVersion) return null;
      updated = !!buildStamp;
    }
    const t = createLanguageTranslator(useAppStore.getState().language);
    return {
      phaseLabel: updated ? t('web.loading.newVersionSyncing') : t('web.loading.initializingEnv'),
      bundleId: 'core',
      currentFile: '',
      downloadedBytes: 0,
      totalBytes: 0,
      speedBytesPerSec: 0,
      percent: 0,
      cachedFileCount: 0,
      totalFileCount: 0,
      updatedFileCount: 0,
      isBlocking: true,
      canCancel: false,
      error: null,
    };
  }

  async plan(assets: AssetManager, onRestore: (saved: PersistedSessionState) => void) {
    const persisted = loadPersistedSession();
    const freshPersisted = loadFreshPersistedSession();
    const buildStamp = loadBuildStamp();
    const persistedBuildVersion = persisted?.buildVersion;
    const shouldCheckBuildVersion =
      persistedBuildVersion !== undefined || this.explicitBuildVersion;
    const compatible = this.compatible(freshPersisted);
    if (compatible && fromPersistedScreen(compatible.screen) !== 'menu') onRestore(compatible);

    const manifest = await assets.loadManifest(true).catch(() => null);
    if (manifest) {
      this.latestAppVersion = manifest.appVersion || APP_VERSION;
      this.latestManifestHash = computeManifestHash(manifest);
      offlineLogger.updateEnvironment({ manifestVersion: manifest.appVersion || 'n/a' });
    }
    const preCache = await assets.getCacheSummary().catch(() => null);
    const completed = new Set((preCache?.bundles ?? []).filter((b) => b.isComplete).map((b) => b.bundleId));
    const required = manifest && persisted ? getRequiredBundleIdsForSession(manifest, persisted) : ['core'];

    let decision: BootRestoreDecision | null;
    if (persisted) {
      if (manifest) {
        decision = evaluateBootRestore(persisted, manifest, {
          cachedBundlesReady: required.every((id) => completed.has(id)),
          ...(shouldCheckBuildVersion ? { currentBuildVersion: this.buildVersion } : {}),
        });
      } else if (shouldCheckBuildVersion) {
        const offlineCheck = evaluateBootRestore(persisted, null, { currentBuildVersion: this.buildVersion });
        decision = offlineCheck.mode === 'full-reload-updated' ? offlineCheck : null;
      } else {
        decision = null;
      }
    } else {
      const manifestHash = this.latestManifestHash;
      const crossVisitUpdated = buildStamp && (
        buildStamp.buildVersion !== this.buildVersion ||
        (manifest && (buildStamp.appVersion !== manifest.appVersion ||
          (buildStamp.manifestHash.length > 0 && buildStamp.manifestHash !== manifestHash)))
      );
      decision = crossVisitUpdated
        ? {
            mode: 'full-reload-updated',
            skipSplash: false,
            reason: 'app-or-assets-updated',
            fallbackScreen: 'menu',
            previousVersion: buildStamp.buildVersion,
            nextVersion: this.buildVersion,
            manifestHash,
            silent: true,
          }
        : manifest
          ? evaluateBootRestore(null, manifest)
          : null;
    }
    if (decision?.mode === 'cold-boot' && decision.reason === 'cache-missing' && freshPersisted && manifest) {
      // A cache eviction changes the amount of work to do, not the destination of this visit.
      await assets.loadBundlesWithDeps(required, { blocking: true, forceManifestRefresh: false });
      decision = evaluateBootRestore(freshPersisted, manifest, {
        ...(shouldCheckBuildVersion ? { currentBuildVersion: this.buildVersion } : {}),
      });
    }
    const wasNonMenuScreen = Boolean(
      persisted && fromPersistedScreen(persisted.screen) !== 'menu',
    );
    if (decision?.mode === 'full-reload-updated') {
      decision = { ...decision, silent: !wasNonMenuScreen };
    }

    const currentStoreState = useAppStore.getState();
    const startupBundleIds = resolveTransitiveStartupBundleIds(
      manifest,
      currentStoreState.arenaId,
      currentStoreState.venueId,
    );
    // Warm starts have already verified their dependencies. Unrelated cached
    // arenas and models are outside this launch's file count.
    const verifiedCounts = (ids: string[]) => {
      const count = ids.reduce((sum, id) => sum + (manifest?.bundles[id]?.fileCount ?? 0), 0);
      return { cachedFileCount: count, totalFileCount: count };
    };
    const warmCacheReopen = Boolean(
      !persisted &&
        buildStamp?.buildVersion === this.buildVersion &&
        decision?.mode === 'cold-boot' &&
        manifest &&
        startupBundleIds.length > 0 &&
        startupBundleIds.every((id) => completed.has(id)),
    );
    if (warmCacheReopen && decision?.mode === 'cold-boot') {
      decision = { ...decision, skipSplash: true };
    }
    useAppStore.getState().setBootDecision(decision);
    return {
      decision, manifest, wasNonMenuScreen, warmCacheReopen, savedVenueId: freshPersisted?.venueId,
      preserveVerifiedAssets: decision?.mode === 'full-reload-updated' &&
        Boolean(manifest && preCache && !assets.isLocalBundledMode()),
      verifiedCounts: verifiedCounts(decision?.mode === 'instant-restore' ? required : startupBundleIds),
    };
  }

  commit(
    session: WebLocalSession, multiplayer: UnifiedMultiplayerManager, lifetime: AbortSignal,
    roomToResume?: PersistedSessionState,
  ): void {
    saveBuildStamp({
      schemaVersion: 1,
      buildVersion: this.buildVersion,
      appVersion: this.latestAppVersion,
      manifestHash: this.latestManifestHash,
      savedAtMs: Date.now(),
    });
    const persist = () => this.enableSessionPersistence(session, multiplayer, lifetime);
    if (roomToResume && useAppStore.getState().screen === 'arena') {
      // Retain the verified JOIN inputs through a second refresh while waiting for WELCOME.
      void resumeRoom(multiplayer, roomToResume, lifetime).finally(persist);
    } else {
      persist();
    }
  }

  dispose(): void {
    this.unsubscribePersist?.();
    this.unsubscribePersist = null;
  }

  private enableSessionPersistence(
    session: WebLocalSession, multiplayer: UnifiedMultiplayerManager, lifetime: AbortSignal,
  ): void {
    if (this.unsubscribePersist || lifetime.aborted) return;
    let lastRobotId = loadFreshPersistedSession()?.lastRobotId;
    let lastSeatKey = '';
    let slotVehicles: Record<string, string> | undefined;
    this.unsubscribePersist = attachSessionPersistence(
      () => {
        const s = useAppStore.getState();
        const inArena = s.screen === 'arena' || s.screen === 'room';
        const room = inArena ? s.currentRoom : null;
        const resume = room ? multiplayer.getResumeInfo() : null;
        if (inArena && !room && s.selectedTeam !== 'spectator' && s.selectedRobotId > 0) {
          lastRobotId = s.selectedRobotId;
        }
        // Snapshot the seat map only on selection changes, never on the render loop.
        const seatKey = [s.screen, s.arenaId, room?.roomCode, s.selectedRobotId, s.selectedProfileId].join('|');
        if (seatKey !== lastSeatKey) {
          lastSeatKey = seatKey;
          slotVehicles = inArena && !room && s.arenaId === session.getArenaId()
            ? session.getSeatVehicles() : undefined;
          if (slotVehicles && s.selectedTeam !== 'spectator' && s.selectedRobotId > 0) {
            slotVehicles[s.selectedRobotId] = s.selectedProfileId;
          }
        }
        const key = [s.screen, s.arenaId, s.venueId, s.selectedProfileId, s.selectedTeam, s.selectedRobotId,
          s.controlSource, s.cameraMode, lastRobotId, resume?.roomCode, resume?.pwdHash, this.buildVersion].join('|');
        const state: PersistedSessionState = {
          schemaVersion: 2,
          appVersion: this.latestAppVersion,
          buildVersion: this.buildVersion,
          manifestHash: this.latestManifestHash,
          savedAtMs: Date.now(),
          screen: toPersistedScreen(s.screen),
          arenaId: s.arenaId,
          venueId: s.venueId,
          selectedProfileId: s.selectedProfileId,
          selectedTeam: room ? 'spectator' : s.selectedTeam,
          selectedRobotId: room ? 0 : s.selectedRobotId,
          controlSource: s.controlSource,
          cameraMode: s.cameraMode,
          lastRobotId,
          slotVehicles,
          hadCompletedInitialLoad: true,
          ...resume,
        };
        return { key, state };
      },
      (listener) => useAppStore.subscribe(() => listener()),
    );
  }
}
