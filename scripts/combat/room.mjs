import assert from 'node:assert/strict';
import { setImmediate, setTimeout } from 'node:timers/promises';

export const roomEntry = `
export { IdentityService } from '@/identity/IdentityService';
export { WebLocalSession } from '@/sim/WebLocalSession';
export { defaultSeatProfile } from '@/sim/seatVehicles';
export { getRosterForArena } from '@/sim/referee/RuleSet2027';
export { isInfantryId, isSentryId } from '@/sim/referee/refereeInternalTypes';
export { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
export { LocalEngineClient } from '@/net/LocalEngineClient';
export { DEFAULT_TURN_CONFIG, TurnCredentialResolver } from '@/net/TurnCredentialResolver';
export { MultiplayerSessionBridge } from '@/net/MultiplayerSessionBridge';
export { UnifiedMultiplayerManager } from '@/net/UnifiedMultiplayerManager';
export { isMigrationFrame } from '@/net/HostMigrationController';
export { AmmoType, decodeEnvelope } from '@/net/ProtoCodec';
export { createFullMeshWebRtcBus, MemoryStorage } from '@/net/__tests__/roomBus';
`;

const arenaId = 'rmuc2027_7v7';
const rules = { allowManualSentryControl: true };

export function combatSeats(m) {
  const seats = m.getRosterForArena(arenaId).map(row => row.robotId).filter(id =>
    (m.isInfantryId(id) || m.isSentryId(id)) && m.isRobotSeatAvailableInArena(arenaId, id, rules));
  assert.equal(seats.length, 6, 'expected four infantry and two sentry seats');
  return seats;
}

async function waitFor(check, what) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await setTimeout(5);
  }
  throw new Error('Room setup failed: ' + what);
}

function countCalls(object, name, count) {
  const original = object[name];
  object[name] = function (...args) {
    count(...args);
    return original.apply(this, args);
  };
}

// Isolate the Ch1 cadence from the Ch2 counters. Every guest settles ten more
// local shots in one virtual second. Count actual envelope lengths on both hops.
async function floorTraffic(m, host, guests, nowFn, advance) {
  const totals = () => ({ packets: 0, contacts: 0, bytes: 0, largest: 0 });
  const source = totals(), forwarded = totals();
  const observe = (manager, hop) => countCalls(manager, 'sendRawChannelBytes', (ch, bytes) => {
    // Ch1 also carries reachability gossip during host migration and teardown.
    if (ch !== 1 || m.isMigrationFrame(bytes)) return;
    const batch = m.decodeEnvelope(bytes).restingShots;
    if (!batch) return;
    hop.packets++;
    hop.contacts += batch.contacts.length;
    hop.bytes += bytes.length;
    hop.largest = Math.max(bytes.length, hop.largest);
  });
  const pilots = [];
  try {
    observe(host, forwarded);
    for (const { manager, seat } of guests) {
      const session = new m.WebLocalSession({ enableWasmWorker: false });
      const bridge = new m.MultiplayerSessionBridge(manager, session, { nowFn, enableFallbackTimer: false });
      pilots.push({ seat, session, bridge });
      await session.startArena(arenaId, 'default_studio', m.defaultSeatProfile(seat), seat);
      bridge.start();
      bridge.pumpNow(nowFn(), true);
      observe(manager, source);
    }
    for (let round = 0; round < 10; round++) {
      await advance();
      for (const { seat, session, bridge } of pilots) {
        const position = { x: 1 + round * 0.1, y: seat / 100, z: 0.0085 };
        const shot = session.applyMcuDischargedShot(seat, position, { x: 24, y: 0, z: 0 });
        assert.ok(shot);
        session.addRemoteRestingShot({ shooterId: seat, position, ammoType: '17mm' }, shot);
        bridge.pumpNow(nowFn());
      }
      await setImmediate();
    }
    assert.equal(source.contacts, 10 * guests.length);
    assert.equal(forwarded.contacts, source.contacts * (guests.length - 1));
    return { source, forwarded, totalBytes: source.bytes + forwarded.bytes };
  } finally {
    for (const { session, bridge } of pilots) {
      bridge.stop();
      session.dispose();
    }
  }
}

/**
 * Real manager, room transport, codec, referee, bridge and session. The injected roomBus
 * queues in-memory channel deliveries as microtasks. It has no native SCTP buffer.
 */
export async function runRoom(m, seats, rounds) {
  const roomCode = '710253';
  const bus = m.createFullMeshWebRtcBus();
  const managers = [];
  const session = new m.WebLocalSession({ enableWasmWorker: false });
  let clock = Date.now();
  let bridge;
  let publish = 0;
  async function connect(id, robotId) {
    const identity = new m.IdentityService({ storage: new m.MemoryStorage() });
    await identity.createIdentity(id);
    const manager = new m.UnifiedMultiplayerManager({
      identityService: identity, localEngineClient: new m.LocalEngineClient(),
      turnResolver: new m.TurnCredentialResolver({ ...m.DEFAULT_TURN_CONFIG, mode: 'none', stunUrls: ['stun:127.0.0.1:0'] }),
      webrtcStrategyLoader: bus.makeLoader(id), enableBroadcastChannel: false,
      hostMigrationConfig: { enableTimers: false, nowFn: () => clock },
    });
    managers.push(manager);
    if (id === 'host') {
      await session.startArena(arenaId, 'default_studio', 'wheel_leg', 0);
      bridge = new m.MultiplayerSessionBridge(manager, session, {
        nowFn: () => clock, enableFallbackTimer: false, onMatchSnapshotUpdated: () => { publish++; },
      });
      bridge.start();
      await manager.hostRoom({
        roomCode, arenaId, roomName: 'Combat', venueId: 'default_studio',
        robotId: 0, maxMembers: 12, rules, broadcastInLobby: false,
      });
    } else {
      await manager.joinRoomByCode(roomCode);
      const member = owner => owner.getSnapshot().members.find(row => row.peerId === id);
      await waitFor(() => manager.getSnapshot().status === 'connected' && member(manager)?.isVerifiedIdentity, 'admit ' + id);
      assert.ok(manager.selectSeat(robotId, 0, m.defaultSeatProfile(robotId)).ok);
      await waitFor(() => member(managers[0])?.robotId === robotId, 'seat ' + robotId);
    }
    return manager;
  }

  try {
    const host = await connect('host', 0);
    const guests = [];
    for (const seat of seats) {
      const id = 'guest-' + seat;
      const manager = await connect(id, seat);
      const joinSeq = host.getSnapshot().members.find(member => member.peerId === id).joinSeq;
      guests.push({ manager, seat, prefix: (joinSeq & 0xffff) * 65536 });
    }
    await waitFor(() => managers.every(manager =>
      manager.getSnapshot().members.filter(row => row.isOnline && row.isVerifiedIdentity).length === managers.length,
    ), 'all six guest routes');
    bridge.pumpNow(clock, true);
    await setImmediate();

    publish = 0;
    let frames = 0, snapshots = 0, matchTicks = 0, fired = 0, hits = 0;
    let delivered = 0, sent = 0, peakPending = 0, maxCarry = 0, payloadBytes = 0;
    const uniqueBuffers = new Set();
    countCalls(session, 'buildRenderFrame', () => { frames++; });
    countCalls(session, 'buildMatchSnapshot', () => { snapshots++; });
    countCalls(session.getRefereeEngine(), 'tryFire', () => { fired++; });
    countCalls(session, 'applyRemoteArmorHit', () => { hits++; });
    countCalls(host, 'publishAuthoritativeMatchTick', () => { matchTicks++; });
    countCalls(host, 'sendRawChannelBytes', (ch, bytes, target) => {
      if (ch !== 2) return;
      assert.ok(target, 'combat relay must exclude its sender');
      sent++;
      uniqueBuffers.add(bytes);
      payloadBytes += bytes.byteLength;
      peakPending = Math.max(peakPending, sent - delivered);
    });
    const received = new Set();
    for (const { manager, seat } of guests) {
      manager.onEnvelope((from, channel, env) => {
        if (channel !== 2 || from !== 'host') return;
        const shooter = env.fireShot?.shooterId ?? env.hitReport?.attackerId;
        assert.notEqual(shooter, seat, 'unexpected combat echo');
        received.add([seat, shooter, env.fireShot ? 'fire' : 'hit', (env.fireShot || env.hitReport).shotId].join(':'));
        delivered++;
      });
    }

    for (let i = 1; i <= rounds; i++) {
      clock += 100;
      for (const { manager, seat, prefix } of guests) {
        const shotId = prefix + 1000 + i;
        const ammoType = m.AmmoType.AMMO_17MM;
        assert.ok(manager.sendEnvelope({ fireShot: {
          shotId, shooterId: seat, ammoType,
          muzzlePos: { x: 0, y: 0, z: 4 }, muzzleVel: { x: 0, y: 0, z: 24 },
        } }, 'host'));
        assert.ok(manager.sendEnvelope({ hitReport: {
          shotId, attackerId: seat, victimId: seat < 100 ? 110 : 10, impactSpeed: 24, ammoType,
        } }, 'host'));
      }
      await setImmediate();
      session.stepFrame(1 / 60);
      await setImmediate();
      maxCarry = Math.max(maxCarry, sent - delivered);
      assert.equal(sent, delivered, 'roomBus still has Ch2 packets at the frame boundary');
    }
    assert.equal(fired, seats.length * rounds);
    assert.equal(hits, fired);
    assert.equal(sent, fired * (seats.length - 1) * 2);
    assert.equal(received.size, sent, 'duplicate relay or dropped messages');
    const combat = {
      transport: 'WebRtcRoomTransport + roomBus', guests: guests.length, rounds,
      fired, hits, snapshots, frames, publish, matchTicks,
      ch2: { sent, delivered, payloadBytes, encodedBuffers: uniqueBuffers.size, peakPending, maxCarry },
    };
    let nextLeaseTickMs = clock + 500;
    async function advanceClock(deltaMs) {
      clock += deltaMs;
      if (clock >= nextLeaseTickMs && typeof host.getHostMigrationController === 'function') {
        nextLeaseTickMs = clock + 500;
        const hm = host.getHostMigrationController();
        if (typeof hm.checkWatchdog === 'function') hm.checkWatchdog();
        if (typeof hm.broadcastHostHeartbeat === 'function') hm.broadcastHostHeartbeat();
        await setImmediate();
        await setTimeout(10);
      }
    }
    const floor = await floorTraffic(m, host, guests, () => clock, () => advanceClock(100));
    return { ...combat, floor };
  } finally {
    bridge?.stop();
    session.dispose();
    await Promise.all(managers.map(manager => manager.dispose()));
  }
}

export function assertCoalesced(result) {
  const { rounds, snapshots, frames, publish, matchTicks, ch2, fired, hits } = result;
  assert.deepEqual([snapshots, frames, publish, matchTicks], [rounds, rounds, rounds, rounds]);
  assert.equal(ch2.encodedBuffers, fired + hits);
  assert.equal(ch2.maxCarry, 0);
  const { source, forwarded } = result.floor;
  assert.equal(source.packets, result.guests * 5);
  assert.ok(Math.max(source.largest, forwarded.largest) <= 1100);
}
