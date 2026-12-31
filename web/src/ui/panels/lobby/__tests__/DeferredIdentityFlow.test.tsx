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
import {
  bindMultiplayerStoreSync,
  joinRoomByCodeAndSync,
  registerRuntimeCommands,
} from '@/app/runtime/RuntimeCommandRegistrar';
import { I18nProvider, BUILTIN_FALLBACK_EN, BUILTIN_FALLBACK_ZH } from '@/i18n';
import { LocalEngineClient, type EngineWebSocketLike } from '@/net/LocalEngineClient';
import { IdentityService } from '@/identity';
import { SystemIdentityTab } from '@/ui/settings/SystemIdentityTab';
import { recoveryRoom } from '@/net/__tests__/roomRecoveryFixture';
import { APP_VERSION } from '@/net/ProtoCodec';
import { useAppStore } from '@/store';
import { IdentityModal } from '@/ui/panels/IdentityModal';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { UnifiedMultiplayerLobby } from '@/ui/panels/UnifiedMultiplayerLobby';
import { resolveDirectRoomCodeInput } from '@/ui/panels/lobby/LobbyRoomBrowserView';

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
  '# SimMaster Identity Backup',
  '# DisplayName: PemPilot',
  '# UID: 4829-1034-7261',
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
  protocolVersion: APP_VERSION,
  roomCode: '482916',
  roomName: '华南公开对抗房',
  format: '7V7',
  memberCount: 3,
  hasPassword: false,
};

const LOCKED_ROOM: RoomDirectoryEntry = {
  ...OPEN_ROOM,
  roomCode: '778899',
  roomName: '队内加密训练房',
  hasPassword: true,
};

const ENGINE_WELCOME_WITH_USER: EngineWelcomePayload = {
  protocolVersion: 1,
  engineApiVersion: 2,
  hostMode: 'standalone' as const,
  engineVersion: '0.13.0',
  enginePid: 24680,
  osPlatform: 'windows',
  systemUserName: 'EngineOperator',
  capabilities: {
    ...DEFAULT_WEB_CAPABILITIES,
    localEngineConnected: true,
    availableMcuBackends: ['qemu'], canUseOpenOcd: true,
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
  render: {
    available: false,
    running: false,
    width: 1280,
    height: 720,
  },
  sensors: {
    enabled: false,
    usbipPort: 3240,
    usbipListening: false,
    cameraMode: 'uvc-mjpeg',
    cameraWidth: 1280,
    cameraHeight: 720,
    cameraFps: 60,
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
    click(container.querySelector(`[data-lobby-join-room="${OPEN_ROOM.roomCode}"]`));
    expect(joinRoomSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().openOverlays.identityModal).toBe(true);
    expect(container.querySelector('[data-identity-modal]')).not.toBeNull();

    // Pure web: nickname starts empty and uses neutral placeholder (no team name)
    const nameInput = container.querySelector<HTMLInputElement>('[data-identity-display-name-input]');
    expect(nameInput?.value).toBe('');
    expect(nameInput?.placeholder).toBe('输入联机显示的昵称');
    expect(nameInput?.placeholder).not.toContain('华南虎');

    useAppStore.getState().clearToasts();
    setInputValue(nameInput, 'PilotAlpha03');
    await clickAsync(container.querySelector('[data-identity-create-btn]'));

    expect(createIdentitySpy).toHaveBeenCalledWith('PilotAlpha03');
    expect(useAppStore.getState().identity?.displayName).toBe('PilotAlpha03');
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);
    // Creating an identity MUST NOT pop "身份已创建" toast inside the room/match
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.message.includes('身份已创建')),
    ).toBe(false);
    expect(joinRoomSpy).toHaveBeenCalledTimes(1);
    expect(joinRoomSpy).toHaveBeenCalledWith(OPEN_ROOM);

    // Subsequent join with existing identity proceeds immediately without IdentityModal
    await clickAsync(container.querySelector(`[data-lobby-join-room="${OPEN_ROOM.roomCode}"]`));
    expect(useAppStore.getState().openOverlays.identityModal).toBe(false);
    expect(joinRoomSpy).toHaveBeenCalledTimes(2);
  });

  it('defers identity across password join, direct room-code join (including pasted room invites), removes 分享码 UI, and cancels cleanly', async () => {
    const joinRoomSpy = vi.fn().mockResolvedValue(undefined);
    const joinCodeSpy = vi.fn().mockResolvedValue(undefined);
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

    // No redundant 分享码 UI in Lobby — only a single clean 6-digit 房间号 entry
    expect(container.textContent).not.toContain('分享码');
    expect(container.querySelector('[data-lobby-share-code-input]')).toBeNull();
    expect(container.querySelector('[data-lobby-import-share-btn]')).toBeNull();

    // 1. Locked room opens password dialog first (NOT identity modal)
    click(container.querySelector(`[data-lobby-join-room="${LOCKED_ROOM.roomCode}"]`));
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

    // 3. Clear identity -> pasting a compatible SMROOM-654321 token into the single room-code input still parses & resumes via PEM import tab
    expect(resolveDirectRoomCodeInput('482916')).toBe('482916');
    expect(resolveDirectRoomCodeInput('#482916')).toBe('482916');
    expect(resolveDirectRoomCodeInput('SMROOM-482916')).toBe('SMROOM-482916');
    expect(resolveDirectRoomCodeInput('https://simmaster.app/?room=482916')).toBe('482916');
    expect(resolveDirectRoomCodeInput('12345')).toBeNull();

    act(() => {
      useAppStore.getState().setIdentity(null);
    });
    setInputValue(
      container.querySelector<HTMLInputElement>('[data-lobby-room-code-input]'),
      'SMROOM-654321',
    );
    setInputValue(container.querySelector<HTMLInputElement>('[data-lobby-room-password-input]'), '');
    click(container.querySelector('[data-lobby-join-code-btn]'));
    expect(joinCodeSpy).toHaveBeenCalledTimes(1);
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
    expect(joinCodeSpy).toHaveBeenCalledTimes(2);
    expect(joinCodeSpy).toHaveBeenLastCalledWith('SMROOM-654321', undefined);
  });

  it('keeps a rejected guest in the lobby with one password warning, then accepts the corrected password', async () => {
    const { client, code, dispose } = await recoveryRoom([], 'training');
    const viewer = await client('guest');
    bindMultiplayerStoreSync(viewer);
    const preview = vi.fn().mockResolvedValue(undefined);
    const store = useAppStore.getState();
    store.setIdentity(viewer.getActiveIdentity());
    store.registerCommands({
      joinRoomByCode: (room, password) => joinRoomByCodeAndSync(viewer, preview, room, password),
    });
    store.enterMultiplayer();
    const container = await mount(<UnifiedMultiplayerLobby />);
    const button = container.querySelector<HTMLButtonElement>('[data-lobby-join-code-btn]')!;
    const password = container.querySelector<HTMLInputElement>('[data-lobby-room-password-input]');
    try {
      setInputValue(container.querySelector<HTMLInputElement>('[data-lobby-room-code-input]'), code);
      setInputValue(password, 'wrong');
      await clickAsync(button);
      expect(useAppStore.getState().toastNotifications).toMatchObject([{ kind: 'warning', message: '房间密码错误' }]);
      expect(useAppStore.getState().screen).toBe('lobby');
      expect(useAppStore.getState().currentRoom).toBeNull();
      expect(preview).not.toHaveBeenCalled();
      expect(button.disabled).toBe(false);
      setInputValue(password, 'training');
      await clickAsync(button);
      expect(useAppStore.getState().currentRoom?.roomCode).toBe(code);
      expect(useAppStore.getState().screen).toBe('arena');
      expect(useAppStore.getState().selectedTeam).toBe('spectator');
    } finally {
      await act(async () => { await dispose(); });
    }
  });

  it('enters 3D Arena directly as a spectator when joining by room code or lobby room (skipping intermediate waiting room page)', async () => {
    const startSoloSpy = vi.fn().mockImplementation(async (params) => {
      const st = useAppStore.getState();
      st.setArenaId(params.arenaId);
      st.setSelectedTeam(params.team);
      st.setSelectedRobotId(params.robotId);
      st.setCameraMode(params.initialCameraMode ?? 3);
      st.setScreen('arena');
    });
    const fakeSnap = {
      roomCode: '482916',
      roomName: '华南公开对抗房',
      arenaId: 'rmul2027_3v3' as const,
      venueId: 'default_studio' as const,
      format: '3V3' as const,
      hasPassword: false,
      rules: useAppStore.getState().lobbyRules,
      members: [],
      seatEligibility: { canJoinCombatSeat: true, forcedRole: 0 as const, lockReason: null, guidanceAction: 'none' as const, guidanceMessage: null },
    };
    const fakeMp = {
      joinRoomByCode: vi.fn().mockResolvedValue(fakeSnap),
      joinDirectoryRoom: vi.fn().mockResolvedValue(fakeSnap),
      setMemberAdmin: vi.fn(),
      kickMember: vi.fn(),
    };

    // 1. Direct room-code join via joinRoomByCodeAndSync enters arena as spectator directly (never 'room')
    useAppStore.getState().setScreen('lobby');
    await joinRoomByCodeAndSync(
      fakeMp as never,
      vi.fn().mockResolvedValue(undefined),
      '482916',
      undefined,
      startSoloSpy,
    );
    expect(startSoloSpy).toHaveBeenCalledTimes(1);
    expect(startSoloSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        arenaId: 'rmul2027_3v3',
        team: 'spectator',
        robotId: 0,
        initialCameraMode: 3,
      }),
    );
    expect(useAppStore.getState().screen).toBe('arena');
    expect(useAppStore.getState().selectedTeam).toBe('spectator');
    expect(useAppStore.getState().selectedRobotId).toBe(0);
    expect(useAppStore.getState().cameraMode).toBe(3);

    // 2. Joining a discovered room via commands.joinRoom also enters arena as spectator directly
    startSoloSpy.mockClear();
    useAppStore.getState().setScreen('lobby');
    registerRuntimeCommands({
      session: {} as never,
      assets: {} as never,
      multiplayer: fakeMp as never,
      engineBridge: {} as never,
      registerCustomPackage: vi.fn(),
      switchArenaPreview: vi.fn().mockResolvedValue(undefined),
      startSoloSession: startSoloSpy,
      joinRoomByCode: (code, pwd) =>
        joinRoomByCodeAndSync(fakeMp as never, vi.fn().mockResolvedValue(undefined), code, pwd, startSoloSpy),
    });

    await useAppStore.getState().commands.joinRoom?.(OPEN_ROOM);
    expect(startSoloSpy).toHaveBeenCalledTimes(1);
    expect(startSoloSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        arenaId: 'rmul2027_3v3',
        team: 'spectator',
        robotId: 0,
        initialCameraMode: 3,
      }),
    );
    expect(useAppStore.getState().screen).toBe('arena');

    // 3. Even if screen === 'room' with currentRoom is ever set, UnifiedMultiplayerLobby immediately routes to arena as spectator
    useAppStore.getState().setCurrentRoom(OPEN_ROOM);
    useAppStore.getState().setScreen('room');
    useAppStore.getState().registerCommands({ startMatch: undefined });
    const container = await mount(<UnifiedMultiplayerLobby />);
    expect(container.textContent).not.toContain('席位分配');
    expect(useAppStore.getState().screen).toBe('arena');
    expect(useAppStore.getState().selectedTeam).toBe('spectator');
    expect(useAppStore.getState().selectedRobotId).toBe(0);
    expect(useAppStore.getState().cameraMode).toBe(3);
  });

  it('renders clean Join Match layout without scope filter tabs, Create Room, or Network drawer, auto-refreshes discovery, and supports inline editable nickname', async () => {
    const refreshRoomsSpy = vi.fn().mockResolvedValue(undefined);
    const createIdentitySpy = vi.fn(async (name: string) => {
      const rec = makeIdentity(name);
      useAppStore.getState().setIdentity(rec);
      return rec;
    });
    const renameIdentitySpy = vi.fn(async (name: string) => {
      const cur = useAppStore.getState().identity;
      if (cur) useAppStore.getState().setIdentity({ ...cur, displayName: name });
    });
    useAppStore.getState().registerCommands({
      refreshRooms: refreshRoomsSpy,
      createIdentity: createIdentitySpy,
      renameIdentity: renameIdentitySpy,
    });
    useAppStore.getState().enterMultiplayer();

    const container = await mount(<UnifiedMultiplayerLobby />);

    // Automatically triggers discovery on entering Join Match
    expect(refreshRoomsSpy).toHaveBeenCalledTimes(1);

    // No redundant Create Room, Network/Relays drawer, or scope filter tabs
    expect(container.querySelector('[data-lobby-open-create-btn]')).toBeNull();
    expect(container.textContent).not.toContain('创建房间');
    expect(container.textContent).not.toContain('中继与网络');
    expect(container.textContent).not.toContain('工具与网络');
    expect(container.textContent).not.toContain('配置节点');
    expect(
      Array.from(container.querySelectorAll('button')).some((b) => b.textContent?.includes('全部')),
    ).toBe(false);

    // Displays both same-version rooms in the unified room list
    const roomList = container.querySelector('[data-lobby-room-list]');
    expect(roomList).not.toBeNull();
    expect(roomList!.querySelector(`[data-lobby-join-room="${OPEN_ROOM.roomCode}"]`)).not.toBeNull();
    expect(roomList!.querySelector(`[data-lobby-join-room="${LOCKED_ROOM.roomCode}"]`)).not.toBeNull();
    expect(container.querySelector('[data-lobby-room-count]')?.textContent).toBe('2');

    // Inline editable "我的昵称" when identity does not exist yet -> saving creates identity immediately
    const nickInput = container.querySelector<HTMLInputElement>('[data-lobby-nickname-input]');
    const saveBtn = container.querySelector<HTMLButtonElement>('[data-lobby-nickname-save-btn]');
    expect(nickInput).not.toBeNull();
    expect(saveBtn).not.toBeNull();
    expect(container.querySelector('[data-lobby-identity-bar]')?.textContent).toContain('我的昵称');
    expect(container.querySelector('[data-lobby-identity-lazy-hint]')).not.toBeNull();

    setInputValue(nickInput, 'LobbyPilot01');
    await clickAsync(saveBtn);
    expect(createIdentitySpy).toHaveBeenCalledWith('LobbyPilot01');
    expect(useAppStore.getState().identity?.displayName).toBe('LobbyPilot01');
    const lobbyUidEl = container.querySelector<HTMLElement>('[data-lobby-player-uid]');
    const lobbyUidLabel = container.querySelector<HTMLElement>('[data-lobby-player-uid-label]');
    expect(lobbyUidEl?.textContent).toBe('4829-1034-7261');
    // UID uses bright cyan-blue (#7CE6FC, never green) and shares sm-mono + leading-none on same baseline as label
    expect(lobbyUidEl?.className).toContain('text-[#7CE6FC]');
    expect(lobbyUidEl?.className).not.toContain('text-[#36D97C]');
    expect(lobbyUidEl?.className).toContain('sm-mono');
    expect(lobbyUidEl?.className).toContain('leading-none');
    expect(lobbyUidLabel?.className).toContain('sm-mono');
    expect(lobbyUidLabel?.className).toContain('leading-none');

    // Identity bar controls share unified h-[28px] row height
    const lobbyUidPill = container.querySelector<HTMLElement>('[data-lobby-player-uid-pill]');
    expect(nickInput?.className).toContain('h-[28px]');
    expect(saveBtn?.className).toContain('h-[28px]');
    expect(lobbyUidPill?.className).toContain('h-[28px]');

    // Unified PageBreadcrumbBar renders exact mixed-case SimMaster eyebrow without uppercase or repeating 加入比赛 + clickable ← 返回
    const eyebrow = container.querySelector<HTMLElement>('[data-page-breadcrumb-eyebrow]');
    expect(eyebrow?.textContent?.trim()).toBe('SimMaster');
    expect(eyebrow?.className).not.toContain('uppercase');
    expect(eyebrow?.textContent).not.toContain('加入比赛');
    const backBtn = container.querySelector<HTMLButtonElement>('[data-lobby-back-btn]');
    expect(backBtn).not.toBeNull();
    expect(backBtn!.textContent).toContain('返回');
    useAppStore.getState().setScreen('lobby');
    click(backBtn);
    expect(useAppStore.getState().screen).toBe('menu');

    // Inline editable "我的昵称" when identity already exists -> saving calls renameIdentity & syncs store
    setInputValue(
      container.querySelector<HTMLInputElement>('[data-lobby-nickname-input]'),
      'LobbyPilotRenamed',
    );
    await clickAsync(container.querySelector('[data-lobby-nickname-save-btn]'));
    expect(renameIdentitySpy).toHaveBeenCalledWith('LobbyPilotRenamed');
    expect(useAppStore.getState().identity?.displayName).toBe('LobbyPilotRenamed');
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

  it('pre-fills OS username from connected SimMaster.Engine welcome snapshot and clears on disconnect', async () => {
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

describe('Join Match Room Row Cleanup & IdentityModal Polish (WT-39)', () => {
  it('shows only room name, lock, format, code and online count while allowing spectators over capacity', async () => {
    const lab = { ...LOCKED_ROOM, roomName: '实验平地训练房', format: 'LAB', memberCount: 1 };
    useAppStore.getState().setRooms([{ ...OPEN_ROOM, memberCount: 20 }, lab]);
    useAppStore.getState().enterMultiplayer();
    const container = await mount(<UnifiedMultiplayerLobby />);

    const pubRow = container.querySelector('[data-lobby-room-row="482916"]')!;
    expect(pubRow.textContent).toContain(OPEN_ROOM.roomName);
    expect(pubRow.textContent).toContain('7V7');
    expect(pubRow.textContent).toContain('#482916');
    expect(pubRow.querySelector('[data-lobby-member-count]')?.textContent).toBe('20 人在线');
    expect(pubRow.querySelector<HTMLButtonElement>('button')!.disabled).toBe(false);
    expect(pubRow.querySelector('[aria-label="需要密码"]')).toBeNull();

    const labRow = container.querySelector('[data-lobby-room-row="778899"]')!;
    expect(labRow.textContent).toContain('实验平地训练房');
    expect(labRow.textContent).toContain('平地');
    expect(labRow.textContent).toContain('#778899');
    expect(labRow.querySelector('[aria-label="需要密码"]')).not.toBeNull();
    expect(labRow.querySelector('[data-lobby-member-count]')?.textContent).toBe('1 人在线');
    for (const row of [pubRow, labRow]) {
      expect(row.textContent).not.toMatch(/直控|公网联机|Public Match|NAT|--|ms|\d+\s*\/\s*\d+/);
    }
  });

  it('shows the multiplayer identity requirement only until an Ed25519 identity is active', async () => {
    const identity = makeIdentity('Pilot');
    useAppStore.getState().setIdentity({ ...identity, algorithm: 'ECDSA-P256' });
    const view = await mount(<SystemIdentityTab onCopyText={async () => true} />);
    expect(view.querySelector('[role="status"]')?.textContent).toContain('联机需使用 Ed25519 身份');
    expect(view.querySelector('[data-system-identity-download-pem-btn]')).not.toBeNull();
    act(() => useAppStore.getState().setIdentity(identity));
    expect(view.querySelector('[role="status"]')).toBeNull();
  });

  it.each(['modal', 'settings'])('discards replaced backups and ignores late file reads after a paste in %s', async (which) => {
    const view = await mount(which === 'modal'
      ? <IdentityModal isOpen defaultTab="import" />
      : <SystemIdentityTab onCopyText={async () => true} />);
    const input = view.querySelector<HTMLInputElement>('input[type=file]')!;
    const text = view.querySelector<HTMLTextAreaElement>('[data-identity-import-text], [data-system-identity-import-text]')!;
    const name = view.querySelector<HTMLInputElement>('[data-identity-import-name-input], [data-system-identity-import-name]')!;
    const submit = view.querySelector<HTMLButtonElement>('[data-identity-import-btn], [data-system-identity-import-btn]')!;
    const selectFile = async (read: () => Promise<string>) => {
      Object.defineProperty(input, 'files', { configurable: true, value: [{ name: 'pilot.pem', text: read }] });
      await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    };

    await selectFile(async () => SAMPLE_PEM);
    expect(submit.disabled).toBe(false);
    await selectFile(async () => { throw new Error('read failed'); });
    expect(view.textContent).toContain('无法读取身份备份');
    expect(view.textContent).not.toContain('pilot.pem');
    expect(text.value.length).toBe(0);
    expect(name.value).toBe('');
    expect(submit.disabled).toBe(true);

    setInputValue(text, SAMPLE_PEM);
    let finishRead!: (value: string) => void;
    await selectFile(() => new Promise((resolve) => { finishRead = resolve; }));
    expect(text.value.length).toBe(0);
    expect(submit.disabled).toBe(true);
    setInputValue(text, SAMPLE_PEM.replace('PemPilot', '刚粘贴'));
    await act(async () => { finishRead(SAMPLE_PEM); });
    expect(name.value).toBe('刚粘贴');
    expect(submit.disabled).toBe(false);
    expect(view.textContent).not.toContain('pilot.pem');
  });

  it.each(['modal', 'settings'])('prefills and validates real backups via drop, file input, and paste in %s', async (which) => {
    const service = new IdentityService({ storage: localStorage, subtle: null });
    const original = await service.createIdentity('青蓝 3');
    await service.clearIdentityAsync();
    useAppStore.getState().registerCommands({ importIdentity: service.importIdentityPem.bind(service) });
    const modal = which === 'modal';
    const view = await mount(modal
      ? <IdentityModal isOpen defaultTab="import" />
      : <SystemIdentityTab onCopyText={async () => true} />);
    const zone = view.querySelector(modal ? '[data-pem-dropzone]' : '[data-system-pem-dropzone]')!;
    const name = view.querySelector<HTMLInputElement>(modal ? '[data-identity-import-name-input]' : '[data-system-identity-import-name]')!;
    const text = view.querySelector<HTMLTextAreaElement>(modal ? '[data-identity-import-text]' : '[data-system-identity-import-text]')!;
    const submit = view.querySelector(modal ? '[data-identity-import-btn]' : '[data-system-identity-import-btn]')!;
    const badUid = original.publicPlayerId === '0000-0000-0000' ? '1111-1111-1111' : '0000-0000-0000';
    const file = { name: 'pilot.pem', text: async () => original.identityCode };
    const input = zone.querySelector('input[type=file]')!;
    Object.defineProperty(input, 'files', { value: [file] });
    await act(async () => { input.dispatchEvent(new Event('change', { bubbles: true })); });
    expect(name.value).toBe(original.displayName);
    setInputValue(text, original.identityCode.replace(original.publicPlayerId, badUid));
    await clickAsync(submit);
    expect(view.textContent).toContain('UID 与私钥不匹配');
    expect(service.getIdentity()).toBeNull();
    setInputValue(text, original.identityCode.split('\n').slice(3).join('\n'));
    expect(name.value).toBe('');
    await clickAsync(submit);
    expect(view.textContent).toContain('备份标识');
    const drop = new Event('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [file] } });
    await act(async () => { zone.dispatchEvent(drop); });
    expect(name.value).toBe(original.displayName);
    setInputValue(name, modal ? '' : '新昵称');
    await clickAsync(submit);
    expect(service.getIdentity()?.publicPlayerId).toBe(original.publicPlayerId);
    expect(useAppStore.getState().identity?.displayName).toBe(modal ? original.displayName : '新昵称');
    expect(view.textContent).not.toContain(original.identityCode.split('\n')[4]);
    expect(view.textContent).not.toContain('UID 与私钥不匹配');
  });

  it('uses neutral placeholder without 华南虎, prefills the backup nickname on PEM import, and suppresses 身份已创建 toast on create', async () => {
    expect(BUILTIN_FALLBACK_ZH['web.identity.displayNamePlaceholder']).toBe('输入联机显示的昵称');
    expect(BUILTIN_FALLBACK_EN['web.identity.displayNamePlaceholder']).toBe('Enter your multiplayer nickname');
    expect(Object.values(BUILTIN_FALLBACK_ZH).join('\n')).not.toContain('华南虎');
    expect(Object.values(BUILTIN_FALLBACK_EN).join('\n')).not.toContain('Tiger-Infantry');

    const createIdentitySpy = vi.fn(async (name: string) => {
      const rec = makeIdentity(name);
      useAppStore.getState().setIdentity(rec);
      return rec;
    });
    const importIdentitySpy = vi.fn(async (_pem: string, nameOverride?: string) => {
      const rec = makeIdentity(nameOverride || 'Fallback');
      useAppStore.getState().setIdentity(rec);
      return rec;
    });
    useAppStore.getState().registerCommands({
      createIdentity: createIdentitySpy,
      importIdentity: importIdentitySpy,
    });

    // 1. Standalone create suppresses "身份已创建" toast
    useAppStore.getState().clearToasts();
    const container = await mount(<IdentityModal isOpen defaultTab="create" />);
    const createInput = container.querySelector<HTMLInputElement>('[data-identity-display-name-input]');
    expect(createInput?.placeholder).toBe('输入联机显示的昵称');
    setInputValue(createInput, 'CleanPilot');
    await clickAsync(container.querySelector('[data-identity-create-btn]'));
    expect(createIdentitySpy).toHaveBeenCalledWith('CleanPilot');
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.message.includes('身份已创建')),
    ).toBe(false);

    // Unmount and reset identity to test import with an optional override
    act(() => root!.unmount());
    root = null;
    hostEl!.remove();
    hostEl = null;
    useAppStore.getState().setIdentity(null);
    useAppStore.getState().clearToasts();

    // 2. Import pre-fills the header name and a blank override adopts it.
    const importContainer = await mount(<IdentityModal isOpen defaultTab="import" />);
    const importModalText = importContainer.textContent ?? '';
    expect(importModalText).not.toContain('必填');

    const importTextEl = importContainer.querySelector<HTMLTextAreaElement>('[data-identity-import-text]');
    const importNameEl = importContainer.querySelector<HTMLInputElement>('[data-identity-import-name-input]');
    expect(importNameEl?.placeholder).toBe('输入联机显示的昵称');
    expect(importNameEl?.required).toBe(false);

    setInputValue(importTextEl, SAMPLE_PEM);
    expect(importNameEl?.value).toBe('PemPilot');
    setInputValue(importNameEl, '   ');
    await clickAsync(importContainer.querySelector('[data-identity-import-btn]'));

    expect(importIdentitySpy).toHaveBeenCalledTimes(1);
    expect(importIdentitySpy).toHaveBeenCalledWith(SAMPLE_PEM, undefined);
  });
});
