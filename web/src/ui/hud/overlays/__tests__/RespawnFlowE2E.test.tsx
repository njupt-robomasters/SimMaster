// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MatchStage, type PlayerActionKind } from '@/contracts';
import type { AssetManager } from '@/assets';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import {
  LocalEngineClient,
  MultiplayerSessionBridge,
  TurnCredentialResolver,
  UnifiedMultiplayerManager,
  type BroadcastChannelConstructorLike,
  type BroadcastChannelLike,
} from '@/net';
import type { LocalEngineBridge } from '@/app/runtime/LocalEngineBridge';
import { registerRuntimeCommands } from '@/app/runtime/RuntimeCommandRegistrar';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { useAppStore } from '@/store';
import { SettlementOverlay } from '../../SettlementOverlay';
import { OfficialRobotRosterCardItem } from '../../scoreboard/RobotRosterCardItem';
import { getRosterForArena } from '../../hudUtils';
import { SupplyExchangeModals } from '../SupplyExchangeModals';
import type { SupplyModalMode } from '../../hudTypes';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}

function createMockBroadcastChannelHub(): BroadcastChannelConstructorLike {
  const channelsByName = new Map<string, Set<MockBc>>();

  class MockBc implements BroadcastChannelLike {
    readonly name: string;
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    private closed = false;

    constructor(name: string) {
      this.name = name;
      let set = channelsByName.get(name);
      if (!set) {
        set = new Set();
        channelsByName.set(name, set);
      }
      set.add(this);
    }

    postMessage(message: unknown): void {
      if (this.closed) return;
      const peers = Array.from(channelsByName.get(this.name) ?? []);
      queueMicrotask(() => {
        for (const peer of peers) {
          if (peer === this || peer.closed) continue;
          peer.onmessage?.({ data: message });
        }
      });
    }

    close(): void {
      this.closed = true;
      channelsByName.get(this.name)?.delete(this);
    }
  }

  return MockBc;
}

const blockedWebRtcLoader = async () => null;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

const activeRoots: Array<{ root: Root; el: HTMLDivElement }> = [];

function mountNode(node: React.ReactElement): {
  container: HTMLDivElement;
  rerender: (next: React.ReactElement) => void;
} {
  const el = document.createElement('div');
  document.body.appendChild(el);
  const root = createRoot(el);
  act(() => {
    root.render(node);
  });
  activeRoots.push({ root, el });
  return {
    container: el,
    rerender: (next) => {
      act(() => {
        root.render(next);
      });
    },
  };
}

function clickBtn(el: Element | null): void {
  expect(el).not.toBeNull();
  act(() => {
    (el as HTMLElement).click();
  });
}

/**
 * Live store-connected harness mounting the REAL `SupplyExchangeModals` (which renders
 * the REAL `RespawnCardModal`) and dispatching directly to `useAppStore.getState().commands.sendPlayerAction`
 * registered by the REAL `registerRuntimeCommands`.
 */
function LiveRespawnModalHarness({
  activeModal = 'none',
  onModalChange,
}: {
  activeModal?: SupplyModalMode;
  onModalChange?: (m: SupplyModalMode) => void;
}) {
  const snapshot = useAppStore((s) => s.matchSnapshot);
  const selectedTeam = useAppStore((s) => s.selectedTeam);
  const selectedRobotId = useAppStore((s) => s.selectedRobotId);
  const sendPlayerAction = useAppStore((s) => s.commands.sendPlayerAction);
  if (!snapshot) return null;
  const isSpectator = selectedTeam === 'spectator' || selectedRobotId <= 0;
  const robot = isSpectator ? undefined : snapshot.robots.find((r) => r.robotId === selectedRobotId);
  return (
    <SupplyExchangeModals
      snapshot={snapshot}
      robot={robot}
      viewerTeam={selectedTeam}
      activeModal={activeModal}
      onModalChange={onModalChange}
      onPlayerAction={(action: PlayerActionKind, amount?: number) => {
        sendPlayerAction?.(action, amount);
      }}
    />
  );
}

async function createSoloRuntimeHarness(robotId = 3) {
  const idSvc = new IdentityService({ storage: new MemoryStorage() });
  await idSvc.createIdentity('SoloTester');
  const session = new WebLocalSession({
    enableWasmWorker: false,
    allowKinematicFallback: true,
    reportPhysicsErrorsToStore: false,
    initialArenaId: 'rmuc2027_7v7',
    initialRobotId: robotId,
    initialCameraMode: robotId > 0 ? 1 : 3,
  });
  await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', robotId, robotId > 0 ? 1 : 3);

  const mp = new UnifiedMultiplayerManager({
    identityService: idSvc,
    localEngineClient: new LocalEngineClient(),
    webrtcStrategyLoader: blockedWebRtcLoader,
    enableBroadcastChannel: false,
    hostMigrationConfig: { enableTimers: false },
  });

  registerRuntimeCommands({
    session,
    assets: {} as AssetManager,
    multiplayer: mp,
    turnResolver: new TurnCredentialResolver(),
    engineBridge: {} as LocalEngineBridge,
    registerCustomPackage: () => {},
    switchArenaPreview: async () => {},
    startSoloSession: async (params) => {
      const effId = params.team === 'spectator' ? 0 : params.robotId;
      await session.startArena(params.arenaId, params.venueId, params.profileId, effId, params.initialCameraMode ?? (effId > 0 ? 1 : 3));
      const st = useAppStore.getState();
      st.setArenaId(params.arenaId);
      st.setSelectedTeam(params.team);
      st.setSelectedRobotId(effId);
      st.setMatchSnapshot(session.getLatestMatchSnapshot());
    },
    joinRoomByCode: async () => {},
  });

  const st = useAppStore.getState();
  st.setScreen('arena');
  st.setArenaId('rmuc2027_7v7');
  st.setSelectedTeam(robotId <= 0 ? 'spectator' : robotId >= 100 ? 'blue' : 'red');
  st.setSelectedRobotId(robotId);
  st.setMatchSnapshot(session.getLatestMatchSnapshot());

  return { session, mp };
}

describe('RespawnFlowE2E: Real UI + RuntimeCommandRegistrar + WebLocalSession + RefereeEngine2027 + Multiplayer', () => {
  beforeEach(() => {
    useAppStore.getState().resetStore();
  });

  afterEach(() => {
    while (activeRoots.length > 0) {
      const { root, el } = activeRoots.pop()!;
      act(() => {
        root.unmount();
      });
      el.remove();
    }
    useAppStore.getState().resetStore();
  });

  it('Scenario 1: Kill Red 3 in Standby (NotStarted) -> RespawnCardModal appears -> click 免费复活 -> modal DISAPPEARS & Red 3 revives', async () => {
    const { session, mp } = await createSoloRuntimeHarness(3);
    const { container } = mountNode(<LiveRespawnModalHarness />);

    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();

    // Kill Red 3 in Standby (NotStarted)
    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('set_hp', 3, 0);
    });
    expect(useAppStore.getState().matchSnapshot?.stage).toBe(MatchStage.NotStarted);
    expect(useAppStore.getState().matchSnapshot?.robots.find((r) => r.robotId === 3)?.isAlive).toBe(false);
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).not.toBeNull();

    // Click 免费复活 immediately in Standby
    const freeBtn = container.querySelector<HTMLButtonElement>('[data-respawn-free-btn]');
    expect(freeBtn).not.toBeNull();
    expect(freeBtn!.disabled).toBe(false);
    clickBtn(freeBtn);

    // Modal DISAPPEARS and Red 3 revives to full HP
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();
    const revived = useAppStore.getState().matchSnapshot?.robots.find((r) => r.robotId === 3);
    expect(revived?.isAlive).toBe(true);
    expect(revived?.hp).toBe(revived?.maxHp);

    session.dispose();
    await mp.dispose();
  });

  it('Scenario 2: Kill Red 3 in Match (InProgress) -> wait until respawn countdown finishes -> click 免费复活 -> modal DISAPPEARS & Red 3 revives', async () => {
    const { session, mp } = await createSoloRuntimeHarness(3);
    const { container } = mountNode(<LiveRespawnModalHarness />);

    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('start-running');
      useAppStore.getState().commands.applyRefereeCommand?.('set_hp', 3, 0);
    });

    expect(useAppStore.getState().matchSnapshot?.stage).toBe(MatchStage.InProgress);
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).not.toBeNull();

    // While countdown > 0.05s, Free Respawn button is disabled
    const freeBtnInitial = container.querySelector<HTMLButtonElement>('[data-respawn-free-btn]');
    expect(freeBtnInitial?.disabled).toBe(true);

    // Step simulation until countdown reaches <= 0.05s (testing real 0.03s edge boundary too!)
    const totalWait = useAppStore.getState().matchSnapshot!.robots.find((r) => r.robotId === 3)!.respawnRemainingSeconds;
    act(() => {
      session.stepFrame(Math.max(0.1, totalWait - 0.03));
      useAppStore.getState().setMatchSnapshot(session.getLatestMatchSnapshot());
    });

    const freeBtnReady = container.querySelector<HTMLButtonElement>('[data-respawn-free-btn]');
    expect(freeBtnReady?.disabled).toBe(false);
    clickBtn(freeBtnReady);

    // Modal DISAPPEARS & Red 3 revives with respawnRemaining === 0
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();
    const revived = useAppStore.getState().matchSnapshot?.robots.find((r) => r.robotId === 3);
    expect(revived?.isAlive).toBe(true);
    expect(revived?.hp).toBeGreaterThan(0);
    expect(revived?.respawnRemainingSeconds).toBe(0);

    session.dispose();
    await mp.dispose();
  });

  it('Scenario 3: Kill Red 3 in Match (InProgress) with gold -> click 金币买活 -> gold deducted, modal IMMEDIATELY DISAPPEARS, Red 3 revives', async () => {
    const { session, mp } = await createSoloRuntimeHarness(3);
    const { container } = mountNode(<LiveRespawnModalHarness />);

    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('start-running');
    });
    const goldBefore = useAppStore.getState().matchSnapshot!.redGold;
    expect(goldBefore).toBeGreaterThanOrEqual(200);

    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('set_hp', 3, 0);
    });
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).not.toBeNull();

    // Click 买活[ F1 ] immediately while countdown is still running
    const buyBtn = container.querySelector<HTMLButtonElement>('[data-respawn-buyback-btn]');
    expect(buyBtn).not.toBeNull();
    expect(buyBtn!.disabled).toBe(false);
    clickBtn(buyBtn);

    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();
    const snapAfter = useAppStore.getState().matchSnapshot!;
    expect(snapAfter.redGold).toBeLessThan(goldBefore);
    const revived = snapAfter.robots.find((r) => r.robotId === 3)!;
    expect(revived.isAlive).toBe(true);
    expect(revived.hp).toBe(revived.maxHp);
    expect(revived.respawnRemainingSeconds).toBe(0);

    session.dispose();
    await mp.dispose();
  });

  it('Scenario 4: Kill Red 3 -> Admin clicks 复活该车 / 复活所有 / 重置比赛 -> modal IMMEDIATELY DISAPPEARS every time', async () => {
    const { session, mp } = await createSoloRuntimeHarness(3);
    const { container } = mountNode(<LiveRespawnModalHarness />);

    // 4a. Admin single-robot revive
    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('set_hp', 3, 0);
    });
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).not.toBeNull();
    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('revive', 3);
    });
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();

    // 4b. Admin revive-all
    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('start-running');
      useAppStore.getState().commands.applyRefereeCommand?.('set_hp', 3, 0);
    });
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).not.toBeNull();
    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('revive-all');
    });
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();

    // 4c. Admin reset match
    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('set_hp', 3, 0);
    });
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).not.toBeNull();
    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('reset');
    });
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();
    expect(useAppStore.getState().matchSnapshot?.stage).toBe(MatchStage.NotStarted);

    session.dispose();
    await mp.dispose();
  });

  it('Scenario 5: Non-match offline reverts slot to 未参战 & dismisses RespawnCardModal; InProgress offline keeps participated=true (离线)', async () => {
    const { session, mp } = await createSoloRuntimeHarness(3);
    const { container } = mountNode(<LiveRespawnModalHarness />);

    // 5a. Standby (NotStarted): Red 3 participated=true -> die -> modal appears -> logout to Spectator
    expect(session.getRefereeEngine().getRobotInternal(3)?.participated).toBe(true);
    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('set_hp', 3, 0);
    });
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).not.toBeNull();

    await act(async () => {
      await useAppStore.getState().commands.selectSeat?.(0, 1);
    });

    // Modal DISAPPEARS; Red 3 reverts cleanly to 未参战 (isOnline=false, participated=false, full HP, 0 respawn)
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();
    const internalStandby = session.getRefereeEngine().getRobotInternal(3)!;
    expect(internalStandby.isOnline).toBe(false);
    expect(internalStandby.participated).toBe(false);
    expect(internalStandby.hp).toBe(internalStandby.maxHp);
    expect(internalStandby.respawnRemaining).toBe(0);

    const standbySnap = useAppStore.getState().matchSnapshot!;
    const standbyUnit = standbySnap.robots.find((r) => r.robotId === 3)!;
    expect(standbyUnit.hasParticipated).toBe(false);

    // Verify OfficialRobotRosterCardItem renders dark grey 未参战 badge
    const red3Meta = getRosterForArena('rmuc2027_7v7', 'red').find((m) => m.robotId === 3)!;
    const { container: cardContainer, rerender: rerenderCard } = mountNode(
      <OfficialRobotRosterCardItem
        meta={red3Meta}
        unit={standbyUnit}
        mirrorRight={false}
        isSelected={false}
        isLocalPlayer={false}
        canSeeTeamInfo
        matchStage={standbySnap.stage}
        hasRosterMembership={false}
        onHoverStart={() => {}}
        onHoverEnd={() => {}}
      />,
    );
    expect(cardContainer.querySelector('[data-roster-unjoined-badge="true"]')).not.toBeNull();
    expect(cardContainer.textContent).toContain('未参战');

    // 5b. Match (InProgress): login Red 3 -> start match -> logout -> isOnline=false AND participated=true (renders 离线!)
    await act(async () => {
      await useAppStore.getState().commands.selectSeat?.(3, 0);
    });
    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('start-running');
    });
    await act(async () => {
      await useAppStore.getState().commands.selectSeat?.(0, 1);
    });
    const internalMatch = session.getRefereeEngine().getRobotInternal(3)!;
    expect(internalMatch.isOnline).toBe(false);
    expect(internalMatch.participated).toBe(true);

    const matchSnap = useAppStore.getState().matchSnapshot!;
    const matchUnit = matchSnap.robots.find((r) => r.robotId === 3)!;
    expect(matchUnit.hasParticipated).toBe(true);

    rerenderCard(
      <OfficialRobotRosterCardItem
        meta={red3Meta}
        unit={matchUnit}
        mirrorRight={false}
        isSelected={false}
        isLocalPlayer={false}
        canSeeTeamInfo
        matchStage={matchSnap.stage}
        hasRosterMembership={false}
        onHoverStart={() => {}}
        onHoverEnd={() => {}}
      />,
    );
    expect(cardContainer.querySelector('[data-roster-unjoined-badge="true"]')).toBeNull();
    expect(cardContainer.textContent).toContain('离线');

    session.dispose();
    await mp.dispose();
  });

  it('Scenario 6: Kill Red 3 -> switch arena 7V7 -> 3V3 -> RespawnCardModal IMMEDIATELY DISAPPEARS', async () => {
    const { session, mp } = await createSoloRuntimeHarness(3);
    const { container } = mountNode(<LiveRespawnModalHarness />);

    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('set_hp', 3, 0);
    });
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).not.toBeNull();

    // Switch arena 7V7 -> 3V3 while dead
    await act(async () => {
      await useAppStore.getState().commands.startSoloSession?.({
        arenaId: 'rmul2027_3v3',
        venueId: 'default_studio',
        profileId: 'wheel_leg',
        robotId: 3,
        team: 'red',
        controlSource: 'direct',
      });
    });

    expect(useAppStore.getState().arenaId).toBe('rmul2027_3v3');
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();

    session.dispose();
    await mp.dispose();
  });

  it('Scenario 7 (Multiplayer Host + Guest): Guest clicks 买活 & 免费复活 -> routes PlayerActionReq to Host -> authoritative MatchTick dismisses Guest RespawnCardModal & revives robot on BOTH', async () => {
    const MockBc = createMockBroadcastChannelHub();
    const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await hostIdSvc.createIdentity('RespawnHost');
    const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
    await guestIdSvc.createIdentity('RespawnGuest');

    const hostMgr = new UnifiedMultiplayerManager({
      identityService: hostIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-mp-respawn-e2e',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });
    const guestMgr = new UnifiedMultiplayerManager({
      identityService: guestIdSvc,
      localEngineClient: new LocalEngineClient(),
      webrtcStrategyLoader: blockedWebRtcLoader,
      enableBroadcastChannel: true,
      broadcastChannelName: 'simmaster-test-mp-respawn-e2e',
      BroadcastChannelImpl: MockBc,
      hostMigrationConfig: { enableTimers: false },
    });

    const hostSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 3,
      initialCameraMode: 1,
    });
    const guestSession = new WebLocalSession({
      enableWasmWorker: false,
      allowKinematicFallback: true,
      reportPhysicsErrorsToStore: false,
      initialArenaId: 'rmuc2027_7v7',
      initialRobotId: 103,
      initialCameraMode: 1,
    });
    await hostSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 3, 1);
    await guestSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 103, 1);

    const hostBridge = new MultiplayerSessionBridge(hostMgr, hostSession, {
      enableFallbackTimer: false,
    });
    const guestBridge = new MultiplayerSessionBridge(guestMgr, guestSession, {
      enableFallbackTimer: false,
      onMatchSnapshotUpdated: (snap) => {
        act(() => {
          useAppStore.getState().setMatchSnapshot(snap);
        });
      },
    });
    hostBridge.start();
    guestBridge.start();

    await hostMgr.hostRoom({
      roomName: 'Respawn E2E 7V7',
      arenaId: 'rmuc2027_7v7',
      venueId: 'default_studio',
      format: '7V7',
      roomCode: '848484',
      broadcastInLobby: false,
      role: 0,
      robotId: 3,
    });
    await guestMgr.joinRoomByCode('848484');
    await wait(90);

    // Guest selects Blue 3 (#103) and binds real RuntimeCommandRegistrar to Guest's store!
    expect(guestMgr.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
    await wait(60);

    registerRuntimeCommands({
      session: guestSession,
      assets: {} as AssetManager,
      multiplayer: guestMgr,
      turnResolver: new TurnCredentialResolver(),
      engineBridge: {} as LocalEngineBridge,
      registerCustomPackage: () => {},
      switchArenaPreview: async () => {},
      startSoloSession: async () => {},
      joinRoomByCode: async () => {},
    });

    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setArenaId('rmuc2027_7v7');
    st.setSelectedTeam('blue');
    st.setSelectedRobotId(103);
    st.setMatchSnapshot(guestSession.getLatestMatchSnapshot());

    const { container } = mountNode(<LiveRespawnModalHarness />);

    // Host starts match and kills Guest's Blue 3 (#103)
    hostSession.applyRefereeCommand('start-running');
    hostSession.applyRefereeCommand('set_hp', 103, 0);
    hostBridge.pumpNow(Date.now(), true);
    await wait(70);

    expect(useAppStore.getState().matchSnapshot?.stage).toBe(MatchStage.InProgress);
    expect(useAppStore.getState().matchSnapshot?.robots.find((r) => r.robotId === 103)?.isAlive).toBe(false);
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).not.toBeNull();

    // 7a. Guest clicks 买活[ F1 ] -> routes BUY_RESPAWN to Host -> Host deducts gold, revives #103, broadcasts MatchTick!
    const blueGoldBefore = hostSession.getLatestMatchSnapshot().blueGold;
    const buyBtn = container.querySelector<HTMLButtonElement>('[data-respawn-buyback-btn]');
    expect(buyBtn).not.toBeNull();
    expect(buyBtn!.disabled).toBe(false);
    clickBtn(buyBtn);
    await wait(80);

    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();
    expect(hostSession.getLatestMatchSnapshot().blueGold).toBeLessThan(blueGoldBefore);
    expect(guestSession.getLatestMatchSnapshot().blueGold).toBe(hostSession.getLatestMatchSnapshot().blueGold);
    expect(hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)?.isAlive).toBe(true);
    expect(guestSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)?.isAlive).toBe(true);
    expect(guestSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)?.hp).toBe(200);

    // 7b. Host kills Guest's Blue 3 again -> countdown finishes -> Guest clicks 免费复活[ Y ] -> revives on BOTH!
    hostSession.applyRefereeCommand('set_hp', 103, 0);
    const remSec = hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.respawnRemainingSeconds;
    hostSession.getRefereeEngine().advance(remSec + 0.1);
    hostSession.applyAuthoritativeMatchTick(null);
    hostBridge.pumpNow(Date.now() + 200, true);
    await wait(80);

    expect(container.querySelector('[data-hud-modal="respawn-card"]')).not.toBeNull();
    const freeBtn = container.querySelector<HTMLButtonElement>('[data-respawn-free-btn]');
    expect(freeBtn).not.toBeNull();
    expect(freeBtn!.disabled).toBe(false);
    clickBtn(freeBtn);
    await wait(80);

    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();
    expect(hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)?.isAlive).toBe(true);
    expect(guestSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)?.isAlive).toBe(true);

    // 7c. Non-match Standby: Host resets -> Guest logs out to Spectator -> Host & Guest both mark #103 未参战 (hasParticipated=false)
    hostSession.applyRefereeCommand('reset');
    hostBridge.pumpNow(Date.now() + 400, true);
    await wait(70);
    await act(async () => {
      await useAppStore.getState().commands.selectSeat?.(0, 1);
    });
    await wait(90);

    const hostRobot103 = hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
    const guestRobot103 = guestSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
    expect(hostRobot103.isOnline).toBe(false);
    expect(hostRobot103.hasParticipated).toBe(false);
    expect(guestRobot103.isOnline).toBe(false);
    expect(guestRobot103.hasParticipated).toBe(false);

    hostBridge.stop();
    guestBridge.stop();
    hostSession.dispose();
    guestSession.dispose();
    await guestMgr.dispose();
    await hostMgr.dispose();
  });

  it('Scenario 8: Match overlays sweep — Supply modal hides on death (zero stacking), SettlementOverlay hides RespawnCard & rematch resets synchronously', async () => {
    const { session, mp } = await createSoloRuntimeHarness(3);
    const { container, rerender } = mountNode(<LiveRespawnModalHarness activeModal="ammo" />);

    // Supply modal visible while alive
    expect(container.querySelector('[data-hud-modal="supply-ammo"]')).not.toBeNull();

    // Robot dies while Supply modal was open -> Supply modal hides immediately and RespawnCardModal shows cleanly
    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('set_hp', 3, 0);
    });
    expect(container.querySelector('[data-hud-modal="supply-ammo"]')).toBeNull();
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).not.toBeNull();

    // Settlement hides RespawnCardModal and displays SettlementOverlay; clicking native 重置比赛 resets cleanly
    act(() => {
      useAppStore.getState().commands.applyRefereeCommand?.('abort', undefined, 1);
    });
    expect(container.querySelector('[data-hud-modal="respawn-card"]')).toBeNull();

    const SettlementHarness = () => {
      const snap = useAppStore((s) => s.matchSnapshot);
      if (!snap) return null;
      return (
        <SettlementOverlay
          snapshot={snap}
          viewerTeam="red"
          canManageRoom
          onRematch={() => useAppStore.getState().commands.applyRefereeCommand?.('reset')}
        />
      );
    };
    rerender(<SettlementHarness />);
    const overlayEl = document.querySelector('[data-settlement-overlay]');
    expect(overlayEl).not.toBeNull();
    // Click Stage 1 burst to enter Stage 2 stats card (exact real user flow)
    const burstLayer = overlayEl?.querySelector('[title="点击查看详细战绩"]') ?? null;
    clickBtn(burstLayer);

    const resetBtn = document.querySelector<HTMLButtonElement>('[data-settlement-reset-btn]');
    expect(resetBtn?.textContent).toContain('重置比赛');
    clickBtn(resetBtn ?? null);
    expect(useAppStore.getState().matchSnapshot?.stage).toBe(MatchStage.NotStarted);
    expect(document.querySelector('[data-settlement-overlay]')).toBeNull();

    session.dispose();
    await mp.dispose();
  });
});
