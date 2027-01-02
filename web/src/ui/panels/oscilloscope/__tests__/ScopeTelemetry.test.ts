import { describe, expect, it } from 'vitest';
import { serialFrame } from '@/app/runtime/__tests__/scopeFrameFixtures';
import { collectScopeSamples, McuScopeBuffer } from '@/app/runtime/ScopeSamples';
import type { McuScopeSample } from '@/contracts';
import { readEcuManifest } from '@/sim/ecuManifest';
import { checkedManifest } from '@/sim/robotZip/manifest';
import { RobotManifestRegistry } from '@/sim/RobotManifestRegistry';
import { RefereePacketLatch } from '@/sim/diagnostics/refereePacketLatch';
import { deriveLiveRefereeValues, getSignalsForPacket } from '@/sim/diagnostics/refereeSignalCatalog';

type Sources = Parameters<typeof collectScopeSamples>[0];

const ecu = {
  schemaVersion: 2,
  boards: [{ boardId: 'main', type: 'C_BOARD', clockMHz: 168, mountLink: 'base_link', firmwarePath: 'local/firmware/main.elf' }],
  actuators: ['flywheel_left', 'flywheel_right', 'feeder'].map(name => ({ name, driver: 'shared/drivers/dji_m3508.js' })),
};
const motorIds = { left: 'flywheel_left', right: 'flywheel_right', feeder: 'feeder' };

function sources(profileId: string, pending: Sources['pending'] = [null]): Sources {
  const manifestRegistry = new RobotManifestRegistry();
  const manifest = manifestRegistry.getSync(profileId);
  return {
    pending,
    manifestRegistry,
    session: {
      getRobotManifest: () => ({ ...manifest, launcher: { wheelRadiusM: 0.025, shotsPerRev: 5.5 } }),
      getPhysicsBridge: () => ({
        getRobotState: () => ({
          linearVelocity: { x: 0, y: 1.2, z: 0 },
          angularVelocity: { x: 0, y: 0, z: 0 },
        }),
      }),
    } as unknown as Sources['session'],
    selfMatch: {
      profileId, robotId: 3, team: 'red', shooterPowerOn: true, ammoRemaining: 17,
      superCapEnergyRatio: 0.9, chassisPowerWatts: 10, chassisPowerLimitWatts: 60,
    } as Sources['selfMatch'],
    selfYawRad: Math.PI / 2,
    frame: { robots: [] } as unknown as Sources['frame'],
    snap: { arenaId: 'rmuc2027_7v7', elapsedSeconds: 1, muzzleSpeedMps: 21.123 } as Sources['snap'],
    effectivePerf: { localRobotTimeScale: 1 } as Sources['effectivePerf'],
    nowMs: 1000,
    previous: { timestampS: 0.9, values: { projectile_allowance_17mm: 18 } },
  };
}

function hilTick(mcuTimeUs: number, speeds: Record<string, number>): McuScopeSample {
  return {
    mcuTimeUs, shotCount: 0,
    position: { x: 0, y: 0, z: 0.2 }, orientation: { x: 0, y: 0, z: 0, w: 1 },
    linearVelocity: { x: 0, y: 0, z: 0 }, angularVelocity: { x: 0, y: 0, z: 0 },
    gimbalYawRad: 0, gimbalPitchRad: 0, launcherRateHz: 0,
    motors: Object.entries(speeds).map(([name, speedRadS]) => ({
      name, speedRadS, torqueNm: speedRadS / 10, angleRad: 0, targetTorqueNm: 0, boardId: 'main',
      canBus: 'CAN1', online: true, powered: true, commandHz: 1000, feedbackHz: 1000,
    })),
    battery: { openCircuitV: 25.2, resistanceMilliOhm: 40, voltageV: 24.2, currentA: 2.1, powerW: 50.82, dropV: 1 },
    capacitor: {
      capacityJ: 2000, energyJ: 1200, terminalV: 18.6, targetPowerW: 44, virtualBufferJ: 31,
      connected: true, converterEnabled: true, busVoltageV: 24.2, busCurrentA: 0,
      outputCurrentA: 0, openCircuitV: 18.6, currentA: 0,
    },
    energy: {
      powerW: 16.5, bufferJ: 42, capacitorJ: 1200, capacityJ: 2000, thrustScale: 1, cutSeconds: 0,
      capacitorEnabled: true, limitEnabled: true, limitW: 60,
    },
  };
}

function collectHil(profileId: string, ...scopeSamples: McuScopeSample[]) {
  const queue = new McuScopeBuffer();
  const last = scopeSamples.at(-1)!;
  queue.push({
    ...last, profileId, robotId: 3, arenaId: 'rmuc2027_7v7', running: true,
    simTimeSec: last.mcuTimeUs / 1e6, localRobotTimeScale: 1, physicsStepMs: 1,
    scopeSamples, boards: [], cpuLoadPct: 23, joints: {}, isGrounded: true, memoryMb: 0, circuitBreakerTrips: 0,
  });
  return collectScopeSamples({
    ...sources(profileId, queue.drain()), local: readEcuManifest({ ...ecu, launcher: motorIds }),
  });
}

describe('oscilloscope SI samples', () => {
  it('requires positive geometry and named motors when the ECU declares a launcher', () => {
    const manifest = new RobotManifestRegistry().getSync('wheel_leg');
    const config = { ...ecu, launcher: motorIds };
    expect(readEcuManifest(config, { manifest }).launcher).toEqual(motorIds);
    expect(readEcuManifest(ecu).launcher).toBeUndefined();
    expect(() => readEcuManifest(config, { manifest: { ...manifest, launcher: undefined } })).toThrow(/launcher/);
    for (const invalid of [{ left: '' }, { right: null }, { feeder: ' ' }, { feeder: 'unmapped' }]) {
      expect(() => readEcuManifest({ ...ecu, launcher: { ...motorIds, ...invalid } })).toThrow(/launcher/);
    }
    for (const invalid of [{ wheelRadiusM: 0 }, { shotsPerRev: -2 }]) {
      const body = { ...manifest, launcher: { ...manifest.launcher, ...invalid } };
      expect(() => checkedManifest(body, manifest.profileId)).toThrow(/launcher/);
    }
  });

  it('derives direct angular speeds from wheel geometry and the selected launcher', () => {
    const input = sources('wheel_leg');
    input.events = { shots: 1 };
    const [{ values }] = collectScopeSamples(input);
    expect(values.wheel_left_rad_s).toBeCloseTo(20);
    expect(values.wheel_right_rad_s).toBeCloseTo(20);
    expect(values.feeder_rad_s).toBeCloseTo(10 * 2 * Math.PI / 5.5);
    expect(values.friction_wheel_rad_s).toBeCloseTo(21.123 / 0.025);
    expect(Object.keys(values).some(field => field.endsWith('_rpm'))).toBe(false);

    input.previous!.timestampS = 0.94;
    input.events = { shots: 1, shotRateHz: 1 / 0.06 };
    const [fractional] = collectScopeSamples(input);
    expect(fractional.values.launching_frequency).toBe(17);
    expect(fractional.values.feeder_rad_s).toBeCloseTo(2 * Math.PI / (5.5 * 0.06));

    input.events = { shots: 0 };
    input.selfMatch.shooterPowerOn = false;
    input.selfMatch.ammoRemaining = 18;
    const [off] = collectScopeSamples(input);
    expect(off.values.feeder_rad_s).toBe(0);
    expect(off.values.friction_wheel_rad_s).toBe(0);
  });

  it('tracks the signed direct joint deltas on the local clock and ignores an earlier match', () => {
    const input = sources('tunnel_sentry');
    const clock = { localRobotClockSec: 0.45 };
    const joints = { wheel_fl_joint: 12, wheel_fr_joint: -10, wheel_rl_joint: 8, wheel_rr_joint: 9 };
    Object.assign(input.session, {
      getClockIsolator: () => clock,
      getPhysicsBridge: () => ({
        isWasmReady: () => true,
        getRobotState: () => ({ joints, linearVelocity: { x: 1, y: 0, z: 0 } }),
      }),
    });
    input.previous = collectScopeSamples(input)[0];
    input.snap.elapsedSeconds += 0.1;
    clock.localRobotClockSec += 0.05;
    joints.wheel_fl_joint += 1.25;
    joints.wheel_fr_joint -= 2.25;
    const [moving] = collectScopeSamples(input);
    expect(moving.values.wheel_left_rad_s).toBeCloseTo(25);
    expect(moving.values.wheel_right_rad_s).toBeCloseTo(-45);

    input.previous = moving;
    input.snap.elapsedSeconds += 0.1;
    clock.localRobotClockSec += 0.05;
    input.snap.resetSequence = 1;
    joints.wheel_fr_joint = 0;
    expect(collectScopeSamples(input)[0].values.wheel_right_rad_s).toBeCloseTo(0);
  });

  it('takes signed MCU rotor values as-is and keeps the same side under shuffled wheel order', () => {
    const samples = collectHil('tunnel_sentry',
      hilTick(10_000, {
        flywheel_right: 999, wheel_rl: -43, wheel_rr: 54, wheel_fr: -17.5,
        wheel_fl: 14.25, feeder: 4.125, flywheel_left: -724.25,
      }),
      hilTick(20_000, { wheel_rl: 31, wheel_rr: -34, feeder: 0, flywheel_left: 0 }),
      hilTick(30_000, { wheel_rl: -8, flywheel_right: 573 }),
    );
    expect(samples.map(row => row.timestampS)).toEqual([0.01, 0.02, 0.03]);
    expect(samples[0].values).toMatchObject({
      wheel_left_rad_s: 14.25, wheel_right_rad_s: -17.5,
      wheel_left_torque_nm: 1.425, wheel_right_torque_nm: -1.75,
      feeder_rad_s: 4.125, friction_wheel_rad_s: -724.25,
    });
    expect(samples[1].values).toMatchObject({
      wheel_left_rad_s: 31, wheel_right_rad_s: -34,
      feeder_rad_s: 0, friction_wheel_rad_s: 0,
    });
    expect(samples[2].values.wheel_left_rad_s).toBe(-8);
    expect(samples[2].values.wheel_right_rad_s).not.toBe(-8);
    expect(samples[2].values.wheel_right_rad_s).not.toBe(573);
    const latch = new RefereePacketLatch();
    const waves = samples.map(s => latch.processSample(s.timestampS, s.values));
    expect(waves.map(s => s.values.wheel_left_rad_s)).toEqual([14.25, 31, -8]);
  });

  it('keeps MCU battery drop, bus power, charge and target distinct from referee fields', () => {
    const [sample] = collectHil('wheel_leg',
      {
        ...hilTick(10_000, { flywheel_left: 500, right_wheel: 8.15, left_wheel: -5.25 }),
        refereeFrames: [serialFrame(0x0202)],
      },
    );
    expect(sample.refereeCaptured).toBe(true);
    expect(sample.values).not.toHaveProperty('current_HP');
    expect(sample.values).not.toHaveProperty('SyncTimeStamp');
    expect(sample.values).not.toHaveProperty('hit_sequence');
    const enriched = deriveLiveRefereeValues({
      matchSnapshot: null, selectedRobotId: 3, perfStats: sources('wheel_leg').effectivePerf,
      mcuBoards: [], controlSource: 'mcu', timeSec: sample.timestampS, rawSample: sample.values,
    });
    for (const row of [sample.values, enriched]) {
      expect(row).toMatchObject({
        wheel_left_rad_s: -5.25, wheel_right_rad_s: 8.15,
        chassis_power: 16.5, buffer_energy: 42,
        battery_bus_voltage_v: 24.2, battery_bus_current_a: 2.1,
        battery_bus_power_w: 50.82, battery_voltage_drop_v: 1,
        cap_energy_pct: 60, cap_energy_j: 1200, cap_terminal_v: 18.6, cap_target_power_w: 44,
      });
      expect(row).not.toHaveProperty('cap_virtual_buffer_j');
    }
    const fields = ['chassis_wheels', 'gimbal_motors', 'launcher_motors'].flatMap(getSignalsForPacket);
    expect(fields.filter(s => s.zhLabel.endsWith('转速')).map(s => s.unit))
      .toEqual(['rad/s', 'rad/s', 'rad/s', 'rad/s']);
  });
});

it('transmits 0x0207 on the first launch at zero measured frequency and holds it between shots', () => {
  const input = sources('wheel_leg');
  const latch = new RefereePacketLatch();
  const sample = (shots: number, speed: number, rateHz: number) => {
    input.events = { shots, shotRateHz: rateHz };
    input.selfMatch.lastShotSpeedMps = speed;
    input.snap.elapsedSeconds += 0.04;
    const [raw] = collectScopeSamples(input);
    return latch.processSample(raw.timestampS, raw.values).values;
  };
  expect(sample(0, 0, 0)).toMatchObject({ initial_speed: 0, launching_frequency: 0 });
  expect(sample(1, 23.25, 0)).toMatchObject({ initial_speed: 23.25, launching_frequency: 0 });
  expect(sample(0, 20, 0)).toMatchObject({ initial_speed: 23.25, launching_frequency: 0 });
  expect(sample(1, 24.5, 12.2)).toMatchObject({ initial_speed: 24.5, launching_frequency: 12 });
});

it('does not infer hits or launches from penalties, lost HP, power cuts, heat locks or ammo debt', () => {
  const input = sources('wheel_leg');
  input.previous!.values = { current_HP: 200, projectile_allowance_17mm: 18 };
  Object.assign(input.selfMatch, { hp: 120, isHeatLocked: true, chassisCutSeconds: 3, ammoRemaining: -5 });
  Object.assign(input.snap, { redDartWindowSeconds: 0.2, redDartInfo: 0xff26, stage: 4 });
  Object.assign(input.session, {
    getArenaPropUiSnapshot: () => ({ station: [{ moving: true }] }),
    getLastArmorHits: () => [{ targetId: 3, surfaceKind: 'robot-armor', armorId: 1 }],
  });
  const [penalty] = collectScopeSamples(input);
  expect(penalty.values).not.toHaveProperty('hit_sequence');
  expect(penalty.values).not.toHaveProperty('HP_deduction_reason');
  expect(penalty.values).not.toHaveProperty('buffer_energy');
  expect(penalty.values).toMatchObject({
    launching_frequency: 0, projectile_allowance_17mm: 0,
    dart_remaining_time: 1, dart_info: 0x126, last_target: 6, selected_target: 4,
  });
  input.events = { shots: 0, hit: { sequence: 2, armorId: 2, xMm: 99, yMm: 23 } };
  input.previous = penalty;
  input.snap.elapsedSeconds += 0.1;
  const [invulnerable] = collectScopeSamples(input);
  expect(invulnerable.values).toMatchObject({
    current_HP: 120, HP_deduction_reason: 0, armor_id: 2, hit_sequence: 2,
    hit_position_x: 99, hit_position_y: 23,
  });
});
