import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  Camera,
  Eye,
  Gamepad2,
  Home,
  Radio,
  Settings,
  Sliders,
} from 'lucide-react';
import type {
  ArenaId,
  CameraMode,
  IRenderBackend,
  PlayerActionKind,
} from '@/contracts';
import { InputAdapter, isTouchEnvironment, type MouseButtonState } from '@/input';
import { audioManager } from '@/audio';
import { offlineLogger } from '@/logging';
import {
  createRenderBackend,
  packSmicFrame,
  ThreeJsRenderBackend,
} from '@/render';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { useAppStore } from '@/store';
import {
  ArenaHudRoot,
  type HitMarkerState,
  type HudNoticeEntry,
  type MinimapPing,
  type MinimapRobotPose,
  type SupplyModalMode,
} from '@/ui/hud';
import { MobileTouchControls } from '@/ui/mobile';

function formatClock24h(date: Date): string {
  return date.toTimeString().slice(0, 8);
}

export function ArenaViewport() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const backendRef = useRef<IRenderBackend | null>(null);
  const inputRef = useRef<InputAdapter | null>(null);
  const cameraModeRef = useRef<CameraMode>(1);

  const arenaId = useAppStore((s) => s.arenaId);
  const venueId = useAppStore((s) => s.venueId);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const activeRenderBackendId = useAppStore((s) => s.activeRenderBackendId);
  const renderQuality = useAppStore((s) => s.renderQuality);
  const renderStats = useAppStore((s) => s.renderStats);
  const perfStats = useAppStore((s) => s.perfStats);
  const matchSnapshot = useAppStore((s) => s.matchSnapshot);
  const lobbyRules = useAppStore((s) => s.lobbyRules);
  const keyBindings = useAppStore((s) => s.keyBindings);
  const capabilities = useAppStore((s) => s.capabilities);
  const lease = useAppStore((s) => s.lease);
  const sensorsStatus = useAppStore((s) => s.sensorsStatus);
  const openOverlays = useAppStore((s) => s.openOverlays);

  const [cameraMode, setCameraMode] = useState<CameraMode>(1);
  const [mouseInput, setMouseInput] = useState<MouseButtonState>({ left: false, middle: false, right: false });
  const [runeHoldProgress, setRuneHoldProgress] = useState(0);
  const [supplyModal, setSupplyModal] = useState<SupplyModalMode>('none');
  const [minimapRobots, setMinimapRobots] = useState<MinimapRobotPose[]>([]);
  const [observerPose, setObserverPose] = useState<{ x: number; y: number; yawRad: number }>({ x: 0, y: 0, yawRad: 0 });
  const [minimapPings, setMinimapPings] = useState<MinimapPing[]>([]);
  const [hitMarker, setHitMarker] = useState<HitMarkerState | null>(null);
  const [notices, setNotices] = useState<HudNoticeEntry[]>([
    { id: 1, timestamp24h: formatClock24h(new Date()), message: 'SimMaster 2027 实时仿真就绪 · 点击画面或拖拽控制视角', tone: 'info' },
  ]);
  const [showTouchControls, setShowTouchControls] = useState<boolean>(() => isTouchEnvironment());
  const [activeKeys, setActiveKeys] = useState<Record<string, boolean>>({});

  const pushNotice = useCallback((message: string, tone: HudNoticeEntry['tone'] = 'info') => {
    setNotices((prev) => [
      ...prev.slice(-11),
      { id: Date.now() + Math.random(), timestamp24h: formatClock24h(new Date()), message, tone },
    ]);
  }, []);

  const handlePlayerAction = useCallback(
    (action: PlayerActionKind, amount?: number) => {
      simMasterRuntime.session.sendPlayerAction(action, amount);
      audioManager.playSfx('ui-confirm');
      if (action === 'upright-robot') pushNotice('已执行一键扶正', 'success');
      if (action === 'trigger-power-rune') pushNotice('已触发能量机关激活', 'success');
      if (action === 'buy-ammo') pushNotice(`请求补给弹丸 +${amount ?? 50}`, 'info');
      if (action === 'buy-hp') pushNotice('请求远程恢复 60% 血量（6s 送达）', 'info');
      if (action === 'buy-respawn' || action === 'confirm-respawn') pushNotice('已确认复活指令', 'info');
    },
    [pushNotice]
  );

  // Initialize InputAdapter once
  const inputAdapter = useMemo(() => {
    const adapter = new InputAdapter({
      keyBindings,
      initialCameraMode: 1,
      callbacks: {
        onCameraModeChange: (mode) => {
          cameraModeRef.current = mode;
          setCameraMode(mode);
          pushNotice(`视角已切换至模式 ${mode}`, 'info');
        },
        onAction: (action) => handlePlayerAction(action),
        onOpenSettings: () => useAppStore.getState().toggleOverlay('settings'),
        onOpenOscilloscope: () => useAppStore.getState().toggleOverlay('oscilloscope'),
        onOpenVt13: () => useAppStore.getState().toggleOverlay('vt13'),
        onToggleFullscreen: () => {
          if (window.simmasterDesktop?.isElectron) {
            void window.simmasterDesktop.toggleFullscreen?.();
          } else if (document.fullscreenElement) {
            void document.exitFullscreen().catch(() => {});
          } else {
            void document.documentElement.requestFullscreen?.().catch(() => {});
          }
        },
        onMouseButtonsChange: (btns) => setMouseInput(btns),
        onRuneHoldProgress: (p) => {
          setRuneHoldProgress(p);
          simMasterRuntime.session.setPowerRuneKeyHeld(p > 0.01);
        },
      },
    });
    inputRef.current = adapter;
    return adapter;
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Sync key bindings and overlay suspension
  useEffect(() => {
    inputAdapter.setKeyBindings(keyBindings);
  }, [inputAdapter, keyBindings]);

  const anyModalOpen =
    openOverlays.settings ||
    openOverlays.identityModal ||
    openOverlays.touchEditor ||
    supplyModal !== 'none';

  useEffect(() => {
    inputAdapter.setSuspended(anyModalOpen);
  }, [inputAdapter, anyModalOpen]);

  // Quick keyboard shortcuts for O/H/F1 supply modals & active keycap highlight
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLElement && ['INPUT', 'TEXTAREA', 'SELECT'].includes(e.target.tagName)) return;
      setActiveKeys((prev) => (prev[e.code] ? prev : { ...prev, [e.code]: true }));
      if (!anyModalOpen) {
        if (e.code === keyBindings.quickBuyAmmo) {
          e.preventDefault();
          setSupplyModal((m) => (m === 'ammo' ? 'none' : 'ammo'));
        } else if (e.code === keyBindings.quickBuyHp) {
          e.preventDefault();
          setSupplyModal((m) => (m === 'hp' ? 'none' : 'hp'));
        } else if (e.code === keyBindings.quickRespawn) {
          e.preventDefault();
          setSupplyModal((m) => (m === 'respawn' ? 'none' : 'respawn'));
        }
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      setActiveKeys((prev) => {
        if (!prev[e.code]) return prev;
        const next = { ...prev };
        delete next[e.code];
        return next;
      });
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [anyModalOpen, keyBindings.quickBuyAmmo, keyBindings.quickBuyHp, keyBindings.quickRespawn]);

  // Attach InputAdapter to canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    inputAdapter.attach(canvas);
    return () => inputAdapter.detach();
  }, [inputAdapter]);

  // Armor hit audio & HUD feedback
  useEffect(() => {
    simMasterRuntime.session.onArmorHit = (hit) => {
      if (hit.shooterId === selectedRobotId) {
        setHitMarker({ timestampMs: performance.now(), isKill: false });
        audioManager.playSfx('hitmarker');
      }
    };
    return () => {
      simMasterRuntime.session.onArmorHit = undefined;
    };
  }, [selectedRobotId]);

  // Pluggable IRenderBackend lifecycle (supports hot-switching Three.js WebGPU/WebGL2 <-> SimRender SHM)
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;

    let disposed = false;
    let unsubIndustrial: (() => void) | null = null;
    let rafId = 0;

    const bootBackend = async () => {
      const backend = createRenderBackend(activeRenderBackendId, {
        assetBaseUrl: './assets',
        assetUrlResolver: (rel) => simMasterRuntime.resolveAssetUrl(rel),
      });
      backendRef.current = backend;

      try {
        await backend.init(canvas, useAppStore.getState().renderQuality);
        if (disposed) {
          backend.dispose();
          return;
        }
        const rect = canvas.getBoundingClientRect();
        backend.resize(Math.max(1, rect.width), Math.max(1, rect.height), window.devicePixelRatio || 1);
        await backend.loadArena(arenaId, venueId);
        await backend.ensureRobotModel(selectedProfileId);

        const initialStats = backend.getStats();
        useAppStore.getState().setRenderStats(initialStats);
        offlineLogger.updateEnvironment({
          renderBackend: initialStats.backendBadge,
          gpuName: initialStats.gpuName,
        });
        offlineLogger.info('RENDER', `Initialized ${initialStats.backendBadge} (${initialStats.gpuName})`);

        // Wire Three.js secondary industrial camera compressed stream -> LocalEngine SMIC bridge
        const camSrc = backend.getIndustrialCameraSource();
        if (camSrc) {
          unsubIndustrial = camSrc.subscribe((pkt) => {
            if (simMasterRuntime.localEngine.isConnected()) {
              const smicBytes = packSmicFrame(pkt);
              simMasterRuntime.localEngine.sendSmicFrame(smicBytes);
            }
          });
        }
      } catch (err) {
        offlineLogger.error('RENDER', `Backend init error: ${err instanceof Error ? err.message : String(err)}`);
        useAppStore
          .getState()
          .pushToast('error', `渲染后端初始化失败，正在回退: ${err instanceof Error ? err.message : String(err)}`);
        if (activeRenderBackendId !== 'three-webgl2' && !disposed) {
          useAppStore.getState().setActiveRenderBackendId('three-webgl2');
        }
        return;
      }

      // Main 60-120 FPS render & simulation loop
      let lastTimeMs = performance.now();
      let lastUiSyncMs = 0;
      let inputSeq = 0;

      const loop = (nowMs: number) => {
        if (disposed) return;
        const dtSec = Math.min(0.05, Math.max(0.001, (nowMs - lastTimeMs) / 1000));
        lastTimeMs = nowMs;

        const input = inputAdapter.poll(dtSec, nowMs);
        simMasterRuntime.session.pushInput(input);
        simMasterRuntime.session.stepFrame(
          dtSec,
          simMasterRuntime.isTestSlowdownEnabled() ? { measuredStepMs: 55 } : undefined
        );

        // Forward control input to local engine if connected & holding lease
        if (
          simMasterRuntime.localEngine.isConnected() &&
          useAppStore.getState().lease.isSelfActiveController
        ) {
          inputSeq += 1;
          simMasterRuntime.localEngine.sendSimInput(input, inputSeq);
        }

        const frame = simMasterRuntime.session.getLatestRenderFrame();
        frame.quality = useAppStore.getState().renderQuality;
        backend.render(frame);

        // Throttled 25 Hz HUD + Oscilloscope + RenderStats update
        if (nowMs - lastUiSyncMs >= 40) {
          lastUiSyncMs = nowMs;
          const snap = simMasterRuntime.session.getLatestMatchSnapshot();
          const perf = simMasterRuntime.session.getPerformanceStats();
          const rStats = backend.getStats();

          const st = useAppStore.getState();
          st.setMatchSnapshot(snap);
          st.setPerfStats(perf);
          st.setRenderStats(rStats);

          const poses: MinimapRobotPose[] = frame.robots.map((r) => ({
            robotId: r.robotId,
            team: r.team,
            x: r.position.x,
            y: r.position.y,
            yawRad: r.gimbalYawRad,
            gimbalYawRad: r.gimbalYawRad,
            isAlive: r.isAlive,
            isLocalPlayer: r.isLocalPlayer,
          }));
          setMinimapRobots(poses);

          const selfPose = poses.find((p) => p.robotId === selectedRobotId) ?? poses[0];
          if (selfPose) {
            setObserverPose({ x: selfPose.x, y: selfPose.y, yawRad: selfPose.yawRad });
          }

          // Feed live Oscilloscope telemetry
          const selfMatch = snap.robots.find((r) => r.robotId === selectedRobotId);
          if (selfMatch && st.openOverlays.oscilloscope) {
            st.pushOscilloscopeSample({
              timestampS: snap.elapsedSeconds || nowMs / 1000,
              values: {
                'power.chassis_w': selfMatch.chassisPowerWatts,
                'power.supercap_pct': selfMatch.superCapEnergyRatio * 100,
                'referee.heat': selfMatch.currentHeat,
                'referee.hp': selfMatch.hp,
                'motor.gimbal_yaw': (selfPose?.yawRad ?? 0) * (180 / Math.PI),
                'sim.local_scale': perf.localRobotTimeScale * 100,
              },
            });
          }
        }

        rafId = requestAnimationFrame(loop);
      };

      rafId = requestAnimationFrame(loop);
    };

    void bootBackend();

    const resizeObs = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry || !backendRef.current) return;
      const { width, height } = entry.contentRect;
      backendRef.current.resize(Math.max(1, width), Math.max(1, height), window.devicePixelRatio || 1);
    });
    resizeObs.observe(canvas);

    return () => {
      disposed = true;
      cancelAnimationFrame(rafId);
      resizeObs.disconnect();
      unsubIndustrial?.();
      backendRef.current?.dispose();
      backendRef.current = null;
    };
  }, [activeRenderBackendId, arenaId, venueId, selectedProfileId, selectedRobotId, inputAdapter]);

  // Live quality & aimbot preview updates without tearing down renderer
  useEffect(() => {
    simMasterRuntime.session.setRenderQuality(renderQuality);
    backendRef.current?.setQuality(renderQuality);
  }, [renderQuality]);

  // Configure secondary industrial camera streamer when Sensors bridge toggles
  useEffect(() => {
    const backend = backendRef.current;
    if (!(backend instanceof ThreeJsRenderBackend)) return;
    const src = backend.getIndustrialCameraSource();
    if (!src) return;
    src.configure({
      enabled: capabilities.localEngineConnected && sensorsStatus.enabled,
      width: sensorsStatus.cameraWidth || 640,
      height: sensorsStatus.cameraHeight || 480,
      targetFps: Math.min(60, sensorsStatus.cameraFps || 30),
      codec: 'mjpeg',
      jpegQuality: 0.78,
      exposureEv: renderQuality.aimbotImaging.exposureEv,
    });
  }, [
    capabilities.localEngineConnected,
    sensorsStatus.enabled,
    sensorsStatus.cameraWidth,
    sensorsStatus.cameraHeight,
    sensorsStatus.cameraFps,
    renderQuality.aimbotImaging.exposureEv,
  ]);

  const handleMinimapPing = useCallback(
    (worldX: number, worldY: number, _arenaId: ArenaId) => {
      setMinimapPings((prev) => [
        ...prev.slice(-4),
        {
          id: Date.now(),
          x: worldX,
          y: worldY,
          team: selectedTeam,
          label: '标记',
          createdAtMs: Date.now(),
          ttlMs: 5000,
        },
      ]);
      audioManager.playSfx('ui-click');
    },
    [selectedTeam]
  );

  const handleToggleAimbotPreview = useCallback(() => {
    const cur = useAppStore.getState().renderQuality.previewAimbotCamera;
    useAppStore.getState().patchRenderQuality({ previewAimbotCamera: !cur });
    pushNotice(!cur ? '已切换主视口至自瞄工业相机预览（海康低曝光）' : '已切回主视角画面', 'info');
  }, [pushNotice]);

  const snapshot = matchSnapshot ?? simMasterRuntime.session.getLatestMatchSnapshot();
  const autoAimSol = simMasterRuntime.session.getLastAutoAimSolution();

  const topLeftQuickDock = (
    <div className="pointer-events-auto flex items-center gap-1.5 bg-[#0b101a]/80 backdrop-blur-md border border-[#334964]/70 rounded px-2 py-1 text-xs">
      <button
        type="button"
        onClick={() => useAppStore.getState().commands.leaveToMenu?.()}
        className="flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800/80 text-slate-300 hover:text-white transition"
        title="返回主菜单"
      >
        <Home className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">主菜单</span>
      </button>
      <button
        type="button"
        onClick={() => useAppStore.getState().openOverlay('settings')}
        className="flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800/80 text-slate-300 hover:text-white transition"
        title="设置 (ESC)"
      >
        <Settings className="w-3.5 h-3.5" />
        <span className="hidden sm:inline">设置</span>
      </button>
      <button
        type="button"
        onClick={handleToggleAimbotPreview}
        className={`flex items-center gap-1 px-2 py-1 rounded transition ${
          renderQuality.previewAimbotCamera
            ? 'bg-amber-500/25 text-amber-300 border border-amber-400/50'
            : 'hover:bg-slate-800/80 text-slate-300 hover:text-white'
        }`}
        title="一键预览自瞄画面（海康视角）"
      >
        <Eye className="w-3.5 h-3.5" />
        <span className="hidden md:inline">自瞄预览</span>
      </button>
      <button
        type="button"
        onClick={() => useAppStore.getState().toggleOverlay('oscilloscope')}
        className="flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800/80 text-slate-300 hover:text-white transition"
        title="多通道示波器 (F9)"
      >
        <Activity className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={() => useAppStore.getState().toggleOverlay('vt13')}
        className="flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800/80 text-slate-300 hover:text-white transition"
        title="VT13 遥控器 (F10)"
      >
        <Radio className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={() => setShowTouchControls((v) => !v)}
        className={`flex items-center gap-1 px-2 py-1 rounded transition ${
          showTouchControls ? 'bg-sky-500/25 text-sky-300' : 'hover:bg-slate-800/80 text-slate-300'
        }`}
        title="显示/隐藏虚拟触控摇杆"
      >
        <Gamepad2 className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={() => useAppStore.getState().openOverlay('touchEditor')}
        className="flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800/80 text-slate-300 hover:text-white transition"
        title="手游触控键位布局编辑器"
      >
        <Sliders className="w-3.5 h-3.5" />
      </button>
      <button
        type="button"
        onClick={() => {
          const next = inputAdapter.cycleCameraMode();
          setCameraMode(next);
        }}
        className="flex items-center gap-1 px-2 py-1 rounded hover:bg-slate-800/80 text-sky-300 transition font-mono"
        title="切换视角 (1-5)"
      >
        <Camera className="w-3.5 h-3.5" />
        <span>C{cameraMode}</span>
      </button>
    </div>
  );

  return (
    <div className="relative w-full h-full bg-[#070B12] overflow-hidden select-none">
      {/* Pluggable 3D Render Canvas */}
      <canvas
        ref={canvasRef}
        className="block w-full h-full cursor-crosshair"
        onClick={() => {
          if (!anyModalOpen && !showTouchControls) {
            inputAdapter.requestPointerLock();
          }
        }}
      />

      {/* Official 2027 Arena HUD */}
      <ArenaHudRoot
        snapshot={snapshot}
        viewerTeam={selectedTeam}
        localRobotId={selectedRobotId}
        attachedRobotId={selectedRobotId}
        cameraMode={cameraMode}
        renderStats={renderStats}
        perf={perfStats}
        minimapVisibility={lobbyRules.minimapVisibility}
        minimapRobots={minimapRobots}
        observerPose={observerPose}
        minimapPings={minimapPings}
        showCrosshair={cameraMode === 1 || cameraMode === 2}
        previewAimbotCamera={renderQuality.previewAimbotCamera}
        aimbotExposureEv={renderQuality.aimbotImaging.exposureEv}
        autoAimLock={
          autoAimSol
            ? {
                locked: true,
                targetRobotId: autoAimSol.targetId,
              }
            : { locked: false }
        }
        hitMarker={hitMarker}
        activeKeys={activeKeys}
        mouseInput={mouseInput}
        notices={notices}
        powerRuneHoldProgress={runeHoldProgress}
        activeSupplyModal={supplyModal}
        isLocalController={lease.isSelfActiveController || !capabilities.localEngineConnected}
        onPlayerAction={handlePlayerAction}
        onMinimapPing={handleMinimapPing}
        onSupplyModalChange={setSupplyModal}
        onToggleAimbotPreview={handleToggleAimbotPreview}
        onRematch={() => {
          void simMasterRuntime.session.startArena(arenaId, venueId, selectedProfileId, selectedRobotId);
          pushNotice('已重新开始本局仿真', 'success');
        }}
        onReturnToLobby={() => useAppStore.getState().setScreen('menu')}
      />

      {/* Compact Left-Edge Quick Dock (clear of 2027 Red Base HP bar) */}
      <div className="fixed left-3 top-[128px] z-30">{topLeftQuickDock}</div>

      {/* Mobile Touch Virtual Joysticks & Action Buttons */}
      <MobileTouchControls
        inputAdapter={inputAdapter}
        visible={showTouchControls && !openOverlays.touchEditor}
        onOpenEditor={() => useAppStore.getState().openOverlay('touchEditor')}
      />
    </div>
  );
}
