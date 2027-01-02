import { afterEach, describe, expect, it, vi } from 'vitest';
import { GameplayFeedback } from '@/app/runtime/viewport/GameplayFeedback';
import { LocalEngineBridge } from '@/app/runtime/LocalEngineBridge';
import { McuHilClient } from '@/app/runtime/McuHilClient';
import { GameplaySfxController } from '@/audio';
import { addVec3, normalizeVec3, rotateVec3ByQuat, scaleVec3, vec3 } from '@/sim/math3d';
import type { WebLocalSession } from '@/sim/WebLocalSession';
import { useAppStore } from '@/store';
import { LocalEngineClient } from '../LocalEngineClient';
import { decodeEnvelope, encodeEnvelope, type FireShotMsg, type HitReportMsg } from '../ProtoCodec';
import { combatRoom, now } from './combatRoom';
import { flushBus } from './roomBus';

const originalControl = useAppStore.getState().controlSource;
afterEach(() => {
  useAppStore.setState({ controlSource: originalControl });
  vi.restoreAllMocks();
});

function incoming(session: WebLocalSession, resetSequence: number) {
  const victimId = session.getLocalRobotId();
  const state = session.getPhysicsBridge().getRobotState(victimId)!;
  const mount = session.getRobotManifest(state.profileId).mounts.armor[0];
  const normal = normalizeVec3(rotateVec3ByQuat(vec3(...mount.outwardNormalMj), state.orientation));
  const center = addVec3(state.position, rotateVec3ByQuat(vec3(...mount.localPosMj), state.orientation));
  const shooterId = victimId === 103 ? 3 : 103;
  const identity = { shotId: 0x10012, mapId: 0, resetSequence };
  const fireShot: FireShotMsg = {
    ...identity, shooterId, muzzlePos: addVec3(center, scaleVec3(normal, 0.06)), muzzleVel: scaleVec3(normal, -24),
  };
  const hitReport: HitReportMsg = {
    ...identity, attackerId: shooterId, victimId, armorId: mount.id, hitPosXMm: 56, hitPosYMm: 48,
    hitWorldPos: center, impactSpeed: 23, flightTimeS: 0.00215,
  };
  return { fireShot, hitReport };
}

/** The real feedback and bridge issue the 0x0206 command. Only the local engine transport is replaced. */
function monitorMcu(session: WebLocalSession) {
  useAppStore.setState({ controlSource: 'mcu' });
  vi.spyOn(GameplaySfxController.prototype, 'handleArmorHit').mockImplementation(() => {});
  vi.spyOn(McuHilClient.prototype, 'isMcuHilActive').mockReturnValue(true);
  const localEngine = new LocalEngineClient();
  const wire = vi.spyOn(localEngine, 'sendEnvelope').mockReturnValue(true);
  const engineBridge = new LocalEngineBridge({ localEngine });
  const markers = vi.fn();
  const feedback = new GameplayFeedback({ session, engineBridge }, () => now, markers);
  feedback.bindArmorHitFeedback(session.getLocalRobotId());
  const hits = vi.fn();
  const unsubscribe = session.subscribeArmorHit(hits);
  const reports = () => wire.mock.calls.map(([message]) => message).filter(m => m.type === 'mcu.triggerHit');
  return {
    hits, reports, markers,
    dispose: () => { unsubscribe(); feedback.dispose(); engineBridge.dispose(); localEngine.disconnect(); },
  };
}

describe('P1-16 local armor feedback is independent of authoritative settlement', () => {
  for (const role of ['host', 'guest'] as const) {
    it.each(['network', 'mirror', 'report before launch'] as const)(
      `notifies the ${role} MCU once and settles once when %s arrives first`, async first => {
        const { host, pilot, bus } = await combatRoom();
        const [receiver, sender] = role === 'guest' ? [pilot, host] : [host, pilot];
        const { session, mp } = receiver;
        const ref = session.getRefereeEngine();
        const { fireShot, hitReport } = incoming(session, mp.getArenaEpoch());
        const inject = (bytes: Uint8Array) => bus.inject(sender.uid, receiver.uid, 2, bytes);
        const launch = encodeEnvelope({ fireShot });
        const report = encodeEnvelope({ hitReport });
        const victim = session.getLocalRobotId();
        const before = ref.getRobotSnapshot(victim)!.hp;
        const damage = vi.spyOn(ref, 'applyRobotDamage');
        const monitor = monitorMcu(session);
        try {
          const sentBefore = bus.sentWire.length;
          if (first === 'report before launch') {
            inject(report);
            inject(report);
            expect(monitor.reports()).toHaveLength(0);
            expect(damage).not.toHaveBeenCalled();
          }
          inject(launch);
          inject(launch);
          expect(session.getBallisticsEngine().activeProjectiles).toHaveLength(1);
          if (first === 'mirror') {
            session.stepFrame(0.006);
            expect(monitor.reports()).toHaveLength(1);
            expect(damage).toHaveBeenCalledTimes(role === 'guest' ? 0 : 1);
          }
          inject(report);
          inject(report);
          session.stepFrame(0.006);
          await flushBus();
          expect(monitor.hits).toHaveBeenCalledOnce();
          expect(monitor.markers).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ incoming: true, hitKind: '17mm' }));
          const [event] = monitor.hits.mock.calls[0];
          expect(event).toMatchObject({ targetId: victim, armorId: hitReport.armorId, surfaceKind: 'robot-armor' });
          if (first !== 'mirror') expect(event).toMatchObject({
            remote: true, shotId: hitReport.shotId, hitPosXMm: 56, hitPosYMm: 48, impactNormalSpeedMps: 23,
          });
          expect(monitor.reports()).toEqual([{
            type: 'mcu.triggerHit', payload: { armorId: hitReport.armorId, reason: 0, hitPosXMm: event.hitPosXMm, hitPosYMm: event.hitPosYMm },
          }]);
          // The local estimate can round the centre to 55 rather than 56 mm.
          // The host's coordinates govern settlement, even if the guest notified first.
          const adjudicated = role === 'host' && first === 'mirror' ? event : hitReport;
          expect(damage).toHaveBeenCalledExactlyOnceWith(
            hitReport.attackerId, victim, 20, '17mm', adjudicated.hitPosXMm, adjudicated.hitPosYMm,
          );
          // The occupied spawn point grants 50% base defense on each side.
          expect(ref.getRobotSnapshot(victim)!.hp).toBe(before - 10);
          // When the host settles a mirrored hit locally, it broadcasts HitReport to all peers
          // including the shooter (so missed-prediction shooters receive authoritative hit confirmation,
          // deduplicated idempotently); all other paths must not echo back to sender.
          const sentBack = bus.sentWire.slice(sentBefore).filter(m => m.ch === 2 && m.from === receiver.uid && m.to === sender.uid);
          if (role === 'host' && first === 'mirror') {
            expect(sentBack).toHaveLength(1);
            expect(decodeEnvelope(sentBack[0].bytes).hitReport).toMatchObject({
              shotId: hitReport.shotId, attackerId: hitReport.attackerId, victimId: victim,
            });
          } else {
            expect(sentBack).toEqual([]);
          }
        } finally { monitor.dispose(); }
      },
    );
  }

  it('forwards a protected hit to the local MCU even when the referee rejects damage', async () => {
    const { host, inject } = await combatRoom();
    const { fireShot, hitReport } = incoming(host.session, host.mp.getArenaEpoch());
    const referee = host.session.getRefereeEngine();
    referee.hydrateFromMatchTick({ robots: [{ robotId: 3, invulnerable: 1 }] });
    const robot = referee.getRobotInternal(3)!;
    expect(robot.invulnerableRemaining).toBe(1);
    const before = robot.hp;
    const monitor = monitorMcu(host.session);
    try {
      inject(2, encodeEnvelope({ fireShot }));
      inject(2, encodeEnvelope({ hitReport }));
      expect(monitor.reports()).toHaveLength(1);
      expect(robot.hp).toBe(before);
    } finally { monitor.dispose(); }
  });

  it('keeps distinct host-confirmed hits when Ch2 delivers a burst in one guest frame', async () => {
    const { host, pilot, bus } = await combatRoom();
    const { fireShot, hitReport } = incoming(pilot.session, pilot.mp.getArenaEpoch());
    const monitor = monitorMcu(pilot.session);
    const damage = vi.spyOn(pilot.session.getRefereeEngine(), 'applyRobotDamage');
    try {
      for (const shotId of [16, 13, 16]) {
        const report = { ...hitReport, shotId, hitPosXMm: shotId };
        bus.inject(host.uid, pilot.uid, 2, encodeEnvelope({ hitReport: report }));
        bus.inject(host.uid, pilot.uid, 2, encodeEnvelope({ fireShot: { ...fireShot, shotId } }));
      }
      expect(damage).toHaveBeenCalledTimes(2);
      expect(monitor.reports().map(m => m.payload)).toEqual([
        { armorId: hitReport.armorId, reason: 0, hitPosXMm: 16, hitPosYMm: 48 },
        { armorId: hitReport.armorId, reason: 0, hitPosXMm: 13, hitPosYMm: 48 },
      ]);
    } finally { monitor.dispose(); }
  });

  it('preserves the next representable speed and the fractional flight time through the descriptor', () => {
    for (const threshold of [8, 12]) {
      const hitReport = { impactSpeed: threshold + 2 ** -49, flightTimeS: 0.04999999997 };
      const decoded = decodeEnvelope(encodeEnvelope({ hitReport })).hitReport;
      expect(decoded).toMatchObject(hitReport);
    }
  });
});
