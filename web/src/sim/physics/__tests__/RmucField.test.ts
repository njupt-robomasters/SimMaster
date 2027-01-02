import { expect, it } from 'vitest';
import { SEVEN_TUNNEL_GATES, tunnelCeilingZ } from '../../referee/RuleSet2027';
import { vec3 } from '../../math3d';
import { MujocoDirectEngine } from '../MujocoDirectCore';
import { loadRealSceneRequest, makeStep } from './physicsFixture';

const grade = Math.tan(Math.PI / 120);
const deckZ = (y: number) => 0.198956 - grade * Math.abs(y - 7.5);

it('keeps the V1.1 fan steps solid and the six 7V7 tunnel soffits at their surveyed elevations', async () => {
  const engine = new MujocoDirectEngine();
  try {
    const loaded = await engine.loadScene(loadRealSceneRequest('rmuc2027_7v7', 'tunnel_sentry', 7));
    expect(loaded.ok, loaded.error).toBe(true);
    const rayZ = (x: number, y: number, z: number, dz: number) => {
      const ray = engine.castAuthoritativeProjectileRay(vec3(x, y, z), vec3(0, 0, dz));
      expect(ray.hit).toBe(true);
      return z + ray.distance * dz;
    };
    for (const side of [1, -1]) {
      // STEP Z varies with the court grade: 31.6 mm and 50 mm at the reference cross-sections.
      for (const [left, right, ys] of [
        [1.502, 4.015, [-7.47, -6.93, -6.39]],
        [5.151, 6.334, [5.42, 5.69, 6.46, 7.47]],
      ] as const) {
        for (const y of ys) {
          for (let i = 0; i <= 50; i++) {
            const lx = left + (right - left) * i / 50;
            const wx = 14 - side * lx;
            const wy = 7.5 - side * y;
            const z = rayZ(wx, wy, 0.4, -1);
            expect(Math.abs(z - deckZ(wy)), 'deck at ' + [wx, wy]).toBeLessThan(0.001);
          }
        }
      }
      for (const gate of SEVEN_TUNNEL_GATES) {
        // Route 3 rises through the opening and has its minimum clearance at the uphill lip.
        for (const across of [-0.30, 0, 0.30]) {
          for (const along of [-0.17, 0, 0.17]) {
            const rx = gate.centerX + gate.axisX * along - gate.axisY * across;
            const ry = gate.centerY + gate.axisY * along + gate.axisX * across;
            const x = side === 1 ? rx : 28 - rx;
            const y = side === 1 ? ry : 15 - ry;
            const ceiling = tunnelCeilingZ(gate, y);
            const top = rayZ(x, y, ceiling - 0.1, 1);
            const bottom = rayZ(x, y, ceiling - 0.1, -1);
            expect(Math.abs(top - ceiling)).toBeLessThan(0.001);
            const clearance = gate.route === 3 ? 0.26 : 0.25;
            expect(top - bottom).toBeGreaterThan(clearance - 0.001);
            if (gate.route !== 3 || along === 0.17) expect(top - bottom).toBeLessThan(clearance + 0.001);
          }
        }
      }
    }
  } finally {
    engine.dispose();
  }
}, 20_000);

it('drives both fan decks and all six 7V7 openings with the shipped sentry and actual MuJoCo contacts', async () => {
  const engine = new MujocoDirectEngine();
  try {
    const loaded = await engine.loadScene(loadRealSceneRequest('rmuc2027_7v7', 'tunnel_sentry', 7));
    expect(loaded.ok, loaded.error).toBe(true);
    for (const side of [1, -1]) {
      // Start and finish clear of the wall, end rollers and perpendicular ledges.
      for (const [name, x, y, yaw, distance, speed, folded] of [
        ['narrow', 1.1013, -6.93, 0, 3.32, 2.5, false],
        ['wide', 5.7426, 5.78, Math.PI / 2, 1.31, 2.1, false],
        ['incline', 4.68645, 4.10178, Math.PI / 2, 1.76, 3.5, true],
        ['highway', -1.07625, 6.93588, 0, 1.8, 2.4, true],
        ['lower', -2.07625, 5.96098, 0, 1.7, 1.8, true],
      ] as const) {
        const startX = 14 - side * x;
        const startY = 7.5 - side * y;
        const angle = side === 1 ? yaw + Math.PI : yaw;
        engine.setPose({ type: 'set-pose', position: vec3(startX, startY, -0.3), yawRad: angle });
        const command = makeStep(angle, { legStance: 'low', wantFold: folded, dtSec: 0.01, maxSpeedMps: speed });
        for (let i = 0; i < 65; i++) engine.step(command);
        command.moveForward = 1;
        let travel = 0;
        let unloadedSteps = 0;
        for (let i = 0; i < 180 && travel < distance; i++) {
          const state = engine.step(command)!;
          const dx = state.position.x - startX, dy = state.position.y - startY;
          travel = dx * Math.cos(angle) + dy * Math.sin(angle);
          expect(state.circuitBreakerTrips).toBe(0);
          if (!folded) {
            // Load can momentarily go to zero on acceleration. A gap causes a sustained drop.
            unloadedSteps = state.isGrounded ? 0 : unloadedSteps + 1;
            expect(unloadedSteps).toBeLessThan(3);
            expect(state.position.z - deckZ(state.position.y)).toBeGreaterThan(0.040);
            expect(Math.abs(state.linearVelocity.z)).toBeLessThan(0.18);
          }
        }
        expect(travel, name + ' side ' + side).toBeGreaterThanOrEqual(distance);
      }
    }
  } finally {
    engine.dispose();
  }
}, 90_000);
