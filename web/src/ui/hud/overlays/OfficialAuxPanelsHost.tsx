import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { MatchStage, MinimapVisibilityMode, type ArenaId, type MatchRobotSnapshot, type MatchSnapshot, type TeamSide } from '@/contracts';
import { useAppStore } from '@/store';
import type { ControlZoneDisplayItem, MinimapPing, MinimapRobotPose } from '../hudTypes';
import { TabMatchStatsModal } from './TabMatchStatsModal';
import {
  TildeDiagnosticsModal,
  type DiagnosticModuleKey,
  type RobotDamageBreakdown,
} from './TildeDiagnosticsModal';
import { F12ShortcutsHelpModal } from './F12ShortcutsHelpModal';
import { BigMapOverlay } from './BigMapOverlay';
import { resolveMapVisibility } from '../utils/minimapMath';

export type OfficialAuxPanelKind = 'tab' | 'tilde' | 'f12' | 'map';

/** Holding M longer than this threshold turns KeyM into hold-to-peek; quick taps toggle open/closed. */
const MAP_HOLD_THRESHOLD_MS = 320;

const BLOCKING_MODAL_SELECTOR =
  '[data-keybind-capturing="true"], [data-identity-modal], [data-settings-overlay], [data-player-settings-panel], [data-settlement-overlay], [data-quick-graphics-popover], [data-quick-sim-popover], [data-room-popover]';

export interface OfficialAuxPanelsHostProps {
  snapshot: MatchSnapshot;
  localRobot: MatchRobotSnapshot | undefined;
  isSpectator?: boolean;
  disabled?: boolean;
  hudScale?: number;
  /** Deterministic override for SSR, unit tests, and screenshot verification. */
  forcedPanel?: OfficialAuxPanelKind | null;
  /** Optional categorized damage breakdown forwarded to TildeDiagnosticsModal. */
  damageBreakdown?: Partial<RobotDamageBreakdown>;
  /** Optional referee module online/offline overrides forwarded to TildeDiagnosticsModal. */
  moduleStatusOverrides?: Partial<Record<DiagnosticModuleKey, boolean>>;
  /** Minimap & tactical Big Map props forwarded from ArenaHudRoot. */
  viewerTeam?: TeamSide;
  minimapVisibility?: MinimapVisibilityMode;
  minimapRobots?: readonly MinimapRobotPose[];
  observerPose?: { x: number; y: number; yawRad: number };
  minimapPings?: readonly MinimapPing[];
  controlZones?: readonly ControlZoneDisplayItem[];
  onMinimapPing?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  onTacticalMove?: (worldX: number, worldY: number, arenaId: ArenaId) => void;
  /** Notifies parent viewport whenever the interactive `M` Big Map opens or closes so pointer lock & driving input suspend cleanly. */
  toggleBigMapRef?: Ref<() => void>;
  onBigMapOpenChange?: (open: boolean) => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as HTMLElement;
  if (el.isContentEditable) return true;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const inputType = (el as HTMLInputElement).type?.toLowerCase() ?? 'text';
    return !['range', 'checkbox', 'radio', 'button'].includes(inputType);
  }
  if (typeof el.getAttribute === 'function' && el.getAttribute('role') === 'textbox') return true;
  return false;
}

function hasBlockingModalOpen(): boolean {
  if (typeof document === 'undefined') return false;
  return Boolean(document.querySelector(BLOCKING_MODAL_SELECTOR));
}

/**
 * Self-contained host for Official RoboMaster Student Client auxiliary panels:
 * - Hold `Tab` (logged-in players only; never interferes with spectator `Tab` target cycling)
 * - Hold `` ` `` / `~` (`Backquote`) -> Damage breakdown & Referee Module online/offline grid
 * - Hold `F12` (bare `F12` only; never blocks `Ctrl+Shift+I` DevTools) -> Shortcuts Quick-Reference
 * - Tap or Hold `M` (`KeyM`) -> Interactive 2027 Tactical Big Map (dismissible via `M`, `Escape`, or blocking modal)
 *
 * Automatically releases on matching `keyup`, `window` blur, tab visibility loss, or `disabled` flip.
 */
export function OfficialAuxPanelsHost({
  snapshot,
  localRobot,
  isSpectator,
  disabled = false,
  hudScale = 1,
  forcedPanel,
  damageBreakdown,
  moduleStatusOverrides,
  viewerTeam,
  minimapVisibility = MinimapVisibilityMode.Off,
  minimapRobots = [],
  observerPose,
  minimapPings = [],
  controlZones,
  onMinimapPing,
  onTacticalMove,
  onBigMapOpenChange,
  toggleBigMapRef,
}: OfficialAuxPanelsHostProps) {
  const [activePanel, setActivePanel] = useState<OfficialAuxPanelKind | null>(null);
  const resolvedIsSpectator = isSpectator ?? (viewerTeam ? viewerTeam === 'spectator' : !localRobot);
  const mapTeam = resolvedIsSpectator ? 'spectator' : (localRobot?.team ?? viewerTeam);
  const canOpenMap = mapTeam !== undefined && resolveMapVisibility(mapTeam, minimapVisibility) !== MinimapVisibilityMode.Off
    && snapshot.stage !== MatchStage.Settlement;
  const mapOpenedAtRef = useRef<number>(0);
  const onBigMapOpenChangeRef = useRef(onBigMapOpenChange);
  onBigMapOpenChangeRef.current = onBigMapOpenChange;

  // Reset auxiliary panels cleanly whenever the active arena changes.
  useEffect(() => {
    setActivePanel(null);
    mapOpenedAtRef.current = 0;
  }, [snapshot.arenaId]);

  // Clear live panel when disabled or when switching into spectator mode while holding Tab.
  useEffect(() => {
    if (disabled) {
      setActivePanel(null);
      mapOpenedAtRef.current = 0;
      return;
    }
    if (resolvedIsSpectator) {
      setActivePanel((cur) => (cur === 'tab' ? null : cur));
    }
  }, [disabled, resolvedIsSpectator]);

  // Auto-dismiss Big Map immediately on Settlement or if a higher-priority blocking modal opens
  // (store subscription + user-interaction check, zero document.body MutationObserver overhead).
  useEffect(() => {
    if (activePanel !== 'map') return;
    const dismissMap = () => {
      setActivePanel((prev) => (prev === 'map' ? null : prev));
      mapOpenedAtRef.current = 0;
    };
    if (!canOpenMap || hasBlockingModalOpen()) {
      dismissMap();
      return;
    }

    const unsubStore = useAppStore.subscribe((state) => {
      const ov = state.openOverlays;
      if (ov.settings || ov.playerSettings || ov.identityModal || ov.takeoverPrompt || ov.touchEditor) {
        dismissMap();
      }
    });

    if (typeof window === 'undefined') {
      return () => unsubStore();
    }

    let scheduled = false;
    const scheduleModalCheck = () => {
      if (scheduled) return;
      scheduled = true;
      queueMicrotask(() => {
        scheduled = false;
        if (stateRef.current.activePanel === 'map' && hasBlockingModalOpen()) {
          dismissMap();
        }
      });
    };

    window.addEventListener('pointerdown', scheduleModalCheck);
    window.addEventListener('click', scheduleModalCheck);
    window.addEventListener('keydown', scheduleModalCheck);
    return () => {
      unsubStore();
      window.removeEventListener('pointerdown', scheduleModalCheck);
      window.removeEventListener('click', scheduleModalCheck);
      window.removeEventListener('keydown', scheduleModalCheck);
    };
  }, [activePanel, canOpenMap]);

  // Ref-backed listener keeps window handlers stable across 25Hz snapshot ticks.
  const stateRef = useRef({
    disabled,
    isSpectator: resolvedIsSpectator,
    canOpenMap,
    activePanel,
  });
  stateRef.current = {
    disabled,
    isSpectator: resolvedIsSpectator,
    canOpenMap,
    activePanel,
  };

  const toggleMap = useCallback(() => {
    const current = stateRef.current;
    if (current.disabled || !current.canOpenMap || hasBlockingModalOpen()) return;
    if (current.activePanel === 'map') {
      mapOpenedAtRef.current = 0;
      setActivePanel(null);
      return;
    }
    if (document.pointerLockElement) document.exitPointerLock?.();
    mapOpenedAtRef.current = Date.now();
    setActivePanel('map');
  }, []);
  useImperativeHandle(toggleBigMapRef, () => toggleMap, [toggleMap]);

  useEffect(() => {
    if (typeof window === 'undefined') return;

    // Capture-phase Escape dismisses Big Map before Arena ESC menus intercept it.
    const onEscapeCapture = (e: KeyboardEvent) => {
      if (e.code !== 'Escape' && e.key !== 'Escape') return;
      if (stateRef.current.activePanel !== 'map') return;
      if (hasBlockingModalOpen()) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      e.stopPropagation();
      mapOpenedAtRef.current = 0;
      setActivePanel(null);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const { disabled: isDisabled, isSpectator: spectator, activePanel: cur } = stateRef.current;
      if (isDisabled) return;
      if (isEditableTarget(e.target)) return;

      // KeyM: non-repeat toggle + hold-to-peek Tactical Big Map (blocked while modals are open).
      if (e.code === 'KeyM' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        if (!stateRef.current.canOpenMap || hasBlockingModalOpen()) return;
        e.preventDefault();
        if (e.repeat) return;
        toggleMap();
        return;
      }

      // Opening P-key settings while Big Map is visible passively yields without preventing KeyP.
      if (cur === 'map' && e.code === 'KeyP' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        mapOpenedAtRef.current = 0;
        setActivePanel(null);
        return;
      }

      // Tab: strictly logged-in players only; NEVER preventDefault or intercept for spectators.
      if (e.code === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (spectator) return;
        e.preventDefault();
        setActivePanel((prev) => (prev === 'tab' ? prev : 'tab'));
        return;
      }

      // Backquote (~): available when not disabled & not typing in an editable control.
      if (e.code === 'Backquote' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        setActivePanel((prev) => (prev === 'tilde' ? prev : 'tilde'));
        return;
      }

      // Bare F12 only: preserves Ctrl+Shift+I / Ctrl+Shift+J / modified DevTools shortcuts.
      if (e.code === 'F12' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        setActivePanel((prev) => (prev === 'f12' ? prev : 'f12'));
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const { activePanel: cur, disabled: isDisabled, isSpectator: spectator } = stateRef.current;
      if (e.code === 'Tab') {
        if (!spectator && !isDisabled && cur === 'tab') {
          e.preventDefault();
        }
        setActivePanel((prev) => (prev === 'tab' ? null : prev));
      } else if (e.code === 'Backquote') {
        setActivePanel((prev) => (prev === 'tilde' ? null : prev));
      } else if (e.code === 'F12') {
        setActivePanel((prev) => (prev === 'f12' ? null : prev));
      } else if (e.code === 'KeyM') {
        if (
          cur === 'map' &&
          mapOpenedAtRef.current > 0 &&
          Date.now() - mapOpenedAtRef.current >= MAP_HOLD_THRESHOLD_MS
        ) {
          mapOpenedAtRef.current = 0;
          setActivePanel(null);
        }
      }
    };

    const onBlur = () => {
      mapOpenedAtRef.current = 0;
      setActivePanel(null);
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        mapOpenedAtRef.current = 0;
        setActivePanel(null);
      }
    };

    window.addEventListener('keydown', onEscapeCapture, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      window.removeEventListener('keydown', onEscapeCapture, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, []);

  const effectivePanel = disabled ? null : forcedPanel === undefined ? activePanel : forcedPanel;
  const isBigMapVisible = effectivePanel === 'map' && canOpenMap;

  // Release browser pointer lock & notify ArenaViewport to suspend driving/firing while Big Map is open.
  useEffect(() => {
    if (isBigMapVisible && typeof document !== 'undefined' && document.pointerLockElement) {
      try {
        document.exitPointerLock?.();
      } catch {
        // ignore pointer lock release errors
      }
    }
    onBigMapOpenChangeRef.current?.(isBigMapVisible);
  }, [isBigMapVisible]);

  useEffect(() => {
    return () => {
      onBigMapOpenChangeRef.current?.(false);
    };
  }, []);

  if (effectivePanel === 'tab') {
    return (
      <TabMatchStatsModal
        snapshot={snapshot}
        localRobotId={localRobot?.robotId ?? null}
        hudScale={hudScale}
      />
    );
  }

  if (effectivePanel === 'tilde') {
    return (
      <TildeDiagnosticsModal
        localRobot={localRobot}
        snapshot={snapshot}
        damageBreakdown={damageBreakdown}
        moduleStatusOverrides={moduleStatusOverrides}
        hudScale={hudScale}
      />
    );
  }

  if (effectivePanel === 'f12') {
    return <F12ShortcutsHelpModal arenaId={snapshot.arenaId} hudScale={hudScale} />;
  }

  if (isBigMapVisible) {
    return (
      <BigMapOverlay
        snapshot={snapshot}
        viewerTeam={mapTeam}
        minimapVisibility={minimapVisibility}
        robots={minimapRobots}
        observerPose={observerPose}
        pings={minimapPings}
        controlZones={controlZones}
        onMinimapPing={onMinimapPing}
        onTacticalMove={onTacticalMove}
        onClose={() => {
          mapOpenedAtRef.current = 0;
          setActivePanel(null);
        }}
        hudScale={hudScale}
      />
    );
  }

  return null;
}
