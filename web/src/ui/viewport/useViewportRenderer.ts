import { useEffect, useRef, useState } from 'react';
import {
  ArenaViewportController, resolveIndustrialCameraConfigFromState, type ViewportVideoOrientation,
} from '@/app/ArenaViewportController';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import type { RenderProgress } from '@/app/runtime/ViewportHandoff';
import { shouldShowOverheadHealthBars } from '@/contracts/CameraPermissions';
import type { InputAdapter } from '@/input';
import { useAppStore } from '@/store';
import { ViewportSurfaces } from '@/ui/arena/ViewportSurfaces';
import type { HitMarkerState } from '@/ui/hud/hudTypes';

/** Gate input until the first frame. Later map changes can keep the last frame visible. */
export function useViewportVisibility() {
  const arenaId = useAppStore((s) => s.arenaId);
  const venueId = useAppStore((s) => s.venueId);
  const hasShownAnyFrameRef = useRef(false);
  const [visualReadyKey, setVisualReadyKey] = useState<string | null>(() => simMasterRuntime.getActiveVisualReadyKey());
  const arenaVisualReady = visualReadyKey === `${arenaId}|${venueId}`;
  const keepCanvasOpaque = arenaVisualReady || hasShownAnyFrameRef.current;

  useEffect(() => {
    if (arenaVisualReady) hasShownAnyFrameRef.current = true;
  }, [arenaVisualReady]);

  return { arenaId, venueId, arenaVisualReady, keepCanvasOpaque, setVisualReadyKey };
}

/** The input host stays in the tree while the visible surface and its backup change. */
export function useViewportRenderer(
  visibility: ReturnType<typeof useViewportVisibility>,
  inputAdapter: InputAdapter,
  videoOrientation: ViewportVideoOrientation,
  onArenaChange: () => void,
) {
  const { arenaId, venueId, arenaVisualReady, keepCanvasOpaque, setVisualReadyKey } = visibility;
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const layersRef = useRef<ViewportSurfaces | null>(null);
  const freezeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const [freezeVisible, setFreezeVisible] = useState(false);
  const [renderProgress, setRenderProgress] = useState<RenderProgress | null>(null);
  const controllerRef = useRef<ArenaViewportController | null>(null);
  const [hitMarker, setHitMarker] = useState<HitMarkerState | null>(null);
  const screen = useAppStore((s) => s.screen);
  const selectedProfileId = useAppStore((s) => s.selectedProfileId);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const renderQuality = useAppStore((s) => s.renderQuality);
  const assistInfoEnhanced = useAppStore((s) => s.lobbyRules.assistInfoEnhanced);
  const isSpectator = selectedTeam === 'spectator' || selectedRobotId <= 0;
  const capabilities = useAppStore((s) => s.capabilities);
  const lease = useAppStore((s) => s.lease);
  const sensorsStatus = useAppStore((s) => s.sensorsStatus);
  const isArenaScreen = screen === 'arena';

  useEffect(() => {
    layersRef.current?.syncArenaReady(arenaVisualReady);
  }, [arenaVisualReady]);

  useEffect(() => {
    const host = viewportRef.current;
    const freeze = freezeCanvasRef.current;
    if (!host || !freeze) return;
    inputAdapter.attach(host);
    const layers = new ViewportSurfaces(host, freeze, setFreezeVisible,
      target => controllerRef.current?.drawLastFrameToCanvas(target) ?? false);
    layersRef.current = layers;
    const ctrl = new ArenaViewportController({
      layers,
      onRenderProgress: setRenderProgress,
      onVisualReadyKeyChange: key => {
        const target = useAppStore.getState();
        if (key === null || key === `${target.arenaId}|${target.venueId}`) layers.markReady(key !== null);
        else layers.syncArenaReady(false);
        setVisualReadyKey(key);
      },
      onArmorHit: (hit) => { if (hit.incoming !== false) setHitMarker(hit); },
    });
    controllerRef.current = ctrl;
    const id = useAppStore.getState().activeRenderBackendId;
    ctrl.mount(layers.create(id), id, inputAdapter);
    return () => {
      inputAdapter.detach();
      ctrl.dispose();
      layersRef.current = null;
      if (controllerRef.current === ctrl) controllerRef.current = null;
    };
  }, [inputAdapter, setVisualReadyKey]);

  useEffect(() => {
    controllerRef.current?.syncOrbitMenuMode(isArenaScreen);
  }, [isArenaScreen]);

  useEffect(
    () => controllerRef.current?.bindArmorHitFeedback(selectedRobotId),
    [selectedRobotId],
  );
  const prevArenaIdRef = useRef(arenaId);
  const prevVenueIdRef = useRef(venueId);
  useEffect(() => {
    const arenaChanged = prevArenaIdRef.current !== arenaId;
    const venueChanged = prevVenueIdRef.current !== venueId;
    prevArenaIdRef.current = arenaId;
    prevVenueIdRef.current = venueId;
    if (arenaChanged) {
      onArenaChange();
      setHitMarker(null);
    }
    if (arenaChanged && !arenaVisualReady && keepCanvasOpaque) layersRef.current?.markReady(false);
    // Menu map selection owns its own preload. A venue change affects the live background on every screen.
    if (venueChanged || useAppStore.getState().screen === 'arena') {
      controllerRef.current?.requestArenaSwitch(arenaId, venueId);
    }
    // A readiness notification alone must not start another switch.
  }, [arenaId, venueId, onArenaChange]);

  useEffect(() => {
    controllerRef.current?.ensureSelectedRobotModel(screen, selectedProfileId);
  }, [screen, selectedProfileId]);

  useEffect(() => {
    controllerRef.current?.applyRenderQuality({
      ...renderQuality,
      showOverheadHealthBars: shouldShowOverheadHealthBars({
        isSpectator,
        renderQualityEnabled: renderQuality.showOverheadHealthBars,
        assistInfoEnhanced,
      }),
    });
  }, [renderQuality, assistInfoEnhanced, isSpectator]);
  useEffect(() => {
    controllerRef.current?.configureIndustrialCamera(
      resolveIndustrialCameraConfigFromState({ capabilities, lease, sensorsStatus, renderQuality }),
    );
  }, [
    capabilities,
    lease,
    sensorsStatus,
    renderQuality,
  ]);

  useEffect(() => {
    controllerRef.current?.setVideoOrientation(videoOrientation);
  }, [videoOrientation]);

  const isLocalController = lease.isSelfActiveController || !capabilities.localEngineConnected;
  return {
    viewportRef, freezeCanvasRef, freezeVisible, controllerRef, hitMarker, renderProgress,
    renderQuality, isLocalController,
  };
}
