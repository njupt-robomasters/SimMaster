// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { LobbyRules, RoomDirectoryEntry, RoomMemberView } from '@/contracts';
import { useAppStore } from '@/store';
import { HudRoomPanel, buildRoomTopologyModel } from '../HudRoomPanel';
import type { MeshEdgeHint } from '../room/meshTopologyAdapter';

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
  it('portals dropdown to document.body at z-[45] above HUD and below blocking modals, removing legacy solo toy / LAN split copy', () => {
    const host = mountElement(<HudRoomPanel inline />);
    clickEl(host.querySelector('[data-room-capsule-trigger]'));

    const popover = document.body.querySelector('[data-room-popover]') as HTMLElement | null;
    expect(popover).not.toBeNull();
    expect(popover!.parentElement).toBe(document.body);
    expect(popover!.className).toContain('z-[45]');
    expect(popover!.style.maxHeight).toBe('calc(100vh - 92px)');

    const text = popover!.textContent ?? '';
    expect(text).not.toContain('切换战车与席位');
    expect(text).not.toContain('局域网扫码加入');
    expect(text).not.toContain('Three.js');
    expect(text).not.toContain('IndexedDB');
    expect(text).not.toContain('simmaster://');
  });

  it('syncs all native fairness controls live for solo owner and enforces strict read-only gating for regular multiplayer peers', () => {
    const ruleSpy = vi.fn<(rules: LobbyRules) => void>();
    useAppStore.getState().registerCommands({ updateLobbyRules: ruleSpy });

    mountElement(<HudRoomPanel inline defaultExpanded defaultTab="settings" />);
    const popover = document.body.querySelector('[data-room-popover]')!;
    const text = popover.textContent ?? '';

    for (const label of [
      '允许游戏直控', '跟随房主战车参数', '允许手动控制哨兵', '允许一键扶正',
      '允许一键回出生点', '允许调试模式', '小地图可见性', '关闭', '仅己方',
      '全图可见', '头顶血条', '显示敌方信息', '允许额外视角',
    ]) {
      expect(text).toContain(label);
    }

    const switches = Array.from(popover.querySelectorAll('button[role="switch"]'));
    expect(switches).toHaveLength(9);
    const debugSwitch = switches[5];
    expect(debugSwitch.getAttribute('aria-checked')).toBe('false');
    clickEl(debugSwitch);
    expect(useAppStore.getState().lobbyRules.allowDebugMode).toBe(true);
    expect(ruleSpy).toHaveBeenCalledWith(expect.objectContaining({ allowDebugMode: true }));

    const allMapTab = Array.from(popover.querySelectorAll('button[role="tab"]')).find(
      (b) => b.textContent?.trim() === '全图可见'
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

  it('renders dedicated 房主与管理员 list and executes promote/revoke admin, transfer host, and kick actions', () => {
    const toggleAdminSpy = vi.fn();
    const transferHostSpy = vi.fn();
    const kickSpy = vi.fn();

    useAppStore.getState().setIdentity({
      version: 1, algorithm: 'Ed25519', publicPlayerId: '1000-0000-0001', displayName: 'HostRed3',
      publicKeyB64: 'pub', privateKeyB64: 'priv', identityCode: 'pem', createdAtIso: '2026-12-25T00:00:00.000Z',
    });
    useAppStore.getState().setCurrentRoom(SAMPLE_ROOM);
    useAppStore.getState().setRoomMembers(makeMembers());
    useAppStore.getState().registerCommands({ kickMember: kickSpy });

    mountElement(
      <HudRoomPanel inline defaultExpanded defaultTab="members" meshLinks={MULTI_HOP_LINKS}
        onToggleAdmin={toggleAdminSpy} onTransferHost={transferHostSpy} />
    );

    const popover = document.body.querySelector('[data-room-popover]')!;
    expect(popover.textContent).toContain('#654321');
    expect(popover.textContent).toContain('复制分享码');

    const adminList = popover.querySelector('[data-admin-association-list]')!;
    expect(adminList.textContent).toContain('房主与管理员');
    expect(adminList.querySelector('[data-admin-list-item="p-self"]')).not.toBeNull();
    expect(adminList.querySelector('[data-admin-list-item="p-relay"]')).toBeNull();

    // Promote BridgeRed4 -> appears in 房主与管理员 list
    const relayRow = popover.querySelector('[data-member-row="p-relay"]')!;
    const promoteBtn = Array.from(relayRow.querySelectorAll('button')).find((b) => b.textContent?.trim() === '设为管理员')!;
    clickEl(promoteBtn);
    expect(toggleAdminSpy).toHaveBeenCalledWith('p-relay', true);
    expect(adminList.querySelector('[data-admin-list-item="p-relay"]')).not.toBeNull();

    // Revoke BridgeRed4 from 房主与管理员 card
    const revokeBtn = Array.from(adminList.querySelector('[data-admin-list-item="p-relay"]')!.querySelectorAll('button')).find((b) => b.textContent?.includes('撤销'))!;
    clickEl(revokeBtn);
    expect(toggleAdminSpy).toHaveBeenCalledWith('p-relay', false);
    expect(adminList.querySelector('[data-admin-list-item="p-relay"]')).toBeNull();

    // Kick RemoteBlue7
    clickEl(popover.querySelector('[data-member-row="p-remote"] button[title="移出房间"]'));
    expect(kickSpy).toHaveBeenCalledWith('p-remote');
    expect(popover.querySelector('[data-member-row="p-remote"]')).toBeNull();

    // Transfer Host to BridgeRed4
    clickEl(popover.querySelector('[data-member-row="p-relay"] button[title="移交房主"]'));
    expect(transferHostSpy).toHaveBeenCalledWith('p-relay');
    expect(useAppStore.getState().currentRoom?.hostName).toBe('BridgeRed4');
    expect(useAppStore.getState().roomMembers.find((m) => m.peerId === 'p-relay')?.isOwner).toBe(true);
  });
});

describe('MeshTopologyWindow — LinkStateRouter Multi-Hop Paths, Controls & Bidirectional Linkage', () => {
  it('computes real LinkStateRouter multi-hop routes and renders independent z-[46] window with zoom, resize & bidirectional highlight', () => {
    const members = makeMembers();
    const model = buildRoomTopologyModel({ members, selfPeerId: 'p-self', meshLinks: MULTI_HOP_LINKS });
    expect(model.summary.modeLabel).toBe('多跳混合组网');
    expect(model.summary.directCount).toBe(1);
    expect(model.summary.multiHopCount).toBe(1);
    expect(model.linkBadges['p-self'].label).toBe('本机');
    expect(model.linkBadges['p-relay'].label).toBe('直连·LAN 12ms');
    expect(model.linkBadges['p-remote'].label).toBe('经[红4] 1跳 35ms');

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

    // Member -> Topology bidirectional highlight across BOTH multi-hop edges & relay hop
    clickEl(document.body.querySelector('[data-member-row="p-remote"]'));
    expect(document.body.querySelector('[data-member-row="p-remote"]')?.getAttribute('data-member-selected')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-node="p-remote"]')?.getAttribute('data-node-highlighted')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-node="p-relay"]')?.getAttribute('data-node-on-path')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-edge="p-relay|p-self"]')?.getAttribute('data-edge-highlighted')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-edge="p-relay|p-remote"]')?.getAttribute('data-edge-highlighted')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-edge-label="p-relay|p-remote"]')?.textContent).toBe('多跳 23ms');
    expect(topoWin!.querySelector('[data-topology-detail-bar]')?.textContent).toContain('经[红4] 1跳 35ms');

    // Topology -> Member bidirectional highlight
    clickEl(topoWin!.querySelector('[data-topology-node="p-relay"]'));
    expect(document.body.querySelector('[data-member-row="p-relay"]')?.getAttribute('data-member-selected')).toBe('true');
    expect(topoWin!.querySelector('[data-topology-detail-bar]')?.textContent).toContain('直连·LAN 12ms');
    expect(topoWin!.querySelector('[data-topology-detail-bar]')?.textContent).toContain('中继负载 1 流');

    // Closing HudRoomPanel dropdown keeps MeshTopologyWindow open independently
    clickEl(document.body.querySelector('button[aria-label="关闭房间面板"]'));
    expect(document.body.querySelector('[data-room-popover]')).toBeNull();
    expect(document.body.querySelector('[data-mesh-topology-window]')).not.toBeNull();

    // Pressing Escape closes MeshTopologyWindow
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    });
    expect(document.body.querySelector('[data-mesh-topology-window]')).toBeNull();
  });
});
