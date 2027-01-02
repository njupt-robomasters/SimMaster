import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { loadScenario, newRun } from './source.mjs';

export const seatsEntry = `
export { getRosterForArena } from '@/sim/referee/RuleSet2027';
export { isInfantryId, isSentryId } from '@/sim/referee/refereeInternalTypes';
export { isRobotSeatAvailableInArena } from '@/net/sync/ArenaMapCodec';
`;

export const roomEntry = seatsEntry + `
export { IdentityService } from '@/identity/IdentityService';
export { WebLocalSession } from '@/sim/WebLocalSession';
export { defaultSeatProfile } from '@/sim/seatVehicles';
export { LocalEngineClient } from '@/net/LocalEngineClient';
export { MultiplayerSessionBridge } from '@/net/MultiplayerSessionBridge';
export { UnifiedMultiplayerManager } from '@/net/UnifiedMultiplayerManager';
export { AmmoType, decodeEnvelope } from '@/net/ProtoCodec';
export { createRoomBus, flushBus, MemoryStorage } from '@/net/__tests__/roomBus';
`;

const arenaId = 'rmuc2027_7v7';
const rules = { allowManualSentryControl: true };

export function combatSeats(m) {
  const seats = m.getRosterForArena(arenaId).map(row => row.robotId).filter(id =>
    (m.isInfantryId(id) || m.isSentryId(id)) && m.isRobotSeatAvailableInArena(arenaId, id, rules));
  assert.equal(seats.length, 6, 'expected four infantry and two sentry seats');
  return seats;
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
async function floorTraffic(m, bus, hostUid, guests, nowFn, advance) {
  const totals = () => ({ packets: 0, contacts: 0, bytes: 0, largest: 0 });
  const source = totals(), forwarded = totals();
  const seatByUid = new Map(guests.map(({ manager, seat }) => [manager.getSelfPeerId(), seat]));
  const pilots = [];
  try {
    for (const { manager, seat } of guests) {
      const session = new m.WebLocalSession({ enableWasmWorker: false });
      const bridge = new m.MultiplayerSessionBridge(manager, session, { nowFn, enableFallbackTimer: false });
      pilots.push({ seat, session, bridge });
      await session.startArena(arenaId, 'shenzhen_bay_sports_center_gymnasium', m.defaultSeatProfile(seat), seat);
      bridge.start();
      bridge.pumpNow(nowFn(), true);
    }
    const start = bus.sentWire.length;
    for (let round = 0; round < 10; round++) {
      advance();
      for (const { seat, session, bridge } of pilots) {
        const position = { x: 1 + round * 0.1, y: seat / 100, z: 0.0085 };
        const shot = session.applyMcuDischargedShot(seat, position, { x: 24, y: 0, z: 0 });
        assert.ok(shot);
        session.addRemoteRestingShot({ shooterId: seat, position, ammoType: '17mm' }, shot);
        bridge.pumpNow(nowFn());
      }
      await m.flushBus();
    }
    const deliveries = new Set();
    for (const { from, to, ch, bytes } of bus.sentWire.slice(start)) {
      if (ch !== 1) continue;
      const batch = m.decodeEnvelope(bytes).restingShots;
      if (!batch) continue;
      const hop = from === hostUid ? forwarded : source;
      hop.packets++;
      hop.contacts += batch.contacts.length;
      hop.bytes += bytes.length;
      hop.largest = Math.max(bytes.length, hop.largest);
      for (const { shooterId, shotId } of batch.contacts) {
        if (from === hostUid) assert.notEqual(seatByUid.get(to), shooterId, 'unexpected Ch1 echo');
        else {
          assert.equal(to, hostUid);
          assert.equal(seatByUid.get(from), shooterId);
        }
        deliveries.add([to, shooterId, shotId].join(':'));
      }
    }
    assert.equal(source.contacts, 10 * guests.length);
    assert.equal(forwarded.contacts, source.contacts * (guests.length - 1));
    assert.equal(deliveries.size, source.contacts + forwarded.contacts, 'duplicate Ch1 contact');
    return { source, forwarded, totalBytes: source.bytes + forwarded.bytes };
  } finally {
    for (const { session, bridge } of pilots) {
      bridge.stop();
      session.dispose();
    }
  }
}

/**
 * The application stack runs on the test suite's virtual star. Queue depth counts
 * pending application deliveries, excluding transport headers and SCTP buffering.
 */
export async function runRoom(m, seats, rounds) {
  const roomCode = '710253';
  const bus = m.createRoomBus();
  const managers = [];
  const session = new m.WebLocalSession({ enableWasmWorker: false });
  let clock = 1_800_000_000_000;
  const nowFn = () => clock;
  let bridge;
  let publish = 0;
  async function connect(id, robotId) {
    const identity = new m.IdentityService({ storage: new m.MemoryStorage() });
    await identity.createIdentity(id);
    const manager = new m.UnifiedMultiplayerManager({
      identityService: identity, localEngineClient: new m.LocalEngineClient(),
      network: bus, nowFn,
    });
    managers.push(manager);
    if (id === 'host') {
      await session.startArena(arenaId, 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 0);
      bridge = new m.MultiplayerSessionBridge(manager, session, {
        nowFn, enableFallbackTimer: false, onMatchSnapshotUpdated: () => { publish++; },
      });
      bridge.start();
      await manager.hostRoom({
        roomCode, arenaId, roomName: 'Combat', venueId: 'shenzhen_bay_sports_center_gymnasium',
        robotId: 0, rules, broadcastInLobby: false,
      });
    } else {
      await manager.joinRoomByCode(roomCode);
      assert.equal(manager.getSnapshot().status, 'connected');
      assert.ok(manager.selectSeat(robotId, 0, m.defaultSeatProfile(robotId)).ok);
      await m.flushBus();
    }
    return manager;
  }

  try {
    const host = await connect('host', 0);
    const hostUid = host.getSelfPeerId();
    const guests = [];
    for (const seat of seats) {
      const manager = await connect('guest-' + seat, seat);
      const { joinSeq, robotId } = host.getSnapshot().members.find(row => row.uid === manager.getSelfPeerId());
      assert.equal(robotId, seat);
      assert.deepEqual(manager.getConnectedPeerIds(), [hostUid]);
      const armorId = guests.filter(g => (g.seat < 100) === (seat < 100)).length;
      guests.push({ manager, seat, armorId, prefix: (joinSeq & 0xffff) * 65536 });
    }
    assert.equal(host.getConnectedPeerIds().length, guests.length);
    for (const manager of managers) {
      const verified = manager.getSnapshot().members.filter(row => row.isOnline && row.isVerifiedIdentity);
      assert.equal(verified.length, managers.length);
    }
    bridge.pumpNow(clock, true);
    await m.flushBus();

    const start = bus.sentWire.length;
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
        if (channel !== 2) return;
        assert.equal(from, hostUid);
        const shooter = env.fireShot?.shooterId ?? env.hitReport?.attackerId;
        assert.notEqual(shooter, seat, 'unexpected combat echo');
        received.add([seat, shooter, env.fireShot ? 'fire' : 'hit', (env.fireShot || env.hitReport).shotId].join(':'));
        delivered++;
      });
    }

    for (let i = 1; i <= rounds; i++) {
      clock += 100;
      for (const { manager, seat, armorId, prefix } of guests) {
        const shotId = prefix + 1000 + i;
        const ammoType = m.AmmoType.AMMO_17MM;
        const round = { mapId: 0, resetSequence: manager.getArenaEpoch() };
        assert.ok(manager.sendEnvelope({ fireShot: {
          ...round, shotId, shooterId: seat, ammoType,
          muzzlePos: { x: 0, y: 0, z: 4 }, muzzleVel: { x: 0, y: 0, z: 24 },
        } }, hostUid));
        assert.ok(manager.sendEnvelope({ hitReport: {
          ...round, shotId, attackerId: seat, victimId: seat < 100 ? 110 : 10, impactSpeed: 24, ammoType,
          armorId, hitPosXMm: 55, hitPosYMm: 48,
        } }, hostUid));
      }
      await m.flushBus();
      session.stepFrame(0.1);
      await m.flushBus();
      maxCarry = Math.max(maxCarry, sent - delivered);
      assert.equal(sent, delivered, 'roomBus still has Ch2 packets at the frame boundary');
    }
    assert.equal(fired, seats.length * rounds);
    assert.equal(hits, fired);
    assert.equal(sent, fired * (seats.length - 1) * 2);
    assert.equal(received.size, sent, 'duplicate relay or dropped messages');
    const ticks = bus.sentWire.slice(start)
      .filter(packet => packet.from === hostUid && packet.ch === 1 && m.decodeEnvelope(packet.bytes).matchTick)
      .map(packet => packet.bytes.length);
    assert.equal(ticks.length, matchTicks * guests.length);
    const combat = {
      transport: 'roomBus (virtual star)', guests: guests.length, rounds,
      fired, hits, snapshots, frames, publish, matchTicks,
      ticks: { packets: ticks.length, largest: Math.max(0, ...ticks), bytes: ticks.reduce((a, b) => a + b, 0) },
      ch2: { sent, delivered, payloadBytes, encodedBuffers: uniqueBuffers.size, peakPending, maxCarry },
    };
    const floor = await floorTraffic(m, bus, hostUid, guests, nowFn, () => { clock += 100; });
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
  assert.equal(forwarded.packets, source.packets * (result.guests - 1));
  assert.ok(Math.max(result.ticks.largest, source.largest, forwarded.largest) <= 1100);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { hash, mod } = await loadScenario(newRun(), 'room', process.argv[2] ?? 'worktree', roomEntry);
  const room = await runRoom(mod, combatSeats(mod), 10);
  console.log(JSON.stringify({ candidate: hash, room }, null, 2));
  assertCoalesced(room);
}
