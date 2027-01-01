import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import { decodeEnvelope, MembershipEndCode, RoomCommandKind as Cmd } from '../ProtoCodec';
import { flushBus, MemoryStorage } from './roomBus';
import { recoveryRoom } from './roomRecoveryFixture';

async function pair() {
  const room = await recoveryRoom(['a']);
  onTestFinished(async () => { await room.dispose(); await flushBus(); });
  const { host, guests: [guest], bus } = room;
  const hostUid = host.getSelfPeerId(), uid = guest.getSelfPeerId();
  bus.sentWire.length = 0;
  async function freezeSignal(target: typeof host, peer: typeof host) {
    bus.setOnline(target.getSelfPeerId(), false);
    for (let elapsed = 0; elapsed < 6000; elapsed += 500) {
      room.step(500, target, peer);
      await flushBus(); // The data channels continue delivering heartbeats.
    }
    expect(target.isMutationFrozen()).toBe(true);
  }
  return { ...room, guest, hostUid, uid, link: bus.endpoint(uid), freezeSignal };
}

describe('Guest recovery with a virtual main thread', () => {
  it('drains queued host traffic after a 3500ms stall, then counts a real outage from receipt', async () => {
    const { guest, host, hostUid, advance, step, bus } = await pair();
    guest.tickSelfHealing();
    advance(3500);
    host.publishAuthoritativeMatchTick({ sequence: 1, resetSequence: 0 });
    guest.tickSelfHealing(); // Timer runs before the queued data channel callback.
    expect(guest.getSnapshot()).toMatchObject({ hostUid, epoch: 1, connectionNotice: null });
    await flushBus();
    expect(guest.getAcceptedMatchTick()?.sequence).toBe(1);
    bus.silence(hostUid, true);
    step(2999, guest);
    expect(guest.getSnapshot()).toMatchObject({ hostUid, epoch: 1 });
    step(1, guest);
    expect(guest.getSnapshot()).toMatchObject({ isHost: true, epoch: 2 });
  });

  it('keeps a verified guest ineligible throughout 15s of asset loading after WELCOME', async () => {
    const { loading, guest, host, hostUid, step } = await pair();
    loading.add('a');
    step(15000, guest);
    expect(guest.getSnapshot()).toMatchObject({ hostUid, epoch: 1, isHost: false });
    host.publishAuthoritativeMatchTick({ sequence: 1, resetSequence: 0 });
    await flushBus();
    loading.delete('a');
    step(1, guest);
    expect(guest.getSnapshot()).toMatchObject({ hostUid, epoch: 1, connectionNotice: null });
  });

  it('uses idle Ch3 heartbeats without passing them to gameplay during a 5s arena switch', async () => {
    const { host, guest, hostUid, step, bus } = await pair();
    host.updateArena('rmul2027_3v3');
    step(0, host, guest);
    await flushBus();
    bus.sentWire.length = 0;
    const gameplay = vi.fn();
    guest.onEnvelope(gameplay);
    for (let elapsed = 0; elapsed < 5000; elapsed += 500) {
      step(500, host, guest);
      await flushBus();
      expect(guest.getSnapshot()).toMatchObject({ hostUid, epoch: 1, connectionNotice: null });
    }
    const packets = bus.sentWire.filter(p => p.from === hostUid);
    expect(packets).toHaveLength(10);
    expect(packets.every(p => p.ch === 3 && decodeEnvelope(p.bytes).roomCommand?.kind === Cmd.HEARTBEAT)).toBe(true);
    expect(gameplay).not.toHaveBeenCalled();
  });

  it('promotes on ordered LEAVE at 0ms even if the close event never arrives', async () => {
    const { link, host, guest, bus, hostUid } = await pair();
    vi.spyOn(link.opt.events, 'onClose').mockImplementation(() => {});
    await host.leaveRoom();
    await flushBus();
    expect(bus.sentWire[0]).toMatchObject({ from: hostUid, ch: 3 });
    expect(decodeEnvelope(bus.sentWire[0].bytes).roomCommand?.kind).toBe(Cmd.LEAVE);
    expect(guest.getSnapshot()).toMatchObject({ epoch: 2, isHost: true, connectionNotice: null });
    expect(guest.getSnapshot().members.some(m => m.uid === hostUid)).toBe(false);
  });

  it('queries immediately on PC failure, reconnects to a healthy host and waits 3s for a lost one', async () => {
    const { link, uid, hostUid, guest, bus, step } = await pair();
    const query = vi.spyOn(link, 'queryHost');
    bus.failLink(uid, hostUid);
    expect(query).toHaveBeenCalledTimes(1);
    expect(guest.getSnapshot()).toMatchObject({ hostUid, epoch: 1 });
    await flushBus();
    expect(guest.getConnectedPeerIds()).toEqual([hostUid]);
    expect(bus.sentWire.some(p => decodeEnvelope(p.bytes).welcome)).toBe(true);
    bus.silence(hostUid, true);
    bus.failLink(uid, hostUid);
    await flushBus();
    step(2999, guest);
    expect(guest.getSnapshot()).toMatchObject({ hostUid, epoch: 1 });
    step(1, guest);
    expect(guest.getSnapshot()).toMatchObject({ epoch: 2, isHost: true });
  });
});

describe('Successor changes and returning members', () => {
  it('rejects an unknown higher epoch while receiving authenticated host traffic', async () => {
    const { host, hostUid, guest, link, step } = await pair();
    step(500, host, guest);
    await flushBus();
    expect(link.opt.events.onHost('stranger', 'other-session', 9, hostUid)).toBe(false);
    expect(guest.getSnapshot()).toMatchObject({ hostUid, epoch: 1 });
    expect(guest.getConnectedPeerIds()).toEqual([hostUid]);
  });

  it('follows a previously unknown second successor and reclaims after synchronization', async () => {
    const { host, guest, hostUid, bus, client, code, step } = await pair();
    bus.silence(hostUid, true);
    step(3000, host, guest);
    await flushBus();
    expect(guest.getSnapshot()).toMatchObject({ isHost: true, epoch: 2 });
    const late = await client('late');
    await late.joinRoomByCode(code);
    const successor = late.getSelfPeerId();
    expect(host.getSnapshot().members.some(m => m.uid === successor)).toBe(false);
    await guest.leaveRoom();
    await flushBus();
    expect(late.getSnapshot()).toMatchObject({ isHost: true, epoch: 3 });
    bus.silence(hostUid, false);
    await flushBus();
    expect(host.getSnapshot()).toMatchObject({ hostUid: successor, status: 'connected', epoch: 3 });
    step(1, host);
    await flushBus();
    for (const mp of [host, late]) expect(mp.getSnapshot()).toMatchObject({ hostUid, ownerUid: hostUid, epoch: 4 });
  });

  it.each([1500, 3000])('checks the third pilot and vehicle at %ims after handover', async elapsed => {
    const { host, guest, client, bus, code, step } = await pair();
    const pilot = await client('third');
    const id = pilot.getSelfPeerId();
    await pilot.joinRoomByCode(code);
    expect(pilot.selectSeat(103, 0).ok).toBe(true);
    await flushBus();
    pilot.sendLocalRobotPose({ robotId: 103, profileId: 'wheel_leg', clientTick: 1,
      position: { x: 1, y: 0, z: 0.2 }, orientation: { x: 0, y: 0, z: 0, w: 1 } });
    await flushBus();
    host.broadcastWorldFrame();
    await flushBus();
    const pose = () => guest.remoteSync.getLatestRobotPose(103);
    expect(pose()).not.toBeNull();
    const online: boolean[] = [];
    guest.subscribe(s => online.push(!!s.members.find(m => m.uid === id)?.isOnline));
    bus.setOnline(id, false);
    bus.failLink(id, host.getSelfPeerId()); // The third pilot also misses the departing host's LEAVE.
    await host.leaveRoom();
    await flushBus();
    expect(guest.getSnapshot().isHost).toBe(true);
    step(16, guest);
    step(elapsed - 16 - 1, guest);
    expect(online).not.toContain(false);
    expect(pose()).not.toBeNull();
    step(1, guest);
    if (elapsed === 3000) {
      expect(online.at(-1)).toBe(false);
      expect(pose()).toBeNull();
      return;
    }
    bus.setOnline(id, true);
    await flushBus();
    expect(guest.getConnectedPeerIds()).toEqual([id]);
    expect(online).not.toContain(false);
    expect(pose()).not.toBeNull();
  });

  it('resolves equal epochs when the second successor regains signaling 1500ms after LEAVE', async () => {
    const { host, guest, uid, bus, client, code, step } = await pair();
    const late = await client('third');
    const id = late.getSelfPeerId();
    await late.joinRoomByCode(code);
    bus.setOnline(id, false);
    await host.leaveRoom();
    await flushBus();
    step(1500, guest, late);
    bus.setOnline(id, true);
    await flushBus();
    expect(guest.getSnapshot()).toMatchObject({ isHost: true, epoch: 2 });
    expect(late.getSnapshot()).toMatchObject({ isHost: false, epoch: 2, hostUid: uid });
    expect(guest.getConnectedPeerIds()).toEqual([id]);
  });

  it('reclaims once after F5, WELCOME, completed loading and signal recovery', async () => {
    const { host, hostUid, guest, uid, bus, client, loading, step } = await pair();
    const identity = new IdentityService({ storage: new MemoryStorage() });
    await identity.importIdentityPem(host.getActiveIdentity()!.identityCode);
    const resume = host.getResumeInfo()!;
    await host.dispose();
    await flushBus();
    loading.add('reload');
    const reload = await client('reload', identity);
    await reload.joinRoomByCode(resume.roomCode, { pwdHash: resume.pwdHash });
    const reclaims = () => bus.sentWire.filter(p => decodeEnvelope(p.bytes).roomCommand?.kind === Cmd.RECLAIM_HOST);
    step(500, guest, reload);
    await flushBus();
    expect(reload.getSnapshot()).toMatchObject({ status: 'connected', epoch: 2, hostUid: uid, ownerUid: hostUid });
    expect(reclaims()).toHaveLength(0);
    bus.setOnline(hostUid, false);
    loading.delete('reload');
    for (let elapsed = 0; elapsed < 6000; elapsed += 500) {
      step(500, guest, reload);
      await flushBus();
    }
    expect(reload.isMutationFrozen()).toBe(true);
    expect(reclaims()).toHaveLength(0);
    bus.setOnline(hostUid, true);
    step(1, reload);
    await flushBus();
    expect(reclaims()).toHaveLength(1);
    expect(reclaims()[0]).toMatchObject({ from: hostUid, to: uid, ch: 3 });
    for (const mp of [reload, guest]) expect(mp.getSnapshot()).toMatchObject({ hostUid, epoch: 3, connectionNotice: null });
  });
});

async function rejoinedOwner() {
  const room = await pair();
  const { host, guest, uid, hostUid, step, loading, bus } = room;
  bus.silence(hostUid, true);
  step(3000, host, guest);
  await flushBus();
  loading.add('host');
  bus.silence(hostUid, false);
  await flushBus();
  expect(host.getSnapshot()).toMatchObject({ status: 'connected', epoch: 2, hostUid: uid, ownerUid: hostUid });
  const commands = (kind: number) => bus.sentWire.filter(p => decodeEnvelope(p.bytes).roomCommand?.kind === kind);
  return { ...room, commands };
}

describe('Control messages crossing a freeze or an arena load', () => {
  it('honors one owner request after the frozen acting host regains signaling', async () => {
    const { host, hostUid, guest, uid, loading, bus, step, commands, freezeSignal } = await rejoinedOwner();
    await freezeSignal(guest, host);
    loading.delete('host');
    step(1, host);
    await flushBus();
    expect(commands(Cmd.RECLAIM_HOST)).toHaveLength(1);
    expect(commands(Cmd.TRANSFER_HOST)).toHaveLength(0);
    expect(host.getSnapshot()).toMatchObject({ hostUid: uid, epoch: 2 });
    bus.setOnline(uid, true);
    step(1, guest, host);
    await flushBus();
    expect(commands(Cmd.RECLAIM_HOST)).toHaveLength(1);
    expect(commands(Cmd.TRANSFER_HOST)).toHaveLength(1);
    for (const mp of [host, guest]) expect(mp.getSnapshot()).toMatchObject({ hostUid, epoch: 3 });
  });

  it('defers a transfer reply arriving while the returning owner is loading again', async () => {
    const { host, hostUid, guest, uid, loading, step, commands } = await rejoinedOwner();
    loading.delete('host');
    step(1, host);
    loading.add('host');
    await flushBus();
    expect(commands(Cmd.TRANSFER_HOST)).toHaveLength(1);
    step(250, host);
    expect(host.getSnapshot()).toMatchObject({ hostUid: uid, epoch: 2 });
    loading.delete('host');
    step(1, host);
    await flushBus();
    for (const mp of [host, guest]) expect(mp.getSnapshot()).toMatchObject({ hostUid, epoch: 3 });
  });

  it('keeps an explicit LEAVE pending until signaling recovers, with no extra wait', async () => {
    const { guest, host, link, bus, uid } = await pair();
    vi.spyOn(link.opt.events, 'onClose').mockImplementation(() => {});
    bus.setOnline(uid, false);
    await host.leaveRoom();
    await flushBus();
    expect(guest.getSnapshot().isHost).toBe(false);
    bus.setOnline(uid, true);
    expect(guest.getSnapshot()).toMatchObject({ isHost: true, epoch: 2, connectionNotice: null });
  });

  it('sends terminal END even when signaling loss has frozen the host', async () => {
    const { host, guest, bus, freezeSignal } = await pair();
    await freezeSignal(host, guest);
    await host.closeRoom();
    await flushBus();
    expect(decodeEnvelope(bus.sentWire.at(-1)!.bytes).membershipEnded?.code).toBe(MembershipEndCode.HOST_CLOSED);
    expect(guest.getSnapshot().connectionNotice).toEqual({ reason: 'closed', blocking: true });
    expect(guest.getResumeInfo()).toBeNull();
  });

  it('never hijacks a live host during a 4.5s relay handshake or dead-PC recovery, and sends Ch3 heartbeats despite Ch0 poses', async () => {
    const { host, guest, hostUid, uid, link, bus, step } = await pair();
    bus.sentWire.length = 0;
    // Pump 30 Hz Ch0 poses for 1.2s; reliable Ch3 HEARTBEATs must still be emitted every 500ms.
    for (let t = 0; t < 1200; t += 33) {
      host.broadcastWorldFrame(false);
      step(33, host, guest);
      await flushBus();
    }
    const heartbeats = bus.sentWire.filter(p => p.from === hostUid && p.ch === 3 && decodeEnvelope(p.bytes).roomCommand?.kind === Cmd.HEARTBEAT);
    expect(heartbeats.length).toBeGreaterThanOrEqual(2);

    // Simulate guest WebRTC silently dying while host remains alive on MQTT.
    const origSend = bus.endpoint(hostUid).send.bind(bus.endpoint(hostUid));
    const dropRtc = vi.spyOn(bus.endpoint(hostUid), 'send').mockImplementation((to, ch, bytes) => {
      if (to === uid && ch !== 3) return true;
      if (to === uid) return true; // Drop all host WebRTC traffic while keeping MQTT online!
      return origSend(to, ch, bytes);
    });
    const retry = vi.spyOn(link, 'retryHost');
    for (let elapsed = 0; elapsed < 4500; elapsed += 250) {
      step(250, guest);
      await flushBus();
      expect(guest.getSnapshot()).toMatchObject({ hostUid, epoch: 1, isHost: false });
      expect(host.getSnapshot()).toMatchObject({ hostUid, epoch: 1, isHost: true });
    }
    expect(retry).toHaveBeenCalled();
    dropRtc.mockRestore();
    await guest.retryRoomConnection();
    await flushBus();
    expect(guest.getSnapshot()).toMatchObject({ hostUid, epoch: 1, connectionNotice: null });
  });

  it('evicts completely disconnected members after 10s while still letting the original owner rejoin and reclaim', async () => {
    const { host, guest, hostUid, uid, bus, step, client, code } = await pair();
    const guestId = guest.getActiveIdentity()!;
    bus.silence(uid, true);
    step(3000, host);
    await flushBus();
    expect(host.getSnapshot().members.find(m => m.uid === uid)?.isOnline).toBe(false);
    step(9999, host);
    expect(host.getSnapshot().members.some(m => m.uid === uid)).toBe(true);
    step(1, host);
    await flushBus();
    expect(host.getSnapshot().members.some(m => m.uid === uid)).toBe(false);

    // Verify evicted owner can still rejoin even after being evicted by proxy host after 10s.
    const guest2 = await client('guest2');
    await guest2.joinRoomByCode(code);
    bus.silence(hostUid, true);
    step(3000, guest2);
    await flushBus();
    expect(guest2.getSnapshot()).toMatchObject({ isHost: true, epoch: 2, ownerUid: hostUid });
    step(10000, guest2);
    await flushBus();
    expect(guest2.getSnapshot().members.some(m => m.uid === hostUid)).toBe(false);
    bus.silence(hostUid, false);
    await flushBus();
    step(16, host, guest2);
    await flushBus();
    expect(host.getSnapshot()).toMatchObject({ isHost: true, hostUid, ownerUid: hostUid, epoch: 3 });
    expect(guestId.publicPlayerId).toBe(uid);
  });

  it('never leaves a returning host in a fake solo room after a 21s outage, and converges equal-epoch split hosts', async () => {
    const { host, guest, hostUid, uid, bus, step } = await pair();
    // 1. Host loses signaling & WebRTC for 21s while Guest promotes to epoch 2 and evicts Host after 10s.
    bus.setOnline(hostUid, false);
    bus.failLink(hostUid, uid);
    step(3000, host, guest);
    await flushBus();
    expect(guest.getSnapshot()).toMatchObject({ isHost: true, epoch: 2 });
    step(18000, host, guest);
    await flushBus();
    expect(guest.getSnapshot().members.some(m => m.uid === hostUid)).toBe(false);

    // Block WebRTC while restoring MQTT so Host sees epoch 2 without receiving Welcome yet.
    const dropRtc = vi.spyOn(bus.endpoint(hostUid), 'send').mockImplementation(() => true);
    bus.setOnline(hostUid, true);
    await flushBus();
    // Host steps down at epoch 2. It cannot elect itself from its stale, isolated roster.
    expect(host.getSnapshot()).toMatchObject({
      isHost: false, hostUid: uid, epoch: 2, localConnectionPath: 'connecting',
      members: [{ uid: hostUid }, { uid }], connectionNotice: { reason: 'handover', blocking: false },
    });
    expect(host.isMutationFrozen()).toBe(true);
    // Must never fork epoch 3 while still waiting for Welcome.
    step(4000, host);
    expect(host.getSnapshot()).toMatchObject({ isHost: false, hostUid: uid, epoch: 2 });
    dropRtc.mockRestore();

    // Once WebRTC recovers, Host merges cleanly and auto-reclaims to epoch 3.
    await host.retryRoomConnection();
    await flushBus();
    step(16, host, guest);
    await flushBus();
    for (const mp of [host, guest]) {
      expect(mp.getSnapshot()).toMatchObject({ hostUid, ownerUid: hostUid, epoch: 3, connectionNotice: null });
      expect(mp.getSnapshot().members).toHaveLength(2);
    }

    // 2. Real equal-epoch split-brain (two guests both promote to epoch 2 after partition & mutual 10s eviction)
    // must deterministically converge to exactly one host once signaling heals.
    const { guest: g2, hostUid: h2Uid, uid: g2Uid, bus: bus2, client: client2, code: code2, step: step2 } = await pair();
    const g3 = await client2('third');
    const g3Uid = g3.getSelfPeerId();
    await g3.joinRoomByCode(code2);
    // Partition: g2 & g3 both lose Host and lose sight of each other, so both promote to epoch 2 and evict each other.
    bus2.silence(h2Uid, true);
    bus2.setOnline(g3Uid, false);
    step2(3000, g2);
    await flushBus();
    expect(g2.getSnapshot()).toMatchObject({ isHost: true, epoch: 2 });
    step2(3000, g2);
    step2(10000, g2);
    await flushBus();
    expect(g2.getSnapshot().members.some(m => m.uid === g3Uid)).toBe(false);
    // Now simulate g3 having also promoted to epoch 2 independently (rank 1 at 4.5s) and mutually evicted g2.
    bus2.setOnline(g2Uid, false);
    bus2.setOnline(g3Uid, true);
    step2(4500, g3);
    await flushBus();
    expect(g3.getSnapshot()).toMatchObject({ isHost: true, epoch: 2 });
    step2(3000, g3);
    step2(10000, g3);
    await flushBus();
    expect(g3.getSnapshot().members.some(m => m.uid === g2Uid)).toBe(false);
    // Heal signaling between the two equal-epoch split hosts -> MUST converge to 1 host & 2 members!
    bus2.setOnline(g2Uid, true);
    await flushBus();
    const hosts = [g2, g3].filter(m => m.getSnapshot().isHost);
    expect(hosts).toHaveLength(1);
    const winnerUid = hosts[0].getSelfPeerId();
    for (const mp of [g2, g3]) {
      expect(mp.getSnapshot()).toMatchObject({ hostUid: winnerUid, epoch: 2, connectionNotice: null });
      expect(mp.getSnapshot().members).toHaveLength(2);
    }
  });
});
