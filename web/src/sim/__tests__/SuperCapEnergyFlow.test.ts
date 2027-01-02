import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  MatchStage,
  type ArenaId,
  type DirectControlInput,
  type MatchRobotSnapshot,
} from '@/contracts';
import {
  MujocoDirectEngine,
  type MujocoWorkerInbound,
  type MujocoWorkerOutbound,
  type WorkerLoadSceneRequest,
  type WorkerStepRequest,
} from '../physics/MujocoDirectCore';
import { getDefaultSpawnPose, sampleArenaFloorZ } from '../physics/KinematicFallbackWorld';
import { ChassisEnergy2027 } from '../referee/ChassisEnergy2027';
import { WebLocalSession, type WebMatchSnapshot } from '../WebLocalSession';
import { BottomLeftStatusPanel } from '@/ui/hud/BottomLeftStatusPanel';
import { ArenaHudRoot } from '@/ui/hud/ArenaHudRoot';
import { formatOfficialBuffItems } from '@/ui/hud/utils/matchEconomyAndBuffs';

const THIS_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(THIS_DIR, '../../../..');
const ASSETS_ROOT = path.join(REPO_ROOT, 'assets');

let reqCounter = 100;

function loadRealSceneRequest(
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
  const manifest = JSON.parse(fs.readFileSync(path.join(robotDir, 'robot.json'), 'utf8'));
  const physicsPath = manifest.physicsPath as string;
  const robotXml = fs.readFileSync(path.join(robotDir, physicsPath), 'utf8');
  const physicsDir = path.dirname(path.join(robotDir, physicsPath));
  const controllerPath = path.join(robotDir, 'local', 'controller.js');
  const controllerSource = fs.existsSync(controllerPath) ? fs.readFileSync(controllerPath, 'utf8') : undefined;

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
    requestId: reqCounter++,
    arenaId,
    arenaXml,
    propsXml,
    robotXml,
    robotManifest: manifest,
    ...(controllerSource !== undefined ? { controllerSource } : {}),
    spawnPosition: {
      x: spawn.position.x,
      y: spawn.position.y,
      z: floorZ + manifest.standingPose.baseHeightM,
    },
    spawnYawRad: spawnYawOverride ?? spawn.yawRad,
    collisionMeshes,
  };
}

function makeStepReq(
  yawRad: number,
  overrides: Partial<WorkerStepRequest> = {},
): WorkerStepRequest {
  return {
    type: 'step',
    dtSec: 0.016,
    moveForward: 0,
    moveRight: 0,
    spinTop: false,
    spinDirection: 0,
    robotActions: { leg_mid: true },
    gimbalWorldYawRad: yawRad,
    gimbalPitchRad: 0,
    driveCutActive: false,
    jumpHeightM: 0.45,
    wheelFriction: 1.0,
    powerLimitEnabled: true,
    powerLimitW: 45,
    superCapEnabled: true,
    powerTripEnabled: true,
    drivePowered: true,
    ...overrides,
  };
}

function makeRobot(overrides: Partial<MatchRobotSnapshot> = {}): MatchRobotSnapshot {
  return {
    robotId: 3,
    team: 'red',
    profileId: 'wheel_leg',
    hp: 200,
    maxHp: 200,
    level: 1,
    experience: 0,
    ammoRemaining: 50,
    ammoReserve: 0,
    currentHeat: 0,
    heatLimit: 100,
    coolingRate: 20,
    chassisPowerWatts: 40,
    chassisPowerLimitWatts: 45,
    superCapEnergyRatio: 1,
    chassisCutSeconds: 0,
    overpowerRemainingSeconds: 0,
    respawnRemainingSeconds: 0,
    respawnTotalSeconds: 15,
    invulnerableSeconds: 0,
    weaknessRemainingSeconds: 0,
    fireLockRemainingSeconds: 0,
    isAlive: true,
    isOnline: true,
    isDisabled: false,
    isHeatLocked: false,
    isRedCardEjected: false,
    yellowCards: 0,
    inSupplyZone: true,
    damageDealt: 0,
    kills: 0,
    rfidMask1: 0,
    rfidMask2: 0,
    buffs: [],
    ...overrides,
  };
}

function makeSnapshot(overrides: Partial<WebMatchSnapshot> = {}): WebMatchSnapshot {
  return {
    sequence: 1,
    resetSequence: 1,
    arenaId: 'rmuc2027_7v7',
    stage: MatchStage.InProgress,
    phaseRemainingSeconds: 300,
    elapsedSeconds: 120,
    redGold: 400,
    blueGold: 400,
    redBaseHp: 10000,
    blueBaseHp: 10000,
    redOutpostHp: 1500,
    blueOutpostHp: 1500,
    redScore: 0,
    blueScore: 0,
    redControl: 0,
    blueControl: 0,
    winnerTeam: 0,
    winReasonCode: 0,
    currentRound: 1,
    totalRounds: 1,
    robots: [makeRobot({ robotId: 3, team: 'red' })],
    territories: [],
    rune: {
      angleRad: 0,
      direction: 1,
      redStage: 0,
      blueStage: 0,
      redLitMask: 0,
      blueLitMask: 0,
      redRemainingSec: 0,
      blueRemainingSec: 0,
      isLarge: false,
      isStopped: false,
    },
    customUiGraphics: [],
    muzzleSpeedMps: 24,
    ...overrides,
  };
}

function makeLocalAssetFetch(): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const raw = typeof input === 'string' ? input : input.toString();
    const cleaned = raw.replace(/^\.?\/*assets\//i, '').replace(/^\/+/, '');
    const fullPath = path.join(ASSETS_ROOT, ...cleaned.split('/'));
    if (!fs.existsSync(fullPath)) {
      return new Response('Not Found', { status: 404 });
    }
    const buf = fs.readFileSync(fullPath);
    return new Response(buf, { status: 200 });
  }) as unknown as typeof fetch;
}

class InProcessMujocoWorker {
  onmessage: ((ev: MessageEvent<MujocoWorkerOutbound>) => void) | null = null;
  onerror: ((ev: ErrorEvent) => void) | null = null;
  onmessageerror: ((ev: MessageEvent) => void) | null = null;
  readonly engine = new MujocoDirectEngine();
  readonly stepRequests: WorkerStepRequest[] = [];
  private loadPromise: Promise<void> = Promise.resolve();

  postMessage(msg: MujocoWorkerInbound): void {
    if (msg.type === 'load-scene') {
      this.loadPromise = this.engine.loadScene(msg).then((resp) => {
        this.onmessage?.({ data: resp } as MessageEvent<MujocoWorkerOutbound>);
      });
    } else if (msg.type === 'step') {
      this.stepRequests.push(msg);
      const resp = this.engine.step(msg);
      if (resp) {
        this.onmessage?.({ data: resp } as MessageEvent<MujocoWorkerOutbound>);
      }
    } else if (msg.type === 'set-pose') {
      this.engine.setPose(msg);
    } else if (msg.type === 'dispose') {
      this.engine.dispose();
    }
  }

  async waitForSceneLoaded(): Promise<void> {
    await this.loadPromise;
  }

  terminate(): void {
    this.engine.dispose();
  }
}

describe('Supercapacitor & Buffer Energy Flow in Real MuJoCo WASM', () => {
  it('discharges supercapacitor below 2000 J during WASD acceleration + Shift spin-top at 45 W limit, and recharges when idle', async () => {
    const engine = new MujocoDirectEngine();
    try {
      const loaded = await engine.loadScene(loadRealSceneRequest('lab_flat', 'wheel_leg', 3, Math.PI));
      expect(loaded.ok, loaded.error).toBe(true);

      // Settle at idle -> starts with full 60 J buffer and 2000 J supercap
      let st = engine.step(makeStepReq(Math.PI))!;
      for (let i = 0; i < 15; i++) {
        st = engine.step(makeStepReq(Math.PI))!;
      }
      expect(st.bufferEnergyJ).toBeCloseTo(60, 1);
      expect(st.superCapEnergyJ).toBeCloseTo(2000, 1);
      expect(st.superCapEnabled).toBe(true);
      expect(st.powerLimitEnabled).toBe(true);

      // Accelerate forward + Shift spin-top for ~1.28 s (80 frames @ 16 ms)
      let peakPowerW = 0;
      let minCapJ = 2000;
      for (let i = 0; i < 80; i++) {
        st = engine.step(
          makeStepReq(Math.PI, {
            moveForward: 1,
            spinTop: true,
            spinDirection: 1,
          }),
        )!;
        peakPowerW = Math.max(peakPowerW, st.chassisPowerWatts);
        minCapJ = Math.min(minCapJ, st.superCapEnergyJ);
      }

      // Real driving + spinning MUST exceed 45 W demand and genuinely discharge the 2000 J supercap
      expect(peakPowerW).toBeGreaterThanOrEqual(45);
      expect(minCapJ).toBeLessThan(1920);
      expect(st.superCapEnergyJ).toBeLessThan(1950);
      expect(st.superCapEnergyRatio).toBeLessThan(0.975);

      const dischargedCapJ = st.superCapEnergyJ;

      // Coast & rest at idle for ~1.6 s (100 frames) -> capacitor MUST recharge back toward 2000 J
      for (let i = 0; i < 100; i++) {
        st = engine.step(makeStepReq(Math.PI))!;
      }
      expect(st.superCapEnergyJ).toBeGreaterThan(dischargedCapJ + 30);
      expect(st.superCapEnergyJ).toBeLessThanOrEqual(2000);

      // Reset pose restores full 60 J buffer and 2000 J supercap
      engine.setPose({
        type: 'set-pose',
        position: { x: 2, y: 0, z: 0.2 },
        yawRad: Math.PI,
      });
      const afterReset = engine.getCurrentState()!;
      expect(afterReset.bufferEnergyJ).toBeCloseTo(60, 4);
      expect(afterReset.superCapEnergyJ).toBeCloseTo(2000, 4);
    } finally {
      engine.dispose();
    }
  }, 30000);

  it('drains the 60 J buffer when supercap is disabled and triggers the 5 s cut on sustained overpower', async () => {
    const engine = new MujocoDirectEngine();
    try {
      const loaded = await engine.loadScene(loadRealSceneRequest('lab_flat', 'wheel_leg', 3, Math.PI));
      expect(loaded.ok, loaded.error).toBe(true);

      for (let i = 0; i < 15; i++) {
        engine.step(makeStepReq(Math.PI, { superCapEnabled: false }));
      }

      // Drive hard + spin with superCapEnabled = false -> buffer drains below 60 J while cap stays unused
      let minBufferJ = 60;
      let lastSt = engine.getCurrentState()!;
      for (let i = 0; i < 60; i++) {
        lastSt = engine.step(
          makeStepReq(Math.PI, {
            moveForward: 1,
            spinTop: true,
            spinDirection: 1,
            superCapEnabled: false,
            powerLimitW: 45,
          }),
        )!;
        minBufferJ = Math.min(minBufferJ, lastSt.bufferEnergyJ);
      }
      expect(lastSt.superCapEnabled).toBe(false);
      expect(minBufferJ).toBeLessThan(40);
      expect(lastSt.superCapEnergyJ).toBeCloseTo(2000, 3);
    } finally {
      engine.dispose();
    }

    // Sustained unregulated excess power with supercap disabled drains 60 J buffer to 0 and trips 5 s cut
    const energy = new ChassisEnergy2027();
    const policy = {
      enabled: true,
      drivePowered: true,
      superCapEnabled: false,
      tripEnabled: true,
      maxPowerW: 45,
    };
    let tripped = false;
    let cutSec = 0;
    for (let i = 0; i < 400; i++) {
      const snap = energy.settle(140, policy, 2000, 2000, 1, 0.0025);
      if (snap.trippedNow) {
        tripped = true;
        cutSec = snap.cutSeconds;
        break;
      }
    }
    expect(tripped).toBe(true);
    expect(cutSec).toBeCloseTo(5.0, 4);
    expect(energy.snapshot.bufferJ).toBeCloseTo(0, 6);
  }, 30000);

  it('propagates real MuJoCo worker supercap discharge & recharge through PhysicsBridge -> WebLocalSession -> MatchSnapshot in default practice mode', async () => {
    const worker = new InProcessMujocoWorker();
    const session = new WebLocalSession({
      enableWasmWorker: true,
      autoRunLoop: false,
      reportPhysicsErrorsToStore: false,
      workerFactory: () => worker as unknown as Worker,
      fetchImpl: makeLocalAssetFetch(),
    });
    try {
      await session.startArena('lab_flat', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      await session.getPhysicsBridge().waitForPendingLoad();
      await worker.waitForSceneLoaded();
      expect(
        session.getPhysicsBridge().isWasmReady(),
        session.getPhysicsBridge().getPhysicsError()?.reason,
      ).toBe(true);

      const driveInput: DirectControlInput = {
        moveForward: 1,
        moveRight: 0,
        gimbalYawDeltaRad: 0,
        gimbalPitchDeltaRad: 0,
        firePrimary: false,
        fireSecondary: false,
        spinTop: true,
        jump: false,
        crouchOrFold: false,
        cameraMode: 1,
        freeFlyUp: 0,
        freeFlyFast: false,
      };
      const idleInput: DirectControlInput = {
        ...driveInput,
        moveForward: 0,
        spinTop: false,
      };

      // Settle briefly
      session.pushInput(idleInput);
      for (let i = 0; i < 10; i++) session.stepFrame(0.016);

      // Drive + spin in default NotStarted lab_flat -> MUST enforce 45 W limit & discharge supercap!
      session.pushInput(driveInput);
      for (let i = 0; i < 75; i++) session.stepFrame(0.016);

      const sentStep = worker.stepRequests[worker.stepRequests.length - 1];
      expect(sentStep.powerLimitEnabled).toBe(true);
      expect(sentStep.powerLimitW).toBe(45);
      expect(sentStep.superCapEnabled).toBe(true);
      expect(sentStep.drivePowered).toBe(true);

      const afterDriveSnap = session.getLatestMatchSnapshot();
      const r3AfterDrive = afterDriveSnap.robots.find((r) => r.robotId === 3)!;
      expect(r3AfterDrive.superCapEnergyRatio).toBeLessThan(0.975);
      expect(afterDriveSnap.localChassisEnergy).toBeDefined();
      expect(afterDriveSnap.localChassisEnergy!.capacitorJ).toBeLessThan(1950);
      expect(afterDriveSnap.localChassisEnergy!.capacitorEnabled).toBe(true);
      expect(afterDriveSnap.localChassisEnergy!.limitEnabled).toBe(true);

      const dischargedJ = afterDriveSnap.localChassisEnergy!.capacitorJ;

      // Coast at idle -> supercap recharges back upward!
      session.pushInput(idleInput);
      for (let i = 0; i < 90; i++) session.stepFrame(0.016);

      const afterIdleSnap = session.getLatestMatchSnapshot();
      expect(afterIdleSnap.localChassisEnergy!.capacitorJ).toBeGreaterThan(dischargedJ + 25);

      // Disable supercap toggle -> propagated immediately to snapshot & next worker step
      session.setRobotParameters({ superCapEnabled: false });
      expect(session.getLatestMatchSnapshot().localChassisEnergy?.capacitorEnabled).toBe(false);
      session.stepFrame(0.016);
      expect(worker.stepRequests[worker.stepRequests.length - 1].superCapEnabled).toBe(false);

      // Only a referee ruling for the driven seat can change the worker's power policy.
      // 65535 W is the real numeric power cap (power limit remains enabled and settled at 65535 W).
      session.applyRefereeCommand('set_power_limit', 103, 65535);
      session.stepFrame(0.016);
      expect(worker.stepRequests.at(-1)?.powerLimitEnabled).toBe(true);
      expect(worker.stepRequests.at(-1)?.powerLimitW).toBeLessThan(65535);
      session.applyRefereeCommand('set_power_limit', 3, 65535);
      session.stepFrame(0.016);
      expect(worker.stepRequests.at(-1)?.powerLimitEnabled).toBe(true);
      expect(worker.stepRequests.at(-1)?.powerLimitW).toBe(65535);
      expect(session.getLatestMatchSnapshot().localChassisEnergy?.limitEnabled).toBe(true);
      expect(session.getLatestMatchSnapshot().localChassisEnergy?.limitW).toBe(65535);
      session.applyRefereeCommand('reset_robot', 3);
      session.stepFrame(0.016);
      expect(worker.stepRequests.at(-1)?.powerLimitEnabled).toBe(true);
      expect(worker.stepRequests.at(-1)?.powerLimitW).toBeLessThan(65535);
    } finally {
      session.dispose();
    }
  }, 30000);

  it.each([false, true])('restores only the 60 J buffer after death with a pending step = %s', async busy => {
    const worker = new InProcessMujocoWorker();
    const session = new WebLocalSession({
      enableWasmWorker: true, autoRunLoop: false, reportPhysicsErrorsToStore: false,
      workerFactory: () => worker as unknown as Worker, fetchImpl: makeLocalAssetFetch(),
    });
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      await session.getPhysicsBridge().waitForPendingLoad();
      await worker.waitForSceneLoaded();
      expect(session.getPhysicsBridge().isWasmReady()).toBe(true);
      const ref = session.getRefereeEngine();
      ref.skipToStage(MatchStage.InProgress);
      session.pushInput({
        moveForward: 1, moveRight: 0, gimbalYawDeltaRad: 0, gimbalPitchDeltaRad: 0,
        firePrimary: false, fireSecondary: false, spinTop: true, jump: false,
        crouchOrFold: false, cameraMode: 1, freeFlyUp: 0, freeFlyFast: false,
      });
      for (let i = 0; i < 60; i++) session.stepFrame(0.016);
      session.setRobotParameters({ superCapEnabled: false });
      for (let i = 0; i < 40; i++) {
        session.stepFrame(0.016);
        if (worker.engine.getCurrentState()!.bufferEnergyJ < 40) break;
      }
      const reply = worker.onmessage!;
      if (busy) {
        worker.onmessage = null;
        session.stepFrame(0.016);
      }
      const before = worker.engine.getCurrentState()!;
      expect(before.bufferEnergyJ).toBeLessThan(40);
      expect(before.superCapEnergyJ).toBeLessThan(1990);
      const priorSteps = worker.stepRequests.length;
      ref.applyCommand('set-hp', 3, 0);
      session.stepFrame(0.016);
      if (busy) {
        expect(worker.stepRequests).toHaveLength(priorSteps);
        // A paid revival arrives before the live worker has returned its previous step.
        expect(ref.buyRespawn(3).accepted).toBe(true);
        worker.onmessage = reply;
        reply({ data: before } as MessageEvent<MujocoWorkerOutbound>);
        session.stepFrame(0.016);
      }
      expect(worker.stepRequests.at(-1)).toMatchObject({ refereeDead: true, drivePowered: busy });
      const dead = worker.engine.getCurrentState()!;
      expect(dead.bufferEnergyJ).toBe(60);
      expect(dead.superCapEnergyJ).toBeCloseTo(before.superCapEnergyJ, 6);
      expect(session.getLatestMatchSnapshot().localChassisEnergy?.bufferJ).toBe(60);
      if (!busy) expect(ref.buyRespawn(3).accepted).toBe(true);
      session.stepFrame(0.016);
      expect(worker.stepRequests.at(-1)?.refereeDead).toBe(false);
      expect(worker.engine.getCurrentState()!.bufferEnergyJ).toBe(60);
    } finally {
      session.dispose();
    }
  }, 30000);

  it('propagates worker overpowerTripped during InProgress into Referee 5 s chassis cut and cuts drivePowered on subsequent worker steps', async () => {
    const worker = new InProcessMujocoWorker();
    const session = new WebLocalSession({
      enableWasmWorker: true,
      autoRunLoop: false,
      reportPhysicsErrorsToStore: false,
      workerFactory: () => worker as unknown as Worker,
      fetchImpl: makeLocalAssetFetch(),
    });
    try {
      await session.startArena('rmuc2027_7v7', 'shenzhen_bay_sports_center_gymnasium', 'wheel_leg', 3);
      await session.getPhysicsBridge().waitForPendingLoad();
      await worker.waitForSceneLoaded();
      expect(
        session.getPhysicsBridge().isWasmReady(),
        session.getPhysicsBridge().getPhysicsError()?.reason,
      ).toBe(true);

      session.getRefereeEngine().skipToStage(MatchStage.InProgress);
      session.stepFrame(0.016);

      // Simulate worker reporting a real overpower trip on the 10 Hz boundary
      const curState = worker.engine.getCurrentState()!;
      worker.onmessage?.({
        data: {
          ...curState,
          chassisPowerWatts: 120,
          bufferEnergyJ: 0,
          chassisCutSeconds: 5.0,
          overpowerTripped: true,
        },
      } as MessageEvent<MujocoWorkerOutbound>);

      session.stepFrame(0.016);
      const afterTrip = session.getLatestMatchSnapshot();
      const r3 = afterTrip.robots.find((r) => r.robotId === 3)!;
      expect(r3.chassisCutSeconds).toBeGreaterThan(4.9);
      expect(r3.hp).toBe(200); // RMUC §5.1.4 cuts chassis power only.

      // Next step dispatched to worker MUST have drivePowered=false & driveCutActive=true
      session.stepFrame(0.016);
      const cutStep = worker.stepRequests[worker.stepRequests.length - 1];
      expect(cutStep.drivePowered).toBe(false);
      expect(cutStep.driveCutActive).toBe(true);
      expect(cutStep.refereeDead).toBe(false);
    } finally {
      session.dispose();
    }
  }, 30000);
});

describe('BottomLeftStatusPanel — Native ChassisEnergyBars, RFID Lamp & Buff Strip Parity', () => {
  it.each([
    [2, 0, '黄牌断电 2.0s', '100.0%'],
    [2, 1, '黄牌断电 2.0s', '100.0%'],
    [1, 0, '黄牌断电 1.0s', '50.0%'],
    [5, 5, '超限断电 5.0s', '100.0%'],
  ] as const)('shows the active cut source and remaining fraction at %s/%s s', (cut, overpower, label, fill) => {
    const robot = makeRobot({
      robotId: 7, yellowCards: 1, yellowWindowSeconds: 30,
      chassisCutSeconds: cut, overpowerRemainingSeconds: overpower,
    });
    const html = renderToStaticMarkup(React.createElement(BottomLeftStatusPanel, {
      robot, snapshot: makeSnapshot({ robots: [robot] }), superCapEnabled: true,
    }));
    const warning = html.slice(html.indexOf('data-overpower-strip'), html.indexOf('data-chassis-buffer-bar'));
    expect(warning).toContain(label);
    expect(warning).toContain('width:' + fill);
  });

  it('renders exact native buffer colors (#CAFCF8 / #FFDA61 / #FF5454), steady #48E5AA supercap with zero animate-pulse, and hides supercap when disabled', () => {
    // 1. High buffer (>50%): #CAFCF8 + steady #48E5AA supercap (even when overpowering!)
    const overPowerRobot = makeRobot({
      chassisPowerWatts: 95,
      chassisPowerLimitWatts: 45,
      superCapEnergyRatio: 0.75,
    });
    const highHtml = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: overPowerRobot,
        snapshot: makeSnapshot({ robots: [overPowerRobot] }),
        bufferEnergyJ: 54,
        superCapEnabled: true,
        powerLimitEnabled: true,
      }),
    );
    expect(highHtml).toContain('background:#CAFCF8');
    expect(highHtml).not.toContain('#DBF8F4');
    // PowerValue turns #FF5454 when limitEnabled && power > limit + 0.01
    expect(highHtml).toMatch(/style="color:#FF5454[^"]*"[^>]*data-chassis-power-value="true">95 W/);
    // Supercap bar is steady #48E5AA with ZERO animate-pulse and ZERO fake glow
    const superCapSection = highHtml.match(/data-supercap-bar="true"[\s\S]*?data-supercap-value="true">[^<]*/)?.[0] ?? '';
    expect(superCapSection).toContain('background:#48E5AA');
    expect(superCapSection).not.toContain('animate-pulse');
    expect(superCapSection).not.toContain('#7CFFE0');
    expect(superCapSection).not.toContain('box-shadow');
    expect(superCapSection).toContain('1500 J');
    expect(highHtml).toContain('底盘功率上限 45 W');

    // 2. Mid buffer (<=50% and >20%): #FFDA61
    const midHtml = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: makeRobot({ chassisPowerWatts: 40, chassisPowerLimitWatts: 45 }),
        snapshot: makeSnapshot(),
        bufferEnergyJ: 24,
        superCapEnabled: true,
        powerLimitEnabled: true,
      }),
    );
    expect(midHtml).toContain('background:#FFDA61');
    expect(midHtml).not.toContain('#FFEE45');
    expect(midHtml).toMatch(/style="color:#E2FFF9[^"]*"[^>]*data-chassis-power-value="true">40 W/);

    // 3. Low buffer (<=20%): #FF5454
    const lowHtml = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: makeRobot({ chassisPowerWatts: 40, chassisPowerLimitWatts: 45 }),
        snapshot: makeSnapshot(),
        bufferEnergyJ: 10,
        superCapEnabled: true,
        powerLimitEnabled: true,
      }),
    );
    expect(lowHtml).toContain('background:#FF5454');
    expect(lowHtml).not.toContain('#FF4545');

    // 4. High/unrestricted power mode keeps real W limit (capped at 65535 W, never ∞) and keeps supercap bar
    const maxCapRobot = makeRobot({ chassisPowerWatts: 95, chassisPowerLimitWatts: 65535, superCapEnergyRatio: 0.75 });
    const unlimitedHtml = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: maxCapRobot,
        snapshot: makeSnapshot({ robots: [maxCapRobot] }),
        bufferEnergyJ: 60,
        superCapEnabled: true,
        powerLimitEnabled: false,
      }),
    );
    expect(unlimitedHtml).toMatch(/style="color:#E2FFF9[^"]*"[^>]*data-chassis-power-value="true">95 W/);
    expect(unlimitedHtml).toContain('底盘功率上限 65535 W');
    expect(unlimitedHtml).not.toContain('∞');
    expect(unlimitedHtml).toContain('data-supercap-bar');

    // 5. Supercap disabled: hides SuperCapBar and J readout cleanly (both via prop AND via snapshot.localChassisEnergy)
    const hiddenByPropHtml = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: overPowerRobot,
        snapshot: makeSnapshot({ robots: [overPowerRobot] }),
        bufferEnergyJ: 48,
        superCapEnabled: false,
        powerLimitEnabled: true,
      }),
    );
    expect(hiddenByPropHtml).not.toContain('data-supercap-bar');
    expect(hiddenByPropHtml).not.toContain('data-supercap-value');
    expect(hiddenByPropHtml).not.toContain('1500 J');

    const hiddenBySnapshotHtml = renderToStaticMarkup(
      React.createElement(ArenaHudRoot, {
        snapshot: makeSnapshot({
          robots: [overPowerRobot],
          localChassisEnergy: {
            robotId: 3,
            powerW: 95,
            bufferJ: 18,
            capacitorJ: 1500,
            capacityJ: 2000,
            capacitorRatio: 0.75,
            cutSeconds: 0,
            capacitorEnabled: false,
            limitEnabled: true,
            limitW: 45,
          },
        }),
        viewerTeam: 'red',
        localRobotId: 3,
        cameraMode: 1,
        renderStats: {
          backendId: 'three-webgpu',
          backendBadge: 'WebGPU',
          gpuName: 'Test GPU',
          fps: 60,
          frameTimeMs: 16.6,
          drawCalls: 10,
          triangles: 1000,
          activeArenaId: 'rmuc2027_7v7',
        },
        perf: {
          worldTimeScale: 1,
          localRobotTimeScale: 1,
          physicsStepMs: 2.0,
          physicsHz: 400,
          isLocalSlowdownActive: false,
          engineBackend: 'mujoco-wasm',
        },
        assistInfoEnhanced: false,
      }),
    );
    expect(hiddenBySnapshotHtml).toContain('background:#FFDA61');
    expect(hiddenBySnapshotHtml).not.toContain('data-supercap-bar');
    expect(hiddenBySnapshotHtml).not.toContain('data-supercap-value');
  });

  it('uses strictly green/red for RFID识别 lamp (zero cyan), removes fake RFID buff circle, and restores full 6-arm cooling snowflake', () => {
    const rfidOnlyRobot = makeRobot({
      rfidMask1: 0b0010,
      buffs: [],
    });
    // Fake cyan RFID buff circle MUST NOT be generated
    expect(formatOfficialBuffItems(rfidOnlyRobot)).toEqual([]);

    // Active RFID module lamp MUST be strictly green (#BEF47E / #A8FD2D) with #F2F6FA text, NEVER cyan
    const coolingRobot = makeRobot({
      rfidMask1: 0b0010,
      buffs: [{ kind: 2, value: 3, remainingSeconds: 10, totalSeconds: 20 }],
    });
    const html = renderToStaticMarkup(
      React.createElement(BottomLeftStatusPanel, {
        robot: coolingRobot,
        snapshot: makeSnapshot({ robots: [coolingRobot] }),
      }),
    );

    const rfidSegment = html.match(/data-module-item="rfid"[\s\S]*?<\/div>/)?.[0] ?? '';
    expect(rfidSegment).toContain('#BEF47E');
    expect(rfidSegment).toContain('#A8FD2D');
    expect(rfidSegment).toContain('color:#F2F6FA');
    expect(rfidSegment).not.toContain('#7CFFF5');
    expect(rfidSegment).not.toContain('#3AF0E2');
    expect(rfidSegment).not.toContain('#D8FFF9');

    // Official 2026 orange 3-bullet cooling buff icon (D6)
    expect(html).toContain('#F4A261');
    expect(html).toContain('M1 2.6 H4.2 V4.0 H1 Z');
  });
});
