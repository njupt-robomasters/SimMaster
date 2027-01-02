import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { IdentityService } from '@/identity/IdentityService';
import { WebLocalSession } from '@/sim/WebLocalSession';
import { LocalEngineClient } from '../LocalEngineClient';
import { MultiplayerSessionBridge } from '../MultiplayerSessionBridge';
import { decodeEnvelope, PlayerActionType, type PlayerActionReqMsg } from '../ProtoCodec';
import { UnifiedMultiplayerManager } from '../UnifiedMultiplayerManager';
import { createRoomBus, flushBus, MemoryStorage } from './roomBus';

const arenaId = 'rmuc2027_7v7';
const venueId = 'shenzhen_bay_sports_center_gymnasium';
const roomCode = '516032';
const action = PlayerActionType.SENTRY_COMMAND;
const posture = (value: number) => value << 21;

async function peer(bus: ReturnType<typeof createRoomBus>, name: string, robotId: number) {
  const identity = new IdentityService({ storage: new MemoryStorage() });
  await identity.createIdentity(name);
  const mp = new UnifiedMultiplayerManager({ identityService: identity, network: bus, localEngineClient: new LocalEngineClient() });
  const session = new WebLocalSession({ enableWasmWorker: false });
  const publish = vi.fn();
  const bridge = new MultiplayerSessionBridge(mp, session, { enableFallbackTimer: false, onMatchSnapshotUpdated: publish });
  onTestFinished(async () => {
    bridge.stop();
    session.dispose();
    await mp.dispose();
    await flushBus();
  });
  await session.startArena(arenaId, venueId, robotId ? 'tunnel_sentry' : 'wheel_leg', robotId);
  bridge.start();
  if (name === 'host') {
    await mp.hostRoom({ roomCode, arenaId, venueId, robotId, broadcastInLobby: false });
  } else if (name !== 'solo') {
    await mp.joinRoomByCode(roomCode);
    if (robotId) expect(mp.selectSeat(robotId, 0).ok).toBe(true);
    await flushBus();
  }
  const sentry = (id: number) => session.getLatestMatchSnapshot().robots.find(r => r.robotId === id)?.sentry;
  return { mp, session, bridge, sentry, publish, id: mp.getSelfPeerId() };
}

async function room() {
  const bus = createRoomBus();
  const host = await peer(bus, 'host', 7);
  const pilot = await peer(bus, 'pilot', 107);
  const admin = await peer(bus, 'observer', 0);
  expect(host.mp.setMemberAdmin(admin.id, true)).toBe(true);
  host.session.applyRefereeCommand('skip-to-match');
  host.bridge.pumpNow(1000, true);
  await flushBus();
  bus.sentWire.length = 0;
  return { bus, host, pilot, admin };
}

describe('0x0301/0x0120 sentry orders', () => {
  it('applies an order locally in solo, refreshes only after a change and stops with the bridge', async () => {
    const bus = createRoomBus();
    const solo = await peer(bus, 'solo', 7);
    solo.session.applyRefereeCommand('skip-to-match');
    expect(solo.sentry(7)?.posture).toBe(3);
    expect(solo.bridge.sendSentryCommand(7, posture(1))).toBe(true);
    expect(solo.sentry(7)?.posture).toBe(1);
    expect(solo.bridge.sendSentryCommand(7, posture(1))).toBe(true);
    expect(solo.publish).toHaveBeenCalledTimes(1);
    expect(bus.sentWire).toHaveLength(0);
    solo.bridge.stop();
    expect(solo.bridge.sendSentryCommand(7, posture(2))).toBe(false);
  });

  it('routes driver commands over Ch3, commits low-bit changes on partial failure and publishes one authoritative update', async () => {
    const { bus, host, pilot, admin } = await room();
    expect(pilot.bridge.sendSentryCommand(107, 1 << 24)).toBe(true);
    await flushBus();
    expect(host.sentry(107)?.runeAvailable).toBe(false);
    bus.sentWire.length = 0;
    const execute = vi.spyOn(host.session.getRefereeEngine(), 'executeSentryCommand');
    const command = posture(1) | (1 << 24); // Valid posture, unavailable rune.
    expect(pilot.bridge.sendSentryCommand(107, command)).toBe(true);
    expect(host.sentry(107)?.posture).toBe(3);
    expect(bus.sentWire[0]).toMatchObject({ ch: 3, from: pilot.id, to: host.id });
    expect({ mapId: 0, resetSequence: 0, ...decodeEnvelope(bus.sentWire[0].bytes).playerAction }).toMatchObject({
      action, robotId: 107, amount: command, mapId: 0, resetSequence: pilot.mp.getArenaEpoch(),
    });
    await flushBus();
    expect(execute).toHaveBeenCalledExactlyOnceWith(107, command);
    expect(execute.mock.results[0].value).toBe(false);
    for (const member of [host, pilot, admin]) expect(member.sentry(107)?.posture).toBe(1);
    const ticks = () => bus.sentWire.filter(p => p.from === host.id && decodeEnvelope(p.bytes).matchTick);
    expect(ticks()).toHaveLength(2);
    expect(pilot.bridge.sendSentryCommand(107, posture(1))).toBe(true);
    await flushBus();
    expect(ticks()).toHaveLength(2);
    expect(host.bridge.sendSentryCommand(7, posture(2))).toBe(true);
    await flushBus();
    for (const member of [host, pilot, admin]) expect(member.sentry(7)?.posture).toBe(2);
  });

  it('rejects spectators, cross-seat orders, invalid bit fields and stale map or reset generations, even from an administrator', async () => {
    const { host, pilot, admin, bus } = await room();
    const execute = vi.spyOn(host.session.getRefereeEngine(), 'executeSentryCommand');
    const amount = posture(2);
    expect(admin.bridge.sendSentryCommand(107, amount)).toBe(false);
    expect(host.bridge.sendSentryCommand(107, amount)).toBe(false);
    expect(pilot.bridge.sendSentryCommand(7, amount)).toBe(false);
    for (const invalid of [-1, 1.5, 2 ** 25, NaN]) expect(pilot.bridge.sendSentryCommand(107, invalid)).toBe(false);
    expect(bus.sentWire).toHaveLength(0);
    const req: PlayerActionReqMsg = { robotId: 107, action, amount, mapId: 0, resetSequence: pilot.mp.getArenaEpoch() };
    expect(admin.mp.sendPlayerActionIntent(req)).toBe(true);
    for (const patch of [{ robotId: 7 }, { robotId: 0 }, { mapId: 1 }, { resetSequence: req.resetSequence! + 1 },
      { amount: -1 }, { amount: 2 ** 25 }]) {
      expect(pilot.mp.sendPlayerActionIntent({ ...req, ...patch })).toBe(true);
    }
    await flushBus();
    expect(execute).not.toHaveBeenCalled();
    expect(pilot.mp.selectSeat(0, 1).ok).toBe(true);
    await flushBus();
    expect(pilot.bridge.sendSentryCommand(107, amount)).toBe(false);
    expect(pilot.mp.sendPlayerActionIntent(req)).toBe(true);
    await flushBus();
    expect(execute).not.toHaveBeenCalled();
  });
});
