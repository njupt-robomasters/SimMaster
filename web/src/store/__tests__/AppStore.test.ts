// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { EngineWelcomePayload, PlayerIdentityRecord, RoomDirectoryEntry } from '@/contracts';
import { MAX_OSCILLOSCOPE_SAMPLES, useAppStore } from '@/store';

const MOCK_IDENTITY: PlayerIdentityRecord = {
  version: 1,
  algorithm: 'Ed25519',
  publicPlayerId: 'sm1_a9f4c28e1b0d',
  displayName: 'TestPilot',
  publicKeyB64: 'pub',
  privateKeyB64: 'priv',
  identityCode: 'SMID-1-testcode',
  createdAtIso: '2026-12-25T00:00:00.000Z',
};

const MOCK_WELCOME: EngineWelcomePayload = {
  protocolVersion: 1,
  engineVersion: '0.13.0',
  enginePid: 12345,
  osPlatform: 'windows',
  capabilities: {
    localEngineConnected: true,
    isElectronShell: true,
    canRunRenodeMcu: true,
    canBridgeWslSensors: true,
    canOfflineLanMdns: true,
    canHostLanWebServer: true,
    canUseNativeSimRender: true,
    allowDirectControlInRoom: true,
    availableRenderBackends: ['three-webgpu', 'three-webgl2', 'simrender-shm'],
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
  lanWebServer: { enabled: false, port: 18080, urls: [], connectedClients: 0 },
  simRender: {
    available: true,
    running: false,
    shmName: 'sm-shm-1',
    width: 1920,
    height: 1080,
    backendName: 'SimRender · D3D12',
    activeGpu: 'RTX 4090',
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

  it('blocks MCU control source until EngineCapabilities.canRunRenodeMcu is true and falls back on disconnect', () => {
    const store = useAppStore.getState();
    expect(store.capabilities.canRunRenodeMcu).toBe(false);
    expect(store.controlSource).toBe('direct');

    store.setControlSource('mcu');
    expect(useAppStore.getState().controlSource).toBe('direct');

    store.applyEngineWelcome(MOCK_WELCOME);
    expect(useAppStore.getState().capabilities.canRunRenodeMcu).toBe(true);
    expect(useAppStore.getState().availableGpus).toHaveLength(2);
    expect(useAppStore.getState().mcuBoards).toHaveLength(1);
    expect(useAppStore.getState().lease.isSelfActiveController).toBe(false);

    useAppStore.getState().setControlSource('mcu');
    expect(useAppStore.getState().controlSource).toBe('mcu');

    useAppStore.getState().setActiveRenderBackendId('simrender-shm');
    expect(useAppStore.getState().activeRenderBackendId).toBe('simrender-shm');

    // Disconnecting engine automatically resets capabilities, falls back MCU->direct and simrender->webgpu
    useAppStore.getState().clearLocalEngineConnection();
    const after = useAppStore.getState();
    expect(after.capabilities.localEngineConnected).toBe(false);
    expect(after.capabilities.canRunRenodeMcu).toBe(false);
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

  it('merges WebRTC and mDNS offline rooms into a single sorted list without duplicates', () => {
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
    const mdnsRoom: RoomDirectoryEntry = {
      ...webrtcRoom,
      roomId: 'lan-1',
      roomName: 'Lab Offline Room',
      source: 'mdns-offline',
      memberCount: 2,
      lanAddress: '192.168.1.50',
      lanPort: 18740,
      lastSeenMs: 2000,
    };

    useAppStore.getState().mergeRooms([webrtcRoom]);
    useAppStore.getState().mergeRooms([mdnsRoom, { ...webrtcRoom, memberCount: 5 }]);

    const list = useAppStore.getState().rooms;
    expect(list).toHaveLength(2);
    expect(list[0].source).toBe('mdns-offline');
    expect(list[1].source).toBe('webrtc-public');
    expect(list[1].memberCount).toBe(5);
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

  it('swaps conflicting keybindings cleanly', () => {
    const res = useAppStore.getState().setKeyBinding('jump', 'KeyQ');
    expect(res.swappedWith).toBe('spinTop');
    expect(useAppStore.getState().keyBindings.jump).toBe('KeyQ');
    expect(useAppStore.getState().keyBindings.spinTop).toBe('Space');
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
});
