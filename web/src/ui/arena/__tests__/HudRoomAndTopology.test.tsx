// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { bindMultiplayerStoreSync, type StartSoloCommandParams } from '@/app/runtime/RuntimeCommandRegistrar';
import type { LobbyRules, RoomDirectoryEntry, RoomMemberView } from '@/contracts';
import { DEFAULT_BLUE_FORMATION, DEFAULT_RED_FORMATION } from '@/contracts';
import { IdentityService } from '@/identity/IdentityService';
import { LocalEngineClient, UnifiedMultiplayerManager } from '@/net';
import type { BroadcastChannelConstructorLike, BroadcastChannelLike } from '@/net/BroadcastChannelRoomTransport';
import { WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import {
  HudRoomPanel,
  buildRoomTopologyModel,
  deriveHostMigrationStatus,
  formatMemberDisplayUid,
  formatMeshStatusOneLine,
  getDefaultLobbyRulesForMode,
  partitionAndSortRoomMembers,
  selectRemovableRegularMemberPeerIds,
  selectRemovableRegularSpectatorPeerIds,
  selectRevocableAdminPeerIds,
  sortRoomMembers,
} from '../HudRoomPanel';
import { copyRoomText } from '../room/roomClipboard';
import { computeEdgeLabelPositions, computeTopologyLayout, type MeshEdgeHint } from '../room/meshTopologyAdapter';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const SAMPLE_ROOM: RoomDirectoryEntry = {
  roomId: 'room-topo-1',
  roomCode: '654321',
  roomName: '华南组网测试房',
  hostName: 'HostRed3',
  arenaId: 'rmuc2027_7v7',
  venueId: 'default_studio',
  format: '7V7',
  memberCount: 3,
  maxMembers: 14,
  hasPassword: false,
  allowDirectControl: true,
  source: 'webrtc-public',
  lastSeenMs: 1_700_000_000_000,
};

function makeMembers(): RoomMemberView[] {
  return [
    {
      peerId: 'p-self', publicPlayerId: '1000-0000-0001', displayName: 'HostRed3',
      role: 0, robotId: 3, profileId: 'wheel_leg', isReady: true,
      isOwner: true, isAdmin: true, isOnline: true, isVerifiedIdentity: true,
      connectionPath: 'local-host', rttMs: 0, hasLocalEngine: true,
    },
    {
      peerId: 'p-relay', publicPlayerId: '1000-0000-0002', displayName: 'BridgeRed4',
      role: 0, robotId: 4, profileId: 'wheel_leg', isReady: true,
      isOwner: false, isAdmin: false, isOnline: true, isVerifiedIdentity: true,
      connectionPath: 'lan-direct', rttMs: 12, hasLocalEngine: true,
    },
    {
      peerId: 'p-remote', publicPlayerId: '1000-0000-0003', displayName: 'RemoteBlue7',
      role: 0, robotId: 107, profileId: 'tunnel_sentry', isReady: true,
      isOwner: false, isAdmin: false, isOnline: true, isVerifiedIdentity: true,
      connectionPath: 'ipv6-direct', rttMs: 35, hasLocalEngine: false,
    },
  ];
}

const MULTI_HOP_LINKS: MeshEdgeHint[] = [
  { fromId: 'p-self', toId: 'p-relay', rttMs: 12, transport: 'lan' },
  { fromId: 'p-relay', toId: 'p-remote', rttMs: 23, transport: 'ipv6' },
];

let mountHost: HTMLDivElement | null = null;
let root: Root | null = null;

function mountElement(node: React.ReactElement): HTMLDivElement {
  mountHost = document.createElement('div');
  mountHost.className = 'z-20';
  document.body.appendChild(mountHost);
  root = createRoot(mountHost);
  act(() => { root!.render(node); });
  return mountHost;
}

function clickEl(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => { el!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true })); });
}

function changeSelect(el: HTMLSelectElement | null, value: string): void {
  expect(el).not.toBeNull();
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
    setter?.call(el, value);
    el!.dispatchEvent(new Event('change', { bubbles: true, cancelable: true }));
  });
}

beforeEach(() => {
  useAppStore.getState().resetStore();
  document.body.innerHTML = '';
});

afterEach(() => {
  if (root) {
    act(() => { root!.unmount(); });
    root = null;
  }
  mountHost?.remove();
  mountHost = null;
});

describe('HudRoomPanel — Portal Elevation, Native Fairness & Admin Association List', () => {
  it.each([
    ['zh-CN', '单机 · 观赛', '参赛 0 / 观赛 1', '共 1 人（参赛 0 / 观赛 1）', '参赛 2 / 观赛 1'],
    ['en-US', 'Solo · Watching', 'Playing 0 / Watching 1', '1 total · Playing 0 / Watching 1', 'Playing 2 / Watching 1'],
  ] as const)('keeps %s capsule counts and the accessible name in sync outside the popover', (language, title, solo, total, room) => {
    const st = useAppStore.getState();
    st.setSelectedTeam('spectator');
    const locale = vi.spyOn(navigator, 'language', 'get').mockReturnValue(language);
    onTestFinished(() => locale.mockRestore());
    const host = mountElement(<HudRoomPanel inline />);
    const capsule = host.querySelector<HTMLElement>('[data-room-capsule-trigger]')!;
    expect(capsule.textContent).toContain(title);
    expect(capsule.textContent).toContain(solo);
    expect(capsule.getAttribute('aria-label')).toBe(`${title} · ${total}`);
    const [owner, player, spectator] = makeMembers();
    act(() => {
      st.setCurrentRoom(SAMPLE_ROOM);
      st.setRoomMembers([owner, player, { ...spectator, role: 1, robotId: 0 }]);
    });
    clickEl(capsule);
    expect(capsule.getAttribute('aria-expanded')).toBe('true');
    expect(capsule.textContent).toContain(room);
    expect(capsule.getAttribute('aria-label')).toContain(room);
    expect(capsule.getAttribute('aria-label')).toContain('#654321');
    expect(document.querySelector('[data-room-popover]')?.textContent).toContain('观众');
  });

  it('anchors an open member popover below the trigger after the new HUD scale is applied', () => {
    vi.stubGlobal('innerWidth', 960);
    vi.stubGlobal('innerHeight', 1080);
    onTestFinished(() => { vi.unstubAllGlobals(); });
    const host = mountElement(<HudRoomPanel />);
    const panel = host.querySelector<HTMLElement>('[data-hud-room-panel]')!;
    // jsdom has no CSS layout. Report the bounds for the transform React has committed.
    vi.spyOn(panel, 'getBoundingClientRect').mockImplementation(() => {
      const scale = Number(panel.style.transform.slice(6, -1));
      return new DOMRect(12, 8, 172 * scale, 40 * scale);
    });
    clickEl(host.querySelector('[data-room-capsule-trigger]'));
    const popover = document.querySelector<HTMLElement>('[data-room-popover]')!;
    expect(popover.style.top).toBe('34px');
    vi.stubGlobal('innerWidth', 1440);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(popover.style.top).toBe('44px');
    vi.stubGlobal('innerWidth', 960);
    act(() => { window.dispatchEvent(new Event('resize')); });
    expect(popover.style.top).toBe('34px');
  });

  it('keeps the connected capsule blue and green through a temporary host election', () => {
    const st = useAppStore.getState();
    const [owner, self, remote] = makeMembers();
    st.setIdentity({
      version: 1, algorithm: 'Ed25519', publicPlayerId: self.publicPlayerId, displayName: self.displayName,
      publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
    });
    st.setCurrentRoom(SAMPLE_ROOM);
    st.setRoomMembers([owner, self, remote]);
    const host = mountElement(<HudRoomPanel inline defaultExpanded />);
    const capsule = host.querySelector<HTMLElement>('[data-room-capsule-trigger]')!;
    const role = () => capsule.querySelector<HTMLElement>('[data-capsule-role-badge]')!;
    expect(role().style.color).toBe('rgb(158, 181, 206)');
    act(() => st.setRoomMembers([owner, { ...self, isAdmin: true }, remote]));
    expect(role().textContent).toBe('管理员');
    expect(role().style.color).toBe('rgb(224, 159, 90)');
    act(() => st.setRoomMembers([
      { ...owner, isOnline: false, isOriginalOwner: true, isOwner: false },
      { ...self, isAdmin: true, isOwner: true, isActingHost: true, isOriginalOwner: false }, remote,
    ]));
    expect(role().textContent).toBe('代理房主');
    expect(role().style.borderColor).toContain('224, 159, 90');
    expect(role().style.backgroundColor).toContain('224, 159, 90');
    expect(role().style.color).toBe('rgb(224, 159, 90)');
    expect(capsule.style.borderColor).toBe('rgb(0, 212, 255)');
    expect(capsule.querySelector('span')?.style.backgroundColor).toBe('rgb(54, 217, 124)');
    expect(document.querySelector('[data-member-row="p-relay"]')?.textContent).toContain('代理房主');
    expect(document.querySelector('[data-member-row="p-relay"] button')).toBeNull();
    clickEl(document.querySelector('[data-toggle-topology-btn]'));
    const acting = document.querySelector('[data-topology-node="p-relay"]')!;
    expect(acting.querySelector('circle[r="21"]')?.getAttribute('stroke')).toBe('#E63946');
    expect(acting.querySelector('[data-topology-authority]')?.textContent).toBe('代');
    expect(acting.querySelector('.lucide-crown')).toBeTruthy();
  });

  it('portals dropdown to document.body at z-[45] above HUD and below blocking modals, removing legacy solo toy / LAN split copy', () => {
    const host = mountElement(<HudRoomPanel inline />);
    clickEl(host.querySelector('[data-room-capsule-trigger]'));

    const popover = document.body.querySelector('[data-room-popover]') as HTMLElement | null;
    expect(popover).not.toBeNull();
    expect(popover!.parentElement).toBe(document.body);
    expect(popover!.className).toContain('z-[45]');
    expect(popover!.style.maxHeight).toBe('calc(100vh - 92px)');

    const text = popover!.textContent ?? '';
    expect(text).toContain('我的昵称');
    expect(text).not.toContain('显示名称');
    expect(text).not.toContain('(我)');
    expect(text).not.toContain('切换战车与席位');
    expect(text).not.toContain('局域网扫码加入');
    expect(text).not.toContain('Three.js');
    expect(text).not.toContain('IndexedDB');
    expect(text).not.toContain('simmaster://');

    // Member row is single-row with green 本机 pill and NO redundant (我) suffix
    const localRow = popover!.querySelector('[data-member-row="local-self"]')!;
    expect(localRow.className).toContain('flex-nowrap');
    expect(localRow.querySelector('[data-member-name="local-self"]')?.textContent).toBe('本地操作手');
    const localBadge = localRow.querySelector('[data-member-local-badge="local-self"]')!;
    expect(localBadge.textContent?.trim()).toBe('本机');
    expect(localBadge.className).toContain('#2ECC71');
  });

  it('keeps only settings accessible when the local competition screen is blocked', () => {
    const host = mountElement(<HudRoomPanel inline defaultExpanded />);
    expect(document.querySelector('[data-member-row]')).not.toBeNull();
    act(() => { root!.render(<HudRoomPanel inline settingsOnly />); });
    expect(document.querySelector('[data-room-tab="members"], [data-room-tab="formation"], [data-member-row], [data-mesh-topology-window]')).toBeNull();
    const trigger = host.querySelector('[data-room-capsule-trigger]')!;
    expect(trigger.textContent).not.toMatch(/参赛|观赛|Playing|Watching/);
    expect(document.querySelector('[data-room-popover]')!.textContent).toContain('小地图可见性');
    clickEl(trigger);
    expect(document.querySelector('[data-room-popover]')).toBeNull();
    clickEl(trigger);
    expect(document.querySelector('[data-room-tab="settings"]')).not.toBeNull();
    act(() => { root!.render(<HudRoomPanel inline />); });
    expect(document.querySelector('[data-room-tab="members"]')).not.toBeNull();
    expect(document.querySelector('[data-room-tab="settings"]')!.getAttribute('data-tab-active')).toBe('true');
  });

  it('syncs all native fairness controls live for solo owner and enforces strict read-only gating for regular multiplayer peers', () => {
    const ruleSpy = vi.fn<(rules: LobbyRules) => void>();
    useAppStore.getState().registerCommands({ updateLobbyRules: ruleSpy });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const text = popover.textContent ?? '';

    for (const label of [
      '控制规则', '允许游戏直控', '哨兵手动控制', '机器人参数跟随房主和管理员', '允许一键扶正',
      '小地图可见性', '关闭', '仅己方',
      '全部可见', '允许额外视角', '显示敌方信息', '头顶血条',
    ]) {
      expect(text).toContain(label);
    }
    expect(text).not.toContain('允许调试模式');
    expect(text).not.toContain('关闭后仅连接本地单片机引擎可参战');
    expect(text).not.toContain('同步底盘功率、弹速与散热参数');

    const fairnessSection = popover.querySelector('[data-room-fairness-section]')!;
    const switches = Array.from(fairnessSection.querySelectorAll('button[role="switch"]'));
    expect(switches).toHaveLength(7);
    const enemyInfoSwitch = switches[5];
    const prevEnemyInfo = useAppStore.getState().lobbyRules.showEnemyInfo;
    clickEl(enemyInfoSwitch);
    expect(useAppStore.getState().lobbyRules.showEnemyInfo).toBe(!prevEnemyInfo);
    expect(ruleSpy).toHaveBeenCalledWith(expect.objectContaining({ showEnemyInfo: !prevEnemyInfo }));

    const allMapTab = Array.from(popover.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '全部可见'
    )!;
    clickEl(allMapTab);
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(2);
    expect(ruleSpy).toHaveBeenLastCalledWith(expect.objectContaining({ minimapVisibility: 2 }));

    // Switch store into multiplayer as non-host regular peer -> read-only banner + disabled switches
    ruleSpy.mockClear();
    act(() => {
      useAppStore.getState().setIdentity({
        version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0003', displayName: 'RemoteBlue7',
        publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
      });
      useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
      useAppStore.getState().setRoomMembers(makeMembers());
    });

    expect(document.body.querySelector('[data-fairness-readonly-banner]')).not.toBeNull();
    const guestSwitches = Array.from(popover.querySelectorAll('button[role="switch"]')) as HTMLButtonElement[];
    expect(guestSwitches.every((sw) => sw.disabled)).toBe(true);
    clickEl(guestSwitches[0]);
    expect(ruleSpy).not.toHaveBeenCalled();
  });

  it('deduplicates cyan Room Code, removes 分享码/已通过身份验证/房主与管理员 chrome, uses 参赛/观众 sections, and executes member actions', () => {
    const toggleAdminSpy = vi.fn();
    const transferHostSpy = vi.fn();
    const transferCommand = vi.fn(() => true);
    const kickSpy = vi.fn();
    const setAdminCmdSpy = vi.fn();

    useAppStore.getState().setIdentity({
      version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0001', displayName: 'HostRed3',
      publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
    });
    useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
    useAppStore.getState().setRoomMembers(makeMembers());
    useAppStore.getState().registerCommands({ kickMember: kickSpy, setMemberAdmin: setAdminCmdSpy, transferHost: transferCommand });

    mountElement(
      <HudRoomPanel inline defaultExpanded defaultTab="members" meshLinks={MULTI_HOP_LINKS}
        onToggleAdmin={toggleAdminSpy} onTransferHost={transferHostSpy} />
    );

    const popover = document.body.querySelector('[data-room-popover]')!;
    const countCodeOccurrences = (text: string, code: string) => text.split(code).length - 1;

    // 1. Room code is permanently pinned & copyable on the top-left capsule even while expanded,
    // with ZERO duplicate code bar inside the popover (zero 分享码 & zero 已通过身份验证).
    expect(countCodeOccurrences(popover.textContent ?? '', '654321')).toBe(0);
    expect(popover.querySelector('[data-room-code-bar]')).toBeNull();
    const capsuleCodeBtn = document.body.querySelector('[data-capsule-room-code]')!;
    expect(capsuleCodeBtn).not.toBeNull();
    expect(capsuleCodeBtn.textContent?.trim()).toBe('#654321');
    expect(capsuleCodeBtn.className).toContain('#7CE6FC');
    expect(popover.textContent).not.toContain('分享码');
    expect(popover.textContent).not.toContain('已通过身份验证');
    expect(popover.querySelector('[title="已通过身份验证"]')).toBeNull();

    // Switching to 房间设置 keeps room code strictly on the top-left capsule (zero popover duplication)
    clickEl(popover.querySelector('[data-room-tab="settings"]'));
    expect(countCodeOccurrences(popover.textContent ?? '', '654321')).toBe(0);
    expect(document.body.querySelector('[data-capsule-room-code]')?.textContent?.trim()).toBe('#654321');
    expect(popover.textContent).not.toContain('分享码');
    clickEl(popover.querySelector('[data-room-tab="members"]'));

    // 2. Redundant 房主与管理员 / 房主与普通成员 headers are removed; clean 参赛 section is rendered
    expect(popover.querySelector('[data-admin-association-list]')).toBeNull();
    expect(popover.textContent).not.toContain('房主与管理员');
    expect(popover.textContent).not.toContain('房主与普通成员');
    expect(popover.querySelector('[data-member-group-header="players"]')?.textContent).toContain('参赛');

    // 3. Single-line 组网拓扑 status card (no second-line 节点 clutter, concise 拓扑图 button)
    const meshCard = popover.querySelector('[data-mesh-status-card]')!;
    expect(meshCard.textContent).not.toContain('节点');
    expect(meshCard.querySelector('[data-mesh-status-line]')?.textContent).toBe('1 直连 · 1 中转 · 均 24ms');
    expect(meshCard.querySelector('[data-toggle-topology-btn]')?.textContent?.trim()).toBe('拓扑图');

    // Promote BridgeRed4 directly from unified member row -> receives 管理员 badge
    const relayRow = popover.querySelector('[data-member-row="p-relay"]')!;
    const promoteBtn = Array.from(relayRow.querySelectorAll('button')).find((b) => b.textContent?.trim() === '设为管理员')!;
    clickEl(promoteBtn);
    expect(toggleAdminSpy).toHaveBeenCalledWith('p-relay', true);
    expect(setAdminCmdSpy).toHaveBeenCalledWith('p-relay', true);
    expect(popover.querySelector('[data-member-row="p-relay"]')?.textContent).toContain('管理员');

    // Revoke BridgeRed4 directly from unified member row
    const revokeBtn = Array.from(popover.querySelector('[data-member-row="p-relay"]')!.querySelectorAll('button')).find((b) => b.textContent?.trim() === '撤销管理员')!;
    clickEl(revokeBtn);
    expect(toggleAdminSpy).toHaveBeenCalledWith('p-relay', false);
    expect(setAdminCmdSpy).toHaveBeenCalledWith('p-relay', false);

    // Kick RemoteBlue7
    clickEl(popover.querySelector('[data-member-row="p-remote"] button[title="移出房间"]'));
    expect(kickSpy).toHaveBeenCalledWith('p-remote');
    expect(popover.querySelector('[data-member-row="p-remote"]')).toBeNull();

    // Only the confirmed authority snapshot may change the owner and emit success.
    const beforeTransfer = useAppStore.getState();
    clickEl(popover.querySelector('[data-member-row="p-relay"] button[title="移交房主"]'));
    expect(transferHostSpy).toHaveBeenCalledWith('p-relay');
    expect(transferCommand).toHaveBeenCalledWith('p-relay');
    expect(useAppStore.getState().currentRoom).toBe(beforeTransfer.currentRoom);
    expect(useAppStore.getState().roomMembers).toBe(beforeTransfer.roomMembers);
    expect(useAppStore.getState().toastNotifications).toBe(beforeTransfer.toastNotifications);
  });

  it('sorts members strictly Red->Blue by robotId (Host/Admin stay in robot slots) then Spectators (Host -> Admin -> Regular)', () => {
    const mk = (overrides: Partial<RoomMemberView> & Pick<RoomMemberView, 'peerId' | 'displayName'>): RoomMemberView => ({
      publicPlayerId: `1000-0000-${overrides.peerId.slice(-4).padStart(4, '0')}`,
      role: 0,
      robotId: 0,
      profileId: 'wheel_leg',
      isReady: true,
      isOwner: false,
      isAdmin: false,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'lan-direct',
      rttMs: 10,
      hasLocalEngine: false,
      ...overrides,
    });

    // Case 1: Host seated in Blue 7 & Admin seated in Red 4 -> MUST stay in their Red/Blue robot slots!
    const rosterSeatedHost: RoomMemberView[] = [
      mk({ peerId: 'spec-reg-b', displayName: 'SpecZeta', role: 1, robotId: 0 }),
      mk({ peerId: 'b-7-host', displayName: 'HostBlue7', role: 0, robotId: 107, isOwner: true, isAdmin: true }),
      mk({ peerId: 'b-1', displayName: 'BlueOne', role: 0, robotId: 101 }),
      mk({ peerId: 'spec-admin-b', displayName: 'AdminSpecB', role: 1, robotId: 0, isAdmin: true }),
      mk({ peerId: 'r-4-admin', displayName: 'AdminRed4', role: 0, robotId: 4, isAdmin: true }),
      mk({ peerId: 'spec-unassigned', displayName: 'SpecAlpha', role: 0, robotId: 0 }),
      mk({ peerId: 'r-1', displayName: 'RedOne', role: 0, robotId: 1 }),
      mk({ peerId: 'b-3', displayName: 'BlueThree', role: 0, robotId: 103 }),
      mk({ peerId: 'spec-admin-a', displayName: 'AdminSpecA', role: 1, robotId: 0, isAdmin: true }),
      mk({ peerId: 'r-7', displayName: 'RedSeven', role: 0, robotId: 7 }),
      mk({ peerId: 'r-3', displayName: 'RedThree', role: 0, robotId: 3 }),
      mk({ peerId: 'b-4', displayName: 'BlueFour', role: 0, robotId: 104 }),
    ];

    const sorted1 = sortRoomMembers(rosterSeatedHost);
    expect(sorted1.map((m) => m.peerId)).toEqual([
      'r-1', 'r-3', 'r-4-admin', 'r-7',
      'b-1', 'b-3', 'b-4', 'b-7-host',
      'spec-admin-a', 'spec-admin-b', 'spec-unassigned', 'spec-reg-b',
    ]);

    // Case 2: Host is a Spectator -> Host appears FIRST in the 观众 section (after all seated robots)
    const rosterHostSpectator: RoomMemberView[] = [
      mk({ peerId: 'spec-reg-1', displayName: 'ViewerA', role: 1, robotId: 0 }),
      mk({ peerId: 'b-3', displayName: 'BlueThree', role: 0, robotId: 103 }),
      mk({ peerId: 'spec-admin-1', displayName: 'AdminSpec', role: 1, robotId: 0, isAdmin: true }),
      mk({ peerId: 'r-3', displayName: 'RedThree', role: 0, robotId: 3 }),
      mk({ peerId: 'spec-host', displayName: 'HostViewer', role: 1, robotId: 0, isOwner: true, isAdmin: true }),
    ];
    const part = partitionAndSortRoomMembers(rosterHostSpectator);
    expect(part.players.map((m) => m.peerId)).toEqual(['r-3', 'b-3']);
    expect(part.spectators.map((m) => m.peerId)).toEqual(['spec-host', 'spec-admin-1', 'spec-reg-1']);

    // Verify rendered DOM sections (参赛 followed by 观众) match exact sorted order
    useAppStore.getState().setIdentity({
      version: 1, algorithm: 'Ed25519', publicPlayerId: part.spectators[0].publicPlayerId, displayName: 'HostViewer',
      publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
    });
    useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
    useAppStore.getState().setRoomMembers(rosterHostSpectator);

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="members" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const playerRows = Array.from(popover.querySelectorAll('[data-member-group="players"] [data-member-row]')).map((el) =>
      el.getAttribute('data-member-row'),
    );
    const specRows = Array.from(popover.querySelectorAll('[data-member-group="spectators"] [data-member-row]')).map((el) =>
      el.getAttribute('data-member-row'),
    );
    expect(playerRows).toEqual(['r-3', 'b-3']);
    expect(specRows).toEqual(['spec-host', 'spec-admin-1', 'spec-reg-1']);
    expect(popover.querySelector('[data-member-group-header="players"]')?.textContent).toContain('参赛');
    expect(popover.querySelector('[data-member-group-header="spectators"]')?.textContent).toContain('观众');
  });

  it('enforces Host/Admin protection invariants in batch selectors and bottom batch toolbar (撤销全部管理 | 移除普通观众 | 移除普通成员)', () => {
    const mk = (overrides: Partial<RoomMemberView> & Pick<RoomMemberView, 'peerId' | 'publicPlayerId' | 'displayName'>): RoomMemberView => ({
      role: 0,
      robotId: 0,
      profileId: 'wheel_leg',
      isReady: true,
      isOwner: false,
      isAdmin: false,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'lan-direct',
      rttMs: 12,
      hasLocalEngine: false,
      ...overrides,
    });

    const mixedRoster: RoomMemberView[] = [
      mk({ peerId: 'p-host-spec', publicPlayerId: '1000-0000-0001', displayName: 'HostSpec', role: 1, robotId: 0, isOwner: true, isAdmin: true }),
      mk({ peerId: 'p-admin-seated', publicPlayerId: '1000-0000-0002', displayName: 'AdminRed3', role: 0, robotId: 3, isAdmin: true }),
      mk({ peerId: 'p-admin-spec', publicPlayerId: '1000-0000-0003', displayName: 'AdminSpec', role: 1, robotId: 0, isAdmin: true }),
      mk({ peerId: 'p-reg-red', publicPlayerId: '1000-0000-0004', displayName: 'RegRed4', role: 0, robotId: 4 }),
      mk({ peerId: 'p-reg-blue', publicPlayerId: '1000-0000-0005', displayName: 'RegBlue7', role: 0, robotId: 107 }),
      mk({ peerId: 'p-reg-spec-1', publicPlayerId: '1000-0000-0006', displayName: 'RegSpecOne', role: 1, robotId: 0 }),
      mk({ peerId: 'p-reg-spec-2', publicPlayerId: '1000-0000-0007', displayName: 'RegSpecZeroSeat', role: 0, robotId: 0 }),
    ];

    // 1. Pure selector invariants: Host spectator & Admin spectators are NEVER selected for removal!
    expect(selectRevocableAdminPeerIds(mixedRoster, { selfPeerId: 'p-host-spec' })).toEqual([
      'p-admin-seated', 'p-admin-spec',
    ]);
    expect(selectRemovableRegularSpectatorPeerIds(mixedRoster, { selfPeerId: 'p-host-spec' })).toEqual([
      'p-reg-spec-1', 'p-reg-spec-2',
    ]);
    expect(selectRemovableRegularMemberPeerIds(mixedRoster, { selfPeerId: 'p-host-spec' })).toEqual([
      'p-reg-red', 'p-reg-blue', 'p-reg-spec-1', 'p-reg-spec-2',
    ]);

    // 2. Host toolbar: left-to-right severity order & native tech colors (#F4A261, #F07148, #E63946)
    const kickSpy = vi.fn();
    const setAdminSpy = vi.fn();
    useAppStore.getState().setIdentity({
      version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0001', displayName: 'HostSpec',
      publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
    });
    useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
    useAppStore.getState().setRoomMembers(mixedRoster);
    useAppStore.getState().registerCommands({ kickMember: kickSpy, setMemberAdmin: setAdminSpy });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="members" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const toolbar = popover.querySelector('[data-member-batch-toolbar]')!;
    expect(toolbar).not.toBeNull();
    const buttons = Array.from(toolbar.querySelectorAll('button'));
    expect(buttons.map((b) => b.getAttribute('data-batch-action'))).toEqual([
      'revoke-all-admins',
      'kick-regular-spectators',
      'kick-regular-members',
    ]);
    expect(buttons[0].textContent).toContain('撤销全部管理');
    expect(buttons[0].textContent).toContain('(2)');
    expect(buttons[0].className).toContain('#F4A261');
    expect(buttons[1].textContent).toContain('移除普通观众');
    expect(buttons[1].textContent).toContain('(2)');
    expect(buttons[1].className).toContain('#F07148');
    expect(buttons[2].textContent).toContain('移除普通成员');
    expect(buttons[2].textContent).toContain('(4)');
    expect(buttons[2].className).toContain('#E63946');

    // Click 移除普通观众 -> kicks ONLY p-reg-spec-1 & p-reg-spec-2; HostSpec & AdminSpec SURVIVE!
    clickEl(buttons[1]);
    expect(kickSpy.mock.calls.map((c) => c[0])).toEqual(['p-reg-spec-1', 'p-reg-spec-2']);
    expect(useAppStore.getState().roomMembers.some((m) => m.peerId === 'p-host-spec')).toBe(true);
    expect(useAppStore.getState().roomMembers.some((m) => m.peerId === 'p-admin-spec')).toBe(true);
    expect((popover.querySelector('[data-batch-action="kick-regular-spectators"]') as HTMLButtonElement).disabled).toBe(true);
    expect(popover.querySelector('[data-batch-action="kick-regular-spectators"]')?.textContent).toContain('(0)');

    // Click 移除普通成员 -> kicks remaining regular seated players; HostSpec, AdminRed3 & AdminSpec ALL SURVIVE!
    kickSpy.mockClear();
    clickEl(popover.querySelector('[data-batch-action="kick-regular-members"]'));
    expect(kickSpy.mock.calls.map((c) => c[0])).toEqual(['p-reg-red', 'p-reg-blue']);
    expect(useAppStore.getState().roomMembers.map((m) => m.peerId)).toEqual([
      'p-host-spec', 'p-admin-seated', 'p-admin-spec',
    ]);

    // Click 撤销全部管理 -> revokes AdminRed3 & AdminSpec, NEVER HostSpec; button becomes disabled (0)
    clickEl(popover.querySelector('[data-batch-action="revoke-all-admins"]'));
    expect(setAdminSpy.mock.calls).toEqual([
      ['p-admin-seated', false],
      ['p-admin-spec', false],
    ]);
    expect(useAppStore.getState().roomMembers.find((m) => m.peerId === 'p-host-spec')?.isOwner).toBe(true);
    expect(useAppStore.getState().roomMembers.find((m) => m.peerId === 'p-admin-seated')?.isAdmin).toBe(false);
    expect(useAppStore.getState().roomMembers.find((m) => m.peerId === 'p-admin-spec')?.isAdmin).toBe(false);
    const revokeAllAfter = popover.querySelector('[data-batch-action="revoke-all-admins"]') as HTMLButtonElement;
    expect(revokeAllAfter.disabled).toBe(true);
    expect(revokeAllAfter.textContent).toContain('(0)');

    // 3. Non-host Admin sees ONLY 移除普通观众 & 移除普通成员 (no 撤销全部管理); Regular member sees NO toolbar
    act(() => {
      useAppStore.getState().setRoomMembers(mixedRoster);
      useAppStore.getState().setIdentity({
        version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0002', displayName: 'AdminRed3',
        publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
      });
    });
    const adminBtns = Array.from(popover.querySelectorAll('[data-member-batch-toolbar] button')).map((b) =>
      b.getAttribute('data-batch-action'),
    );
    expect(adminBtns).toEqual(['kick-regular-spectators', 'kick-regular-members']);

    act(() => {
      useAppStore.getState().setIdentity({
        version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0004', displayName: 'RegRed4',
        publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
      });
    });
    expect(popover.querySelector('[data-member-batch-toolbar]')).toBeNull();
  });

  it('copies the public UID on HTTP LAN origins and restores focus even if copy fails', async () => {
    const field = document.createElement('input');
    document.body.appendChild(field);
    field.focus();
    const uid = '1234-5678-9012';
    const clipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
    const execCommand = Object.getOwnPropertyDescriptor(document, 'execCommand');
    const copy = vi.fn((command: string) => {
      expect(command).toBe('copy');
      expect(document.querySelector('textarea')?.value).toBe(uid);
      return true;
    });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined });
    Object.defineProperty(document, 'execCommand', { configurable: true, value: copy });
    try {
      await copyRoomText(uid);
      expect(copy).toHaveBeenCalledOnce();
      expect(document.querySelector('textarea')).toBeNull();
      expect(document.activeElement).toBe(field);
      copy.mockReturnValueOnce(false);
      await expect(copyRoomText(uid)).rejects.toThrow('Clipboard unavailable');
      expect(document.querySelector('textarea')).toBeNull();
      expect(document.activeElement).toBe(field);
    } finally {
      if (clipboard) Object.defineProperty(navigator, 'clipboard', clipboard);
      else Reflect.deleteProperty(navigator, 'clipboard');
      if (execCommand) Object.defineProperty(document, 'execCommand', execCommand);
      else Reflect.deleteProperty(document, 'execCommand');
    }
  });

  it('reveals formatted 12-digit player UID on hover and copies UID on click with toast feedback, and formats single-line mesh status cleanly', async () => {
    expect(formatMemberDisplayUid({ publicPlayerId: '123456789012', peerId: 'p-raw' })).toBe('1234-5678-9012');
    expect(formatMemberDisplayUid({ publicPlayerId: '4829-1034-7261', peerId: 'p-fmt' })).toBe('4829-1034-7261');
    expect(formatMemberDisplayUid({ publicPlayerId: '', peerId: 'sm_internal' })).toBe('');

    expect(
      formatMeshStatusOneLine({
        totalNodes: 2, onlineNodes: 2, directCount: 1, multiHopCount: 0, relayCount: 0, unreachableCount: 0, avgRttMs: 12, modeLabel: '全直连组网',
      }),
    ).toBe('全直连组网 · 均 12ms');
    expect(
      formatMeshStatusOneLine({
        totalNodes: 4, onlineNodes: 4, directCount: 2, multiHopCount: 1, relayCount: 0, unreachableCount: 0, avgRttMs: 28, modeLabel: '混合组网',
      }),
    ).toBe('2 直连 · 1 中转 · 均 28ms');

    const writeTextSpy = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextSpy },
      configurable: true,
    });

    useAppStore.getState().setIdentity({
      version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0001', displayName: 'HostRed3',
      publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
    });
    useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
    useAppStore.getState().setRoomMembers(makeMembers());

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="members" />);
    const popover = document.body.querySelector('[data-room-popover]')!;

    // Default unhovered state keeps member row ultra-clean with NO floating UID popover mounted
    expect(document.body.querySelector('[data-member-uid-popover="p-relay"]')).toBeNull();

    // Hovering the member row OUTSIDE the username MUST NOT open the UID popover or add a bottom row
    const relayRow = popover.querySelector('[data-member-row="p-relay"]')!;
    expect(relayRow.className).toContain('rounded-[5px]');
    act(() => {
      relayRow.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('[data-member-uid-popover="p-relay"]')).toBeNull();
    expect(relayRow.className).toContain('rounded-[5px]');

    // Hovering ONLY the username (`data-member-name`) reveals the portaled floating UID pill ABOVE the username
    const relayName = popover.querySelector('[data-member-name="p-relay"]')!;
    act(() => {
      relayName.dispatchEvent(new MouseEvent('mouseover', { bubbles: true, cancelable: true }));
    });
    const uidBar = document.body.querySelector<HTMLElement>('[data-member-uid-popover="p-relay"]')!;
    expect(uidBar).not.toBeNull();
    expect(uidBar.parentElement).toBe(document.body);
    expect(uidBar.getAttribute('data-uid-popover-floating')).toBe('true');
    expect(uidBar.style.position).toBe('fixed');
    expect(uidBar.style.transform).toBe('translateY(-100%)');
    expect(relayRow.contains(uidBar)).toBe(false);
    expect(relayRow.className).toContain('rounded-[5px]');
    const uidValEl = uidBar.querySelector<HTMLElement>('[data-member-uid-value="p-relay"]');
    expect(uidValEl?.textContent?.trim()).toBe('1000-0000-0002');
    expect(uidValEl?.className).toContain('text-[#7CE6FC]');
    expect(uidValEl?.className).toContain('leading-none');

    // Clicking 复制 UID inside the floating pill copies to clipboard, emits toast, and keeps room popover open
    await act(async () => {
      const copyBtn = uidBar.querySelector('[data-copy-member-uid="p-relay"]')!;
      copyBtn.dispatchEvent(new Event('pointerdown', { bubbles: true, cancelable: true }));
      copyBtn.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(document.body.querySelector('[data-room-popover]')).not.toBeNull();
    expect(writeTextSpy).toHaveBeenCalledWith('1000-0000-0002');
    expect(
      useAppStore.getState().toastNotifications.some((t) => t.message.includes('已复制玩家 UID：1000-0000-0002')),
    ).toBe(true);
  });

  it('separates 出生排布 into a dedicated 3rd sub-tab, keeping 房间设置 compact and preserving team permission boundaries', () => {
    const ruleSpy = vi.fn<(rules: LobbyRules) => void>();
    const formationSpy = vi.fn();
    useAppStore.getState().registerCommands({ updateLobbyRules: ruleSpy });

    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      mountElement(
        <HudRoomPanel
          inline
          defaultExpanded
          defaultTab="settings"
          session={session}
          onFormationChange={formationSpy}
        />,
      );

      const popover = document.body.querySelector('[data-room-popover]')!;
      const tabs = Array.from(popover.querySelectorAll('[data-room-tab]'));
      expect(tabs.map((t) => t.getAttribute('data-room-tab'))).toEqual(['members', 'settings', 'formation']);
      expect(tabs.map((t) => t.textContent?.trim())).toEqual(['房间成员', '房间设置', '出生排布']);
      expect(tabs.every((t) => t.className.includes('whitespace-nowrap'))).toBe(true);

      // 房间设置 renders fairness controls ONLY — spawn formation editor is moved out
      expect(popover.querySelector('[data-room-fairness-section]')).not.toBeNull();
      expect(popover.querySelector('[data-room-formation-section]')).toBeNull();

      // Segmented controls in 房间设置 use full-enclosed bordered pills (全包裹, zero thin bottom underline hairlines)
      const enclosedGroups = Array.from(popover.querySelectorAll('[data-enclosed-segmented="true"]'));
      expect(enclosedGroups).toHaveLength(2);
      const activePills = Array.from(popover.querySelectorAll('[data-segmented-active="true"]'));
      expect(activePills).toHaveLength(2);
      for (const pill of activePills) {
        expect(pill.className).toContain('border-[#38BDF8]');
        expect(pill.querySelector('.h-\\[2px\\]')).toBeNull();
      }

      // Switch to dedicated 出生排布 tab
      clickEl(popover.querySelector('[data-room-tab="formation"]'));
      expect(popover.querySelector('[data-room-fairness-section]')).toBeNull();
      expect(popover.querySelector('[data-room-formation-section]')).not.toBeNull();

      // Solo / Host can edit both Red & Blue slots (auto-swapping duplicates) and reset defaults
      const redFrontLeft = popover.querySelector('[data-formation-select="red-frontLeft"]') as HTMLSelectElement;
      const blueRearRight = popover.querySelector('[data-formation-select="blue-rearRight"]') as HTMLSelectElement;
      expect(redFrontLeft.disabled).toBe(false);
      expect(blueRearRight.disabled).toBe(false);

      changeSelect(redFrontLeft, '4');
      expect(session.getStartingFormations().red.frontLeft).toBe(4);
      expect(formationSpy).toHaveBeenCalledWith('red', expect.objectContaining({ frontLeft: 4 }));

      changeSelect(blueRearRight, '103');
      expect(session.getStartingFormations().blue.rearRight).toBe(103);
      expect(formationSpy).toHaveBeenCalledWith('blue', expect.objectContaining({ rearRight: 103 }));

      const resetBtn = popover.querySelector('[data-formation-reset-btn]') as HTMLButtonElement;
      expect(resetBtn.disabled).toBe(false);
      clickEl(resetBtn);
      expect(session.getStartingFormations().red).toEqual(DEFAULT_RED_FORMATION);
      expect(session.getStartingFormations().blue).toEqual(DEFAULT_BLUE_FORMATION);

      // Multiplayer Red regular member: can edit Red only, Blue strictly read-only, edits sync via updateLobbyRules
      const membersWithSpectator: RoomMemberView[] = [
        ...makeMembers(),
        {
          peerId: 'p-spec', publicPlayerId: '1000-0000-0004', displayName: 'SpecViewer',
          role: 1, robotId: 0, profileId: 'wheel_leg', isReady: false,
          isOwner: false, isAdmin: false, isOnline: true, isVerifiedIdentity: true,
          connectionPath: 'lan-direct', rttMs: 18, hasLocalEngine: false,
        },
      ];
      act(() => {
        useAppStore.getState().setIdentity({
          version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0002', displayName: 'BridgeRed4',
          publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
        });
        useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
        useAppStore.getState().setRoomMembers(membersWithSpectator);
      });

      expect(popover.querySelector('[data-formation-team="red"]')?.getAttribute('data-formation-editable')).toBe('true');
      expect(popover.querySelector('[data-formation-team="blue"]')?.getAttribute('data-formation-editable')).toBe('false');
      expect((popover.querySelector('[data-formation-select="red-frontLeft"]') as HTMLSelectElement).disabled).toBe(false);
      expect((popover.querySelector('[data-formation-select="blue-frontLeft"]') as HTMLSelectElement).disabled).toBe(true);

      ruleSpy.mockClear();
      changeSelect(popover.querySelector('[data-formation-select="red-frontLeft"]') as HTMLSelectElement, '3');
      expect(session.getStartingFormations().red.frontLeft).toBe(3);
      expect(ruleSpy).toHaveBeenCalledTimes(1);

      // Multiplayer Blue regular member: can edit Blue only, Red strictly read-only
      act(() => {
        useAppStore.getState().setIdentity({
          version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0003', displayName: 'RemoteBlue7',
          publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
        });
      });
      expect(popover.querySelector('[data-formation-team="red"]')?.getAttribute('data-formation-editable')).toBe('false');
      expect(popover.querySelector('[data-formation-team="blue"]')?.getAttribute('data-formation-editable')).toBe('true');
      expect((popover.querySelector('[data-formation-select="red-frontLeft"]') as HTMLSelectElement).disabled).toBe(true);
      expect((popover.querySelector('[data-formation-select="blue-frontLeft"]') as HTMLSelectElement).disabled).toBe(false);

      // Multiplayer Spectator (non-admin): read-only banner, both teams & reset disabled
      act(() => {
        useAppStore.getState().setIdentity({
          version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0004', displayName: 'SpecViewer',
          publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
        });
      });
      expect(popover.querySelector('[data-formation-readonly-banner]')).not.toBeNull();
      expect((popover.querySelector('[data-formation-select="red-frontLeft"]') as HTMLSelectElement).disabled).toBe(true);
      expect((popover.querySelector('[data-formation-select="blue-frontLeft"]') as HTMLSelectElement).disabled).toBe(true);
      expect((popover.querySelector('[data-formation-reset-btn]') as HTMLButtonElement).disabled).toBe(true);
    } finally {
      session.dispose();
    }
  });

  it('allows enabling multiplayer from solo 房间设置 with preserveArenaSession=true, deferring through requestIdentityThen when unauthenticated', async () => {
    const locale = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
    onTestFinished(() => locale.mockRestore());
    const createRoomSpy = vi.fn();
    useAppStore.getState().registerCommands({ createRoom: createRoomSpy });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const mpSection = popover.querySelector('[data-room-multiplayer-section]')!;
    expect(mpSection).not.toBeNull();
    expect(mpSection.textContent).toContain('开启联机');
    expect(mpSection.textContent).toContain('单机模式');

    // 1. Without identity: toggling 开启联机 ON invokes requestIdentityThen (opens identityModal + queues action)
    const enableSwitch = mpSection.querySelector('[data-enable-multiplayer-row] button[role="switch"]') as HTMLButtonElement;
    expect(enableSwitch.getAttribute('aria-checked')).toBe('false');
    clickEl(enableSwitch);
    expect(createRoomSpy).not.toHaveBeenCalled();
    expect(useAppStore.getState().openOverlays.identityModal).toBe(true);
    expect(useAppStore.getState().pendingIdentityAction).not.toBeNull();

    // Completing deferred identity action invokes createRoom with preserveArenaSession: true
    const createdIdentity = {
      version: 1 as const, algorithm: 'Ed25519' as const, publicPlayerId: '1000-0000-0099', displayName: 'SoloAce',
      publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
    };
    await act(async () => {
      useAppStore.getState().setIdentity(createdIdentity);
      const pending = useAppStore.getState().consumePendingIdentityAction();
      await pending?.(createdIdentity);
    });
    expect(createRoomSpy).toHaveBeenCalledTimes(1);
    expect(createRoomSpy).toHaveBeenCalledWith(expect.objectContaining({
      roomName: 'SoloAce的房间',
      preserveArenaSession: true,
    }));

    // 2. With existing identity: toggling 开启联机 ON directly invokes createRoom({ preserveArenaSession: true })
    createRoomSpy.mockClear();
    clickEl(document.body.querySelector('[data-room-capsule-trigger]'));
    const popover2 = document.body.querySelector('[data-room-popover]')!;
    const enableSwitch2 = popover2.querySelector('[data-enable-multiplayer-row] button[role="switch"]') as HTMLButtonElement;
    await act(async () => {
      enableSwitch2.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(createRoomSpy).toHaveBeenCalledTimes(1);
    expect(createRoomSpy).toHaveBeenCalledWith(expect.objectContaining({
      roomName: 'SoloAce的房间',
      arenaId: useAppStore.getState().arenaId,
      venueId: useAppStore.getState().venueId,
      preserveArenaSession: true,
    }));

    // 3. In multiplayer with other online members: shows access switches and asks confirmation before returning to solo
    act(() => {
      useAppStore.getState().setIdentity({
        version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0001', displayName: 'HostRed3',
        publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
      });
      useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
      useAppStore.getState().setRoomMembers(makeMembers());
    });
    const mpSection2 = popover2.querySelector('[data-room-multiplayer-section]')!;
    expect(mpSection2.textContent).toContain('允许新成员加入');
    expect(mpSection2.textContent).toContain('在大厅公开可见');
    expect(mpSection2.textContent!.indexOf('在大厅公开可见')).toBeLessThan(mpSection2.textContent!.indexOf('允许新成员加入'));
    const mpToggle = mpSection2.querySelector('[data-enable-multiplayer-row] button[role="switch"]') as HTMLButtonElement;
    clickEl(mpToggle);
    expect(mpSection2.querySelector('[data-confirm-solo-banner]')).not.toBeNull();
    expect(useAppStore.getState().currentRoom).not.toBeNull();
    await act(async () => {
      mpSection2.querySelector('[data-confirm-solo-btn]')!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(useAppStore.getState().currentRoom).toBeNull();
  });
});

describe('MeshTopologyWindow — LinkStateRouter Multi-Hop Paths, Controls & Bidirectional Linkage', () => {
  it.each([[587, 313], [418, 210]])('keeps the third link and its label clear of the local peer at %i × %i', (width, height) => {
    const selfPeerId = 'p-self';
    const model = buildRoomTopologyModel({
      members: makeMembers(), selfPeerId,
      meshLinks: [...MULTI_HOP_LINKS, { fromId: selfPeerId, toId: 'p-remote', rttMs: 15, transport: 'lan' }],
    });
    const layout = computeTopologyLayout(model.nodes, width, height);
    const links = model.edges.map(edge => ({ ...edge, labelWidth: 78 }));
    const labels = computeEdgeLabelPositions(links, layout, width, height);
    const self = layout.get(selfPeerId)!;
    const opposite = labels.get('p-relay|p-remote')!;
    expect(opposite.path).toContain(' Q ');
    expect(Math.abs(opposite.x - self.x)).toBeGreaterThan(28 + opposite.width / 2);
    expect(labels.size).toBe(3);
    for (const point of layout.values()) {
      expect(point.y).toBeGreaterThanOrEqual(36);
      expect(point.y + 40).toBeLessThanOrEqual(height);
    }
    for (const [key, label] of labels) {
      expect(label.x - label.width / 2).toBeGreaterThanOrEqual(0);
      expect(label.x + label.width / 2).toBeLessThanOrEqual(width);
      for (const [otherKey, other] of labels) {
        if (otherKey === key) continue;
        const horizontalGap = Math.abs(label.x - other.x) - (label.width + other.width) / 2;
        const verticalGap = Math.abs(label.y - other.y) - (label.height + other.height) / 2;
        expect(Math.max(horizontalGap, verticalGap)).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('drops the previous connection and its edges immediately when the same player rejoins', () => {
    const members = makeMembers();
    const oldPeer = { ...members[2], peerId: 'p-before-reload' };
    const selfPeerId = 'p-self';
    const { snapshot } = buildRoomTopologyModel({
      members: [...members, oldPeer], selfPeerId,
      meshLinks: [
        MULTI_HOP_LINKS[0],
        { fromId: selfPeerId, toId: 'p-remote', rttMs: 16, transport: 'lan' },
        { fromId: 'p-relay', toId: 'p-remote', rttMs: 8, transport: 'lan' },
      ],
    });
    expect(snapshot.unreachableIds).toEqual([oldPeer.peerId]);
    const model = buildRoomTopologyModel({
      members, selfPeerId,
      topologyOverride: {
        ...snapshot,
        edges: [
          ...snapshot.edges,
          { ...snapshot.edges[0], fromId: oldPeer.peerId, toId: selfPeerId },
          { ...snapshot.edges[0], fromId: selfPeerId, toId: oldPeer.peerId },
        ],
      },
    });
    expect(model.nodes.map(n => n.nodeId)).toEqual(members.map(m => m.peerId));
    expect(model.edges).toHaveLength(3);
    expect(model.edges.some(edge => edge.key.includes(oldPeer.peerId))).toBe(false);
    expect(model.summary).toMatchObject({ onlineNodes: 3, directCount: 2, unreachableCount: 0, avgRttMs: 14 });
    expect(formatMeshStatusOneLine(model.summary)).toBe('全直连组网 · 均 14ms');
  });

  it('counts missing verified members once after the live roster drops them, without ghost nodes', () => {
    const members = makeMembers();
    const selfPeerId = 'p-self';
    const lost = members[2].peerId;
    const input = { members: members.slice(0, 2), selfPeerId, meshLinks: [MULTI_HOP_LINKS[0]] };
    const model = buildRoomTopologyModel({ ...input, unreachablePeerIds: [lost, lost, selfPeerId] });
    expect(model.summary).toMatchObject({ unreachableCount: 1, onlineNodes: 2 });
    expect(model.nodes.map(n => n.nodeId)).not.toContain(lost);
    const listed = buildRoomTopologyModel({ ...input, members, unreachablePeerIds: [lost] });
    expect(listed.summary.unreachableCount).toBe(1);
    expect(buildRoomTopologyModel(input).summary.unreachableCount).toBe(0);
  });

  it('distinguishes a mixed TURN and direct room from an all-direct room', () => {
    const model = buildRoomTopologyModel({
      members: makeMembers(), selfPeerId: 'p-self',
      meshLinks: [MULTI_HOP_LINKS[0], { fromId: 'p-self', toId: 'p-remote', rttMs: 48, transport: 'turn' }],
    });
    expect(model.summary.modeLabel).toBe('混合组网');
    expect(formatMeshStatusOneLine(model.summary)).toBe('1 直连 · 1 中转 · 均 30ms');
  });

  it('keeps active relay hops in the graph and counts only current online destinations', () => {
    const members = makeMembers();
    const selfPeerId = 'p-self';
    const { snapshot } = buildRoomTopologyModel({ members, selfPeerId, meshLinks: MULTI_HOP_LINKS });
    const reconnecting = { ...members[1], peerId: 'p-reconnecting' };
    const model = buildRoomTopologyModel({
      members: [members[0], members[2], reconnecting, { ...members[2], peerId: 'p-offline', isOnline: false }],
      selfPeerId, topologyOverride: snapshot,
    });
    expect(model.nodes.find(n => n.nodeId === 'p-relay')?.displayName).toBe('中继');
    expect(model.edges).toHaveLength(2);
    expect(model.linkBadges['p-remote'].label).toBe('中继');
    expect(model.linkBadges[reconnecting.peerId].label).toBe('重连中');
    expect(model.summary).toMatchObject({ directCount: 0, multiHopCount: 1, unreachableCount: 2, avgRttMs: 35 });
    expect(formatMeshStatusOneLine(model.summary)).toBe('部分受限 · 均 35ms');
  });

  it('computes real LinkStateRouter multi-hop routes and binds the topology window to the members tab with zoom, resize & bidirectional highlight', () => {
    const members = makeMembers();
    const model = buildRoomTopologyModel({ members, selfPeerId: 'p-self', meshLinks: MULTI_HOP_LINKS });
    expect(model.summary.modeLabel).toBe('混合组网');
    expect(model.summary.directCount).toBe(1);
    expect(model.summary.multiHopCount).toBe(1);
    expect(model.linkBadges['p-self'].label).toBe('本机');
    expect(model.linkBadges['p-relay'].label).toBe('直连·LAN 12ms');
    expect(model.linkBadges['p-remote'].label).toBe('中继');

    useAppStore.getState().setIdentity({
      version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0001', displayName: 'HostRed3',
      publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
    });
    useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
    useAppStore.getState().setRoomMembers(members);

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="members" meshLinks={MULTI_HOP_LINKS} />);

    clickEl(document.body.querySelector('[data-toggle-topology-btn]'));
    const topoWin = document.body.querySelector('[data-mesh-topology-window]') as HTMLElement | null;
    expect(topoWin).not.toBeNull();
    expect(topoWin!.parentElement).toBe(document.body);
    expect(topoWin!.className).toContain('z-[46]');
    expect(topoWin!.textContent).not.toContain('滚轮缩放 · 拖拽平移');
    expect(topoWin!.querySelector('[data-topology-edge-label="p-relay|p-self"]')?.textContent).toBe('LAN 12ms');
    expect(topoWin!.querySelector('[data-topology-edge-label="p-relay|p-remote"]')?.textContent).toBe('IPv6 23ms');

    // Zoom controls (+, -, wheel, 适应画面)
    const zoomReadout = () => topoWin!.querySelector('[data-topology-zoom-readout]')?.textContent;
    expect(zoomReadout()).toBe('100%');
    clickEl(topoWin!.querySelector('button[aria-label="放大拓扑图"]'));
    expect(zoomReadout()).toBe('120%');
    clickEl(topoWin!.querySelector('button[aria-label="缩小拓扑图"]'));
    expect(zoomReadout()).toBe('100%');
    clickEl(topoWin!.querySelector('button[aria-label="放大拓扑图"]'));
    clickEl(topoWin!.querySelector('button[aria-label="适应画面"]'));
    expect(zoomReadout()).toBe('100%');

    // Shrink to the minimum viewport. The name above the owner needs space for its star.
    act(() => {
      topoWin!.querySelector('[data-topology-resize-handle]')!.dispatchEvent(
        new MouseEvent('pointerdown', { bubbles: true, clientX: 800, clientY: 600 }),
      );
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 20, clientY: 20 }));
      window.dispatchEvent(new MouseEvent('pointerup'));
    });
    const viewBox = topoWin!.querySelector('[data-topology-svg]')!.getAttribute('viewBox')!.split(' ').map(Number);
    const compact = computeTopologyLayout(model.nodes, viewBox[2], viewBox[3]);
    const owner = compact.get('p-self')!;
    const top = Math.min(...Array.from(compact.values(), point => point.y));
    expect(top + 40).toBeLessThan(owner.y - 36);

    // Member -> Topology bidirectional highlight across BOTH multi-hop edges & relay hop
    clickEl(document.body.querySelector('[data-member-row="p-remote"]'));
    expect(document.body.querySelector('[data-member-row="p-remote"]')?.getAttribute('data-member-selected')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-node="p-remote"]')?.getAttribute('data-node-highlighted')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-node="p-relay"]')?.getAttribute('data-node-on-path')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-edge="p-relay|p-self"]')?.getAttribute('data-edge-highlighted')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-edge="p-relay|p-remote"]')?.getAttribute('data-edge-highlighted')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-edge-label="p-relay|p-remote"]')?.textContent).toBe('多跳 23ms');
    expect(topoWin!.querySelector('[data-topology-detail-bar]')?.textContent).toContain('中继');

    // Topology -> Member bidirectional highlight
    clickEl(topoWin!.querySelector('[data-topology-node="p-relay"]'));
    expect(document.body.querySelector('[data-member-row="p-relay"]')?.getAttribute('data-member-selected')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-detail-bar]')?.textContent).toContain('直连·LAN 12ms');
    expect(topoWin!.textContent).not.toMatch(/中继负载|直连邻居|混合组网|节点|经\[/);

    // Switching tabs, collapsing and reopening the room panel must never leave a detached topology.
    const windowEl = () => document.querySelector('[data-mesh-topology-window]');
    const reopen = () => clickEl(document.querySelector('[data-toggle-topology-btn]'));
    for (const tab of ['settings', 'formation']) {
      clickEl(document.querySelector('[data-room-tab="' + tab + '"]'));
      expect(windowEl()).toBeNull();
      clickEl(document.querySelector('[data-room-tab="members"]'));
      expect(windowEl()).toBeNull();
      reopen();
      expect(windowEl()).not.toBeNull();
    }
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(windowEl()).toBeNull();
    expect(document.querySelector('[data-room-popover]')).not.toBeNull();
    reopen();
    clickEl(document.querySelector('button[aria-label="关闭房间面板"]'));
    expect(document.querySelector('[data-room-popover]')).toBeNull();
    expect(windowEl()).toBeNull();
    clickEl(document.querySelector('[data-room-capsule-trigger]'));
    expect(document.querySelector('[data-room-popover]')).not.toBeNull();
    expect(windowEl()).toBeNull();
  });

  it('hides topology window in solo mode, avoids edge label overlap on 2-node and 6-node meshes, and blocks admins from kicking host/acting-host/admins', () => {
    // 1. Solo mode: even with defaultTopologyOpen, MeshTopologyWindow stays hidden
    mountElement(<HudRoomPanel inline defaultExpanded defaultTopologyOpen />);
    expect(document.body.querySelector('[data-mesh-status-card]')).toBeNull();
    expect(document.body.querySelector('[data-mesh-topology-window]')).toBeNull();

    // Include the two opposite pairs of leaves in a five-node mesh.
    const makeFullMesh = (n: number) => {
      const members: RoomMemberView[] = Array.from({ length: n }, (_, i) => ({
        peerId: `p-${i}`, publicPlayerId: `1000-0000-000${i}`, displayName: `Node${i}`,
        role: 0, robotId: i + 1, profileId: 'wheel_leg', isReady: true,
        isOwner: i === 0, isAdmin: i === 0, isOnline: true, isVerifiedIdentity: true,
        connectionPath: i === 0 ? 'local-host' : 'lan-direct', rttMs: i === 0 ? 0 : 10 + i * 3, hasLocalEngine: true,
      }));
      const links: MeshEdgeHint[] = [];
      for (let i = 0; i < n; i++) {
        for (let j = i + 1; j < n; j++) {
          links.push({ fromId: `p-${i}`, toId: `p-${j}`, rttMs: 12 + i + j, transport: j % 2 === 0 ? 'ipv6' : 'lan' });
        }
      }
      const model = buildRoomTopologyModel({ members, selfPeerId: 'p-0', meshLinks: links });
      const layout = computeTopologyLayout(model.nodes, 640, 380);
      const placements = computeEdgeLabelPositions(
        model.edges.map((e) => ({ key: e.key, fromId: e.fromId, toId: e.toId, labelWidth: 64 })),
        layout, 640, 380,
      );
      if (n === 5) {
        expect([...placements.values()].filter(link => link.path.includes(' Q '))).toHaveLength(2);
      }
      const rects = Array.from(placements.values()).map((p) => ({
        x1: p.x - p.width / 2, y1: p.y - p.height / 2, x2: p.x + p.width / 2, y2: p.y + p.height / 2,
      }));
      for (let i = 0; i < rects.length; i++) {
        for (let j = i + 1; j < rects.length; j++) {
          const overlapX = Math.min(rects[i].x2, rects[j].x2) - Math.max(rects[i].x1, rects[j].x1);
          const overlapY = Math.min(rects[i].y2, rects[j].y2) - Math.max(rects[i].y1, rects[j].y1);
          expect(overlapX > 0 && overlapY > 0).toBe(false);
        }
      }
      for (const pt of layout.values()) {
        for (const r of rects) {
          const overlapX = Math.min(r.x2, pt.x + 22) - Math.max(r.x1, pt.x - 22);
          const overlapY = Math.min(r.y2, pt.y + 22) - Math.max(r.y1, pt.y - 22);
          expect(overlapX > 0 && overlapY > 0).toBe(false);
        }
      }
    };
    makeFullMesh(2);
    makeFullMesh(5);
    makeFullMesh(6);

    // 3. deriveHostMigrationStatus recognizes real HostMigrationSnapshot where acting host holds isOwner=true
    const migratedMembers: RoomMemberView[] = [
      {
        peerId: 'p-acting', publicPlayerId: '1000-0000-0002', displayName: 'ActingBravo',
        role: 0, robotId: 4, profileId: 'wheel_leg', isReady: true,
        isOwner: true, isActingHost: true, isOriginalOwner: false, isAdmin: true, isOnline: true,
        isVerifiedIdentity: true, connectionPath: 'local-host', rttMs: 0, hasLocalEngine: true,
      },
      {
        peerId: 'p-admin-1', publicPlayerId: '1000-0000-0003', displayName: 'AdminOne',
        role: 0, robotId: 3, profileId: 'wheel_leg', isReady: true,
        isOwner: false, isAdmin: true, isOnline: true, isVerifiedIdentity: true,
        connectionPath: 'lan-direct', rttMs: 8, hasLocalEngine: false,
      },
      {
        peerId: 'p-admin-2', publicPlayerId: '1000-0000-0004', displayName: 'AdminTwo',
        role: 0, robotId: 103, profileId: 'wheel_leg', isReady: true,
        isOwner: false, isAdmin: true, isOnline: true, isVerifiedIdentity: true,
        connectionPath: 'lan-direct', rttMs: 12, hasLocalEngine: false,
      },
      {
        peerId: 'p-guest', publicPlayerId: '1000-0000-0005', displayName: 'RegularPeer',
        role: 1, robotId: 0, profileId: 'wheel_leg', isReady: false,
        isOwner: false, isAdmin: false, isOnline: true, isVerifiedIdentity: true,
        connectionPath: 'ipv4-stun', rttMs: 25, hasLocalEngine: false,
      },
    ];
    const migStatus = deriveHostMigrationStatus(migratedMembers, SAMPLE_ROOM, {
      originalHostPublicId: '1000-0000-0001',
      originalHostPeerId: null,
      actingHostPeerId: 'p-acting',
      actingHostPublicId: '1000-0000-0002',
      authorityEpoch: 2,
      status: 'migrated',
      unreachablePeerIds: [],
      lastEventMessage: 'Migrated',
      lastTransitionAtMs: 1000,
    });
    expect(migStatus.isMigrated).toBe(true);
    expect(migStatus.actingHostName).toBe('ActingBravo');
    const migration = {
      selfPeerId: 'p-acting', actingHostPeerId: 'p-acting', originalHostPublicId: '1000-0000-0001',
    };
    const proxyView = buildRoomTopologyModel({ ...migration, members: migratedMembers });
    expect(proxyView.summary.unreachableCount).toBe(1);
    expect(proxyView.nodes).toHaveLength(4);
    const owner = {
      ...migratedMembers[3], peerId: 'p-owner', publicPlayerId: migration.originalHostPublicId,
      isOriginalOwner: true, isOnline: false,
    };
    expect(buildRoomTopologyModel({ ...migration, members: [...migratedMembers, owner],
      unreachablePeerIds: [owner.peerId] }).summary.unreachableCount).toBe(1);
    expect(buildRoomTopologyModel({ ...migration, members: [...migratedMembers, { ...owner, isOnline: true }] })
      .summary.unreachableCount).toBe(0);

    // 4. Admin can kick regular peer, but NEVER sees kick/revoke controls for Host, Acting Host, or other Admins
    act(() => {
      useAppStore.getState().setIdentity({
        version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0003', displayName: 'AdminOne',
        publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
      });
      useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
      useAppStore.getState().setRoomMembers(migratedMembers);
    });
    const popover = document.body.querySelector('[data-room-popover]')!;
    expect(popover.querySelector('[data-member-row="p-acting"] button')).toBeNull();
    expect(popover.querySelector('[data-member-row="p-admin-1"] button')).toBeNull();
    expect(popover.querySelector('[data-member-acting-badge="p-acting"]')?.textContent).toBe('代理房主');
    expect(popover.querySelector('button[title="移交房主"]')).toBeNull();
    expect(popover.querySelector('[data-member-row="p-admin-2"] button[title="移出房间"]')).toBeNull();
    expect(popover.querySelector('[data-member-row="p-admin-2"] button[title="撤销管理员"]')).toBeNull();
    expect(popover.querySelector('[data-member-row="p-guest"] button[title="移出房间"]')).not.toBeNull();
  });
});

// Mirror the runtime's single selection commit without booting the physics worker in jsdom.
function startArenaSelection(params: StartSoloCommandParams) {
  useAppStore.getState().setPlayerSelection(params);
}

describe('P0-2 In-Arena Map Switch — Session, Referee & Fairness Matrix Reset', () => {
  it('invokes startSoloSession & resets mode-specific fairness matrix when switching maps in solo & multiplayer arena', () => {
    const startSoloSpy = vi.fn(startArenaSelection);
    const updateRulesSpy = vi.fn();
    const store = useAppStore.getState();
    store.setScreen('arena');
    store.setArenaId('rmuc2027_7v7');
    store.setSelectedTeam('red');
    store.setSelectedRobotId(3);
    store.patchLobbyRules({ minimapVisibility: 0, showEnemyInfo: false, followHostRobotParams: true });
    store.registerCommands({
      startSoloSession: startSoloSpy,
      updateLobbyRules: updateRulesSpy,
    });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    const popover = document.body.querySelector('[data-room-popover]')!;

    // Switch 7V7 -> 3V3 in Solo Arena
    const btn3v3 = Array.from(popover.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '3V3',
    )!;
    const selected: number[] = [];
    const stopObserving = useAppStore.subscribe((current, previous) => {
      if (current.arenaId !== previous.arenaId || current.selectedRobotId !== previous.selectedRobotId) {
        selected.push(current.selectedRobotId);
      }
    });
    clickEl(btn3v3);
    stopObserving();
    expect(selected).toEqual([3]);
    expect(useAppStore.getState().arenaId).toBe('rmul2027_3v3');
    expect(startSoloSpy).toHaveBeenCalledTimes(1);
    expect(startSoloSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        arenaId: 'rmul2027_3v3',
        robotId: 3,
        team: 'red',
        initialCameraMode: 1,
      }),
    );
    // Solo fairness matrix reset: minimap=Both(2), enemyInfo=true, upright/spawn=true, followHost=false
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_3v3', false));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(2);
    expect(useAppStore.getState().lobbyRules.showEnemyInfo).toBe(true);
    expect(useAppStore.getState().lobbyRules.followHostRobotParams).toBe(false);
    expect(updateRulesSpy).toHaveBeenLastCalledWith(getDefaultLobbyRulesForMode('rmul2027_3v3', false));

    // Switch to Multiplayer as Host, then switch 3V3 -> 1V1 & 1V1 -> 平地
    startSoloSpy.mockClear();
    updateRulesSpy.mockClear();
    act(() => {
      useAppStore.getState().setIdentity({
        version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0001', displayName: 'HostRed3',
        publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
      });
      useAppStore.getState().setCurrentRoom({ ...SAMPLE_ROOM, arenaId: 'rmul2027_3v3', format: '3V3' });
      useAppStore.getState().setRoomMembers(makeMembers());
    });

    const btn1v1 = Array.from(popover.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '1V1',
    )!;
    clickEl(btn1v1);
    expect(useAppStore.getState().currentRoom?.arenaId).toBe('rmul2027_1v1');
    expect(useAppStore.getState().currentRoom?.format).toBe('1V1');
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_1v1', true));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(0);
    expect(useAppStore.getState().lobbyRules.followHostRobotParams).toBe(false);
    expect(startSoloSpy).toHaveBeenCalledWith(expect.objectContaining({ arenaId: 'rmul2027_1v1' }));

    const btnFlat = Array.from(popover.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '平地',
    )!;
    clickEl(btnFlat);
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(0);
    expect(useAppStore.getState().currentRoom?.format).toBe('LAB');
    expect(startSoloSpy).toHaveBeenCalledWith(expect.objectContaining({ arenaId: 'lab_flat' }));
  });

  it('rebuilds live WebLocalSession referee & snapshot when switching maps without startSoloSession command', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().setArenaId('rmuc2027_7v7');
      useAppStore.getState().setMatchSnapshot(session.getLatestMatchSnapshot());
      expect(session.getLatestMatchSnapshot().arenaId).toBe('rmuc2027_7v7');
      expect(session.getLatestMatchSnapshot().redBaseHp).toBe(10000);

      mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" session={session} />);
      const popover = document.body.querySelector('[data-room-popover]')!;
      const btn1v1 = Array.from(popover.querySelectorAll('button[role="tab"]')).find(
        (b) => b.textContent?.trim() === '1V1',
      )!;

      await act(async () => {
        btn1v1.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 15));
      });

      expect(session.getLatestMatchSnapshot().arenaId).toBe('rmul2027_1v1');
      expect(session.getLatestMatchSnapshot().redBaseHp).toBe(0);
      expect(useAppStore.getState().matchSnapshot?.arenaId).toBe('rmul2027_1v1');
      // Default store seat is Red 3, which exists in 1V1 -> preserved in driver camera (not forced to spectator!)
      expect(useAppStore.getState().selectedTeam).toBe('red');
      expect(useAppStore.getState().selectedRobotId).toBe(3);
      expect(useAppStore.getState().cameraMode).toBe(1);

      // Switching from a seat absent in target arena (Red 4 on 7V7 -> 1V1) cleanly falls back to spectator
      act(() => {
        useAppStore.getState().setArenaId('rmuc2027_7v7');
        useAppStore.getState().setSelectedTeam('red');
        useAppStore.getState().setSelectedRobotId(4);
      });
      await act(async () => {
        btn1v1.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await new Promise((r) => setTimeout(r, 15));
      });
      expect(useAppStore.getState().selectedTeam).toBe('spectator');
      expect(useAppStore.getState().selectedRobotId).toBe(0);
      expect(useAppStore.getState().cameraMode).toBe(3);
    } finally {
      session.dispose();
    }
  });

  it('switches RoomFormationSection dynamically between 7V7 2x2, 3V3 1x3 row (with live slot swap + immediate repositioning), and 1V1 empty state', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false, autoRunLoop: false });
    try {
      await session.startArena('rmul2027_3v3', 'default_studio', 'wheel_leg', 3);
      session.setRemotePlayerOnline(7, true, 'tunnel_sentry');
      session.setRemotePlayerOnline(1, true, 'wheel_leg');

      act(() => {
        useAppStore.getState().setArenaId('rmuc2027_7v7');
      });
      mountElement(<HudRoomPanel inline defaultExpanded defaultTab="formation" session={session} />);
      let section = document.body.querySelector('[data-room-formation-section]')!;
      expect(section.getAttribute('data-formation-arena-mode')).toBe('grid-2x2');
      expect(section.querySelectorAll('select')).toHaveLength(8);

      // Switch to 3V3 -> renders 1x3 horizontal row (左 / 中 / 右) with ONLY 7/3/1 (NO 4号步兵)
      act(() => {
        useAppStore.getState().setArenaId('rmul2027_3v3');
      });
      section = document.body.querySelector('[data-room-formation-section]')!;
      expect(section.getAttribute('data-formation-arena-mode')).toBe('row-3v3');
      expect(section.querySelectorAll('select')).toHaveLength(6);
      expect(section.textContent).not.toContain('4 号步兵');

      const redLeftSelect = section.querySelector('[data-formation-select="red-left"]') as HTMLSelectElement;
      const redCenterSelect = section.querySelector('[data-formation-select="red-center"]') as HTMLSelectElement;
      const redRightSelect = section.querySelector('[data-formation-select="red-right"]') as HTMLSelectElement;
      expect(redLeftSelect.value).toBe('7');
      expect(redCenterSelect.value).toBe('3');
      expect(redRightSelect.value).toBe('1');

      // Swap Red 1 into Left via select change -> Red 7 swaps to Right & Standby physics positions update immediately!
      act(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set;
        setter?.call(redLeftSelect, '1');
        redLeftSelect.dispatchEvent(new Event('change', { bubbles: true }));
      });
      expect(session.getTeam3v3Formation('red')).toEqual({ left: 1, center: 3, right: 7 });
      expect(session.getPhysicsBridge().getRobotState(1)!.position.x).toBeCloseTo(3.97, 3);
      expect(session.getPhysicsBridge().getRobotState(7)!.position.x).toBeCloseTo(5.53, 3);

      // Click 恢复默认排布 -> restores { left: 7, center: 3, right: 1 } cleanly
      const resetBtn = section.querySelector('[data-formation-reset-btn]') as HTMLButtonElement;
      expect(resetBtn.disabled).toBe(false);
      clickEl(resetBtn);
      expect(session.getTeam3v3Formation('red')).toEqual({ left: 7, center: 3, right: 1 });
      expect(session.getPhysicsBridge().getRobotState(7)!.position.x).toBeCloseTo(3.97, 3);

      // Switch to 1V1 -> empty formation panel with ZERO selects and ZERO reset button
      act(() => {
        useAppStore.getState().setArenaId('rmul2027_1v1');
      });
      section = document.body.querySelector('[data-room-formation-section]')!;
      expect(section.getAttribute('data-formation-arena-mode')).toBe('none');
      expect(section.querySelector('[data-formation-empty]')?.textContent).toContain('1V1 模式无出生排布配置');
      expect(section.querySelectorAll('select')).toHaveLength(0);
      expect(section.querySelector('[data-formation-reset-btn]')).toBeNull();
    } finally {
      session.dispose();
    }
  });
});

class InMemoryStorage implements Storage {
  private readonly map = new Map<string, string>();
  get length(): number { return this.map.size; }
  clear(): void { this.map.clear(); }
  getItem(key: string): string | null { return this.map.get(key) ?? null; }
  key(index: number): string | null { return Array.from(this.map.keys())[index] ?? null; }
  removeItem(key: string): void { this.map.delete(key); }
  setItem(key: string, value: string): void { this.map.set(key, value); }
}

function createMockBcHub(): BroadcastChannelConstructorLike {
  const channels = new Map<string, Set<MockBc>>();
  class MockBc implements BroadcastChannelLike {
    readonly name: string;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    private closed = false;
    constructor(name: string) {
      this.name = name;
      const set = channels.get(name) ?? new Set<MockBc>();
      set.add(this);
      channels.set(name, set);
    }
    postMessage(message: unknown): void {
      if (this.closed) return;
      const peers = Array.from(channels.get(this.name) ?? []);
      queueMicrotask(() => {
        for (const peer of peers) {
          if (peer === this || peer.closed) continue;
          peer.onmessage?.({ data: message });
        }
      });
    }
    close(): void {
      this.closed = true;
      channels.get(this.name)?.delete(this);
    }
  }
  return MockBc as unknown as BroadcastChannelConstructorLike;
}

const blockedWebRtcLoader = async () => null;

describe('WT-45: In-Room Room-Settings Transitions Reset Fairness Defaults Atomically', () => {
  it('Solo in-room: resets EVERY fairness rule on arena switches (7V7 -> 3V3 -> 7V7) and on enabling multiplayer', async () => {
    const startSoloSpy = vi.fn(startArenaSelection);
    const updateRulesSpy = vi.fn();
    const createRoomSpy = vi.fn().mockResolvedValue(undefined);

    const store = useAppStore.getState();
    store.setIdentity({
      version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0045', displayName: 'SoloHost45',
      publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-26T00:00:00.000Z',
    });
    store.setScreen('arena');
    store.setArenaId('rmuc2027_7v7');
    store.registerCommands({
      startSoloSession: startSoloSpy,
      updateLobbyRules: updateRulesSpy,
      createRoom: createRoomSpy,
    });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const fairnessSection = popover.querySelector('[data-room-fairness-section]')!;

    // Flip ALL 7 fairness switches + minimap away from Solo defaults
    const switches = Array.from(fairnessSection.querySelectorAll('button[role="switch"]'));
    expect(switches).toHaveLength(7);
    for (const sw of switches) clickEl(sw);
    const minimapOff = Array.from(fairnessSection.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '关闭',
    )!;
    clickEl(minimapOff);
    expect(useAppStore.getState().lobbyRules).toEqual({
      allowDirectControl: false,
      allowManualSentryControl: false,
      followHostRobotParams: true,
      allowRobotUpright: false,
      minimapVisibility: 0,
      allowOverheadHealthBars: false,
      showEnemyInfo: false,
      allowExtraCameras: false,
      allowDebugMode: false,
    });

    // 1. Switch 7V7 -> 3V3 -> EVERY fairness rule resets to Solo 3V3 defaults (minimap = 2)
    const tabByLabel = (label: string) =>
      Array.from(fairnessSection.querySelectorAll('button[role="tab"]')).find((b) => b.textContent?.trim() === label)!;
    clickEl(tabByLabel('3V3'));
    expect(useAppStore.getState().arenaId).toBe('rmul2027_3v3');
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmul2027_3v3', false));
    expect(updateRulesSpy).toHaveBeenLastCalledWith(getDefaultLobbyRulesForMode('rmul2027_3v3', false));

    // Flip rules away from defaults again on 3V3, then switch 3V3 -> 7V7 -> EVERY rule resets to Solo 7V7 defaults
    for (const sw of Array.from(fairnessSection.querySelectorAll('button[role="switch"]'))) clickEl(sw);
    clickEl(tabByLabel('仅己方'));
    expect(useAppStore.getState().lobbyRules.minimapVisibility).toBe(1);
    expect(useAppStore.getState().lobbyRules.followHostRobotParams).toBe(true);

    clickEl(tabByLabel('7V7'));
    expect(useAppStore.getState().arenaId).toBe('rmuc2027_7v7');
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', false));

    // 2. Flip rules away from defaults again, then toggle 开启联机 ON -> resets to Online 7V7 defaults (minimap = 1)
    for (const sw of Array.from(fairnessSection.querySelectorAll('button[role="switch"]'))) clickEl(sw);
    clickEl(tabByLabel('关闭'));
    const enableMpSwitch = popover.querySelector('[data-enable-multiplayer-row] button[role="switch"]')!;
    await act(async () => {
      enableMpSwitch.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
      await Promise.resolve();
    });
    expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', true));
    expect(createRoomSpy).toHaveBeenCalledWith(expect.objectContaining({
      arenaId: 'rmuc2027_7v7',
      rules: getDefaultLobbyRulesForMode('rmuc2027_7v7', true),
      preserveArenaSession: true,
    }));
  });

  it('preserves live host and guest rules on allowJoin and rotation, resets only on arena or solo switch', async () => {
    const MockBc = createMockBcHub();
    const channelName = 'simmaster-wt45-room-defaults-sync';
    const hostIdSvc = new IdentityService({ storage: new InMemoryStorage() });
    const hostId = await hostIdSvc.createIdentity('HostWT45');
    const guestIdSvc = new IdentityService({ storage: new InMemoryStorage() });
    await guestIdSvc.createIdentity('GuestWT45');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: channelName,
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: channelName,
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    const hostSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
    });

    const settle = (ms = 80) => new Promise((r) => setTimeout(r, ms));

    try {
      useAppStore.getState().setIdentity(hostId);
      useAppStore.getState().setScreen('arena');
      useAppStore.getState().setArenaId('rmuc2027_7v7');
      bindMultiplayerStoreSync(hostMgr, undefined, hostSession);

      await hostMgr.hostRoom({
        roomName: 'WT45 Fairness Defaults Room',
        arenaId: 'rmuc2027_7v7',
        venueId: 'default_studio',
        format: '7V7',
        roomCode: '454545',
        broadcastInLobby: false,
      });
      await guestMgr.joinRoomByCode('454545');
      await settle(100);

      expect(useAppStore.getState().lobbyRules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', true));
      expect(guestMgr.getSnapshot().rules).toEqual(getDefaultLobbyRulesForMode('rmuc2027_7v7', true));

      mountElement(
        <HudRoomPanel inline defaultExpanded defaultTab="settings" session={hostSession} multiplayer={hostMgr} />,
      );
      const popover = document.body.querySelector('[data-room-popover]')!;
      const fairnessSection = popover.querySelector('[data-room-fairness-section]')!;
      const tabByLabel = (label: string) =>
        Array.from(fairnessSection.querySelectorAll('button[role="tab"]')).find((b) => b.textContent?.trim() === label)!;

      // Customize ALL fairness rules away from 7V7 online defaults via Host UI
      const customModifiedRules: LobbyRules = {
        allowDirectControl: true,
        allowManualSentryControl: true,
        followHostRobotParams: true,
        allowRobotUpright: true,
        minimapVisibility: 2,
        allowOverheadHealthBars: true,
        showEnemyInfo: true,
        allowExtraCameras: true,
        allowDebugMode: false,
      };
      act(() => {
        hostMgr.applyLobbyRules(customModifiedRules);
      });
      await settle(60);
      expect(useAppStore.getState().lobbyRules).toEqual(customModifiedRules);
      expect(guestMgr.getSnapshot().rules).toEqual(customModifiedRules);

      // 1. Host switches 7V7 -> 3V3 -> minimap becomes 关闭(0) & ALL rules reset to 3V3 online defaults on Host AND Guest!
      await act(async () => {
        tabByLabel('3V3').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await settle(80);
      });
      const expected3v3 = getDefaultLobbyRulesForMode('rmul2027_3v3', true);
      expect(expected3v3.minimapVisibility).toBe(0);
      expect(useAppStore.getState().arenaId).toBe('rmul2027_3v3');
      expect(useAppStore.getState().lobbyRules).toEqual(expected3v3);
      expect(hostMgr.getSnapshot().rules).toEqual(expected3v3);
      expect(guestMgr.getSnapshot().arenaId).toBe('rmul2027_3v3');
      expect(guestMgr.getSnapshot().rules).toEqual(expected3v3);

      // 2. Modify rules away from defaults on 3V3, then switch 3V3 -> 7V7 -> minimap becomes 仅己方(1) & all 4 control rules reset!
      act(() => {
        hostMgr.applyLobbyRules({
          allowDirectControl: false,
          allowManualSentryControl: true,
          followHostRobotParams: true,
          allowRobotUpright: true,
          minimapVisibility: 2,
          allowOverheadHealthBars: true,
          showEnemyInfo: true,
          allowExtraCameras: true,
        });
      });
      await settle(60);
      expect(guestMgr.getSnapshot().rules.minimapVisibility).toBe(2);
      expect(guestMgr.getSnapshot().rules.allowDirectControl).toBe(false);

      await act(async () => {
        tabByLabel('7V7').dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await settle(80);
      });
      const expected7v7 = getDefaultLobbyRulesForMode('rmuc2027_7v7', true);
      expect(expected7v7.minimapVisibility).toBe(1);
      expect(useAppStore.getState().arenaId).toBe('rmuc2027_7v7');
      expect(useAppStore.getState().lobbyRules).toEqual(expected7v7);
      expect(hostMgr.getSnapshot().rules).toEqual(expected7v7);
      expect(guestMgr.getSnapshot().arenaId).toBe('rmuc2027_7v7');
      expect(guestMgr.getSnapshot().rules).toEqual(expected7v7);

      // 3. Closing admission hides the listing, preserving gameplay rules and existing members.
      act(() => {
        hostMgr.applyLobbyRules({
          allowManualSentryControl: true,
          followHostRobotParams: true,
          allowRobotUpright: true,
          minimapVisibility: 2,
        });
      });
      await settle(60);
      expect(guestMgr.getSnapshot().rules.minimapVisibility).toBe(2);

      const custom = hostMgr.getSnapshot().rules;
      const mpSection = popover.querySelector('[data-room-multiplayer-section]')!;
      const mpSwitches = Array.from(mpSection.querySelectorAll<HTMLButtonElement>('button[role="switch"]'));
      expect(mpSwitches).toHaveLength(3);
      for (const enabled of [false, true]) {
        await act(async () => { mpSwitches[2].click(); await settle(80); });
        expect(hostMgr.getSnapshot().allowJoin).toBe(enabled);
        expect(mpSwitches[1].disabled).toBe(!enabled);
        expect(mpSwitches[1].getAttribute('aria-checked')).toBe('false');
        expect(useAppStore.getState().lobbyRules).toEqual(custom);
        expect(hostMgr.getSnapshot().rules).toEqual(custom);
        expect(guestMgr.getSnapshot().rules).toEqual(custom);
      }

      const input = mpSection.querySelector<HTMLInputElement>('[data-room-password-input]')!;
      const save = mpSection.querySelector<HTMLButtonElement>('[data-room-password-save]')!;
      expect(input.type).toBe('password');
      expect(save.disabled).toBe(true);
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, 'room-rotation');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      clickEl(mpSection.querySelector('[data-room-password-toggle]'));
      expect(input.type).toBe('text');
      await act(async () => {
        save.click();
        await vi.waitFor(() => expect(guestMgr.getSnapshot().hasPassword).toBe(true));
      });
      expect(input.value).toBe('');
      expect(input.type).toBe('password');
      expect(input.placeholder).toBeTruthy();
      await act(async () => {
        mpSection.querySelector<HTMLButtonElement>('[data-room-password-clear]')!.click();
        await vi.waitFor(() => expect(guestMgr.getSnapshot().hasPassword).toBe(false));
      });
      expect(input.placeholder).toBe('');
      expect(mpSection.querySelector('[data-room-password-clear]')).toBeNull();
      expect(guestMgr.getSnapshot().rules).toEqual(custom);
      expect(guestMgr.getSnapshot().status).toBe('connected');

      // 4. Switch back to Solo (关闭联机 -> 确认切回单机) -> Host store immediately becomes Solo defaults (minimap = 2)
      await act(async () => {
        mpSwitches[0].dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
        await Promise.resolve();
      });
      await act(async () => {
        popover.querySelector('[data-confirm-solo-btn]')!.dispatchEvent(
          new MouseEvent('click', { bubbles: true, cancelable: true }),
        );
        await settle(80);
      });
      const expectedSolo7v7 = getDefaultLobbyRulesForMode('rmuc2027_7v7', false);
      expect(expectedSolo7v7.minimapVisibility).toBe(2);
      expect(useAppStore.getState().currentRoom).toBeNull();
      expect(useAppStore.getState().lobbyRules).toEqual(expectedSolo7v7);
      expect(guestMgr.getSnapshot().status).toBe('idle');
    } finally {
      hostSession.dispose();
      await guestMgr.dispose();
      await hostMgr.dispose();
    }
  });
});
