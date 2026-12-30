// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LOBBY_RULES,
  MatchStage,
  type ArenaId,
  type McuHilPosePayload,
  type VenueId,
} from '@/contracts';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import {
  AmmoType,
  buildMatchTickFromSnapshot,
  HitTargetType,
  PlayerActionType,
  UnifiedMultiplayerManager,
  MultiplayerSessionBridge,
  LocalEngineClient,
  TurnCredentialResolver,
  type BroadcastChannelConstructorLike,
  type BroadcastChannelLike,
  type FireShotMsg,
} from '@/net';
import {
  createRuntimeCommandBus,
  type RuntimeCommandRegistrarDeps,
} from '@/app/runtime/RuntimeCommandRegistrar';
import { RuneStage, WebLocalSession } from '@/sim';
import { useAppStore } from '@/store';
import type { AppCommandBus } from '@/store/types';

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

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

async function flushMicrotasks(ms = 30): Promise<void> {
  await wait(ms);
}

interface PeerRig {
  name: string;
  identity: IdentityService;
  engine: LocalEngineClient;
  mp: UnifiedMultiplayerManager;
  session: WebLocalSession;
  bridge: MultiplayerSessionBridge;
  commands: Partial<AppCommandBus>;
  dispose: () => Promise<void>;
}

async function createPeerRig(
  name: string,
  bcCtor: BroadcastChannelConstructorLike,
  nowRef: { now: number },
): Promise<PeerRig> {
  const identity = new IdentityService({ storage: new MemoryStorage() });
  await identity.createIdentity(name);
  const engine = new LocalEngineClient();
  const turnResolver = new TurnCredentialResolver();
  const mp = new UnifiedMultiplayerManager({
    identityService: identity,
    localEngineClient: engine,
    turnResolver,
    broadcastChannelName: 'simmaster-e2e-mp-actions',
    enableBroadcastChannel: true,
    BroadcastChannelImpl: bcCtor,
    webrtcStrategyLoader: async () => null,
    // Render sampling, receipt timestamps and checkpoint ages must share one clock.
    hostMigrationConfig: { enableTimers: false, nowFn: () => nowRef.now },
  });
  const session = new WebLocalSession({
    enableWasmWorker: false,
    allowKinematicFallback: true,
    reportPhysicsErrorsToStore: false,
  });
  const bridge = new MultiplayerSessionBridge(mp, session, {
    enableFallbackTimer: false,
    poseHz: 60,
    matchTickHz: 20,
    nowFn: () => nowRef.now,
  });
  bridge.start();

  const stubDeps: RuntimeCommandRegistrarDeps = {
    session,
    assets: {} as RuntimeCommandRegistrarDeps['assets'],
    multiplayer: mp,
    sessionBridge: bridge,
    turnResolver,
    engineBridge: {} as RuntimeCommandRegistrarDeps['engineBridge'],
    registerCustomPackage: () => {},
    switchArenaPreview: async () => {},
    startSoloSession: async (p) => {
      useAppStore.getState().setPlayerSelection(p);
      await session.startArena(
        p.arenaId,
        p.venueId,
        p.profileId,
        p.team === 'spectator' ? 0 : p.robotId,
        p.initialCameraMode,
      );
      // Commit a successful entry just as SimMasterRuntime does. An uncommitted room is left.
      useAppStore.getState().setScreen('arena');
    },
    joinRoomByCode: async () => {},
  };
  const commands = createRuntimeCommandBus(stubDeps);

  return {
    name,
    identity,
    engine,
    mp,
    session,
    bridge,
    commands,
    dispose: async () => {
      bridge.stop();
      await mp.leaveRoom().catch(() => {});
      session.dispose();
    },
  };
}

async function setupHostAndGuest7v7(options?: {
  preserveSoloSession?: boolean;
  hostProfileId?: string;
  guestProfileId?: string;
  hostRobotId?: number;
  guestRobotId?: number;
}) {
  // Path A and Path B can run in the same test. Neither may inherit the previous room's screen.
  useAppStore.getState().resetStore();
  const nowRef = { now: 10_000 };
  const bcCtor = createMockBroadcastChannelHub();
  const host = await createPeerRig('HostAlpha', bcCtor, nowRef);
  const guest = await createPeerRig('GuestBravo', bcCtor, nowRef);

  const arenaId: ArenaId = 'rmuc2027_7v7';
  const venueId: VenueId = 'default_studio';
  const hostProfileId = options?.hostProfileId ?? 'wheel_leg';
  const guestProfileId = options?.guestProfileId ?? 'wheel_leg';
  const hostRobotId = options?.hostRobotId ?? 3;
  const guestRobotId = options?.guestRobotId ?? 103;

  if (options?.preserveSoloSession) {
    // Path A: Host starts Solo 7V7 -> logs into Red 3 -> clicks `开启联机` (`preserveArenaSession: true`)
    await host.session.startArena(arenaId, venueId, hostProfileId, hostRobotId, 1);
    const st = useAppStore.getState();
    st.setScreen('arena');
    st.setArenaId(arenaId);
    st.setVenueId(venueId);
    st.setSelectedTeam(hostRobotId >= 100 ? 'blue' : 'red');
    st.setSelectedRobotId(hostRobotId);
    st.setSelectedProfileId(hostProfileId);
    await host.commands.createRoom!({
      roomName: 'SoloUpgradeRoom',
      arenaId,
      venueId,
      rules: { ...DEFAULT_LOBBY_RULES },
      preserveArenaSession: true,
    });
  } else {
    // Path B: Host opens room -> enters Arena as spectator -> logs into Red 3
    useAppStore.getState().setScreen('solo-setup');
    await host.commands.createRoom!({
      roomName: 'MatchLobbyRoom',
      arenaId,
      venueId,
      rules: { ...DEFAULT_LOBBY_RULES },
      preserveArenaSession: false,
    });
    expect(useAppStore.getState().screen).toBe('arena');
    expect(host.mp.getSnapshot()).toMatchObject({ status: 'connected', isHost: true });
    const hostSeatRes = host.mp.selectSeat(hostRobotId, 0, hostProfileId);
    expect(hostSeatRes.ok).toBe(true);
    await host.session.setLocalPlayerSeat(hostRobotId, hostProfileId, 1);
  }

  await flushMicrotasks();

  const roomCode = host.mp.getSnapshot().roomCode!;
  expect(roomCode).toBeTruthy();

  await guest.mp.joinRoomByCode(roomCode);
  await guest.session.startArena(arenaId, venueId, guestProfileId, 0, 3);
  const guestOnHost = () => host.mp.getSnapshot().members.find(m => m.peerId === guest.mp.getSelfPeerId());
  await vi.waitFor(() => {
    expect(guest.mp.getSnapshot()).toMatchObject({ status: 'connected', roomCode });
    expect(guestOnHost()).toMatchObject({ isVerifiedIdentity: true, isOnline: true });
  });

  // Guest logs into Blue 3
  const guestSeatRes = guest.mp.selectSeat(guestRobotId, 0, guestProfileId);
  expect(guestSeatRes.ok).toBe(true);
  await guest.session.setLocalPlayerSeat(guestRobotId, guestProfileId, 1);
  await vi.waitFor(() => expect(guestOnHost()?.robotId).toBe(guestRobotId));

  const pumpBoth = async (advanceMs = 60) => {
    nowRef.now += advanceMs;
    host.mp.getHostMigrationController().checkWatchdog();
    host.mp.getHostMigrationController().broadcastHostHeartbeat();
    host.bridge.pumpNow(nowRef.now, true);
    guest.bridge.pumpNow(nowRef.now, true);
    await wait(25);
    host.session.stepFrame(1 / 60);
    guest.session.stepFrame(1 / 60);
    nowRef.now += advanceMs;
    host.mp.getHostMigrationController().checkWatchdog();
    host.mp.getHostMigrationController().broadcastHostHeartbeat();
    host.bridge.pumpNow(nowRef.now, true);
    guest.bridge.pumpNow(nowRef.now, true);
    await wait(25);
    host.session.stepFrame(1 / 60);
    guest.session.stepFrame(1 / 60);
  };

  await pumpBoth();

  return { host, guest, nowRef, pumpBoth };
}

function stepDriveForward(
  peer: PeerRig,
  frames: number,
  nowRef: { now: number },
  otherPeer?: PeerRig,
): void {
  for (let i = 0; i < frames; i++) {
    nowRef.now += 34;
    peer.session.pushInput({
      moveForward: 1,
      moveRight: 0,
      gimbalYawDeltaRad: 0,
      gimbalPitchDeltaRad: 0,
      firePrimary: false,
      fireSecondary: false,
      spinTop: false,
      jump: false,
      crouchOrFold: false,
      boostCap: false,
      cameraMode: 1,
      freeFlyUp: 0,
      freeFlyFast: false,
    });
    peer.session.stepFrame(1 / 30);
    if (otherPeer) {
      otherPeer.session.stepFrame(1 / 30);
    }
  }
}

describe('MultiplayerGameplayActionsE2E (Host + Guest full action matrix)', () => {
  it('relays the measured discharge policy and charges residual 17 mm shots past zero ammo and the heat limit', async () => {
    const { host, guest, pumpBoth } = await setupHostAndGuest7v7();
    try {
      const received: FireShotMsg[] = [];
      host.mp.onEnvelope((_sender, _channel, envelope) => {
        if (envelope.fireShot) received.push(envelope.fireShot);
      });
      guest.session.setRobotParameters({ directControlHeatProtectionEnabled: true });
      host.commands.applyRefereeCommand!('start-match');
      host.commands.applyRefereeCommand!('skip-to-match');
      await pumpBoth();
      const robot = () => host.session.getLatestMatchSnapshot().robots.find(r => r.robotId === 103)!;
      expect(robot().ammoRemaining).toBe(0);
      const count = Math.floor(robot().heatLimit / 10) + 1;
      guest.session.setControlSource('mcu');
      for (let i = 0; i < count; i++) {
        guest.session.applyMcuDischargedShot(103, { x: -4, y: 0, z: 1 }, { x: 0, y: 0, z: 24 });
      }
      await flushMicrotasks();
      expect(received).toHaveLength(count);
      expect(received.every(shot => shot.measuredSpeedMps === 24 && !shot.protectHeat)).toBe(true);
      expect(robot()).toMatchObject({ ammoRemaining: -count, currentHeat: 10 * count, isHeatLocked: true });
      expect(host.session.getBallisticsEngine().activeProjectiles).toHaveLength(count);
      host.bridge.pumpNow(undefined, true);
      await flushMicrotasks();
      expect(guest.session.getLatestMatchSnapshot().robots.find(r => r.robotId === 103)?.ammoRemaining).toBe(-count);
    } finally {
      await host.dispose();
      await guest.dispose();
    }
  });

  it('reports each live HIL power cut once and applies the host penalty to both peers', async () => {
    const { host, guest, pumpBoth } = await setupHostAndGuest7v7();
    try {
      host.commands.applyRefereeCommand!('start-match');
      host.commands.applyRefereeCommand!('skip-to-match');
      await pumpBoth();
      const robot = (peer: PeerRig) => peer.session.getLatestMatchSnapshot().robots.find(r => r.robotId === 103)!;
      const hp = robot(host).hp;
      const resetSequence = host.mp.getArenaEpoch();
      for (const overpower of [{ mapId: 1, resetSequence }, { mapId: 0, resetSequence: resetSequence + 1 }]) {
        guest.mp.sendPlayerActionIntent({ robotId: 103, action: PlayerActionType.CHASSIS_OVERPOWER, overpower });
      }
      await flushMicrotasks();
      expect(robot(host).hp).toBe(hp);
      const state = guest.session.getPhysicsBridge().getRobotState(103)!;
      const telemetry = (cutSeconds: number): McuHilPosePayload => ({
        ...state, running: true, arenaId: guest.session.getArenaId(), gimbalYawRad: state.gimbalWorldYawRad,
        simTimeSec: 1, mcuTimeUs: 1_000_000, localRobotTimeScale: 1, physicsStepMs: 1,
        cpuLoadPct: 30, memoryMb: 100, circuitBreakerTrips: 0, boards: [],
        energy: { powerW: 90, bufferJ: 0, capacitorJ: 0, capacityJ: 2000, thrustScale: 1,
          cutSeconds, capacitorEnabled: false, limitEnabled: true, limitW: 80 },
      });
      let reports = 0;
      host.mp.onEnvelope((_peer, _channel, envelope) => {
        if (envelope.playerAction?.action === PlayerActionType.CHASSIS_OVERPOWER) reports++;
      });
      guest.session.setControlSource('mcu');
      guest.session.ingestMcuHilPose(telemetry(3), true);
      guest.session.ingestMcuHilPose(telemetry(2));
      guest.session.ingestMcuHilPose(telemetry(0));
      guest.session.ingestMcuHilPose(telemetry(5));
      guest.session.ingestMcuHilPose(telemetry(4.9));
      await flushMicrotasks();
      expect(reports).toBe(1);
      for (const peer of [host, guest]) {
        expect(robot(peer).hp).toBe(hp - 1);
        expect(robot(peer).overpowerRemainingSeconds).toBe(5);
      }
    } finally {
      await host.dispose();
      await guest.dispose();
    }
  });

  it('sends a clock epoch through RoomMeta and checkpoints only on audio transitions', async () => {
    const { host, guest, pumpBoth } = await setupHostAndGuest7v7();
    try {
      const hostEpoch = () => host.mp.getHostMigrationController().broadcastCheckpoint()?.roomMeta?.bgmEpochUnixMs;
      const initial = hostEpoch();
      expect(initial).toBeGreaterThan(0);
      expect(guest.mp.getRoomAudioAnchor()?.stage).toBe(MatchStage.NotStarted);
      const revision = host.mp.getAuthorityFence().metaRevision;
      await pumpBoth();
      expect(host.mp.getAuthorityFence().metaRevision).toBe(revision);
      expect(hostEpoch()).toBe(initial);
      host.session.applyRefereeCommand('start');
      await pumpBoth();
      expect(hostEpoch()).toBeGreaterThan(initial!);
      expect(guest.mp.getRoomAudioAnchor()?.stage).toBe(MatchStage.Preparation);
      // Immediate command snapshots can carry a much smaller referee sequence than the
      // regular network ticks. The first pause tick must be accepted before another pump.
      for (let i = 0; i < 5; i++) await pumpBoth();
      host.commands.applyRefereeCommand!('pause-toggle');
      await flushMicrotasks();
      expect(guest.mp.getRoomAudioAnchor()?.paused).toBe(true);
      expect(Math.abs(guest.mp.getRoomAudioAnchor()!.positionMs() - host.mp.getRoomAudioAnchor()!.positionMs())).toBeLessThan(1);
      host.commands.applyRefereeCommand!('pause-toggle');
      await flushMicrotasks();
      expect(guest.mp.getRoomAudioAnchor()?.paused).toBe(false);
      expect(guest.mp.getRoomAudioAnchor()?.stage).toBe(MatchStage.Preparation);
      await guest.mp.leaveRoom();
      expect(guest.mp.getRoomAudioAnchor()).toBeNull();
    } finally {
      await host.dispose();
      await guest.dispose();
    }
  });

  it('Path A (Solo 开启联机) & Path B (Lobby 开放联机): Host and Guest both move >0.3m before/after join & chassis swap', async () => {
    // --- Path A: Solo -> Red 3 -> enableMultiplayer (preserveArenaSession: true) ---
    const rigA = await setupHostAndGuest7v7({ preserveSoloSession: true });
    try {
      expect(rigA.host.session.isSpectatorMode()).toBe(false);
      expect(rigA.host.session.getLocalRobotId()).toBe(3);
      const hostMember = rigA.host.mp.getSnapshot().members.find((m) => m.isOwner);
      expect(hostMember?.role).toBe(0);
      expect(hostMember?.robotId).toBe(3);

      const hostStart = { ...rigA.host.session.getPhysicsBridge().getRobotState(3)!.position };
      stepDriveForward(rigA.host, 30, rigA.nowRef, rigA.guest);
      await rigA.pumpBoth();
      const hostEnd = rigA.host.session.getPhysicsBridge().getRobotState(3)!.position;
      const hostDist = Math.hypot(hostEnd.x - hostStart.x, hostEnd.y - hostStart.y);
      expect(hostDist).toBeGreaterThan(0.3);

      // Guest observes Host's Red 3 moving remotely
      const hostOnGuest = rigA.guest.session.getPhysicsBridge().getRobotState(3);
      expect(hostOnGuest).toBeTruthy();
      expect(Math.hypot(hostOnGuest!.position.x - hostStart.x, hostOnGuest!.position.y - hostStart.y)).toBeGreaterThan(0.25);

      // Guest drives forward -> moves on BOTH Guest and Host
      const guestStart = { ...rigA.guest.session.getPhysicsBridge().getRobotState(103)!.position };
      stepDriveForward(rigA.guest, 30, rigA.nowRef, rigA.host);
      await rigA.pumpBoth();
      const guestEnd = rigA.guest.session.getPhysicsBridge().getRobotState(103)!.position;
      const guestDist = Math.hypot(guestEnd.x - guestStart.x, guestEnd.y - guestStart.y);
      expect(guestDist).toBeGreaterThan(0.3);

      const guestOnHost = rigA.host.session.getPhysicsBridge().getRobotState(103);
      expect(guestOnHost).toBeTruthy();
      expect(Math.hypot(guestOnHost!.position.x - guestStart.x, guestOnHost!.position.y - guestStart.y)).toBeGreaterThan(0.25);

      // Guest swaps chassis -> Host syncs profile AND Host can still move freely
      rigA.guest.mp.selectVehicle('infantry', 103);
      await rigA.guest.session.setLocalPlayerSeat(103, 'infantry', 1);
      await rigA.pumpBoth();
      expect(rigA.host.session.getRefereeEngine().getRobotInternal(103)?.profileId).toBe('infantry');

      const hostBeforeSwapDrive = { ...rigA.host.session.getPhysicsBridge().getRobotState(3)!.position };
      stepDriveForward(rigA.host, 25, rigA.nowRef, rigA.guest);
      await rigA.pumpBoth();
      const hostAfterSwapDrive = rigA.host.session.getPhysicsBridge().getRobotState(3)!.position;
      expect(
        Math.hypot(hostAfterSwapDrive.x - hostBeforeSwapDrive.x, hostAfterSwapDrive.y - hostBeforeSwapDrive.y),
      ).toBeGreaterThan(0.3);
    } finally {
      await rigA.host.dispose();
      await rigA.guest.dispose();
    }

    // --- Path B: Lobby createRoom -> Arena -> Red 3 -> Guest joins & logs into Blue 3 ---
    const rigB = await setupHostAndGuest7v7({ preserveSoloSession: false });
    try {
      const hostStartB = { ...rigB.host.session.getPhysicsBridge().getRobotState(3)!.position };
      stepDriveForward(rigB.host, 30, rigB.nowRef, rigB.guest);
      await rigB.pumpBoth();
      const hostEndB = rigB.host.session.getPhysicsBridge().getRobotState(3)!.position;
      expect(Math.hypot(hostEndB.x - hostStartB.x, hostEndB.y - hostStartB.y)).toBeGreaterThan(0.3);
    } finally {
      await rigB.host.dispose();
      await rigB.guest.dispose();
    }
  });

  it('Guest Gold Buyback (`buy-respawn`) forwards to Host, deducts gold, revives Guest, and syncs back', async () => {
    const { host, guest, pumpBoth } = await setupHostAndGuest7v7();
    try {
      host.commands.applyRefereeCommand!('start-match');
      host.commands.applyRefereeCommand!('skip-to-match');
      host.commands.applyRefereeCommand!('add-gold', 2, 500);
      await pumpBoth();

      expect(guest.session.getLatestMatchSnapshot().stage).toBe(MatchStage.InProgress);

      // Kill Guest Blue 3
      host.commands.applyRefereeCommand!('set-robot-hp', 103, 0);
      await pumpBoth();

      const guestDead = guest.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
      expect(guestDead.isAlive).toBe(false);
      expect(guestDead.hp).toBe(0);
      const blueGoldBefore = host.session.getLatestMatchSnapshot().blueGold;
      expect(blueGoldBefore).toBeGreaterThanOrEqual(100);

      // Guest clicks Gold Buyback via production command bus
      guest.commands.sendPlayerAction!('buy-respawn');
      await flushMicrotasks();

      const hostAfter = host.session.getLatestMatchSnapshot();
      const hostBlue3 = hostAfter.robots.find((r) => r.robotId === 103)!;
      expect(hostBlue3.isAlive).toBe(true);
      expect(hostBlue3.hp).toBe(hostBlue3.maxHp);
      expect(hostAfter.blueGold).toBeLessThan(blueGoldBefore);

      // Guest immediately received authoritative MatchTick with revived state & synced gold
      const guestAfter = guest.session.getLatestMatchSnapshot();
      const guestBlue3 = guestAfter.robots.find((r) => r.robotId === 103)!;
      expect(guestBlue3.isAlive).toBe(true);
      expect(guestBlue3.hp).toBe(guestBlue3.maxHp);
      expect(guestAfter.blueGold).toBe(hostAfter.blueGold);
    } finally {
      await host.dispose();
      await guest.dispose();
    }
  });

  it('Guest Free Respawn (`confirm-respawn`) works in both Match (after timer) and Practice stages', async () => {
    const { host, guest, pumpBoth } = await setupHostAndGuest7v7();
    try {
      // 1) Practice stage free respawn (`respawnOutsideMatch`)
      host.commands.applyRefereeCommand!('set-robot-hp', 103, 0);
      await pumpBoth();
      expect(guest.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.isAlive).toBe(false);

      guest.commands.sendPlayerAction!('confirm-respawn');
      await flushMicrotasks();

      const guestPracticeRevived = guest.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
      expect(guestPracticeRevived.isAlive).toBe(true);
      expect(guestPracticeRevived.hp).toBe(guestPracticeRevived.maxHp);

      // 2) Match InProgress free respawn (`beginRespawn` once countdown hits 0)
      host.commands.applyRefereeCommand!('start-match');
      host.commands.applyRefereeCommand!('skip-to-match');
      host.commands.applyRefereeCommand!('set-robot-hp', 103, 0);
      // Advance Host referee past 10s respawn timer so free respawn is ready
      host.session.getRefereeEngine().advance(15);
      host.session.applyAuthoritativeMatchTick(null);
      await pumpBoth();

      const guestReady = guest.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
      expect(guestReady.isAlive).toBe(false);
      expect(guestReady.respawnRemainingSeconds).toBe(0);

      guest.commands.sendPlayerAction!('confirm-respawn');
      await flushMicrotasks();

      const hostMatchRevived = host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
      const guestMatchRevived = guest.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
      expect(hostMatchRevived.isAlive).toBe(true);
      expect(hostMatchRevived.hp).toBeGreaterThan(0);
      expect(guestMatchRevived.isAlive).toBe(true);
      expect(guestMatchRevived.hp).toBe(hostMatchRevived.hp);
    } finally {
      await host.dispose();
      await guest.dispose();
    }
  });

  it('Guest O Supply, H Remote Exchange (Ammo & HP), P Performance, and F Power Rune (Practice + Trigger) sync authoritatively', async () => {
    const { host, guest, pumpBoth } = await setupHostAndGuest7v7();
    try {
      // --- P Performance (`setRobotPerformance`) in Practice stage ---
      expect(guest.commands.setRobotPerformance!(103, 'power', 'burst')).toBe(true);
      await flushMicrotasks();

      const hostBlue3Perf = host.session.getRefereeEngine().getRobotInternal(103)!;
      expect(hostBlue3Perf.chassisPriority).toBe('power');
      expect(hostBlue3Perf.weaponPriority).toBe('burst');

      const guestBlue3Perf = guest.session.getRefereeEngine().getRobotInternal(103)!;
      expect(guestBlue3Perf.chassisPriority).toBe('power');
      expect(guestBlue3Perf.weaponPriority).toBe('burst');
      expect(guest.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.heatLimit).toBe(
        host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.heatLimit,
      );

      // --- F Power Rune: Practice Large/Small selection & Activation Trigger ---
      guest.commands.selectPracticeRune!(true);
      await flushMicrotasks();
      expect(host.session.getRefereeEngine().getRuneSides()[1].large).toBe(true);
      expect(guest.session.getLatestMatchSnapshot().rune.isLarge).toBe(true);

      guest.commands.sendPlayerAction!('trigger-power-rune');
      await flushMicrotasks();
      expect(host.session.getLatestMatchSnapshot().rune.blueStage).toBe(RuneStage.Activating);
      expect(guest.session.getLatestMatchSnapshot().rune.blueStage).toBe(RuneStage.Activating);

      // --- O Supply (`buy-ammo`) in Practice stage ---
      const ammoBefore = host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.ammoRemaining;
      guest.commands.sendPlayerAction!('buy-ammo', 100);
      await flushMicrotasks();
      expect(host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.ammoRemaining).toBe(
        ammoBefore + 100,
      );
      expect(guest.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!.ammoRemaining).toBe(
        ammoBefore + 100,
      );

      // --- H Remote Exchange (`remote-ammo` & `buy-hp`) in Match InProgress ---
      host.commands.applyRefereeCommand!('start-match');
      host.commands.applyRefereeCommand!('skip-to-match');
      host.commands.applyRefereeCommand!('add-gold', 2, 500);
      // Advance 10s so Blue 3 is out of combat (required for remote exchange)
      host.session.getRefereeEngine().advance(10);
      host.session.applyAuthoritativeMatchTick(null);
      await pumpBoth();

      const goldBeforeExchange = host.session.getLatestMatchSnapshot().blueGold;
      guest.commands.sendPlayerAction!('remote-ammo');
      await flushMicrotasks();
      guest.commands.sendPlayerAction!('buy-hp');
      await flushMicrotasks();

      const hostAfterEx = host.session.getLatestMatchSnapshot();
      const hostBlue3Ex = hostAfterEx.robots.find((r) => r.robotId === 103)!;
      const guestAfterEx = guest.session.getLatestMatchSnapshot();
      const guestBlue3Ex = guestAfterEx.robots.find((r) => r.robotId === 103)!;

      expect(hostAfterEx.blueGold).toBeLessThan(goldBeforeExchange);
      expect(hostBlue3Ex.pendingAmmoDelaySeconds).toBeGreaterThan(0);
      expect(hostBlue3Ex.pendingHealDelaySeconds).toBeGreaterThan(0);
      expect(guestAfterEx.blueGold).toBe(hostAfterEx.blueGold);
      expect(guestBlue3Ex.pendingAmmoDelaySeconds).toBeGreaterThan(0);
      expect(guestBlue3Ex.pendingHealDelaySeconds).toBeGreaterThan(0);
    } finally {
      await host.dispose();
      await guest.dispose();
    }
  });

  it('Guest Shooting deducts authoritative ammo & adds heat on Host, and applies EXACTLY 1x armor damage (zero double-damage)', async () => {
    const { host, guest, nowRef, pumpBoth } = await setupHostAndGuest7v7();
    try {
      // Position Host Red 3 at (-6.0, -3.0, 0) and Guest Blue 3 at (-3.8, -3.0, 0) on unobstructed open floor facing each other
      const qFaceNegX = { x: 0, y: 0, z: 1, w: 0 };
      const qIdentity = { x: 0, y: 0, z: 0, w: 1 };
      host.session.getPhysicsBridge().getFallbackWorld().setRobotPoseDirect(
        3,
        { x: -6.0, y: -3.0, z: 0 },
        qIdentity,
        {},
      );
      host.session.getPhysicsBridge().setGimbalAngles(3, 0, 0);
      guest.session.getPhysicsBridge().getFallbackWorld().setRobotPoseDirect(
        103,
        { x: -3.8, y: -3.0, z: 0 },
        qFaceNegX,
        {},
      );
      guest.session.getPhysicsBridge().setGimbalAngles(103, Math.PI, 0);
      // Zero dispersion so deterministic auto-aim hits dead center on Red 3's armor plate
      guest.session.setRobotParameters({
        dispersionDistanceM: 0,
        projectileSpeedRangeMps: 0,
        autoAimMode: 'enemy',
      });
      // Advance Host's local BallisticsEngine shotId counter so Host's mirrored projectile ID != Guest's wire shotId
      host.session.spawnRemoteProjectile({
        shooterId: 3,
        position: { x: 0, y: 5, z: 2 },
        velocity: { x: 0, y: 10, z: 0 },
        ammoType: '17mm',
      });
      host.session.spawnRemoteProjectile({
        shooterId: 3,
        position: { x: 0, y: 5, z: 2 },
        velocity: { x: 0, y: 10, z: 0 },
        ammoType: '17mm',
      });
      host.session.getBallisticsEngine().clear();

      await pumpBoth();
      host.session.stepFrame(1 / 30);
      guest.session.stepFrame(1 / 30);
      // Red 3 spawned inside the official Base Zone (50% defense buff with 2s linger after leaving);
      // advance 2.75s at midfield so the lingering Base defense buff expires and raw 20 HP damage applies.
      for (let i = 0; i < 55; i++) {
        nowRef.now += 50;
        if (i % 15 === 14) {
          host.mp.getHostMigrationController().checkWatchdog();
          host.mp.getHostMigrationController().broadcastHostHeartbeat();
          await flushMicrotasks();
        }
        host.session.stepFrame(0.05);
      }
      await pumpBoth();

      // Aim Guest's gimbal onto Host Red 3 using built-in Auto-Aim
      for (let i = 0; i < 6; i++) {
        nowRef.now += 34;
        guest.session.pushInput({
          moveForward: 0,
          moveRight: 0,
          gimbalYawDeltaRad: 0,
          gimbalPitchDeltaRad: 0,
          firePrimary: false,
          fireSecondary: true,
          spinTop: false,
          jump: false,
          crouchOrFold: false,
          boostCap: false,
          cameraMode: 1,
          freeFlyUp: 0,
          freeFlyFast: false,
        });
        guest.session.stepFrame(1 / 30);
      }
      expect(guest.session.getLatestMatchSnapshot().autoAimTelemetry?.lockedTargetId).toBe(3);

      const hostRed3Before = host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      const hostBlue3Before = host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
      const hpBefore = hostRed3Before.hp;
      const ammoBefore = hostBlue3Before.ammoRemaining;
      const heatBefore = hostBlue3Before.currentHeat;
      const blueShotsBefore = host.session.getRefereeEngine().getTeamInternalStats('blue').ammoFired;

      // Guest fires 1 shot straight at Host Red 3
      const directShots: FireShotMsg[] = [];
      host.mp.onEnvelope((_sender, _channel, envelope) => {
        if (envelope.fireShot) directShots.push(envelope.fireShot);
      });
      nowRef.now += 34;
      guest.session.pushInput({
        moveForward: 0,
        moveRight: 0,
        gimbalYawDeltaRad: 0,
        gimbalPitchDeltaRad: 0,
        firePrimary: true,
        fireSecondary: true,
        spinTop: false,
        jump: false,
        crouchOrFold: false,
        boostCap: false,
        cameraMode: 1,
        freeFlyUp: 0,
        freeFlyFast: false,
      });
      guest.session.stepFrame(1 / 30);
      await flushMicrotasks();

      // Host immediately accounted shot & heat when inbound FireShot arrived (without accumulating negative warmup ammo debt)
      expect(directShots).toHaveLength(1);
      expect(directShots[0].protectHeat).toBe(true);
      expect(Boolean(directShots[0].measuredSpeedMps)).toBe(false);
      const hostBlue3RightAfterFire = host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
      expect(host.session.getRefereeEngine().getTeamInternalStats('blue').ammoFired).toBe(blueShotsBefore + 1);
      expect(hostBlue3RightAfterFire.ammoRemaining).toBe(ammoBefore);
      expect(hostBlue3RightAfterFire.currentHeat).toBeGreaterThan(heatBefore);

      // Advance ballistics on both peers so BOTH local & mirrored projectiles collide with Host Red 3
      for (let i = 0; i < 15; i++) {
        nowRef.now += 20;
        guest.session.stepFrame(0.02);
        host.session.stepFrame(0.02);
        await wait(5);
      }
      await pumpBoth();

      const hostRed3After = host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      const guestRed3After = guest.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      // Official 2027 17mm infantry bullet = 20 raw damage -> MUST be EXACTLY 20 (NOT 40 double-damage!)
      expect(hpBefore - hostRed3After.hp).toBe(20);
      expect(guestRed3After.hp).toBe(hostRed3After.hp);
    } finally {
      await host.dispose();
      await guest.dispose();
    }
  });

  it('Guest G Return-to-Spawn updates pose & syncs to Host, and respects allowReturnToSpawn rule', async () => {
    const { host, guest, nowRef, pumpBoth } = await setupHostAndGuest7v7();
    try {
      const spawnPose = guest.session.resolveSpawnPose(103);
      stepDriveForward(guest, 35, nowRef, host);
      await pumpBoth();

      const movedPos = guest.session.getPhysicsBridge().getRobotState(103)!.position;
      expect(Math.hypot(movedPos.x - spawnPose.position.x, movedPos.y - spawnPose.position.y)).toBeGreaterThan(0.3);

      // Guest triggers return-to-spawn -> returns near spawn AND Host immediately sees it
      guest.commands.sendPlayerAction!('return-to-spawn');
      await flushMicrotasks();
      host.session.stepFrame(1 / 30);
      await pumpBoth();

      const returnedPos = guest.session.getPhysicsBridge().getRobotState(103)!.position;
      expect(Math.hypot(returnedPos.x - spawnPose.position.x, returnedPos.y - spawnPose.position.y)).toBeLessThan(0.2);
      const onHostPos = host.session.getPhysicsBridge().getRobotState(103)!.position;
      expect(Math.hypot(onHostPos.x - spawnPose.position.x, onHostPos.y - spawnPose.position.y)).toBeLessThan(0.3);

      // Host disables allowReturnToSpawn -> Guest cannot return-to-spawn
      host.mp.applyLobbyRules({ allowReturnToSpawn: false });
      await flushMicrotasks();
      stepDriveForward(guest, 30, nowRef, host);
      const farPos = { ...guest.session.getPhysicsBridge().getRobotState(103)!.position };
      guest.commands.sendPlayerAction!('return-to-spawn');
      await flushMicrotasks();
      const stillFarPos = guest.session.getPhysicsBridge().getRobotState(103)!.position;
      expect(Math.hypot(stillFarPos.x - farPos.x, stillFarPos.y - farPos.y)).toBeLessThan(0.05);
    } finally {
      await host.dispose();
      await guest.dispose();
    }
  });

  it('Admin Guest executes Referee commands (start-match, set-robot-hp, pause-toggle) & Prop overrides while non-Admin Guest is rejected', async () => {
    const { host, guest, pumpBoth } = await setupHostAndGuest7v7();
    try {
      // Non-admin Guest referee command is ignored
      guest.commands.applyRefereeCommand!('start-match');
      await flushMicrotasks();
      expect(host.session.getLatestMatchSnapshot().stage).toBe(MatchStage.NotStarted);

      // Promote Guest to Admin
      const guestPeerId = host.mp.getSnapshot().members.find((m) => !m.isOwner)!.peerId;
      expect(host.mp.setMemberAdmin(guestPeerId, true)).toBe(true);
      await flushMicrotasks();

      // Admin Guest starts match
      guest.commands.applyRefereeCommand!('start-match');
      await flushMicrotasks();
      expect(host.session.getLatestMatchSnapshot().stage).toBe(MatchStage.Preparation);
      expect(guest.session.getLatestMatchSnapshot().stage).toBe(MatchStage.Preparation);

      // Admin Guest sets Red 3 HP via `set-robot-hp` alias
      guest.commands.applyRefereeCommand!('set-robot-hp', 3, 123);
      await flushMicrotasks();
      expect(host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!.hp).toBe(123);
      expect(guest.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!.hp).toBe(123);

      // Admin Guest toggles Pause -> Paused, then Resume -> Preparation
      guest.commands.applyRefereeCommand!('pause-toggle');
      await flushMicrotasks();
      expect(host.session.getLatestMatchSnapshot().stage).toBe(MatchStage.Paused);
      expect(guest.session.getLatestMatchSnapshot().stage).toBe(MatchStage.Paused);

      guest.commands.applyRefereeCommand!('pause-toggle');
      await flushMicrotasks();
      expect(host.session.getLatestMatchSnapshot().stage).toBe(MatchStage.Preparation);
      expect(guest.session.getLatestMatchSnapshot().stage).toBe(MatchStage.Preparation);

      // Admin Guest overrides Red Base HP prop
      guest.commands.applyPropOverride!({ redBaseHp: 3500 });
      await flushMicrotasks();
      await pumpBoth();
      expect(host.session.getLatestMatchSnapshot().redBaseHp).toBe(3500);
      expect(guest.session.getLatestMatchSnapshot().redBaseHp).toBe(3500);

      // Admin Guest sets custom performance overrides (maxHp, powerLimit, heatLimit, coolingRate) -> syncs customOverride & specs to Guest, reset_robot restores!
      guest.commands.applyRefereeCommand!('set_max_hp', 3, 620);
      guest.commands.applyRefereeCommand!('set_power_limit', 3, 175);
      guest.commands.applyRefereeCommand!('set_heat_limit', 3, 340);
      guest.commands.applyRefereeCommand!('set_cooling_rate', 3, 55);
      await flushMicrotasks();
      await pumpBoth();

      const hostCustomR3 = host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      const guestCustomR3 = guest.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      expect(hostCustomR3.hasCustomPerformanceOverride).toBe(true);
      expect(hostCustomR3.maxHp).toBe(620);
      expect(hostCustomR3.chassisPowerLimitWatts).toBe(175);
      expect(hostCustomR3.heatLimit).toBe(340);
      expect(hostCustomR3.coolingRate).toBe(55);
      expect(guestCustomR3.hasCustomPerformanceOverride).toBe(true);
      expect(guestCustomR3.maxHp).toBe(620);
      expect(guestCustomR3.chassisPowerLimitWatts).toBe(175);
      expect(guestCustomR3.heatLimit).toBe(340);
      expect(guestCustomR3.coolingRate).toBe(55);

      guest.commands.applyRefereeCommand!('reset_robot', 3);
      await flushMicrotasks();
      await pumpBoth();
      const hostResetR3 = host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      const guestResetR3 = guest.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      expect(hostResetR3.hasCustomPerformanceOverride).toBe(false);
      expect(guestResetR3.hasCustomPerformanceOverride).toBe(false);
      expect(guestResetR3.maxHp).toBe(200);
      expect(guestResetR3.chassisPowerLimitWatts).toBe(45);
      expect(guestResetR3.heatLimit).toBe(40);
      expect(guestResetR3.coolingRate).toBe(12);
    } finally {
      await host.dispose();
      await guest.dispose();
    }
  });

  it('Rejects seat conflict on Host seat & blocks spectator forgery of Host player actions', async () => {
    const { host, guest, nowRef, pumpBoth } = await setupHostAndGuest7v7();
    try {
      // Guest tries to hijack Host's Red 3 seat -> rejected, Host stays seated & moves normally
      const hijack = guest.mp.selectSeat(3, 0, 'wheel_leg');
      expect(hijack.ok).toBe(false);
      expect(host.session.getLocalRobotId()).toBe(3);

      // Guest logs out to Spectator, then tries sending forged PlayerActionReq targeting Host's Red 3
      guest.mp.selectSeat(0, 1, 'wheel_leg');
      await guest.session.setLocalPlayerSeat(0, 'wheel_leg', 3);
      await pumpBoth();

      const hostRed3AmmoBefore = host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!.ammoRemaining;
      guest.mp.sendPlayerActionIntent({
        reqId: 999,
        robotId: 3,
        action: PlayerActionType.BUY_AMMO,
        amount: 100,
      });
      await flushMicrotasks();

      // Host rejects forged action from non-admin spectator
      expect(host.session.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!.ammoRemaining).toBe(
        hostRed3AmmoBefore,
      );

      // Host continues driving cleanly
      const start = { ...host.session.getPhysicsBridge().getRobotState(3)!.position };
      stepDriveForward(host, 25, nowRef, guest);
      const end = host.session.getPhysicsBridge().getRobotState(3)!.position;
      expect(Math.hypot(end.x - start.x, end.y - start.y)).toBeGreaterThan(0.3);
    } finally {
      await host.dispose();
      await guest.dispose();
    }
  });

  it('Accepts inbound Base HitReport (slot === 10) on Host and preserves real ref.isFortressActive in MatchTick', async () => {
    const { host, guest, pumpBoth } = await setupHostAndGuest7v7();
    try {
      // Destroy Red Outpost so Red Base (victimId = 10, slot === 10) is vulnerable
      host.session.applyRefereeCommand('set-red-outpost-hp', undefined, 0);
      await pumpBoth();
      expect(host.session.getLatestMatchSnapshot().redBaseInvulnerable).toBe(false);

      const redBaseBefore = host.session.getLatestMatchSnapshot().redBaseHp;
      expect(redBaseBefore).toBeGreaterThan(0);

      // Guest Blue 3 fires & reports a valid Base armor hit (`victimId: 10` -> `slot === 10`)
      const hostPeerId = guest.mp.getHostMigrationSnapshot().actingHostPeerId!;
      guest.mp.sendEnvelope(
        {
          fireShot: {
            shotId: 7701,
            shooterId: 103,
            muzzlePos: { x: 0, y: 0, z: 2.0 },
            muzzleVel: { x: 0, y: 0, z: 24 },
            ammoType: AmmoType.AMMO_17MM,
          },
        },
        hostPeerId,
      );
      await flushMicrotasks();
      guest.mp.sendEnvelope(
        {
          hitReport: {
            attackerId: 103,
            victimId: 10,
            armorId: 0,
            targetType: HitTargetType.HIT_TARGET_ARMOR,
            shotId: 7701,
            impactSpeed: 24,
            hitPosXMm: 0,
            hitPosYMm: 0,
            ammoType: AmmoType.AMMO_17MM,
          },
        },
        hostPeerId,
      );
      await flushMicrotasks();
      await pumpBoth();

      const redBaseAfterHost = host.session.getLatestMatchSnapshot().redBaseHp;
      const redBaseAfterGuest = guest.session.getLatestMatchSnapshot().redBaseHp;
      expect(redBaseAfterHost).toBeLessThan(redBaseBefore);
      expect(redBaseAfterGuest).toBe(redBaseAfterHost);

      // Verify `buildMatchTickFromSnapshot` does NOT overwrite `ref.isFortressActive(robotId)` with `ammoReserve > 0`
      const snap = host.session.getLatestMatchSnapshot();
      const ref = host.session.getRefereeEngine();
      const patchedSnap = {
        ...snap,
        robots: snap.robots.map((r) =>
          r.robotId === 3 ? { ...r, ammoReserve: 120 } : r,
        ),
      };
      expect(ref.isFortressActive(3)).toBe(false);
      const tickWhenInactive = buildMatchTickFromSnapshot(patchedSnap, 42, Date.now(), {
        referee: ref,
      });
      const r3Inactive = tickWhenInactive.robots?.find((r) => r.robotId === 3);
      expect(r3Inactive?.isFortressActive).toBe(false);

      const mockActiveRef = Object.assign(Object.create(Object.getPrototypeOf(ref)), ref, {
        isFortressActive: (id: number) => id === 3,
      });
      const zeroReserveSnap = {
        ...snap,
        robots: snap.robots.map((r) =>
          r.robotId === 3 ? { ...r, ammoReserve: 0 } : r,
        ),
      };
      const tickWhenActive = buildMatchTickFromSnapshot(zeroReserveSnap, 43, Date.now(), {
        referee: mockActiveRef,
      });
      const r3Active = tickWhenActive.robots?.find((r) => r.robotId === 3);
      expect(r3Active?.isFortressActive).toBe(true);
    } finally {
      await host.dispose();
      await guest.dispose();
    }
  });
});
