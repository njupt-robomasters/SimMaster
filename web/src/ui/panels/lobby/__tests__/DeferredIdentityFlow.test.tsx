// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_WEB_CAPABILITIES,
  type EngineWelcomePayload,
  type PlayerIdentityRecord,
  type RoomDirectoryEntry,
} from '@/contracts';
import { getPlatformSystemUsername } from '@/app/PlatformShellAdapter';
import { LocalEngineBridge } from '@/app/runtime/LocalEngineBridge';
import { I18nProvider } from '@/i18n';
import { LocalEngineClient, type EngineWebSocketLike } from '@/net/LocalEngineClient';
import { useAppStore } from '@/store';
import { IdentityModal } from '@/ui/panels/IdentityModal';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { UnifiedMultiplayerLobby } from '@/ui/panels/UnifiedMultiplayerLobby';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

async function mount(node: React.ReactElement): Promise<HTMLDivElement> {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  await act(async () => {
    root!.render(<I18nProvider language="zh-CN">{node}</I18nProvider>);
    await Promise.resolve();
    await Promise.resolve();
  });
  return hostEl;
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

async function clickAsync(el: Element | null): Promise<void> {
  expect(el).not.toBeNull();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement | null, value: string): void {
  expect(el).not.toBeNull();
  const proto =
    el instanceof HTMLTextAreaElement
      ? HTMLTextAreaElement.prototype
      : HTMLInputElement.prototype;
  const nativeSetter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  act(() => {
    nativeSetter?.call(el, value);
    el!.dispatchEvent(new Event('input', { bubbles: true }));
    el!.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

const SAMPLE_PEM = [
  '-----BEGIN PRIVATE KEY-----',
  'MC4CAQAwBQYDK2VwBCIEIK9n3mG0Q7w0j8cB4j8m2nV0x5f6p7r8s9t0u1v2w3x4',
  '-----END PRIVATE KEY-----',
].join('\n');

function makeIdentity(displayName: string): PlayerIdentityRecord {
  return {
    version: 1,
    algorithm: 'Ed25519',
    publicPlayerId: '4829-1034-7261',
    displayName,
    publicKeyB64: 'pub-test',
    privateKeyB64: 'priv-test',
    identityCode: SAMPLE_PEM,
    createdAtIso: '2026-12-25T00:00:00.000Z',
  };
}

const OPEN_ROOM: RoomDirectoryEntry = {
  roomId: 'room-open-1',
  roomCode: '482916',
  roomName: '华南公开对抗房',
  hostName: 'CaptainA',
  arenaId: 'rmuc2027_7v7',
  venueId: 'default_studio',
  format: '7V7',
  memberCount: 3,
  maxMembers: 14,
  hasPassword: false,
  allowDirectControl: true,
  source: 'webrtc-public',
  rttMs: 24,
  lastSeenMs: 1_700_000_000_000,
};

const LOCKED_ROOM: RoomDirectoryEntry = {
  ...OPEN_ROOM,
  roomId: 'room-locked-2',
  roomCode: '778899',
  roomName: '队内加密训练房',
  hasPassword: true,
  source: 'mdns-offline',
  lanAddress: '192.168.1.42',
  lanPort: 18740,
};

const ENGINE_WELCOME_WITH_USER: EngineWelcomePayload = {
  protocolVersion: 1,
  engineVersion: '0.13.0',
  enginePid: 24680,
  osPlatform: 'windows',
  systemUserName: 'EngineOperator',
  capabilities: {
    ...DEFAULT_WEB_CAPABILITIES,
    localEngineConnected: true,
    canRunRenodeMcu: true,
  },
  lease: {
    activeControllerClientId: 'self',
    activeControllerKind: 'browser',
    activeControllerLabel: 'Chrome',
    isSelfActiveController: true,
    connectedClientsCount: 1,
    leaseEpoch: 1,
  },
  gpus: [],
  lanWebServer: { enabled: false, port: 18088, urls: [], connectedClients: 0 },
  simRender: {
    available: false,
    running: false,
    shmName: '',
    width: 1280,
    height: 720,
    backendName: 'SimRender',
    activeGpu: '',
  },
  sensors: {
    enabled: false,
    usbipPort: 3240,
    usbipListening: false,
    cameraMode: 'uvc-mjpeg',
    cameraWidth: 1280,
    cameraHeight: 720,
    cameraFps: 60,
    cameraSource: 'threejs-stream',
    cameraBandwidthMbps: 0,
    cdcSerialAttached: false,
    mid360UdpEnabled: false,
    mid360TargetHost: '127.0.0.1',
    mid360TargetPort: 56301,
    mid360PointsPerSec: 0,
    selectedWslDistro: '',
    availableWslDistros: [],
    lastError: null,
  },
  mcuBoards: [],
};

function clearDesktopBridge(): void {
  delete (window as { simmasterDesktop?: unknown }).simmasterDesktop;
}

beforeEach(() => {
  clearDesktopBridge();
  window.localStorage.clear();
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
  useAppStore.getState().setRooms([OPEN_ROOM, LOCKED_ROOM]);
});

afterEach(() => {
  clearDesktopBridge();
  vi.restoreAllMocks();
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
  useAppStore.getState().resetStore();
});

describe('Deferred Multiplayer Identity Flow', () => {
  it('enters UnifiedMultiplayerLobby directly from Main Menu without popping up IdentityModal', async () => {
    const container = await mount(<MainMenuPanel />);
    const joinMatchBtn = Array.from(container.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('加入比赛'),
    ) ?? null;

    expect(useAppStore.getState().identity).toBeNull();
    click(joinMatchBtn);

    const state = useAppStore.getState();
    expect(state.screen).toBe('lobby');
    expect(state.openOverlays.identityModal).toBe(false);
    expect(state.pendingIdentityAction).toBeNull();
  });

  it('defers identity until clicking Join on an open room, then resumes joinRoom seamlessly after creating identity', async () => {
    const joinRoomSpy = vi.fn().mockResolvedValue(undefined);
    const createIdentitySpy = vi.fn(async (name: string) => {
      const rec = makeIdentity(name);
      useAppStore.getState().setIdentity(rec);
      return rec;
    });
    useAppStore.getState().registerCommands({
      joinRoom: joinRoomSpy,
      createIdentity: createIdentitySpy,
    });
    useAppStore.getState().enterMultiplayer();

    const container = await mount(
      <>
        <UnifiedMultiplayerLobby />
        <IdentityModal />
      </>,
    );

    // Browsing lobby: no modal initially
    expect(container.querySelector('[data-identity-modal]')).toBeNull();

    // Commit to joining open room -> IdentityModal opens, joinRoom NOT called yet
    click(container.querySelector(`[data-lobby-join-room="${OPEN_ROOM.roomId}"]`));
    expect(joinRoomSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().openOverlays.identityModal).toBe(true);
    expect(container.querySelector('[data-identity-modal]')).not.toBeNull();

    // Pure web: nickname starts empty
    const nameInput = container.querySelector<HTMLInputElement>('[data-identity-display-name-input]');
    expect(nameInput?.value).toBe('');

    setInputValue(nameInput, 'Tiger-Infantry03');
    await clickAsync(container.querySelector('[data-identity-create-btn]'));

    expect(createIdentitySpy).toHaveBeenCalledWith('Tiger-Infantry03');
    expect(useAppStore.getState().identity?.displayName).toBe('Tiger-Infantry03');
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);
    expect(joinRoomSpy).toHaveBeenCalledTimes(1);
    expect(joinRoomSpy).toHaveBeenCalledWith(OPEN_ROOM);

    // Subsequent join with existing identity proceeds immediately without IdentityModal
    click(container.querySelector(`[data-lobby-join-room="${OPEN_ROOM.roomId}"]`));
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);
    expect(joinRoomSpy).toHaveBeenCalledTimes(2);
  });

  it('defers identity across password join, direct room-code join, share-code import, and cancels cleanly', async () => {
    const joinRoomSpy = vi.fn().mockResolvedValue(undefined);
    const joinCodeSpy = vi.fn().mockResolvedValue(undefined);
    const importShareSpy = vi.fn().mockResolvedValue(undefined);
    const createIdentitySpy = vi.fn(async (name: string) => {
      const rec = makeIdentity(name);
      useAppStore.getState().setIdentity(rec);
      return rec;
    });
    const importIdentitySpy = vi.fn(async (_pem: string, nameOverride?: string) => {
      const rec = makeIdentity(nameOverride || 'ImportedPilot');
      useAppStore.getState().setIdentity(rec);
      return rec;
    });
    useAppStore.getState().registerCommands({
      joinRoom: joinRoomSpy,
      joinRoomByCode: joinCodeSpy,
      importRoomShareCode: importShareSpy,
      createIdentity: createIdentitySpy,
      importIdentity: importIdentitySpy,
    });
    useAppStore.getState().enterMultiplayer();

    const container = await mount(
      <>
        <UnifiedMultiplayerLobby />
        <IdentityModal />
      </>,
    );

    // 1. Locked room opens password dialog first (NOT identity modal)
    click(container.querySelector(`[data-lobby-join-room="${LOCKED_ROOM.roomId}"]`));
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);
    const pwdInput = container.querySelector<HTMLInputElement>('[data-join-password-input]');
    expect(pwdInput).not.toBeNull();
    setInputValue(pwdInput, 'secret-42');

    // Submitting password opens IdentityModal; cancelling clears pending action without joining
    click(container.querySelector('[data-join-password-submit-btn]'));
    expect(useAppStore.getState().openOverlays.identityModal).toBe(true);
    expect(joinRoomSpy).not.toHaveBeenCalled();

    const cancelBtn = Array.from(
      container.querySelector('[data-identity-modal]')!.querySelectorAll('button'),
    ).find((b) => b.textContent?.includes('取消')) ?? null;
    click(cancelBtn);
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);
    expect(useAppStore.getState().pendingIdentityAction).toBeNull();
    expect(joinRoomSpy).not.toHaveBeenCalled();

    // Confirming password again and creating identity executes joinRoom with exact password
    click(container.querySelector('[data-join-password-submit-btn]'));
    setInputValue(
      container.querySelector<HTMLInputElement>('[data-identity-display-name-input]'),
      'PasswordPilot',
    );
    await clickAsync(container.querySelector('[data-identity-create-btn]'));
    expect(joinRoomSpy).toHaveBeenCalledTimes(1);
    expect(joinRoomSpy).toHaveBeenCalledWith(LOCKED_ROOM, 'secret-42');

    // 2. Clear identity -> direct 6-digit room code join defers and resumes
    act(() => {
      useAppStore.getState().setIdentity(null);
    });
    setInputValue(container.querySelector<HTMLInputElement>('[data-lobby-room-code-input]'), '654321');
    setInputValue(container.querySelector<HTMLInputElement>('[data-lobby-room-password-input]'), 'pw99');
    click(container.querySelector('[data-lobby-join-code-btn]'));
    expect(joinCodeSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().openOverlays.identityModal).toBe(true);

    setInputValue(
      container.querySelector<HTMLInputElement>('[data-identity-display-name-input]'),
      'CodePilot',
    );
    await clickAsync(container.querySelector('[data-identity-create-btn]'));
    expect(joinCodeSpy).toHaveBeenCalledTimes(1);
    expect(joinCodeSpy).toHaveBeenCalledWith('654321', 'pw99');

    // 3. Clear identity -> share code import defers and resumes via PEM import tab
    act(() => {
      useAppStore.getState().setIdentity(null);
    });
    setInputValue(
      container.querySelector<HTMLInputElement>('[data-lobby-share-code-input]'),
      'SMROOM-1-TESTSHARE',
    );
    click(container.querySelector('[data-lobby-import-share-btn]'));
    expect(importShareSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().openOverlays.identityModal).toBe(true);

    const importTabBtn = Array.from(
      container.querySelector('[data-identity-modal]')!.querySelectorAll('button'),
    ).find((b) => b.textContent?.includes('导入私钥')) ?? null;
    click(importTabBtn);
    setInputValue(
      container.querySelector<HTMLTextAreaElement>('[data-identity-import-text]'),
      SAMPLE_PEM,
    );
    setInputValue(
      container.querySelector<HTMLInputElement>('[data-identity-import-name-input]'),
      'PemImporter',
    );
    await clickAsync(container.querySelector('[data-identity-import-btn]'));

    expect(importIdentitySpy).toHaveBeenCalledWith(SAMPLE_PEM, 'PemImporter');
    expect(importShareSpy).toHaveBeenCalledTimes(1);
    expect(importShareSpy).toHaveBeenCalledWith('SMROOM-1-TESTSHARE');
  });

  it('allows opening CreateRoomModal freely and defers identity until clicking Confirm Create, then resumes createRoom', async () => {
    const createRoomSpy = vi.fn().mockResolvedValue(undefined);
    const createIdentitySpy = vi.fn(async (name: string) => {
      const rec = makeIdentity(name);
      useAppStore.getState().setIdentity(rec);
      return rec;
    });
    useAppStore.getState().registerCommands({
      createRoom: createRoomSpy,
      createIdentity: createIdentitySpy,
    });
    useAppStore.getState().enterMultiplayer();

    const container = await mount(
      <>
        <UnifiedMultiplayerLobby />
        <IdentityModal />
      </>,
    );

    // Clicking Create Room opens CreateRoomModal cleanly with NO IdentityModal popup
    click(container.querySelector('[data-lobby-open-create-btn]'));
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);
    const roomNameInput = container.querySelector<HTMLInputElement>('[data-create-room-name-input]');
    expect(roomNameInput).not.toBeNull();
    setInputValue(roomNameInput, '周三晚间 7V7 联训');

    // Committing Create Room opens IdentityModal; createRoom waits for identity
    click(container.querySelector('[data-create-room-submit-btn]'));
    expect(createRoomSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().openOverlays.identityModal).toBe(true);

    setInputValue(
      container.querySelector<HTMLInputElement>('[data-identity-display-name-input]'),
      'HostAlpha',
    );
    await clickAsync(container.querySelector('[data-identity-create-btn]'));

    expect(createRoomSpy).toHaveBeenCalledTimes(1);
    expect(createRoomSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        roomName: '周三晚间 7V7 联训',
        arenaId: 'rmuc2027_7v7',
        venueId: 'default_studio',
      }),
    );
    // CreateRoomModal closes automatically after creation completes
    expect(container.querySelector('[data-create-room-submit-btn]')).toBeNull();
  });
});

describe('Desktop OS Username Prefill & IdentityModal onIdentityReady', () => {
  it('leaves nickname input empty on pure Web (no Electron, no local engine)', async () => {
    expect(getPlatformSystemUsername()).toBeNull();

    const container = await mount(<IdentityModal isOpen />);
    const input = container.querySelector<HTMLInputElement>('[data-identity-display-name-input]');
    expect(input).not.toBeNull();
    expect(input!.value).toBe('');
  });

  it('pre-fills editable OS username from Electron bridge window.simmasterDesktop.systemUsername and invokes onIdentityReady', async () => {
    (window as { simmasterDesktop?: unknown }).simmasterDesktop = {
      isElectron: true,
      platform: 'win32',
      systemUsername: 'WonderBoy',
    };

    expect(getPlatformSystemUsername()).toBe('WonderBoy');

    const onIdentityReady = vi.fn();
    const createIdentitySpy = vi.fn(async (name: string) => {
      const rec = makeIdentity(name);
      useAppStore.getState().setIdentity(rec);
      return rec;
    });
    useAppStore.getState().registerCommands({ createIdentity: createIdentitySpy });

    const container = await mount(<IdentityModal isOpen onIdentityReady={onIdentityReady} />);
    const input = container.querySelector<HTMLInputElement>('[data-identity-display-name-input]');
    expect(input?.value).toBe('WonderBoy');

    // User can freely edit the pre-filled OS username before confirming
    setInputValue(input, 'WonderBoy-RM2027');
    expect(input?.value).toBe('WonderBoy-RM2027');

    await clickAsync(container.querySelector('[data-identity-create-btn]'));

    expect(createIdentitySpy).toHaveBeenCalledWith('WonderBoy-RM2027');
    expect(onIdentityReady).toHaveBeenCalledTimes(1);
    expect(onIdentityReady).toHaveBeenCalledWith(
      expect.objectContaining({ displayName: 'WonderBoy-RM2027' }),
    );
  });

  it('pre-fills OS username from connected .NET 8 SimMaster.Engine welcome snapshot and clears on disconnect', async () => {
    useAppStore.getState().applyEngineWelcome(ENGINE_WELCOME_WITH_USER);
    expect(useAppStore.getState().desktopSystemUsername).toBe('EngineOperator');
    expect(getPlatformSystemUsername()).toBe('EngineOperator');

    const container = await mount(<IdentityModal isOpen />);
    const input = container.querySelector<HTMLInputElement>('[data-identity-display-name-input]');
    expect(input?.value).toBe('EngineOperator');

    // Unmount, disconnect local engine -> pure web reverts to empty prefill
    act(() => root!.unmount());
    root = null;
    hostEl!.remove();
    hostEl = null;

    useAppStore.getState().clearLocalEngineConnection();
    expect(useAppStore.getState().desktopSystemUsername).toBeNull();
    expect(getPlatformSystemUsername()).toBeNull();

    const webContainer = await mount(<IdentityModal isOpen />);
    const webInput = webContainer.querySelector<HTMLInputElement>('[data-identity-display-name-input]');
    expect(webInput?.value).toBe('');
  });

  it('propagates systemUserName end-to-end from LocalEngineClient welcome & statePush through LocalEngineBridge into IdentityModal', async () => {
    class MockEngineWs implements EngineWebSocketLike {
      readyState = 1;
      binaryType = 'arraybuffer';
      onopen: ((ev: unknown) => void) | null = null;
      onmessage: ((ev: { data: unknown }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      onclose: ((ev: unknown) => void) | null = null;

      constructor(_url: string) {
        queueMicrotask(() => this.onopen?.({}));
      }

      send(data: string | Uint8Array | ArrayBuffer): void {
        if (typeof data !== 'string') return;
        const msg = JSON.parse(data) as { id?: string; type: string };
        if (msg.type === 'engine.hello') {
          queueMicrotask(() => {
            this.onmessage?.({
              data: JSON.stringify({
                id: msg.id,
                type: 'engine.welcome',
                payload: ENGINE_WELCOME_WITH_USER,
              }),
            });
          });
        }
      }

      close(): void {
        this.readyState = 3;
        this.onclose?.({});
      }
    }

    const sockets: MockEngineWs[] = [];
    class CapturingWs extends MockEngineWs {
      constructor(url: string) {
        super(url);
        sockets.push(this);
      }
    }

    const client = new LocalEngineClient({
      clientKind: 'browser',
      ports: [18740],
      WebSocketImpl: CapturingWs,
    });
    const bridge = new LocalEngineBridge({ localEngine: client });
    bridge.bind();

    try {
      const welcome = await client.probeAndConnect({ mode: 'manual-full' });
      expect(welcome?.systemUserName).toBe('EngineOperator');
      expect(client.getSnapshot().systemUserName).toBe('EngineOperator');
      expect(useAppStore.getState().desktopSystemUsername).toBe('EngineOperator');
      expect(getPlatformSystemUsername()).toBe('EngineOperator');

      // statePush updates systemUserName dynamically
      const activeWs = sockets[sockets.length - 1];
      expect(activeWs).toBeDefined();
      activeWs.onmessage?.({
        data: JSON.stringify({
          type: 'engine.statePush',
          payload: { systemUserName: 'UpdatedOsUser' },
        }),
      });
      expect(client.getSnapshot().systemUserName).toBe('UpdatedOsUser');
      expect(useAppStore.getState().desktopSystemUsername).toBe('UpdatedOsUser');

      const container = await mount(<IdentityModal isOpen />);
      const input = container.querySelector<HTMLInputElement>('[data-identity-display-name-input]');
      expect(input?.value).toBe('UpdatedOsUser');
    } finally {
      if (root) {
        act(() => root!.unmount());
        root = null;
      }
      if (hostEl) {
        hostEl.remove();
        hostEl = null;
      }
      client.disconnect();
      bridge.dispose();
    }
  });
});
