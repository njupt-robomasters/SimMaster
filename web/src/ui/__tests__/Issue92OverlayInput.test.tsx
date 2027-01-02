// @vitest-environment jsdom
import { act, createRef } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage, NATIVE_KEY_BINDINGS, type MatchRobotSnapshot, type MatchSnapshot } from '@/contracts';
import { isEditableElement } from '@/input/PointerDomEvents';
import { offlineLogger } from '@/logging';
import { useAppStore } from '@/store';
import { GlobalTopChromeView } from '@/ui/arena/GlobalTopChromeView';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import { PlayerSettingsPanelView } from '@/ui/arena/PlayerSettingsPanelView';
import { ControlLeaseBanner } from '@/ui/common/ControlLeaseBanner';
import { isTextEntryTarget } from '@/ui/common/isTextEntryTarget';
import { ToastStack } from '@/ui/common/ToastStack';
import { Z_INDEX } from '@/ui/common/zIndex';
import { OfficialAuxPanelsHost } from '@/ui/hud/overlays/OfficialAuxPanelsHost';
import { SupplyExchangeModals } from '@/ui/hud/overlays/SupplyExchangeModals';
import { supplyBindings, supplyHotkey, supplyShortcutBlocked } from '@/ui/hud/overlays/supplyHotkeys';
import { deriveSupplyModalsState } from '@/ui/hud/overlays/supplyModalState';
import { RobotPrecisionRefereeMenu } from '@/ui/hud/scoreboard/RobotPrecisionRefereeMenu';
import { ValueEditorPopup } from '@/ui/hud/scoreboard/ScoreboardInlineEditors';
import { useScoreboardPopovers } from '@/ui/hud/scoreboard/bar/useScoreboardPopovers';
import { IdentityModal } from '@/ui/panels/IdentityModal';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import { PositionIndicatorsOverlay } from '@/ui/panels/PositionIndicatorsOverlay';
import { SettingsOverlay } from '@/ui/panels/SettingsOverlay';
import { computeVt13DockWidth, Vt13Overlay } from '@/ui/panels/Vt13Overlay';
import {
  bringDiagnosticWindowToFront,
  getDiagnosticWindowZIndex,
  resetDiagnosticWindowOrder,
} from '@/ui/panels/diagnosticFocusOrder';
import { SystemPreferencesPage } from '@/ui/settings/SystemPreferencesPage';
import { useEscapeRouting } from '@/ui/useEscapeRouting';
import { ArenaMouseInputStrip } from '@/ui/viewport/ArenaMouseInputStrip';
import { createArenaInputDisplayStore } from '@/ui/viewport/arenaInputDisplay';
import { click, createUiTestRoot } from './uiTestRoot';

const { mount, unmount } = createUiTestRoot();

function makeRobot(overrides: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot {
  return {
    robotId: 3,
    team: 'red',
    profileId: 'wheel_leg',
    hp: 200,
    maxHp: 200,
    level: 1,
    experience: 0,
    ammoRemaining: 40,
    ammoReserve: 100,
    currentHeat: 0,
    heatLimit: 100,
    coolingRate: 20,
    chassisPowerWatts: 0,
    chassisPowerLimitWatts: 60,
    superCapEnergyRatio: 1,
    chassisCutSeconds: 0,
    overpowerRemainingSeconds: 0,
    respawnRemainingSeconds: 0,
    respawnTotalSeconds: 0,
    invulnerableSeconds: 0,
    weaknessRemainingSeconds: 0,
    fireLockRemainingSeconds: 0,
    isAlive: true,
    isOnline: true,
    isDisabled: false,
    isHeatLocked: false,
    isRedCardEjected: false,
    yellowCards: 0,
    inSupplyZone: true,
    damageDealt: 0,
    kills: 0,
    rfidMask1: 0,
    rfidMask2: 0,
    buffs: [],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 1,
    resetSequence: 0,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 300,
    elapsedSeconds: 60,
    redGold: 500,
    blueGold: 500,
    redBaseHp: 5000,
    blueBaseHp: 5000,
    redOutpostHp: 1500,
    blueOutpostHp: 1500,
    redScore: 0,
    blueScore: 0,
    redControl: 0,
    blueControl: 0,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 3,
    robots: [makeRobot()],
    territories: [],
    rune: {
      angleRad: 0, direction: 1, redStage: 0, blueStage: 0,
      redLitMask: 0, blueLitMask: 0, redRemainingSec: 0, blueRemainingSec: 0,
      isLarge: false, isStopped: false,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 25,
    ...overrides,
  };
}

function setInput(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setter.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function dispatchKey(
  type: 'keydown' | 'keyup',
  init: KeyboardEventInit,
  target: EventTarget = window,
): KeyboardEvent {
  const event = new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function stubMobileViewport(width = 390, height = 844) {
  vi.stubGlobal('innerWidth', width);
  vi.stubGlobal('innerHeight', height);
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('pointer: coarse'),
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  }));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  resetDiagnosticWindowOrder();
  useAppStore.getState().resetStore();
});

afterEach(async () => {
  await unmount();
  resetDiagnosticWindowOrder();
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('Issue #92 — Global z-index stacking ladder, ControlLeaseBanner & mobile ToastStack', () => {
  it('enforces strict monotonic global z-index tiers with diagnostics below all modals and ToastStack above Settlement & DesktopHandoff', () => {
    expect(Z_INDEX.diagnosticBase).toBeLessThan(Z_INDEX.diagnosticMax);
    expect(Z_INDEX.diagnosticMax).toBeLessThan(Z_INDEX.scoreboardEditing);
    expect(Z_INDEX.scoreboardEditing).toBeLessThan(Z_INDEX.controlLeaseBanner);
    expect(Z_INDEX.controlLeaseBanner).toBeLessThan(Z_INDEX.arenaAuxModal);
    expect(Z_INDEX.arenaAuxModal).toBeLessThan(Z_INDEX.topPopover);
    expect(Z_INDEX.topPopover).toBeLessThan(Z_INDEX.blockingModal);
    expect(Z_INDEX.blockingModal).toBeLessThan(Z_INDEX.handheldDrawer);
    expect(Z_INDEX.handheldDrawer).toBeLessThan(Z_INDEX.identityModal);
    expect(Z_INDEX.identityModal).toBeLessThan(Z_INDEX.settlementOverlay);
    expect(Z_INDEX.settlementOverlay).toBeLessThan(Z_INDEX.desktopHandoff);
    expect(Z_INDEX.desktopHandoff).toBeLessThan(Z_INDEX.toastStack);
    expect(Z_INDEX.toastStack).toBeLessThan(Z_INDEX.mobileRotationPrompt);
    expect(Z_INDEX.mobileRotationPrompt).toBeLessThan(Z_INDEX.uidPopover);
  });

  it('stacks HudRoomPanel consistently with GlobalTopChromeView popovers at z-[48] and raises SupplyExchangeModals to z-[45] above diagnostics', async () => {
    const host = await mount(
      <>
        <HudRoomPanel inline defaultExpanded />
        <GlobalTopChromeView inline activePopover="graphics" />
        <SupplyExchangeModals
          snapshot={makeSnapshot()}
          robot={makeRobot()}
          viewerTeam="red"
          activeModal="ammo"
        />
      </>,
    );

    const roomPopover = document.body.querySelector<HTMLElement>('[data-room-popover]')!;
    const supplyBackdrop = host.querySelector<HTMLElement>('[data-supply-backdrop="ammo"]')!;
    expect(roomPopover.className).toContain('z-[48]');
    expect(supplyBackdrop.className).toContain('z-[45]');
  });

  it('positions ControlLeaseBanner with fixed z-[44] clear of overflow-hidden on menu/lobby and clear of top chrome in arena', async () => {
    useAppStore.getState().patchCapabilities({ localEngineConnected: true });
    useAppStore.getState().setLease({
      activeControllerClientId: 'other-client',
      activeControllerKind: 'electron',
      activeControllerLabel: 'Desktop-A',
      isSelfActiveController: false,
      connectedClientsCount: 2,
      leaseEpoch: 1,
    });
    useAppStore.getState().setScreen('menu');

    const host = await mount(<ControlLeaseBanner />);
    const menuBanner = host.querySelector<HTMLElement>('[data-control-lease-banner]')!;
    expect(menuBanner).not.toBeNull();
    expect(menuBanner.className).toContain('fixed');
    expect(menuBanner.className).toContain('top-[48px]');
    expect(Number(menuBanner.style.zIndex)).toBe(Z_INDEX.controlLeaseBanner);

    act(() => {
      useAppStore.getState().setScreen('arena');
    });
    const arenaBanner = host.querySelector<HTMLElement>('[data-control-lease-banner]')!;
    expect(arenaBanner.className).toContain('fixed');
    expect(arenaBanner.className).toContain('bottom-[44px]');
    expect(arenaBanner.className).not.toContain('top-[48px]');
  });

  it('renders ToastStack at z-[130] above SettlementOverlay & DesktopHandoffOverlay and routes mobile 390x844 Settings toasts into HandheldFrame header', async () => {
    useAppStore.getState().setScreen('menu');
    useAppStore.getState().pushToast('info', 'Global notice');
    const host = await mount(<ToastStack />);
    const globalHost = host.querySelector<HTMLElement>('[data-global-toast-host]')!;
    expect(globalHost.className).toContain('z-[130]');

    // On 390x844 mobile with SystemPreferencesPage open, toasts render inside HandheldFrame header without overlapping global banner
    await unmount();
    vi.useFakeTimers();
    stubMobileViewport(390, 844);
    useAppStore.getState().resetStore();
    useAppStore.getState().setScreen('menu');
    useAppStore.getState().openSystemPreferences();

    await mount(
      <>
        <SystemPreferencesPage onClose={vi.fn()} />
        <ToastStack />
      </>,
    );

    act(() => {
      useAppStore.getState().pushToast('success', '已复制设置', 1500);
    });

    const headerNotice = document.querySelector('[data-handheld-drawer="system"] header [data-toast-kind="success"]');
    expect(headerNotice?.textContent).toBe('已复制设置');
    expect(document.querySelector('[data-global-toast-host]')).toBeNull();
    expect(document.querySelector('[data-arena-toast-host]')).toBeNull();

    // Expiry still cleans up toast cleanly
    act(() => {
      vi.advanceTimersByTime(1600);
    });
    expect(useAppStore.getState().toastNotifications).toEqual([]);
  });
});

describe('Issue #92 — Diagnostic floating overlays focus order, settings auto-close & VT13 clearance', () => {
  it('supports click-to-front focus ordering across VT13, Oscilloscope, and PositionIndicators strictly below modals, and closes settings on PositionIndicators open', async () => {
    useAppStore.getState().patchCapabilities({
      localEngineConnected: true,
      availableMcuBackends: ['qemu'],
    });
    useAppStore.getState().setScreen('arena');
    useAppStore.getState().setSelectedTeam('red');
    useAppStore.getState().setSelectedRobotId(3);
    useAppStore.getState().setControlSource('mcu');
    useAppStore.getState().openArenaEscModal();
    expect(useAppStore.getState().openOverlays.settings).toBe(true);

    const host = await mount(
      <>
        <Vt13Overlay isOpen />
        <OscilloscopeOverlay isOpen />
        <PositionIndicatorsOverlay isOpen />
      </>,
    );

    // Opening PositionIndicatorsOverlay automatically closes settings
    expect(useAppStore.getState().openOverlays.settings).toBe(false);

    const vt13 = host.querySelector<HTMLElement>('[data-vt13-dock]')!;
    const scope = host.querySelector<HTMLElement>('[data-scope-view]')!;
    const pos = host.querySelector<HTMLElement>('[data-position-indicators-view]')!;

    const readZ = (el: HTMLElement) => Number(el.style.zIndex);
    for (const el of [vt13, scope, pos]) {
      expect(readZ(el)).toBeGreaterThanOrEqual(Z_INDEX.diagnosticBase);
      expect(readZ(el)).toBeLessThanOrEqual(Z_INDEX.diagnosticMax);
      expect(readZ(el)).toBeLessThan(Z_INDEX.arenaAuxModal);
    }

    // Clicking VT13 brings it above Scope & PositionIndicators
    act(() => {
      vt13.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(readZ(vt13)).toBe(Z_INDEX.diagnosticMax);
    expect(readZ(vt13)).toBeGreaterThan(readZ(scope));
    expect(readZ(vt13)).toBeGreaterThan(readZ(pos));

    // Clicking Oscilloscope brings it to front
    act(() => {
      scope.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(readZ(scope)).toBe(Z_INDEX.diagnosticMax);
    expect(readZ(scope)).toBeGreaterThan(readZ(vt13));
    expect(readZ(scope)).toBeGreaterThan(readZ(pos));

    // Clicking PositionIndicators brings it to front
    act(() => {
      pos.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
    });
    expect(readZ(pos)).toBe(Z_INDEX.diagnosticMax);
    expect(readZ(pos)).toBeGreaterThan(readZ(scope));
    expect(readZ(pos)).toBeGreaterThan(readZ(vt13));
  });

  it('scales default VT13 dock compactly at 1440x900 to clear wheel_leg 0x0301 bottom RPM/PIECES labels', async () => {
    expect(computeVt13DockWidth(1440, 900)).toBe(276);
    expect(computeVt13DockWidth(1920, 1080)).toBe(368);
    expect(computeVt13DockWidth(1280, 720)).toBe(248);

    vi.stubGlobal('innerWidth', 1440);
    vi.stubGlobal('innerHeight', 900);
    const host = await mount(<Vt13Overlay isOpen />);
    const dock = host.querySelector<HTMLElement>('[data-vt13-dock]')!;
    expect(dock.getAttribute('data-vt13-dock-width')).toBe('276');
    expect(dock.style.bottom).toBe('44px');
    expect(dock.style.left).toBe('50%');
  });
});

describe('Issue #92 — Single-source isTextEntryTarget & capture-phase Escape + skipBlurCommitRef', () => {
  it('unifies INPUT/TEXTAREA/SELECT/contentEditable/role=textbox checks in isTextEntryTarget', () => {
    const textInput = document.createElement('input');
    textInput.type = 'text';
    const numInput = document.createElement('input');
    numInput.type = 'number';
    const rangeInput = document.createElement('input');
    rangeInput.type = 'range';
    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    const textarea = document.createElement('textarea');
    const select = document.createElement('select');
    const editableDiv = document.createElement('div');
    Object.defineProperty(editableDiv, 'isContentEditable', { value: true });
    const roleTextbox = document.createElement('div');
    roleTextbox.setAttribute('role', 'textbox');

    expect(isTextEntryTarget(textInput)).toBe(true);
    expect(isTextEntryTarget(numInput)).toBe(true);
    expect(isTextEntryTarget(textarea)).toBe(true);
    expect(isTextEntryTarget(select)).toBe(true);
    expect(isTextEntryTarget(select, { includeSelect: false })).toBe(false);
    expect(isEditableElement(select)).toBe(false);
    expect(isTextEntryTarget(editableDiv)).toBe(true);
    expect(isTextEntryTarget(roleTextbox)).toBe(true);
    expect(isTextEntryTarget(rangeInput)).toBe(false);
    expect(isTextEntryTarget(checkbox)).toBe(false);
    expect(isTextEntryTarget(null)).toBe(false);
  });

  it('skips focused text inputs in SettingsOverlay capture-phase Escape so SystemGeneralAndCacheTab cancels draft without closing Settings', async () => {
    const setRetentionSpy = vi.spyOn(offlineLogger, 'setRetentionDays').mockResolvedValue(0);
    vi.spyOn(offlineLogger, 'getStats').mockResolvedValue({
      totalRecords: 0,
      estimatedBytes: 0,
      maxBytes: 10 * 1024 * 1024,
      retentionDays: 7,
      currentLevel: 'Info',
      oldestTimestampMs: null,
      newestTimestampMs: null,
    });
    const onClose = vi.fn();
    useAppStore.getState().setScreen('menu');

    const host = await mount(<SettingsOverlay isOpen mode="system-preferences" onClose={onClose} />);
    const input = host.querySelector<HTMLInputElement>('[data-log-retention-input]')!;
    act(() => { input.focus(); });
    setInput(input, '45');
    dispatchKey('keydown', { key: 'Escape', code: 'Escape' }, input);

    expect(onClose).not.toHaveBeenCalled();
    expect(setRetentionSpy).not.toHaveBeenCalled();
    expect(input.value).toBe('7');
  });

  it('cancels RobotPrecisionRefereeMenu draft on Escape without committing on blur, and lets ValueEditorPopup handle Escape inside input', async () => {
    const onRefereeAction = vi.fn();
    const onCloseMenu = vi.fn();
    const snap = makeSnapshot();

    function Harness() {
      const api = useScoreboardPopovers(
        snap,
        { canManageRoom: true, canInspectTelemetry: true, controlsOnly: false, hudScale: 1 },
        { onRefereeAction },
      );
      return (
        <>
          <button
            type="button"
            data-open-val
            onClick={() => api.openValueEditorAt('red-gold', new DOMRect(10, 10, 80, 24))}
          />
          {api.popovers.valEditor && (
            <ValueEditorPopup
              snapshot={snap}
              valEditor={api.popovers.valEditor}
              onClose={api.popovers.onCloseValEditor}
              onDraftChange={api.popovers.onValDraftChange}
              onCommit={api.popovers.onCommitValEditor}
            />
          )}
          <RobotPrecisionRefereeMenu
            ctxMenu={{
              meta: {
                robotId: 3,
                slotNumber: 3,
                iconUrl: '',
                team: 'red',
                shortCode: 'R3',
                roleLabel: '步兵',
                fullLabel: '红 3 步兵',
                supportsLevel: true,
              },
              pos: { left: 20, top: 20 },
            }}
            unit={makeRobot({ hp: 150, maxHp: 200 })}
            onClose={onCloseMenu}
            onRefereeAction={onRefereeAction}
          />
        </>
      );
    }

    const host = await mount(<Harness />);

    // 1. RobotPrecisionRefereeMenu Escape cancels draft & skips blur commit
    const hpInput = host.querySelector<HTMLInputElement>('[data-param-input="ref-hp"]')!;
    act(() => { hpInput.focus(); });
    setInput(hpInput, '42');
    dispatchKey('keydown', { key: 'Escape', code: 'Escape' }, hpInput);
    expect(onRefereeAction).not.toHaveBeenCalled();
    expect(hpInput.value).toBe('150');
    expect(onCloseMenu).not.toHaveBeenCalled();

    // Enter commits exactly once (skipBlurCommitRef prevents duplicate blur commit)
    act(() => { hpInput.focus(); });
    setInput(hpInput, '120');
    dispatchKey('keydown', { key: 'Enter', code: 'Enter' }, hpInput);
    expect(onRefereeAction).toHaveBeenCalledTimes(1);
    expect(onRefereeAction).toHaveBeenCalledWith('set_hp', 3, 120);

    // 2. ValueEditorPopup input receives Escape directly (not swallowed by capture listener) and closes without committing
    onRefereeAction.mockClear();
    await click(host.querySelector('[data-open-val]'));
    const valInput = host.querySelector<HTMLInputElement>('[data-value-editor-popup] input')!;
    act(() => { valInput.focus(); });
    setInput(valInput, '9999');
    dispatchKey('keydown', { key: 'Escape', code: 'Escape' }, valInput);
    expect(host.querySelector('[data-value-editor-popup]')).toBeNull();
    expect(onRefereeAction).not.toHaveBeenCalled();
  });
});

describe('Issue #92 — useEscapeRouting, OfficialAuxPanelsHost, PlayerSettingsPanelView, supplyHotkeys & blur keys', () => {
  function EscapeHarness() {
    useEscapeRouting(vi.fn());
    return null;
  }

  it('never force-closes busy IdentityModal, uses [data-modal-close] LIFO in lobby without clicking arbitrary aria-label buttons, and skips hidden diagnostic flags when showRobotTools=false', async () => {
    // 1. Busy IdentityModal must NOT be force-closed by useEscapeRouting
    let resolveCreate!: (record: never) => void;
    useAppStore.getState().registerCommands({
      createIdentity: () => new Promise((r) => { resolveCreate = r as never; }),
    });
    useAppStore.getState().setScreen('menu');
    useAppStore.getState().openOverlay('identityModal');

    const host = await mount(
      <>
        <EscapeHarness />
        <IdentityModal defaultTab="create" />
      </>,
    );

    const createBtn = host.querySelector<HTMLButtonElement>('[data-identity-create-btn]')!;
    await click(createBtn);
    expect(host.querySelector('[data-identity-modal]')?.getAttribute('data-modal-busy')).toBe('true');

    dispatchKey('keydown', { key: 'Escape', code: 'Escape' });
    expect(useAppStore.getState().openOverlays.identityModal).toBe(true);

    // Finish busy -> Escape now closes IdentityModal cleanly
    await act(async () => {
      resolveCreate({
        version: 1,
        algorithm: 'Ed25519',
        publicPlayerId: '1111-2222-3333',
        displayName: 'Ace',
        publicKeyB64: 'pub',
        privateKeyB64: 'priv',
        identityCode: 'pem',
        createdAtIso: '2027-01-01T00:00:00.000Z',
      } as never);
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(host.querySelector('[data-identity-modal]')?.getAttribute('data-modal-busy')).toBeNull();
    dispatchKey('keydown', { key: 'Escape', code: 'Escape' });
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);

    // 2. Lobby sub-modal Escape clicks ONLY [data-modal-close] in LIFO order, NEVER arbitrary button[aria-label]
    useAppStore.getState().setScreen('lobby');
    const decoyCopySpy = vi.fn();
    const closeLowerSpy = vi.fn();
    const closeTopSpy = vi.fn();
    await mount(
      <>
        <EscapeHarness />
        <div className="fixed inset-0 z-50" role="dialog" aria-modal="true">
          <button type="button" aria-label="复制房间号" onClick={decoyCopySpy} />
          <button type="button" data-modal-close aria-label="关闭" onClick={closeLowerSpy} />
        </div>
        <div className="fixed inset-0 z-50" role="dialog" aria-modal="true">
          <button type="button" aria-label="帮助" onClick={decoyCopySpy} />
          <button type="button" data-modal-close aria-label="关闭顶层" onClick={closeTopSpy} />
        </div>
      </>,
    );
    dispatchKey('keydown', { key: 'Escape', code: 'Escape' });
    expect(decoyCopySpy).not.toHaveBeenCalled();
    expect(closeTopSpy).toHaveBeenCalledTimes(1);
    expect(closeLowerSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().screen).toBe('lobby');

    // 3. When showRobotTools === false (spectator), stale diagnostic flags are NOT silently consumed
    useAppStore.setState({
      screen: 'arena',
      selectedTeam: 'spectator',
      selectedRobotId: 0,
      openOverlays: {
        ...useAppStore.getState().openOverlays,
        oscilloscope: true,
        positionIndicators: true,
        vt13: true,
        settings: false,
      },
    });
    await mount(<EscapeHarness />);
    dispatchKey('keydown', { key: 'Escape', code: 'Escape' });
    expect(useAppStore.getState().openOverlays.settings).toBe(true);
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(true);

    // 4. When showRobotTools === true, Escape dismisses topmost focused diagnostic window first (LIFO)
    useAppStore.setState({
      screen: 'arena',
      selectedTeam: 'red',
      selectedRobotId: 3,
      openOverlays: {
        ...useAppStore.getState().openOverlays,
        settings: false,
        oscilloscope: true,
        positionIndicators: true,
        vt13: true,
      },
    });
    bringDiagnosticWindowToFront('oscilloscope');
    expect(getDiagnosticWindowZIndex('oscilloscope')).toBe(Z_INDEX.diagnosticMax);
    dispatchKey('keydown', { key: 'Escape', code: 'Escape' });
    expect(useAppStore.getState().openOverlays.oscilloscope).toBe(false);
    expect(useAppStore.getState().openOverlays.positionIndicators).toBe(true);
    expect(useAppStore.getState().openOverlays.vt13).toBe(true);
  });

  it('blocks OfficialAuxPanelsHost Tab/Backquote/F12 behind PlayerSettingsPanelView, ignores Ctrl+P in P panel, and closes BigMap cleanly with M/Shift+M after minimap ⤢ open', async () => {
    vi.useFakeTimers();
    const onCloseP = vi.fn();
    const toggleBigMapRef = createRef<() => void>();
    const snap = makeSnapshot();

    const host = await mount(
      <>
        <PlayerSettingsPanelView isOpen onClose={onCloseP} />
        <OfficialAuxPanelsHost
          snapshot={snap}
          localRobot={snap.robots[0]}
          isSpectator={false}
          toggleBigMapRef={toggleBigMapRef}
        />
      </>,
    );

    // Ctrl+P / Meta+P / Alt+P must NOT close PlayerSettingsPanelView
    dispatchKey('keydown', { key: 'p', code: 'KeyP', ctrlKey: true });
    dispatchKey('keydown', { key: 'p', code: 'KeyP', metaKey: true });
    dispatchKey('keydown', { key: 'p', code: 'KeyP', altKey: true });
    expect(onCloseP).not.toHaveBeenCalled();

    // Tab / Backquote / F12 while PlayerSettingsPanelView is open must NOT open OfficialAuxPanelsHost panels
    dispatchKey('keydown', { key: 'Tab', code: 'Tab' });
    dispatchKey('keydown', { key: '`', code: 'Backquote' });
    dispatchKey('keydown', { key: 'F12', code: 'F12' });
    expect(host.querySelector('[data-official-aux-panel]')).toBeNull();

    // Remount without PlayerSettingsPanelView to test minimap ⤢ -> M / Shift+M closing
    await mount(
      <OfficialAuxPanelsHost
        snapshot={snap}
        localRobot={snap.robots[0]}
        isSpectator={false}
        toggleBigMapRef={toggleBigMapRef}
      />,
    );

    // Open imperatively (minimap ⤢ button) -> wait > 320ms -> Shift+M & M both reliably close BigMap
    act(() => { toggleBigMapRef.current?.(); });
    expect(host.querySelector('[data-official-aux-panel="map"]')).not.toBeNull();
    act(() => { vi.advanceTimersByTime(600); });
    dispatchKey('keydown', { key: 'M', code: 'KeyM', shiftKey: true });
    expect(host.querySelector('[data-official-aux-panel="map"]')).toBeNull();

    // Re-open via minimap ⤢ button -> wait > 320ms -> plain M closes BigMap cleanly
    act(() => { toggleBigMapRef.current?.(); });
    expect(host.querySelector('[data-official-aux-panel="map"]')).not.toBeNull();
    act(() => { vi.advanceTimersByTime(600); });
    dispatchKey('keydown', { key: 'm', code: 'KeyM' });
    dispatchKey('keyup', { key: 'm', code: 'KeyM' });
    expect(host.querySelector('[data-official-aux-panel="map"]')).toBeNull();
  });

  it('blocks supplyHotkeys for playerSettings/quickGraphics/quickSim/bigMap and recognizes event.key === Escape', () => {
    const bindings = supplyBindings(NATIVE_KEY_BINDINGS);
    const ammoState = deriveSupplyModalsState({
      snapshot: makeSnapshot(),
      robot: makeRobot(),
      viewerTeam: 'red',
      activeModal: 'ammo',
      supplyAmount: 50,
      outOfCombatSeconds: 0,
    });

    // event.key === 'Escape' works even when event.code is empty
    const escKeyOnly = new KeyboardEvent('keydown', { key: 'Escape', code: '' });
    expect(supplyHotkey(escKeyOnly, bindings, ammoState, false)).toBe('close');

    // Blocking selectors prevent supply hotkeys from penetrating modals/popovers/BigMap
    expect(supplyShortcutBlocked()).toBe(false);
    for (const [attr, val] of [
      ['data-player-settings-panel', ''],
      ['data-quick-graphics-popover', ''],
      ['data-quick-sim-popover', ''],
      ['data-official-aux-panel', 'map'],
    ] as const) {
      const el = document.createElement('div');
      el.setAttribute(attr, val);
      document.body.appendChild(el);
      try {
        expect(supplyShortcutBlocked()).toBe(true);
      } finally {
        el.remove();
      }
    }
    expect(supplyShortcutBlocked()).toBe(false);
  });

  it('clears ArenaMouseInputStrip active key highlights on window blur and visibilitychange', async () => {
    const display = createArenaInputDisplayStore();
    const host = await mount(
      <ArenaMouseInputStrip
        inputDisplay={display}
        isArenaScreen
        anyModalOpen={false}
        keepCanvasOpaque
        canDriveKbMouse
      />,
    );

    dispatchKey('keydown', { key: 'w', code: 'KeyW' });
    dispatchKey('keydown', { key: 'd', code: 'KeyD' });
    expect(host.textContent).toContain('W D');

    // Alt-Tab window blur immediately clears stuck keys
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(host.textContent).not.toContain('W D');

    // Document hidden via visibilitychange also clears stuck keys
    dispatchKey('keydown', { key: 'a', code: 'KeyA' });
    expect(host.textContent).toContain('A');
    const hiddenSpy = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
    try {
      act(() => {
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(host.textContent).not.toContain('A');
    } finally {
      hiddenSpy.mockRestore();
    }
  });
});
