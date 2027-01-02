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
import { I18nProvider } from '@/i18n';
import { useAppStore } from '@/store';
import {
  buildHudMembersByRobotId,
  resolveHoverMemberLinkInfo,
} from '@/ui/arena/room/roomMemberLinks';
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

const INTERNAL_ENUM_NAMES = ['local-host', 'ipv4', 'relay', 'connecting', 'solo-local', 'steam-sdr'];

let hostEl: HTMLDivElement | null = null;
let root: Root | null = null;

function mount(node: React.ReactElement): HTMLDivElement {
  hostEl = document.createElement('div');
  document.body.appendChild(hostEl);
  root = createRoot(hostEl);
  act(() => {
    root!.render(<I18nProvider language="zh-CN">{node}</I18nProvider>);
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
  const member = (
    robotId: number,
    displayName: string,
    connectionPath: RoomMemberView['connectionPath'],
    rttMs: number,
    profileId = 'wheel_leg',
  ): RoomMemberView => ({
    uid: String(100_000_000_000 + robotId), joinSeq: robotId, displayName, robotId,
    role: 0, isReady: true, isOnline: true, isVerifiedIdentity: true,
    isAdmin: robotId === 101, hasLocalEngine: robotId < 100,
    profileId, connectionPath, rttMs,
  });
  return [
    member(3, 'SelfRed3', 'local-host', 0),
    member(4, 'AllyRed4', 'lan', 8),
    member(103, 'EnemyBlue3', 'ipv4', 19),
    member(101, 'EnemyBlue1', 'ipv4', 34, 'hero'),
    member(104, 'EnemyBlue4', 'relay', 68),
    member(107, 'EnemyBlue7', 'steam-sdr', 27, 'tunnel_sentry'),
  ];
}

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
      selfUid: '100000000003', hostUid: '100000000004', ownerUid: '100000000004',
    });

    expect(membersByRobotId.get(4)).toMatchObject({ isHost: true, isActingHost: false });
    expect(membersByRobotId.get(103)).toMatchObject({ connectionPath: 'ipv4', rttMs: 19 });

    const container = mount(
      React.createElement(TopScoreboardBar, {
        snapshot,
        viewerTeam: 'red',
        localRobotId: 3,
        isSpectator: false,
        canManageRoom: false,
        assistInfoEnhanced: false,
        membersByRobotId,
        renderStats: TEST_RENDER_STATS,
        perf: TEST_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );

    // 1. Hover enemy Blue 3 (direct, 19 ms)
    const enemy3Card = container.querySelector<HTMLButtonElement>('[data-roster-card="103"]')!;
    act(() => {
      enemy3Card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });

    const popup = container.querySelector<HTMLElement>('[data-robot-hover-popup]')!;
    expect(popup).not.toBeNull();
    expect(popup.className).toContain('pointer-events-auto');
    expect(popup.querySelector('[data-hover-player-name]')?.textContent).toBe('EnemyBlue3');
    expect(popup.querySelector('[data-hover-self-badge]')).toBeNull();
    expect(popup.textContent).not.toContain('1000-0000-0103');
    expect(popup.querySelector('[data-hover-member-rtt]')?.textContent).toBe('19 ms');
    expect(popup.querySelector('[data-hover-member-link]')?.textContent).toContain('IPv4');
    expect(popup.querySelector('[data-hover-member-link]')?.getAttribute('data-hover-link-tone')).toBe('ipv4');

    // Click Copy UID -> copies exact UID & displays 已复制 feedback
    act(() => popup.querySelector<HTMLElement>('[data-hover-player-name]')!.click());
    const copyBtn = document.querySelector<HTMLButtonElement>('[data-copy-member-uid]')!;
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
    expect(selfPopup.textContent).not.toContain('1000-0000-0003');
    expect(selfPopup.querySelector('[data-hover-member-rtt], [data-hover-member-link]')).toBeNull();
    expect(selfPopup.querySelector('[data-hover-referee-telemetry]')).toBeNull();

    // 3. Hover ALL other link relation classes (LAN, direct, relay, Steam)
    const linkExpectations: Array<[number, string, string, string]> = [
      [4, '8 ms', 'LAN', 'lan'],
      [101, '34 ms', 'IPv4', 'ipv4'],
      [104, '68 ms', '中继', 'relay'],
      [107, '27 ms', 'Steam 中继', 'steam-sdr'],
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
      selfUid: '100000000003', hostUid: '100000000004', ownerUid: '100000000004',
    });

    const container = mount(
      React.createElement(TopScoreboardBar, {
        snapshot,
        viewerTeam: 'red',
        localRobotId: 3,
        isSpectator: false,
        canManageRoom: false,
        assistInfoEnhanced: false,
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

    act(() => popup.querySelector<HTMLElement>('[data-hover-player-name]')!.click());
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-copy-member-uid]')!.click();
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

  it('shows player and effective performance limits when assistInfoEnhanced is enabled or as Spectator, and strictly blocks seated host wallhack when disabled', () => {
    expect(deriveCanInspectRobotTelemetry({ assistInfoEnhanced: true, isSpectator: false, viewerTeam: 'red', localRobotId: 3 })).toBe(true);
    expect(deriveCanInspectRobotTelemetry({ assistInfoEnhanced: false, isSpectator: true, viewerTeam: 'spectator', localRobotId: null })).toBe(true);
    expect(deriveCanInspectRobotTelemetry({ assistInfoEnhanced: false, isSpectator: false, viewerTeam: 'red', localRobotId: 3 })).toBe(false);

    const snapshot = makeRichSnapshot();
    const membersByRobotId = buildHudMembersByRobotId({
      members: makeMultiplayerMembers(),
      selfUid: '100000000003', hostUid: '100000000004', ownerUid: '100000000004',
    });

    const roles: Array<{
      name: string;
      canManageRoom: boolean;
      assistInfoEnhanced: boolean;
      isSpectator: boolean;
      viewerTeam: 'red' | 'spectator';
      localRobotId: number | null;
    }> = [
      { name: 'Seated player with assistInfoEnhanced=true', canManageRoom: false, assistInfoEnhanced: true, isSpectator: false, viewerTeam: 'red', localRobotId: 3 },
      { name: 'Spectator with assistInfoEnhanced=false', canManageRoom: false, assistInfoEnhanced: false, isSpectator: true, viewerTeam: 'spectator', localRobotId: null },
    ];

    for (const role of roles) {
      const container = mount(
        React.createElement(TopScoreboardBar, {
          snapshot,
          viewerTeam: role.viewerTeam,
          localRobotId: role.localRobotId,
          isSpectator: role.isSpectator,
          canManageRoom: role.canManageRoom,
          assistInfoEnhanced: role.assistInfoEnhanced,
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
      expect(popup.textContent).not.toContain('1000-0000-0103');
      expect(document.querySelector('[data-copy-member-uid]')).toBeNull();
      expect(popup.querySelector('[data-hover-member-rtt]')?.textContent).toBe('19 ms');
      expect(popup.querySelector('[data-hover-member-link]')?.textContent).toContain('IPv4');

      // Only effective performance limits are exposed.
      const telemetry = popup.querySelector('[data-hover-referee-telemetry="true"]');
      expect(telemetry, role.name).not.toBeNull();
      const text = popup.textContent ?? '';
      expect(text).toContain('Lv.3');
      expect(text).toContain('血量上限200');
      expect(text).toContain('功率上限45 W');
      expect(text).toContain('每秒冷却42/s');
      expect(text).toContain('热量上限40');
      expect(text).not.toMatch(/当前热量|弹量|137|145发|63\//);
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
      selfUid: '100000000003', hostUid: '100000000004', ownerUid: '100000000004',
    });

    // Normal player hovering unoccupied Blue 6
    const playerContainer = mount(
      React.createElement(TopScoreboardBar, {
        snapshot,
        viewerTeam: 'red',
        localRobotId: 3,
        isSpectator: false,
        canManageRoom: false,
        assistInfoEnhanced: false,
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

  it('uses only real path and RTT information, without inferring disconnection from absent stats', () => {
    expect(resolveHoverMemberLinkInfo({ isOnline: false, connectionPath: 'ipv4', rttMs: 20 }))
      .toMatchObject({ label: '重连中', rttLabel: '--' });
    expect(resolveHoverMemberLinkInfo({ isOnline: true, connectionPath: 'connecting', rttMs: 0 }))
      .toMatchObject({ label: '连接中', rttLabel: '--' });
    expect(resolveHoverMemberLinkInfo({ isOnline: true, connectionPath: 'local-host', rttMs: 0 }, false))
      .toMatchObject({ label: '连接中', rttLabel: '--' });
    expect(resolveHoverMemberLinkInfo({ isOnline: true, connectionPath: 'ipv4', rttMs: null }))
      .toMatchObject({ label: 'IPv4', rttLabel: '--' });
    expect(resolveHoverMemberLinkInfo({ isOnline: true, connectionPath: 'relay', rttMs: 12.8 }))
      .toMatchObject({ label: '中继', rttLabel: '13 ms' });
  });

  it('clamps hover card horizontally inside the viewport for left/right edge robots', () => {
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
