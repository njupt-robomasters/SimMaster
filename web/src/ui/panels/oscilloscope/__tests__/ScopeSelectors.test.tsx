// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearUserPreferences, patchUserPreferences, readUserPreferences } from '@/app/UserPreferencesStore';
import { useAppStore } from '@/store';
import { OscilloscopeOverlay } from '../../OscilloscopeOverlay';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

describe('real-time scope signal browser', () => {
  let container: HTMLDivElement;
  let root: Root;
  const find = (selector: string) => container.querySelector<HTMLElement>(selector);
  const options = (kind: string) => Array.from(
    container.querySelectorAll(`[data-scope-select="${kind}"] option`), item => item.textContent,
  );
  const choose = (kind: string, value: string) => {
    const select = container.querySelector<HTMLSelectElement>(`[data-scope-select="${kind}"]`)!;
    act(() => {
      select.value = value;
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };

  beforeEach(() => {
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    clearUserPreferences();
    useAppStore.getState().resetStore();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    clearUserPreferences();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('only shows useful subgroups and never presents a local sample key as a protocol field', () => {
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 1,
      values: {
        battery_bus_voltage_v: 24.31, battery_bus_current_a: 1.21, battery_bus_power_w: 29.4, battery_voltage_drop_v: 0.89,
        cap_energy_pct: 75, cap_energy_j: 1500, cap_terminal_v: 20.66, cap_target_power_w: 60,
        feeder_rad_s: -11.25, friction_wheel_rad_s: 715.75,
      },
    });
    act(() => root.render(<OscilloscopeOverlay isOpen />));
    expect(options('category')).toEqual(['裁判系统', '电机', '电池母线', '超级电容']);
    choose('category', 'motor');
    expect(options('packet')).toEqual(['底盘 (chassis)', '云台 (gimbal)', '发射机构 (ammo-booster)']);
    choose('packet', 'launcher_motors');
    expect(find('[data-scope-field-value="feeder_rad_s"]')?.textContent).toBe('-11.3 rad/s');
    expect(find('[data-scope-field-value="friction_wheel_rad_s"]')?.textContent).toBe('715.8 rad/s');
    act(() => find('[data-scope-add-field="feeder_rad_s"]')!.click());

    for (const [category, rows] of [
      ['battery', ['母线电压24.31 V', '母线电流1.21 A', '母线功率29.4 W', '内阻压降0.89 V']],
      ['capacitor', ['电容电量75.0 %', '电容能量1500.0 J', '电容电压20.66 V', '目标功率60.0 W']],
    ] as const) {
      choose('category', category);
      expect(find('[data-scope-select="packet"]')).toBeNull();
      expect(find('[data-scope-field-type]')).toBeNull();
      const fields = Array.from(container.querySelectorAll<HTMLElement>('[data-scope-field]'));
      expect(fields.map(el => el.textContent)).toEqual(rows.map(label => label + '添加'));
      act(() => fields.forEach(field => field.querySelector('button')!.click()));
      const accessibleText = Array.from(container.querySelectorAll('[title], [aria-label]'),
        el => el.getAttribute('title') ?? el.getAttribute('aria-label'));
      expect([container.textContent, ...accessibleText].join(' ')).not.toMatch(
        /float64|虚拟缓冲能量|目标功率上限|battery_|cap_|feeder_|friction_|MOTOR|CAP|BAT/,
      );
    }
    expect(find('[data-scope-channel-count]')?.textContent).toBe('9/9');
    expect(find('[data-channel-value="feeder_rad_s"]')?.textContent).toBe('-11.3 rad/s');
    expect(find('[data-cursor-channel="cap_target_power_w"]')?.textContent).toContain('目标功率60.0 W');

    choose('category', 'referee');
    expect(options('packet')[0]).toBe('比赛状态数据 (0x0001 game_status)');
    expect(find('[data-scope-field-type="stage_remain_time"]')?.textContent).toBe('uint16');
    expect(find('[data-scope-field-list]')?.textContent).toContain('stage_remain_time');
  });

  it('keeps canonical measured electrical channels, deduplicates, and drops unknown legacy IDs', () => {
    patchUserPreferences({ oscilloscope: { selectedChannels: [
      { signalId: 'motor.chassis_power', color: '#abcdef', visible: true },
      { signalId: 'battery.bus_current_a', color: '#334455', visible: false },
      { signalId: 'battery.bus_voltage_v', color: '#123456', visible: true },
      { signalId: 'battery.bus_voltage_v', color: '#654321', visible: true },
      { signalId: 'ref.0x0202.chassis_power', color: '#999999', visible: true },
    ] } });
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 1, values: { chassis_power: 62.5, battery_bus_current_a: 2.25, battery_bus_voltage_v: 24.15 },
    });
    act(() => root.render(<OscilloscopeOverlay isOpen />));
    expect(find('[data-scope-channel-count]')?.textContent).toBe('2/3');
    expect(find('[data-scope-channel="battery_bus_voltage_v"]')?.dataset.channelColor).toBe('#123456');
    expect(find('[data-channel-value="chassis_power"]')?.textContent).toBe('62.5 W');
    expect(find('[data-channel-value="battery_bus_voltage_v"]')?.textContent).toBe('24.15 V');
    act(() => find('[data-channel-checkbox="battery_bus_current_a"]')!.click());
    expect(readUserPreferences().oscilloscope?.selectedChannels?.map(c => c.signalId))
      .toEqual(['motor.chassis_power', 'battery.bus_current_a', 'battery.bus_voltage_v']);
  });

  it('preserves color and visibility of canonical channels, deduplicates and drops retired channels', () => {
    patchUserPreferences({ oscilloscope: { selectedChannels: [
      { signalId: 'motor.wheel_left_rad_s', color: '#012345', visible: false },
      { signalId: 'motor.wheel_left_rad_s', color: '#abcdef', visible: true },
      { signalId: 'motor.feeder_rad_s', color: '#567890', visible: true },
      { signalId: 'motor.wheel_left_rpm', color: '#999999', visible: true },
      { signalId: 'cap.virtual_buffer_j', color: '#334455', visible: true },
    ] } });
    useAppStore.getState().pushOscilloscopeSample({
      timestampS: 1, values: { wheel_left_rad_s: 0.5, feeder_rad_s: 11.5 },
    });
    act(() => root.render(<OscilloscopeOverlay isOpen />));
    expect(find('[data-scope-channel-count]')?.textContent).toBe('1/2');
    expect(find('[data-scope-channel="wheel_left_rad_s"]')?.dataset.channelColor).toBe('#012345');
    expect(find('[data-scope-channel="wheel_left_rad_s"]')?.dataset.channelEnabled).toBe('false');
    expect(find('[data-channel-value="feeder_rad_s"]')?.textContent).toBe('11.5 rad/s');
    act(() => find('[data-channel-checkbox="wheel_left_rad_s"]')!.click());
    expect(readUserPreferences().oscilloscope?.selectedChannels?.map(c => c.signalId))
      .toEqual(['motor.wheel_left_rad_s', 'motor.feeder_rad_s']);
  });
});
