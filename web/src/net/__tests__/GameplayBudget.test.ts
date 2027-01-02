import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_LOBBY_RULES, MatchStage } from '@/contracts';
import { RefereeEngine2027 } from '@/sim/referee/RefereeEngine2027';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { buildMatchTickFromSnapshot, MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { decodeEnvelope, encodeEnvelope, type MatchTickMsg } from '../ProtoCodec';
import { RemoteRobotSyncAdapter, type LocalRobotPoseInput } from '../RemoteRobotSyncAdapter';
import { startRoomFrameFallback } from '../sync/roomFrameFallback';
import type { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';

const arenaId = 'rmuc2027_7v7';

describe('4-channel gameplay budget', () => {
  it.each([true, false])('shares one fallback cadence and releases the worker URL, worker available %s', (available) => {
    vi.useFakeTimers({ now: 0 });
    let poseTime = 0;
    const advance = vi.fn(() => { poseTime = Date.now(); });
    const terminate = vi.fn();
    let workerTick = () => {};
    vi.stubGlobal('Worker', class {
      onmessage: (() => void) | null = null;
      terminate = terminate;
      constructor() {
        if (!available) throw new Error('Worker disabled');
        workerTick = () => { this.onmessage?.(); };
      }
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:test-clock');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const stop = startRoomFrameFallback(advance, () => Date.now() - poseTime);
    try {
      expect(revoke).toHaveBeenCalledTimes(available ? 0 : 1);
      vi.advanceTimersByTime(249);
      workerTick();
      expect(advance).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      workerTick();
      expect(advance).toHaveBeenCalledTimes(1);
      vi.setSystemTime(500);
      workerTick();
      expect(advance).toHaveBeenCalledTimes(available ? 2 : 1);
      stop();
      vi.advanceTimersByTime(500);
      expect(advance).toHaveBeenCalledTimes(available ? 2 : 1);
      expect(terminate).toHaveBeenCalledTimes(available ? 1 : 0);
      expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:test-clock');
    } finally {
      stop();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('keeps a real two-driver 7V7 Ch1 under 600 bytes including current and former drivers', () => {
    const referee = new RefereeEngine2027(arenaId, () => 0.5, { defaultRobotsOffline: true });
    referee.setRobotOnline(3, true);
    referee.setRobotOnline(103, true);
    const sample = () => {
      const tick = buildMatchTickFromSnapshot(referee.getSnapshot(), 12345, 1_800_000_000_000, { referee, metaRevision: 32 });
      const bytes = encodeEnvelope({ matchTick: { ...tick, memberRttMs: [0, 42] } });
      expect(bytes.length).toBeLessThan(600);
      const decoded = decodeEnvelope(bytes).matchTick!;
      expect(decoded.robots?.map(r => r.robotId)).toEqual([3, 103]);
      expect(decoded.memberRttMs).toEqual([0, 42]);
      expect(encodeEnvelope({ matchTick: decoded })).toEqual(bytes);
      return decoded;
    };
    expect(sample().stage).toBe(MatchStage.NotStarted);
    referee.skipToStage(MatchStage.InProgress);
    referee.advance(0.25);
    expect(sample().stage).toBe(MatchStage.InProgress);
    referee.setRobotOnline(103, false);
    expect(sample().robots?.[1]).toMatchObject({ online: false, hasEverJoined: true });
  });

  it('preserves optional zero values and array positions in Ch1 and WELCOME', () => {
    const matchTick = {
      format: 0, currentRound: 0, totalRounds: 0, memberRttMs: [0, 1, 0],
      robots: [{ robotId: 3, hp: 0, online: false, customCoolingRate: 0 }],
      red: { minimumBaseHp: 0, firstDamage: 0, firstShot: 0, dartWindowSeconds: 0 },
    };
    expect(decodeEnvelope(encodeEnvelope({ matchTick })).matchTick).toMatchObject(matchTick);
    const welcome = { epoch: 1, roomMeta: { roomCode: '123456' }, matchTick };
    expect(decodeEnvelope(encodeEnvelope({ welcome })).welcome?.matchTick).toMatchObject(matchTick);
  });

  it('emits Ch0 at 30 Hz with packed int16 joints on every frame, Ch1 at 2/10 Hz, and one fallback pump', async () => {
    const session = new WebLocalSession({ enableWasmWorker: false });
    const remoteSync = new RemoteRobotSyncAdapter();
    const poses: boolean[] = [];
    const poseTimes: number[] = [];
    const ticks: MatchTickMsg[] = [];
    const snap = {
      roomCode: '123456', status: 'hosting', arenaId, isHost: true, hostUid: 'host', epoch: 1,
      arenaEpoch: 0, metaRevision: 1, rules: DEFAULT_LOBBY_RULES,
      members: [{ uid: 'host', robotId: 3, role: 0, isOnline: true, isVerifiedIdentity: true, profileId: 'wheel_leg' }],
    };
    const subscribe = () => () => {};
    const manager = {
      remoteSync, subscribe, tickSelfHealing: vi.fn(), onEnvelope: subscribe, onMatchTick: subscribe, onWorldFrame: subscribe, onWelcome: subscribe,
      getSnapshot: () => snap, isMutationFrozen: () => false, getSelfPeerId: () => 'host',
      getAuthorityFence: () => ({ authorityEpoch: 1, arenaEpoch: 0, metaRevision: 1 }),
      getSeatProfile: () => undefined, syncArenaEpoch: () => {}, getAcceptedMatchTick: () => null,
      sendLocalRobotPose(input: LocalRobotPoseInput) {
        const clientFrame = remoteSync.encodeLocalClientFrame(input);
        expect(clientFrame).not.toHaveProperty('profileId');
        const wire = decodeEnvelope(encodeEnvelope({ clientFrame })).clientFrame!;
        poses.push(Boolean(wire.packedJoints?.byteLength));
        poseTimes.push(Date.now());
        expect(wire).not.toHaveProperty('profileId');
      },
      publishAuthoritativeMatchTick: (tick: MatchTickMsg) => ticks.push(tick),
    };
    const bridge = new MultiplayerSessionBridge(manager as unknown as UnifiedMultiplayerManager, session);
    try {
      await session.startArena(arenaId, 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      vi.useFakeTimers({ now: 0 });
      bridge.start();
      const stepSecond = () => {
        const start = Date.now();
        ticks.length = 0;
        poses.length = 0;
        poseTimes.length = 0;
        for (let frame = 1; frame <= 60; frame++) {
          vi.advanceTimersByTime(start + Math.round(frame * 1000 / 60) - Date.now());
          session.stepFrame(1 / 60);
        }
        expect(poses).toEqual(Array.from({ length: 30 }, () => true));
        const gaps = poseTimes.slice(1).map((time, i) => time - poseTimes[i]);
        expect(Math.min(...gaps)).toBeGreaterThanOrEqual(33);
        expect(Math.max(...gaps)).toBeLessThanOrEqual(34);
      };
      stepSecond();
      expect(ticks).toHaveLength(2);
      // Practice shots stay on the battle cadence even before a match starts.
      for (let i = 0; i < 10; i++) expect(session.getRefereeEngine().tryFire(3, 24).allowed).toBe(true);
      stepSecond();
      expect(ticks).toHaveLength(10);
      session.getRefereeEngine().startMatch();
      stepSecond();
      expect(ticks).toHaveLength(10);
      vi.advanceTimersByTime(249);
      expect(poses).toHaveLength(30);
      vi.advanceTimersByTime(1);
      expect(poses).toHaveLength(31);
      expect(manager.tickSelfHealing).toHaveBeenCalledTimes(181);
    } finally {
      bridge.stop();
      session.dispose();
      vi.useRealTimers();
    }
  });
});
