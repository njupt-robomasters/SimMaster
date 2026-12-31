import { useEffect } from 'react';
import { useAppStore } from '@/store';

const TOP_POPOVER_SELECTOR =
  '[data-quick-graphics-popover], [data-quick-sim-popover]';

const FLOATING_DISMISSIBLE_SELECTOR =
  `${TOP_POPOVER_SELECTOR}, [data-room-popover], [data-official-aux-panel="map"], [data-hud-modal="supply-ammo"], [data-hud-modal="remote-exchange"], [data-robot-context-menu], [data-value-editor-popup], [data-round-editor-popup]`;

const SYSTEM_PAGE_POPOVER_SELECTOR =
  '[data-system-preferences-page] [data-quick-graphics-popover], [data-system-preferences-page] [data-quick-sim-popover]';

const POINTER_LOCK_ESCAPE_COOLDOWN_MS = 250;

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const inputType = (target as HTMLInputElement).type?.toLowerCase() ?? 'text';
    return !['range', 'checkbox', 'radio', 'button'].includes(inputType);
  }
  return false;
}

const dismissibleTools = ['positionIndicators', 'oscilloscope', 'vt13'] as const;

function pointerCaptured(): boolean {
  return Boolean(document.pointerLockElement || document.querySelector('[data-pointer-captured="true"]'));
}

function consumeEscape(event: KeyboardEvent): void {
  event.preventDefault();
  event.stopImmediatePropagation();
}

/** Global Escape routing follows the visible stack. Floating panels own their own key handler. */
export function useEscapeRouting(handleCancelDesktopHandoff: () => void): void {
  useEffect(() => {
    let wasPointerLocked = Boolean(document.pointerLockElement);
    let pointerLockReleasedAtMs = 0;
    let consumedByFloatingEvent: KeyboardEvent | null = null;

    const onPointerLockChange = () => {
      const nowLocked = Boolean(document.pointerLockElement);
      if (wasPointerLocked && !nowLocked) {
        pointerLockReleasedAtMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      }
      wasPointerLocked = nowLocked;
    };

    const onEscapeCapture = (e: KeyboardEvent) => {
      if ((e.key !== 'Escape' && e.code !== 'Escape') || e.repeat || isEditableEventTarget(e.target)) {
        return;
      }
      if (document.querySelector('[data-keybind-capturing="true"]')) {
        consumedByFloatingEvent = e;
        return;
      }

      const st = useAppStore.getState();

      const roomDialog = document.querySelector<HTMLDialogElement>('[data-room-dialog]');
      if (roomDialog && (roomDialog.dataset.roomDialog === 'exit' || st.desktopHandoffState.status === 'idle')) {
        if (roomDialog.querySelector(TOP_POPOVER_SELECTOR)) {
          consumedByFloatingEvent = e;
          return;
        }
        consumeEscape(e);
        const cancel = roomDialog.querySelector<HTMLButtonElement>('[data-room-exit-cancel]');
        if (cancel) cancel.click();
        else if (st.openOverlays.identityModal) st.closeOverlay('identityModal');
        else if (st.openOverlays.settings) st.closeOverlay('settings');
        return;
      }

      // Priority 0: z-[120] Desktop handoff overlay blocks ESC from leaking into arena/menu modals
      if (st.desktopHandoffState.status !== 'idle') {
        consumeEscape(e);
        if (
          st.desktopHandoffState.status === 'requesting' ||
          st.desktopHandoffState.status === 'not-installed-fallback'
        ) {
          handleCancelDesktopHandoff();
        }
        return;
      }

      // Priority 0.5: z-[95] SettlementOverlay closes strictly via ESC without leaking to lower modals or ArenaEscConfirmModal
      if (document.querySelector('[data-settlement-overlay]')) {
        consumedByFloatingEvent = e;
        return;
      }

      // Priority 1: z-[60] IdentityModal
      if (st.openOverlays.identityModal) {
        consumeEscape(e);
        st.closeOverlay('identityModal');
        return;
      }

      // Priority 2: z-50 blocking modals (yield only if SystemPreferencesPage's own top popover is open)
      if (st.openOverlays.settings) {
        if (
          st.settingsOverlayMode === 'system-preferences' &&
          document.querySelector(SYSTEM_PAGE_POPOVER_SELECTOR)
        ) {
          consumedByFloatingEvent = e;
          return;
        }
        consumeEscape(e);
        st.closeOverlay('settings');
        return;
      }
      if (st.openOverlays.playerSettings) {
        consumeEscape(e);
        st.closeOverlay('playerSettings');
        return;
      }
      if (st.openOverlays.touchEditor) {
        consumeEscape(e);
        st.closeOverlay('touchEditor');
        return;
      }

      // Priority 3: z-[45]..z-[48] floating popovers, BigMap, HUD supply modals & scoreboard popups
      if (document.querySelector(FLOATING_DISMISSIBLE_SELECTOR)) {
        consumedByFloatingEvent = e;
        return;
      }

      // Priority 4: z-40 non-blocking diagnostic windows
      const tool = dismissibleTools.find(key => st.openOverlays[key]);
      if (tool) {
        consumeEscape(e);
        st.closeOverlay(tool);
        return;
      }

      // Yield to Stage-1 pointer capture release before opening ArenaEscConfirmModal
      if (pointerCaptured()) {
        consumedByFloatingEvent = e;
        return;
      }

      if (st.screen === 'menu') {
        e.stopImmediatePropagation();
        return;
      }

      if (st.screen === 'solo-setup') {
        consumeEscape(e);
        st.setScreen('menu');
        return;
      }

      if (st.screen === 'lobby' || st.screen === 'room') {
        const subModal = document.querySelector<HTMLElement>('.fixed.inset-0.z-50');
        if (subModal) {
          const closeBtn = subModal.querySelector<HTMLButtonElement>('button[aria-label]');
          if (closeBtn) {
            consumeEscape(e);
            closeBtn.click();
          }
          return;
        }
        if (st.screen === 'room') {
          e.stopImmediatePropagation();
          return;
        }
        consumeEscape(e);
        st.setScreen('menu');
      }
    };

    const onEscapeBubble = (e: KeyboardEvent) => {
      if (
        (e.key !== 'Escape' && e.code !== 'Escape') ||
        e.repeat ||
        e.defaultPrevented ||
        e === consumedByFloatingEvent ||
        isEditableEventTarget(e.target)
      ) {
        return;
      }
      const nowMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
      if (
        pointerLockReleasedAtMs > 0 &&
        nowMs - pointerLockReleasedAtMs < POINTER_LOCK_ESCAPE_COOLDOWN_MS
      ) {
        pointerLockReleasedAtMs = 0;
        e.preventDefault();
        return;
      }
      if (pointerCaptured()) {
        return;
      }
      const st = useAppStore.getState();
      if (st.screen !== 'arena') return;
      if (
        st.openOverlays.settings ||
        st.openOverlays.playerSettings ||
        dismissibleTools.some(key => st.openOverlays[key]) ||
        st.openOverlays.identityModal ||
        st.openOverlays.touchEditor
      ) {
        return;
      }
      if (
        document.querySelector(`${FLOATING_DISMISSIBLE_SELECTOR}, [data-keybind-capturing="true"]`)
      ) {
        return;
      }
      e.preventDefault();
      st.openArenaEscModal();
    };

    window.addEventListener('keydown', onEscapeCapture, true);
    window.addEventListener('keydown', onEscapeBubble);
    document.addEventListener('pointerlockchange', onPointerLockChange);
    return () => {
      window.removeEventListener('keydown', onEscapeCapture, true);
      window.removeEventListener('keydown', onEscapeBubble);
      document.removeEventListener('pointerlockchange', onPointerLockChange);
    };
  }, [handleCancelDesktopHandoff]);
}
