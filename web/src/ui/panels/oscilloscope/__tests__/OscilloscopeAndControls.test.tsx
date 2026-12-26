// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MatchStage, type MatchSnapshot } from '@/contracts';
import { useAppStore } from '@/store';
import { TacticalNumberSlider } from '@/ui/common/TacticalNumberSlider';
import { DEFAULT_DESKTOP_RELEASES_URL } from '@/app/desktopHandoff';
import {
  DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE,
  DesktopClientHoverTip,
} from '@/ui/common/DesktopClientHoverTip';
import {
  Robot3dMarkerOverlay,
  projectRobotMarkerWireframesTo2D,
  projectRobotMarkersTo2D,
} from '@/ui/hud/Robot3dMarkerOverlay';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import {
  ROBOT_ORIGIN_MARKER_ID,
  clearMarkers,
  getSelectedMarkerIds,
  getShowRobotOrigin,
  resolveManifestMarkers,
  toggleMarker,
  toggleRobotOrigin,
} from '@/ui/panels/oscilloscope/markerSelectionStore';
import {
  DEFAULT_SCOPE_SIGNAL_IDS,
  SCOPE_CATEGORIES,
  SCOPE_CHANNEL_PALETTE,
  SCOPE_PACKETS,
  allocateChannelColor,
  deriveLiveRefereeValues,
  getPacketsForCategory,
  getRefereeSignalById,
  getSignalsForPacket,
  resolveSampleSignalValue,
} from '@/ui/panels/oscilloscope/refereeSignalCatalog';

// Enable React 19 act environment for jsdom
(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setNativeInputValue(
  input: HTMLInputElement | HTMLSelectElement,
  value: string,
): void {
  const proto =
    input instanceof HTMLSelectElement
      ? HTMLSelectElement.prototype
      : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
  input.dispatchEvent(new Event('change', { bubbles: true }));
}

function createMockCanvas2dContext() {
  const strokedColors: string[] = [];
  let currentStrokeStyle = '';
  const ctx = {
    get strokeStyle() {
      return currentStrokeStyle;
    },
    set strokeStyle(v: string) {
      currentStrokeStyle = v;
    },
    fillStyle: '',
    lineWidth: 1,
    lineJoin: 'miter',
    lineCap: 'butt',
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    setTransform: vi.fn(),
    fillRect: vi.fn(),
    beginPath: vi.fn(),
    moveTo: vi.fn(),
    lineTo: vi.fn(),
    rect: vi.fn(),
    clip: vi.fn(),
    save: vi.fn(),
    restore: vi.fn(),
    arc: vi.fn(),
    fill: vi.fn(),
    fillText: vi.fn(),
    setLineDash: vi.fn(),
    stroke: vi.fn(() => {
      strokedColors.push(currentStrokeStyle);
    }),
  };
  return { ctx, strokedColors };
}

function createSampleMatchSnapshot(): MatchSnapshot {
  return {
    sequence: 42,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 315.5,
    elapsedSeconds: 104.5,
    redGold: 420,
    blueGold: 310,
    redBaseHp: 4920,
    blueBaseHp: 4680,
    redOutpostHp: 1450,
    blueOutpostHp: 1200,
    redScore: 12,
    blueScore: 9,
    redControl: 68,
    blueControl: 32,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 1,
    robots: [
      {
        robotId: 3,
        team: 'red',
        profileId: 'wheel_leg',
        hp: 188,
        maxHp: 200,
        level: 2,
        experience: 140,
        ammoRemaining: 84,
        ammoReserve: 160,
        currentHeat: 38.5,
        heatLimit: 120,
        coolingRate: 24,
        chassisPowerWatts: 62.4,
        chassisPowerLimitWatts: 80,
        superCapEnergyRatio: 0.75,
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
        inSupplyZone: false,
        damageDealt: 340,
        kills: 1,
        rfidMask1: 1,
        rfidMask2: 0,
        outOfCombatSeconds: 0,
        buffs: [{ kind: 5, value: 50, remainingSeconds: 12, totalSeconds: 30 }],
      },
    ],
    territories: [],
    rune: {
      angleRad: 0.4,
      direction: 1,
      redStage: 1,
      blueStage: 0,
      redLitMask: 0,
      blueLitMask: 0,
      redRemainingSec: 0,
      blueRemainingSec: 0,
      isLarge: false,
      isStopped: false,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 24.8,
  };
}

describe('TacticalNumberSlider', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('renders single-row cyan slider + manual numeric input, clamps on Enter/blur, cancels on Escape, and stops key propagation', () => {
    const onChange = vi.fn();
    const parentKeyDown = vi.fn();

    act(() => {
      root.render(
        <div onKeyDown={parentKeyDown}>
          <TacticalNumberSlider
            label="主视角曝光"
            value={0.5}
            min={-6}
            max={3}
            step={0.1}
            unit="EV"
            onChange={onChange}
          />
        </div>,
      );
    });

    const row = container.querySelector('[data-tactical-number-slider]')!;
    expect(row).toBeTruthy();
    expect(row.className).toContain('flex-nowrap');
    expect(row.innerHTML).toContain('#00D4FF');
    expect(row.innerHTML).not.toContain('#F4A261');

    const range = container.querySelector('input[type="range"]') as HTMLInputElement;
    const textInput = container.querySelector('input[type="text"]') as HTMLInputElement;
    expect(range).toBeTruthy();
    expect(textInput).toBeTruthy();
    expect(textInput.value).toBe('0.5');
    expect(container.textContent).toContain('EV');

    // Range drag updates immediately
    act(() => {
      setNativeInputValue(range, '1.2');
    });
    expect(onChange).toHaveBeenLastCalledWith(1.2);

    // Focus -> type out-of-range value -> Enter clamps to max (3.0) and stops propagation
    act(() => {
      textInput.focus();
      setNativeInputValue(textInput, '99.4');
    });
    expect(textInput.value).toBe('99.4');

    act(() => {
      textInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }),
      );
    });
    expect(onChange).toHaveBeenLastCalledWith(3);
    expect(parentKeyDown).not.toHaveBeenCalled();

    // Focus -> type below min -> blur clamps to min (-6.0)
    act(() => {
      textInput.focus();
      setNativeInputValue(textInput, '-25');
    });
    act(() => {
      textInput.blur();
    });
    expect(onChange).toHaveBeenLastCalledWith(-6);

    // Focus -> type draft -> Escape cancels without firing onChange and stops propagation
    onChange.mockClear();
    act(() => {
      textInput.focus();
      setNativeInputValue(textInput, '2.2');
    });
    act(() => {
      textInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });
    expect(onChange).not.toHaveBeenCalled();
    expect(textInput.value).toBe('0.5');
    expect(parentKeyDown).not.toHaveBeenCalled();

    // Typing digits also stops propagation to parent game-hotkey listeners
    act(() => {
      textInput.dispatchEvent(
        new KeyboardEvent('keydown', { key: '1', code: 'Digit1', bubbles: true }),
      );
    });
    expect(parentKeyDown).not.toHaveBeenCalled();
  });
});

describe('DesktopClientHoverTip', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    useAppStore.getState().resetStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.useRealTimers();
  });

  it('opens on hover, stays open across grace delay into popover, invokes wakeup and opens Releases download page with toast', () => {
    const wakeupSpy = vi.fn();
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    useAppStore.getState().registerCommands({ wakeupLocalEngine: wakeupSpy });

    act(() => {
      root.render(
        <DesktopClientHoverTip featureLabel="真单片机仿真" graceDelayMs={150}>
          <button type="button" disabled>
            本地真单片机
          </button>
        </DesktopClientHoverTip>,
      );
    });

    const wrapper = container.querySelector('[data-desktop-hover-tip]')!;
    expect(container.querySelector('[data-desktop-hover-popover]')).toBeNull();

    // Mouse enters trigger -> opens popover
    act(() => {
      wrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const popover = container.querySelector('[data-desktop-hover-popover]')!;
    expect(popover).toBeTruthy();
    expect(popover.textContent).toContain('真单片机仿真');
    expect(popover.textContent).toContain('启动桌面端');
    expect(popover.textContent).toContain('下载桌面端');

    // Mouse leaves trigger, enters popover within grace delay -> stays open
    act(() => {
      wrapper.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      vi.advanceTimersByTime(80);
      popover.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(200);
    });
    expect(container.querySelector('[data-desktop-hover-popover]')).toBeTruthy();

    // Click「启动桌面端」-> calls wakeupLocalEngine
    act(() => {
      container
        .querySelector('[data-desktop-action="wakeup"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(wakeupSpy).toHaveBeenCalledTimes(1);

    // Click「下载桌面端」-> opens official Releases URL cleanly in a new tab and shows clear toast
    act(() => {
      container
        .querySelector('[data-desktop-action="download"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(openSpy).toHaveBeenCalledWith(
      DEFAULT_DESKTOP_RELEASES_URL,
      '_blank',
      'noopener,noreferrer',
    );
    const toasts = useAppStore.getState().toastNotifications;
    expect(toasts.some((t) => t.message === DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE)).toBe(true);

    // Mouse leaves popover -> closes cleanly after grace delay
    act(() => {
      popover.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      vi.advanceTimersByTime(200);
    });
    expect(container.querySelector('[data-desktop-hover-popover]')).toBeNull();
    openSpy.mockRestore();
  });

  it('renders children directly when disabled={false}', () => {
    act(() => {
      root.render(
        <DesktopClientHoverTip disabled={false}>
          <button type="button" data-enabled-btn>
            已就绪按钮
          </button>
        </DesktopClientHoverTip>,
      );
    });
    expect(container.querySelector('[data-desktop-hover-tip]')).toBeNull();
    expect(container.querySelector('[data-enabled-btn]')).toBeTruthy();
  });
});

describe('OscilloscopeOverlay — 2-Level Referee Selector, Left Channel Manager & Live Plotting', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    useAppStore.getState().resetStore();
    clearMarkers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    clearMarkers();
    vi.restoreAllMocks();
  });

  it('organizes categories with 裁判系统 first and formats every 2027 referee packet as 中文 (0xXXXX 英文)', () => {
    expect(SCOPE_CATEGORIES[0]).toEqual({ id: 'referee', label: '裁判系统' });
    expect(SCOPE_CATEGORIES.map((c) => c.id)).toEqual([
      'referee',
      'motor',
      'battery',
      'capacitor',
    ]);

    const refPackets = getPacketsForCategory('referee');
    expect(refPackets.length).toBeGreaterThanOrEqual(15);
    expect(refPackets[0].displayLabel).toBe('比赛状态数据 (0x0001 game_status)');

    const packetPattern = /^.+ \(0x[0-9A-F]{4} [A-Za-z0-9_]+\)$/;
    for (const pkt of refPackets) {
      expect(pkt.displayLabel).toMatch(packetPattern);
      expect(getSignalsForPacket(pkt.id).length).toBeGreaterThan(0);
    }

    for (const pkt of SCOPE_PACKETS) {
      expect(getSignalsForPacket(pkt.id).length).toBeGreaterThan(0);
    }

    expect(DEFAULT_SCOPE_SIGNAL_IDS).toEqual([
      'ref.0x0201.current_HP',
      'ref.0x0202.chassis_power',
      'ref.0x0202.buffer_energy',
    ]);

    // Color allocator assigns distinct high-contrast colors without collision
    const assigned: string[] = [];
    for (let i = 0; i < SCOPE_CHANNEL_PALETTE.length; i += 1) {
      const next = allocateChannelColor(assigned);
      expect(assigned).not.toContain(next);
      assigned.push(next);
    }

    // Legacy sample key resolution still works transparently
    const hpSig = getRefereeSignalById('ref.0x0201.current_HP')!;
    const bufSig = getRefereeSignalById('ref.0x0202.buffer_energy')!;
    const heatSig = getRefereeSignalById('ref.0x0202.shooter_17mm_barrel_heat')!;
    expect(resolveSampleSignalValue({ timestampS: 1, values: { current_HP: 185 } }, hpSig)).toBe(185);
    expect(resolveSampleSignalValue({ timestampS: 1, values: { 'referee.hp': 170 } }, hpSig)).toBe(170);
    expect(
      resolveSampleSignalValue({ timestampS: 1, values: { 'power.supercap_pct': 50 } }, bufSig),
    ).toBeCloseTo(30, 5);
    expect(
      resolveSampleSignalValue({ timestampS: 1, values: { 'referee.heat': 42 } }, heatSig),
    ).toBe(42);
  });

  it('renders strictly 2 <select> dropdowns (NO 3rd dropdown), defaults to 裁判系统 + 0x0001, shows all packet fields with + 添加, and uses clean rounded glass with zero chamfer clipPath', () => {
    useAppStore.getState().setSelectedRobotId(3);
    useAppStore.getState().setMatchSnapshot(createSampleMatchSnapshot());
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 12.0,
      values: {
        current_HP: 188,
        chassis_power: 62.4,
        buffer_energy: 45.0,
        stage_remain_time: 315.5,
      },
    });
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 12.34,
      values: {
        current_HP: 186,
        chassis_power: 64.0,
        buffer_energy: 44.2,
        stage_remain_time: 315.2,
      },
    });

    act(() => {
      root.render(<OscilloscopeOverlay isOpen />);
    });

    // Zero chamfer clip-path polygon anywhere inside OscilloscopeOverlay
    expect(container.innerHTML).not.toContain('polygon(');

    // Strictly 2 tabs — zero peripheral tab
    const tabs = Array.from(container.querySelectorAll('[data-scope-tab]')).map((el) =>
      el.textContent?.trim(),
    );
    expect(tabs).toEqual(['实时波形', '3D 位置指示']);
    expect(container.textContent).not.toContain('外设与链路');

    // Top-right sampling status + clock
    expect(container.querySelector('[data-scope-status="sampling"]')?.textContent).toContain('采样中');
    expect(container.querySelector('[data-scope-clock]')?.textContent).toContain('t = 12.34s');
    act(() => {
      container
        .querySelector('[data-scope-toggle-pause]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-scope-status="paused"]')?.textContent).toContain('已暂停');

    // STRICTLY 2 <select> dropdowns (NO 3rd <select>!)
    const allSelects = Array.from(container.querySelectorAll('select'));
    expect(allSelects).toHaveLength(2);

    const catSel = container.querySelector('[data-scope-select="category"]') as HTMLSelectElement;
    const pktSel = container.querySelector('[data-scope-select="packet"]') as HTMLSelectElement;
    expect(catSel).toBeTruthy();
    expect(pktSel).toBeTruthy();
    expect(catSel.value).toBe('referee');
    expect(catSel.options[0].textContent?.trim()).toBe('裁判系统');
    expect(pktSel.value).toBe('0x0001');
    expect(pktSel.options[0].textContent?.trim()).toBe('比赛状态数据 (0x0001 game_status)');

    // All fields of 0x0001 render directly below with live values & + 添加 buttons
    const initialFields = Array.from(container.querySelectorAll('[data-scope-field]')).map((el) =>
      el.getAttribute('data-scope-field'),
    );
    expect(initialFields).toEqual([
      'game_type',
      'game_progress',
      'stage_remain_time',
      'SyncTimeStamp',
    ]);
    expect(
      container.querySelector('[data-scope-field-value="stage_remain_time"]')?.textContent,
    ).toContain('315.2 s');
    expect(
      container.querySelector('[data-scope-add-field="stage_remain_time"]')?.textContent,
    ).toContain('添加');

    // Switch Dropdown 2 to 0x0202 power_heat_data -> shows all 0x0202 fields directly below
    act(() => {
      setNativeInputValue(pktSel, '0x0202');
    });
    const powerHeatFields = Array.from(container.querySelectorAll('[data-scope-field]')).map(
      (el) => el.getAttribute('data-scope-field'),
    );
    expect(powerHeatFields).toEqual([
      'chassis_power',
      'buffer_energy',
      'chassis_voltage',
      'chassis_current',
      'shooter_17mm_barrel_heat',
      'shooter_42mm_barrel_heat',
    ]);
    // Already-added fields display 已添加 pill; unadded field displays 添加
    expect(
      container.querySelector('[data-scope-add-field="chassis_power"]')?.getAttribute(
        'data-scope-field-added',
      ),
    ).toBe('true');
    expect(
      container.querySelector('[data-scope-add-field="shooter_17mm_barrel_heat"]')?.getAttribute(
        'data-scope-field-added',
      ),
    ).toBe('false');
  });

  it('assigns distinct colors in the left channel manager, displays live values, and independently toggles plotted Canvas2D traces via checkboxes', () => {
    const mock2d = createMockCanvas2dContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(
      mock2d.ctx as never,
    );

    useAppStore.getState().setSelectedRobotId(3);
    useAppStore.getState().setMatchSnapshot(createSampleMatchSnapshot());
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 10.0,
      values: {
        current_HP: 195,
        chassis_power: 52.0,
        buffer_energy: 48.0,
        shooter_17mm_barrel_heat: 25.0,
        stage_remain_time: 320.0,
      },
    });
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 10.5,
      values: {
        current_HP: 188,
        chassis_power: 62.4,
        buffer_energy: 45.0,
        shooter_17mm_barrel_heat: 38.5,
        stage_remain_time: 319.5,
      },
    });

    act(() => {
      root.render(<OscilloscopeOverlay isOpen />);
    });

    // Add `stage_remain_time` from 0x0001 and `shooter_17mm_barrel_heat` from 0x0202
    act(() => {
      container
        .querySelector('[data-scope-add-field="stage_remain_time"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const pktSel = container.querySelector('[data-scope-select="packet"]') as HTMLSelectElement;
    act(() => {
      setNativeInputValue(pktSel, '0x0202');
    });
    act(() => {
      container
        .querySelector('[data-scope-add-field="shooter_17mm_barrel_heat"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // Verify all 5 channels live in the left channel manager with STRICTLY DISTINCT colors
    const channelEls = Array.from(container.querySelectorAll('[data-scope-channel]'));
    expect(channelEls.map((el) => el.getAttribute('data-scope-channel'))).toEqual([
      'current_HP',
      'chassis_power',
      'buffer_energy',
      'stage_remain_time',
      'shooter_17mm_barrel_heat',
    ]);
    const colors = channelEls.map((el) => el.getAttribute('data-channel-color'));
    expect(new Set(colors).size).toBe(5);
    expect(container.querySelector('[data-channel-value="shooter_17mm_barrel_heat"]')?.textContent).toContain(
      '38.5',
    );

    // Every enabled channel's distinct color was genuinely stroked on Canvas2D
    const heatColor = container
      .querySelector('[data-scope-channel="shooter_17mm_barrel_heat"]')!
      .getAttribute('data-channel-color')!;
    const hpColor = container
      .querySelector('[data-scope-channel="current_HP"]')!
      .getAttribute('data-channel-color')!;
    expect(mock2d.strokedColors).toContain(heatColor);
    expect(mock2d.strokedColors).toContain(hpColor);
    expect(
      container.querySelector('[data-scope-plot-panel]')?.getAttribute('data-active-channels'),
    ).toBe('current_HP,chassis_power,buffer_energy,stage_remain_time,shooter_17mm_barrel_heat');

    // Uncheck `current_HP` checkbox -> stays in left list with live value, disappears from canvas plot!
    mock2d.strokedColors.length = 0;
    const hpCheckbox = container.querySelector(
      '[data-channel-checkbox="current_HP"]',
    ) as HTMLInputElement;
    expect(hpCheckbox.checked).toBe(true);
    act(() => {
      hpCheckbox.click();
    });
    expect(hpCheckbox.checked).toBe(false);
    expect(container.querySelector('[data-scope-channel="current_HP"]')).toBeTruthy();
    expect(container.querySelector('[data-channel-value="current_HP"]')?.textContent).toContain('188 HP');
    expect(
      container.querySelector('[data-scope-plot-panel]')?.getAttribute('data-active-channels'),
    ).toBe('chassis_power,buffer_energy,stage_remain_time,shooter_17mm_barrel_heat');
    expect(mock2d.strokedColors).not.toContain(hpColor);
    expect(mock2d.strokedColors).toContain(heatColor);

    // Re-check `current_HP` -> trace immediately resumes plotting on Canvas2D
    mock2d.strokedColors.length = 0;
    act(() => {
      hpCheckbox.click();
    });
    expect(hpCheckbox.checked).toBe(true);
    expect(mock2d.strokedColors).toContain(hpColor);

    // Clicking color swatch cycles channel color cleanly
    act(() => {
      container
        .querySelector('[data-channel-color-swatch="current_HP"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const cycledColor = container
      .querySelector('[data-scope-channel="current_HP"]')!
      .getAttribute('data-channel-color')!;
    expect(cycledColor).not.toBe(hpColor);

    // Remove single channel via × button
    act(() => {
      container
        .querySelector('[data-scope-remove="buffer_energy"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-scope-channel="buffer_energy"]')).toBeNull();
    expect(container.querySelectorAll('[data-scope-channel]')).toHaveLength(4);

    // Clear all channels via header 清空 button
    act(() => {
      container
        .querySelector('[data-scope-clear-channels]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelectorAll('[data-scope-channel]')).toHaveLength(0);
    expect(
      container.querySelector('[data-scope-plot-panel]')?.getAttribute('data-active-channels'),
    ).toBe('');
  });

  it('removes fake 演示波形, uses 2027 己方 1 号重装血量 naming, derives real non-sinusoidal telemetry, and supports bottom-right resize grip clamping', () => {
    const mock2d = createMockCanvas2dContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mock2d.ctx as never);

    // 2027 naming for slot-1 robot
    const ally1Hp = getRefereeSignalById('ref.0x0003.ally_1_robot_HP');
    expect(ally1Hp?.zhLabel).toBe('己方 1 号重装血量');

    // No fake sinusoidal wheel RPM or hardcoded 5800 friction wheel RPM
    const snap = createSampleMatchSnapshot();
    const basePerf = useAppStore.getState().perfStats;
    const derivedT1 = deriveLiveRefereeValues({
      matchSnapshot: snap,
      selectedRobotId: 3,
      perfStats: basePerf,
      mcuBoards: [],
      controlSource: 'direct',
      timeSec: 1.0,
    });
    const derivedT2 = deriveLiveRefereeValues({
      matchSnapshot: snap,
      selectedRobotId: 3,
      perfStats: basePerf,
      mcuBoards: [],
      controlSource: 'direct',
      timeSec: 1.5,
    });
    expect(derivedT1.wheel_left_rpm).toBe(0);
    expect(derivedT2.wheel_left_rpm).toBe(0);
    expect(derivedT1.friction_wheel_rpm).toBe(0);

    // Preserves real physics/MCU sample telemetry for 0x0203, 0x0206, 0x0105, and motors
    const derivedReal = deriveLiveRefereeValues({
      matchSnapshot: snap,
      selectedRobotId: 3,
      perfStats: basePerf,
      mcuBoards: [],
      controlSource: 'mcu',
      timeSec: 2.0,
      rawSample: {
        x: 6.25,
        y: -2.4,
        armor_id: 2,
        hit_sequence: 3,
        hit_position_x: 72,
        hit_position_y: 44,
        dart_remaining_time: 12,
        dart_info: 0x200,
        wheel_left_rpm: 145.5,
        friction_wheel_rpm: 7120,
        chassis_speed_mps: 2.35,
      },
    });
    expect(derivedReal.x).toBe(6.25);
    expect(derivedReal.y).toBe(-2.4);
    expect(derivedReal.armor_id).toBe(2);
    expect(derivedReal.hit_sequence).toBe(3);
    expect(derivedReal.hit_position_x).toBe(72);
    expect(derivedReal.dart_remaining_time).toBe(12);
    expect(derivedReal.wheel_left_rpm).toBe(145.5);
    expect(derivedReal.friction_wheel_rpm).toBe(7120);
    expect(derivedReal.chassis_speed_mps).toBe(2.35);

    act(() => {
      root.render(<OscilloscopeOverlay isOpen />);
    });

    // Zero fake demo waveform button or empty-state prompt
    expect(container.querySelector('[data-scope-toggle-demo]')).toBeNull();
    expect(container.textContent).not.toContain('演示波形');
    const drawnTexts = mock2d.ctx.fillText.mock.calls.map((c) => String(c[0]));
    expect(drawnTexts.some((txt) => txt.includes('演示波形'))).toBe(false);

    // Bottom-right resize grip adjusts size cleanly and clamps to min bounds
    const scopeEl = container.querySelector('[data-scope-view]') as HTMLDivElement;
    const gripEl = container.querySelector('[data-scope-resize-grip]') as HTMLDivElement;
    expect(scopeEl).toBeTruthy();
    expect(gripEl).toBeTruthy();

    const startW = parseFloat(scopeEl.style.width);
    const startH = parseFloat(scopeEl.style.height);
    const PointerEvt = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;

    act(() => {
      gripEl.dispatchEvent(new PointerEvt('pointerdown', { bubbles: true, clientX: 900, clientY: 500 }));
    });
    act(() => {
      window.dispatchEvent(new PointerEvt('pointermove', { bubbles: true, clientX: 780, clientY: 420 }));
    });
    const shrunkW = parseFloat(scopeEl.style.width);
    const shrunkH = parseFloat(scopeEl.style.height);
    expect(shrunkW).toBeLessThan(startW);
    expect(shrunkH).toBeLessThan(startH);
    expect(shrunkW).toBeGreaterThanOrEqual(640);
    expect(shrunkH).toBeGreaterThanOrEqual(380);

    // Clamps strictly to min dimensions on extreme inward drag
    act(() => {
      window.dispatchEvent(new PointerEvt('pointermove', { bubbles: true, clientX: 50, clientY: 50 }));
      window.dispatchEvent(new PointerEvt('pointerup', { bubbles: true }));
    });
    expect(parseFloat(scopeEl.style.width)).toBe(640);
    expect(parseFloat(scopeEl.style.height)).toBe(380);
  });

  it('switches to Tab 2 (3D 位置指示), organizes 3 clean categories (裁判系统/电机与机构/电控与传感), keeps unchecked rows compact, expands 6-DOF pose when checked, and remembers selection across close/reopen', () => {
    act(() => {
      root.render(<OscilloscopeOverlay isOpen defaultTab="indicators" />);
    });

    expect(container.querySelector('[data-scope-3d-marker-tab]')).toBeTruthy();

    // Verify 3 clean categories in order
    const categoryKeys = Array.from(container.querySelectorAll('[data-marker-category]')).map(
      (el) => el.getAttribute('data-marker-category'),
    );
    expect(categoryKeys).toEqual(['referee', 'actuators', 'electronics']);
    expect(container.querySelector('[data-marker-category="referee"]')?.textContent).toContain('裁判系统');
    expect(container.querySelector('[data-marker-category="actuators"]')?.textContent).toContain('电机与机构');
    expect(container.querySelector('[data-marker-category="electronics"]')?.textContent).toContain('电控与传感');

    // Verify manifest-driven components for wheel_leg
    const expectedMarkers = resolveManifestMarkers('wheel_leg');
    expect(expectedMarkers.filter((m) => m.category === 'referee').some((m) => m.shape === 'armor')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'referee_rfid' && m.link === 'rfid_link')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'referee_uwb')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'referee_muzzle_detector')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'motor_left_wheel_joint')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'motor_right_wheel_joint')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'actuator_left_hip_joint')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'actuator_launcher')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'mcu_board_lower')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'mcu_board_upper')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'sensor_fpv' && m.link === 'fpv_cam_link' && m.shape === 'camera-fov')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'sensor_cam_aim' && m.link === 'industrial_cam_link' && m.shape === 'camera-fov')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'sensor_lidar_lidar' && m.link === 'mid360_link' && m.shape === 'lidar-360')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'imu_base' && m.link === 'imu_link')).toBe(true);

    // Unchecked row must be ultra-clean: Chinese name + English link only, ZERO 6-DOF coordinate block!
    const camRow = container.querySelector('[data-marker-item="sensor_cam_aim"]')!;
    expect(camRow).toBeTruthy();
    expect(camRow.getAttribute('data-marker-checked')).toBe('false');
    expect(camRow.textContent).toContain('工业相机');
    expect(camRow.textContent).toContain('industrial_cam_link');
    expect(camRow.querySelector('[data-marker-pose-6dof]')).toBeNull();
    expect(camRow.textContent).not.toContain('Roll');
    expect(camRow.textContent).not.toContain('Pitch');

    // Dedicated robot center origin toggle defaults to OFF
    const originToggle = container.querySelector('[data-marker-origin-toggle]') as HTMLButtonElement;
    expect(originToggle).toBeTruthy();
    expect(originToggle.getAttribute('aria-checked')).toBe('false');
    expect(originToggle.textContent).toContain('机器人原点');
    expect(originToggle.textContent).toContain('base_link');
    expect(getShowRobotOrigin()).toBe(false);

    // Toggle robot origin ON -> adds ROBOT_ORIGIN_MARKER_ID to selectedMarkerIds
    act(() => {
      originToggle.click();
    });
    expect(originToggle.getAttribute('aria-checked')).toBe('true');
    expect(getShowRobotOrigin()).toBe(true);
    expect(getSelectedMarkerIds().has(ROBOT_ORIGIN_MARKER_ID)).toBe(true);

    // Check industrial camera -> smoothly expands live 6-DOF pose (X/Y/Z m + Roll/Pitch/Yaw °)
    const camCheckbox = camRow.querySelector('input[type="checkbox"]') as HTMLInputElement;
    act(() => {
      camCheckbox.click();
    });
    expect(getSelectedMarkerIds().has('sensor_cam_aim')).toBe(true);
    const poseBlock = container.querySelector('[data-marker-pose-6dof="sensor_cam_aim"]')!;
    expect(poseBlock).toBeTruthy();
    expect(poseBlock.textContent).toContain('X');
    expect(poseBlock.textContent).toContain('Y');
    expect(poseBlock.textContent).toContain('Z');
    expect(poseBlock.textContent).toContain('Roll');
    expect(poseBlock.textContent).toContain('Pitch');
    expect(poseBlock.textContent).toContain('Yaw');

    // Close & reopen Oscilloscope -> remembers checked camera AND robot origin toggle!
    act(() => {
      root.render(<OscilloscopeOverlay isOpen={false} defaultTab="indicators" />);
    });
    expect(container.querySelector('[data-scope-3d-marker-tab]')).toBeNull();

    act(() => {
      root.render(<OscilloscopeOverlay isOpen defaultTab="indicators" />);
    });
    expect(
      container.querySelector('[data-marker-origin-toggle]')?.getAttribute('aria-checked'),
    ).toBe('true');
    expect(container.querySelector('[data-marker-pose-6dof="sensor_cam_aim"]')).toBeTruthy();

    // Turn off origin, test Select All & Clear All
    act(() => {
      (container.querySelector('[data-marker-origin-toggle]') as HTMLButtonElement).click();
    });
    expect(getShowRobotOrigin()).toBe(false);

    act(() => {
      container
        .querySelector('[data-marker-action="select-all"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(getSelectedMarkerIds().size).toBe(expectedMarkers.length);

    act(() => {
      container
        .querySelector('[data-marker-action="clear-all"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(getSelectedMarkerIds().size).toBe(0);

    // Manifest-driven adaptation for 4-wheel folding tunnel_sentry (single MCU + 4 wheels + fold actuators)
    const sentryMarkers = resolveManifestMarkers('tunnel_sentry');
    expect(sentryMarkers.filter((m) => m.id.startsWith('motor_wheel_'))).toHaveLength(4);
    expect(sentryMarkers.some((m) => m.id === 'actuator_pitch1_joint')).toBe(true);
    expect(sentryMarkers.some((m) => m.id === 'actuator_yaw2_joint')).toBe(true);
    expect(sentryMarkers.filter((m) => m.id.startsWith('mcu_board_'))).toHaveLength(1);
    const sentryLidar = sentryMarkers.find((m) => m.shape === 'lidar-360')!;
    expect(sentryLidar.localRpyDeg?.[0]).toBeCloseTo(15, 2);
  });
});

describe('Robot3dMarkerOverlay & 3D->2D Perspective Projection', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    clearMarkers();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    clearMarkers();
  });

  it('projects right-handed Z-up local offsets accurately with yaw rotation and culls points behind camera', () => {
    const markers = [
      {
        id: 'center',
        category: 'electronics' as const,
        shape: 'module' as const,
        label: '中心',
        link: 'base_link',
        localXyz: [0, 0, 0] as [number, number, number],
        color: '#00D4FF',
      },
      {
        id: 'front',
        category: 'referee' as const,
        shape: 'module' as const,
        label: '测速与热量检测',
        link: 'muzzle_detector_link',
        localXyz: [0.5, 0, 0.2] as [number, number, number],
        color: '#FB7185',
      },
      {
        id: 'behind',
        category: 'actuators' as const,
        shape: 'motor' as const,
        label: '相机后方点',
        link: 'base_link',
        localXyz: [0, -10, 0] as [number, number, number],
        color: '#60A5FA',
      },
    ];

    // Camera at (0, -4, 1) looking toward (0, 0, 1): +X is screen-right, +Z is screen-up
    const proj = projectRobotMarkersTo2D({
      cameraPos: { x: 0, y: -4, z: 1 },
      cameraLookAt: { x: 0, y: 0, z: 1 },
      fovDeg: 60,
      viewportWidth: 1280,
      viewportHeight: 720,
      robotWorldPos: { x: 0, y: 0, z: 1 },
      robotYaw: 0,
      markers,
    });

    // `behind` is at y=-10 (behind camera at y=-4) -> must be culled
    expect(proj.map((p) => p.marker.id).sort()).toEqual(['center', 'front']);
    const center = proj.find((p) => p.marker.id === 'center')!;
    const front = proj.find((p) => p.marker.id === 'front')!;

    expect(center.screenX).toBeCloseTo(640, 2);
    expect(center.screenY).toBeCloseTo(360, 2);
    // +X local maps to right of screen center; +Z local maps above screen center (smaller screenY)
    expect(front.screenX).toBeGreaterThan(640);
    expect(front.screenY).toBeLessThan(360);

    // Rotate robot yaw +90 deg (+X local now points +Y away from camera, centered horizontally)
    const projRotated = projectRobotMarkersTo2D({
      cameraPos: { x: 0, y: -4, z: 1 },
      cameraLookAt: { x: 0, y: 0, z: 1 },
      fovDeg: 60,
      viewportWidth: 1280,
      viewportHeight: 720,
      robotWorldPos: { x: 0, y: 0, z: 1 },
      robotYaw: Math.PI / 2,
      markers: [markers[1]],
    });
    expect(projRotated).toHaveLength(1);
    expect(projRotated[0].worldXyz[0]).toBeCloseTo(0, 4);
    expect(projRotated[0].worldXyz[1]).toBeCloseTo(0.5, 4);
    expect(projRotated[0].screenX).toBeCloseTo(640, 2);
    expect(projRotated[0].depthM).toBeCloseTo(4.5, 4);
  });

  it('builds true 3D wireframe geometry for camera FOV frustums (4:3 & 16:9), Livox MID-360 (+52°/-7° cone), armor plates, motors, modules, and robot origin triad', () => {
    const markers = resolveManifestMarkers('wheel_leg');
    const fpv = markers.find((m) => m.id === 'sensor_fpv')!;
    const indCam = markers.find((m) => m.id === 'sensor_cam_aim')!;
    const lidar = markers.find((m) => m.id === 'sensor_lidar_lidar')!;
    const armor = markers.find((m) => m.shape === 'armor')!;
    const motor = markers.find((m) => m.shape === 'motor')!;

    expect(fpv.aspectRatio).toBeCloseTo(16 / 9, 4);
    expect(indCam.aspectRatio).toBeCloseTo(4 / 3, 4);
    expect(lidar.lidarElevDeg).toEqual([-7, 52]);

    const wireframes = projectRobotMarkerWireframesTo2D({
      cameraPos: { x: 1.8, y: -2.4, z: 1.1 },
      cameraLookAt: { x: 0, y: 0, z: 0.35 },
      fovDeg: 60,
      viewportWidth: 1280,
      viewportHeight: 720,
      robotWorldPos: { x: 0, y: 0, z: 0.2 },
      robotYaw: 0,
      profileId: 'wheel_leg',
      markers: [fpv, indCam, lidar, armor, motor],
    });

    expect(wireframes).toHaveLength(5);
    const fpvWf = wireframes.find((w) => w.marker.id === 'sensor_fpv')!;
    const indWf = wireframes.find((w) => w.marker.id === 'sensor_cam_aim')!;
    const lidarWf = wireframes.find((w) => w.marker.id === 'sensor_lidar_lidar')!;
    const armorWf = wireframes.find((w) => w.marker.id === armor.id)!;
    const motorWf = wireframes.find((w) => w.marker.id === motor.id)!;

    // Camera frustums: 4 pyramid edges + 4 far rect + 4 near rect + 2 notch + 1 optical axis + 4 barbs = 19 lines + 1 shaded far plane
    expect(fpvWf.lines.length).toBeGreaterThanOrEqual(15);
    expect(fpvWf.polygons).toHaveLength(1);
    expect(indWf.lines.length).toBeGreaterThanOrEqual(15);
    expect(indWf.polygons).toHaveLength(1);

    // Livox MID-360: 360° scan ring (36 segs) + +52° ring (28) + -7° ring (28) + 8*2 ribs + dome/azimuth arrows
    expect(lidarWf.lines.length).toBeGreaterThan(100);
    expect(lidarWf.lines.some((l) => l.dashed)).toBe(true);

    // Armor plate: oriented quad + 4 border + 2 light bars + normal shaft & barbs
    expect(armorWf.polygons).toHaveLength(1);
    expect(armorWf.lines.length).toBeGreaterThanOrEqual(10);

    // Motor: rotation shaft + barbs + dashed circle
    expect(motorWf.lines.length).toBeGreaterThanOrEqual(24);
    expect(motorWf.lines.some((l) => l.dashed)).toBe(true);
  });

  it('returns null when nothing is selected, renders bold RGB XYZ triad when ONLY robot origin is toggled, and reactively renders 3D shapes for checked sensors', () => {
    act(() => {
      root.render(
        <Robot3dMarkerOverlay
          cameraPos={{ x: 1.5, y: -2.8, z: 1.0 }}
          cameraLookAt={{ x: 0, y: 0, z: 0.35 }}
          fovDeg={60}
          viewportWidth={1280}
          viewportHeight={720}
          robotWorldPos={{ x: 0, y: 0, z: 0.2 }}
          robotYaw={0}
          profileId="wheel_leg"
        />,
      );
    });

    expect(container.querySelector('[data-robot-3d-marker-overlay]')).toBeNull();

    // Toggle ONLY robot origin -> overlay mounts and renders RGB XYZ triad with X/Y/Z axis tips
    act(() => {
      toggleRobotOrigin();
    });
    expect(container.querySelector('[data-robot-3d-marker-overlay]')).toBeTruthy();
    expect(container.querySelector('[data-marker-shape="origin"]')).toBeTruthy();
    expect(container.querySelector('[data-origin-axis-tip="X"]')).toBeTruthy();
    expect(container.querySelector('[data-origin-axis-tip="Y"]')).toBeTruthy();
    expect(container.querySelector('[data-origin-axis-tip="Z"]')).toBeTruthy();
    expect(
      container.querySelector(`[data-marker-callout="${ROBOT_ORIGIN_MARKER_ID}"]`)?.textContent,
    ).toContain('base_link');

    // Toggle industrial camera + MID-360 lidar + wheel motor -> renders all 3D shapes & sleek callouts
    act(() => {
      toggleMarker('sensor_cam_aim');
      toggleMarker('sensor_lidar_lidar');
      toggleMarker('motor_left_wheel_joint');
    });

    const camGroup = container.querySelector('[data-marker-id="sensor_cam_aim"]');
    expect(camGroup?.getAttribute('data-marker-shape')).toBe('camera-fov');
    expect(camGroup?.getAttribute('data-camera-aspect')).toBe('1.333');
    expect(camGroup?.querySelectorAll('line').length).toBeGreaterThanOrEqual(15);

    const lidarGroup = container.querySelector('[data-marker-id="sensor_lidar_lidar"]');
    expect(lidarGroup?.getAttribute('data-marker-shape')).toBe('lidar-360');
    expect(lidarGroup?.querySelectorAll('line').length).toBeGreaterThan(100);

    expect(
      container.querySelector('[data-marker-callout="sensor_cam_aim"]')?.textContent,
    ).toContain('工业相机');
    expect(
      container.querySelector('[data-marker-callout="motor_left_wheel_joint"]')?.textContent,
    ).toContain('底盘左轮电机');
  });
});
