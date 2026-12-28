// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MatchStage,
  type MatchSnapshot,
  type RenderStats,
  type RoomMemberView,
  type SimPerformanceStats,
} from '@/contracts';
import { RefereeBuffKind, RefereeBuffSource, RefereeEngine2027 } from '@/sim';
import { useAppStore } from '@/store';
import {
  buildHudMembersByRobotId,
  buildRoomTopologyModel,
  resolveHoverMemberLinkInfo,
  type MeshEdgeHint,
} from '@/ui/arena/room/meshTopologyAdapter';
import { TopScoreboardBar, deriveCanInspectRobotTelemetry } from '../TopScoreboardBar';
import { HOVER_POPUP_WIDTH } from '../scoreboard/RobotHoverPopup';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEST_RENDER_STATS: RenderStats = {
  backendId: 'three-webgpu',
  backendBadge: 'WebGPU',
  gpuName: 'Test GPU',
  fps: 60,
  frameTimeMs: 16.6,
  drawCalls: 10,
  triangles: 4000,
  activeArenaId: 'rmuc2027_7v7',
};

const TEST_PERF: SimPerformanceStats = {
  worldTimeScale: 1,
  localRobotTimeScale: 1,
  physicsStepMs: 2,
  physicsHz: 200,
  isLocalSlowdownActive: false,
  engineBackend: 'mujoco-wasm',
};

const INTERNAL_ENUM_NAMES = [
  'local-host',
  'lan-direct',
  'ipv6-direct',
  'ipv4-stun',
  'turn-relay',
  'connecting',
  'solo-local',
  'multihop',
];

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(node);
  });
  return hostEl;
}

function makeRichSnapshot(): MatchSnapshot {
  const ref = new RefereeEngine2027('rmuc2027_7v7');
  ref.applyCommand('set-level', 103, 3);
  ref.addBuff(103, {
    kind: RefereeBuffKind.Defense,
    value: 0.5,
    remainingSeconds: 20,
    source: 'fortress',
    sourceCode: RefereeBuffSource.Fortress,
    isSustainedActive: false,
  });
  const base = ref.getSnapshot();
  return {
    ...base,
    stage: MatchStage.InProgress,
    robots: base.robots.map((r) =>
      r.robotId === 103
        ? {
            ...r,
            hp: 137,
            maxHp: 200,
            ammoRemaining: 145,
            currentHeat: 88,
            heatLimit: 40,
            coolingRate: 42,
            chassisPowerWatts: 63,
            chassisPowerLimitWatts: 45,
            isOnline: true,
            isAlive: true,
            hasParticipated: true,
          }
        : r.robotId === 106
          ? {
              ...r,
              isOnline: false,
              hasParticipated: false,
            }
          : r,
    ),
  };
}

function makeMultiplayerMembers(): RoomMemberView[] {
  return [
    {
      peerId: 'p-self',
      publicPlayerId: '100000000003',
      displayName: 'SelfRed3',
      role: 0,
      robotId: 3,
      profileId: 'wheel_leg',
      isReady: true,
      isOwner: false,
      isAdmin: false,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'local-host',
      rttMs: 0,
      hasLocalEngine: true,
    },
    {
      peerId: 'p-lan-ally',
      publicPlayerId: '1000-0000-0004',
      displayName: 'AllyRed4',
      role: 0,
      robotId: 4,
      profileId: 'wheel_leg',
      isReady: true,
      isOwner: true,
      isAdmin: true,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'lan-direct',
      rttMs: 8,
      hasLocalEngine: true,
    },
    {
      peerId: 'p-enemy-v6',
      publicPlayerId: '1000-0000-0103',
      displayName: 'EnemyBlue3',
      role: 0,
      robotId: 103,
      profileId: 'wheel_leg',
      isReady: true,
      isOwner: false,
      isAdmin: false,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'ipv6-direct',
      rttMs: 19,
      hasLocalEngine: false,
    },
    {
      peerId: 'p-enemy-v4',
      publicPlayerId: '1000-0000-0101',
      displayName: 'EnemyBlue1',
      role: 0,
      robotId: 101,
      profileId: 'hero',
      isReady: true,
      isOwner: false,
      isAdmin: true,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'ipv4-stun',
      rttMs: 34,
      hasLocalEngine: false,
    },
    {
      peerId: 'p-enemy-turn',
      publicPlayerId: '1000-0000-0104',
      displayName: 'EnemyBlue4',
      role: 0,
      robotId: 104,
      profileId: 'wheel_leg',
      isReady: true,
      isOwner: false,
      isAdmin: false,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'turn-relay',
      rttMs: 68,
      hasLocalEngine: false,
    },
    {
      peerId: 'p-enemy-multihop',
      publicPlayerId: '1000-0000-0107',
      displayName: 'EnemyBlue7',
      role: 0,
      robotId: 107,
      profileId: 'tunnel_sentry',
      isReady: true,
      isOwner: false,
      isAdmin: false,
      isOnline: true,
      isVerifiedIdentity: true,
      connectionPath: 'ipv6-direct',
      rttMs: 27,
      hasLocalEngine: false,
    },
  ];
}

const MULTI_HOP_MESH_LINKS: MeshEdgeHint[] = [
  { fromId: 'p-self', toId: 'p-lan-ally', rttMs: 8, transport: 'lan' },
  { fromId: 'p-self', toId: 'p-enemy-v6', rttMs: 19, transport: 'ipv6' },
  { fromId: 'p-self', toId: 'p-enemy-v4', rttMs: 34, transport: 'ipv4-direct' },
  { fromId: 'p-self', toId: 'p-enemy-turn', rttMs: 68, transport: 'turn' },
  // EnemyBlue7 only reachable via AllyRed4 (1-hop relay: 8 + 27 = 35 ms)
  { fromId: 'p-lan-ally', toId: 'p-enemy-multihop', rttMs: 27, transport: 'ipv6' },
];

beforeEach(() => {
  useAppStore.getState().resetStore();
  vi.useRealTimers();
});

afterEach(() => {
  if (root) {
    act(() => {
      root!.unmount();
    });
    root = null;
  }
  if (hostEl) {
    hostEl.remove();
    hostEl = null;
  }
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('WT-37: Robot Hover Card — Player/UID/Copy/RTT/Link Visibility & Strict Anti-Cheat Telemetry Gate', () => {
  it('shows normal seated player nickname, copyable UID, RTT & link relation on enemy/ally/self while STRICTLY hiding HP, heat, cooling, power, ammo, level & buffs', async () => {
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const snapshot = makeRichSnapshot();
    const members = makeMultiplayerMembers();
    const membersByRobotId = buildHudMembersByRobotId({
      members,
      localPublicPlayerId: '100000000003',
      activeMpSelfPeerId: 'p-self',
      meshLinks: MULTI_HOP_MESH_LINKS,
    });

    // Verify 1:1 parity with top-left topology model
    const topoModel = buildRoomTopologyModel({
      members,
      selfPeerId: 'p-self',
      meshLinks: MULTI_HOP_MESH_LINKS,
    });
    expect(membersByRobotId.get(107)?.linkBadge).toEqual(topoModel.linkBadges['p-enemy-multihop']);
    expect(membersByRobotId.get(103)?.linkBadge).toEqual(topoModel.linkBadges['p-enemy-v6']);

    const container = mount(
      React.createElement(TopScoreboardBar, {
        snapshot,
        viewerTeam: 'red',
        localRobotId: 3,
        isSpectator: false,
        canManageRoom: false,
        membersByRobotId,
        renderStats: TEST_RENDER_STATS,
        perf: TEST_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );

    // 1. Hover enemy Blue 3 (IPv6 direct, 19 ms)
    const enemy3Card = container.querySelector<HTMLButtonElement>('[data-roster-card="103"]')!;
    act(() => {
      enemy3Card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });

    const popup = container.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
    expect(popup).not.toBeNull();
    expect(popup.className).toContain('pointer-events-auto');
    expect(popup.querySelector('[data-hover-player-name]')?.textContent).toBe('EnemyBlue3');
    expect(popup.querySelector('[data-hover-self-badge]')).toBeNull();
    expect(popup.querySelector('[data-hover-member-uid]')?.textContent).toBe('1000-0000-0103');
    expect(popup.querySelector('[data-hover-member-rtt]')?.textContent).toBe('19 ms');
    expect(popup.querySelector('[data-hover-member-link]')?.textContent).toContain('IPv6 直连');
    expect(popup.querySelector('[data-hover-member-link]')?.getAttribute('data-hover-link-tone')).toBe('ipv6');

    // Click Copy UID -> copies exact UID & displays 已复制 feedback
    const copyBtn = popup.querySelector<HTMLButtonElement>('[data-hover-copy-uid]')!;
    expect(copyBtn).not.toBeNull();
    expect(copyBtn.textContent).toContain('复制');
    await act(async () => {
      copyBtn.click();
    });
    expect(writeTextMock).toHaveBeenCalledTimes(1);
    expect(writeTextMock).toHaveBeenCalledWith('1000-0000-0103');
    expect(copyBtn.textContent).toContain('已复制');

    // STRICT Anti-Cheat Privacy assertions: ZERO private combat telemetry or buffs!
    expect(popup.querySelector('[data-hover-referee-telemetry]')).toBeNull();
    const enemyText = popup.textContent ?? '';
    for (const forbidden of ['血量', '热量', '冷却', '功率', '弹量', '增益', 'Lv.', '137', '145', '88/40', '42/s', '63/45']) {
      expect(enemyText).not.toContain(forbidden);
    }
    for (const rawEnum of INTERNAL_ENUM_NAMES) {
      expect(enemyText).not.toContain(rawEnum);
    }

    // 2. Hover self Red 3 -> green 本机 badge, formatted 12-digit UID, <1 ms, 本机 link, still ZERO telemetry
    const selfCard = container.querySelector<HTMLButtonElement>('[data-roster-card="3"]')!;
    act(() => {
      selfCard.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const selfPopup = container.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
    expect(selfPopup.querySelector('[data-hover-player-name]')?.textContent).toBe('SelfRed3');
    expect(selfPopup.querySelector('[data-hover-self-badge]')?.textContent).toBe('本机');
    expect(selfPopup.querySelector('[data-hover-member-uid]')?.textContent).toBe('1000-0000-0003');
    expect(selfPopup.querySelector('[data-hover-member-rtt]')?.textContent).toBe('<1 ms');
    expect(selfPopup.querySelector('[data-hover-member-link]')?.textContent).toContain('本机');
    expect(selfPopup.querySelector('[data-hover-referee-telemetry]')).toBeNull();

    // 3. Hover ALL other link relation classes (LAN, P2P IPv4, TURN, Multi-hop)
    const linkExpectations: Array<[number, string, string, string]> = [
      [4, '8 ms', '局域网直连', 'lan'],
      [101, '34 ms', 'P2P 直连', 'ipv4'],
      [104, '68 ms', '中继', 'relay'],
      [107, '35 ms', '中继', 'multihop'],
    ];
    for (const [robotId, expectedRtt, expectedRelation, expectedTone] of linkExpectations) {
      const card = container.querySelector<HTMLButtonElement>(`[data-roster-card="${robotId}"]`)!;
      act(() => {
        card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const p = container.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
      expect(p.querySelector('[data-hover-member-rtt]')?.textContent).toBe(expectedRtt);
      expect(p.querySelector('[data-hover-member-link]')?.textContent).toBe(expectedRelation);
      expect(p.querySelector('[data-hover-member-link]')?.getAttribute('data-hover-link-tone')).toBe(expectedTone);
      expect(p.querySelector('[data-hover-referee-telemetry]')).toBeNull();
      for (const rawEnum of INTERNAL_ENUM_NAMES) {
        expect(p.textContent ?? '').not.toContain(rawEnum);
      }
    }
  });

  it('keeps hover card open via 180ms leave debounce when moving pointer onto popup to click Copy UID, then closes cleanly after leaving popup', async () => {
    vi.useFakeTimers();
    const writeTextMock = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      value: { writeText: writeTextMock },
      configurable: true,
    });

    const snapshot = makeRichSnapshot();
    const membersByRobotId = buildHudMembersByRobotId({
      members: makeMultiplayerMembers(),
      localPublicPlayerId: '100000000003',
      activeMpSelfPeerId: 'p-self',
      meshLinks: MULTI_HOP_MESH_LINKS,
    });

    const container = mount(
      React.createElement(TopScoreboardBar, {
        snapshot,
        viewerTeam: 'red',
        localRobotId: 3,
        isSpectator: false,
        canManageRoom: false,
        membersByRobotId,
        renderStats: TEST_RENDER_STATS,
        perf: TEST_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );

    const card = container.querySelector<HTMLButtonElement>('[data-roster-card="103"]')!;
    act(() => {
      card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    expect(container.querySelector('[data-robot-hover-popup]')).not.toBeNull();

    // Pointer leaves roster card toward hover popup -> must NOT disappear immediately!
    act(() => {
      card.dispatchEvent(new MouseEvent('mouseout', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    const popup = container.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
    expect(popup).not.toBeNull();

    // Pointer enters hover popup -> cancels close timer permanently while hovered
    act(() => {
      popup.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(container.querySelector('[data-robot-hover-popup]')).not.toBeNull();

    // Click Copy UID while hovering popup
    await act(async () => {
      container.querySelector<HTMLButtonElement>('[data-hover-copy-uid]')!.click();
    });
    expect(writeTextMock).toHaveBeenCalledWith('1000-0000-0103');

    // Leave popup -> closes cleanly after debounce window
    act(() => {
      container.querySelector<HTMLElement>('[data-robot-hover-popup]')!.dispatchEvent(
        new MouseEvent('mouseout', { bubbles: true }),
      );
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(container.querySelector('[data-robot-hover-popup]')).toBeNull();
  });

  it('shows BOTH player/UID/RTT/link AND full referee telemetry (HP, ammo, power, heat, cooling) with ZERO buffs for Host, Admin, and Spectator', () => {
    expect(deriveCanInspectRobotTelemetry({ canManageRoom: true, isSpectator: false, viewerTeam: 'red', localRobotId: 3 })).toBe(true);
    expect(deriveCanInspectRobotTelemetry({ canManageRoom: false, isSpectator: true, viewerTeam: 'spectator', localRobotId: null })).toBe(true);
    expect(deriveCanInspectRobotTelemetry({ canManageRoom: false, isSpectator: false, viewerTeam: 'red', localRobotId: 3 })).toBe(false);

    const snapshot = makeRichSnapshot();
    const membersByRobotId = buildHudMembersByRobotId({
      members: makeMultiplayerMembers(),
      localPublicPlayerId: '100000000003',
      activeMpSelfPeerId: 'p-self',
      meshLinks: MULTI_HOP_MESH_LINKS,
    });

    const roles: Array<{
      name: string;
      canManageRoom: boolean;
      isSpectator: boolean;
      viewerTeam: 'red' | 'spectator';
      localRobotId: number | null;
    }> = [
      { name: 'Host / Admin', canManageRoom: true, isSpectator: false, viewerTeam: 'red', localRobotId: 3 },
      { name: 'Spectator', canManageRoom: false, isSpectator: true, viewerTeam: 'spectator', localRobotId: null },
    ];

    for (const role of roles) {
      const container = mount(
        React.createElement(TopScoreboardBar, {
          snapshot,
          viewerTeam: role.viewerTeam,
          localRobotId: role.localRobotId,
          isSpectator: role.isSpectator,
          canManageRoom: role.canManageRoom,
          membersByRobotId,
          renderStats: TEST_RENDER_STATS,
          perf: TEST_PERF,
          collapsed: false,
          onToggleCollapse: () => {},
        }),
      );

      const card = container.querySelector<HTMLButtonElement>('[data-roster-card="103"]')!;
      act(() => {
        card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const popup = container.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
      expect(popup, role.name).not.toBeNull();

      // Player & network section present
      expect(popup.querySelector('[data-hover-player-name]')?.textContent).toBe('EnemyBlue3');
      expect(popup.querySelector('[data-hover-member-uid]')?.textContent).toBe('1000-0000-0103');
      expect(popup.querySelector('[data-hover-copy-uid]')).not.toBeNull();
      expect(popup.querySelector('[data-hover-member-rtt]')?.textContent).toBe('19 ms');
      expect(popup.querySelector('[data-hover-member-link]')?.textContent).toContain('IPv6 直连');

      // Referee telemetry section present with HP, Ammo, Power, Heat, Cooling — and ZERO buffs!
      const telemetry = popup.querySelector('[data-hover-referee-telemetry="true"]');
      expect(telemetry, role.name).not.toBeNull();
      const text = popup.textContent ?? '';
      expect(text).toContain('Lv.3');
      expect(text).toContain('血量 137/200');
      expect(text).toContain('弹量 145发');
      expect(text).toContain('功率 63/45W');
      expect(text).toContain('热量 88/40');
      expect(text).toContain('冷却 42/s');
      expect(text).not.toContain('增益');

      act(() => {
        root!.unmount();
      });
      root = null;
      hostEl!.remove();
      hostEl = null;
    }
  });

  it('renders clean unoccupied state without crashing and respects telemetry gate', () => {
    const snapshot = makeRichSnapshot();
    const membersByRobotId = buildHudMembersByRobotId({
      members: makeMultiplayerMembers(),
      localPublicPlayerId: '100000000003',
      activeMpSelfPeerId: 'p-self',
      meshLinks: MULTI_HOP_MESH_LINKS,
    });

    // Normal player hovering unoccupied Blue 6
    const playerContainer = mount(
      React.createElement(TopScoreboardBar, {
        snapshot,
        viewerTeam: 'red',
        localRobotId: 3,
        isSpectator: false,
        canManageRoom: false,
        membersByRobotId,
        renderStats: TEST_RENDER_STATS,
        perf: TEST_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    const blue6Card = playerContainer.querySelector<HTMLButtonElement>('[data-roster-card="106"]')!;
    act(() => {
      blue6Card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const popup = playerContainer.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
    expect(popup).not.toBeNull();
    const unocc = popup.querySelector<HTMLElement>('[data-hover-unoccupied="true"]');
    expect(unocc?.textContent).toBe('暂无操作手');
    expect(unocc?.className).not.toContain('border');
    expect(popup.textContent).not.toContain('未登录（空闲席位）');
    expect(popup.querySelector('[data-hover-seat-status]')?.textContent).toBe('空闲');
    expect(popup.querySelector('[data-hover-copy-uid]')).toBeNull();
    expect(popup.querySelector('[data-hover-referee-telemetry]')).toBeNull();

    act(() => {
      root!.unmount();
    });
    root = null;
    hostEl!.remove();
    hostEl = null;

    // Host/Spectator hovering unoccupied Blue 6 goes straight from header (`空闲`) to stats with ZERO unoccupied box
    const specContainer = mount(
      React.createElement(TopScoreboardBar, {
        snapshot,
        viewerTeam: 'spectator',
        localRobotId: null,
        isSpectator: true,
        canManageRoom: true,
        membersByRobotId,
        renderStats: TEST_RENDER_STATS,
        perf: TEST_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    const specBlue6Card = specContainer.querySelector<HTMLButtonElement>('[data-roster-card="106"]')!;
    act(() => {
      specBlue6Card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const specPopup = specContainer.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
    expect(specPopup).not.toBeNull();
    expect(specPopup.querySelector('[data-hover-seat-status]')?.textContent).toBe('空闲');
    expect(specPopup.querySelector('[data-hover-unoccupied]')).toBeNull();
    expect(specPopup.textContent).not.toContain('未登录（空闲席位）');
    const telemetry = specPopup.querySelector<HTMLElement>('[data-hover-referee-telemetry="true"]');
    expect(telemetry).not.toBeNull();
    expect(telemetry!.className).not.toContain('border-t');
  });

  it('never uses a diagnostic path or relay peer id for the player-facing relation', () => {
    const link = resolveHoverMemberLinkInfo({
      isOnline: true, rttMs: 12,
      linkBadge: {
        tone: 'multihop', rttMs: 37, relayCount: 2, label: '经[sm_internal] 2跳 37ms',
        color: '#fff', bg: '#000', border: '#ddd',
      },
    });
    expect(link.relationLabel).toBe('中继');
    expect(link.rttText).toBe('37 ms');
    expect(resolveHoverMemberLinkInfo({ connectionPath: 'turn-relay' }).relationLabel).toBe('中继');
  });

  it('clamps hover card horizontally inside the viewport for left/right edge robots and formats offline/connecting/unreachable states cleanly', () => {
    // Link relation edge cases: offline, connecting, unreachable
    const offlineDisp = resolveHoverMemberLinkInfo({ isOnline: false, connectionPath: 'ipv4-stun', rttMs: 20 });
    expect(offlineDisp.relationLabel).toBe('离线');
    expect(offlineDisp.rttText).toBe('--');

    const connectingDisp = resolveHoverMemberLinkInfo({ isOnline: true, connectionPath: 'connecting', rttMs: -1 });
    expect(connectingDisp.relationLabel).toBe('连接中');
    expect(connectingDisp.rttText).toBe('--');

    const unreachableDisp = resolveHoverMemberLinkInfo({
      isOnline: true,
      connectionPath: 'ipv4-stun',
      rttMs: -1,
      linkBadge: { label: '重连中', tone: 'offline', color: '#FCA5A5', bg: 'rgba(230,57,70,0.16)', border: 'rgba(230,57,70,0.45)', rttMs: null, relayCount: 0 },
    });
    expect(unreachableDisp.relationLabel).toBe('未直连');
    expect(unreachableDisp.rttText).toBe('--');

    // Viewport horizontal clamping on left edge (Red 7) and right edge (Blue 7)
    const origW = window.innerWidth;
    const origH = window.innerHeight;
    try {
      Object.defineProperty(window, 'innerWidth', { value: 1280, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: 720, configurable: true });

      const snapshot = makeRichSnapshot();
      const container = mount(
        React.createElement(TopScoreboardBar, {
          snapshot,
          viewerTeam: 'red',
          localRobotId: 3,
          isSpectator: false,
          canManageRoom: false,
          renderStats: TEST_RENDER_STATS,
          perf: TEST_PERF,
          collapsed: false,
          onToggleCollapse: () => {},
        }),
      );

      const red7Card = container.querySelector<HTMLButtonElement>('[data-roster-card="7"]')!;
      vi.spyOn(red7Card, 'getBoundingClientRect').mockReturnValue({
        left: 0, right: 104, top: 80, bottom: 152, width: 104, height: 72, x: 0, y: 80, toJSON: () => ({}),
      });
      act(() => {
        red7Card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const leftPos = Number.parseFloat(
        container.querySelector<HTMLElement>('[data-robot-hover-popup]')!.style.left,
      );
      expect(leftPos).toBeGreaterThanOrEqual(10);

      const blue7Card = container.querySelector<HTMLButtonElement>('[data-roster-card="107"]')!;
      vi.spyOn(blue7Card, 'getBoundingClientRect').mockReturnValue({
        left: 1176, right: 1280, top: 80, bottom: 152, width: 104, height: 72, x: 1176, y: 80, toJSON: () => ({}),
      });
      act(() => {
        blue7Card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const rightPos = Number.parseFloat(
        container.querySelector<HTMLElement>('[data-robot-hover-popup]')!.style.left,
      );
      expect(rightPos + HOVER_POPUP_WIDTH).toBeLessThanOrEqual(1280 - 10);
    } finally {
      Object.defineProperty(window, 'innerWidth', { value: origW, configurable: true });
      Object.defineProperty(window, 'innerHeight', { value: origH, configurable: true });
    }
  });
});
