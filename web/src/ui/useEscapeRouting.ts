import { useEffect } from 'react';
import { useAppStore } from '@/store';
import { isTextEntryTarget } from './common/isTextEntryTarget';
import { canShowRobotTools, getDiagnosticWindowOrder } from './panels/diagnosticFocusOrder';

const TOP_POPOVER_SELECTOR =
  '[data-quick-graphics-popover], [data-quick-sim-popover]';

const FLOATING_DISMISSIBLE_SELECTOR =
  `${TOP_POPOVER_SELECTOR}, [data-handheld-drawer], [data-handheld-map], [data-room-popover], [data-official-aux-panel="map"], [data-hud-modal="supply-ammo"], [data-hud-modal="remote-exchange"], [data-robot-context-menu], [data-value-editor-popup], [data-round-editor-popup]`;

const SYSTEM_PAGE_POPOVER_SELECTOR =
  '[data-system-preferences-page] [data-quick-graphics-popover], [data-system-preferences-page] [data-quick-sim-popover]';

const HANDLED_GLOBAL_MODAL_SELECTOR =
  '[data-room-dialog], [data-desktop-handoff-overlay], [data-settlement-overlay], [data-identity-modal], [data-settings-overlay], [data-player-settings-panel], [data-handheld-drawer], [data-testid="touch-layout-editor"]';

const POINTER_LOCK_ESCAPE_COOLDOWN_MS = 250;

const dismissibleTools = ['positionIndicators', 'oscilloscope', 'vt13'] as const;

function isIdentityModalBusy(): boolean {
  return Boolean(document.querySelector('[data-identity-modal][data-modal-busy="true"]'));
}

/** Finds the LIFO topmost non-global sub-modal (or standalone `[data-modal-close]` trigger). */
function findTopmostSubModal(): { container: HTMLElement; closeBtn: HTMLButtonElement | null } | null {
  const dialogs = Array.from(
    document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]'),
  ).filter((el) => !el.matches(HANDLED_GLOBAL_MODAL_SELECTOR));
  if (dialogs.length > 0) {
    const container = dialogs[dialogs.length - 1];
    return {
      container,
      closeBtn: container.querySelector<HTMLButtonElement>('[data-modal-close]'),
    };
  }
  const closeButtons = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-modal-close]'),
  ).filter((btn) => !btn.closest(HANDLED_GLOBAL_MODAL_SELECTOR));
  if (closeButtons.length > 0) {
    const closeBtn = closeButtons[closeButtons.length - 1];
    return { container: closeBtn, closeBtn };
  }
  return null;
}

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
      if ((e.key !== 'Escape' && e.code !== 'Escape') || e.repeat || isTextEntryTarget(e.target)) {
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
        else if (st.openOverlays.identityModal) {
          if (!isIdentityModalBusy()) st.closeOverlay('identityModal');
        } else if (st.openOverlays.settings) st.closeOverlay('settings');
        return;
      }

      // Priority 0: z-[120] Desktop handoff overlay blocks ESC from leaking into arena/menu modals
      if (st.desktopHandoffState.status !== 'idle') {
        consumeEscape(e);
        if (st.desktopHandoffState.status !== 'parked-in-desktop') {
          handleCancelDesktopHandoff();
        }
        return;
      }

      // Priority 0.5: z-[95] SettlementOverlay closes strictly via ESC without leaking to lower modals or ArenaEscConfirmModal
      if (document.querySelector('[data-settlement-overlay]')) {
        consumedByFloatingEvent = e;
        return;
      }

      // Priority 1: z-[70] IdentityModal (never force-close while busy)
      if (st.openOverlays.identityModal) {
        consumeEscape(e);
        if (!isIdentityModalBusy()) {
          st.closeOverlay('identityModal');
        }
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

      // Priority 4: z-[37..39] non-blocking diagnostic windows (only when visible; LIFO topmost first)
      if (canShowRobotTools(st)) {
        const order = getDiagnosticWindowOrder();
        let topmostTool: (typeof dismissibleTools)[number] | undefined;
        for (let i = order.length - 1; i >= 0; i -= 1) {
          const candidate = order[i];
          if (st.openOverlays[candidate]) {
            topmostTool = candidate;
            break;
          }
        }
        if (topmostTool) {
          consumeEscape(e);
          st.closeOverlay(topmostTool);
          return;
        }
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
        const subModal = findTopmostSubModal();
        if (subModal) {
          consumeEscape(e);
          if (subModal.closeBtn && !subModal.closeBtn.disabled) {
            subModal.closeBtn.click();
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
        isTextEntryTarget(e.target)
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
        (canShowRobotTools(st) && dismissibleTools.some(key => st.openOverlays[key])) ||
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
