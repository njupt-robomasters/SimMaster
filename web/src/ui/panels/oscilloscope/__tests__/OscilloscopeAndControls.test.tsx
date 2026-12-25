// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAppStore } from '@/store';
import { TacticalNumberSlider } from '@/ui/common/TacticalNumberSlider';
import {
  DESKTOP_DOWNLOAD_COMING_SOON_MESSAGE,
  DesktopClientHoverTip,
} from '@/ui/common/DesktopClientHoverTip';
import {
  Robot3dMarkerOverlay,
  projectRobotMarkersTo2D,
} from '@/ui/hud/Robot3dMarkerOverlay';
import { OscilloscopeOverlay } from '@/ui/panels/OscilloscopeOverlay';
import {
  clearMarkers,
  getSelectedMarkerIds,
  resolveManifestMarkers,
  toggleMarker,
} from '@/ui/panels/oscilloscope/markerSelectionStore';
import {
  DEFAULT_SCOPE_SIGNAL_IDS,
  REFEREE_SIGNAL_CATEGORIES,
  getRefereeSignalById,
  getSignalsForSubgroup,
  getSubgroupsForCategory,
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

  it('opens on hover, stays open across grace delay into popover, invokes wakeup and shows friendly coming-soon download toast', () => {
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
    expect(popover.textContent).toContain('唤起本地端');
    expect(popover.textContent).toContain('下载客户端');

    // Mouse leaves trigger, enters popover within grace delay -> stays open
    act(() => {
      wrapper.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
      vi.advanceTimersByTime(80);
      popover.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      vi.advanceTimersByTime(200);
    });
    expect(container.querySelector('[data-desktop-hover-popover]')).toBeTruthy();

    // Click「唤起本地端」-> calls wakeupLocalEngine
    act(() => {
      container
        .querySelector('[data-desktop-action="wakeup"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(wakeupSpy).toHaveBeenCalledTimes(1);

    // Click「下载客户端」-> shows friendly coming-soon toast, NEVER calls broken external window.open
    act(() => {
      container
        .querySelector('[data-desktop-action="download"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(openSpy).not.toHaveBeenCalled();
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

describe('OscilloscopeOverlay — 2-Tab Referee Packet Scope & 3D Marker Selection', () => {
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

  it('covers all 5 required referee/motor categories with official 2027 English field names & legacy key resolution', () => {
    expect(REFEREE_SIGNAL_CATEGORIES.map((c) => c.id)).toEqual([
      'robot_status',
      'power_heat',
      'projectile_economy',
      'match_buff',
      'motor_chassis',
    ]);
    expect(DEFAULT_SCOPE_SIGNAL_IDS).toEqual([
      'ref.0x0201.current_HP',
      'ref.0x0202.chassis_power',
      'ref.0x0202.buffer_energy',
    ]);

    for (const cat of REFEREE_SIGNAL_CATEGORIES) {
      const subgroups = getSubgroupsForCategory(cat.id);
      expect(subgroups.length).toBeGreaterThan(0);
      for (const grp of subgroups) {
        expect(getSignalsForSubgroup(cat.id, grp.id).length).toBeGreaterThan(0);
      }
    }

    const hpSig = getRefereeSignalById('ref.0x0201.current_HP')!;
    const bufSig = getRefereeSignalById('ref.0x0202.buffer_energy')!;
    expect(
      resolveSampleSignalValue({ timestampS: 1, values: { current_HP: 185 } }, hpSig),
    ).toBe(185);
    expect(
      resolveSampleSignalValue({ timestampS: 1, values: { 'referee.hp': 170 } }, hpSig),
    ).toBe(170);
    expect(
      resolveSampleSignalValue({ timestampS: 1, values: { 'power.supercap_pct': 50 } }, bufSig),
    ).toBeCloseTo(30, 5);
  });

  it('renders strictly 2 tabs, clean sampling header without control-mode badge, 3 default channels, cascading adder, and channel toggle/remove', () => {
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 12.34,
      values: {
        current_HP: 195,
        chassis_power: 54.2,
        buffer_energy: 48.5,
        shooter_17mm_1_barrel_heat: 32.0,
        wheel_left_rpm: 245.5,
      },
    });

    act(() => {
      root.render(<OscilloscopeOverlay isOpen />);
    });

    // Strictly 2 tabs — zero peripheral tab
    const tabs = Array.from(container.querySelectorAll('[data-scope-tab]')).map((el) =>
      el.textContent?.trim(),
    );
    expect(tabs).toEqual(['实时波形', '3D 位置指示']);
    expect(container.textContent).not.toContain('外设与链路');
    expect(container.textContent).not.toContain('外设与电路');

    // Clean top-right header: NO `键鼠直控`, shows green `采样中` + `t = 12.34s`, switches to `已暂停`
    expect(container.textContent).not.toContain('键鼠直控');
    expect(container.textContent).not.toContain('单片机仿真');
    expect(container.querySelector('[data-scope-status="sampling"]')?.textContent).toContain('采样中');
    expect(container.querySelector('[data-scope-clock]')?.textContent).toContain('t = 12.34s');

    act(() => {
      container
        .querySelector('[data-scope-toggle-pause]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(container.querySelector('[data-scope-status="paused"]')?.textContent).toContain('已暂停');

    // Pre-populated with ONLY 3 clean default channels
    const initialChannels = Array.from(container.querySelectorAll('[data-scope-channel]')).map(
      (el) => el.getAttribute('data-scope-channel'),
    );
    expect(initialChannels).toEqual(['current_HP', 'chassis_power', 'buffer_energy']);
    expect(container.textContent).toContain('当前血量');
    expect(container.textContent).toContain('底盘实时功率');
    expect(container.textContent).toContain('缓冲能量');

    // Cascading dropdown selection: Category -> Subgroup -> Field -> "+ 添加"
    const catSel = container.querySelector('[data-scope-select="category"]') as HTMLSelectElement;
    const subSel = container.querySelector('[data-scope-select="subgroup"]') as HTMLSelectElement;
    const fldSel = container.querySelector('[data-scope-select="field"]') as HTMLSelectElement;
    const addBtn = container.querySelector('[data-scope-add-channel]') as HTMLButtonElement;

    act(() => {
      setNativeInputValue(catSel, 'power_heat');
    });
    act(() => {
      setNativeInputValue(subSel, 'barrel_heat');
    });
    expect(fldSel.textContent).toContain('shooter_17mm_1_barrel_heat 17mm枪口热量');

    act(() => {
      setNativeInputValue(fldSel, 'ref.0x0202.shooter_17mm_1_barrel_heat');
    });
    act(() => {
      addBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // Also add a motor telemetry channel from `motor_chassis`
    act(() => {
      setNativeInputValue(catSel, 'motor_chassis');
    });
    act(() => {
      setNativeInputValue(subSel, 'chassis_wheels');
    });
    expect(fldSel.textContent).toContain('wheel_left_rpm 左轮转速');
    act(() => {
      addBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    const afterAdd = Array.from(container.querySelectorAll('[data-scope-channel]')).map((el) =>
      el.getAttribute('data-scope-channel'),
    );
    expect(afterAdd).toEqual([
      'current_HP',
      'chassis_power',
      'buffer_energy',
      'shooter_17mm_1_barrel_heat',
      'wheel_left_rpm',
    ]);

    // Remove a channel via × button
    act(() => {
      container
        .querySelector('[data-scope-remove="buffer_energy"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const afterRemove = Array.from(container.querySelectorAll('[data-scope-channel]')).map((el) =>
      el.getAttribute('data-scope-channel'),
    );
    expect(afterRemove).not.toContain('buffer_energy');
    expect(afterRemove).toHaveLength(4);
  });

  it('switches to Tab 2 (3D 位置指示), lists manifest-driven mounts & joints, and syncs select/all/clear to markerSelectionStore', () => {
    act(() => {
      root.render(<OscilloscopeOverlay isOpen defaultTab="indicators" />);
    });

    expect(container.querySelector('[data-scope-3d-marker-tab]')).toBeTruthy();
    const expectedMarkers = resolveManifestMarkers('wheel_leg');
    expect(expectedMarkers.some((m) => m.id === 'imu_base')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'sensor_fpv')).toBe(true);
    expect(expectedMarkers.some((m) => m.id.startsWith('sensor_lidar_'))).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'sensor_uwb')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'weapon_muzzle')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'motor_left_wheel_joint')).toBe(true);
    expect(expectedMarkers.some((m) => m.id === 'motor_right_wheel_joint')).toBe(true);

    // Check one marker via checkbox
    const muzzleCheckbox = container.querySelector(
      '[data-marker-item="weapon_muzzle"] input[type="checkbox"]',
    ) as HTMLInputElement;
    expect(muzzleCheckbox).toBeTruthy();
    act(() => {
      muzzleCheckbox.click();
    });
    expect(getSelectedMarkerIds().has('weapon_muzzle')).toBe(true);

    // Click「全选」
    act(() => {
      container
        .querySelector('[data-marker-action="select-all"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(getSelectedMarkerIds().size).toBe(expectedMarkers.length);

    // Click「清空」
    act(() => {
      container
        .querySelector('[data-marker-action="clear-all"]')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(getSelectedMarkerIds().size).toBe(0);

    // Manifest-driven adaptation for 4-wheel tunnel_sentry
    const sentryMarkers = resolveManifestMarkers('tunnel_sentry');
    expect(sentryMarkers.filter((m) => m.category === 'motor')).toHaveLength(4);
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
        category: 'sensor' as const,
        label: '中心',
        subtitle: 'base',
        link: 'base_link',
        localXyz: [0, 0, 0] as [number, number, number],
        color: '#00D4FF',
      },
      {
        id: 'front',
        category: 'weapon' as const,
        label: '枪口',
        subtitle: 'muzzle',
        link: 'gimbal_pitch_link',
        localXyz: [0.5, 0, 0.2] as [number, number, number],
        color: '#FB7185',
      },
      {
        id: 'behind',
        category: 'motor' as const,
        label: '相机后方点',
        subtitle: 'test',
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

  it('returns null when nothing is selected and reactively renders reticles & callout pills when markers are toggled', () => {
    act(() => {
      root.render(
        <Robot3dMarkerOverlay
          cameraPos={{ x: 0, y: -3, z: 0.8 }}
          cameraLookAt={{ x: 0, y: 0, z: 0.4 }}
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

    // Toggle two markers in shared markerSelectionStore -> overlay updates immediately
    act(() => {
      toggleMarker('weapon_muzzle');
      toggleMarker('motor_left_wheel_joint');
    });

    const overlay = container.querySelector('[data-robot-3d-marker-overlay]');
    expect(overlay).toBeTruthy();
    expect(container.querySelector('[data-marker-callout="weapon_muzzle"]')?.textContent).toContain(
      '[发射机构枪口]',
    );
    expect(
      container.querySelector('[data-marker-callout="motor_left_wheel_joint"]')?.textContent,
    ).toContain('[底盘左轮电机]');
  });
});
