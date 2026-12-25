import React, { useEffect, useRef, useState } from 'react';
import type { MatchRobotSnapshot, MatchSnapshot } from '@/contracts';
import { TabMatchStatsModal } from './TabMatchStatsModal';
import {
  TildeDiagnosticsModal,
  type DiagnosticModuleKey,
  type RobotDamageBreakdown,
} from './TildeDiagnosticsModal';
import { F12ShortcutsHelpModal } from './F12ShortcutsHelpModal';

export type OfficialAuxPanelKind = 'tab' | 'tilde' | 'f12';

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
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as HTMLElement;
  const tag = el.tagName?.toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  if (typeof el.getAttribute === 'function' && el.getAttribute('role') === 'textbox') return true;
  return false;
}

/**
 * Self-contained hold-to-view host for Official RoboMaster Student Client auxiliary panels:
 * - Hold `Tab` (logged-in players only; never interferes with spectator `Tab` target cycling)
 * - Hold `` ` `` / `~` (`Backquote`) -> Damage breakdown & Referee Module online/offline grid
 * - Hold `F12` (bare `F12` only; never blocks `Ctrl+Shift+I` DevTools) -> Shortcuts Quick-Reference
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
}: OfficialAuxPanelsHostProps) {
  const [activePanel, setActivePanel] = useState<OfficialAuxPanelKind | null>(null);
  const resolvedIsSpectator = isSpectator ?? !localRobot;

  // Clear live held panel when disabled or when switching into spectator mode while holding Tab.
  useEffect(() => {
    if (disabled) {
      setActivePanel(null);
      return;
    }
    if (resolvedIsSpectator) {
      setActivePanel((cur) => (cur === 'tab' ? null : cur));
    }
  }, [disabled, resolvedIsSpectator]);

  // Ref-backed listener keeps window handlers stable across 25Hz snapshot ticks.
  const stateRef = useRef({
    disabled,
    isSpectator: resolvedIsSpectator,
    activePanel,
  });
  stateRef.current = {
    disabled,
    isSpectator: resolvedIsSpectator,
    activePanel,
  };

  useEffect(() => {
    if (typeof window === 'undefined') return;

    const onKeyDown = (e: KeyboardEvent) => {
      const { disabled: isDisabled, isSpectator: spectator } = stateRef.current;
      if (isDisabled) return;
      if (isEditableTarget(e.target)) return;

      // Tab: strictly logged-in players only; NEVER preventDefault or intercept for spectators.
      if (e.code === 'Tab' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        if (spectator) return;
        e.preventDefault();
        setActivePanel((cur) => (cur === 'tab' ? cur : 'tab'));
        return;
      }

      // Backquote (~): available when not disabled & not typing in an editable control.
      if (e.code === 'Backquote' && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        setActivePanel((cur) => (cur === 'tilde' ? cur : 'tilde'));
        return;
      }

      // Bare F12 only: preserves Ctrl+Shift+I / Ctrl+Shift+J / modified DevTools shortcuts.
      if (e.code === 'F12' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        setActivePanel((cur) => (cur === 'f12' ? cur : 'f12'));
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
      }
    };

    const onBlur = () => {
      setActivePanel(null);
    };

    const onVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        setActivePanel(null);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', onVisibilityChange);
      }
    };
  }, []);

  const effectivePanel: OfficialAuxPanelKind | null =
    forcedPanel !== undefined ? forcedPanel : disabled ? null : activePanel;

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
        damageBreakdown={damageBreakdown}
        moduleStatusOverrides={moduleStatusOverrides}
        hudScale={hudScale}
      />
    );
  }

  if (effectivePanel === 'f12') {
    return <F12ShortcutsHelpModal hudScale={hudScale} />;
  }

  return null;
}
