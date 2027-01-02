import { syncEngineAssets, type AssetManager, type EngineAssetSelection } from '@/assets';
import { venueForArena, type AssetManifest, type EngineAssetTransport } from '@/contracts';
import { isRobotBodyPath, isRobotLocalPath, LOCAL_ECU_PATH } from '@/contracts/RobotAssetPaths';
import { resolveLanguagePreference } from '@/i18n';
import { offlineLogger } from '@/logging';
import type { LocalEngineClient } from '@/net';
import { supportsRobotMcu, useAppStore } from '@/store';
import { resolveArenaBundleId, resolveRobotBundleId, resolveVenueBundleId } from './bundleCatalogResolver';
import { prepareRobotLocalMetadata, syncRobotLocalCatalog } from './RobotLocalCatalog';

export class EngineAssetSyncError extends Error {
  static notify(zh: string, en: string, cause?: unknown): EngineAssetSyncError {
    const state = useAppStore.getState();
    const message = resolveLanguagePreference(state.language) === 'en-US' ? en : zh;
    state.pushToast('error', message, 5000, 'engine:assets');
    return new EngineAssetSyncError(message, { cause });
  }

  static lostControl(): EngineAssetSyncError {
    return this.notify('战车控制权已变更', 'Robot control changed. Import canceled.');
  }
}

type Archive = { blob: Blob; bodyZip?: Blob; files: ReadonlyMap<string, string> };
type InstallArchive = (bodyChanged: boolean) => void | Promise<void>;
type State = ReturnType<typeof useAppStore.getState>;
interface Publication {
  lease: AbortSignal;
  cancel: AbortController;
  signal: AbortSignal;
  key: string;
  manifest: AssetManifest | null;
  operation: Promise<void>;
  failed: boolean;
  pendingView: boolean;
}

function seatedProfiles(state: State): string[] {
  const profiles = new Set<string>();
  if (state.selectedProfileId) profiles.add(state.selectedProfileId);
  // A referee can put an unoccupied robot on the field without creating a room member.
  if (state.screen === 'arena' && state.matchSnapshot?.arenaId === state.arenaId) {
    for (const robot of state.matchSnapshot.robots) {
      if (robot.isOnline && robot.robotId !== state.selectedRobotId &&
          state.robotCatalog.some(entry => entry.profileId === robot.profileId)) profiles.add(robot.profileId);
    }
  }
  for (const member of state.roomMembers) {
    if (member.isOnline && member.isVerifiedIdentity && member.role === 0 && member.robotId > 0 &&
        state.robotCatalog.some(robot => robot.profileId === member.profileId)) profiles.add(member.profileId);
  }
  return [...profiles].sort();
}

function localDriver(state: State): string | undefined {
  if (state.controlSource !== 'mcu' || state.selectedTeam === 'spectator' || state.selectedRobotId <= 0) return;
  const robot = state.robotCatalog.find(item => item.profileId === state.selectedProfileId);
  return supportsRobotMcu(robot) ? state.selectedProfileId : undefined;
}

/** One active logical view per controller. Scene changes supersede uploads, never a live room clock. */
export class EngineAssetBinding {
  private readonly archives = new Map<string, Archive>();
  private importQueue = Promise.resolve();
  private lifetime?: AbortSignal;
  private archiveRevision = 0;
  private previewImport: { profile: string; pending: boolean } | null = null;
  private latest: Publication | null = null;
  private localOverlay = false;

  constructor(
    private readonly engine: LocalEngineClient,
    private readonly assets: AssetManager,
    private readonly waitForBoot: () => Promise<void>,
    private readonly updateMcuPackage: (profile: string, publish: () => Promise<void>) => Promise<void>,
    private readonly entrySignal: () => AbortSignal | undefined = () => undefined,
  ) {}

  bind(lifetime: AbortSignal): void {
    this.lifetime = lifetime;
    const unsubscribeManifest = this.assets.onManifest(syncRobotLocalCatalog);
    this.engine.setAssetPreparer(this.prepare.bind(this));
    const unsubscribe = useAppStore.subscribe((state, prev) => {
      if (!state.capabilities.localEngineConnected || !state.lease.isSelfActiveController) {
        this.previewImport = null;
        return;
      }
      const acquired = !prev.capabilities.localEngineConnected || !prev.lease.isSelfActiveController ||
        prev.lease.leaseEpoch !== state.lease.leaseEpoch;
      if (prev.screen === 'arena' && state.screen !== 'arena' && this.latest?.pendingView &&
          !this.previewImport?.pending) this.latest.cancel.abort();
      const changed = state.arenaId !== prev.arenaId || state.venueId !== prev.venueId ||
        state.selectedProfileId !== prev.selectedProfileId;
      const seatsChanged = (state.roomMembers !== prev.roomMembers || state.matchSnapshot !== prev.matchSnapshot ||
        state.selectedRobotId !== prev.selectedRobotId || state.robotCatalog !== prev.robotCatalog) &&
        JSON.stringify(seatedProfiles(state)) !== JSON.stringify(seatedProfiles(prev));
      const refreshed = state.assetCacheSummary !== prev.assetCacheSummary &&
        this.latest?.manifest !== this.assets.getManifest();
      if (changed && !this.previewImport?.pending) this.previewImport = null;
      const entered = state.screen === 'arena' && prev.screen !== 'arena';
      const driverChanged = (state.controlSource !== prev.controlSource || state.selectedTeam !== prev.selectedTeam ||
        state.selectedRobotId !== prev.selectedRobotId) && localDriver(state) !== localDriver(prev);
      if (entered || acquired || changed || seatsChanged || refreshed || driverChanged) this.refresh();
    });
    lifetime.addEventListener('abort', () => {
      unsubscribe();
      unsubscribeManifest();
      this.engine.setAssetPreparer(null);
      this.archives.clear();
      this.latest = null;
    }, { once: true });
    this.refresh();
  }

  /** Publish one validated package at a time. Do not replace the live Web package on a failed commit. */
  registerArchive(
    profile: string, blob: Blob, files: ReadonlyMap<string, string>, install: InstallArchive, bodyZip?: Blob,
  ): Promise<void> {
    const operation = this.importQueue.then(() => this.installArchive(profile, { blob, bodyZip, files }, install));
    this.importQueue = operation.catch(() => {});
    return operation;
  }

  private async installArchive(profile: string, archive: Archive, install: InstallArchive): Promise<void> {
    this.lifetime?.throwIfAborted();
    const state = useAppStore.getState();
    const official = new Map<string, string>();
    const known = new Set([...this.archives.keys(), ...state.robotCatalog.map(robot => robot.profileId)]);
    for (const file of this.assets.getManifest()?.files ?? []) {
      if (!file.path.startsWith('robots/')) continue;
      const id = file.path.split('/')[1];
      known.add(id);
      if (id === profile) official.set(file.path.slice(('robots/' + id + '/').length), file.sha256);
    }
    if ([...known].some(id => id !== profile && id.toLowerCase() === profile.toLowerCase())) {
      throw EngineAssetSyncError.notify('战车 ID 与已有战车仅大小写不同', 'Robot ID differs only in capitalization.');
    }
    const localEntries = [...archive.files.keys()].filter(isRobotLocalPath);
    const hasLocal = localEntries.length > 0;
    const hasEcu = archive.files.has(LOCAL_ECU_PATH);
    const controllerOnly = hasLocal && !hasEcu && localEntries.every((p) => p === 'local/controller.js');
    if (hasLocal !== !!archive.bodyZip ||
        (hasLocal && ((!hasEcu && !controllerOnly) || archive.bodyZip === archive.blob))) {
      throw new Error('Missing separate robot body ZIP');
    }

    const previous = this.archives.get(profile);
    const before = previous?.files ?? official;
    const paths = new Set([...before.keys(), ...archive.files.keys()]);
    const differences = [...paths].filter(path => before.get(path) !== archive.files.get(path));
    const changed = differences.length > 0;
    const bodyChanged = differences.some(isRobotBodyPath);
    if (previous && !changed) return install(false);

    const checkDriver = () => {
      const current = useAppStore.getState();
      const needsMcu = current.currentRoom && !current.lobbyRules.allowDirectControl;
      if (current.screen === 'arena' && current.selectedProfileId === profile &&
          current.selectedRobotId > 0 && current.selectedTeam !== 'spectator' &&
          ((bodyChanged && current.controlSource === 'direct') || (!hasEcu && needsMcu))) {
        throw EngineAssetSyncError.notify(
          '请先退出驾驶，再替换当前战车', 'Leave the driver’s seat before replacing this robot.',
        );
      }
    };
    checkDriver();

    const lease = this.engine.getControlLease();
    const controller = this.engine.isConnected() && lease.isSelfActiveController;
    if (this.engine.isConnected() && !controller && state.selectedProfileId === profile &&
        state.controlSource === 'mcu' && state.screen === 'arena') {
      throw EngineAssetSyncError.notify('请先接管战车', 'Take control before replacing this robot.');
    }
    const connection = this.engine.getHttpClient();
    const ownsLease = () => this.engine.isConnected() && this.engine.getHttpClient() === connection &&
      this.engine.getControlLease().isSelfActiveController && this.engine.getControlLease().leaseEpoch === lease.leaseEpoch;
    const publish = async () => {
      this.lifetime?.throwIfAborted();
      if (controller && !ownsLease()) throw EngineAssetSyncError.lostControl();
      const preview = this.previewImport;
      this.archives.set(profile, archive);
      this.archiveRevision++;
      const previewing = { profile, pending: true };
      if (controller) this.previewImport = previewing;
      try {
        if (controller) await this.engine.prepareAssets();
        this.lifetime?.throwIfAborted();
        if (controller && !ownsLease()) throw EngineAssetSyncError.lostControl();
        checkDriver();
        previewing.pending = false;
        await install(bodyChanged);
      } catch (error) {
        this.lifetime?.throwIfAborted();
        if (previous) this.archives.set(profile, previous);
        else this.archives.delete(profile);
        this.previewImport = controller && ownsLease() ? preview : null;
        this.archiveRevision++;
        // A lost response can still mean the Engine committed. Verify the restored view before resuming HIL.
        if (controller && !ownsLease()) {
          if (error instanceof EngineAssetSyncError) throw error;
          throw EngineAssetSyncError.lostControl();
        }
        if (controller) await this.engine.prepareAssets();
        throw error;
      }
    };
    if (changed && controller) await this.updateMcuPackage(profile, publish);
    else await publish();
  }

  private activeEntry(): AbortSignal | undefined {
    const signal = this.entrySignal();
    return signal?.aborted ? undefined : signal;
  }

  private refresh(): void {
    if (!this.engine.isConnected() || !this.engine.getControlLease().isSelfActiveController) return;
    const state = useAppStore.getState();
    const inSession = state.screen === 'arena' || this.activeEntry();
    // A passive connection must not fetch the configured vehicle and firmware on the home screen.
    if (!inSession && state.activeRenderBackendId !== 'render-shm') return;
    void this.engine.prepareAssets().catch(error => {
      if (error instanceof EngineAssetSyncError || error?.name === 'AbortError') return;
      this.reportFailure(error);
    });
  }

  private reportFailure(error: unknown): EngineAssetSyncError {
    offlineLogger.warn('ASSETS', 'Engine asset sync failed: ' + String(error));
    return EngineAssetSyncError.notify(
      '引擎资源同步失败，请刷新资源清单', 'Engine asset sync failed. Refresh the asset manifest.', error,
    );
  }

  private target(local: boolean) {
    const state = useAppStore.getState();
    const entry = this.activeEntry();
    const preview = state.screen !== 'arena' && !entry;
    const profiles = preview ? [] : seatedProfiles(state);
    const driver = preview ? undefined : localDriver(state);
    const driverZip = driver ? this.archives.get(driver) : undefined;
    // A pending import can remove the current ECU (or be controller-only) before the old catalog entry is replaced.
    const localProfileId = driverZip && !driverZip.files.has(LOCAL_ECU_PATH) ? undefined : driver;
    const archives = new Map<string, Blob>();
    for (const profile of [...profiles, state.selectedProfileId, this.previewImport?.profile]) {
      if (!profile) continue;
      const archive = this.archives.get(profile);
      if (archive) archives.set(profile, profile === localProfileId ? archive.blob : archive.bodyZip ?? archive.blob);
    }
    const venueId = venueForArena(state.arenaId, state.venueId);
    const key = JSON.stringify(local
      ? [[...archives.keys()], this.archiveRevision, localProfileId]
      : [state.arenaId, venueId, profiles, [...archives.keys()], this.archiveRevision, localProfileId]);
    const manifest = local && !localProfileId ? null : this.assets.getManifest();
    const covers = (job: Publication) => !job.signal.aborted && job.manifest === manifest && job.key === key;
    return { state, venueId, profiles, archives, localProfileId, key, manifest, covers, entry };
  }

  private async prepare(
    transport: EngineAssetTransport, mode: { local: boolean; overridden: boolean },
    lease: AbortSignal, onCommitted: () => void,
  ): Promise<void> {
    if (!this.assets.getManifest() && (!mode.local || localDriver(useAppStore.getState()))) await this.waitForBoot();
    lease.throwIfAborted();

    const { state, venueId, profiles, archives, localProfileId, key, manifest, covers, entry } = this.target(mode.local);
    const last = this.latest;
    if (last?.lease !== lease) this.localOverlay = mode.overridden;
    if (!last || last.failed || last.lease !== lease || !covers(last)) {
      last?.cancel.abort();
      const cancel = new AbortController();
      const signal = AbortSignal.any(entry && !this.previewImport?.pending
        ? [lease, cancel.signal, entry] : [lease, cancel.signal]);
      const publish = async () => {
        // Engine owns a single pending plan. Drain old workers before starting the next plan.
        await last?.operation.catch(() => {});
        signal.throwIfAborted();
        // An import from the previous lease may have rolled back while its request drained.
        if (!this.target(mode.local).covers(job)) return;
        if (localProfileId && !archives.has(localProfileId)) {
          await prepareRobotLocalMetadata(this.assets, localProfileId, signal);
          signal.throwIfAborted();
        }
        if (mode.local && !archives.size && !this.localOverlay) return;

        const selection: EngineAssetSelection = { official: null, archives, localProfileId };
        if (!mode.local) {
          if (!manifest) throw new Error('Missing asset manifest');
          const arena = resolveArenaBundleId(state.arenaId, manifest);
          const venue = resolveVenueBundleId(venueId, manifest);
          if (!arena || (!venue && venueId !== 'none')) throw new Error('Missing scene asset bundle');
          const bundles = venue ? [arena, venue] : [arena];
          for (const profile of profiles) {
            if (archives.has(profile)) continue;
            const robot = resolveRobotBundleId(profile, manifest);
            if (!robot) throw new Error('Missing robot asset bundle: ' + profile);
            bundles.push(robot);
          }
          selection.official = { manifest, bundles, profiles: new Set(profiles) };
        }
        if (mode.local && archives.size) this.localOverlay = true;
        const committed = await syncEngineAssets(this.assets, transport, selection, signal);
        signal.throwIfAborted();
        if (mode.local) this.localOverlay = archives.size > 0;
        if (committed) onCommitted();
      };
      const job: Publication = {
        lease, key, manifest, cancel, signal, failed: false, pendingView: true,
        operation: publish().catch(error => {
          job.failed = true;
          signal.throwIfAborted();
          this.previewImport = null;
          throw this.reportFailure(error);
        }).finally(() => { job.pendingView = false; }),
      };
      this.latest = job;
    }
    // A service waiting through a rapid map switch needs the newest committed view.
    while (this.latest) {
      const job = this.latest;
      try {
        await job.operation;
      } catch (error) {
        if (job === this.latest || lease.aborted) throw error;
      }
      lease.throwIfAborted();
      if (job === this.latest) {
        const target = this.target(mode.local);
        if (target.covers(job)) return;
        return this.prepare(transport, mode, lease, onCommitted);
      }
    }
  }
}
