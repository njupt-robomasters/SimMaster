// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOBBY_RULES,
  getDefaultLobbyRulesForMode,
  type ArenaId,
  type RoomDirectoryEntry,
  type RoomMemberView,
} from '@/contracts';
import { AudioManager } from '@/audio';
import { I18nProvider } from '@/i18n';
import { DEFAULT_AUDIO_CONFIG, useAppStore } from '@/store';
import { HudRoomPanel } from '@/ui/arena/HudRoomPanel';
import { AudioVolumeControls } from '@/ui/settings/AudioVolumeControls';
import { QuickSimPopover } from '@/ui/arena/QuickSimPopover';
import { MeshTopologyWindow } from '@/ui/arena/room/MeshTopologyWindow';
import { RoomFairnessSection } from '@/ui/arena/room/RoomFairnessSection';
import { buildRoomTopologyModel } from '@/ui/arena/room/meshTopologyAdapter';
import { MainMenuPanel } from '@/ui/panels/MainMenuPanel';
import { SoloSetupPanel } from '@/ui/panels/SoloSetupPanel';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement, language: 'zh-CN' | 'en-US' = 'zh-CN'): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(<I18nProvider language={language}>{node}</I18nProvider>);
  });
  return hostEl;
}

function click(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  });
}

const SAMPLE_ROOM: RoomDirectoryEntry = {
  roomId: 'room-wt23',
  roomCode: '882027',
  roomName: '战术训练房',
  hostName: 'HostAce',
  arenaId: 'rmuc2027_7v7',
  venueId: 'default_studio',
  format: '7V7',
  memberCount: 3,
  maxMembers: 14,
  hasPassword: false,
  allowDirectControl: true,
  source: 'webrtc-public',
  lastSeenMs: Date.now(),
};

const SAMPLE_MEMBERS: RoomMemberView[] = [
  {
    peerId: 'p-host',
    publicPlayerId: '1000-0000-0001',
    displayName: 'HostAce',
    role: 0,
    robotId: 3,
    profileId: 'wheel_leg',
    isReady: true,
    isOwner: true,
    isOriginalOwner: true,
    isActingHost: true,
    isAdmin: true,
    isOnline: true,
    isVerifiedIdentity: true,
    connectionPath: 'local-host',
    rttMs: 0,
    hasLocalEngine: true,
  },
  {
    peerId: 'p-admin',
    publicPlayerId: '1000-0000-0002',
    displayName: 'AdminTwo',
    role: 0,
    robotId: 4,
    profileId: 'wheel_leg',
    isReady: true,
    isOwner: false,
    isAdmin: true,
    isOnline: true,
    isVerifiedIdentity: true,
    connectionPath: 'lan-direct',
    rttMs: 12,
    hasLocalEngine: false,
  },
  {
    peerId: 'p-guest',
    publicPlayerId: '1000-0000-0003',
    displayName: 'GuestThree',
    role: 1,
    robotId: 0,
    profileId: 'wheel_leg',
    isReady: false,
    isOwner: false,
    isAdmin: false,
    isOnline: true,
    isVerifiedIdentity: true,
    connectionPath: 'ipv6-direct',
    rttMs: 24,
    hasLocalEngine: false,
  },
];

beforeEach(() => {
  useAppStore.getState().resetStore();
  useAppStore.getState().setLanguage('zh-CN');
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
  useAppStore.getState().resetStore();
  vi.restoreAllMocks();
});

describe('WT-23: Audio Defaults & Slider Order (Aligned 1:1 with P-key & Official Client)', () => {
  it('sets default SFX 75% / BGM 35% in catalog + AudioManager and renders 音量 (top, 75%) above 背景音乐 (bottom, 35%)', () => {
    expect(DEFAULT_AUDIO_CONFIG).toEqual({
      enabled: true,
      sfxVolume: 0.75,
      bgmVolume: 0.35,
    });

    const freshAudio = new AudioManager({ storageKey: 'wt23.test.audio.defaults' });
    expect(freshAudio.getState().sfxVolume).toBeCloseTo(0.75, 5);
    expect(freshAudio.getState().bgmVolume).toBeCloseTo(0.35, 5);

    const container = mount(<AudioVolumeControls />);
    const sliders = Array.from(
      container.querySelectorAll<HTMLInputElement>('[data-tactical-number-slider] input[type="range"]'),
    );
    expect(sliders).toHaveLength(2);
    expect(sliders[0].getAttribute('aria-label')).toBe('音效音量');
    expect(sliders[0].value).toBe('75');
    expect(sliders[1].getAttribute('aria-label')).toBe('背景音乐音量');
    expect(sliders[1].value).toBe('35');

  });
});

describe('WT-23: Offline vs Online Fairness Defaults, 控制规则 Title & Exact 5-Row Order', () => {
  const allArenas: ArenaId[] = ['rmuc2027_7v7', 'rmul2027_3v3', 'rmul2027_1v1', 'lab_flat'];

  it('enforces exact Offline (Solo) vs Online (Multiplayer) defaults across 7V7 / 3V3 / 1V1 / flat', () => {
    expect(DEFAULT_LOBBY_RULES).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', false));

    for (const arenaId of allArenas) {
      const solo = getDefaultLobbyRulesForMode(arenaId, false);
      expect(solo).toEqual({
        allowDirectControl: true,
        allowManualSentryControl: true,
        followHostRobotParams: false,
        allowRobotUpright: true,
        allowReturnToSpawn: true,
        minimapVisibility: 2,
        allowOverheadHealthBars: true,
        showEnemyInfo: true,
        allowExtraCameras: true,
        allowDebugMode: false,
      });

      const mp = getDefaultLobbyRulesForMode(arenaId, true);
      expect(mp).toEqual({
        allowDirectControl: true,
        allowManualSentryControl: false,
        followHostRobotParams: false,
        allowRobotUpright: false,
        allowReturnToSpawn: false,
        minimapVisibility: arenaId === 'rmuc2027_7v7' ? 1 : 0,
        allowOverheadHealthBars: false,
        showEnemyInfo: false,
        allowExtraCameras: false,
        allowDebugMode: false,
      });
    }
  });

  it('applies defaults cleanly when toggling Solo <-> Multiplayer and switching arenas in SoloSetupPanel', () => {
    const container = mount(<SoloSetupPanel />);

    // Initial Solo 7V7
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', false));

    // Switch to 开放联机 (7V7) -> minimapVisibility = 1, followHost = false, manualSentry/upright/spawn = false
    const openMatchTab = Array.from(container.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '开放联机',
    ) ?? null;
    click(openMatchTab);
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', true));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(1);

    // Switch arena to 3V3 / 1V1 / 实验平地 in Multiplayer -> minimapVisibility = 0 for all three
    const clickArena = (label: string) => {
      const btn = Array.from(container.querySelectorAll('button')).find((b) => b.textContent?.includes(label)) ?? null;
      click(btn);
    };
    clickArena('RMUL 2027 3V3 赛场');
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_3v3', true));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(0);

    clickArena('RMUL 2027 1V1 赛场');
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_1v1', true));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(0);

    clickArena('实验平地');
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('lab_flat', true));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(0);

    // Switch back to 关闭联机 -> Solo defaults restored (minimapVisibility = 2, followHost = false)
    const soloTab = Array.from(container.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '关闭联机',
    ) ?? null;
    click(soloTab);
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('lab_flat', false));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(2);
    expect(useAppStore.getState().lobbyRules.followHostRobotParams).toBe(false);
  });

  it('renders 控制规则 heading and exact 5-row order in BOTH SoloSetupPanel and RoomFairnessSection', () => {
    const expectedOrder = [
      '允许游戏直控',
      '哨兵手动控制',
      '允许一键扶正',
      '允许一键回出生点',
      '机器人参数跟随房主和管理员',
    ];

    // 1. SoloSetupPanel
    const soloEl = mount(<SoloSetupPanel />);
    const soloBox = soloEl.querySelector('[data-fairness-container]')!;
    expect(soloBox.textContent).toContain('控制规则');
    expect(soloBox.textContent).not.toContain('对战与控制规则');
    const soloText = soloBox.textContent ?? '';
    const soloIndices = expectedOrder.map((label) => soloText.indexOf(label));
    expect(soloIndices.every((i) => i >= 0)).toBe(true);
    for (let i = 1; i < soloIndices.length; i += 1) {
      expect(soloIndices[i]).toBeGreaterThan(soloIndices[i - 1]);
    }

    act(() => root!.unmount());
    hostEl!.remove();
    root = null;
    hostEl = null;

    // 2. RoomFairnessSection
    const roomEl = mount(
      <RoomFairnessSection
        arenaId="rmuc2027_7v7"
        rules={getDefaultLobbyRulesForMode('rmuc2027_7v7', true)}
        canManageRoom
        onArenaChange={() => {}}
        onRulePatch={() => {}}
      />,
    );
    const roomText = roomEl.textContent ?? '';
    expect(roomText).toContain('控制规则');
    expect(roomText).not.toContain('对战与控制规则');
    const roomIndices = expectedOrder.map((label) => roomText.indexOf(label));
    expect(roomIndices.every((i) => i >= 0)).toBe(true);
    for (let i = 1; i < roomIndices.length; i += 1) {
      expect(roomIndices[i]).toBeGreaterThan(roomIndices[i - 1]);
    }
  });
});

describe('WT-23: Zero 「开房」 Copy, Pinned Top-Left Room Code, Non-Yellow Host Badge & Self/Host Kick Guard', () => {
  it('uses 创建房间 / 创建房间并加入 and zero 开房 in MainMenuPanel and SoloSetupPanel', () => {
    const menuEl = mount(<MainMenuPanel />);
    expect(menuEl.textContent).toContain('选择赛场 · 单机或创建房间');
    expect(menuEl.textContent).not.toContain('开房');

    act(() => root!.unmount());
    hostEl!.remove();
    root = null;
    hostEl = null;

    const soloEl = mount(<SoloSetupPanel />);
    const openMatchTab = Array.from(soloEl.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '开放联机',
    ) ?? null;
    click(openMatchTab);
    expect(soloEl.textContent).toContain('创建房间并加入');
    expect(soloEl.textContent).not.toContain('开房');
  });

  it('pins the room code, uses the same warm orange for both host badges and shows only permitted member actions', async () => {
    const kickSpy = vi.fn();
    const setAdminSpy = vi.fn();
    const toggleAdminPropSpy = vi.fn();

    useAppStore.getState().setIdentity({
      version: 1,
      algorithm: 'Ed25519',
      publicPlayerId: '1000-0000-0001',
      displayName: 'HostAce',
      publicKeyB64: 'pub',
      privateKeyB64: 'priv',
      identityCode: 'pem',
      createdAtIso: '2026-12-26T00:00:00.000Z',
    });
    useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
    useAppStore.getState().setRoomMembers(SAMPLE_MEMBERS);
    useAppStore.getState().registerCommands({
      kickMember: kickSpy,
      setMemberAdmin: setAdminSpy,
    });

    mount(<HudRoomPanel inline defaultExpanded defaultTab="members" onToggleAdmin={toggleAdminPropSpy} />);

    // 1. Top-left capsule keeps #882027 permanently pinned & copyable even while expanded; no duplicate inside popover
    const capsuleCode = document.body.querySelector<HTMLButtonElement>('[data-capsule-room-code]');
    expect(capsuleCode).not.toBeNull();
    expect(capsuleCode!.textContent?.trim()).toBe('#882027');
    const popover = document.body.querySelector('[data-room-popover]')!;
    expect(popover.querySelector('[data-room-code-bar]')).toBeNull();
    expect(popover.textContent).not.toContain('882027');

    const capsuleRoleBadge = document.body.querySelector<HTMLElement>('[data-capsule-role-badge]')!;
    expect(capsuleRoleBadge.textContent?.trim()).toBe('房主');
    expect(capsuleRoleBadge.style.color).toBe('rgb(224, 159, 90)');

    const ownerBadge = popover.querySelector<HTMLElement>('[data-member-owner-badge="p-host"]')!;
    expect(ownerBadge.textContent).toContain('房主');
    expect(ownerBadge.style.color).toBe(capsuleRoleBadge.style.color);

    const selfRow = popover.querySelector<HTMLElement>('[data-member-row="p-host"]')!;
    expect(selfRow.querySelector('button')).toBeNull();
    for (const { peerId } of SAMPLE_MEMBERS) {
      const nat = popover.querySelector(`[data-member-nat="${peerId}"]`)!;
      const link = popover.querySelector(`[data-member-link-badge="${peerId}"]`)!;
      expect(nat.nextElementSibling).toBe(link);
    }
    click(selfRow);
    expect(kickSpy).not.toHaveBeenCalled();
    expect(setAdminSpy).not.toHaveBeenCalled();
    expect(toggleAdminPropSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().roomMembers).toHaveLength(3);

    const guestAdminBtn = popover.querySelector<HTMLButtonElement>('[data-member-admin-btn="p-guest"]')!;
    expect(guestAdminBtn.disabled).toBe(false);
    const guestKickBtn = popover.querySelector<HTMLButtonElement>('[data-member-kick-btn="p-guest"]');
    expect(guestKickBtn).not.toBeNull();
    expect(guestKickBtn!.disabled).toBe(false);

    // 4. Toggling multiplayer OFF in HudRoomPanel restores Solo defaults cleanly
    click(popover.querySelector('[data-room-tab="settings"]'));
    useAppStore.getState().setLobbyRules(getDefaultLobbyRulesForMode('rmuc2027_7v7', true));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(1);
    const mpSwitch = popover.querySelector<HTMLButtonElement>('[data-enable-multiplayer-row] button[role="switch"]');
    click(mpSwitch);
    await act(async () => {
      popover.querySelector('[data-confirm-solo-btn]')!.dispatchEvent(
        new MouseEvent('click', { bubbles: true, cancelable: true }),
      );
      await Promise.resolve();
    });
    expect(useAppStore.getState().currentRoom).toBeNull();
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', false));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(2);
    expect(useAppStore.getState().lobbyRules.followHostRobotParams).toBe(false);
  });

  it.each([false, true])('preserves team colors and separates authority from the local ring (acting %s)', acting => {
    const model = buildRoomTopologyModel({
      members: [
        { ...SAMPLE_MEMBERS[0], isOriginalOwner: !acting, robotId: acting ? 103 : 3 },
        SAMPLE_MEMBERS[1], SAMPLE_MEMBERS[2],
        { ...SAMPLE_MEMBERS[1], peerId: 'p-player', isAdmin: false, robotId: 104 },
      ],
      selfPeerId: 'p-guest',
    });
    mount(<MeshTopologyWindow open model={model} selectedPeerId={null} hoveredPeerId={null}
      onSelectPeer={() => {}} onHoverPeer={() => {}} onClose={() => {}} />);
    const node = (id: string) => document.body.querySelector('[data-topology-node="p-' + id + '"]')!;
    const ring = (id: string) => node(id).querySelector('circle[r="21"]')?.getAttribute('stroke');
    expect(ring('host')).toBe(acting ? '#00B4D8' : '#E63946');
    expect(ring('admin')).toBe('#E63946');
    expect(ring('guest')).toBe('#7A92AD');
    expect(ring('player')).toBe('#00B4D8');
    expect(node('guest').querySelector('circle[r="25"]')?.getAttribute('stroke')).toBe('#7A92AD');
    expect(node('host').querySelector('.lucide-crown')).toBeTruthy();
    expect(node('host').querySelector('[data-topology-authority]')?.textContent).toBe(acting ? '代' : '');
    expect(node('admin').querySelector('.lucide-shield')).toBeTruthy();
    expect(node('player').querySelector('text[y="11"]')?.getAttribute('fill')).toBe('#ABC0D4');
  });
});

describe('WT-23: Ballistic Spread Label (10m - 小装甲板) & Unified 弹速极差', () => {
  it('formats 弹道散布 as 10m - 小装甲板 (and 无散布 at 0) in BOTH Direct Control and MCU modes', () => {
    // Direct Control mode
    const directEl = mount(<QuickSimPopover onClose={() => {}} controlSourceOverride="direct" />);
    const directDispInput = directEl.querySelector<HTMLInputElement>('input[aria-label="弹道散布 数值"]');
    expect(directDispInput).not.toBeNull();
    expect(directDispInput!.value).toBe('10m - 小装甲板');
    expect(directEl.textContent).toContain('弹速极差');
    expect(directEl.textContent).not.toContain('弹速波动');

    // Setting dispersion slider to 0 renders 无散布
    const directDispRange = directEl.querySelector<HTMLInputElement>('input[type="range"][aria-label="弹道散布"]')!;
    act(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
      setter?.call(directDispRange, '0');
      directDispRange.dispatchEvent(new Event('input', { bubbles: true }));
      directDispRange.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(directDispInput!.value).toBe('无散布');

    // Reset launcher defaults -> restores 10m - 小装甲板
    const launcherResetBtn = directEl.querySelector('[data-sim-card="launcher"] button');
    click(launcherResetBtn);
    expect(directDispInput!.value).toBe('10m - 小装甲板');

    act(() => root!.unmount());
    hostEl!.remove();
    root = null;
    hostEl = null;

    // MCU simulation mode
    const mcuEl = mount(
      <QuickSimPopover
        onClose={() => {}}
        controlSourceOverride="mcu"
        capabilitiesOverride={{ availableMcuBackends: ['renode'], canUseOpenOcd: true }}
      />,
    );
    const mcuDispInput = mcuEl.querySelector<HTMLInputElement>('input[aria-label="弹道散布 数值"]');
    expect(mcuDispInput).not.toBeNull();
    expect(mcuDispInput!.value).toBe('10m - 小装甲板');
    expect(mcuEl.textContent).toContain('弹速极差');
  });
});
