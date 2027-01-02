import React, { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { simMasterRuntime } from '@/app/SimMasterRuntime';
import { OfficialMouseInputStrip } from '@/ui/arena/OfficialMouseInputStrip';
import type { ArenaInputDisplayStore } from './arenaInputDisplay';

const VT13_DISPLAY_LABELS: ReadonlyArray<readonly [string, string]> = [
  ['KeyW', 'W'], ['KeyS', 'S'], ['KeyA', 'A'], ['KeyD', 'D'],
  ['ShiftLeft', 'SHIFT'], ['ShiftRight', 'SHIFT'],
  ['ControlLeft', 'CTRL'], ['ControlRight', 'CTRL'],
  ['KeyQ', 'Q'], ['KeyE', 'E'], ['KeyR', 'R'], ['KeyF', 'F'],
  ['KeyG', 'G'], ['KeyZ', 'Z'], ['KeyX', 'X'], ['KeyC', 'C'],
  ['KeyV', 'V'], ['KeyB', 'B'],
];

function formatActiveControlText(activeKeys: Record<string, boolean>): string {
  const keys: string[] = [];
  for (const [code, label] of VT13_DISPLAY_LABELS) {
    if (activeKeys[code] && !keys.includes(label)) keys.push(label);
  }
  return keys.join(' ');
}

function useActiveKeys(isArenaScreen: boolean, anyModalOpen: boolean, keepCanvasOpaque: boolean) {
  const [activeKeys, setActiveKeys] = useState<Record<string, boolean>>({});
  useEffect(() => {
    if (!isArenaScreen || anyModalOpen || !keepCanvasOpaque) {
      setActiveKeys((prev) => (Object.keys(prev).length === 0 ? prev : {}));
      return;
    }
    const onDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      if (e.target instanceof HTMLElement) {
        if (e.target.isContentEditable || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT') return;
        if (
          e.target.tagName === 'INPUT' &&
          !['range', 'checkbox', 'radio', 'button'].includes((e.target as HTMLInputElement).type?.toLowerCase() ?? 'text')
        ) {
          return;
        }
      }
      setActiveKeys((p) => (p[e.code] ? p : { ...p, [e.code]: true }));
    };
    const onUp = (e: KeyboardEvent) => setActiveKeys((prev) => {
      if (!prev[e.code]) return prev;
      const next = { ...prev };
      delete next[e.code];
      return next;
    });
    const clearKeys = () => setActiveKeys((prev) => (Object.keys(prev).length === 0 ? prev : {}));
    const onVisibilityChange = () => {
      if (document.hidden) clearKeys();
    };
    window.addEventListener('keydown', onDown);
    window.addEventListener('keyup', onUp);
    window.addEventListener('blur', clearKeys);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('keydown', onDown);
      window.removeEventListener('keyup', onUp);
      window.removeEventListener('blur', clearKeys);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [isArenaScreen, anyModalOpen, keepCanvasOpaque]);

  const activeControlText = useMemo(() => formatActiveControlText(activeKeys), [activeKeys]);
  const activeTriggerText = useMemo(() => {
    const raw = Object.keys(activeKeys).map((c) => c.replace(/^Key|^Digit/, ''));
    return raw.join(' ');
  }, [activeKeys]);
  return { activeControlText, activeTriggerText };
}

export interface ArenaMouseInputStripProps {
  inputDisplay: ArenaInputDisplayStore;
  isArenaScreen: boolean;
  anyModalOpen: boolean;
  keepCanvasOpaque: boolean;
  canDriveKbMouse: boolean;
}

/**
 * Self-contained bottom-right input telemetry strip subscriber.
 * Isolates keyboard press, mouse button, and pointer-lock updates strictly inside this leaf
 * so `ArenaViewport` and `ArenaHudRoot` experience 0 re-renders on user input.
 */
export const ArenaMouseInputStrip = React.memo(function ArenaMouseInputStrip({
  inputDisplay,
  isArenaScreen,
  anyModalOpen,
  keepCanvasOpaque,
  canDriveKbMouse,
}: ArenaMouseInputStripProps) {
  const mouseInput = useSyncExternalStore(
    inputDisplay.subscribeMouseInput,
    inputDisplay.getMouseInput,
    inputDisplay.getMouseInput,
  );
  const pointerCaptured = useSyncExternalStore(
    inputDisplay.subscribePointerCaptured,
    inputDisplay.getPointerCaptured,
    inputDisplay.getPointerCaptured,
  );
  const { activeControlText, activeTriggerText } = useActiveKeys(
    isArenaScreen,
    anyModalOpen,
    keepCanvasOpaque,
  );

  // Sync auto-aim lock badge at low cadence only while actively driving with RMB/auto-aim
  const [autoAimState, setAutoAimState] = useState<{ locked: boolean; targetId: number }>(() => {
    const t = simMasterRuntime.session.getAutoAimTelemetry();
    return { locked: Boolean(t?.locked), targetId: t?.lockedTargetId ?? 0 };
  });

  useEffect(() => {
    if (!isArenaScreen || !canDriveKbMouse) {
      setAutoAimState((prev) => (prev.locked || prev.targetId ? { locked: false, targetId: 0 } : prev));
      return;
    }
    const sync = () => {
      const t = simMasterRuntime.session.getAutoAimTelemetry();
      const locked = Boolean(t?.locked);
      const targetId = locked ? (t?.lockedTargetId ?? 0) : 0;
      setAutoAimState((prev) =>
        prev.locked === locked && prev.targetId === targetId ? prev : { locked, targetId },
      );
    };
    sync();
    const timer = window.setInterval(sync, 120);
    return () => window.clearInterval(timer);
  }, [isArenaScreen, canDriveKbMouse]);

  return (
    <OfficialMouseInputStrip
      width={400}
      leftHeld={canDriveKbMouse && mouseInput.left}
      rightHeld={canDriveKbMouse && mouseInput.right}
      middleHeld={canDriveKbMouse && mouseInput.middle}
      pointerCaptured={pointerCaptured}
      autoAimLocked={autoAimState.locked}
      autoAimTargetLabel={autoAimState.locked && autoAimState.targetId ? `#${autoAimState.targetId}` : undefined}
      triggerText={activeTriggerText}
      controlText={canDriveKbMouse ? activeControlText : ''}
    />
  );
});
