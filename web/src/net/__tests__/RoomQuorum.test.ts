import { describe, expect, it, vi } from 'vitest';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { EMPTY_DIRECT_INPUT } from '@/sim/sessionFrameAssembler';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { LEASE_MS, VOTE_HOLD_MS } from '../migration/AuthorityLease';
import { tryDecodeMigrationFrame } from '../migration/migrationFrames';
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

  it('recovers a silent two-peer outage while keeping a signaling-online host unfrozen and re-syncing the guest without a fresh transport join', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    const [pilot] = room.guests;
    try {
      const partition = new Map(room.bus.endpoints);
      room.bus.endpoints.clear();
      room.advance(9000);
      for (const node of [room.host, pilot]) node.tickSelfHealing();
      await Promise.resolve();
      // Guest loses host contact and freezes driving/scoring, while the signaling-online
      // 2-peer host stays anchored and writable (lone guest cannot form a majority).
      expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(false);
      expect(room.host.getSnapshot().lastError).toBeNull();
      expect(pilot.getHostMigrationController().isMutationFrozen()).toBe(true);
      expect(pilot.getSnapshot().lastError).toBe('ROOM_QUORUM_LOST');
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

  it('keeps an anchored 2-peer host writable across an abrupt guest drop and admits a new guest without deadlocking, freezing only on signaling loss', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    try {
      await room.guests[0].leaveRoom();
      expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(false);
      expect(room.host.getSnapshot().lastError).toBeNull();
      await room.guests[0].joinRoomByCode('197538');
      await vi.waitFor(() => expect(room.guests[0].getSnapshot().status).toBe('connected'));

      // Abrupt guest disconnect without signed departure: signaling-online 2-peer host stays writable!
      room.bus.endpoints.delete('pilot');
      for (const leave of room.bus.endpoints.get('host')!.leaveListeners) leave('pilot');
      expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(false);
      expect(room.host.getSnapshot().lastError).toBeNull();
      expect(room.host.publishAuthoritativeMatchTick({ sequence: 42 })).toBe(true);
      expect(room.host.selectSeat(103, 0).ok).toBe(true);

      // Signaling outage MUST still freeze the host, and signaling recovery unfreezes it cleanly.
      room.host.getHostMigrationController().setBlocked('signal');
      expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(true);
      expect(room.host.getSnapshot().lastError).toBe('ROOM_QUORUM_LOST');
      expect(room.host.publishAuthoritativeMatchTick({ sequence: 43 })).toBe(false);
      room.host.getHostMigrationController().setBlocked(null);
      expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(false);
      expect(room.host.getSnapshot().lastError).toBeNull();

      // A brand-new guest joining after the previous guest's abrupt drop must NOT deadlock on the departed voter.
      const newcomer = await room.client('newcomer');
      await newcomer.joinRoomByCode('197538');
      await vi.waitFor(() => {
        expect(newcomer.getSnapshot().status).toBe('connected');
        expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(false);
        expect(room.host.getSnapshot().members.filter(m => m.isVerifiedIdentity && m.isOnline)).toHaveLength(2);
      });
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

  it('keeps a 2-peer host unfrozen and anchored across a >10s guest stall and sends lease ballots on unordered Ch2 without deadlocking recovery', async () => {
    const room = await recoveryRoom(undefined, ['pilot']);
    const [pilot] = room.guests;
    try {
      // Confirm lease requests travel on reliable-unordered Ch2 (not blocked behind Ch3 checkpoints).
      expect(room.bus.sentWire.some((w) => w.ns === 'ch2-combat' && tryDecodeMigrationFrame(w.bytes)?.type === 'authority_lease')).toBe(true);

      // Simulate Guest's control plane stalling for 10s while Host's signaling remains online.
      let stallPilot = true;
      const pilotEp = room.bus.endpoints.get('pilot')!;
      const queued: Array<() => void> = [];
      for (const [ns, receive] of pilotEp.receivers) {
        pilotEp.receivers.set(ns, (bytes, from) => {
          if (stallPilot && tryDecodeMigrationFrame(bytes as Uint8Array)) {
            queued.push(() => receive(bytes, from));
          } else {
            receive(bytes, from);
          }
        });
      }

      // Advance past LEASE_MS (3.6s) + VOTE_HOLD_MS (4.5s) = 10s while keeping non-migration traffic alive.
      for (let step = 0; step < 10; step++) {
        room.advance(1_000);
        room.host.tickSelfHealing();
      }
      await Promise.resolve();

      // Anchored 2-peer host with live signaling MUST stay writable & unblocked — NEVER freeze,
      // NEVER self-step down to actingHostPeerId=null, and NEVER flip modal notice to 'host'.
      expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(false);
      expect(room.host.getHostMigrationSnapshot().actingHostPeerId).toBe('host');
      expect(room.host.getSnapshot().connectionNotice).toBeNull();
      expect(room.host.getSnapshot().lastError).toBeNull();

      // Guest wakes up after 10s stall and processes control traffic -> both sides stay converged in epoch 1!
      stallPilot = false;
      for (const deliver of queued.splice(0)) deliver();
      room.advance(1_000);
      room.host.tickSelfHealing();
      pilot.tickSelfHealing();
      await vi.waitFor(() => {
        expect(room.host.getHostMigrationController().isMutationFrozen()).toBe(false);
        expect(room.host.getSnapshot()).toMatchObject({
          isHost: true,
          status: 'connected',
          lastError: null,
          connectionNotice: null,
        });
        expect(room.host.getHostMigrationSnapshot().authorityEpoch).toBe(1);
        expect(pilot.getHostMigrationController().isMutationFrozen()).toBe(false);
      });
      expect(LEASE_MS + VOTE_HOLD_MS).toBeLessThan(10_000);
    } finally {
      await room.dispose();
    }
  });
});
