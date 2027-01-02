// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SensorsBridgeStatus } from '@/contracts';
import { I18nProvider } from '@/i18n';
import { DEFAULT_SENSORS_STATUS } from '@/store/catalog';
import { AlgorithmPeripheralsSection } from '../../AlgorithmPeripheralsSection';

const configure = vi.fn();
const loadDictionary = async () => ({});
let host: HTMLDivElement;
let root: Root;

async function render(overrides: Partial<SensorsBridgeStatus> = {}, unlocked = true) {
  const status: SensorsBridgeStatus = {
    ...DEFAULT_SENSORS_STATUS,
    enabled: true,
    cameraMode: 'uvc-mjpeg',
    cameraWidth: 1280,
    cameraHeight: 720,
    cameraFps: 60,
    cameraVendorProduct: '0c45:6366',
    cdcSerialEnabled: true,
    serialVendorProduct: '0483:5740',
    mid360UdpEnabled: true,
    mid360TargetHost: '192.168.1.2',
    lidarNoiseMm: 2.5,
    ...overrides,
  };
  await act(async () => {
    root.render(
      <I18nProvider language="zh-CN" loadDictionary={loadDictionary}>
        <AlgorithmPeripheralsSection sensorsStatus={status} unlocked={unlocked} onConfigure={configure} />
      </I18nProvider>,
    );
  });
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  configure.mockClear();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  await render();
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function toggle(sensor: string) {
  act(() => host.querySelector<HTMLButtonElement>(`[data-${sensor}-advanced-toggle]`)!.click());
}

function fields(sensor: string) {
  return host.querySelectorAll<HTMLInputElement>(`[data-${sensor}-advanced-panel] input`);
}

function edit(input: HTMLInputElement, value: string) {
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
  act(() => {
    setValue.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

function commit(input: HTMLInputElement) {
  act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); });
}

describe('Algorithm peripheral settings drafts', () => {
  it('keeps serial edits through unrelated telemetry and a temporary desktop lock', async () => {
    toggle('serial');
    edit(fields('serial')[1], '  Sensor Board  ');
    edit(fields('serial')[0], 'bad');
    await render({ cameraFps: 120 });
    await render({}, false);
    expect(fields('serial')).toHaveLength(0);
    await render();
    const [vidPid, name] = fields('serial');
    const symlink = host.querySelector<HTMLInputElement>('[data-serial-symlink-input]')!;
    expect(name.value).toBe('  Sensor Board  ');
    expect(vidPid.value).toBe('bad');
    commit(vidPid);
    expect(configure).not.toHaveBeenCalled();
    expect(vidPid.value).toBe('0483:5740');
    expect(host.querySelector('[data-sensor-notice]')?.textContent).toContain('VID:PID');
    edit(vidPid, 'A0B1:C2D3');
    edit(symlink, '/dev/test_board');
    commit(name);
    expect(configure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      serialVendorProduct: 'a0b1:c2d3', serialDeviceName: 'Sensor Board', serialSymlink: '/dev/test_board',
    }));
  });

  it('keeps UVC and industrial camera identities independent and rejects invalid USB paths', async () => {
    toggle('camera');
    const [name, vidPid] = fields('camera');
    const symlink = host.querySelector<HTMLInputElement>('[data-camera-symlink-input]')!;
    edit(name, ' UVC test ');
    edit(vidPid, 'C0DE:ABCD');
    edit(symlink, '/tmp/video0');
    commit(symlink);
    expect(configure).not.toHaveBeenCalled();
    expect(symlink.value).not.toBe('/tmp/video0');
    await render({ cameraMode: 'hikvision-u3v' });
    expect(host.querySelector('[data-camera-symlink-input]')).toBeNull();
    const [hikUsb, model] = fields('camera');
    expect(hikUsb.readOnly).toBe(true);
    expect(hikUsb.value).toBe('2bdf:0001');
    edit(model, 'Industrial camera');
    commit(model);
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({ cameraModelName: 'Industrial camera' }));
    await render();
    commit(fields('camera')[0]);
    expect(configure).toHaveBeenLastCalledWith(expect.objectContaining({
      cameraDeviceName: 'UVC test', cameraVendorProduct: 'c0de:abcd',
    }));
  });

  it('validates custom size as a pair and rounds the target frame rate on commit', () => {
    const resolution = host.querySelector<HTMLSelectElement>('[data-camera-resolution-select]')!;
    act(() => {
      resolution.value = 'custom';
      resolution.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const [width, height] = host.querySelectorAll<HTMLInputElement>('[data-camera-custom-size-row] input');
    edit(width, '801');
    edit(height, '600');
    commit(width);
    expect(configure).not.toHaveBeenCalled();
    expect([width.value, height.value]).toEqual(['1280', '720']);
    edit(width, '800');
    edit(height, '600');
    commit(height);
    expect(configure).toHaveBeenCalledExactlyOnceWith({ cameraWidth: 800, cameraHeight: 600 });

    const fps = host.querySelector<HTMLInputElement>('[data-camera-target-fps-input]')!;
    edit(fps, '79.6');
    commit(fps);
    expect(configure).toHaveBeenLastCalledWith({ cameraFps: 80 });
    expect(fps.value).toBe('80');
  });

  it('validates the lidar destination and noise independently', () => {
    const ip = host.querySelector<HTMLInputElement>('[data-lidar-target-host-input]')!;
    const source = host.querySelector<HTMLInputElement>('[data-lidar-source-host-input]')!;
    toggle('lidar');
    const [noise] = fields('lidar');
    expect(source.readOnly).toBe(false);
    edit(noise, '51');
    edit(ip, '192.168.1.300');
    commit(ip);
    expect(ip.value).toBe('192.168.1.2');
    expect(noise.value).toBe('51');
    commit(noise);
    expect(noise.value).toBe('2.5');
    expect(configure).not.toHaveBeenCalled();
    edit(ip, ' ');
    commit(ip);
    expect(configure).toHaveBeenCalledExactlyOnceWith({ mid360TargetHost: '', mid360SourceHost: '' });
  });

  it('defers blur commit between MID-360 host/source inputs and commits edited IP pair atomically on enable', async () => {
    await render({ mid360UdpEnabled: false, mid360TargetHost: '127.0.0.1', mid360SourceHost: '' });
    const targetInput = host.querySelector<HTMLInputElement>('[data-lidar-target-host-input]')!;
    const sourceInput = host.querySelector<HTMLInputElement>('[data-lidar-source-host-input]')!;
    const lidarSwitch = host.querySelector<HTMLButtonElement>('[data-sensor-card="lidar"] [role="switch"]')!;

    // Moving focus from target IP straight to source IP must NOT emit a half-edited IP pair.
    edit(targetInput, '192.168.10.50');
    act(() => {
      targetInput.dispatchEvent(new FocusEvent('blur', { bubbles: true, relatedTarget: sourceInput }));
    });
    expect(configure).not.toHaveBeenCalled();

    // Moving focus from source IP onto the MID-360 switch and clicking it sends ONE atomic request.
    edit(sourceInput, '192.168.10.145');
    act(() => {
      sourceInput.dispatchEvent(new FocusEvent('blur', { bubbles: true, relatedTarget: lidarSwitch }));
    });
    expect(configure).not.toHaveBeenCalled();

    act(() => {
      lidarSwitch.click();
    });
    expect(configure).toHaveBeenCalledExactlyOnceWith({
      mid360SourceHost: '192.168.10.145',
      mid360TargetHost: '192.168.10.50',
      mid360UdpEnabled: true,
    });

    // Invalid uncommitted IP blocks enabling MID-360 and shows notice.
    configure.mockClear();
    edit(sourceInput, '224.0.0.1');
    act(() => {
      lidarSwitch.click();
    });
    expect(configure).not.toHaveBeenCalled();
    expect(host.querySelector('[data-sensor-notice]')?.textContent).toContain('IPv4 单播地址');
  });
});
