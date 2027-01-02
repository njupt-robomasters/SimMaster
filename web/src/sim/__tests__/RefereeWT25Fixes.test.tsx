// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RenderStats, RoomMemberView, SimPerformanceStats } from '@/contracts';
import { derivePenaltyScreenState } from '@/app/ArenaViewportController';
import { registerRuntimeCommands } from '@/app/runtime/RuntimeCommandRegistrar';
import { formatRefereeNotice } from '@/i18n/formatRefereeNotice';
import { InputAdapter } from '@/input';
import {
  MATCH_STAGE,
  RefereeBuffKind,
  RefereeBuffSource,
  RefereeEngine2027,
  WebLocalSession,
} from '@/sim';
import { useAppStore } from '@/store';
import { buildHudMembersByRobotId } from '@/ui/arena/room/roomMemberLinks';
import { getRosterForArena } from '@/ui/hud/hudUtils';
import { SupplyExchangeModals } from '@/ui/hud/overlays/SupplyExchangeModals';
import { RobotPrecisionRefereeMenu } from '@/ui/hud/scoreboard/RobotPrecisionRefereeMenu';
import { ScoreboardPopovers } from '@/ui/hud/scoreboard/ScoreboardPopovers';
import { deriveCanInspectRobotTelemetry, TopScoreboardBar } from '@/ui/hud/TopScoreboardBar';

beforeEach(() => {
  const language = vi.spyOn(navigator, 'language', 'get').mockReturnValue('zh-CN');
  return () => language.mockRestore();
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const TEST_RENDER_STATS: RenderStats = {
  backendId: 'three-webgpu',
  backendBadge: 'WebGPU',
  gpuName: 'Test GPU',
  fps: 60,
  frameTimeMs: 16.6,
  drawCalls: 12,
  triangles: 5000,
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
  useAppStore.getState().resetStore();
});

describe('WT-25: 1. 3rd Yellow Card Immediate Red Card Ejection & No Red-Card Vision Shield', () => {
  it('immediately escalates 3rd yellow card to Red Card ejection, clears active yellow screen block, and emits red_card event', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.skipToStage(MATCH_STAGE.InProgress);
    ref.drainEvents();

    // Yellow #1 -> 5s screen shield, alive, yellowCards = 1
    expect(ref.issueYellowCard(3)).toBe(true);
    let r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.yellowCards).toBe(1);
    expect(r3.isRedCardEjected).toBe(false);
    expect(r3.isAlive).toBe(true);
    expect(r3.screenBlockSeconds).toBeCloseTo(5.0, 5);
    expect(derivePenaltyScreenState(r3)).toMatchObject({ kind: 'yellow', yellowCards: 1 });

    // Yellow #2 while shield still active -> accumulates screen shield, alive, yellowCards = 2
    expect(ref.issueYellowCard(3)).toBe(true);
    r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.yellowCards).toBe(2);
    expect(r3.isRedCardEjected).toBe(false);
    expect(r3.isAlive).toBe(true);
    expect(r3.screenBlockSeconds).toBeGreaterThan(5.0);
    expect(derivePenaltyScreenState(r3)).toMatchObject({ kind: 'yellow', yellowCards: 2 });

    // Yellow #3 immediately escalates to Red Card ejection & clears yellow vision shield to 0!
    ref.drainEvents();
    const preSnap = ref.getSnapshot();
    expect(ref.issueYellowCard(3)).toBe(true);
    const postSnap = ref.getSnapshot();
    r3 = postSnap.robots.find((r) => r.robotId === 3)!;
    expect(r3.yellowCards).toBe(3);
    expect(r3.isRedCardEjected).toBe(true);
    expect(r3.isAlive).toBe(false);
    expect(r3.hp).toBe(0);
    expect(r3.screenBlockSeconds).toBe(0);

    const events = ref.drainEvents();
    expect(events.some((e) => e.code === 'red_card')).toBe(true);
    expect(events.some((e) => e.code === 'yellow_card')).toBe(false);

    // Red Card produces non-blocking grayscale `ServerKillMask` (`kind: 'red'`, `remainingSeconds: 0`), NEVER a yellow screen block!
    expect(derivePenaltyScreenState(r3)).toMatchObject({
      kind: 'red',
      offenderLabel: 'R3',
      remainingSeconds: 0,
      yellowCards: 3,
    });
    expect(derivePenaltyScreenState({ ...r3, screenBlockSeconds: 5.0 })).toMatchObject({
      kind: 'red',
      remainingSeconds: 0,
    });

    // Notice formatter reflects 3rd yellow -> Red Card escalation with unified 裁判指令 prefix
    const noticeZh = formatRefereeNotice('yellow-card', 3, undefined, {
      snapshot: postSnap,
      preSnapshot: preSnap,
      language: 'zh-CN',
    });
    expect(noticeZh?.kind).toBe('warning');
    expect(noticeZh?.message).toBe('裁判指令：红 3 步兵 累计 3 次黄牌，已红牌罚下');
    const noticeEn = formatRefereeNotice('yellow-card', 3, undefined, {
      snapshot: postSnap,
      preSnapshot: preSnap,
      language: 'en-US',
    });
    expect(noticeEn?.message).toBe('Referee: Red 3 Infantry reached 3 yellow cards and was ejected by red card');
  });
});

describe('WT-25: 2. Spectator Key Gate (O/H/I/F/N Completely Ignored When Not Logged Into Any Robot)', () => {
  it('completely ignores O, H, I, F, N, Y, F1, R keys and touch actions in InputAdapter when isLoggedInPlayer is false', () => {
    const onOpenSupply = vi.fn();
    const onOpenRemoteExchange = vi.fn();
    const onOpenBuyRespawn = vi.fn();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const onAction = vi.fn();
    const onRuneHoldProgress = vi.fn();
    const onOpenPlayerSettings = vi.fn();
    const onCycleSpectatorTarget = vi.fn();

    const adapter = new InputAdapter({
      isLoggedInPlayer: false,
      robotActiveOnline: false,
      initialCameraMode: 3,
      canActivatePowerRune: true,
      callbacks: {
        onOpenSupply,
        onOpenRemoteExchange,
        onOpenBuyRespawn,
        onConfirm,
        onCancel,
        onAction,
        onRuneHoldProgress,
        onOpenPlayerSettings,
        onCycleSpectatorTarget,
      },
    });

    // Spectator presses O, H, I, F (held > 1s), N, Y, F1, R -> complete no-op!
    adapter.injectKeyDown('KeyO', 100);
    adapter.injectKeyDown('KeyH', 120);
    adapter.injectKeyDown('KeyI', 140);
    adapter.injectKeyDown('KeyN', 160);
    adapter.injectKeyDown('KeyY', 180);
    adapter.injectKeyDown('F1', 200);
    adapter.injectKeyDown('KeyR', 220);
    adapter.injectKeyDown('KeyF', 300);
    adapter.poll(1 / 60, 1500);
    adapter.injectKeyUp('KeyF');
    adapter.triggerTouchAction('buy-ammo');
    adapter.triggerTouchAction('buy-hp');
    adapter.triggerTouchAction('trigger-power-rune');

    expect(onOpenSupply).not.toHaveBeenCalled();
    expect(onOpenRemoteExchange).not.toHaveBeenCalled();
    expect(onOpenBuyRespawn).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(onAction).not.toHaveBeenCalled();
    expect(onRuneHoldProgress).not.toHaveBeenCalled();

    // Spectator-allowed keys (P and Tab) continue working normally
    adapter.injectKeyDown('KeyP', 1600);
    adapter.injectKeyDown('Tab', 1620);
    expect(onOpenPlayerSettings).toHaveBeenCalledTimes(1);
    expect(onCycleSpectatorTarget).toHaveBeenCalledTimes(1);
  });

  it('never renders SupplyExchangeModals for spectator viewers and ignores programmatic sendPlayerAction when robotId <= 0', async () => {
    const session = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      autoRunLoop: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 0,
    });
    await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0, 3);
    const initialGoldRed = session.getLatestMatchSnapshot().redGold;
    const initialGoldBlue = session.getLatestMatchSnapshot().blueGold;

    useAppStore.getState().setSelectedTeam('spectator');
    useAppStore.getState().setSelectedRobotId(0);

    const sendPlayerActionIntent = vi.fn();
    registerRuntimeCommands({
      session,
      assets: {} as never,
      multiplayer: {
        getSnapshot: () => ({
          roomCode: '123456',
          status: 'connected',
          isHost: false,
          rules: useAppStore.getState().lobbyRules,
        }),
        sendPlayerActionIntent,
        getAuthorityFence: () => ({ metaRevision: 1, arenaEpoch: 1 }),
        publishAuthoritativeMatchTick: vi.fn(),
        bumpArenaEpoch: vi.fn(),
      } as never,
      engineBridge: {} as never,
      registerCustomPackage: () => {},
      switchArenaPreview: async () => {},
      startSoloSession: async () => {},
      joinRoomByCode: async () => {},
    });

    // Programmatic actions while spectating MUST be complete no-ops with zero gold mutation & zero intents
    const cmds = useAppStore.getState().commands;
    cmds.sendPlayerAction?.('buy-ammo', 100);
    cmds.sendPlayerAction?.('buy-hp');
    cmds.sendPlayerAction?.('remote-ammo', 100);
    cmds.sendPlayerAction?.('trigger-power-rune');
    cmds.sendPlayerAction?.('upright-robot');
    session.sendPlayerAction('buy-ammo', 100);
    session.sendPlayerAction('buy-hp');

    expect(sendPlayerActionIntent).not.toHaveBeenCalled();
    expect(session.getLatestMatchSnapshot().redGold).toBe(initialGoldRed);
    expect(session.getLatestMatchSnapshot().blueGold).toBe(initialGoldBlue);
    expect(useAppStore.getState().toastNotifications).toHaveLength(0);

    // SupplyExchangeModals renders null for spectator even if activeModal is forced
    const snap = session.getLatestMatchSnapshot();
    const container = mount(
      React.createElement(SupplyExchangeModals, {
        snapshot: snap,
        robot: undefined,
        viewerTeam: 'spectator',
        activeModal: 'ammo',
      }),
    );
    expect(container.innerHTML).toBe('');

    session.dispose();
  });
});

describe('WT-25: 3. Referee set-level Revives Dead/Ejected Robot & Refills HP to 100% of New maxHp', () => {
  it('tops up partial HP to full new maxHp on level up/down and revives dead or red-carded robots cleanly', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.skipToStage(MATCH_STAGE.InProgress);

    // 1. Damaged alive robot -> set-level 5 sets maxHp=300 AND hp=300
    ref.applyCommand('set_hp', 3, 75);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)?.hp).toBe(75);
    ref.applyCommand('set-level', 3, 5);
    let r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.level).toBe(5);
    expect(r3.maxHp).toBe(300);
    expect(r3.hp).toBe(300);
    expect(r3.isAlive).toBe(true);

    // 2. Dead robot (0 HP, respawn countdown active) -> set-level 4 immediately revives at full HP (275/275)
    ref.applyCommand('set_hp', 3, 0);
    const deadPreSnap = ref.getSnapshot();
    expect(deadPreSnap.robots.find((r) => r.robotId === 3)?.isAlive).toBe(false);
    expect(deadPreSnap.robots.find((r) => r.robotId === 3)?.respawnRemainingSeconds).toBeGreaterThan(0);

    ref.applyCommand('set-level', 3, 4);
    const revivedPostSnap = ref.getSnapshot();
    r3 = revivedPostSnap.robots.find((r) => r.robotId === 3)!;
    expect(r3.level).toBe(4);
    expect(r3.isAlive).toBe(true);
    expect(r3.hp).toBe(r3.maxHp);
    expect(r3.respawnRemainingSeconds).toBe(0);
    expect(r3.weaknessRemainingSeconds).toBe(0);

    // Notice clearly reports referee command + revival + full HP
    const revivedNotice = formatRefereeNotice('set-level', 3, 4, {
      snapshot: revivedPostSnap,
      preSnapshot: deadPreSnap,
      language: 'zh-CN',
    });
    expect(revivedNotice?.message).toBe(`裁判指令：红 3 步兵 等级已调至 Lv.4（已复活并回满血量至 ${r3.maxHp}）`);

    // 3. Red-card ejected robot -> set-level 3 cleanly clears ejection & revives at full HP
    ref.issueRedCard(3);
    expect(ref.getSnapshot().robots.find((r) => r.robotId === 3)?.isRedCardEjected).toBe(true);
    ref.applyCommand('set-level', 3, 3);
    r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.level).toBe(3);
    expect(r3.isRedCardEjected).toBe(false);
    expect(r3.isAlive).toBe(true);
    expect(r3.yellowCards).toBe(0);
    expect(r3.hp).toBe(r3.maxHp);
  });
});

describe('WT-25: 4. Robot Hover Info Card Privacy Gate & Zero Buffs Display', () => {
  it('removes all buff (增益) readout from RobotHoverPopup and enforces strict Host/Admin/Spectator/Solo permission gate', () => {
    const ref = new RefereeEngine2027('rmuc2027_7v7');
    ref.addBuff(3, {
      kind: RefereeBuffKind.Defense,
      value: 0.5,
      remainingSeconds: 20,
      source: 'fortress',
      sourceCode: RefereeBuffSource.Fortress,
      isSustainedActive: false,
    });
    const snapshot = ref.getSnapshot();
    const red3Meta = getRosterForArena('rmuc2027_7v7', 'red').find((m) => m.robotId === 3)!;

    // Permission helper truth table (Role Vision Iron Law: seated players obey assistInfoEnhanced; spectators ALWAYS full vision)
    expect(deriveCanInspectRobotTelemetry({ assistInfoEnhanced: true, isSpectator: false, viewerTeam: 'red', localRobotId: 3 })).toBe(true);
    expect(deriveCanInspectRobotTelemetry({ assistInfoEnhanced: false, isSpectator: true, viewerTeam: 'spectator', localRobotId: null })).toBe(true); // MP Spectator ignores switch
    expect(deriveCanInspectRobotTelemetry({ assistInfoEnhanced: false, isSpectator: false, viewerTeam: 'red', localRobotId: 3 })).toBe(false); // Seated player (including host/admin) strictly obeys switch!
    expect(deriveCanInspectRobotTelemetry({ assistInfoEnhanced: false, isSpectator: false, viewerTeam: 'blue', localRobotId: 103 })).toBe(false);

    // 1. Enhanced vision / spectator sees hover popup with Power & Heat, and ZERO "增益" display
    const hostContainer = mount(
      React.createElement(ScoreboardPopovers, {
        snapshot,
        canManageRoom: true,
        canInspectTelemetry: true,
        localRobotId: 3,
        hoverInfo: { meta: red3Meta, pos: { left: 120, top: 100 } },
        ctxMenu: null,
        valEditor: null,
        roundEditor: null,
        onCloseCtxMenu: () => {},
        onCloseValEditor: () => {},
        onCloseRoundEditor: () => {},
        onValDraftChange: () => {},
        onCommitValEditor: () => {},
        onRoundEditorChange: () => {},
        onCommitRoundEditor: () => {},
      }),
    );
    const hostPopup = hostContainer.querySelector('[data-robot-hover-popup]');
    expect(hostPopup).not.toBeNull();
    expect(hostPopup!.textContent).toMatch(/功率上限|Power limit/);
    expect(hostPopup!.textContent).toMatch(/每秒冷却|Cooling rate/);
    expect(hostPopup!.textContent).toMatch(/热量上限|Heat limit/);
    expect(hostPopup!.textContent).not.toContain('增益');
    act(() => root!.unmount());
    root = null;
    hostEl!.remove();
    hostEl = null;

    // 2. Multiplayer Spectator (`canManageRoom: false`, `localRobotId: null`) sees hover popup (also with ZERO 增益)
    const specContainer = mount(
      React.createElement(TopScoreboardBar, {
        snapshot,
        viewerTeam: 'spectator',
        localRobotId: null,
        isSpectator: true,
        canManageRoom: false,
        renderStats: TEST_RENDER_STATS,
        perf: TEST_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    const specCard = specContainer.querySelector<HTMLButtonElement>('[data-roster-card="3"]')!;
    act(() => {
      specCard.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
    });
    const specPopup = specContainer.querySelector('[data-robot-hover-popup]');
    expect(specPopup).not.toBeNull();
    expect(specPopup!.textContent).not.toContain('增益');
    act(() => root!.unmount());
    root = null;
    hostEl!.remove();
    hostEl = null;

    // 3. Seated player (even host/admin!) with assistInfoEnhanced=false
    // DOES see hover card (for player identity/UID/RTT/link), while STRICTLY hiding ALL private combat telemetry & buffs!
    const playerContainer = mount(
      React.createElement(TopScoreboardBar, {
        snapshot,
        viewerTeam: 'red',
        localRobotId: 3,
        isSpectator: false,
        canManageRoom: false,
        assistInfoEnhanced: false,
        renderStats: TEST_RENDER_STATS,
        perf: TEST_PERF,
        collapsed: false,
        onToggleCollapse: () => {},
      }),
    );
    for (const rid of ['3', '103']) {
      const card = playerContainer.querySelector<HTMLButtonElement>(`[data-roster-card="${rid}"]`)!;
      act(() => {
        card.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
      });
      const playerPopup = playerContainer.querySelector('[data-robot-hover-popup]');
      expect(playerPopup).not.toBeNull();
      expect(playerPopup!.querySelector('[data-hover-referee-telemetry]')).toBeNull();
      expect(playerPopup!.textContent).not.toContain('血量');
      expect(playerPopup!.textContent).not.toContain('热量');
      expect(playerPopup!.textContent).not.toContain('冷却');
      expect(playerPopup!.textContent).not.toContain('功率');
      expect(playerPopup!.textContent).not.toContain('弹量');
      expect(playerPopup!.textContent).not.toContain('增益');
    }
  });
});

describe('WT-25: 5. Scoreboard member permissions', () => {
  it('hides actions targeting self or host and binds guest actions to the verified seat occupant', () => {
    const arena = 'rmuc2027_7v7';
    const snapshot = new RefereeEngine2027(arena).getSnapshot();
    const action = vi.fn();
    const host: RoomMemberView = {
      uid: '100000000003', displayName: 'HostPlayer', robotId: 3, profileId: 'wheel_leg',
      isOnline: true, isVerifiedIdentity: true, joinSeq: 1, isAdmin: false, role: 0,
      connectionPath: 'local-host', isReady: true, rttMs: 0, hasLocalEngine: false,
    };
    const guest: RoomMemberView = {
      ...host, uid: '100000000103', displayName: 'GuestPlayer', robotId: 103, joinSeq: 2, connectionPath: 'lan',
    };
    const render = (selfUid: string, target: RoomMemberView) => {
      const members = buildHudMembersByRobotId({
        members: [host, { ...guest, isAdmin: selfUid === guest.uid }],
        selfUid, hostUid: host.uid, ownerUid: host.uid,
      });
      const meta = getRosterForArena(arena, target === host ? 'red' : 'blue').find(m => m.robotId === target.robotId)!;
      return <RobotPrecisionRefereeMenu
        ctxMenu={{ meta, pos: { left: 100, top: 100 } }}
        unit={snapshot.robots.find(r => r.robotId === target.robotId)}
        member={members.get(target.robotId)}
        localRobotId={selfUid === host.uid ? host.robotId : guest.robotId}
        onClose={() => {}} onMemberAction={action} />;
    };
    const el = mount(render(host.uid, host));
    expect(el.querySelector('[data-member-action]')).toBeNull();
    act(() => root!.render(render(guest.uid, host)));
    expect(el.querySelector('[data-member-action]')).toBeNull();
    act(() => root!.render(render(guest.uid, guest)));
    expect(el.querySelector('[data-member-action]')).toBeNull();
    expect(action).not.toHaveBeenCalled();

    act(() => root!.render(render(host.uid, guest)));
    const toggle = el.querySelector<HTMLButtonElement>('[data-member-action="toggle-admin"]')!;
    const kick = el.querySelector<HTMLButtonElement>('[data-member-action="kick"]')!;
    expect(toggle.textContent).toBe('设为管理员');
    act(() => { toggle.click(); kick.click(); });
    expect(action.mock.calls).toEqual([['toggle-admin', 103, guest.uid], ['kick', 103, guest.uid]]);
  });
});
