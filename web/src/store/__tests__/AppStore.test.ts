// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  NATIVE_KEY_BINDINGS,
  type EngineWelcomePayload,
  type PlayerIdentityRecord,
  type RoomDirectoryEntry,
} from '@/contracts';
import { InputAdapter } from '@/input';
import { readUserPreferences } from '@/app/UserPreferencesStore';
import { createInitialDataState, MAX_OSCILLOSCOPE_SAMPLES, selectSessionMcuBackend, useAppStore } from '@/store';
import {
  applyQualityPreset,
  applyRayTracingMode,
  getRayTracingMode,
} from '@/ui/settings/graphicsPresetUtils';

const MOCK_IDENTITY: PlayerIdentityRecord = {
  version: 1,
  algorithm: 'Ed25519',
  publicPlayerId: 'sm1_a9f4c28e1b0d',
  displayName: 'TestPilot',
  publicKeyB64: 'pub',
  privateKeyB64: 'priv',
  identityCode: 'test-backup',
  createdAtIso: '2026-12-25T00:00:00.000Z',
};

const MOCK_WELCOME: EngineWelcomePayload = {
  protocolVersion: 1,
  engineApiVersion: 2,
  hostMode: 'standalone' as const,
  engineVersion: '0.13.0',
  enginePid: 12345,
  osPlatform: 'windows',
  assetsLocal: true,
  capabilities: {
    localEngineConnected: true,
    isElectronShell: true,
    availableMcuBackends: ['renode'], canUseOpenOcd: true,
    canBridgeWslSensors: true,
    canUseNativeRender: true,
    allowDirectControlInRoom: true,
    availableRenderBackends: ['three-webgpu', 'three-webgl2', 'render-shm'],
    hasWebGpu: true,
    isSecureContext: true,
  },
  lease: {
    activeControllerClientId: 'other-tab',
    activeControllerKind: 'browser',
    activeControllerLabel: 'Chrome Tab',
    isSelfActiveController: false,
    connectedClientsCount: 2,
    leaseEpoch: 4,
  },
  gpus: [
    { id: 'gpu-0', name: 'RTX 4090', vendor: 'NVIDIA', kind: 'discrete', isActive: true },
    { id: 'gpu-1', name: 'Intel UHD', vendor: 'Intel', kind: 'integrated' },
  ],
  render: {
    available: true,
    running: false,
    width: 1920,
    height: 1080,
  },
  sensors: {
    enabled: true,
    usbipPort: 3240,
    usbipListening: true,
    cameraMode: 'hikvision-u3v',
    cameraWidth: 1280,
    cameraHeight: 1024,
    cameraFps: 90,
    cameraSource: 'threejs-stream',
    cameraBandwidthMbps: 18.4,
    cdcSerialAttached: true,
    mid360UdpEnabled: true,
    mid360TargetHost: '172.24.16.1',
    mid360TargetPort: 56301,
    mid360PointsPerSec: 200000,
    selectedWslDistro: 'Ubuntu-22.04',
    availableWslDistros: ['Ubuntu-22.04', 'Ubuntu-24.04'],
    lastError: null,
  },
  mcuBoards: [
    {
      boardId: 'up',
      boardName: 'Upper Board',
      role: 'C_BOARD',
      firmwarePath: 'firmware/up.elf',
      running: true,
      simSpeedRatio: 1.0,
      mips: 42.5,
      gdbPort: 3333,
      gdbConnected: false,
      canTxRateHz: 1000,
      canRxRateHz: 1000,
      uartTxBytes: 1024,
      uartRxBytes: 2048,
      faultText: null,
    },
  ],
};

describe('useAppStore capability gating & state transitions', () => {
  beforeEach(() => {
    window.localStorage.clear();
    useAppStore.getState().resetStore();
  });

  it('does not treat a running process in the welcome as a viewport or retain a launch ticket', () => {
    useAppStore.getState().applyEngineWelcome({
      ...MOCK_WELCOME, render: { ...MOCK_WELCOME.render, running: true, ticket: 'single-use' },
    });
    const { renderStatus } = useAppStore.getState();
    expect(renderStatus).toMatchObject({ available: true, running: false, shmName: '' });
    expect(renderStatus).not.toHaveProperty('ticket');
  });

  it('restricts backend selection to the lease holder and the discovered runtimes', () => {
    const store = useAppStore.getState();
    store.applyEngineWelcome(MOCK_WELCOME);
    expect(useAppStore.getState().mcuBackend).toBe('renode');
    store.patchCapabilities({ availableMcuBackends: ['qemu', 'renode'] });
    store.setMcuBackend('renode');
    expect(useAppStore.getState().mcuBackend).toBe('qemu');
    expect(readUserPreferences().mcuBackend).toBeUndefined();
    store.setLease({ ...MOCK_WELCOME.lease, isSelfActiveController: true });
    store.setMcuBackend('renode');
    expect(useAppStore.getState().mcuBackend).toBe('renode');
    store.patchCapabilities({ availableMcuBackends: ['renode'] });
    store.setMcuBackend('qemu');
    expect(useAppStore.getState().mcuBackend).toBe('renode');
    store.patchCapabilities({ availableMcuBackends: ['qemu'] });
    store.setControlSource('mcu');
    expect(useAppStore.getState()).toMatchObject({ controlSource: 'mcu', mcuBackend: 'qemu' });
    store.pushOscilloscopeSamples([{ timestampS: 1, values: {} }, { timestampS: 1.01, values: {} }]);
    store.pushOscilloscopeSamples([{ timestampS: 0.01, values: {} }, { timestampS: 0.02, values: {} }]);
    expect(useAppStore.getState().oscilloscopeSamples.map(s => s.timestampS)).toEqual([0.01, 0.02]);
    store.patchCapabilities({ availableMcuBackends: [] });
    expect(useAppStore.getState()).toMatchObject({ controlSource: 'direct', oscilloscopeSamples: [] });
  });

  it('restores a saved backend after fallback without restarting the running board', () => {
    const store = useAppStore.getState();
    expect(createInitialDataState(true).mcuBackend).toBe('qemu');
    store.patchCapabilities({ availableMcuBackends: ['qemu', 'renode'] });
    store.setMcuBackend('renode');
    expect(createInitialDataState(true).mcuBackend).toBe('renode');
    store.patchCapabilities({ availableMcuBackends: ['qemu'] });
    expect(useAppStore.getState().mcuBackend).toBe('qemu');
    expect(readUserPreferences().mcuBackend).toBe('renode');
    store.setControlSource('mcu');
    store.setMcuRuntime({ phase: 'running', backend: 'qemu', rtf: 0.95 });
    store.patchCapabilities({ availableMcuBackends: ['qemu', 'renode'] });
    expect(selectSessionMcuBackend(useAppStore.getState())).toBe('qemu');
    expect(useAppStore.getState().mcuRuntime).toMatchObject({ phase: 'running', rtf: 0.95 });
    store.setControlSource('direct');
    store.setControlSource('mcu');
    expect(selectSessionMcuBackend(useAppStore.getState())).toBe('renode');
  });

  it('blocks MCU control source until the engine advertises an MCU backend and falls back on disconnect', () => {
    const store = useAppStore.getState();
    expect(store.capabilities.availableMcuBackends).toEqual([]);
    expect(store.controlSource).toBe('direct');

    store.setControlSource('mcu');
    expect(useAppStore.getState().controlSource).toBe('direct');

    store.applyEngineWelcome(MOCK_WELCOME);
    expect(useAppStore.getState().capabilities.availableMcuBackends).toEqual(['renode']);
    expect(useAppStore.getState().availableGpus).toHaveLength(2);
    expect(useAppStore.getState().mcuBoards).toHaveLength(1);
    expect(useAppStore.getState().lease.isSelfActiveController).toBe(false);

    useAppStore.getState().setControlSource('mcu');
    expect(useAppStore.getState().controlSource).toBe('mcu');

    useAppStore.getState().setActiveRenderBackendId('render-shm');
    expect(useAppStore.getState().activeRenderBackendId).toBe('render-shm');

    // Disconnecting engine automatically resets capabilities, falls back MCU->direct and render-shm->webgpu
    useAppStore.getState().clearLocalEngineConnection();
    const after = useAppStore.getState();
    expect(after.capabilities.localEngineConnected).toBe(false);
    expect(after.capabilities.availableMcuBackends).toEqual([]);
    expect(after.controlSource).toBe('direct');
    expect(after.activeRenderBackendId).toBe('three-webgpu');
    expect(after.mcuBoards).toHaveLength(0);
  });

  it('enters multiplayer lobby directly without blocking solo setup or forcing IdentityModal, deferring identity until an action requests it', () => {
    const store = useAppStore.getState();
    store.setScreen('solo-setup');
    expect(useAppStore.getState().screen).toBe('solo-setup');
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);

    store.requestMultiplayerEntry();
    expect(useAppStore.getState().screen).toBe('lobby');
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);
    expect(useAppStore.getState().pendingMultiplayerEntry).toBe(false);

    const deferredAction = vi.fn();
    store.requestIdentityThen(deferredAction);
    expect(deferredAction).not.toHaveBeenCalled();
    expect(useAppStore.getState().openOverlays.identityModal).toBe(true);
    expect(useAppStore.getState().pendingIdentityAction).toBe(deferredAction);

    store.setIdentity(MOCK_IDENTITY);
    const consumed = useAppStore.getState().consumePendingIdentityAction();
    expect(consumed).toBe(deferredAction);
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);
    expect(useAppStore.getState().pendingIdentityAction).toBeNull();
    consumed?.(MOCK_IDENTITY);
    expect(deferredAction).toHaveBeenCalledWith(MOCK_IDENTITY);
  });

  it('merges WebRTC public rooms into a single sorted list without duplicates', () => {
    const webrtcRoom: RoomDirectoryEntry = {
      roomId: 'r1',
      roomCode: '123456',
      roomName: 'Public Scrim',
      hostName: 'Alice',
      arenaId: 'rmul2027_3v3',
      venueId: 'default_studio',
      format: '3V3',
      memberCount: 4,
      maxMembers: 8,
      hasPassword: false,
      allowDirectControl: true,
      source: 'webrtc-public',
      lastSeenMs: 1000,
    };
    const otherRoom: RoomDirectoryEntry = {
      ...webrtcRoom,
      roomId: 'r2',
      roomCode: '654321',
      roomName: 'Lab Scrim Room',
      memberCount: 2,
      lastSeenMs: 2000,
    };

    useAppStore.getState().mergeRooms([webrtcRoom]);
    useAppStore.getState().mergeRooms([otherRoom, { ...webrtcRoom, memberCount: 5 }]);

    const list = useAppStore.getState().rooms;
    expect(list).toHaveLength(2);
    expect(list[0].roomId).toBe('r1');
    expect(list[0].memberCount).toBe(5);
    expect(list[1].roomId).toBe('r2');
  });

  it('updates render imaging presets independently and invokes command bus hooks', () => {
    const applyRenderQuality = vi.fn();
    useAppStore.getState().registerCommands({ applyRenderQuality });

    useAppStore.getState().patchAimbotImaging({ exposureEv: -4.2 });
    useAppStore.getState().togglePreviewAimbotCamera();

    const state = useAppStore.getState();
    expect(state.renderQuality.aimbotImaging.exposureEv).toBe(-4.2);
    expect(state.renderQuality.mainImaging.exposureEv).toBe(0.065);
    expect(state.renderQuality.previewAimbotCamera).toBe(true);
    expect(applyRenderQuality).toHaveBeenCalledTimes(2);
  });

  it('initializes native keybindings, swaps conflicting keybindings cleanly without undefined, and resets all 7 extended actions across store and InputAdapter', () => {
    const adapter = new InputAdapter();
    useAppStore.getState().registerCommands({
      syncKeyBindings: (bindings) => adapter.setKeyBindings(bindings),
    });

    // Initial state includes all 7 extended native actions
    expect(useAppStore.getState().keyBindings).toMatchObject({
      spinTopCcw: NATIVE_KEY_BINDINGS.spinTopCcw,
      spinTopCw: NATIVE_KEY_BINDINGS.spinTopCw,
      fold: NATIVE_KEY_BINDINGS.fold,
      unfold: NATIVE_KEY_BINDINGS.unfold,
      legLow: NATIVE_KEY_BINDINGS.legLow,
      legMiddle: NATIVE_KEY_BINDINGS.legMiddle,
      legHigh: NATIVE_KEY_BINDINGS.legHigh,
    });

    // 1. Rebinding spinTopCcw -> KeyW swaps cleanly (moveForward becomes ShiftLeft, NOT undefined!)
    const swapMove = useAppStore.getState().setKeyBinding('spinTopCcw', 'KeyW');
    expect(swapMove.swappedWith).toBe('moveForward');
    expect(useAppStore.getState().keyBindings.spinTopCcw).toBe('KeyW');
    expect(useAppStore.getState().keyBindings.spinTop).toBe('KeyW');
    expect(useAppStore.getState().keyBindings.moveForward).toBe('ShiftLeft');

    // Reset and verify spinTopCcw -> ControlLeft swaps cleanly with spinTopCw (zero duplicate binding)
    useAppStore.getState().resetKeyBindings();
    const swapSpin = useAppStore.getState().setKeyBinding('spinTopCcw', 'ControlLeft');
    expect(swapSpin.swappedWith).toBe('spinTopCw');
    expect(useAppStore.getState().keyBindings.spinTopCcw).toBe('ControlLeft');
    expect(useAppStore.getState().keyBindings.spinTop).toBe('ControlLeft');
    expect(useAppStore.getState().keyBindings.spinTopCw).toBe('ShiftLeft');

    // Rebinding fold -> KeyQ swaps cleanly with unfold and keeps crouchFold synced
    const swapFold = useAppStore.getState().setKeyBinding('fold', 'KeyQ');
    expect(swapFold.swappedWith).toBe('unfold');
    expect(useAppStore.getState().keyBindings.fold).toBe('KeyQ');
    expect(useAppStore.getState().keyBindings.crouchFold).toBe('KeyQ');
    expect(useAppStore.getState().keyBindings.unfold).toBe('KeyE');

    // Customize remaining extended bindings (legLow/legMiddle/legHigh)
    useAppStore.getState().setKeyBinding('legLow', 'KeyI');
    useAppStore.getState().setKeyBinding('legMiddle', 'KeyJ');
    useAppStore.getState().setKeyBinding('legHigh', 'KeyK');
    expect(adapter.getKeyBindings()).toMatchObject({
      spinTopCcw: 'ControlLeft',
      spinTopCw: 'ShiftLeft',
      fold: 'KeyQ',
      unfold: 'KeyE',
      legLow: 'KeyI',
      legMiddle: 'KeyJ',
      legHigh: 'KeyK',
    });

    // 3. resetKeyBindings() restores all 7 extended bindings in BOTH useAppStore AND InputAdapter
    useAppStore.getState().resetKeyBindings();
    const expectedExtended = {
      spinTop: 'ShiftLeft',
      spinTopCcw: 'ShiftLeft',
      spinTopCw: 'ControlLeft',
      crouchFold: 'KeyE',
      fold: 'KeyE',
      unfold: 'KeyQ',
      legLow: 'KeyZ',
      legMiddle: 'KeyX',
      legHigh: 'KeyC',
    };
    expect(useAppStore.getState().keyBindings).toMatchObject(expectedExtended);
    expect(adapter.getKeyBindings()).toMatchObject(expectedExtended);
  });

  it('manages relays, probe latency, oscilloscope buffer cap, and toasts', () => {
    const relay = useAppStore.getState().addRelay('nostr', 'wss://relay.test.local');
    useAppStore.getState().updateRelayProbe(relay.id, 'online', 42);
    const updated = useAppStore.getState().relays.find((r) => r.id === relay.id);
    expect(updated?.status).toBe('online');
    expect(updated?.latencyMs).toBe(42);

    for (let i = 0; i < MAX_OSCILLOSCOPE_SAMPLES + 25; i += 1) {
      useAppStore.getState().pushOscilloscopeSample({ timestampS: i * 0.01, values: { a: i } });
    }
    expect(useAppStore.getState().oscilloscopeSamples).toHaveLength(MAX_OSCILLOSCOPE_SAMPLES);
    useAppStore.getState().clearOscilloscopeSamples();
    expect(useAppStore.getState().oscilloscopeSamples).toHaveLength(0);

    const toastId = useAppStore.getState().pushToast('success', 'Ready');
    expect(useAppStore.getState().toastNotifications).toHaveLength(1);
    useAppStore.getState().dismissToast(toastId);
    expect(useAppStore.getState().toastNotifications).toHaveLength(0);
  });

  it('resets invalid seat IDs when switching arena format or team', () => {
    useAppStore.getState().setArenaId('rmuc2027_7v7');
    useAppStore.getState().setSelectedRobotId(4);
    expect(useAppStore.getState().selectedRobotId).toBe(4);

    // 1V1 only allows seat 3 for red
    useAppStore.getState().setArenaId('rmul2027_1v1');
    expect(useAppStore.getState().selectedRobotId).toBe(3);

    useAppStore.getState().setSelectedTeam('blue');
    expect(useAppStore.getState().selectedRobotId).toBe(103);

    useAppStore.getState().setSelectedTeam('spectator');
    expect(useAppStore.getState().selectedRobotId).toBe(0);
  });

  it('defaults language preference to auto and supports switching between auto / zh-CN / en-US', () => {
    expect(useAppStore.getState().language).toBe('auto');
    useAppStore.getState().setLanguage('en-US');
    expect(useAppStore.getState().language).toBe('en-US');
    useAppStore.getState().setLanguage('auto');
    expect(useAppStore.getState().language).toBe('auto');
  });

  it('transitions 4-mode ray tracing (off | planar | sim | hw) and quality presets cleanly via renderQuality', () => {
    const applyRenderQuality = vi.fn();
    useAppStore.getState().registerCommands({ applyRenderQuality });

    expect(getRayTracingMode(useAppStore.getState().renderQuality)).toBe('planar');
    expect(useAppStore.getState().renderQuality.simulatedRayTracing).toBe(false);

    applyRayTracingMode('sim', useAppStore.getState().patchRenderQuality);
    expect(useAppStore.getState().renderQuality).toMatchObject({
      rayTracing: false,
      simulatedRayTracing: true,
      planarReflections: true,
    });
    expect(getRayTracingMode(useAppStore.getState().renderQuality)).toBe('sim');

    applyRayTracingMode('planar', useAppStore.getState().patchRenderQuality);
    expect(useAppStore.getState().renderQuality).toMatchObject({
      rayTracing: false,
      simulatedRayTracing: false,
      planarReflections: true,
    });
    expect(getRayTracingMode(useAppStore.getState().renderQuality)).toBe('planar');

    applyRayTracingMode('off', useAppStore.getState().patchRenderQuality);
    expect(useAppStore.getState().renderQuality).toMatchObject({
      rayTracing: false,
      simulatedRayTracing: false,
      planarReflections: false,
    });
    expect(getRayTracingMode(useAppStore.getState().renderQuality)).toBe('off');

    applyQualityPreset('ultra', useAppStore.getState().patchRenderQuality);
    expect(useAppStore.getState().renderQuality.simulatedRayTracing).toBe(true);
    expect(getRayTracingMode(useAppStore.getState().renderQuality)).toBe('sim');

    applyRayTracingMode('hw', useAppStore.getState().patchRenderQuality);
    expect(useAppStore.getState().renderQuality).toMatchObject({
      rayTracing: true,
      simulatedRayTracing: true,
      planarReflections: true,
    });
    expect(getRayTracingMode(useAppStore.getState().renderQuality)).toBe('hw');
    expect(applyRenderQuality).toHaveBeenCalledTimes(5);
  });

  it('manages desktopUpdateState and desktopHandoffState slices and resets cleanly', () => {
    const store = useAppStore.getState();
    expect(store.desktopUpdateState).toBeNull();
    expect(store.desktopHandoffState.status).toBe('idle');

    store.setDesktopUpdateState({
      mode: 'web-desktop-outdated',
      status: 'update-available',
      currentVersion: '0.13.0',
      latestVersion: '0.14.0',
      releaseUrl: 'https://github.com/njupt-robomasters/SimMaster/releases',
      stage: 'idle',
    });
    expect(useAppStore.getState().desktopUpdateState?.latestVersion).toBe('0.14.0');

    useAppStore.getState().patchDesktopUpdateState({ stage: 'downloading', percent: 45 });
    expect(useAppStore.getState().desktopUpdateState?.stage).toBe('downloading');
    expect(useAppStore.getState().desktopUpdateState?.percent).toBe(45);

    useAppStore.getState().dismissDesktopUpdateBanner();
    expect(useAppStore.getState().desktopUpdateState?.dismissed).toBe(true);

    useAppStore.getState().setDesktopHandoffState({
      status: 'parked-in-desktop',
      launchUrl: 'simmaster://launch',
      startedAtMs: 1000,
      parkedAtMs: 2000,
      reason: null,
    });
    expect(useAppStore.getState().desktopHandoffState.status).toBe('parked-in-desktop');

    useAppStore.getState().resetDesktopHandoff();
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');

    useAppStore.getState().resetStore();
    expect(useAppStore.getState().desktopUpdateState).toBeNull();
    expect(useAppStore.getState().desktopHandoffState.status).toBe('idle');
  });

  it('defaults all 3 algorithm peripheral switches (USB serial, camera, MID-360) to OFF and clears pending transitions on disconnect/reset', () => {
    const initial = useAppStore.getState();
    expect(initial.sensorsStatus.cdcSerialEnabled).toBe(false);
    expect(initial.sensorsStatus.cdcSerialAttached).toBe(false);
    expect(initial.sensorsStatus.enabled).toBe(false);
    expect(initial.sensorsStatus.mid360UdpEnabled).toBe(false);
    expect(initial.sensorsPending).toEqual({});

    initial.setSensorPending('serial', 'mounting');
    initial.setSensorPending('camera', 'unmounting');
    expect(useAppStore.getState().sensorsPending).toEqual({
      serial: 'mounting',
      camera: 'unmounting',
    });

    useAppStore.getState().clearLocalEngineConnection();
    const afterDisconnect = useAppStore.getState();
    expect(afterDisconnect.sensorsPending).toEqual({});
    expect(afterDisconnect.sensorsStatus.cdcSerialEnabled).toBe(false);
    expect(afterDisconnect.sensorsStatus.enabled).toBe(false);
    expect(afterDisconnect.sensorsStatus.mid360UdpEnabled).toBe(false);
  });
});
