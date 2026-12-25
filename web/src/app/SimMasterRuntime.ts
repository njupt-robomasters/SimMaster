import {
  DEFAULT_WEB_CAPABILITIES,
  type ArenaId,
  type AssetLoadProgress,
  type EngineCapabilities,
  type RenderBackendId,
  type VenueId,
} from '@/contracts';
import { assetManager } from '@/assets';
import { audioManager } from '@/audio';
import { offlineLogger } from '@/logging';
import { identityService } from '@/identity';
import {
  LocalEngineClient,
  RelayPool,
  TurnCredentialResolver,
  UnifiedMultiplayerManager,
  probeRelay,
  saveRelayPool,
} from '@/net';
import { loadRobotZipPackage, WebLocalSession, type LoadedRobotZipPackage } from '@/sim';
import { defaultRenderBackendRegistry } from '@/render';
import { useAppStore } from '@/store';
import type { RobotCatalogEntry } from '@/store/types';

function arenaIdToBundle(arenaId: ArenaId): string {
  switch (arenaId) {
    case 'lab_flat':
      return 'arena_lab_flat';
    case 'rmul2027_1v1':
      return 'arena_rmul2027_1v1';
    case 'rmul2027_3v3':
      return 'arena_rmul2027_3v3';
    case 'rmuc2027_7v7':
      return 'arena_rmuc2027_7v7';
  }
}

function profileIdToBundle(profileId: string): string | null {
  if (profileId === 'wheel_leg') return 'robot_wheel_leg';
  if (profileId === 'tunnel_sentry') return 'robot_tunnel_sentry';
  return null;
}

function formatForArena(arenaId: ArenaId): 'LAB' | '1V1' | '3V3' | '7V7' {
  switch (arenaId) {
    case 'lab_flat':
      return 'LAB';
    case 'rmul2027_1v1':
      return '1V1';
    case 'rmul2027_3v3':
      return '3V3';
    case 'rmuc2027_7v7':
      return '7V7';
  }
}

export type LoadProgressListener = (progress: AssetLoadProgress | null) => void;

/**
 * Central application runtime singleton wiring all 8 modules cleanly to `useAppStore`
 * without leaking Three.js, WebRTC, or Worker loops into React component renders.
 */
class SimMasterRuntime {
  readonly session = new WebLocalSession({
    assetBaseUrl: './assets',
    enableWasmWorker: true,
    autoRunLoop: false,
  });

  readonly relayPool = new RelayPool();
  readonly turnResolver = new TurnCredentialResolver();
  readonly localEngine = new LocalEngineClient({
    clientKind:
      typeof window !== 'undefined' && window.simmasterDesktop?.isElectron
        ? 'electron'
        : 'browser',
  });
  readonly multiplayer = new UnifiedMultiplayerManager({
    identityService,
    relayPool: this.relayPool,
    turnResolver: this.turnResolver,
    localEngineClient: this.localEngine,
  });

  private initialized = false;
  private customPackages = new Map<string, LoadedRobotZipPackage>();
  private progressListeners = new Set<LoadProgressListener>();
  private activeAbortController: AbortController | null = null;
  private lastLoadProgress: AssetLoadProgress | null = null;
  private testSlowdownEnabled = false;

  subscribeLoadProgress(listener: LoadProgressListener): () => void {
    this.progressListeners.add(listener);
    listener(this.lastLoadProgress);
    return () => {
      this.progressListeners.delete(listener);
    };
  }

  private emitLoadProgress(progress: AssetLoadProgress | null): void {
    this.lastLoadProgress = progress;
    for (const l of this.progressListeners) {
      l(progress);
    }
  }

  cancelActiveAssetLoad(): void {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }
    assetManager.cancelActiveLoad();
    this.emitLoadProgress(null);
  }

  isTestSlowdownEnabled(): boolean {
    return this.testSlowdownEnabled;
  }

  setTestSlowdownEnabled(enabled: boolean): void {
    this.testSlowdownEnabled = enabled;
  }

  /**
   * Resolves an asset relative path (`arenas/...`, `robots/...`) to a cached Blob URL,
   * custom imported zip Blob URL, or standalone `./assets/...` URL.
   */
  async resolveAssetUrl(relPath: string): Promise<string> {
    const clean = relPath.replace(/^\.?\/*assets\//i, '').replace(/^\/+/, '');

    for (const [profileId, pkg] of this.customPackages.entries()) {
      const prefix = `robots/${profileId}/`;
      if (clean.startsWith(prefix)) {
        const sub = clean.slice(prefix.length);
        if (sub === 'model/robot.glb' && pkg.visualBlobUrl) return pkg.visualBlobUrl;
        if (sub === 'model/materials.json' && pkg.materialsBlobUrl) return pkg.materialsBlobUrl;
        if (sub === 'physics/robot.xml' && pkg.physicsBlobUrl) return pkg.physicsBlobUrl;
      }
    }

    try {
      const url = await assetManager.getObjectUrl(clean);
      if (url) return url;
    } catch {
      // Fall back to direct URL if manifest hasn't cached this path yet
    }
    return `./assets/${clean}`;
  }

  async bootstrap(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;

    const store = useAppStore.getState();

    // 1. Offline Logger + global error hooks
    await offlineLogger.init().catch(() => {});
    offlineLogger.setLevel(store.logLevel);
    offlineLogger.updateEnvironment({
      appVersion: '0.13.0',
      userAgent: typeof navigator !== 'undefined' ? navigator.userAgent : 'unknown',
      platform:
        typeof window !== 'undefined' && window.simmasterDesktop?.isElectron
          ? `electron-${window.simmasterDesktop.platform ?? 'desktop'}`
          : typeof navigator !== 'undefined'
            ? navigator.platform
            : 'web',
      isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
      renderBackend: store.activeRenderBackendId,
      gpuName: 'Detecting...',
      sessionMode: 'web-local',
      webrtcPath: 'idle',
      cachedBundlesCount: 0,
    });
    offlineLogger.installGlobalErrorHooks();
    offlineLogger.info('BOOT', 'SimMaster-Web runtime starting');

    // Subscribe to AssetManager progress notifications
    assetManager.onProgress((p) => this.emitLoadProgress(p));

    // 2. Restore lazy identity ONLY if player previously created one (NEVER prompt on startup!)
    const existingId = identityService.getIdentity();
    if (existingId) {
      store.setIdentity(existingId);
    }

    // 3. Sync relays & TURN defaults into store
    store.setRelays(this.relayPool.getRelays());
    store.setTurnConfig(this.turnResolver.getConfig());

    // 4. Audio setup
    audioManager.installUnlockHooks();
    audioManager.setAssetManager(assetManager);
    audioManager.setBgmVolume(store.audioConfig.bgmVolume);
    audioManager.setSfxVolume(store.audioConfig.sfxVolume);
    audioManager.setMuted(!store.audioConfig.enabled);

    // 5. Electron desktop bridge detection & GPU adapter list
    const desktop = typeof window !== 'undefined' ? window.simmasterDesktop : undefined;
    if (desktop?.isElectron) {
      store.setCapabilities({
        ...DEFAULT_WEB_CAPABILITIES,
        ...store.capabilities,
        isElectronShell: true,
        hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
        isSecureContext: window.isSecureContext,
      });

      desktop
        .getGpuList?.()
        .then((gpuInfo) => {
          useAppStore.getState().setAvailableGpus(gpuInfo.adapters);
          if (gpuInfo.currentPreference || gpuInfo.selectedAdapterId) {
            useAppStore.getState().patchRenderQuality({
              gpuPreference: gpuInfo.currentPreference,
              selectedAdapterId: gpuInfo.selectedAdapterId,
            });
          }
        })
        .catch(() => {});

      desktop.onDeepLink?.((dl) => {
        offlineLogger.info('DESKTOP', `Deep link received: ${dl.url}`);
        if (dl.action === 'join' && dl.params.code) {
          useAppStore.getState().requestMultiplayerEntry();
          void this.handleJoinRoomByCode(dl.params.code);
        }
      });
    } else {
      store.setAvailableGpus([
        { id: 'pref:high-performance', name: '高性能 GPU（独显优先）', vendor: 'Browser', kind: 'discrete' },
        { id: 'pref:low-power', name: '节能 GPU（核显优先）', vendor: 'Browser', kind: 'integrated' },
      ]);
    }

    // 6. Subscribe to LocalEngineClient & Multiplayer state changes
    this.localEngine.subscribe((snap) => {
      const s = useAppStore.getState();
      if (snap.status === 'connected') {
        const mergedCaps: EngineCapabilities = {
          ...snap.capabilities,
          isElectronShell: Boolean(desktop?.isElectron) || snap.capabilities.isElectronShell,
          hasWebGpu: typeof navigator !== 'undefined' && 'gpu' in navigator,
          isSecureContext: typeof window !== 'undefined' ? window.isSecureContext : true,
        };
        s.applyEngineWelcome({
          protocolVersion: 1,
          engineVersion: snap.engineVersion ?? '0.13.0',
          enginePid: snap.enginePid ?? 0,
          osPlatform: snap.osPlatform ?? 'windows',
          capabilities: mergedCaps,
          lease: snap.lease,
          gpus: snap.gpus.length > 0 ? snap.gpus : s.availableGpus,
          lanWebServer: snap.lanWebServer ?? { enabled: false, port: 18088, urls: [], connectedClients: 0 },
          simRender: snap.simRender ?? {
            available: false,
            running: false,
            shmName: '',
            width: 0,
            height: 0,
            backendName: 'SimRender',
            activeGpu: '',
          },
          sensors: snap.sensors ?? s.sensorsStatus,
          mcuBoards: snap.mcuBoards,
        });
        offlineLogger.updateEnvironment({ sessionMode: 'local-engine' });
      } else if (snap.status === 'disconnected' && s.capabilities.localEngineConnected) {
        s.clearLocalEngineConnection();
        offlineLogger.updateEnvironment({ sessionMode: 'web-local' });
      }
    });

    this.localEngine.onStatePush((push) => {
      const s = useAppStore.getState();
      if (push.mcuBoards) s.setMcuBoards(push.mcuBoards);
      if (push.sensors) s.setSensorsStatus(push.sensors);
      if (push.lanWebServer) s.setLanWebServerStatus(push.lanWebServer);
      if (push.simRender) {
        s.setSimRenderStatus(push.simRender);
        if (push.simRender.running && push.simRender.shmName && desktop?.isElectron) {
          const w = push.simRender.width || 1280;
          const h = push.simRender.height || 720;
          const slotBytes = (w * 4 * h + 63) & ~63;
          void desktop.openSimRenderShm?.(push.simRender.shmName, w, h, slotBytes);
        }
      }
    });

    this.multiplayer.subscribe((mpSnap) => {
      const s = useAppStore.getState();
      s.setRooms(mpSnap.directory);
      s.setRoomMembers(mpSnap.members);
      s.setLobbyRules(mpSnap.rules);
      if (mpSnap.roomId && mpSnap.status !== 'idle') {
        s.setCurrentRoom({
          roomId: mpSnap.roomId,
          roomCode: mpSnap.roomCode ?? '000000',
          roomName: mpSnap.roomName,
          hostName: mpSnap.members.find((m) => m.isOwner)?.displayName ?? 'Host',
          arenaId: mpSnap.arenaId,
          venueId: mpSnap.venueId,
          format: mpSnap.format,
          memberCount: mpSnap.members.length,
          maxMembers: mpSnap.format === '7V7' ? 14 : mpSnap.format === '3V3' ? 6 : 2,
          hasPassword: false,
          allowDirectControl: mpSnap.rules.allowDirectControl,
          source: mpSnap.transportKind === 'lan-ws' ? 'lan-ws' : 'webrtc-public',
          lastSeenMs: Date.now(),
        });
      } else if (mpSnap.status === 'idle') {
        s.setCurrentRoom(null);
      }
      offlineLogger.updateEnvironment({ webrtcPath: mpSnap.localConnectionPath });
    });

    // 7. Wire complete AppCommandBus
    this.registerCommands();

    // 8. Stage 0 Core Launch Animation & Cache Validation
    try {
      await assetManager.loadStage0Core({ blocking: true });
      const cacheSummary = await assetManager.getCacheSummary();
      useAppStore.getState().setAssetCacheSummary(cacheSummary);
      offlineLogger.updateEnvironment({
        cachedBundlesCount: cacheSummary.bundles.filter((b) => b.isComplete).length,
      });
      offlineLogger.info('ASSETS', `Stage 0 core loaded (${cacheSummary.totalCachedFiles} cached files)`);
    } catch (err) {
      offlineLogger.warn('ASSETS', `Stage 0 load fallback: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      this.emitLoadProgress(null);
    }

    // 9. Refresh log stats & background probe local engine (never blocks pure web play!)
    void this.refreshLogStats();
    void this.localEngine.probeAndConnect().catch(() => {});

    // 10. Expose read-only diagnostic hook for automated E2E verification
    if (typeof window !== 'undefined') {
      window.__SIMMASTER_DIAG__ = {
        getState: () => {
          const s = useAppStore.getState();
          return {
            screen: s.screen,
            arenaId: s.arenaId,
            selectedProfileId: s.selectedProfileId,
            activeRenderBackendId: s.activeRenderBackendId,
            renderStats: s.renderStats,
            perfStats: s.perfStats,
            capabilities: s.capabilities,
            identity: s.identity
              ? { publicPlayerId: s.identity.publicPlayerId, displayName: s.identity.displayName }
              : null,
            previewAimbotCamera: s.renderQuality.previewAimbotCamera,
            openOverlays: s.openOverlays,
            matchStage: s.matchSnapshot?.stage ?? null,
            localRobotHp: s.matchSnapshot?.robots.find((r) => r.robotId === s.selectedRobotId)?.hp ?? null,
          };
        },
        enterArena: async (arenaId: string, profileId = 'wheel_leg', robotId = 3) => {
          await this.handleStartSolo({
            arenaId: arenaId as ArenaId,
            venueId: arenaId === 'rmuc2027_7v7' ? 'default_studio' : 'none',
            profileId,
            robotId,
            team: robotId >= 100 ? 'blue' : 'red',
            controlSource: 'direct',
          });
        },
        openOverlay: (id: string) => {
          useAppStore.getState().openOverlay(id as never);
        },
        closeOverlay: (id: string) => {
          useAppStore.getState().closeOverlay(id as never);
        },
        setScreen: (screen: string) => {
          useAppStore.getState().setScreen(screen as never);
        },
        toggleAimbotPreview: (enabled?: boolean) => {
          const cur = useAppStore.getState().renderQuality.previewAimbotCamera;
          useAppStore.getState().patchRenderQuality({
            previewAimbotCamera: enabled !== undefined ? enabled : !cur,
          });
        },
        switchRenderBackend: async (id: string) => {
          await this.handleSwitchRenderBackend(id as RenderBackendId);
        },
        exportLogsPreview: async () => {
          const engineLogs = this.localEngine.isConnected()
            ? await this.localEngine.requestLogsBundle().catch(() => undefined)
            : undefined;
          const res = await offlineLogger.exportDiagnosticBundle(engineLogs, { autoDownload: false });
          return { sizeBytes: res.zipBytes.byteLength, files: res.includedFiles };
        },
        getAssetCacheSummary: () => assetManager.getCacheSummary(),
        triggerTestSlowdown: (enabled: boolean) => {
          this.setTestSlowdownEnabled(enabled);
        },
        verifyIdentityRoundTrip: async (name: string) => {
          const created = await identityService.createIdentity(name);
          const imported = await identityService.importIdentityCode(created.identityCode);
          useAppStore.getState().setIdentity(imported);
          return {
            publicPlayerId: created.publicPlayerId,
            importedId: imported.publicPlayerId,
            matched: created.publicPlayerId === imported.publicPlayerId,
          };
        },
      };
    }
  }

  private async refreshLogStats(): Promise<void> {
    try {
      const stats = await offlineLogger.getStats();
      useAppStore.getState().setLogStats(stats);
    } catch {
      // ignore
    }
  }

  private registerCommands(): void {
    const store = useAppStore.getState();
    store.registerCommands({
      wakeupLocalEngine: async () => {
        offlineLogger.info('ENGINE', 'Attempting local engine probe / simmaster:// wakeup');
        const welcome = await this.localEngine.probeAndConnect();
        if (welcome) {
          useAppStore.getState().pushToast('success', `已连接本地引擎 SimMaster.Engine v${welcome.engineVersion}`);
          return;
        }
        this.localEngine.launchDesktopEngine(window.location.href);
        useAppStore
          .getState()
          .pushToast('info', '已发送 simmaster:// 唤醒请求；若尚未安装桌面版，可运行本地桌面离线包。');
      },

      openDesktopDownload: () => {
        useAppStore
          .getState()
          .pushToast('info', '本地桌面离线包路径：dist-preview/desktop-win-x64/SimMaster.exe（含便携 Renode）');
      },

      requestControlTakeover: async () => {
        try {
          await this.localEngine.requestTakeover('User requested seamless takeover');
          useAppStore.getState().pushToast('success', '已无缝接管本地引擎操作权（单片机/WSL/联机不断开）');
        } catch (err) {
          useAppStore
            .getState()
            .pushToast('error', `接管失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      },

      switchRenderBackend: (backendId) => this.handleSwitchRenderBackend(backendId),

      applyRenderQuality: (quality) => {
        this.session.setRenderQuality(quality);
        const desktop = window.simmasterDesktop;
        if (desktop?.isElectron && quality.gpuPreference !== 'auto') {
          offlineLogger.info('GPU', `GPU preference updated to ${quality.gpuPreference}`);
        }
      },

      startSoloSession: (params) => this.handleStartSolo(params),

      leaveToMenu: async () => {
        useAppStore.getState().setScreen('menu');
        audioManager.stopBgm();
      },

      importRobotZip: async (file) => {
        try {
          const result = await loadRobotZipPackage(file);
          if (!result.valid || !result.package) {
            const firstErr = result.errors[0]?.message ?? '无效的战车压缩包结构';
            useAppStore.getState().pushToast('error', `战车包校验失败: ${firstErr}`);
            offlineLogger.error('ROBOT', `Robot zip validation failed: ${firstErr}`);
            return;
          }
          const pkg = result.package;
          this.customPackages.set(pkg.profileId, pkg);
          this.session.registerCustomRobotPackage(pkg);
          const entry: RobotCatalogEntry = {
            profileId: pkg.profileId,
            displayNameKey: pkg.manifest.displayNameKey || pkg.profileId,
            displayNameOverride: `${pkg.profileId} (自定义导入)`,
            chassisSummaryKey: pkg.manifest.chassisSummaryKey || 'Custom Robot Package',
            chassisSummaryOverride: `Custom ZIP · ${pkg.manifest.capabilitySlots.join(', ')}`,
            roles: pkg.manifest.roles,
            capabilitySlots: pkg.manifest.capabilitySlots,
            canStrafe: Boolean(pkg.manifest.kinematics?.canStrafe),
            canJump: Boolean(pkg.manifest.kinematics?.canJump),
            isCustomImported: true,
            boardCount: pkg.ecuJson ? 2 : 1,
          };
          useAppStore.getState().registerCustomRobot(entry);
          useAppStore.getState().setSelectedProfileId(pkg.profileId);
          useAppStore.getState().pushToast('success', `已导入战车包：${pkg.profileId}`);
          offlineLogger.info('ROBOT', `Imported custom robot package: ${pkg.profileId}`);
          return entry;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          useAppStore.getState().pushToast('error', `战车包校验失败: ${msg}`);
          offlineLogger.error('ROBOT', `Robot zip import failed: ${msg}`);
        }
      },

      // Multiplayer
      refreshRooms: async () => {
        await this.multiplayer.startLobbyDiscovery();
      },

      createRoom: async (params) => {
        try {
          const snap = await this.multiplayer.hostRoom({
            roomName: params.roomName,
            arenaId: params.arenaId,
            venueId: params.venueId,
            format: formatForArena(params.arenaId),
            password: params.password,
            rules: params.rules,
          });
          useAppStore.getState().setArenaId(params.arenaId);
          useAppStore.getState().setVenueId(params.venueId);
          useAppStore.getState().setScreen('room');
          useAppStore.getState().pushToast('success', `已创建房间 [${snap.roomCode}] ${snap.roomName}`);
        } catch (err) {
          useAppStore
            .getState()
            .pushToast('error', `创建房间失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      },

      joinRoom: async (entry, password) => {
        try {
          const snap = await this.multiplayer.joinDirectoryRoom(entry, { password });
          useAppStore.getState().setArenaId(snap.arenaId);
          useAppStore.getState().setVenueId(snap.venueId);
          useAppStore.getState().setScreen('room');
          if (!snap.seatEligibility.canJoinCombatSeat && snap.seatEligibility.guidanceMessage) {
            useAppStore.getState().pushToast('warning', snap.seatEligibility.guidanceMessage);
          }
        } catch (err) {
          useAppStore
            .getState()
            .pushToast('error', `加入房间失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      },

      joinRoomByCode: (roomCode, password) => this.handleJoinRoomByCode(roomCode, password),

      importRoomShareCode: (shareCode) => this.handleJoinRoomByCode(shareCode),

      copyRoomShareCode: async () => {
        const mp = this.multiplayer.getSnapshot();
        const code = mp.shareCode ?? mp.roomCode ?? '';
        if (code && navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(code).catch(() => {});
        }
        return code;
      },

      leaveRoom: async () => {
        await this.multiplayer.leaveRoom();
        useAppStore.getState().setCurrentRoom(null);
        useAppStore.getState().setScreen('lobby');
      },

      updateLobbyRules: async (rules) => {
        const elig = this.multiplayer.applyLobbyRules(rules);
        if (!elig.canJoinCombatSeat && elig.guidanceMessage) {
          useAppStore.getState().pushToast('warning', elig.guidanceMessage);
        }
      },

      startMatch: async () => {
        const s = useAppStore.getState();
        await this.handleStartSolo({
          arenaId: s.arenaId,
          venueId: s.venueId,
          profileId: s.selectedProfileId,
          robotId: s.selectedRobotId || 3,
          team: s.selectedTeam,
          controlSource: s.controlSource,
        });
      },

      probeRelay: async (relayId, url) => {
        const existing = useAppStore.getState().relays.find((r) => r.id === relayId);
        const res = await probeRelay(
          existing ?? { id: relayId, kind: url.includes('mqtt') ? 'mqtt' : 'nostr', url, enabled: true, latencyMs: null, status: 'checking' }
        );
        useAppStore.getState().updateRelayProbe(relayId, res.status, res.latencyMs);
        return { ok: res.status === 'online', latencyMs: res.latencyMs };
      },

      saveRelays: (relays) => {
        saveRelayPool(relays);
      },

      saveTurnConfig: (cfg) => {
        this.turnResolver.setConfig(cfg);
      },

      toggleLanWebServer: async (enabled) => {
        try {
          const status = await this.localEngine.toggleLanWebServer(enabled);
          useAppStore.getState().setLanWebServerStatus(status);
          useAppStore
            .getState()
            .pushToast('success', enabled ? `局域网网页共享已开启（端口 ${status.port}）` : '局域网网页共享已关闭');
        } catch (err) {
          useAppStore
            .getState()
            .pushToast('error', `局域网服务切换失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      },

      // Identity (lazy)
      createIdentity: async (displayName) => {
        const rec = await identityService.createIdentity(displayName);
        useAppStore.getState().setIdentity(rec);
        offlineLogger.info('IDENTITY', `Created identity ${rec.publicPlayerId} (${rec.algorithm})`);
        return rec;
      },

      importIdentity: async (identityCode, displayNameOverride) => {
        const rec = await identityService.importIdentityCode(identityCode, displayNameOverride);
        useAppStore.getState().setIdentity(rec);
        offlineLogger.info('IDENTITY', `Imported identity ${rec.publicPlayerId}`);
        return rec;
      },

      renameIdentity: async (displayName) => {
        const current = identityService.getIdentity();
        if (!current) return;
        const rec = await identityService.importIdentityCode(current.identityCode, displayName);
        useAppStore.getState().setIdentity(rec);
        return rec;
      },

      // MCU & Sensors
      toggleMcuGdb: async (boardId, enabled) => {
        await this.localEngine.sendRequest('mcu.openOcdToggle', { boardId, enabled }).catch(() => {});
      },

      restartMcuBoard: async (boardId) => {
        await this.localEngine.sendRequest('mcu.resetBoard', { boardId }).catch(() => {});
      },

      updateSensorsConfig: async (patch) => {
        if (this.localEngine.isConnected()) {
          await this.localEngine.sendRequest('sensors.configure', patch).catch(() => {});
        }
      },

      updateRobotParams: async (patch) => {
        this.session.setRobotParameters({
          projectileMuzzleSpeedMps: patch.muzzleSpeedMps,
        });
      },

      onVt13Input: (vt) => {
        if (this.localEngine.isConnected()) {
          void this.localEngine.sendRequest('mcu.vt13', vt).catch(() => {});
        }
      },

      // Cache, Logs, Audio
      refreshAssetManifest: async () => {
        await assetManager.loadManifest(true);
        const summary = await assetManager.getCacheSummary();
        useAppStore.getState().setAssetCacheSummary(summary);
        useAppStore.getState().pushToast('success', '已刷新资产清单哈希');
      },

      clearAssetCache: async () => {
        await assetManager.clearCache();
        const summary = await assetManager.getCacheSummary();
        useAppStore.getState().setAssetCacheSummary(summary);
        useAppStore.getState().pushToast('info', '已清空本地资产缓存');
      },

      setLogLevel: (level) => {
        offlineLogger.setLevel(level);
        void this.refreshLogStats();
      },

      exportDiagnosticLogsZip: async () => {
        try {
          const engineLogs = this.localEngine.isConnected()
            ? await this.localEngine.requestLogsBundle().catch(() => undefined)
            : undefined;
          const res = await offlineLogger.exportDiagnosticBundle(engineLogs, { autoDownload: true });
          await this.refreshLogStats();
          useAppStore
            .getState()
            .pushToast(
              'success',
              `已导出诊断包 ${res.fileName}（含 ${res.includedFiles.join(', ')}）`
            );
        } catch (err) {
          useAppStore
            .getState()
            .pushToast('error', `日志导出失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      },

      syncAudioConfig: (cfg) => {
        audioManager.setBgmVolume(cfg.bgmVolume);
        audioManager.setSfxVolume(cfg.sfxVolume);
        audioManager.setMuted(!cfg.enabled);
      },
    });
  }

  private async handleJoinRoomByCode(roomCode: string, password?: string): Promise<void> {
    try {
      const snap = await this.multiplayer.joinRoomByCode(roomCode, { password });
      useAppStore.getState().setArenaId(snap.arenaId);
      useAppStore.getState().setVenueId(snap.venueId);
      useAppStore.getState().setScreen('room');
    } catch (err) {
      useAppStore
        .getState()
        .pushToast('error', `加入房间失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private async handleSwitchRenderBackend(backendId: RenderBackendId): Promise<void> {
    const store = useAppStore.getState();
    if (backendId === 'simrender-shm') {
      if (!store.capabilities.canUseNativeSimRender) {
        store.pushToast('warning', 'SimRender 本地热切需要桌面端并连接本地引擎');
        return;
      }
      try {
        const res = await this.localEngine.configureSimRender({
          enabled: true,
          width: Math.max(640, window.innerWidth),
          height: Math.max(360, window.innerHeight),
          adapterId: store.renderQuality.selectedAdapterId,
          quality: store.renderQuality,
        });
        store.setSimRenderStatus(res);
        if (res.shmName && window.simmasterDesktop?.isElectron) {
          const slotBytes = (res.width * 4 * res.height + 63) & ~63;
          await window.simmasterDesktop.openSimRenderShm?.(res.shmName, res.width, res.height, slotBytes);
        }
      } catch (err) {
        store.pushToast('error', `SimRender 启动失败: ${err instanceof Error ? err.message : String(err)}`);
        return;
      }
    } else if (store.activeRenderBackendId === 'simrender-shm') {
      if (window.simmasterDesktop?.isElectron) {
        await window.simmasterDesktop.closeSimRenderShm?.().catch(() => {});
      }
      if (this.localEngine.isConnected()) {
        await this.localEngine
          .configureSimRender({ enabled: false, width: 1280, height: 720 })
          .catch(() => {});
      }
    }

    const resolved = defaultRenderBackendRegistry.selectBestBackend(backendId, store.capabilities);
    store.setActiveRenderBackendId(resolved);
    offlineLogger.info('RENDER', `Render backend switched -> ${resolved}`);
  }

  async handleStartSolo(params: {
    arenaId: ArenaId;
    venueId: VenueId;
    profileId: string;
    robotId: number;
    team: 'red' | 'blue' | 'spectator';
    controlSource: 'direct' | 'mcu';
  }): Promise<void> {
    const store = useAppStore.getState();
    store.setArenaId(params.arenaId);
    store.setVenueId(params.venueId);
    store.setSelectedProfileId(params.profileId);
    store.setSelectedRobotId(params.robotId);
    store.setSelectedTeam(params.team);
    store.setControlSource(params.controlSource);

    const isMidMatchSwitch = store.screen === 'arena';
    const abortCtrl = new AbortController();
    this.activeAbortController = abortCtrl;

    try {
      const arenaBundle = arenaIdToBundle(params.arenaId);
      await assetManager.loadBundleWithDeps(arenaBundle, {
        blocking: !isMidMatchSwitch,
        signal: abortCtrl.signal,
      });

      const robotBundle = profileIdToBundle(params.profileId);
      if (robotBundle) {
        await assetManager.loadBundleWithDeps(robotBundle, {
          blocking: !isMidMatchSwitch,
          signal: abortCtrl.signal,
        });
      }

      const cacheSummary = await assetManager.getCacheSummary();
      useAppStore.getState().setAssetCacheSummary(cacheSummary);

      await this.session.startArena(params.arenaId, params.venueId, params.profileId, params.robotId);
      this.session.setRenderQuality(useAppStore.getState().renderQuality);
      useAppStore.getState().setMatchSnapshot(this.session.getLatestMatchSnapshot());
      useAppStore.getState().setPerfStats(this.session.getPerformanceStats());
      useAppStore.getState().setScreen('arena');

      offlineLogger.info(
        'ARENA',
        `Entered arena=${params.arenaId} venue=${params.venueId} robot=${params.profileId}#${params.robotId}`
      );

      // Stage 3 silent background audio prefetch once in arena
      void assetManager.prefetchStage3Audio();
      void audioManager.playBgm(params.arenaId === 'lab_flat' ? 'robot_heart' : 'match_loop');
    } catch (err) {
      if ((err as Error)?.name === 'AbortError') {
        offlineLogger.info('ASSETS', 'Arena switch cancelled by user');
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        offlineLogger.error('ARENA', `Failed to enter arena: ${msg}`);
        useAppStore.getState().pushToast('error', `进入赛场失败: ${msg}`);
      }
    } finally {
      this.activeAbortController = null;
      this.emitLoadProgress(null);
    }
  }
}

export const simMasterRuntime = new SimMasterRuntime();
