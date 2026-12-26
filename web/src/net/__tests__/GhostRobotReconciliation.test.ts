// @vitest-environment jsdom
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { MatchStage } from '@/contracts';
import { IdentityService, type StorageLike } from '@/identity/IdentityService';
import { encodeEnvelope } from '../ProtoCodec';
import { LocalEngineClient } from '../LocalEngineClient';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { OfficialRobotRosterCardItem } from '@/ui/hud/scoreboard/RobotRosterCardItem';
import { getRosterForArena } from '@/ui/hud/hudUtils';
import type { ArenaHudMemberInfo } from '@/ui/hud/hudTypes';

class MemoryStorage implements StorageLike {
  private readonly map = new Map<string, string>();
  getItem(k: string): string | null { return this.map.get(k) ?? null; }
  setItem(k: string, v: string): void { this.map.set(k, v); }
  removeItem(k: string): void { this.map.delete(k); }
}

type BusReceiver = (data: unknown, peerId: string) => void;
interface BusEndpoint {
  selfId: string;
  receivers: Map<string, BusReceiver>;
  joinListeners: Array<(peerId: string) => void>;
  leaveListeners: Array<(peerId: string) => void>;
}

function createControllableWebRtcBus() {
  const endpoints = new Map<string, BusEndpoint>();
  const makeLoader = (selfId: string) => async (kind: 'mqtt' | 'nostr') => {
    if (kind !== 'mqtt') return null;
    return {
      kind,
      selfId,
      joinRoom: () => {
        const ep: BusEndpoint = {
          selfId,
          receivers: new Map(),
          joinListeners: [],
          leaveListeners: [],
        };
        endpoints.set(selfId, ep);
        return {
          makeAction: (ns: string) => {
            const send = async (data: unknown, target?: string | string[] | null) => {
              queueMicrotask(() => {
                for (const [id, other] of endpoints.entries()) {
                  if (id === selfId) continue;
                  if (typeof target === 'string' && id !== target) continue;
                  other.receivers.get(ns)?.(data, selfId);
                }
              });
              return [];
            };
            return [send, (cb: BusReceiver) => { ep.receivers.set(ns, cb); }, () => {}];
          },
          onPeerJoin: (cb: (peerId: string) => void) => {
            ep.joinListeners.push(cb);
            queueMicrotask(() => {
              for (const [id, other] of endpoints.entries()) {
                if (id === selfId) continue;
                cb(id);
                for (const ocb of other.joinListeners) ocb(selfId);
              }
            });
          },
          onPeerLeave: (cb: (peerId: string) => void) => {
            ep.leaveListeners.push(cb);
          },
          getPeers: () => ({}),
          leave: async () => {
            endpoints.delete(selfId);
            for (const other of endpoints.values()) {
              for (const cb of other.leaveListeners) cb(selfId);
            }
          },
        } as unknown as import('trystero').Room;
      },
    };
  };
  return { endpoints, makeLoader };
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function createTwoPlayerRig(roomCode: string, hostRobotId = 3, guestRobotId = 103) {
  const bus = createControllableWebRtcBus();
  const hostIdSvc = new IdentityService({ storage: new MemoryStorage() });
  const guestIdSvc = new IdentityService({ storage: new MemoryStorage() });
  const hostId = await hostIdSvc.createIdentity('GhostTestHost');
  const guestId = await guestIdSvc.createIdentity('GhostTestGuest');

  let nowMs = 1_765_000_000_000;
  const nowFn = () => nowMs;

  const hostMgr = new UnifiedMultiplayerManager({
    identityService: hostIdSvc,
    localEngineClient: new LocalEngineClient(),
    webrtcStrategyLoader: bus.makeLoader('peer-host'),
    enableBroadcastChannel: false,
    hostMigrationConfig: { enableTimers: false, nowFn },
  });
  const guestMgr = new UnifiedMultiplayerManager({
    identityService: guestIdSvc,
    localEngineClient: new LocalEngineClient(),
    webrtcStrategyLoader: bus.makeLoader('peer-guest'),
    enableBroadcastChannel: false,
    hostMigrationConfig: { enableTimers: false, nowFn },
  });

  const hostSession = new WebLocalSession({
    enableWasmWorker: false,
    allowKinematicFallback: true,
    reportPhysicsErrorsToStore: false,
    initialArenaId: 'rmuc2027_7v7',
    initialRobotId: hostRobotId,
    initialCameraMode: 1,
  });
  const guestSession = new WebLocalSession({
    enableWasmWorker: false,
    allowKinematicFallback: true,
    reportPhysicsErrorsToStore: false,
    initialArenaId: 'rmuc2027_7v7',
    initialRobotId: guestRobotId,
    initialCameraMode: 1,
  });

  await hostSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', hostRobotId, 1);
  await guestSession.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', guestRobotId, 1);

  const hostBridge = new MultiplayerSessionBridge(hostMgr, hostSession, {
    enableFallbackTimer: false,
    nowFn,
  });
  const guestBridge = new MultiplayerSessionBridge(guestMgr, guestSession, {
    enableFallbackTimer: false,
    nowFn,
  });
  hostBridge.start();
  guestBridge.start();

  await hostMgr.hostRoom({
    roomName: 'Ghost Reconcile 7V7',
    arenaId: 'rmuc2027_7v7',
    venueId: 'default_studio',
    format: '7V7',
    roomCode,
    broadcastInLobby: false,
    role: 0,
    robotId: hostRobotId,
    profileId: 'wheel_leg',
  });
  await guestMgr.joinRoomByCode(roomCode);
  await wait(80);
  expect(guestMgr.selectSeat(guestRobotId, 0, 'wheel_leg').ok).toBe(true);
  await wait(60);

  const pumpBoth = async () => {
    nowMs += 200;
    hostBridge.pumpNow(nowMs, true);
    guestBridge.pumpNow(nowMs, true);
    await wait(40);
    hostSession.stepFrame(1 / 60);
    guestSession.stepFrame(1 / 60);
    nowMs += 200;
    hostBridge.pumpNow(nowMs, true);
    guestBridge.pumpNow(nowMs, true);
    await wait(40);
  };

  await pumpBoth();

  const cleanup = async () => {
    hostBridge.stop();
    guestBridge.stop();
    hostSession.dispose();
    guestSession.dispose();
    await guestMgr.dispose();
    await hostMgr.dispose();
  };

  return {
    bus,
    hostId,
    guestId,
    hostMgr,
    guestMgr,
    hostSession,
    guestSession,
    hostBridge,
    guestBridge,
    pumpBoth,
    advanceNow: (deltaMs: number) => { nowMs += deltaMs; },
    getNow: () => nowMs,
    cleanup,
  };
}

describe('GhostRobotReconciliation — Authoritative Member Roster & Zero Ghost Robots', () => {
  it('1. Rapid seat switch (Red 4 -> Blue 103) + delayed/out-of-order ClientFrame for Red 4 NEVER resurrects Red 4 as a ghost robot; Host async seat-switch window also emits zero ghosts', async () => {
    const rig = await createTwoPlayerRig('910001', 3, 4);
    try {
      // Initially: Host owns Red 3, Guest owns Red 4 (both online)
      expect(rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)?.isOnline).toBe(true);
      expect(rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 4)?.isOnline).toBe(true);

      // Guest rapidly switches seats: Red 4 -> Blue 103
      expect(rig.guestMgr.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
      await rig.guestSession.setLocalPlayerSeat(103, 'wheel_leg', 1);
      await wait(60);

      // Stale / out-of-order ClientFrame for Red 4 arrives from Guest's peerId AFTER Guest already switched to Blue 103!
      const staleRed4Frame = encodeEnvelope({
        clientFrame: rig.guestMgr.remoteSync.encodeLocalClientFrame({
          robotId: 4,
          clientTick: 999,
          profileId: 'wheel_leg',
          position: { x: 1.5, y: -0.5, z: 0.25 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        }),
      });
      rig.bus.endpoints.get('peer-host')!.receivers.get('ch0-pose')?.(staleRed4Frame, 'peer-guest');
      await rig.pumpBoth();

      // Red 4 MUST stay completely offline & 未参战 on BOTH Host and Guest, with zero remoteSync track or physics body!
      const hostRed4 = rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 4)!;
      const guestRed4 = rig.guestSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 4)!;
      expect(hostRed4.isOnline).toBe(false);
      expect(hostRed4.hasParticipated).toBe(false);
      expect(guestRed4.isOnline).toBe(false);
      expect(guestRed4.hasParticipated).toBe(false);
      expect(rig.hostMgr.remoteSync.getLatestRobotPose(4)).toBeNull();
      expect(rig.guestMgr.remoteSync.getLatestRobotPose(4)).toBeNull();
      expect(rig.hostSession.getPhysicsBridge().getRobotState(4)).toBeNull();
      expect(rig.guestSession.getPhysicsBridge().getRobotState(4)).toBeNull();

      // ONLY Red 3 (Host) and Blue 103 (Guest) are online!
      const hostOnlineIds = rig.hostSession
        .getLatestMatchSnapshot()
        .robots.filter((r) => r.isOnline)
        .map((r) => r.robotId)
        .sort((a, b) => a - b);
      const guestOnlineIds = rig.guestSession
        .getLatestMatchSnapshot()
        .robots.filter((r) => r.isOnline)
        .map((r) => r.robotId)
        .sort((a, b) => a - b);
      expect(hostOnlineIds).toEqual([3, 103]);
      expect(guestOnlineIds).toEqual([3, 103]);

      // Also verify Host's async seat-switch window: Host calls selectSeat(1, 0) BEFORE setLocalPlayerSeat(1) completes,
      // and pumpNow() fires mid-transition -> MUST NOT re-inject old robot #3 into remoteSync or resurrect #3 as a ghost!
      expect(rig.hostMgr.selectSeat(1, 0, 'wheel_leg').ok).toBe(true);
      rig.hostBridge.pumpNow(rig.getNow() + 50, true);
      await rig.hostSession.setLocalPlayerSeat(1, 'wheel_leg', 1);
      await rig.pumpBoth();

      const hostOldRed3 = rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      const guestOldRed3 = rig.guestSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      expect(hostOldRed3.isOnline).toBe(false);
      expect(hostOldRed3.hasParticipated).toBe(false);
      expect(guestOldRed3.isOnline).toBe(false);
      expect(guestOldRed3.hasParticipated).toBe(false);
      expect(rig.hostMgr.remoteSync.getLatestRobotPose(3)).toBeNull();
      expect(rig.hostSession.getPhysicsBridge().getRobotState(3)).toBeNull();
    } finally {
      await rig.cleanup();
    }
  });

  it('2. Manually injected orphan/ghost online robots self-heal immediately to 未参战, and reset_match wipes ALL unowned / offline / forced robots back to 未参战 on BOTH Host & Guest', async () => {
    const rig = await createTwoPlayerRig('910002', 3, 103);
    try {
      // Inject ghost/orphan online robots on Host (Red 1 in session + Blue 104 in referee & remoteSync) and Guest (Red 7)
      rig.hostSession.setRemotePlayerOnline(1, true, 'wheel_leg');
      rig.hostSession.getRefereeEngine().setRobotOnline(104, true);
      rig.hostMgr.remoteSync.ingestClientFrame(
        rig.hostMgr.remoteSync.encodeLocalClientFrame({
          robotId: 104,
          clientTick: 1,
          profileId: 'wheel_leg',
          position: { x: -2, y: 1, z: 0.25 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        }),
        rig.getNow(),
        'webrtc',
        'ghost-peer',
      );
      rig.guestSession.setRemotePlayerOnline(7, true, 'tunnel_sentry');

      // One reconciliation/pump cycle self-heals ALL unowned ghost robots back to 未参战!
      await rig.pumpBoth();

      for (const ghostId of [1, 7, 104]) {
        const hRobot = rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === ghostId)!;
        const gRobot = rig.guestSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === ghostId)!;
        expect(hRobot.isOnline, `Host ghost #${ghostId} must be offline`).toBe(false);
        expect(hRobot.hasParticipated, `Host ghost #${ghostId} must be 未参战`).toBe(false);
        expect(gRobot.isOnline, `Guest ghost #${ghostId} must be offline`).toBe(false);
        expect(gRobot.hasParticipated, `Guest ghost #${ghostId} must be 未参战`).toBe(false);
        expect(rig.hostMgr.remoteSync.getLatestRobotPose(ghostId)).toBeNull();
        expect(rig.guestMgr.remoteSync.getLatestRobotPose(ghostId)).toBeNull();
        expect(rig.hostSession.getPhysicsBridge().getRobotState(ghostId)).toBeNull();
        expect(rig.guestSession.getPhysicsBridge().getRobotState(ghostId)).toBeNull();
      }

      // Now enter a live match, force-login Blue 101, inject another ghost Red 4, and trigger reset_match!
      rig.hostSession.applyRefereeCommand('start-running');
      rig.hostSession.applyRefereeCommand('force_login_robot', 101);
      rig.hostSession.setRemotePlayerOnline(4, true, 'wheel_leg');
      rig.hostSession.applyRefereeCommand('reset_match');
      await wait(80);
      await rig.pumpBoth();

      // After reset_match: stage is NotStarted; ONLY the 2 actually online seated players (#3 and #103) are active!
      // EVERY other robot (ghost #4, forced #101, etc.) is strictly 未参战 (isOnline=false, hasParticipated=false)!
      expect(rig.hostSession.getLatestMatchSnapshot().stage).toBe(MatchStage.NotStarted);
      expect(rig.guestSession.getLatestMatchSnapshot().stage).toBe(MatchStage.NotStarted);

      for (const r of rig.hostSession.getLatestMatchSnapshot().robots) {
        const shouldBeOnline = r.robotId === 3 || r.robotId === 103;
        expect(r.isOnline, `Host robot #${r.robotId} isOnline`).toBe(shouldBeOnline);
        expect(r.hasParticipated, `Host robot #${r.robotId} hasParticipated`).toBe(shouldBeOnline);
        expect(Boolean(rig.hostSession.getPhysicsBridge().getRobotState(r.robotId))).toBe(shouldBeOnline);
      }
      for (const r of rig.guestSession.getLatestMatchSnapshot().robots) {
        const shouldBeOnline = r.robotId === 3 || r.robotId === 103;
        expect(r.isOnline, `Guest robot #${r.robotId} isOnline`).toBe(shouldBeOnline);
        expect(r.hasParticipated, `Guest robot #${r.robotId} hasParticipated`).toBe(shouldBeOnline);
        expect(Boolean(rig.guestSession.getPhysicsBridge().getRobotState(r.robotId))).toBe(shouldBeOnline);
      }
    } finally {
      await rig.cleanup();
    }
  });

  it('3. Non-match (NotStarted) offline -> 未参战; Live Match (InProgress) offline -> 离线; post-match reset_match -> 未参战 (backend + RosterCard UI)', async () => {
    const rig = await createTwoPlayerRig('910003', 3, 103);
    const blue3Meta = getRosterForArena('rmuc2027_7v7', 'blue').find((m) => m.robotId === 103)!;
    const offlineBlue3Member: ArenaHudMemberInfo = {
      robotId: 103,
      peerId: 'peer-guest',
      publicPlayerId: rig.guestId.publicPlayerId,
      displayName: 'GhostTestGuest',
      isOnline: false,
      isOwner: false,
      isActingHost: false,
      isHost: false,
      isAdmin: false,
      isSelf: false,
      connectionPath: 'lan-direct',
    };

    try {
      // --- Part A: Non-Match (NotStarted) -> Guest disconnects -> Blue 103 becomes 未参战 ---
      expect(rig.hostSession.getLatestMatchSnapshot().stage).toBe(MatchStage.NotStarted);
      expect(rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)?.isOnline).toBe(true);

      await rig.guestMgr.leaveRoom();
      await wait(70);
      await rig.pumpBoth();

      const nonMatchOff = rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
      expect(nonMatchOff.isOnline).toBe(false);
      expect(nonMatchOff.hasParticipated).toBe(false);
      expect(rig.hostSession.getPhysicsBridge().getRobotState(103)).toBeNull();
      expect(rig.hostMgr.remoteSync.getLatestRobotPose(103)).toBeNull();

      // RosterCard UI in NotStarted MUST render 未参战 (even if an offline member record still references seat 103!)
      const notStartedCardHtml = renderToStaticMarkup(
        React.createElement(OfficialRobotRosterCardItem, {
          meta: blue3Meta,
          unit: nonMatchOff,
          member: offlineBlue3Member,
          mirrorRight: true,
          isSelected: false,
          isLocalPlayer: false,
          canSeeTeamInfo: true,
          matchStage: MatchStage.NotStarted,
          hasRosterMembership: true,
          onHoverStart: () => {},
          onHoverEnd: () => {},
        }),
      );
      expect(notStartedCardHtml).toContain('data-roster-unjoined-badge="true"');
      expect(notStartedCardHtml).toContain('未参战');
      expect(notStartedCardHtml).not.toContain('离线');

      // --- Part B: Guest rejoins, claims Blue 103, match enters InProgress, then Guest disconnects mid-match -> 离线 ---
      await rig.guestMgr.joinRoomByCode('910003');
      await wait(80);
      expect(rig.guestMgr.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
      await rig.guestSession.setLocalPlayerSeat(103, 'wheel_leg', 1);
      await wait(60);
      await rig.pumpBoth();

      rig.hostSession.applyRefereeCommand('start-running');
      await rig.pumpBoth();
      expect(rig.hostSession.getLatestMatchSnapshot().stage).toBe(MatchStage.InProgress);
      expect(rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)?.isOnline).toBe(true);

      // Guest abruptly drops mid-match!
      await rig.guestMgr.leaveRoom();
      await wait(70);
      await rig.pumpBoth();

      const midMatchOff = rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
      expect(midMatchOff.isOnline).toBe(false);
      expect(midMatchOff.hasParticipated).toBe(true);
      expect(rig.hostSession.getPhysicsBridge().getRobotState(103)).toBeNull();
      expect(rig.hostMgr.remoteSync.getLatestRobotPose(103)).toBeNull();

      // RosterCard UI in InProgress MUST render 离线 (NOT 未参战, NOT online)!
      const inProgressCardHtml = renderToStaticMarkup(
        React.createElement(OfficialRobotRosterCardItem, {
          meta: blue3Meta,
          unit: midMatchOff,
          member: offlineBlue3Member,
          mirrorRight: true,
          isSelected: false,
          isLocalPlayer: false,
          canSeeTeamInfo: true,
          matchStage: MatchStage.InProgress,
          hasRosterMembership: true,
          onHoverStart: () => {},
          onHoverEnd: () => {},
        }),
      );
      expect(inProgressCardHtml).toContain('离线');
      expect(inProgressCardHtml).not.toContain('未参战');

      // --- Part C: Host triggers reset_match while Guest is still gone -> Blue 103 transitions 离线 -> 未参战 ---
      rig.hostSession.applyRefereeCommand('reset_match');
      await wait(60);
      await rig.pumpBoth();

      const afterReset103 = rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 103)!;
      const afterReset3 = rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 3)!;
      expect(afterReset103.isOnline).toBe(false);
      expect(afterReset103.hasParticipated).toBe(false);
      expect(afterReset3.isOnline).toBe(true);
      expect(afterReset3.hasParticipated).toBe(true);
    } finally {
      await rig.cleanup();
    }
  });

  it('4. Reconnecting player with same publicPlayerId under a new peerId evicts stale offline duplicate member and never leaves behind a ghost robot', async () => {
    const rig = await createTwoPlayerRig('910004', 3, 104);
    try {
      expect(rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 104)?.isOnline).toBe(true);

      // Simulate an offline duplicate member entry left in Host snapshot for the Guest's publicPlayerId on seat #104
      const hostSnapInternal = rig.hostMgr as unknown as {
        snapshot: { members: Array<Record<string, unknown>> };
        updateSnapshot: (patch: Record<string, unknown>) => void;
      };
      hostSnapInternal.updateSnapshot({
        members: hostSnapInternal.snapshot.members.map((m) =>
          m.peerId === 'peer-guest' ? { ...m, peerId: 'peer-guest-old', isOnline: false } : m,
        ),
      });
      await rig.pumpBoth();

      // In NotStarted, offline member's seat #104 immediately becomes 未参战!
      const offline104 = rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 104)!;
      expect(offline104.isOnline).toBe(false);
      expect(offline104.hasParticipated).toBe(false);

      // Same identity reconnects with a NEW peerId (`peer-guest-reconnected`) and claims Blue 103
      const guest2Mgr = new UnifiedMultiplayerManager({
        identityService: (rig.guestMgr as unknown as { identity: IdentityService }).identity,
        localEngineClient: new LocalEngineClient(),
        webrtcStrategyLoader: rig.bus.makeLoader('peer-guest-reconnected'),
        enableBroadcastChannel: false,
        hostMigrationConfig: { enableTimers: false, nowFn: rig.getNow },
      });
      await rig.guestMgr.leaveRoom();
      await guest2Mgr.joinRoomByCode('910004');
      await wait(90);
      expect(guest2Mgr.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
      await wait(60);
      await rig.pumpBoth();

      // Old offline duplicate peer entry for the same publicPlayerId was evicted cleanly!
      const matchingByPub = rig.hostMgr
        .getSnapshot()
        .members.filter((m) => m.publicPlayerId === rig.guestId.publicPlayerId);
      expect(matchingByPub).toHaveLength(1);
      expect(matchingByPub[0].peerId).toBe('peer-guest-reconnected');
      expect(matchingByPub[0].robotId).toBe(103);

      // Seat #104 stays strictly 未参战 while #3 and #103 are the ONLY online robots!
      const h104 = rig.hostSession.getLatestMatchSnapshot().robots.find((r) => r.robotId === 104)!;
      expect(h104.isOnline).toBe(false);
      expect(h104.hasParticipated).toBe(false);
      expect(
        rig.hostSession
          .getLatestMatchSnapshot()
          .robots.filter((r) => r.isOnline)
          .map((r) => r.robotId)
          .sort((a, b) => a - b),
      ).toEqual([3, 103]);

      await guest2Mgr.dispose();
    } finally {
      await rig.cleanup();
    }
  });
});
