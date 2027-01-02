// @vitest-environment jsdom
import { RobotManifestRegistry } from '@/sim/RobotManifestRegistry';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { renderUi } from '@/ui/__tests__/uiTestRoot';
import { MatchStage, type MatchSnapshot } from '@/contracts';
import { clearUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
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
import { OscilloscopeCanvas } from '../OscilloscopeCanvas';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import { PositionIndicatorsOverlay } from '@/ui/panels/PositionIndicatorsOverlay';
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
  formatSignalValue,
  getPacketsForCategory,
  getRefereeSignalById,
  getSignalsForPacket,
  quantizeSignalValue,
  resolveSampleSignalValue,
} from '@/sim/diagnostics/refereeSignalCatalog';
import {
  RefereePacketLatch,
  computeRefereePacketSlot,
} from '@/sim/diagnostics/refereePacketLatch';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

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

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('opens on hover, stays open across grace delay into popover, invokes wakeup and opens Releases download page with toast', async () => {
    const wakeupSpy = vi.fn();
    const openSpy = vi.spyOn(window, 'open').mockImplementation(() => null);
    useAppStore.getState().registerCommands({ wakeupLocalEngine: wakeupSpy });

    await renderUi(
      root,
      <DesktopClientHoverTip graceDelayMs={150}>
        <button type="button" disabled>单片机仿真</button>
      </DesktopClientHoverTip>,
    );

    const wrapper = container.querySelector('[data-desktop-hover-tip]')!;
    expect(container.querySelector('[data-desktop-hover-popover]')).toBeNull();

    // Mouse enters trigger -> opens popover
    act(() => {
      wrapper.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const popover = container.querySelector('[data-desktop-hover-popover]')!;
    expect(popover).toBeTruthy();
    expect(popover.textContent).toContain('需要本地引擎');
    expect(popover.textContent).toContain('连接本地引擎');
    expect(popover.textContent).toContain('下载桌面端');

    // Mouse leaves trigger, enters popover within grace delay -> stays open
    act(() => {
      wrapper.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      vi.advanceTimersByTime(80);
      popover.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(200);
    });
    expect(container.querySelector('[data-desktop-hover-popover]')).toBeTruthy();

    // Click「连接本地引擎」-> calls wakeupLocalEngine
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
    expect(openSpy).toHaveBeenCalledExactlyOnceWith(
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

describe('OscilloscopeOverlay — Empty Default, 3-Column Right-Side Manager, Discrete Referee Cadence & Wire Quantization', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    clearUserPreferences();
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
    clearUserPreferences();
    vi.restoreAllMocks();
  });

  it('distinguishes the six Y ticks of a sub-milliradian MCU yaw trace', () => {
    const { ctx } = createMockCanvas2dContext();
    vi.mocked(HTMLCanvasElement.prototype.getContext).mockReturnValue(ctx as never);
    const signal = getRefereeSignalById('motor.gimbal_yaw_rad')!;
    const samples = [1.2631, 1.2636].map((yaw, i) => ({
      timestampS: 1 + i / 100, values: { [signal.fieldName]: yaw },
    }));
    act(() => root.render(
      <OscilloscopeCanvas
        visibleSamples={samples}
        activeChannels={[{ signal, signalId: signal.id, color: '#38bdf8', visible: true }]}
        timebaseSec={5} autoScale normalize={false}
        cursorRatio={null} cursorSample={null} onCursorRatioChange={vi.fn()}
      />,
    ));
    const ticks = ctx.fillText.mock.calls.slice(0, 6).map(([value]) => Number(value));
    expect(ticks).toHaveLength(6);
    expect(ticks.every((v, i) => Number.isFinite(v) && (!i || v < ticks[i - 1]))).toBe(true);
  });

  it('organizes categories with 裁判系统 first, defaults to EMPTY channels ([]), and formats every 2027 referee packet as 中文 (0xXXXX 英文) with exact Hz & wireType metadata', () => {
    expect(SCOPE_CATEGORIES[0]).toEqual({ id: 'referee', label: '裁判系统' });
    expect(SCOPE_CATEGORIES.map((c) => c.id)).toEqual([
      'referee',
      'motor',
      'battery',
      'capacitor',
    ]);

    const refPackets = getPacketsForCategory('referee');
    expect(refPackets.length).toBe(17);
    expect(refPackets[0].displayLabel).toBe('比赛状态数据 (0x0001 game_status)');

    const packetPattern = /^.+ \(0x[0-9A-F]{4} [A-Za-z0-9_]+\)$/;
    for (const pkt of refPackets) {
      expect(pkt.displayLabel).toMatch(packetPattern);
      expect(typeof pkt.hz).toBe('number');
      expect(getSignalsForPacket(pkt.id).length).toBeGreaterThan(0);
    }

    for (const pkt of SCOPE_PACKETS) {
      expect(getSignalsForPacket(pkt.id).length).toBeGreaterThan(0);
    }

    // Default initial oscilloscope channel list must be EMPTY ([])
    expect(DEFAULT_SCOPE_SIGNAL_IDS).toEqual([]);

    // Exact C wire types & zero-decimal formatting for integer referee signals
    const remainSig = getRefereeSignalById('ref.0x0001.stage_remain_time')!;
    const hpSig = getRefereeSignalById('ref.0x0201.current_HP')!;
    const powerLimitSig = getRefereeSignalById('ref.0x0201.chassis_power_limit')!;
    const bufSig = getRefereeSignalById('ref.0x0202.buffer_energy')!;
    const heatSig = getRefereeSignalById('ref.0x0202.shooter_17mm_barrel_heat')!;
    const powerSig = getRefereeSignalById('motor.chassis_power')!;
    expect(getRefereeSignalById('ref.0x0202.chassis_power')).toBeUndefined();
    expect(resolveSampleSignalValue({ timestampS: 0, values: { 'power.supercap_pct': 70 } }, bufSig)).toBeUndefined();
    const posXSig = getRefereeSignalById('ref.0x0203.x')!;
    const dmgDiffSig = getRefereeSignalById('ref.0x0003.damage_difference')!;

    expect(remainSig.wireType).toBe('uint16');
    expect(remainSig.precision).toBe(0);
    expect(quantizeSignalValue(315.2, remainSig)).toBe(316);
    expect(formatSignalValue(316, remainSig)).toBe('316 s');

    expect(powerLimitSig.wireType).toBe('uint16');
    expect(quantizeSignalValue(55.3, powerLimitSig)).toBe(55);
    expect(formatSignalValue(55, powerLimitSig)).toBe('55 W');

    expect(bufSig.wireType).toBe('uint16');
    expect(quantizeSignalValue(59.43, bufSig)).toBe(59);
    expect(quantizeSignalValue(59.7, bufSig)).toBe(60);
    expect(formatSignalValue(59, bufSig)).toBe('59 J');

    expect(heatSig.wireType).toBe('uint16');
    expect(quantizeSignalValue(42.6, heatSig)).toBe(43);
    expect(formatSignalValue(43, heatSig)).toBe('43');

    expect(powerSig.packetId).toBe('chassis_wheels');
    expect(formatSignalValue(62.4, powerSig)).toBe('62.4 W');
    expect(resolveSampleSignalValue({ timestampS: 0, values: { chassis_power: 62.4 } }, powerSig)).toBe(62.4);

    expect(posXSig.wireType).toBe('float32');
    expect(quantizeSignalValue(1.23456789, posXSig)).toBe(Math.fround(1.23456789));

    expect(dmgDiffSig.wireType).toBe('int16');
    expect(quantizeSignalValue(50000, dmgDiffSig)).toBe(32767);
    expect(quantizeSignalValue(-50000, dmgDiffSig)).toBe(-32768);

    // Color allocator assigns distinct high-contrast colors without collision
    const assigned: string[] = [];
    for (let i = 0; i < SCOPE_CHANNEL_PALETTE.length; i += 1) {
      const next = allocateChannelColor(assigned);
      expect(assigned).not.toContain(next);
      assigned.push(next);
    }

    // Canonical sample key resolution works strictly without legacy alias shims
    expect(resolveSampleSignalValue({ timestampS: 1, values: { current_HP: 185 } }, hpSig)).toBe(185);
    expect(resolveSampleSignalValue({ timestampS: 1, values: { 'referee.hp': 170 } }, hpSig)).toBeUndefined();
    expect(
      resolveSampleSignalValue({ timestampS: 1, values: { cap_energy_pct: 50 } }, getRefereeSignalById('cap.energy_pct')!),
    ).toBe(50);
    expect(
      resolveSampleSignalValue({ timestampS: 1, values: { shooter_17mm_barrel_heat: 42 } }, heatSig),
    ).toBe(42);
  });

  it('mounts with 0 default channels, renders 3 columns in exact order (sidebar -> chart -> right added-signals), shows clean empty prompts, wireType badges, and strictly 2 <select> dropdowns', () => {
    useAppStore.getState().setSelectedRobotId(3);
    useAppStore.getState().setMatchSnapshot(createSampleMatchSnapshot());
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 12.0,
      values: {
        current_HP: 188,
        chassis_power: 62.4,
        buffer_energy: 45.2,
        stage_remain_time: 315.5,
      },
    });
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 12.34,
      values: {
        current_HP: 186,
        chassis_power: 64.0,
        buffer_energy: 44.7,
        stage_remain_time: 315.2,
      },
    });

    act(() => {
      root.render(<OscilloscopeOverlay isOpen />);
    });

    // Zero chamfer clip-path polygon anywhere inside OscilloscopeOverlay
    expect(container.innerHTML).not.toContain('polygon(');

    // Standalone OscilloscopeOverlay — zero tab switcher or peripheral tab
    expect(container.querySelectorAll('[data-scope-tab]')).toHaveLength(0);
    expect(container.textContent).not.toContain('3D 位置指示');
    expect(container.textContent).not.toContain('外设与链路');

    // Verify 3-column layout DOM order: Left sidebar -> Center plot -> Right added-signals manager
    const columnsEl = container.querySelector('[data-scope-columns]')!;
    const sidebarEl = container.querySelector('[data-scope-sidebar]')!;
    const plotEl = container.querySelector('[data-scope-plot-panel]')!;
    const managerEl = container.querySelector('[data-scope-channel-manager]')!;
    expect(columnsEl).toBeTruthy();
    expect(sidebarEl).toBeTruthy();
    expect(plotEl).toBeTruthy();
    expect(managerEl).toBeTruthy();
    expect(Array.from(columnsEl.children)).toEqual([sidebarEl, plotEl, managerEl]);
    expect(sidebarEl.contains(managerEl)).toBe(false);
    expect(sidebarEl.compareDocumentPosition(plotEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(plotEl.compareDocumentPosition(managerEl) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Default mount starts with 0 added channels, 0/0 badge, disabled 清空, and clean empty prompts
    expect(container.querySelectorAll('[data-scope-channel]')).toHaveLength(0);
    expect(container.querySelector('[data-scope-channel-count]')?.textContent?.trim()).toBe('0/0');
    expect(
      (container.querySelector('[data-scope-clear-channels]') as HTMLButtonElement).disabled,
    ).toBe(true);
    expect(container.querySelector('[data-scope-empty-prompt]')?.textContent).toContain(
      '暂未添加信号，请从左侧选择报文并点击「+ 添加」',
    );
    expect(container.querySelector('[data-scope-channel-list]')?.textContent).toContain(
      '暂无已添加信号，请从左侧报文列表点击「+ 添加」',
    );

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

    // All fields of 0x0001 render directly below with wireType badges, quantized 1 Hz value & + 添加 buttons
    const initialFields = Array.from(container.querySelectorAll('[data-scope-field]')).map((el) =>
      el.getAttribute('data-scope-field'),
    );
    expect(initialFields).toEqual([
      'game_type',
      'game_progress',
      'stage_remain_time',
      'SyncTimeStamp',
    ]);
    expect(container.querySelector('[data-scope-field-type="stage_remain_time"]')?.textContent).toBe(
      'uint16',
    );
    // 0x0001 is 1 Hz & uint16 ceil: t=12.0 (315.5 -> 316) held through t=12.34
    expect(
      container.querySelector('[data-scope-field-value="stage_remain_time"]')?.textContent,
    ).toBe('316 s');
    expect(
      container.querySelector('[data-scope-add-field="stage_remain_time"]')?.textContent,
    ).toContain('添加');

    // Switch Dropdown 2 to 0x0202 power_heat_data -> shows all 0x0202 fields with wireType badges
    act(() => {
      setNativeInputValue(pktSel, '0x0202');
    });
    const powerHeatFields = Array.from(container.querySelectorAll('[data-scope-field]')).map(
      (el) => el.getAttribute('data-scope-field'),
    );
    expect(powerHeatFields).toEqual([
      'buffer_energy',
      'shooter_17mm_barrel_heat',
      'shooter_42mm_barrel_heat',
    ]);
    expect(container.querySelector('[data-scope-field-type="shooter_42mm_barrel_heat"]')?.textContent).toBe('uint16');
    expect(container.querySelector('[data-scope-field-type="buffer_energy"]')?.textContent).toBe('uint16');
    // Since default starts empty, all fields start unadded until clicked
    expect(
      container.querySelector('[data-scope-add-field="shooter_42mm_barrel_heat"]')?.getAttribute(
        'data-scope-field-added',
      ),
    ).toBe('false');
    // Clicking + 添加 populates the RIGHT column and flips the left pill to 已添加
    act(() => {
      container
        .querySelector('[data-scope-add-field="shooter_42mm_barrel_heat"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(
      container.querySelector('[data-scope-add-field="shooter_42mm_barrel_heat"]')?.getAttribute(
        'data-scope-field-added',
      ),
    ).toBe('true');
    expect(managerEl.querySelector('[data-scope-channel="shooter_42mm_barrel_heat"]')).toBeTruthy();
    expect(container.querySelector('[data-scope-channel-count]')?.textContent?.trim()).toBe('1/1');
  });

  it('adds signals from left sidebar into the right-side 已添加信号 column, displays quantized values, toggles visibility/color/remove/clear, and persists via UserPreferencesStore', () => {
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
        shooter_42mm_barrel_heat: 52.0,
        buffer_energy: 48.2,
        shooter_17mm_barrel_heat: 25.3,
        stage_remain_time: 320.0,
      },
    });
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 10.5,
      values: {
        current_HP: 188,
        shooter_42mm_barrel_heat: 62.4,
        buffer_energy: 45.4,
        shooter_17mm_barrel_heat: 38.5,
        stage_remain_time: 319.5,
      },
    });

    act(() => {
      root.render(<OscilloscopeOverlay isOpen />);
    });

    // Starts with 0 channels
    expect(container.querySelectorAll('[data-scope-channel]')).toHaveLength(0);
    expect(container.querySelector('[data-scope-empty-prompt]')).toBeTruthy();

    // Add `stage_remain_time` from 0x0001
    act(() => {
      container
        .querySelector('[data-scope-add-field="stage_remain_time"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const pktSel = container.querySelector('[data-scope-select="packet"]') as HTMLSelectElement;
    // Add `current_HP` from 0x0201
    act(() => {
      setNativeInputValue(pktSel, '0x0201');
    });
    act(() => {
      container
        .querySelector('[data-scope-add-field="current_HP"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Add `shooter_42mm_barrel_heat`, `buffer_energy`, `shooter_17mm_barrel_heat` from 0x0202
    act(() => {
      setNativeInputValue(pktSel, '0x0202');
    });
    act(() => {
      container
        .querySelector('[data-scope-add-field="shooter_42mm_barrel_heat"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      container
        .querySelector('[data-scope-add-field="buffer_energy"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      container
        .querySelector('[data-scope-add-field="shooter_17mm_barrel_heat"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // Verify all 5 channels live inside the RIGHT column manager with STRICTLY DISTINCT colors
    const rightManager = container.querySelector('[data-scope-channel-manager]')!;
    const channelEls = Array.from(rightManager.querySelectorAll('[data-scope-channel]'));
    expect(channelEls.map((el) => el.getAttribute('data-scope-channel'))).toEqual([
      'stage_remain_time',
      'current_HP',
      'shooter_42mm_barrel_heat',
      'buffer_energy',
      'shooter_17mm_barrel_heat',
    ]);
    expect(container.querySelector('[data-scope-channel-count]')?.textContent?.trim()).toBe('5/5');
    const colors = channelEls.map((el) => el.getAttribute('data-channel-color'));
    expect(new Set(colors).size).toBe(5);

    // Integer uint16 wire quantization: 38.5 -> 39, 45.4 -> 45 J (NO fractional digits!)
    expect(rightManager.querySelector('[data-channel-value="shooter_17mm_barrel_heat"]')?.textContent).toBe(
      '39',
    );
    expect(rightManager.querySelector('[data-channel-value="buffer_energy"]')?.textContent).toBe('45 J');
    expect(container.querySelector('[data-scope-empty-prompt]')).toBeNull();

    // Every enabled channel's distinct color was genuinely stroked on Canvas2D
    const heatColor = rightManager
      .querySelector('[data-scope-channel="shooter_17mm_barrel_heat"]')!
      .getAttribute('data-channel-color')!;
    const hpColor = rightManager
      .querySelector('[data-scope-channel="current_HP"]')!
      .getAttribute('data-channel-color')!;
    expect(mock2d.strokedColors).toContain(heatColor);
    expect(mock2d.strokedColors).toContain(hpColor);
    expect(
      container.querySelector('[data-scope-plot-panel]')?.getAttribute('data-active-channels'),
    ).toBe('stage_remain_time,current_HP,shooter_42mm_barrel_heat,buffer_energy,shooter_17mm_barrel_heat');

    // Uncheck `current_HP` checkbox -> stays in right list with live value, disappears from canvas plot!
    mock2d.strokedColors.length = 0;
    const hpCheckbox = rightManager.querySelector(
      '[data-channel-checkbox="current_HP"]',
    ) as HTMLInputElement;
    expect(hpCheckbox.checked).toBe(true);
    act(() => {
      hpCheckbox.click();
    });
    expect(hpCheckbox.checked).toBe(false);
    expect(rightManager.querySelector('[data-scope-channel="current_HP"]')).toBeTruthy();
    expect(rightManager.querySelector('[data-channel-value="current_HP"]')?.textContent).toBe('188 HP');
    expect(container.querySelector('[data-scope-channel-count]')?.textContent?.trim()).toBe('4/5');
    expect(
      container.querySelector('[data-scope-plot-panel]')?.getAttribute('data-active-channels'),
    ).toBe('stage_remain_time,shooter_42mm_barrel_heat,buffer_energy,shooter_17mm_barrel_heat');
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
      rightManager
        .querySelector('[data-channel-color-swatch="current_HP"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const cycledColor = rightManager
      .querySelector('[data-scope-channel="current_HP"]')!
      .getAttribute('data-channel-color')!;
    expect(cycledColor).not.toBe(hpColor);

    // Remove single channel via × button
    act(() => {
      rightManager
        .querySelector('[data-scope-remove="buffer_energy"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(rightManager.querySelector('[data-scope-channel="buffer_energy"]')).toBeNull();
    expect(rightManager.querySelectorAll('[data-scope-channel]')).toHaveLength(4);

    // Verify UserPreferencesStore persisted the 4 added channels across full unmount/remount
    expect(readUserPreferences().oscilloscope?.selectedChannels).toHaveLength(4);
    act(() => {
      root.unmount();
    });
    root = createRoot(container);
    act(() => {
      root.render(<OscilloscopeOverlay isOpen />);
    });
    expect(container.querySelectorAll('[data-scope-channel]')).toHaveLength(4);
    expect(container.querySelector('[data-scope-channel="current_HP"]')).toBeTruthy();

    // Clear all channels via header 清空 button -> persists empty [] across remount
    act(() => {
      container
        .querySelector('[data-scope-clear-channels]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelectorAll('[data-scope-channel]')).toHaveLength(0);
    expect(container.querySelector('[data-scope-channel-count]')?.textContent?.trim()).toBe('0/0');
    expect(container.querySelector('[data-scope-empty-prompt]')?.textContent).toContain(
      '暂未添加信号，请从左侧选择报文并点击「+ 添加」',
    );
    expect(
      container.querySelector('[data-scope-plot-panel]')?.getAttribute('data-active-channels'),
    ).toBe('');
    expect(readUserPreferences().oscilloscope?.selectedChannels).toEqual([]);
  });

  it('simulates exact 1/3/10 Hz & event-triggered zero-order hold cadences, C wire-type quantization, continuous non-referee telemetry, and step-after staircase plotting', () => {
    // 1. Exact slot calculation on rational boundaries
    expect(computeRefereePacketSlot(0.95, 1)).toBe(0);
    expect(computeRefereePacketSlot(1.0, 1)).toBe(1);
    expect(computeRefereePacketSlot(0.33, 3)).toBe(0);
    expect(computeRefereePacketSlot(1 / 3, 3)).toBe(1);
    expect(computeRefereePacketSlot(2 / 3, 3)).toBe(2);
    expect(computeRefereePacketSlot(0.09, 10)).toBe(0);
    expect(computeRefereePacketSlot(0.1, 10)).toBe(1);
    expect(computeRefereePacketSlot(0.1 + 0.2, 10)).toBe(3);

    // 2. 1 Hz packet (0x0203.x float32 & 0x0001.stage_remain_time uint16 ceil) holds across 0.05..0.95s, steps at >=1.0s
    const latch1Hz = new RefereePacketLatch();
    const x0 = 1.111111111111;
    const x1 = 4.444444444444;
    expect(Math.fround(x0)).not.toBe(x0); // real IEEE-754 float32 precision loss
    const s1 = latch1Hz.processSample(0.05, { x: x0, stage_remain_time: 300.9 });
    const s2 = latch1Hz.processSample(0.25, { x: 1.8888, stage_remain_time: 300.7 });
    const s3 = latch1Hz.processSample(0.5, { x: 2.5555, stage_remain_time: 300.4 });
    const s4 = latch1Hz.processSample(0.95, { x: 3.7777, stage_remain_time: 300.05 });
    const s5 = latch1Hz.processSample(1.0, { x: x1, stage_remain_time: 299.4 });
    const s6 = latch1Hz.processSample(1.5, { x: 9.9999, stage_remain_time: 298.1 });

    expect(s1.values.x).toBe(Math.fround(x0));
    expect(s2.values.x).toBe(Math.fround(x0));
    expect(s3.values.x).toBe(Math.fround(x0));
    expect(s4.values.x).toBe(Math.fround(x0));
    expect(s5.values.x).toBe(Math.fround(x1));
    expect(s6.values.x).toBe(Math.fround(x1));

    expect(s1.values.stage_remain_time).toBe(301);
    expect(s2.values.stage_remain_time).toBe(301);
    expect(s3.values.stage_remain_time).toBe(301);
    expect(s4.values.stage_remain_time).toBe(301);
    expect(s5.values.stage_remain_time).toBe(300);
    expect(s6.values.stage_remain_time).toBe(300);

    // 3. 10 Hz packet (0x0202.buffer_energy & shooter_17mm_barrel_heat uint16) steps every 0.1s with integer precision loss
    const latch10Hz = new RefereePacketLatch();
    const p0 = latch10Hz.processSample(0.01, {
      buffer_energy: 59.43,
      shooter_17mm_barrel_heat: 42.6,
      chassis_power_limit: 55.3,
    });
    const p1 = latch10Hz.processSample(0.05, {
      buffer_energy: 58.1,
      shooter_17mm_barrel_heat: 44.9,
      chassis_power_limit: 60.8,
    });
    const p2 = latch10Hz.processSample(0.09, {
      buffer_energy: 57.2,
      shooter_17mm_barrel_heat: 46.2,
      chassis_power_limit: 70.4,
    });
    const p3 = latch10Hz.processSample(0.1, {
      buffer_energy: 57.7,
      shooter_17mm_barrel_heat: 45.4,
      chassis_power_limit: 60.8,
    });
    const p4 = latch10Hz.processSample(0.15, {
      buffer_energy: 50.0,
      shooter_17mm_barrel_heat: 90.0,
      chassis_power_limit: 80.0,
    });

    expect(p0.values.buffer_energy).toBe(59);
    expect(p1.values.buffer_energy).toBe(59);
    expect(p2.values.buffer_energy).toBe(59);
    expect(p3.values.buffer_energy).toBe(58);
    expect(p4.values.buffer_energy).toBe(58);

    expect(p0.values.shooter_17mm_barrel_heat).toBe(43);
    expect(p2.values.shooter_17mm_barrel_heat).toBe(43);
    expect(p3.values.shooter_17mm_barrel_heat).toBe(45);
    expect(p0.values.chassis_power_limit).toBe(55);
    expect(p3.values.chassis_power_limit).toBe(61);

    // 4. 3 Hz packet (0x0003) steps every 1/3s and clamps damage_difference to int16 [-32768, 32767]
    const latch3Hz = new RefereePacketLatch();
    const h0 = latch3Hz.processSample(0.05, { damage_difference: 50000 });
    const h1 = latch3Hz.processSample(0.3, { damage_difference: -50000 });
    const h2 = latch3Hz.processSample(1 / 3, { damage_difference: -50000 });
    const h3 = latch3Hz.processSample(0.65, { damage_difference: 1234 });
    const h4 = latch3Hz.processSample(2 / 3, { damage_difference: 1234.6 });

    expect(h0.values.damage_difference).toBe(32767);
    expect(h1.values.damage_difference).toBe(32767);
    expect(h2.values.damage_difference).toBe(-32768);
    expect(h3.values.damage_difference).toBe(-32768);
    expect(h4.values.damage_difference).toBe(1235);

    // 5. 0x0104 (1 Hz + immediate penalty change)
    const latchWarn = new RefereePacketLatch();
    const w0 = latchWarn.processSample(0.1, { level: 0, offending_robot_id: 0, count: 0 });
    const w1 = latchWarn.processSample(0.2, { level: 2, offending_robot_id: 3, count: 1 });
    expect(w0.values.level).toBe(0);
    expect(w1.values.level).toBe(2);
    expect(w1.values.count).toBe(1);

    // 6. Event-triggered packets (0x0206 hurt, 0x0207 shoot, 0x0002 result) stay latched until trigger event
    const latchEvt = new RefereePacketLatch();
    const e0 = latchEvt.processSample(0.1, {
      hit_sequence: 0,
      armor_id: 0,
      hit_position_x: 0,
      launching_frequency: 0,
      initial_speed: 25.0,
      game_progress: 4,
      winner: 0,
    });
    // Non-triggered frame: hit_sequence unchanged, launching_frequency=0, match still in progress -> HOLD!
    const e1 = latchEvt.processSample(0.2, {
      hit_sequence: 0,
      armor_id: 3,
      hit_position_x: 150,
      launching_frequency: 0,
      initial_speed: 21.5,
      game_progress: 4,
      winner: 0,
    });
    // Trigger hit + shot + match end!
    const e2 = latchEvt.processSample(0.3, {
      hit_sequence: 1,
      armor_id: 2,
      hit_position_x: 40000,
      launching_frequency: 12.4,
      initial_speed: 24.85,
      game_progress: 5,
      winner: 1,
    });
    // Subsequent non-triggered frame holds latched values!
    const e3 = latchEvt.processSample(0.4, {
      hit_sequence: 1,
      armor_id: 0,
      hit_position_x: 0,
      launching_frequency: 0,
      initial_speed: 18.0,
      game_progress: 5,
      winner: 2,
    });

    expect(e0.values.armor_id).toBe(0);
    expect(e1.values.armor_id).toBe(0);
    expect(e1.values.hit_position_x).toBe(0);
    expect(e1.values.initial_speed).toBe(Math.fround(25.0));
    expect(e1.values.winner).toBe(0);

    expect(e2.values.hit_sequence).toBe(1);
    expect(e2.values.armor_id).toBe(2);
    expect(e2.values.hit_position_x).toBe(32767); // int16 clamp
    expect(e2.values.launching_frequency).toBe(12); // uint8 round
    expect(e2.values.initial_speed).toBe(Math.fround(24.85)); // float32
    expect(e2.values.winner).toBe(1);

    expect(e3.values.armor_id).toBe(2);
    expect(e3.values.hit_position_x).toBe(32767);
    expect(e3.values.launching_frequency).toBe(12);
    expect(e3.values.initial_speed).toBe(Math.fround(24.85));
    expect(e3.values.winner).toBe(1);

    // 7. Continuous motor/battery/capacitor telemetry updates every frame without ZOH or integer quantization
    const latchCont = new RefereePacketLatch();
    const c0 = latchCont.processSample(0.02, {
      x: 1.0,
      wheel_left_rad_s: 100.25,
      battery_bus_voltage_v: 23.91,
      cap_energy_pct: 88.12,
    });
    const c1 = latchCont.processSample(0.05, {
      x: 2.5,
      wheel_left_rad_s: 112.75,
      battery_bus_voltage_v: 23.82,
      cap_energy_pct: 87.64,
    });
    expect(c0.values.x).toBe(1);
    expect(c1.values.x).toBe(1); // 0x0203 held at 1 Hz!
    expect(c0.values.wheel_left_rad_s).toBe(100.25);
    expect(c1.values.wheel_left_rad_s).toBe(112.75);
    expect(c1.values.battery_bus_voltage_v).toBe(23.82);
    expect(c1.values.cap_energy_pct).toBe(87.64);

    // 8. Canvas2D renders crisp step-after staircase for referee channels vs direct polyline for continuous motor channels
    const mock2d = createMockCanvas2dContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mock2d.ctx as never);

    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 0.2,
      values: { x: 1.0, wheel_left_rad_s: 100 },
    });
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 1.2,
      values: { x: 5.0, wheel_left_rad_s: 200 },
    });

    act(() => {
      root.render(<OscilloscopeOverlay isOpen />);
    });

    // Add 0x0203.x (referee discrete step-after)
    const pktSel = container.querySelector('[data-scope-select="packet"]') as HTMLSelectElement;
    act(() => {
      setNativeInputValue(pktSel, '0x0203');
    });
    mock2d.ctx.lineTo.mockClear();
    mock2d.ctx.moveTo.mockClear();
    act(() => {
      container
        .querySelector('[data-scope-add-field="x"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // Grid draws 13 lineTo calls (6 horiz + 7 vert); referee step between 2 differing points emits TWO lineTo calls (horizontal hold + vertical jump)!
    const refLineCalls = mock2d.ctx.lineTo.mock.calls.slice(13);
    expect(refLineCalls).toHaveLength(2);
    expect(refLineCalls[0][0]).toBeCloseTo(refLineCalls[1][0], 5); // same X (vertical jump!)
    expect(refLineCalls[0][1]).not.toBeCloseTo(refLineCalls[1][1], 5); // different Y

    // Switch to ONLY continuous motor channel -> draws single direct diagonal lineTo (no staircase step)
    act(() => {
      container
        .querySelector('[data-scope-clear-channels]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const catSel = container.querySelector('[data-scope-select="category"]') as HTMLSelectElement;
    act(() => {
      setNativeInputValue(catSel, 'motor');
    });
    mock2d.ctx.lineTo.mockClear();
    act(() => {
      container
        .querySelector('[data-scope-add-field="wheel_left_rad_s"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const motorLineCalls = mock2d.ctx.lineTo.mock.calls.slice(13);
    expect(motorLineCalls).toHaveLength(1);

    // 9. Switching selectedRobotId resets the RefereePacketLatch cleanly within the same 1 Hz slot
    act(() => {
      useAppStore.getState().clearOscilloscopeSamples();
      useAppStore.getState().pushOscilloscopeSample({
        timestampS: 2.1,
        values: { x: 2.5 },
      });
      useAppStore.getState().setSelectedRobotId(4);
    });
    act(() => {
      setNativeInputValue(catSel, 'referee');
    });
    const pktSelAfter = container.querySelector('[data-scope-select="packet"]') as HTMLSelectElement;
    act(() => {
      setNativeInputValue(pktSelAfter, '0x0203');
    });
    expect(container.querySelector('[data-scope-field-value="x"]')?.textContent).toBe('2.50 m');
  });

  it('removes fake 演示波形, uses 2027 己方 1 号重装血量 naming, derives real non-sinusoidal telemetry, and supports bottom-right resize grip clamping', () => {
    const mock2d = createMockCanvas2dContext();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(mock2d.ctx as never);

    // 2027 naming for slot-1 robot
    const ally1Hp = getRefereeSignalById('ref.0x0003.ally_1_robot_HP');
    expect(ally1Hp?.zhLabel).toBe('己方 1 号重装血量');

    // No invented motor readings when a raw sample is unavailable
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
    expect(derivedT1.wheel_left_rad_s).toBe(0);
    expect(derivedT2.wheel_left_rad_s).toBe(0);
    expect(derivedT1.friction_wheel_rad_s).toBe(0);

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
        wheel_left_rad_s: 145.5,
        friction_wheel_rad_s: -712.125,
        chassis_speed_mps: 2.35,
      },
    });
    expect(derivedReal.x).toBe(6.25);
    expect(derivedReal.y).toBe(-2.4);
    expect(derivedReal.armor_id).toBe(2);
    expect(derivedReal.hit_sequence).toBe(3);
    expect(derivedReal.hit_position_x).toBe(72);
    expect(derivedReal.dart_remaining_time).toBe(12);
    expect(derivedReal.wheel_left_rad_s).toBe(145.5);
    expect(derivedReal.friction_wheel_rad_s).toBe(-712.125);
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
    expect(shrunkW).toBeGreaterThanOrEqual(760);
    expect(shrunkH).toBeGreaterThanOrEqual(380);

    // Clamps strictly to min dimensions on extreme inward drag
    act(() => {
      window.dispatchEvent(new PointerEvt('pointermove', { bubbles: true, clientX: 50, clientY: 50 }));
      window.dispatchEvent(new PointerEvt('pointerup', { bubbles: true }));
    });
    expect(parseFloat(scopeEl.style.width)).toBe(760);
    expect(parseFloat(scopeEl.style.height)).toBe(380);
  });

  it('renders standalone PositionIndicatorsOverlay (3D 位置指示), organizes 3 clean categories (裁判系统/电机与机构/电控与传感), keeps unchecked rows compact, expands 6-DOF pose when checked, and remembers selection across close/reopen', () => {
    act(() => {
      root.render(<PositionIndicatorsOverlay isOpen />);
    });

    expect(container.querySelector('[data-position-indicators-view]')).toBeTruthy();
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
    expect(expectedMarkers.some((m) => m.id === 'referee_muzzle_detector')).toBe(false);
    expect(container.querySelector('[data-marker-category="referee"] [data-marker-item="sensor_fpv"]')?.textContent).toContain('图传发送端');
    expect(container.querySelector('[data-marker-category="electronics"] [data-marker-item="sensor_fpv"]')).toBeNull();
    expect(container.textContent).not.toMatch(/测速与热量检测|FPV 图传相机|IMU/);
    expect(expectedMarkers.some((m) => m.id === 'motor_left_wheel_joint')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'motor_right_wheel_joint')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'actuator_left_hip_joint')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'actuator_launcher')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'mcu_board_lower')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'mcu_board_upper')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'sensor_fpv' && m.link === 'fpv_cam_link' && m.shape === 'camera-fov')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'sensor_cam_aim' && m.link === 'industrial_cam_link' && m.shape === 'camera-fov')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'sensor_lidar_lidar' && m.link === 'mid360_link' && m.shape === 'lidar-360')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'imu_base')).toBe(false);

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

    // Close & reopen PositionIndicatorsOverlay -> remembers checked camera AND robot origin toggle!
    act(() => {
      root.render(<PositionIndicatorsOverlay isOpen={false} />);
    });
    expect(container.querySelector('[data-scope-3d-marker-tab]')).toBeNull();

    act(() => {
      root.render(<PositionIndicatorsOverlay isOpen />);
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
    const fpvPose = container.querySelector('[data-marker-pose-6dof="sensor_fpv"]')!;
    for (const axis of ['X', 'Y', 'Z', 'Roll', 'Pitch', 'Yaw']) {
      expect(fpvPose.textContent).toContain(axis);
    }

    act(() => {
      container
        .querySelector('[data-marker-action="clear-all"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(getSelectedMarkerIds().size).toBe(0);

    // Manifest-driven adaptation for 4-wheel folding tunnel_sentry (single MCU + 4 wheels + fold actuators)
    const sentryMarkers = resolveManifestMarkers('tunnel_sentry');
    expect(sentryMarkers.filter((m) => m.id === 'sensor_fpv')).toMatchObject([
      { category: 'referee', label: '图传发送端', shape: 'camera-fov' },
    ]);
    expect(sentryMarkers.filter((m) => m.id.startsWith('motor_wheel_'))).toHaveLength(4);
    expect(sentryMarkers.some((m) => m.id === 'actuator_pitch1_joint')).toBe(true);
    expect(sentryMarkers.some((m) => m.id === 'actuator_yaw2_joint')).toBe(true);
    expect(sentryMarkers.filter((m) => m.id.startsWith('mcu_board_'))).toHaveLength(1);
    const sentryLidar = sentryMarkers.find((m) => m.shape === 'lidar-360')!;
    expect(sentryLidar.localRpyDeg?.[0]).toBeCloseTo(-15, 2);
    expect(sentryLidar.localRpyDeg?.[1]).toBeCloseTo(0, 2);
    expect(sentryLidar.localRpyDeg?.[2]).toBeCloseTo(180, 2);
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
        label: '图传发送端',
        link: 'fpv_cam_link',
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

  it('uses imported armor coordinates without requiring side labels', () => {
    const registry = new RobotManifestRegistry();
    const profile = structuredClone(registry.getSync('wheel_leg'));
    profile.profileId = 'mounts_only';
    profile.mounts.armor = [{ id: 0, parentLink: 'base_link', localPosMj: [0.35, 0.03, -0.04], outwardNormalMj: [1, 0, 0] }];
    registry.register(profile);
    const markers = resolveManifestMarkers(profile.profileId, registry).filter(m => m.shape === 'armor');
    expect(markers).toMatchObject([{
      id: 'armor_front_0', label: '前装甲板', localXyz: [0.35, 0.03, -0.04], plateSizeM: [0.111, 0.096],
    }]);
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

    expect(armor.plateSizeM).toEqual([0.111, 0.096]);
    expect(armorWf.polygons).toHaveLength(1);
    expect(armorWf.polygons[0].points.split(' ')).toHaveLength(8);
    expect(armorWf.lines).toHaveLength(13); // eight edges, normal and four arrow barbs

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

    // Toggle ONLY robot origin -> overlay mounts with Canvas2D (0 SVG lines) and RGB XYZ triad axis tips
    act(() => {
      toggleRobotOrigin();
    });
    expect(container.querySelector('[data-robot-3d-marker-overlay]')).toBeTruthy();
    expect(container.querySelector('[data-robot-3d-marker-canvas]')).toBeTruthy();
    expect(container.querySelectorAll('svg line')).toHaveLength(0);
    const originCallout = container.querySelector('[data-marker-shape="origin"]');
    expect(originCallout).toBeTruthy();
    expect(originCallout?.getAttribute('data-origin-axis-tips')).toBe('X,Y,Z');
    expect(
      container.querySelector(`[data-marker-callout="${ROBOT_ORIGIN_MARKER_ID}"]`)?.textContent,
    ).toBe('机器人原点');

    // Toggle industrial camera + MID-360 lidar + wheel motor -> renders all 3D shapes on Canvas2D (0 SVG <line>)
    act(() => {
      toggleMarker('sensor_fpv');
      toggleMarker('sensor_cam_aim');
      toggleMarker('sensor_lidar_lidar');
      toggleMarker('motor_left_wheel_joint');
    });

    expect(container.querySelectorAll('svg line')).toHaveLength(0);
    const camGroup = container.querySelector('[data-marker-id="sensor_cam_aim"]');
    expect(camGroup?.getAttribute('data-marker-shape')).toBe('camera-fov');
    expect(camGroup?.getAttribute('data-camera-aspect')).toBe('1.333');
    expect(Number(camGroup?.getAttribute('data-line-count'))).toBeGreaterThanOrEqual(15);

    const lidarGroup = container.querySelector('[data-marker-id="sensor_lidar_lidar"]');
    expect(lidarGroup?.getAttribute('data-marker-shape')).toBe('lidar-360');
    expect(Number(lidarGroup?.getAttribute('data-line-count'))).toBeGreaterThan(100);

    expect(
      container.querySelector('[data-marker-callout="sensor_cam_aim"]')?.textContent,
    ).toBe('工业相机');
    expect(container.querySelector('[data-marker-callout="sensor_fpv"]')?.textContent).toBe('图传发送端');
    expect(
      container.querySelector('[data-marker-callout="motor_left_wheel_joint"]')?.textContent,
    ).toBe('底盘左轮电机');
  });
});
