// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_RENDER_QUALITY,
  MatchStage,
  NATIVE_KEY_BINDINGS,
  type MatchSnapshot,
  type PlayerIdentityRecord,
  type RoomDirectoryEntry,
} from '@/contracts';
import {
  USER_PREFERENCES_STORAGE_KEY,
  clearUserPreferences,
  patchUserPreferences,
  readUserPreferences,
  resolveHydratedDirectParams,
} from '@/app/UserPreferencesStore';
import { APP_VERSION } from '@/net/ProtoCodec';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { DEFAULT_ROBOT_PARAMETERS } from '@/sim/types';
import { registerRuntimeCommands } from '@/app/runtime/RuntimeCommandRegistrar';
import { I18nProvider } from '@/i18n';
import { clearAllWebCachesPreservingIdentity } from '@/identity';
import { IDENTITY_STORAGE_KEY } from '@/identity/identityVault';
import { createInitialDataState, useAppStore } from '@/store/useAppStore';
import { PlayerSettingsPanelView } from '@/ui/arena/PlayerSettingsPanelView';
import { QuickGraphicsPopover } from '@/ui/arena/QuickGraphicsPopover';
import { QuickSimPopover } from '@/ui/arena/QuickSimPopover';
import { ControlHintStrip } from '@/ui/common/ControlHintStrip';
import { MinimapOverlay } from '@/ui/hud/MinimapOverlay';
import { SettlementOverlay } from '@/ui/hud/SettlementOverlay';
import { TopScoreboardBar } from '@/ui/hud/TopScoreboardBar';
import { BigMapOverlay } from '@/ui/hud/overlays/BigMapOverlay';
import { OfficialAuxPanelsHost } from '@/ui/hud/overlays/OfficialAuxPanelsHost';
import { RespawnCardModal } from '@/ui/hud/overlays/RespawnCardModal';
import { SupplyExchangeModals } from '@/ui/hud/overlays/SupplyExchangeModals';
import { computeAnchoredPos } from '@/ui/hud/scoreboard/scoreboardHelpers';
import { IdentityModal } from '@/ui/panels/IdentityModal';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import { JoinPasswordModal } from '@/ui/panels/lobby/JoinPasswordModal';
import { LobbyRoomBrowserView } from '@/ui/panels/lobby/LobbyRoomBrowserView';
import { SystemIdentityTab } from '@/ui/settings/SystemIdentityTab';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(
      React.createElement(
        I18nProvider,
        {
          language: 'zh-CN',
          loadDictionary: () => new Promise<Record<string, string>>(() => {}),
          children: node,
        },
      ),
    );
  });
  return hostEl;
}

function unmount(): void {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
}

function setNativeValue(el: HTMLInputElement | HTMLSelectElement, value: string): void {
  const proto =
    el instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function makeSnapshot(overrides: Partial<MatchSnapshot> = {}): MatchSnapshot {
  return {
    sequence: 1,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 300,
    elapsedSeconds: 120,
    redGold: 800,
    blueGold: 600,
    redBaseHp: 10000,
    blueBaseHp: 10000,
    redOutpostHp: 1000,
    blueOutpostHp: 1000,
    redScore: 1,
    blueScore: 0,
    redControl: 50,
    blueControl: 30,
    winnerTeam: 1,
    winReasonCode: 10,
    currentRound: 2,
    totalRounds: 3,
    robots: [],
    territories: [],
    rune: {
      angleRad: 0,
      direction: 1,
      redStage: 0,
      blueStage: 0,
      redLitMask: 0,
      blueLitMask: 0,
      redRemainingSec: 0,
      blueRemainingSec: 0,
      isLarge: false,
      isStopped: false,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 24,
    ...overrides,
  };
}

const SAMPLE_IDENTITY: PlayerIdentityRecord = {
  version: 1,
  algorithm: 'Ed25519',
  publicPlayerId: '4829-1034-7261',
  displayName: 'PrefsPilot',
  publicKeyB64: 'pub',
  privateKeyB64: 'priv',
  identityCode:
    '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIA==\n-----END PRIVATE KEY-----',
  createdAtIso: '2026-12-25T00:00:00.000Z',
};

const LOCKED_ROOM: RoomDirectoryEntry = {
  protocolVersion: APP_VERSION,
  roomCode: '778899',
  roomName: '密码测试房',
  format: '7V7',
  memberCount: 2,
  hasPassword: true,
};

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  window.localStorage.clear();
  clearUserPreferences();
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
});

afterEach(() => {
  unmount();
  vi.restoreAllMocks();
  window.localStorage.clear();
  useAppStore.getState().resetStore();
});

describe('Task 1: Tier-2 UserPreferencesStore F5 Round-Trip & Safety', () => {
  it('round-trips renderQuality, activeRenderBackendId, keyBindings, playerPrefs, directControlParams, MCU electrical params, and oscilloscope channels synchronously', () => {
    patchUserPreferences({
      renderQuality: {
        preset: 'ultra',
        renderScale: 1.25,
        shadows: false,
        bloom: false,
        msaa: false,
        rayTracing: true,
        maxFps: 120,
        cameraFovDeg: 82,
        mainImaging: {
          ...DEFAULT_RENDER_QUALITY.mainImaging,
          ispProfile: 'fpv-link',
          exposureEv: -0.75,
        },
        aimbotImaging: {
          ...DEFAULT_RENDER_QUALITY.aimbotImaging,
          exposureEv: -3.5,
          exposureMs: 1.4,
        },
      },
      activeRenderBackendId: 'three-webgl2',
      keyBindings: {
        moveForward: 'KeyI',
        spinTopCcw: 'KeyL',
      },
      playerPrefs: {
        sensitivity: 72,
        chassisPriority: 'power',
        weaponPriority: 'burst',
        uiPrefs: {
          showCrosshair: false,
          showMinimap: false,
          showCustomUi: false,
          videoOrientation: 'reversed',
        },
      },
      directControlParams: {
        directControlMoveSpeedMps: 4.8,
        wheelFriction: 1.85,
        superCapEnabled: false,
        projectileMuzzleSpeedMps: 28.5,
        heavyMuzzleSpeedMps: 16.3,
        heavySpeedRangeMps: 0.4,
        autoAimMode: 'both',
      },
      mcuSupplyVoltageV: 23.4,
      mcuBatteryResistanceMOhm: 65,
      oscilloscope: {
        selectedChannels: [
          { signalId: 'ref.0x0201.current_HP', visible: true, color: '#00D4FF' },
          { signalId: 'ref.0x0202.shooter_17mm_barrel_heat', visible: false, color: '#FF6B6B' },
        ],
        timebaseSec: 30,
        autoScale: false,
        normalize: true,
      },
    });

    const loaded = readUserPreferences();
    expect(loaded.version).toBe(1);
    expect(loaded.renderQuality).toMatchObject({
      preset: 'ultra',
      renderScale: 1.25,
      shadows: false,
      bloom: false,
      msaa: false,
      rayTracing: true,
      maxFps: 120,
      cameraFovDeg: 82,
    });
    expect(loaded.renderQuality?.mainImaging?.ispProfile).toBe('fpv-link');
    expect(loaded.renderQuality?.mainImaging?.exposureEv).toBe(-0.75);
    expect(loaded.renderQuality?.aimbotImaging?.exposureMs).toBe(1.4);
    expect(loaded.activeRenderBackendId).toBe('three-webgl2');
    expect(loaded.keyBindings).toMatchObject({ moveForward: 'KeyI', spinTopCcw: 'KeyL' });
    expect(loaded.playerPrefs).toMatchObject({
      sensitivity: 72,
      chassisPriority: 'power',
      weaponPriority: 'burst',
      uiPrefs: {
        showCrosshair: false,
        showMinimap: false,
        showCustomUi: false,
        videoOrientation: 'reversed',
      },
    });
    expect(loaded.directControlParams).toMatchObject({
      directControlMoveSpeedMps: 4.8,
      wheelFriction: 1.85,
      superCapEnabled: true,
      projectileMuzzleSpeedMps: 28.5,
      heavyMuzzleSpeedMps: 16.3,
      heavySpeedRangeMps: 0.4,
      autoAimMode: 'both',
    });
    expect(loaded.mcuSupplyVoltageV).toBe(23.4);
    expect(loaded.mcuBatteryResistanceMOhm).toBe(65);
    expect(loaded.oscilloscope).toEqual({
      selectedChannels: [
        { signalId: 'ref.0x0201.current_HP', visible: true, color: '#00D4FF' },
        { signalId: 'ref.0x0202.shooter_17mm_barrel_heat', visible: false, color: '#FF6B6B' },
      ],
      timebaseSec: 30,
      autoScale: false,
      normalize: true,
    });
  });

  it('safely validates & clamps corrupt/partial/out-of-range JSON without throwing on boot', () => {
    window.localStorage.setItem(USER_PREFERENCES_STORAGE_KEY, '{not-valid-json');
    expect(readUserPreferences()).toEqual({ version: 1 });

    window.localStorage.setItem(
      USER_PREFERENCES_STORAGE_KEY,
      JSON.stringify({
        version: 1,
        renderQuality: {
          preset: 'invalid-preset',
          renderScale: 99,
          maxFps: -50,
          cameraFovDeg: 250,
          shadows: 'yes',
        },
        activeRenderBackendId: 'unknown-backend',
        playerPrefs: {
          sensitivity: 999,
          uiPrefs: { videoOrientation: 'upside-down', showMinimap: false },
        },
        directControlParams: {
          directControlMoveSpeedMps: 0.01,
          wheelFriction: 50,
        },
        mcuSupplyVoltageV: 100,
        mcuBatteryResistanceMOhm: -20,
        oscilloscope: {
          timebaseSec: 999,
          selectedChannels: [{ signalId: '', visible: true, color: '#fff' }, { signalId: 'ok.ch', visible: false, color: '#0f0' }],
        },
      }),
    );

    const safe = readUserPreferences();
    expect(safe.renderQuality?.preset).toBeUndefined();
    expect(safe.renderQuality?.renderScale).toBe(1.5);
    expect(safe.renderQuality?.maxFps).toBe(0);
    expect(safe.renderQuality?.cameraFovDeg).toBe(105);
    expect(safe.renderQuality?.shadows).toBeUndefined();
    expect(safe.activeRenderBackendId).toBeUndefined();
    expect(safe.playerPrefs?.sensitivity).toBe(100);
    expect(safe.playerPrefs?.uiPrefs?.videoOrientation).toBeUndefined();
    expect(safe.playerPrefs?.uiPrefs?.showMinimap).toBe(false);
    expect(safe.directControlParams?.directControlMoveSpeedMps).toBe(0.5);
    expect(safe.directControlParams?.wheelFriction).toBe(3.0);
    expect(safe.mcuSupplyVoltageV).toBe(26);
    expect(safe.mcuBatteryResistanceMOhm).toBe(0);
    expect(safe.oscilloscope?.timebaseSec).toBe(120);
    expect(safe.oscilloscope?.selectedChannels).toEqual([
      { signalId: 'ok.ch', visible: false, color: '#0f0' },
    ]);
  });

  it('ignores retired renderer controls when reading a saved profile', () => {
    window.localStorage.setItem(USER_PREFERENCES_STORAGE_KEY, JSON.stringify({
      version: 1,
      robotAppearance: { plateFinish: 'amber' },
      renderQuality: {
        gpuPreference: 'low-power',
        simulatedRayTracing: true,
        mainImaging: { ispProfile: 'custom', gamma: 1.1 },
      },
    }));
    const saved = readUserPreferences();
    expect(saved).not.toHaveProperty('robotAppearance');
    expect(saved.renderQuality).not.toHaveProperty('gpuPreference');
    expect(saved.renderQuality).not.toHaveProperty('simulatedRayTracing');
    expect(saved.renderQuality?.mainImaging).toMatchObject({ ispProfile: 'clean', gamma: 1.1 });
  });

  it('persists useAppStore mutations and hydrates renderQuality, activeRenderBackendId & keyBindings synchronously at t=0 on F5', () => {
    const store = useAppStore.getState();
    store.patchRenderQuality({
      preset: 'medium',
      renderScale: 0.75,
      bloom: false,
      maxFps: 120,
      cameraFovDeg: 90,
    });
    store.setActiveRenderBackendId('three-webgl2');
    store.setKeyBinding('moveForward', 'KeyU');

    // Simulate synchronous cold F5 boot hydration (`createInitialDataState(true)`)
    const hydrated = createInitialDataState(true);
    expect(hydrated.renderQuality.preset).toBe('medium');
    expect(hydrated.renderQuality.renderScale).toBe(0.75);
    expect(hydrated.renderQuality.bloom).toBe(false);
    expect(hydrated.renderQuality.maxFps).toBe(120);
    expect(hydrated.renderQuality.cameraFovDeg).toBe(90);
    expect(hydrated.activeRenderBackendId).toBe('three-webgl2');
    expect(hydrated.keyBindings.moveForward).toBe('KeyU');

    // Reset keybindings persists default back to storage
    useAppStore.getState().resetKeyBindings();
    const afterReset = createInitialDataState(true);
    expect(afterReset.keyBindings.moveForward).toBe(NATIVE_KEY_BINDINGS.moveForward);
  });

  it('wipes simmaster.prefs.v1 on Clear Cache while strictly preserving Tier-1 Ed25519 identity', async () => {
    const protectedKey = IDENTITY_STORAGE_KEY;
    window.localStorage.setItem(protectedKey, JSON.stringify(SAMPLE_IDENTITY));
    patchUserPreferences({
      activeRenderBackendId: 'three-webgl2',
      playerPrefs: { sensitivity: 88 },
    });
    expect(window.localStorage.getItem(USER_PREFERENCES_STORAGE_KEY)).not.toBeNull();

    const res = await clearAllWebCachesPreservingIdentity({
      caches: null,
      indexedDB: null,
      serviceWorker: null,
    });

    expect(res.identityPreserved).toBe(true);
    expect(res.removedLocalStorageKeys).toContain(USER_PREFERENCES_STORAGE_KEY);
    expect(window.localStorage.getItem(USER_PREFERENCES_STORAGE_KEY)).toBeNull();
    expect(window.localStorage.getItem(protectedKey)).not.toBeNull();
  });

  it('hydrates and persists PlayerSettingsPanelView, QuickSimPopover, and OscilloscopeOverlay across unmount/remount (F5)', () => {
    // 1. PlayerSettingsPanelView round-trip
    const c1 = mount(React.createElement(PlayerSettingsPanelView, { isOpen: true, onClose: () => {} }));
    const sensSlider = c1.querySelector<HTMLInputElement>('input[aria-label="控制灵敏度"]')!;
    setNativeValue(sensSlider, '64');
    const minimapSelect = c1.querySelector<HTMLSelectElement>('select[aria-label="小地图设置"]')!;
    setNativeValue(minimapSelect, 'hide');
    unmount();

    const onSensHydrate = vi.fn();
    const onUiHydrate = vi.fn();
    const c2 = mount(
      React.createElement(PlayerSettingsPanelView, {
        isOpen: true,
        onClose: () => {},
        onSensitivityChange: onSensHydrate,
        onUiPrefsChange: onUiHydrate,
      }),
    );
    expect(onSensHydrate).toHaveBeenCalledWith(64);
    expect(onUiHydrate).toHaveBeenCalledWith(expect.objectContaining({ showMinimap: false }));
    expect(c2.querySelector<HTMLInputElement>('input[aria-label="控制灵敏度"]')?.value).toBe('64');
    expect(c2.querySelector<HTMLSelectElement>('select[aria-label="小地图设置"]')?.value).toBe('hide');
    unmount();

    // 2. QuickSimPopover round-trip (direct control params + MCU voltage/resistance)
    patchUserPreferences({
      directControlParams: { directControlMoveSpeedMps: 5.2, projectileMuzzleSpeedMps: 29.0 },
      mcuSupplyVoltageV: 22.8,
      mcuBatteryResistanceMOhm: 72,
    });
    const simDirectEl = mount(
      React.createElement(QuickSimPopover, { onClose: () => {}, controlSourceOverride: 'direct' }),
    );
    const directInputVals = Array.from(
      simDirectEl.querySelectorAll<HTMLInputElement>('input[type="text"]'),
    ).map((i) => i.value);
    expect(directInputVals).toContain('5.2');
    expect(directInputVals).toContain('29.0');
    unmount();

    const simMcuEl = mount(
      React.createElement(QuickSimPopover, { onClose: () => {}, controlSourceOverride: 'mcu' }),
    );
    const mcuInputVals = Array.from(
      simMcuEl.querySelectorAll<HTMLInputElement>('input[type="text"]'),
    ).map((i) => i.value);
    expect(mcuInputVals).toContain('22.8');
    expect(mcuInputVals).toContain('72');
    unmount();

    // 3. OscilloscopeOverlay round-trip (channels + timebase + autoScale + normalize)
    const scopeEl1 = mount(React.createElement(OscilloscopeOverlay, { isOpen: true }));
    act(() => {
      scopeEl1
        .querySelector('[data-scope-add-field="stage_remain_time"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const btn30s = Array.from(scopeEl1.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '30s',
    )!;
    act(() => {
      btn30s.click();
    });
    unmount();

    const scopeEl2 = mount(React.createElement(OscilloscopeOverlay, { isOpen: true }));
    expect(scopeEl2.querySelector('[data-scope-channel="stage_remain_time"]')).not.toBeNull();
    expect(readUserPreferences().oscilloscope?.timebaseSec).toBe(30);
    unmount();
  });

  it('uses updated direct-control mobility defaults (3.5 m/s, 12.5 rad/s, 24 m/s², 100 rad/s²) on fresh load and drive reset', () => {
    clearUserPreferences();
    expect(DEFAULT_ROBOT_PARAMETERS.directControlMoveSpeedMps).toBe(3.5);
    expect(DEFAULT_ROBOT_PARAMETERS.directControlSpinRateRadS).toBe(12.5);
    expect(DEFAULT_ROBOT_PARAMETERS.directControlMoveAccelMps2).toBe(24.0);
    expect(DEFAULT_ROBOT_PARAMETERS.directControlSpinAccelRadS2).toBe(100.0);

    const hydrated = resolveHydratedDirectParams(undefined);
    expect(hydrated.directControlMoveSpeedMps).toBe(3.5);
    expect(hydrated.directControlSpinRateRadS).toBe(12.5);
    expect(hydrated.directControlMoveAccelMps2).toBe(24.0);
    expect(hydrated.directControlSpinAccelRadS2).toBe(100.0);

    // Fresh load in QuickSimPopover displays default values
    const freshEl = mount(
      React.createElement(QuickSimPopover, { onClose: () => {}, controlSourceOverride: 'direct' }),
    );
    const freshDriveCard = freshEl.querySelector('[data-sim-card="drive"]')!;
    const freshVals = Array.from(
      freshDriveCard.querySelectorAll<HTMLInputElement>('input[type="text"]'),
    ).map((i) => i.value);
    expect(freshVals.slice(0, 4)).toEqual(['3.5', '12.5', '24', '100']);
    unmount();

    // Custom saved params -> clicking 恢复默认 restores exact defaults
    patchUserPreferences({
      directControlParams: {
        directControlMoveSpeedMps: 5.0,
        directControlSpinRateRadS: 20.0,
        directControlMoveAccelMps2: 40,
        directControlSpinAccelRadS2: 200,
      },
    });
    const onDirectParamsChange = vi.fn();
    const customEl = mount(
      React.createElement(QuickSimPopover, {
        onClose: () => {},
        controlSourceOverride: 'direct',
        onDirectParamsChange,
      }),
    );
    const customDriveCard = customEl.querySelector('[data-sim-card="drive"]')!;
    const resetBtn = Array.from(customDriveCard.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === '恢复默认',
    )!;
    act(() => {
      resetBtn.click();
    });
    const resetVals = Array.from(
      customDriveCard.querySelectorAll<HTMLInputElement>('input[type="text"]'),
    ).map((i) => i.value);
    expect(resetVals.slice(0, 4)).toEqual(['3.5', '12.5', '24', '100']);
    expect(onDirectParamsChange).toHaveBeenCalledWith(
      expect.objectContaining({
        directControlMoveSpeedMps: 3.5,
        directControlSpinRateRadS: 12.5,
        directControlMoveAccelMps2: 24.0,
        directControlSpinAccelRadS2: 100.0,
      }),
    );
    unmount();
  });
});

describe('Task 2: Novice Mouse-Only UX P0/P1 Sweep', () => {
  it('makes Arena ControlHintStrip chips clickable (P 登录战车 / O 补给 / H 兑换 / M 大地图) and MinimapOverlay ⤢ opens BigMapOverlay', async () => {
    const capturedCodes: string[] = [];
    const onKey = (e: KeyboardEvent) => capturedCodes.push(e.code);
    window.addEventListener('keydown', onKey);
    try {
      // Spectator mode: clicking [P] 登录战车 opens playerSettings directly in store
      const specStrip = mount(
        React.createElement(ControlHintStrip, { context: 'arena', cameraMode: 3, isSpectator: true }),
      );
      const loginChip = specStrip.querySelector<HTMLButtonElement>('[data-hint-chip="login-robot"]');
      expect(loginChip).not.toBeNull();
      expect(loginChip!.tagName).toBe('BUTTON');
      act(() => {
        loginChip!.click();
      });
      expect(useAppStore.getState().openOverlays.playerSettings).toBe(true);
      unmount();

      // Player FPV mode: [O] 补给, [H] 兑换, [M] 大地图 are genuine clickable <button>s backed by explicit callbacks (no fake KeyboardEvents)
      const onOpenSupply = vi.fn();
      const onOpenExchange = vi.fn();
      const onToggleBigMap = vi.fn();
      const fpvStrip = mount(
        React.createElement(ControlHintStrip, {
          context: 'arena',
          cameraMode: 1,
          isSpectator: false,
          onOpenSupply,
          onOpenExchange,
          onToggleBigMap,
        }),
      );
      for (const attr of ['supply', 'exchange', 'bigmap', 'player-settings']) {
        const btn = fpvStrip.querySelector<HTMLButtonElement>(`[data-hint-chip="${attr}"]`);
        expect(btn).not.toBeNull();
        expect(btn!.tagName).toBe('BUTTON');
      }
      act(() => {
        fpvStrip.querySelector<HTMLButtonElement>('[data-hint-chip="supply"]')!.click();
        fpvStrip.querySelector<HTMLButtonElement>('[data-hint-chip="exchange"]')!.click();
        fpvStrip.querySelector<HTMLButtonElement>('[data-hint-chip="bigmap"]')!.click();
      });
      expect(onOpenSupply).toHaveBeenCalledTimes(1);
      expect(onOpenExchange).toHaveBeenCalledTimes(1);
      expect(onToggleBigMap).toHaveBeenCalledTimes(1);
      expect(capturedCodes).toEqual([]);
      unmount();

      // MinimapOverlay ⤢ button opens BigMapOverlay via OfficialAuxPanelsHost
      const snap = makeSnapshot();
      const toggleBigMapRef = React.createRef<() => void>();
      const mapHost = mount(
        React.createElement(
          React.Fragment,
          null,
          React.createElement(MinimapOverlay, {
            snapshot: snap,
            viewerTeam: 'red',
            assistInfoEnhanced: true,
            robots: [],
            onToggleBigMap: () => toggleBigMapRef.current?.(),
          }),
          React.createElement(OfficialAuxPanelsHost, {
            snapshot: snap,
            toggleBigMapRef,
            localRobot: undefined,
            isSpectator: true,
          }),
        ),
      );
      const expandMapBtn = mapHost.querySelector<HTMLButtonElement>('[data-minimap-bigmap-btn]');
      expect(expandMapBtn).not.toBeNull();
      act(() => {
        expandMapBtn!.click();
      });
      expect(capturedCodes).toEqual([]);
      expect(mapHost.querySelector('[data-official-aux-panel="map"]')).not.toBeNull();

      // Mutual exclusion: [data-room-popover] present dismisses BigMapOverlay
      const fakeRoomPopover = document.createElement('div');
      fakeRoomPopover.setAttribute('data-room-popover', '');
      document.body.appendChild(fakeRoomPopover);
      await act(async () => {
        window.dispatchEvent(new MouseEvent('click', { bubbles: true }));
        await Promise.resolve();
      });
      expect(mapHost.querySelector('[data-official-aux-panel="map"]')).toBeNull();
      fakeRoomPopover.remove();
    } finally {
      window.removeEventListener('keydown', onKey);
    }
  });

  it('keeps JoinPasswordModal open with inline error on wrong password, supports Enter/Escape/click-outside, and prevents duplicate lobby joins', async () => {
    useAppStore.getState().setIdentity(SAMPLE_IDENTITY);
    const fakeMp = {
      joinDirectoryRoom: vi.fn().mockRejectedValue(new Error('房间密码错误')),
    };
    registerRuntimeCommands({
      session: {} as never,
      assets: {} as never,
      multiplayer: fakeMp as never,
      engineBridge: {} as never,
      registerCustomPackage: vi.fn(),
      switchArenaPreview: vi.fn().mockResolvedValue(undefined),
      startSoloSession: vi.fn().mockResolvedValue(undefined),
      joinRoomByCode: vi.fn().mockResolvedValue(undefined),
    });

    const onClose = vi.fn();
    const el = mount(React.createElement(JoinPasswordModal, { room: LOCKED_ROOM, onClose }));
    const input = el.querySelector<HTMLInputElement>('[data-join-password-input]')!;
    setNativeValue(input, 'wrong-pass');

    // Enter submits and keeps modal open with localized inline error
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(onClose).not.toHaveBeenCalled();
    const pwdAlert = el.querySelector('[data-join-password-error]');
    expect(pwdAlert?.textContent).toContain('房间密码错误');
    expect(pwdAlert?.getAttribute('data-error-kind')).toBe('warning');
    expect(pwdAlert?.className).toContain('#F6C84C');
    expect(pwdAlert?.className).not.toContain('#E63946');

    // Escape closes even when input is focused
    act(() => {
      input.focus();
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    // Backdrop click-outside also closes
    const backdrop = el.querySelector<HTMLElement>('[data-join-password-modal]')!;
    act(() => {
      backdrop.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
    unmount();

    // LobbyRoomBrowserView joiningKey disables duplicate join clicks while request is in flight
    let resolveJoin!: () => void;
    const pendingJoin = vi.fn(() => new Promise<void>((r) => { resolveJoin = r; }));
    useAppStore.getState().registerCommands({ joinRoom: pendingJoin });
    useAppStore.getState().setRooms([{ ...LOCKED_ROOM, roomCode: '778898', hasPassword: false }]);
    const lobby = mount(
      React.createElement(LobbyRoomBrowserView, {
        copiedKey: null,
        onCopyText: () => {},
        onRequestRoomPassword: () => {},
      }),
    );
    const joinBtn = lobby.querySelector<HTMLButtonElement>('[data-lobby-join-room="778898"]')!;
    act(() => {
      joinBtn.click();
      joinBtn.click();
    });
    expect(pendingJoin).toHaveBeenCalledTimes(1);
    expect(joinBtn.disabled).toBe(true);
    await act(async () => {
      resolveJoin();
      await Promise.resolve();
    });
    expect(joinBtn.disabled).toBe(false);

    // Join rejection (locked room) emits 'warning', while critical network/transport failure emits 'error'
    act(() => {
      useAppStore.getState().clearToasts();
      useAppStore.getState().registerCommands({
        joinRoom: vi.fn().mockRejectedValue(new Error('房间已关闭加入')),
      });
    });
    await act(async () => {
      joinBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useAppStore.getState().toastNotifications.at(-1)?.kind).toBe('warning');

    act(() => {
      useAppStore.getState().clearToasts();
      useAppStore.getState().registerCommands({
        joinRoom: vi.fn().mockRejectedValue(new Error('WebSocket disconnected')),
      });
    });
    await act(async () => {
      joinBtn.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(useAppStore.getState().toastNotifications.at(-1)?.kind).toBe('error');
  });

  it('supports click-outside & explicit × dismiss, clamps scoreboard menu & oscilloscope above ControlHintStrip, and localizes stray English tokens', () => {
    const snap = makeSnapshot();

    // BigMapOverlay backdrop click-outside dismiss
    const closeBigMap = vi.fn();
    const bm = mount(
      React.createElement(BigMapOverlay, {
        snapshot: snap,
        viewerTeam: 'red',
        assistInfoEnhanced: true,
        robots: [],
        onClose: closeBigMap,
      }),
    );
    act(() => {
      bm.querySelector('[data-official-aux-panel="map"]')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(closeBigMap).toHaveBeenCalledTimes(1);
    unmount();

    // SupplyExchangeModals H Remote Exchange ignores backdrop click and dismisses via × / official bottom hint / silent Escape
    const onModalChange = vi.fn();
    const seated = new RefereeEngine2027('rmuc2027_7v7').getSnapshot();
    const se = mount(
      React.createElement(SupplyExchangeModals, {
        snapshot: { ...snap, robots: seated.robots },
        robot: seated.robots.find((r) => r.robotId === 3),
        viewerTeam: 'red',
        activeModal: 'hp',
        onModalChange,
      }),
    );
    act(() => {
      se.querySelector('[data-supply-backdrop="hp"]')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true }),
      );
    });
    expect(onModalChange).not.toHaveBeenCalled();
    expect(se.querySelector('[data-remote-exchange-close-btn]')).not.toBeNull();
    const hintCloseBtn = se.querySelector<HTMLButtonElement>('[data-remote-exchange-hint-close]')!;
    expect(hintCloseBtn.textContent).toBe('按"H"关闭远程兑换面板');
    act(() => {
      hintCloseBtn.click();
    });
    expect(onModalChange).toHaveBeenCalledWith('none');
    unmount();

    // IdentityModal backdrop click-outside dismiss & softened heading
    const closeId = vi.fn();
    const idEl = mount(React.createElement(IdentityModal, { isOpen: true, onClose: closeId }));
    expect(idEl.textContent).toContain('选手身份与备份');
    act(() => {
      idEl.querySelector('[data-identity-modal]')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(closeId).toHaveBeenCalledTimes(1);
    unmount();

    // Scoreboard vertical clamping at 1280x720
    Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
    Object.defineProperty(window, 'innerHeight', { value: 720, configurable: true });
    const clampedPos = computeAnchoredPos(new DOMRect(600, 620, 60, 40), 276, 420);
    expect(clampedPos.top + 420).toBeLessThanOrEqual(720 - 44);

    // Oscilloscope bottom clearance >= 44px on small viewport resize
    const scopeEl = mount(React.createElement(OscilloscopeOverlay, { isOpen: true }));
    Object.defineProperty(window, 'innerHeight', { value: 600, configurable: true });
    act(() => {
      window.dispatchEvent(new Event('resize'));
    });
    const view = scopeEl.querySelector<HTMLElement>('[data-scope-view]')!;
    const topPx = parseFloat(view.style.top);
    const heightPx = parseFloat(view.style.height);
    expect(topPx + heightPx).toBeLessThanOrEqual(600 - 44);
    unmount();

    // Localized Chinese copy checks
    const gfxHtml = renderToStaticMarkup(
      React.createElement(QuickGraphicsPopover, { onClose: () => {} }),
    );
    expect(gfxHtml).not.toContain('绘制调用');
    expect(gfxHtml).not.toContain('Draw Calls');

    mount(
      React.createElement(SettlementOverlay, { snapshot: snap, viewerTeam: 'red', stageOverride: 2 }),
    );
    const settleText = document.body.querySelector('[data-settlement-overlay]')?.textContent ?? '';
    expect(settleText).toContain('第 2/3 局');
    expect(settleText).toContain('比赛用时');
    expect(settleText).not.toContain('Round Duration');
    unmount();

    const sbHtml = renderToStaticMarkup(
      React.createElement(TopScoreboardBar, {
        snapshot: snap,
        viewerTeam: 'spectator',
        renderStats: {
          backendId: 'three-webgpu',
          backendBadge: 'WebGPU',
          gpuName: 'GPU',
          fps: 60,
          frameTimeMs: 16.6,
          drawCalls: 10,
          triangles: 1000,
          activeArenaId: 'rmuc2027_7v7',
        },
        perf: {
          worldTimeScale: 1,
          localRobotTimeScale: 1,
          physicsStepMs: 2,
          physicsHz: 200,
          isLocalSlowdownActive: false,
          engineBackend: 'mujoco-wasm',
        },
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    expect(sbHtml).toContain('第 2/3 局');
    expect(sbHtml).not.toContain('Round 2/3');

    const respawnHtml = renderToStaticMarkup(
      React.createElement(RespawnCardModal, {
        is7v7: true,
        timedRespawn: true,
        respawnCost: 180,
        respawnRemaining: 8,
        respawnReady: false,
        respawnPct: 40,
        canBuyImmediateRespawn: true,
      }),
    );
    expect(respawnHtml).toContain('提示');
    expect(respawnHtml).not.toContain('>TIPS<');

    const sysIdHtml = renderToStaticMarkup(
      React.createElement(SystemIdentityTab, { onCopyText: async () => true }),
    );
    expect(sysIdHtml).toContain('选手身份与备份');
  });
});
