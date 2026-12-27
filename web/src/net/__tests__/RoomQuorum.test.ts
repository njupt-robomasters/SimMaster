import { describe, expect, it, vi } from 'vitest';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { EMPTY_DIRECT_INPUT } from '@/sim/sessionFrameAssembler';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { WebRtcRoomTransport } from '../WebRtcRoomTransport';
import { recoveryRoom } from './roomRecoveryFixture';

describe('Room quorum', () => {
  it('a lone guest never becomes host and can still drive and aim with adjudication suspended', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    const player = room.guests[0];
    const session = new WebLocalSession({ enableWasmWorker: false, allowKinematicFallback: true });
    const bridge = new MultiplayerSessionBridge(player, session, { enableFallbackTimer: false });
    try {
      expect(player.selectSeat(103, 0, 'wheel_leg').ok).toBe(true);
      await vi.waitFor(() => expect(room.host.getSnapshot().members.find(m => m.peerId === 'pilot')?.robotId).toBe(103));
      await session.startArena('rmuc2027_7v7', 'default_studio', 'wheel_leg', 103);
      bridge.start();
      session.applyRefereeCommand('start-running');
      await room.host.leaveRoom();
      room.advance(20000);
      player.tickSelfHealing();
      expect(player.getSnapshot()).toMatchObject({ isHost: false, lastError: 'ROOM_QUORUM_LOST' });
      const state = () => session.getPhysicsBridge().getRobotState(103)!;
      const start = { ...state().position };
      const yaw = state().gimbalWorldYawRad;
      const current = () => session.getRefereeEngine().getSnapshot();
      const clock = current().phaseRemainingSeconds;
      const score = current().redScore;
      session.applyRefereeCommand('set-red-score', undefined, score + 7);
      session.pushInput({ ...EMPTY_DIRECT_INPUT, cameraMode: 1, moveForward: 1, gimbalYawDeltaRad: 0.2 });
      session.stepFrame(0.05);
      expect(current().phaseRemainingSeconds).toBe(clock);
      expect(current().redScore).toBe(score);
      expect(Math.hypot(state().position.x - start.x, state().position.y - start.y)).toBeGreaterThan(0.001);
      expect(state().gimbalWorldYawRad).not.toBeCloseTo(yaw, 3);
      bridge.stop();
      session.stepFrame(0.05);
      expect(current().phaseRemainingSeconds).toBeLessThan(clock);
    } finally {
      bridge.stop();
      session.dispose();
      await room.dispose();
    }
  });

  it('recovers a silent two-peer outage without needing a fresh transport join event', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    const [pilot] = room.guests;
    try {
      const partition = new Map(room.bus.endpoints);
      room.bus.endpoints.clear();
      room.advance(9000);
      for (const node of [room.host, pilot]) node.tickSelfHealing();
      await Promise.resolve();
      for (const node of [room.host, pilot]) {
        expect(node.getHostMigrationController().isMutationFrozen()).toBe(true);
        expect(node.getSnapshot().lastError).toBe('ROOM_QUORUM_LOST');
      }
      vi.spyOn(WebRtcRoomTransport.prototype, 'getPeerDiagnosis').mockReturnValue({
        path: 'turn-relay', inspectedAtMs: Date.now(), rttMs: 37,
      });
      for (const [id, endpoint] of partition) room.bus.endpoints.set(id, endpoint);
      room.advance(3000);
      for (const node of [room.host, pilot]) node.tickSelfHealing();
      await vi.waitFor(() => {
        for (const node of [room.host, pilot]) {
          expect(node.getHostMigrationController().isMutationFrozen()).toBe(false);
          expect(node.getSnapshot()).toMatchObject({
            isHost: node === room.host, status: 'connected', lastError: null,
            localConnectionPath: node === room.host ? 'local-host' : 'turn-relay',
          });
          expect(node.getSnapshot().members.filter(m => m.isVerifiedIdentity && m.isOnline)).toHaveLength(2);
        }
      });
    } finally {
      vi.restoreAllMocks();
      await room.dispose();
    }
  });

  it('lets an original host continue alone only after a confirmed departure', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    try {
      await room.guests[0].leaveRoom();
      expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(false);
      expect(room.host.getSnapshot().lastError).toBeNull();
      await room.guests[0].joinRoomByCode('197538');
      await vi.waitFor(() => expect(room.guests[0].getSnapshot().status).toBe('connected'));
      room.bus.endpoints.delete('pilot');
      for (const leave of room.bus.endpoints.get('host')!.leaveListeners) leave('pilot');
      expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(true);
      expect(room.host.getSnapshot().lastError).toBe('ROOM_QUORUM_LOST');
      expect(room.host.publishAuthoritativeMatchTick({ sequence: 42 })).toBe(false);
      for (const join of room.bus.endpoints.get('host')!.joinListeners) join('pilot');
      expect(room.host.getHostMigrationSnapshot().unreachablePeerIds).toEqual(['pilot']);
      expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(true);
      await room.guests[0].joinRoomByCode('197538');
      await vi.waitFor(() => expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(false));
      expect(room.host.getSnapshot().lastError).toBeNull();
    } finally {
      await room.dispose();
    }
  });
});
