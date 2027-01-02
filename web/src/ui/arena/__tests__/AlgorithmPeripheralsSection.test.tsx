// @vitest-environment jsdom
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { click, createUiTestRoot } from '@/ui/__tests__/uiTestRoot';
import type { SensorsBridgeStatus } from '@/contracts';
import { LocalEngineBridge } from '@/app/runtime/LocalEngineBridge';
import {
  clearUserPreferences,
  patchUserPreferences,
  readUserPreferences,
  resolveHydratedAlgorithmPeripherals,
} from '@/app/UserPreferencesStore';
import { LocalEngineClient, type EngineWebSocketLike } from '@/net/LocalEngineClient';
import { useAppStore } from '@/store';
import { DEFAULT_SENSORS_STATUS } from '@/store/catalog';
import {
  AlgorithmPeripheralsSection,
  resolveTargetCameraFps,
} from '../AlgorithmPeripheralsSection';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const { mount, unmount } = createUiTestRoot();

function makeStatus(overrides: Partial<SensorsBridgeStatus> = {}): SensorsBridgeStatus {
  return {
    ...DEFAULT_SENSORS_STATUS,
    ...overrides,
  };
}

class MockPeripheralsSocket implements EngineWebSocketLike {
  readyState = 0;
  binaryType = 'arraybuffer';
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  onclose: ((ev: unknown) => void) | null = null;

  sentEnvelopes: Array<{ id?: string; type: string; payload: unknown }> = [];

  constructor(_url: string) {
    queueMicrotask(() => {
      this.readyState = 1;
      this.onopen?.({});
    });
  }

  send(data: string | Uint8Array | ArrayBuffer): void {
    if (typeof data !== 'string') return;
    const env = JSON.parse(data) as { id?: string; type: string; payload: unknown };
    this.sentEnvelopes.push(env);
    if (env.type === 'engine.hello') {
      this.emitServer({
        id: env.id,
        type: 'engine.welcome',
        payload: {
          protocolVersion: 1,
          engineApiVersion: 2,
          hostMode: 'desktop-embedded' as const,
          engineVersion: '0.1.0',
          enginePid: 1001,
          osPlatform: 'windows',
          capabilities: {
            localEngineConnected: true,
            isElectronShell: true,
            availableMcuBackends: ['qemu'], canUseOpenOcd: true,
            canBridgeWslSensors: true,
            canUseNativeRender: false,
            allowDirectControlInRoom: true,
            availableRenderBackends: ['three-webgpu', 'three-webgl2'],
            hasWebGpu: true,
            isSecureContext: true,
          },
          lease: {
            activeControllerClientId: 'periph-cli',
            activeControllerKind: 'electron',
            activeControllerLabel: 'Test',
            isSelfActiveController: true,
            connectedClientsCount: 1,
            leaseEpoch: 1,
          },
          gpus: [],
          render: {
            available: false,
            running: false,
            width: 1280,
            height: 720,
          },
          sensors: makeStatus({
            enabled: false,
            cdcSerialEnabled: false,
            cdcSerialAttached: false,
            mid360UdpEnabled: false,
            availableWslDistros: ['Ubuntu'],
            selectedWslDistro: 'Ubuntu',
          }),
          mcuBoards: [],
        },
      });
    } else if (env.type === 'sensors.wslList') {
      this.emitServer({
        id: env.id,
        type: 'sensors.wslList',
        payload: { distros: ['Ubuntu'], selectedDistro: 'Ubuntu' },
      });
    } else if (env.type === 'sensors.configure') {
      const patch = (env.payload ?? {}) as Partial<SensorsBridgeStatus>;
      this.emitServer({
        id: env.id,
        type: 'sensors.status',
        payload: makeStatus({
          ...patch,
          cdcSerialAttached: Boolean(patch.cdcSerialEnabled),
          serialNodes: patch.cdcSerialEnabled
            ? [{ boardName: 'gimbal', peripheralName: 'CDC1', devicePath: '/dev/ttyACM0', opened: false }]
            : [],
          cameraNodes: patch.enabled ? ['/dev/video0'] : [],
          lidarSourceIp: patch.mid360UdpEnabled ? '192.168.1.12' : '',
        }),
      });
    }
  }

  emitServer(envelope: { id?: string; type: string; payload: unknown }): void {
    queueMicrotask(() => {
      this.onmessage?.({ data: JSON.stringify(envelope) });
    });
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.({});
  }
}

beforeEach(() => {
  window.localStorage.clear();
  clearUserPreferences();
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
});

afterEach(async () => {
  await unmount();
  window.localStorage.clear();
  clearUserPreferences();
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('AlgorithmPeripheralsSection order, defaults, integer target FPS, anti-flicker & auto-mount', () => {
  it('1. renders cards strictly in order USB 串口 -> 工业相机 -> MID-360 雷达 and defaults all 3 switches OFF', async () => {
    expect(DEFAULT_SENSORS_STATUS.cdcSerialEnabled).toBe(false);
    expect(DEFAULT_SENSORS_STATUS.enabled).toBe(false);
    expect(DEFAULT_SENSORS_STATUS.mid360UdpEnabled).toBe(false);
    expect(resolveHydratedAlgorithmPeripherals()).toEqual({
      cdcSerialEnabled: false,
      cameraEnabled: false,
      mid360UdpEnabled: false,
    });

    const container = await mount(
      <AlgorithmPeripheralsSection
        sensorsStatus={makeStatus()}
        unlocked
        onConfigure={() => {}}
      />,
    );

    const cards = Array.from(container.querySelectorAll('[data-sensor-card]'));
    expect(cards.map((c) => c.getAttribute('data-sensor-card'))).toEqual([
      'serial',
      'camera',
      'lidar',
    ]);
    expect(cards[0].textContent).toContain('USB 串口');
    expect(cards[1].textContent).toContain('工业相机');
    expect(cards[2].textContent).toContain('MID-360 雷达');

    const switches = cards.map((c) => c.querySelector('button[role="switch"]'));
    for (const sw of switches) {
      expect(sw?.getAttribute('aria-checked')).toBe('false');
    }
    // Unlocked cards keep parameters visible & editable even while mount toggles are OFF,
    // exposing common settings directly and keeping low-frequency options collapsed.
    expect(container.querySelector('[data-sensor-serial-body]')).not.toBeNull();
    expect(container.querySelector('[data-serial-symlink-input]')).not.toBeNull();
    expect(container.querySelector('[data-serial-advanced-panel]')).toBeNull();

    expect(container.querySelector('[data-sensor-camera-body]')).not.toBeNull();
    expect(container.querySelector('[data-camera-measured-fps]')).toBeNull();
    expect(container.querySelector('[data-camera-protocol-select]')).not.toBeNull();
    expect(container.querySelector('[data-camera-target-fps-input]')).not.toBeNull();
    expect(container.querySelector('[data-camera-advanced-panel]')).toBeNull();

    // UVC mode exposes Linux symlink directly while OFF without expanding advanced settings.
    const uvc = await mount(
      <AlgorithmPeripheralsSection
        sensorsStatus={makeStatus({ cameraMode: 'uvc-mjpeg' })}
        unlocked
        onConfigure={() => {}}
      />,
    );
    expect(uvc.querySelector('[data-camera-symlink-input]')).not.toBeNull();
    expect(uvc.querySelector('[data-camera-advanced-panel]')).toBeNull();

    expect(container.querySelector('[data-sensor-lidar-body]')).not.toBeNull();
    expect(container.querySelector('[data-lidar-ip-chip]')).toBeNull();
    expect(container.querySelector('[data-lidar-target-host-input]')).not.toBeNull();
    expect(container.querySelector('[data-lidar-source-host-input]')).not.toBeNull();
    expect(container.querySelector('[data-lidar-advanced-panel]')).toBeNull();

    // Locked (pure-Web without desktop engine) keeps card bodies collapsed cleanly.
    const locked = await mount(
      <AlgorithmPeripheralsSection
        sensorsStatus={makeStatus()}
        unlocked={false}
        onConfigure={() => {}}
      />,
    );
    expect(locked.querySelector('[data-sensor-serial-body]')).toBeNull();
    expect(locked.querySelector('[data-sensor-camera-body]')).toBeNull();
    expect(locked.querySelector('[data-sensor-lidar-body]')).toBeNull();
  });

  it('2. keeps 目标帧率 (FPS) a clean integer and never overwrites it with fractional measured FPS (6.07)', async () => {
    // Even if measured capture FPS is 6.07 (and even if legacy cameraFps was fractional alongside cameraLiveSettings),
    // target FPS input MUST stay clean integer 30 while measured badge displays 6.1 FPS.
    const statusWithMeasured = makeStatus({
      enabled: true,
      cameraWidth: 1280,
      cameraHeight: 720,
      cameraFps: 30,
      cameraMeasuredFps: 6.07,
      cameraBandwidthMbps: 1.8,
      cameraNodes: ['/dev/video0'],
      cameraLiveSettings: {
        width: 1280,
        height: 720,
        frameRate: 30,
        exposureUs: 2000,
        gainDb: 0,
        autoExposure: false,
        streaming: true,
        revision: 1,
      },
    });
    expect(resolveTargetCameraFps(statusWithMeasured)).toBe(30);

    // Defensive check against fractional legacy cameraFps when cameraLiveSettings.frameRate is set:
    expect(
      resolveTargetCameraFps(
        makeStatus({
          cameraFps: 6.07,
          cameraLiveSettings: {
            width: 1280,
            height: 720,
            frameRate: 60,
            exposureUs: 2000,
            gainDb: 0,
            autoExposure: false,
            streaming: true,
            revision: 1,
          },
        }),
      ),
    ).toBe(60);

    // Defensive check against fractional cameraFps without cameraLiveSettings: rounds cleanly to integer.
    expect(resolveTargetCameraFps(makeStatus({ cameraFps: 29.97 }))).toBe(30);

    const container = await mount(
      <AlgorithmPeripheralsSection
        sensorsStatus={statusWithMeasured}
        unlocked
        onConfigure={() => {}}
      />,
    );

    const targetFpsInput = container.querySelector<HTMLInputElement>(
      '[data-camera-target-fps-input]',
    );
    expect(targetFpsInput).not.toBeNull();
    expect(targetFpsInput!.value).toBe('30');
    expect(targetFpsInput!.value).not.toContain('.');

    const measuredBadge = container.querySelector('[data-camera-measured-fps]');
    expect(measuredBadge?.textContent?.trim()).toBe('6.1 FPS');
    expect(container.querySelector('[data-sensor-camera-body]')?.textContent).toContain('正在采集');
    const stopped = { ...statusWithMeasured, cameraLatencyMs: 8.2,
      cameraLiveSettings: { ...statusWithMeasured.cameraLiveSettings!, streaming: false } };
    await mount(<AlgorithmPeripheralsSection sensorsStatus={stopped} unlocked onConfigure={() => {}} />);
    expect(container.querySelector('[data-sensor-camera-body]')?.textContent).toContain('已挂载');
    expect(container.querySelector('[data-camera-measured-fps]')?.textContent).toBe('0.0 FPS');
    expect(container.querySelector('[data-sensor-latency]')).toBeNull();
  });

  it('3. eliminates toggle flicker via per-card pending state (挂载中… / 卸载中…) and emits completion & failure toasts', async () => {
    let resolveSerial!: (status: SensorsBridgeStatus) => void;
    let resolveCamera!: (status: SensorsBridgeStatus) => void;
    let rejectLidar!: (err: Error) => void;

    const onConfigure = vi.fn((patch: Partial<SensorsBridgeStatus>) => {
      if (patch.cdcSerialEnabled !== undefined) {
        return new Promise<SensorsBridgeStatus>((r) => {
          resolveSerial = r;
        });
      }
      if (patch.enabled !== undefined) {
        return new Promise<SensorsBridgeStatus>((r) => {
          resolveCamera = r;
        });
      }
      if (patch.mid360UdpEnabled !== undefined) {
        return new Promise<SensorsBridgeStatus>((_r, rej) => {
          rejectLidar = rej;
        });
      }
      return undefined;
    });

    const renderSensors = (sensorsStatus: SensorsBridgeStatus) => mount(
      <AlgorithmPeripheralsSection sensorsStatus={sensorsStatus} unlocked onConfigure={onConfigure} />,
    );
    const container = await renderSensors(makeStatus());

    const serialSwitch = () =>
      container.querySelector('[data-sensor-card="serial"] button[role="switch"]');
    const cameraSwitch = () =>
      container.querySelector('[data-sensor-card="camera"] button[role="switch"]');
    const lidarSwitch = () =>
      container.querySelector('[data-sensor-card="lidar"] button[role="switch"]');

    // Click USB 串口 ON -> immediately locks toggle ON + shows yellow 挂载中… badge
    await click(serialSwitch());
    expect(serialSwitch()?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-sensor-pending-badge="serial"]')?.textContent).toContain(
      '挂载中…',
    );

    // Simulate stale intermediate sensorsStatus push (still cdcSerialEnabled=false) -> ZERO flicker!
    await renderSensors(makeStatus({ cdcSerialEnabled: false, usbipListening: false }));
    expect(serialSwitch()?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-sensor-pending-badge="serial"]')?.textContent).toContain(
      '挂载中…',
    );

    // Settle serial mount -> pending clears, green 已挂载 + /dev/ttyACM0 + success toast emitted!
    const serialMounted = makeStatus({
      cdcSerialEnabled: true,
      cdcSerialAttached: true,
      usbipListening: true,
      serialNodes: [
        {
          boardName: 'gimbal',
          peripheralName: 'CDC1',
          devicePath: '/dev/ttyACM0',
          opened: false,
          txBytesPerSec: 0,
          rxBytesPerSec: 0,
        },
      ],
    });
    await act(async () => resolveSerial(serialMounted));
    await renderSensors(serialMounted);
    expect(container.querySelector('[data-sensor-pending-badge="serial"]')).toBeNull();
    expect(serialSwitch()?.getAttribute('aria-checked')).toBe('true');
    expect(
      useAppStore
        .getState()
        .toastNotifications.some(
          (toast) => toast.kind === 'success' && toast.message === 'USB 串口已挂载 (/dev/ttyACM0)',
        ),
    ).toBe(true);

    // Click 工业相机 ON while USB 串口 is already listening -> MUST show 挂载中… (NOT premature 已挂载!)
    await click(cameraSwitch());
    expect(cameraSwitch()?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-sensor-pending-badge="camera"]')?.textContent).toContain(
      '挂载中…',
    );

    const camMounted = makeStatus({
      ...serialMounted,
      enabled: true,
      cameraNodes: ['/dev/video0'],
    });
    await act(async () => resolveCamera(camMounted));
    await renderSensors(camMounted);
    expect(
      useAppStore
        .getState()
        .toastNotifications.some(
          (toast) => toast.kind === 'success' && toast.message === '工业相机已挂载 (/dev/video0)',
        ),
    ).toBe(true);

    // Now click 工业相机 OFF -> holds switch OFF + shows yellow 卸载中… even under stale enabled=true push!
    await click(cameraSwitch());
    expect(cameraSwitch()?.getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('[data-sensor-pending-badge="camera"]')?.textContent).toContain(
      '卸载中…',
    );
    await renderSensors(camMounted);
    expect(cameraSwitch()?.getAttribute('aria-checked')).toBe('false');
    expect(container.querySelector('[data-sensor-pending-badge="camera"]')?.textContent).toContain(
      '卸载中…',
    );

    const camUnmounted = makeStatus({ ...serialMounted, enabled: false, cameraNodes: [] });
    await act(async () => resolveCamera(camUnmounted));
    await renderSensors(camUnmounted);
    expect(container.querySelector('[data-sensor-pending-badge="camera"]')).toBeNull();
    expect(
      useAppStore
        .getState()
        .toastNotifications.some(
          (toast) => toast.kind === 'info' && toast.message === '工业相机已关闭',
        ),
    ).toBe(true);

    // Click MID-360 ON and reject -> reverts toggle to OFF and emits error toast!
    await click(lidarSwitch());
    expect(lidarSwitch()?.getAttribute('aria-checked')).toBe('true');
    expect(container.querySelector('[data-sensor-pending-badge="mid360"]')?.textContent).toContain(
      '挂载中…',
    );
    await act(async () => rejectLidar(new Error('WSL2 route unavailable')));
    expect(container.querySelector('[data-sensor-pending-badge="mid360"]')).toBeNull();
    expect(lidarSwitch()?.getAttribute('aria-checked')).toBe('false');
    expect(
      useAppStore
        .getState()
        .toastNotifications.some(
          (toast) => toast.kind === 'error' && toast.message.includes('MID-360 雷达开启失败'),
        ),
    ).toBe(true);
  });

  it('4. persists user peripheral settings and auto-mounts ONLY saved-ON peripherals when dependencies become available', async () => {
    vi.useFakeTimers();
    let activeSocket: MockPeripheralsSocket;
    class CapturingSocket extends MockPeripheralsSocket {
      constructor(url: string) {
        super(url);
        activeSocket = this;
      }
    }

    const configurations = () => activeSocket.sentEnvelopes
      .filter((e) => e.type === 'sensors.configure')
      .map((e) => e.payload as Partial<SensorsBridgeStatus>);

    async function withBridge(run: (bridge: LocalEngineBridge) => Promise<void>) {
      const client = new LocalEngineClient({
        clientId: 'periph-cli', clientKind: 'electron', WebSocketImpl: CapturingSocket,
      });
      const bridge = new LocalEngineBridge({ localEngine: client });
      try {
        bridge.bind();
        await client.connectToPort(18740);
        await vi.advanceTimersByTimeAsync(15);
        await run(bridge);
      } finally {
        bridge.dispose();
        client.disconnect();
      }
    }

    // A fresh user has no saved peripherals to mount.
    await withBridge(async (bridge) => {
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().setControlSource('mcu');
      useAppStore.getState().setMcuRuntime({ phase: 'running' });
      await vi.advanceTimersByTimeAsync(15);

      expect(configurations()).toHaveLength(0);

      // User manually turns ON USB 串口 & 工业相机 (leaves MID-360 OFF) -> persisted in UserPreferencesStore!
      await bridge.updateSensorsConfig({ cdcSerialEnabled: true });
      await bridge.updateSensorsConfig({
        enabled: true,
        cameraMode: 'uvc-mjpeg',
        cameraWidth: 1280,
        cameraHeight: 720,
        cameraFps: 30,
      });

      const saved = readUserPreferences().algorithmPeripherals;
      expect(saved).toMatchObject({
        cdcSerialEnabled: true,
        cameraEnabled: true,
        cameraMode: 'uvc-mjpeg',
        cameraWidth: 1280,
        cameraHeight: 720,
        cameraFps: 30,
      });
      expect(saved?.mid360UdpEnabled).toBeUndefined();
    });

    // A new session uses the saved preferences only after entering the arena.
    useAppStore.getState().resetStore();
    patchUserPreferences({ algorithmPeripherals: { mid360UdpEnabled: false } });
    await withBridge(async () => {
      expect(configurations()).toHaveLength(0);

      // Enter Arena + MCU mode -> camera auto-mounts (NOT mid360, and serial waits for MCU HIL running!)
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().setControlSource('mcu');
      await vi.advanceTimersByTimeAsync(20);

      const cfgAfterArena = configurations();
      expect(cfgAfterArena.some((p) => p.enabled === true && p.cameraFps === 30)).toBe(true);
      expect(cfgAfterArena.some((p) => p.mid360UdpEnabled === true)).toBe(false);
      expect(cfgAfterArena.some((p) => p.cdcSerialEnabled === true)).toBe(false);

      // Once MCU HIL reaches running phase -> USB 串口 auto-mounts and emits toast!
      useAppStore.getState().setMcuRuntime({ phase: 'running' });
      await vi.advanceTimersByTimeAsync(20);

      const cfgAfterMcu = configurations();
      expect(cfgAfterMcu.some((p) => p.cdcSerialEnabled === true)).toBe(true);
      expect(cfgAfterMcu.some((p) => p.mid360UdpEnabled === true)).toBe(false);

      const toasts = useAppStore.getState().toastNotifications;
      expect(toasts.some((t) => t.kind === 'success' && t.message.includes('工业相机已挂载'))).toBe(
        true,
      );
      expect(
        toasts.some((t) => t.kind === 'success' && t.message.includes('USB 串口已挂载 (/dev/ttyACM0)')),
      ).toBe(true);
    });
  });

  it('5. exposes MID-360 IPs directly while OFF with error, shows Chinese error, edits both IPs, and resets defaults from advanced settings', async () => {
    const onConfigure = vi.fn();
    const container = await mount(
      <AlgorithmPeripheralsSection
        sensorsStatus={makeStatus({
          mid360UdpEnabled: false,
          mid360SourceHost: '',
          mid360TargetHost: '192.168.10.145',
          lidarError: 'MID-360 requires a paired LAN peer',
        })}
        unlocked
        onConfigure={onConfigure}
      />,
    );

    // Active status chip stays hidden while OFF, yet both IPs & error remain directly visible without expanding.
    expect(container.querySelector('[data-lidar-ip-chip]')).toBeNull();
    const errRow = container.querySelector('[data-lidar-error-row]');
    expect(errRow).not.toBeNull();
    expect(errRow?.textContent).toContain('目标主机 IP 未配对且不属于本机地址');

    expect(container.querySelector('[data-lidar-advanced-panel]')).toBeNull();
    const targetInput = container.querySelector<HTMLInputElement>('[data-lidar-target-host-input]');
    const sourceInput = container.querySelector<HTMLInputElement>('[data-lidar-source-host-input]');
    expect(targetInput).not.toBeNull();
    expect(sourceInput).not.toBeNull();
    expect(sourceInput!.readOnly).toBe(false);
    expect(targetInput!.value).toBe('192.168.10.145');

    // Configure matching real-hardware IP pair and commit together.
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(targetInput, '192.168.10.50');
      targetInput!.dispatchEvent(new Event('input', { bubbles: true }));
      setter.call(sourceInput, '192.168.10.145');
      sourceInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    act(() => {
      sourceInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onConfigure).toHaveBeenCalledWith({
      mid360SourceHost: '192.168.10.145',
      mid360TargetHost: '192.168.10.50',
    });

    // Reject multicast IP client-side before sending to engine.
    onConfigure.mockClear();
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
      setter.call(sourceInput, '224.0.0.1');
      sourceInput!.dispatchEvent(new Event('input', { bubbles: true }));
      sourceInput!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onConfigure).not.toHaveBeenCalled();
    expect(container.querySelector('[data-sensor-notice]')?.textContent).toContain('IPv4 单播地址');

    // Reset button inside advanced settings restores empty auto defaults + port 56301 + 0 mm noise.
    await click(container.querySelector('[data-lidar-advanced-toggle]'));
    await click(container.querySelector('[data-lidar-reset-btn]'));
    expect(onConfigure).toHaveBeenCalledWith({
      mid360SourceHost: '',
      mid360TargetHost: '',
      mid360TargetPort: 56301,
      lidarNoiseMm: 0,
    });
  });

  it('6. does not leak unrelated camera error into MID-360 card', async () => {
    const container = await mount(
      <AlgorithmPeripheralsSection
        sensorsStatus={makeStatus({
          mid360UdpEnabled: false,
          lastError: 'pkexec must be setuid root',
          lidarError: null,
        })}
        unlocked
        onConfigure={() => {}}
      />,
    );
    expect(container.querySelector('[data-lidar-error-row]')).toBeNull();
    expect(container.querySelector('[data-lidar-advanced-panel]')).toBeNull();
    expect(container.querySelector('[data-lidar-advanced-toggle]')).not.toBeNull();
  });

  it('7. renders independent expandable advanced settings for each USB CDC port, isolates edits, preserves typing across TX/RX updates, and blocks duplicate symlinks', async () => {
    const onConfigure = vi.fn();
    const dualStatus = makeStatus({
      cdcSerialEnabled: true,
      cdcSerialAttached: true,
      usbipListening: true,
      serialNodes: [
        {
          key: 'main:CDC1',
          boardName: 'main',
          peripheralName: 'CDC1',
          devicePath: '/dev/ttyACM0',
          opened: true,
          txBytesPerSec: 120,
          rxBytesPerSec: 64,
          vendorProduct: '0483:5740',
          deviceName: 'STM32 Virtual ComPort',
          serialNumber: '00000000001A',
          symlink: '',
          busId: '1-2',
        },
        {
          key: 'main:CDC2',
          boardName: 'main',
          peripheralName: 'CDC2',
          devicePath: '/dev/pnav_mcu',
          opened: false,
          txBytesPerSec: 0,
          rxBytesPerSec: 0,
          vendorProduct: '0483:5740',
          deviceName: 'STM32 Virtual ComPort',
          serialNumber: '00000000001A',
          symlink: '/dev/pnav_mcu',
          busId: '1-2',
        },
      ],
    });

    const container = await mount(
      <AlgorithmPeripheralsSection
        sensorsStatus={dualStatus}
        unlocked
        onConfigure={onConfigure}
      />,
    );

    const items = Array.from(container.querySelectorAll('[data-serial-port-item]'));
    expect(items.map((el) => el.getAttribute('data-serial-port-item'))).toEqual([
      'main:CDC1',
      'main:CDC2',
    ]);
    const toggles = Array.from(container.querySelectorAll('[data-serial-advanced-toggle]'));
    expect(toggles.map((el) => el.getAttribute('data-serial-advanced-toggle'))).toEqual([
      'main:CDC1',
      'main:CDC2',
    ]);

    // Expanding CDC1 opens ONLY CDC1; CDC2 stays collapsed.
    await click(container.querySelector('[data-serial-advanced-toggle="main:CDC1"]'));
    expect(container.querySelector('[data-serial-advanced-panel="main:CDC1"]')).not.toBeNull();
    expect(container.querySelector('[data-serial-advanced-panel="main:CDC2"]')).toBeNull();

    // Expanding CDC2 allows BOTH advanced panels to be open simultaneously.
    await click(container.querySelector('[data-serial-advanced-toggle="main:CDC2"]'));
    expect(container.querySelector('[data-serial-advanced-panel="main:CDC1"]')).not.toBeNull();
    expect(container.querySelector('[data-serial-advanced-panel="main:CDC2"]')).not.toBeNull();

    const setInput = (input: HTMLInputElement | null, value: string) => {
      expect(input).not.toBeNull();
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
        setter.call(input, value);
        input!.dispatchEvent(new Event('input', { bubbles: true }));
      });
    };

    const cdc2VidPid = container.querySelector<HTMLInputElement>('[data-serial-vidpid-input="main:CDC2"]');
    const cdc2Name = container.querySelector<HTMLInputElement>('[data-serial-name-input="main:CDC2"]');
    const cdc2Sn = container.querySelector<HTMLInputElement>('[data-serial-sn-input="main:CDC2"]');
    const cdc2Link = container.querySelector<HTMLInputElement>('[data-serial-symlink-input="main:CDC2"]');
    expect(cdc2Link?.value).toBe('/dev/pnav_mcu');

    // Start typing into CDC2, then push both a 250ms TX/RX telemetry update AND an async reply
    // updating only vendorProduct -> sibling in-progress edits (deviceName, serialNumber) must NOT be clobbered!
    setInput(cdc2VidPid, '1a86:7523');
    setInput(cdc2Name, 'Nav MCU');
    setInput(cdc2Sn, 'NAV02');
    await mount(
      <AlgorithmPeripheralsSection
        sensorsStatus={{
          ...dualStatus,
          serialNodes: dualStatus.serialNodes!.map((n, i) =>
            i === 0
              ? { ...n, txBytesPerSec: 999, rxBytesPerSec: 888 }
              : { ...n, vendorProduct: '1a86:7523' },
          ),
        }}
        unlocked
        onConfigure={onConfigure}
      />,
    );
    expect(container.querySelector<HTMLInputElement>('[data-serial-vidpid-input="main:CDC2"]')?.value).toBe('1a86:7523');
    expect(container.querySelector<HTMLInputElement>('[data-serial-name-input="main:CDC2"]')?.value).toBe('Nav MCU');
    expect(container.querySelector<HTMLInputElement>('[data-serial-sn-input="main:CDC2"]')?.value).toBe('NAV02');

    // Commit CDC2 -> sends only the dirty fields for main:CDC2 without touching CDC1 or unchanged symlink.
    act(() => {
      container
        .querySelector<HTMLInputElement>('[data-serial-sn-input="main:CDC2"]')!
        .dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onConfigure).toHaveBeenCalledWith({
      serialConfigs: {
        'main:CDC2': {
          deviceName: 'Nav MCU',
          serialNumber: 'NAV02',
        },
      },
    });

    // Duplicate symlink on CDC1 matching CDC2 is rejected client-side.
    onConfigure.mockClear();
    const cdc1Link = container.querySelector<HTMLInputElement>('[data-serial-symlink-input="main:CDC1"]');
    setInput(cdc1Link, '/dev/pnav_mcu');
    act(() => {
      cdc1Link!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onConfigure).not.toHaveBeenCalled();
    expect(container.querySelector('[data-sensor-notice]')?.textContent).toContain('不能使用相同的 Linux 固定软链');
  });

  it('8. renders per-CDC symlinks directly and advanced toggles from serialPorts even while toggle is OFF', async () => {
    const onConfigure = vi.fn();
    const container = await mount(
      <AlgorithmPeripheralsSection
        sensorsStatus={makeStatus({
          cdcSerialEnabled: false,
          cdcSerialAttached: false,
          serialNodes: [],
          serialPorts: [
            { key: 'main:CDC1', boardName: 'main', peripheralName: 'CDC1', vendorProduct: '0483:5740', symlink: '/dev/aim_mcu' },
            { key: 'main:CDC2', boardName: 'main', peripheralName: 'CDC2', vendorProduct: '0483:5740', symlink: '/dev/pnav_mcu' },
          ],
        })}
        unlocked
        onConfigure={onConfigure}
      />,
    );

    // Symlink inputs are directly visible without expanding AdvancedPanel even while switch is OFF.
    expect(container.querySelector<HTMLInputElement>('[data-serial-symlink-input="main:CDC1"]')?.value).toBe('/dev/aim_mcu');
    expect(container.querySelector<HTMLInputElement>('[data-serial-symlink-input="main:CDC2"]')?.value).toBe('/dev/pnav_mcu');

    const toggles = Array.from(container.querySelectorAll('[data-serial-advanced-toggle]'));
    expect(toggles.map((el) => el.getAttribute('data-serial-advanced-toggle'))).toEqual([
      'main:CDC1',
      'main:CDC2',
    ]);
    await click(container.querySelector('[data-serial-advanced-toggle="main:CDC2"]'));
    expect(container.querySelector<HTMLInputElement>('[data-serial-vidpid-input="main:CDC2"]')?.value).toBe('0483:5740');
  });
});
