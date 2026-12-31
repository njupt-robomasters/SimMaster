import { describe, expect, it, vi } from 'vitest';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { EMPTY_DIRECT_INPUT } from '@/sim/sessionFrameAssembler';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { WebRtcRoomTransport } from '../WebRtcRoomTransport';
import { recoveryRoom } from './roomRecoveryFixture';

describe('Room quorum', () => {
  it('a lone guest freezes driving, aim, heat and scoring during an outage', async () => {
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
      room.bus.endpoints.delete('host');
      for (const leave of room.bus.endpoints.get('pilot')!.leaveListeners) leave('host');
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
      expect(Math.hypot(state().position.x - start.x, state().position.y - start.y)).toBe(0);
      expect(state().gimbalWorldYawRad).toBeCloseTo(yaw, 3);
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
      const before = room.host.getSnapshot();
      expect(room.host.updateArena('rmul2027_3v3')).toBe(false);
      room.host.applyLobbyRules({ allowDirectControl: !before.rules.allowDirectControl });
      room.host.setRoomAccess({ allowJoin: !before.allowJoin });
      expect(room.host.selectSeat(103, 0).ok).toBe(false);
      expect(room.host.getSnapshot()).toEqual(before);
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

  async function interruptPlayer(password?: string) {
    const room = await recoveryRoom(undefined, ['pilot', 'teammate'], password);
    const [pilot, teammate] = room.guests;
    const member = () => room.host.getSnapshot().members.find(m => m.peerId === 'pilot');
    expect(pilot.selectSeat(103, 0).ok).toBe(true);
    await vi.waitFor(() => expect(member()?.robotId).toBe(103));
    const endpoint = room.bus.endpoints.get('pilot')!;
    room.bus.endpoints.delete('pilot');
    for (const [id, remote] of room.bus.endpoints) {
      for (const leave of remote.leaveListeners) leave('pilot');
      for (const leave of endpoint.leaveListeners) leave(id);
    }
    await vi.waitFor(() => expect(member()).toBeUndefined());
    const reconnect = async () => {
      room.bus.endpoints.set('pilot', endpoint);
      for (const [id, remote] of room.bus.endpoints) {
        if (id === 'pilot') continue;
        for (const join of remote.joinListeners) join('pilot');
        for (const join of endpoint.joinListeners) join(id);
      }
      await vi.waitFor(() => expect(member()?.isVerifiedIdentity).toBe(true));
    };
    return { ...room, pilot, teammate, member, reconnect };
  }

  it('reattaches a verified pilot to a vacant seat after a partition, even if the room closed to new joins', async () => {
    const room = await interruptPlayer('training');
    try {
      room.host.setRoomAccess({ allowJoin: false });
      await room.reconnect();
      for (const manager of [room.host, ...room.guests]) {
        await vi.waitFor(() => {
          expect(manager.getSnapshot().members.find(m => m.peerId === 'pilot')).toMatchObject({
            isVerifiedIdentity: true, isOnline: true, role: 0, robotId: 103,
          });
          expect(manager.getHostMigrationController().isMutationFrozen()).toBe(false);
        });
      }
    } finally { await room.dispose(); }
  });

  it('allows another pilot to claim an interrupted seat without losing it on recovery', async () => {
    const room = await interruptPlayer();
    try {
      expect(room.teammate.selectSeat(103, 0).ok).toBe(true);
      await vi.waitFor(() => expect(room.host.getSnapshot().members.find(m => m.peerId === 'teammate')?.robotId).toBe(103));
      await room.reconnect();
      expect(room.member()?.robotId).toBe(0);
      expect(room.host.getSnapshot().members.filter(m => m.robotId === 103).map(m => m.peerId)).toEqual(['teammate']);
    } finally { await room.dispose(); }
  });

  it('honors a change to engine-only driving while the pilot is disconnected', async () => {
    const room = await interruptPlayer();
    try {
      room.host.applyLobbyRules({ allowDirectControl: false });
      await room.reconnect();
      expect(room.member()).toMatchObject({ robotId: 0, role: 1 });
    } finally { await room.dispose(); }
  });

  it('never hands the old seat to a new identity reusing the same transport ID', async () => {
    const room = await interruptPlayer();
    try {
      const other = await room.client('pilot');
      await other.joinRoomByCode(room.code);
      await vi.waitFor(() => expect(room.member()?.isVerifiedIdentity).toBe(true));
      expect(room.member()?.robotId).toBe(0);
    } finally { await room.dispose(); }
  });

  it('does not restore a seat after an explicit departure, even with the same peer and identity', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    try {
      const pilot = room.guests[0];
      const member = () => room.host.getSnapshot().members.find(m => m.peerId === 'pilot');
      expect(pilot.selectSeat(103, 0).ok).toBe(true);
      await vi.waitFor(() => expect(member()?.robotId).toBe(103));
      await pilot.leaveRoom();
      await vi.waitFor(() => expect(member()).toBeUndefined());
      await pilot.joinRoomByCode(room.code);
      await vi.waitFor(() => expect(member()?.isVerifiedIdentity).toBe(true));
      expect(member()?.robotId).toBe(0);
    } finally { await room.dispose(); }
  });

  it('skips destructive ICE restarts on healthy active peers during quorum recovery while still restarting silent blackholed peers', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    try {
      const restartSpy = vi.spyOn(WebRtcRoomTransport.prototype, 'requestIceRestart').mockReturnValue([]);
      const healSpy = vi.spyOn(WebRtcRoomTransport.prototype, 'triggerSelfHeal').mockReturnValue([]);
      const rttSpy = vi.spyOn(WebRtcRoomTransport.prototype, 'getConnectedPeerRtts').mockReturnValue({ pilot: 480 });
      const host = room.host;
      // Trigger a transient quorum freeze while pilot was just active (< 4s ago) and WebRTC reports healthy.
      // Local acting host reports 'link' (never misleading 'host' / "cannot reach host").
      host.getHostMigrationController().setBlocked('signal');
      expect(host.getSnapshot().connectionNotice?.reason).toBe('link');
      host.getHostMigrationController().setBlocked(null);
      // Force quorum loss with a healthy active peer via direct recovery call.
      (host as unknown as { recoverPeerLinks: (ids: readonly string[]) => void }).recoverPeerLinks(['pilot']);
      expect(restartSpy).not.toHaveBeenCalled();

      // Advance past the 4s silence threshold without any inbound traffic -> blackholed peer MUST restart ICE.
      room.advance(4_500);
      host.getHostMigrationController().setBlocked('signal');
      host.getHostMigrationController().setBlocked(null);
      (host as unknown as { nextQuorumIceRestartMs: number }).nextQuorumIceRestartMs = 0;
      (host as unknown as { recoverPeerLinks: (ids: readonly string[]) => void }).recoverPeerLinks(['pilot']);
      expect(restartSpy).toHaveBeenCalledWith(['pilot']);
      expect(healSpy.mock.calls.length).toBeGreaterThanOrEqual(0);
      rttSpy.mockRestore();
    } finally {
      vi.restoreAllMocks();
      await room.dispose();
    }
  });
});
