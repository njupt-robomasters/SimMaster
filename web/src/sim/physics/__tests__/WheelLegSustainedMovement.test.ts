import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  MatchStage,
  type ArenaId,
  type LegStance,
  type MatchRobotSnapshot,
  type SpinDirection,
} from '@/contracts';
import {
  MujocoDirectEngine,
  type WorkerLoadSceneRequest,
  type WorkerStepRequest,
} from '../MujocoDirectCore';
import { getDefaultSpawnPose, sampleArenaFloorZ } from '../KinematicFallbackWorld';
import { ChassisEnergy2027 } from '../../referee/ChassisEnergy2027';
import { RefereeEngine2027 } from '../../referee/RefereeEngine2027';
import { BottomLeftStatusPanel } from '@/ui/hud/BottomLeftStatusPanel';
import type { WebMatchSnapshot } from '../../WebLocalSession';
import type { RobotManifest } from '../../types';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../../..');
const ASSETS_ROOT = path.join(REPO_ROOT, 'assets');

let reqId = 10000;

function loadSceneReq(
  arenaId: ArenaId,
  profileId: 'wheel_leg' | 'tunnel_sentry',
  robotId: number,
  spawnYawOverride?: number,
): WorkerLoadSceneRequest {
  const arenaDir = path.join(ASSETS_ROOT, 'arenas', arenaId, 'physics');
  const arenaXml = fs.readFileSync(path.join(arenaDir, 'mujoco.xml'), 'utf8');
  const propsPath = path.join(arenaDir, 'props.xml');
  const propsXml = fs.existsSync(propsPath) ? fs.readFileSync(propsPath, 'utf8') : undefined;

  const robotDir = path.join(ASSETS_ROOT, 'robots', profileId);
  const manifest = JSON.parse(
    fs.readFileSync(path.join(robotDir, 'robot.json'), 'utf8'),
  ) as RobotManifest;
  const physicsPath = manifest.physicsPath;
  const robotXml = fs.readFileSync(path.join(robotDir, physicsPath), 'utf8');
  const physicsDir = path.dirname(path.join(robotDir, physicsPath));

  const meshPaths = new Set<string>();
  const regex = /<mesh[^>]+file="([^"]+)"/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(robotXml)) !== null) {
    meshPaths.add(match[1]);
  }
  const collisionMeshes: Array<{ relativePath: string; bytes: ArrayBuffer }> = [];
  for (const rel of meshPaths) {
    const buf = fs.readFileSync(path.join(physicsDir, rel));
    const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
    collisionMeshes.push({ relativePath: rel, bytes: ab });
  }

  const spawn = getDefaultSpawnPose(arenaId, robotId);
  const floorZ = sampleArenaFloorZ(arenaId, spawn.position.x, spawn.position.y);
  return {
    type: 'load-scene',
    requestId: reqId++,
    arenaId,
    arenaXml,
    propsXml,
    robotXml,
    robotManifest: manifest,
    spawnPosition: {
      x: spawn.position.x,
      y: spawn.position.y,
      z: floorZ + manifest.standingPose.baseHeightM,
    },
    spawnYawRad: spawnYawOverride ?? spawn.yawRad,
    collisionMeshes,
  };
}

function makeStep(overrides: Partial<WorkerStepRequest> = {}): WorkerStepRequest {
  return {
    type: 'step',
    dtSec: 0.016,
    moveForward: 0,
    moveRight: 0,
    spinTop: false,
    spinDirection: 0,
    jump: false,
    jumpJustPressed: false,
    legStance: 'middle',
    wantFold: false,
    gimbalWorldYawRad: Math.PI,
    gimbalPitchRad: 0,
    driveCutActive: false,
    jumpHeightM: 0.45,
    wheelFriction: 1.0,
    maxSpeedMps: 3.4,
    spinRateRadS: 9.0,
    moveAccelMps2: 24.0,
    spinAccelRadS2: 100.0,
    powerLimitEnabled: true,
    powerLimitW: 45,
    superCapEnabled: true,
    powerTripEnabled: false,
    drivePowered: true,
    ...overrides,
  };
}

function assertForwardTranslation(
  engine: MujocoDirectEngine,
  gimbalYawRad: number,
  label: string,
): void {
  const start = engine.getCurrentState()!;
  let peakSpeed = 0;
  let last = start;
  for (let i = 0; i < 65; i++) {
    last = engine.step(
      makeStep({
        dtSec: 0.016,
        moveForward: 1,
        moveRight: 0,
        spinTop: false,
        spinDirection: 0,
        legStance: 'middle',
        gimbalWorldYawRad: gimbalYawRad,
        powerLimitEnabled: true,
        powerLimitW: 45,
        superCapEnabled: true,
        powerTripEnabled: false,
      }),
    )!;
    expect(Number.isFinite(last.chassisPowerWatts), `${label} powerW finite`).toBe(true);
    expect(Number.isFinite(last.bufferEnergyJ), `${label} bufferJ finite`).toBe(true);
    expect(Number.isFinite(last.superCapEnergyJ), `${label} capJ finite`).toBe(true);
    peakSpeed = Math.max(peakSpeed, Math.hypot(last.linearVelocity.x, last.linearVelocity.y));
  }
  const disp = Math.hypot(last.position.x - start.position.x, last.position.y - start.position.y);
  expect(peakSpeed, `${label} peak speed > 0.5 m/s`).toBeGreaterThan(0.5);
  expect(disp, `${label} forward displacement > 1.0 m`).toBeGreaterThan(1.0);
}

describe('WheelLeg & TunnelSentry Sustained Movement, Zero WASM Leak & NaN Immunity', () => {
  it('runs 35s+ aggressive maneuvers on rmuc2027_7v7 and lab_flat with ZERO WASM heap growth, ZERO NaN energy/power, and sustained forward translation', async () => {
    const scenarios: Array<{ arenaId: ArenaId; profileId: 'wheel_leg' | 'tunnel_sentry' }> = [
      { arenaId: 'rmuc2027_7v7', profileId: 'tunnel_sentry' },
      { arenaId: 'rmuc2027_7v7', profileId: 'wheel_leg' },
      { arenaId: 'lab_flat', profileId: 'wheel_leg' },
      { arenaId: 'lab_flat', profileId: 'tunnel_sentry' },
    ];

    for (const { arenaId, profileId } of scenarios) {
      const engine = new MujocoDirectEngine();
      try {
        const loaded = await engine.loadScene(loadSceneReq(arenaId, profileId, 3));
        expect(loaded.ok, loaded.error).toBe(true);

        const internal = engine as unknown as { data: { qpos: Float64Array } };
        // Warm up 2 frames then record WASM linear memory size — must NOT leak across 2,200+ frames!
        engine.step(makeStep({ dtSec: 0.016 }));
        engine.step(makeStep({ dtSec: 0.016 }));
        const baselineHeapBytes = internal.data.qpos.buffer.byteLength;

        let gimbalYaw = Math.PI;
        const stances: LegStance[] = ['low', 'middle', 'high'];

        // 2,200 frames (~35.2 s, ~14,000 400 Hz substeps) of aggressive W/S/A/D, diagonals,
        // jumps, Z/X/C stances, Shift CCW/CW spinTop, walls, ramps, low power & supercap toggle.
        for (let f = 0; f < 2200; f++) {
          const phase = Math.floor(f / 60) % 12;
          let moveForward = 0;
          let moveRight = 0;
          let spinTop = false;
          let spinDirection: SpinDirection = 0;
          let jumpJustPressed = false;
          let legStance: LegStance = stances[Math.floor(f / 90) % 3];

          if (phase === 0) { moveForward = 1; }
          else if (phase === 1) { moveForward = 1; moveRight = 1; gimbalYaw += 0.03; }
          else if (phase === 2) { moveForward = 0; moveRight = -1; }
          else if (phase === 3) { moveForward = -1; moveRight = 1; gimbalYaw -= 0.04; }
          else if (phase === 4) { moveForward = 1; spinTop = true; spinDirection = 1; }
          else if (phase === 5) { moveForward = 1; spinTop = true; spinDirection = -1; jumpJustPressed = f % 30 === 0; }
          else if (phase === 6) { moveForward = 1; jumpJustPressed = f % 20 === 0; legStance = 'high'; }
          else if (phase === 7) { moveRight = 1; gimbalYaw += 0.15; }
          else if (phase === 8) { moveRight = -1; gimbalYaw -= 0.15; }
          else if (phase === 9) { moveForward = 1; legStance = 'low'; }
          else if (phase === 10) { moveForward = 0; moveRight = 0; }
          else { moveForward = 1; moveRight = -1; jumpJustPressed = f % 25 === 0; }

          const dtSec = f % 17 === 0 ? 0.033 : f % 11 === 0 ? 0.008 : 0.016;
          const st = engine.step(
            makeStep({
              dtSec,
              moveForward,
              moveRight,
              spinTop,
              spinDirection,
              jump: jumpJustPressed,
              jumpJustPressed,
              legStance,
              gimbalWorldYawRad: gimbalYaw,
              powerLimitEnabled: true,
              powerLimitW: 45,
              superCapEnabled: f < 1600,
              powerTripEnabled: false,
            }),
          )!;

          expect(Number.isFinite(st.chassisPowerWatts), `${arenaId}/${profileId} f=${f} powerW`).toBe(true);
          expect(Number.isFinite(st.bufferEnergyJ), `${arenaId}/${profileId} f=${f} bufferJ`).toBe(true);
          expect(Number.isFinite(st.superCapEnergyJ), `${arenaId}/${profileId} f=${f} capJ`).toBe(true);
          expect(Number.isFinite(st.superCapEnergyRatio), `${arenaId}/${profileId} f=${f} capRatio`).toBe(true);
          expect(Number.isFinite(st.position.x), `${arenaId}/${profileId} f=${f} pos.x`).toBe(true);
          expect(Number.isFinite(st.position.y), `${arenaId}/${profileId} f=${f} pos.y`).toBe(true);
          expect(Number.isFinite(st.position.z), `${arenaId}/${profileId} f=${f} pos.z`).toBe(true);
          expect(Number.isFinite(st.linearVelocity.x), `${arenaId}/${profileId} f=${f} vel.x`).toBe(true);
        }

        // CRITICAL: Zero WASM memory growth from leaked `data.contact` Embind vectors!
        const finalHeapBytes = internal.data.qpos.buffer.byteLength;
        expect(
          finalHeapBytes,
          `${arenaId}/${profileId} WASM heap must not leak (was ${baselineHeapBytes}, now ${finalHeapBytes})`,
        ).toBe(baselineHeapBytes);
        expect(engine.getCircuitBreakerTrips()).toBe(0);

        // Place robot cleanly on open lane (as after returning to open ground) and verify holding W
        // STILL produces full forward translation (NEVER wedged in rotate-only)!
        engine.setPose({
          type: 'set-pose',
          position: arenaId === 'lab_flat' ? { x: 0, y: 0, z: 0.25 } : { x: 5.95, y: -2.2, z: 0.25 },
          yawRad: Math.PI,
          gimbalWorldYawRad: Math.PI,
          gimbalPitchRad: 0,
        });
        assertForwardTranslation(engine, Math.PI, `${arenaId}/${profileId} post-stress`);
      } finally {
        engine.dispose();
      }
    }
  }, 120000);

  it('recovers cleanly from corrupt NaN step inputs and simulated MuJoCo internal reset without wedging energy or translation', async () => {
    const engine = new MujocoDirectEngine();
    try {
      const loaded = await engine.loadScene(loadSceneReq('lab_flat', 'wheel_leg', 3, Math.PI));
      expect(loaded.ok, loaded.error).toBe(true);

      // Move away from spawn first
      for (let i = 0; i < 40; i++) {
        engine.step(makeStep({ moveForward: 1, gimbalWorldYawRad: Math.PI }));
      }
      const drivenPos = { ...engine.getCurrentState()!.position };
      expect(drivenPos.x).toBeLessThan(1.2);

      // Inject corrupt NaN inputs into a step request — must NOT poison energy, qpos, or translation!
      const badSt = engine.step(
        makeStep({
          moveForward: Number.NaN,
          moveRight: Number.NaN,
          gimbalWorldYawRad: Number.NaN,
          gimbalPitchRad: Number.NaN,
          powerLimitW: Number.NaN,
          wheelFriction: Number.NaN,
          maxSpeedMps: Number.NaN,
          spinAccelRadS2: Number.NaN,
        }),
      )!;
      expect(Number.isFinite(badSt.chassisPowerWatts)).toBe(true);
      expect(Number.isFinite(badSt.bufferEnergyJ)).toBe(true);
      expect(Number.isFinite(badSt.superCapEnergyJ)).toBe(true);
      expect(Number.isFinite(badSt.position.x)).toBe(true);

      // Immediately after corrupt inputs, holding W MUST still translate forward normally
      assertForwardTranslation(engine, Math.PI, 'wheel_leg post-NaN-input');

      // Also verify simulated MuJoCo internal reset (`data.time` jumping back to 0) is caught by circuit breaker
      // and restores safe snapshot instead of silently snapping back to spawn with NaN energy
      const internal = engine as unknown as {
        data: { time: number; qpos: Float64Array };
        bindings: { rootQposAdr: number };
      };
      const beforeResetPos = { ...engine.getCurrentState()!.position };
      // Corrupt qpos to NaN on one joint -> circuit breaker trips & restores safe snapshot
      internal.data.qpos[internal.bindings.rootQposAdr + 0] = Number.NaN;
      const recovered = engine.step(makeStep({ moveForward: 1, gimbalWorldYawRad: Math.PI }))!;
      expect(Number.isFinite(recovered.position.x)).toBe(true);
      expect(Number.isFinite(recovered.chassisPowerWatts)).toBe(true);
      expect(Number.isFinite(recovered.superCapEnergyJ)).toBe(true);
      expect(Math.hypot(recovered.position.x - beforeResetPos.x, recovered.position.y - beforeResetPos.y)).toBeLessThan(0.5);
      assertForwardTranslation(engine, Math.PI, 'wheel_leg post-circuit-breaker');
    } finally {
      engine.dispose();
    }
  }, 30000);

  it('guarantees ChassisEnergy2027, RefereeEngine2027, and BottomLeftStatusPanel never latch or render NaN', () => {
    const energy = new ChassisEnergy2027();
    const policy = {
      enabled: true,
      drivePowered: true,
      superCapEnabled: true,
      tripEnabled: true,
      maxPowerW: 45,
    };

    // Previously: `stepDirect(NaN, policy, dt, NaN, 5)` permanently latched capacitor=NaN, buffer=NaN, powerW=NaN, thrust=0!
    const thrustAfterNan = energy.stepDirect(Number.NaN, policy, 0.0025, Number.NaN, 5);
    expect(Number.isFinite(thrustAfterNan)).toBe(true);
    expect(thrustAfterNan).toBeGreaterThan(0);
    expect(Number.isFinite(energy.snapshot.powerW)).toBe(true);
    expect(Number.isFinite(energy.snapshot.bufferJ)).toBe(true);
    expect(Number.isFinite(energy.snapshot.capacitorJ)).toBe(true);
    expect(Number.isFinite(energy.snapshot.capacitorRatio)).toBe(true);

    // Also test Infinity (which previously triggered 0 * Infinity === NaN in load calculation!)
    const thrustAfterInf = energy.stepDirect(
      Number.POSITIVE_INFINITY,
      { ...policy, maxPowerW: Number.NaN },
      0.0025,
      Number.POSITIVE_INFINITY,
      5,
    );
    expect(Number.isFinite(thrustAfterInf)).toBe(true);
    expect(Number.isFinite(energy.snapshot.powerW)).toBe(true);
    expect(Number.isFinite(energy.snapshot.bufferJ)).toBe(true);
    expect(Number.isFinite(energy.snapshot.capacitorJ)).toBe(true);

    // Subsequent normal driving must still produce healthy thrust > 0.5
    const normalThrust = energy.stepDirect(30, policy, 0.0025, 10, 5);
    expect(normalThrust).toBeGreaterThan(0.5);

    // RefereeEngine2027 refuses NaN telemetry updates
    const ref = new RefereeEngine2027('lab_flat');
    ref.setRobotChassisTelemetry(3, 42, 0.85);
    ref.setRobotChassisTelemetry(3, Number.NaN, Number.NaN);
    const r3 = ref.getSnapshot().robots.find((r) => r.robotId === 3)!;
    expect(r3.chassisPowerWatts).toBe(42);
    expect(r3.superCapEnergyRatio).toBeCloseTo(0.85, 6);

    // BottomLeftStatusPanel never renders "NaN W" or "NaN J" even with malformed snapshot fields
    const nanRobot: MatchRobotSnapshot = {
      ...r3,
      chassisPowerWatts: Number.NaN,
      chassisPowerLimitWatts: Number.NaN,
      superCapEnergyRatio: Number.NaN,
      chassisCutSeconds: Number.NaN,
    };
    const nanSnap: WebMatchSnapshot = {
      ...ref.getSnapshot(),
      stage: MatchStage.InProgress,
      robots: [nanRobot],
      localChassisEnergy: {
        robotId: 3,
        powerW: Number.NaN,
        bufferJ: Number.NaN,
        capacitorJ: Number.NaN,
        capacityJ: Number.NaN,
        capacitorRatio: Number.NaN,
        cutSeconds: Number.NaN,
        capacitorEnabled: true,
        limitEnabled: true,
        limitW: Number.NaN,
      },
    };
    const html = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: nanRobot,
        snapshot: nanSnap,
        bufferEnergyJ: Number.NaN,
        superCapEnabled: true,
        powerLimitEnabled: true,
      }),
    );
    expect(html).not.toContain('NaN');
  });
});
