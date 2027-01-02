import { describe, expect, it } from 'vitest';
import { MujocoDirectEngine } from '../MujocoDirectCore';
import { loadRealSceneRequest, makeIdleStep } from './physicsFixture';

describe('64-roller tunnel_sentry physics preservation and performance benchmark', () => {
  it('preserves all 64 independent omni-wheel roller hinges and capsule contacts and measures idle/spin/drive frame time', async () => {
    const req = loadRealSceneRequest('rmuc2027_7v7', 'tunnel_sentry', 7);
    const rollerHinges = req.robotXml.match(/<joint name="wheel_\w+_r\d+_\d+_jnt" type="hinge"/g)?.length ?? 0;
    const rollerCapsuleContacts =
      req.robotXml.match(/<geom name="wheel_\w+_r\d+_\d+_col" type="capsule" [^>]*contype="2" conaffinity="1"/g)?.length ?? 0;
    expect(rollerHinges).toBe(64);
    expect(rollerCapsuleContacts).toBe(64);

    const engine = new MujocoDirectEngine();
    try {
      const loaded = await engine.loadScene(req);
      expect(loaded.ok, loaded.error).toBe(true);

      const base = makeIdleStep(req.spawnYawRad, {
        dtSec: 0.015,
        moveForward: 0,
        moveRight: 0,
        spinTop: false,
        spinDirection: 0,
        gimbalWorldYawRad: req.spawnYawRad,
        gimbalPitchRad: 0,
        powerLimitW: 100,
        powerLimitEnabled: true,
        superCapEnabled: true,
        driveCutActive: false,
        drivePowered: true,
        gimbalPowered: true,
        remoteObstacles: [],
      });

      const stats: Record<string, { meanMs: number; p50Ms: number; p95Ms: number; maxMs: number; displacement: number; yawRate: number }> = {};
      for (const phase of ['warmup', 'idle', 'spin', 'drive'] as const) {
        const times: number[] = [];
        const count = phase === 'warmup' ? 120 : 420;
        let firstPos: { x: number; y: number; z: number } | null = null;
        let last = engine.getCurrentState()!;
        for (let i = 0; i < count; i++) {
          const forward = phase === 'drive' ? (Math.floor(i / 60) % 2 === 0 ? 1 : -1) : 0;
          last = engine.step({
            ...base,
            moveForward: forward,
            spinTop: phase === 'spin',
            spinDirection: phase === 'spin' ? 1 : 0,
          })!;
          firstPos ??= { ...last.position };
          expect(last.circuitBreakerTrips).toBe(0);
          expect(Number.isFinite(last.stepDurationMs)).toBe(true);
          times.push(last.stepDurationMs);
        }
        times.sort((a, b) => a - b);
        const f = (x: number) => Number(x.toFixed(3));
        stats[phase] = {
          meanMs: f(times.reduce((a, b) => a + b, 0) / count),
          p50Ms: f(times[Math.floor(count * 0.5)]),
          p95Ms: f(times[Math.floor(count * 0.95)]),
          maxMs: f(times[times.length - 1]),
          displacement: f(
            Math.hypot(
              last.position.x - firstPos!.x,
              last.position.y - firstPos!.y,
              last.position.z - firstPos!.z,
            ),
          ),
          yawRate: f(last.angularVelocity.z),
        };
      }

      console.info('[TunnelSentryPerf]', JSON.stringify(stats));
      expect(Math.abs(stats.spin.yawRate)).toBeGreaterThan(1);
      expect(stats.drive.displacement).toBeGreaterThan(0.1);
    } finally {
      engine.dispose();
    }
  }, 60000);
});
