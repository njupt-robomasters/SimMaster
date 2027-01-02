import type {
  MatchRobotSnapshot, McuHilPosePayload, McuScopeSample, OscilloscopeSample,
  RenderFrameState, SimPerformanceStats, Vec3Tuple,
} from '@/contracts';
import type { RobotManifestRegistry } from '@/sim';
import type { RobotLocalMetadata, RobotManifest } from '@/sim/types';
import { applyRefereeFrames } from './ScopeRefereeFrames';
import type { DirectScopeSample } from './DirectScopeEvents';
import { dartFields } from '@/sim/diagnostics/ScopeRefereeFields';
import { hasHeavyLauncher } from '@/sim/launcherSettings';
import type { SimMasterRuntime } from '../SimMasterRuntime';

type Tick = McuScopeSample & Pick<McuHilPosePayload, 'boards' | 'cpuLoadPct'> & { refereeValues: Record<string, number> };
const LEFT = /(?:^|_)(?:left|l|fl|rl)(?:_|$)/i;
const RIGHT = /(?:^|_)(?:right|r|fr|rr)(?:_|$)/i;

// The direct worker publishes unwrapped joint angles, including each omni wheel's sign.
// Keep the previous observation outside the signal map so it never becomes a channel.
interface ScopeSample extends OscilloscopeSample {
  wheels?: { source: string; timeS: number; left?: number; right?: number };
}

function angularSpeed(
  previous: ScopeSample['wheels'], current: ScopeSample['wheels'], side: 'left' | 'right', estimate: number,
) {
  if (!current || !previous || previous.source !== current.source || current.timeS <= previous.timeS) return estimate;
  const before = previous[side];
  const after = current[side];
  if (before === undefined || after === undefined) return estimate;
  return (after - before) / (current.timeS - previous.timeS);
}

/** The two side channels follow wheelJoints order, independent of the CAN packet order. */
function wheelMotor(motors: Tick['motors'], joints: readonly string[], side: RegExp) {
  for (const joint of joints) {
    if (!side.test(joint)) continue;
    const name = joint.replace(/_joint$/i, '');
    const motor = motors.find(m => m.name === name || m.name === joint);
    if (motor) return motor;
  }
  // Custom packs can use actuator names different from their joint names.
  return motors.find(m => /(?:^|_)wheel(?:_|$)/i.test(m.name) && side.test(m.name));
}

/** Keep the worker's time grid when several WS batches arrive in one paint. */
export class McuScopeBuffer {
  private pending: Tick[] = [];
  private lastUs = 0;
  private round: number | undefined;
  private fields: Record<string, number> = {};
  private source = '';

  clear(): void {
    this.pending.length = 0;
    this.lastUs = 0;
    this.fields = {};
    this.round = undefined;
    this.source = '';
  }

  push(pose: McuHilPosePayload): void {
    const source = [pose.backend, pose.arenaId, pose.profileId, pose.robotId].join('|');
    if (source !== this.source || pose.mcuTimeUs < this.lastUs) this.clear();
    this.source = source;
    for (const sample of pose.scopeSamples ?? []) {
      if (sample.mcuTimeUs <= this.lastUs || sample.mcuTimeUs % 10000 !== 0) continue;
      if (sample.refereeResetSequence !== this.round) {
        this.pending.length = 0;
        this.fields = {};
        this.round = sample.refereeResetSequence;
      }
      this.fields = applyRefereeFrames(this.fields, sample.refereeFrames ?? []);
      this.pending.push({ ...sample, boards: pose.boards, cpuLoadPct: pose.cpuLoadPct, refereeValues: this.fields });
      this.lastUs = sample.mcuTimeUs;
    }
    if (this.pending.length > 200) this.pending.splice(0, this.pending.length - 200);
  }

  drain(): Tick[] {
    const batch = this.pending;
    this.pending = [];
    return batch;
  }
}

/** Hardware samples already contain the packets that reached this robot. Missing frames stay absent. */
function capturedSample(
  tick: Tick, manifest: RobotManifest, timeScale: number, launcher?: RobotLocalMetadata['launcher'],
): OscilloscopeSample {
  const { motors, energy, battery, capacitor, linearVelocity, boards } = tick;
  const { kinematics } = manifest;
  const left = wheelMotor(motors, kinematics.wheelJoints, LEFT);
  const right = wheelMotor(motors, kinematics.wheelJoints, RIGHT);
  const feeder = motors.find(m => launcher ? m.name === launcher.feeder : /feed|loader|dial|trigger/i.test(m.name));
  const friction = launcher
    ? motors.find(m => m.name === launcher.left) ?? motors.find(m => m.name === launcher.right)
    : motors.find(m => /fric|flywheel|shoot/i.test(m.name));
  const speed = Math.hypot(linearVelocity.x, linearVelocity.y);
  const charge = capacitor.capacityJ > 0 ? 100 * capacitor.energyJ / capacitor.capacityJ : 0;
  return {
    timestampS: tick.mcuTimeUs / 1e6,
    refereeCaptured: true,
    values: {
      ...tick.refereeValues,
      'power.chassis_w': energy.powerW,
      'power.supercap_pct': charge,
      'motor.gimbal_yaw': tick.gimbalYawRad * 180 / Math.PI,
      'sim.local_scale': timeScale * 100,
      'chassis.speed_mps': speed,
      chassis_power: energy.powerW,
      chassis_speed_mps: speed,
      ...(left && { wheel_left_rad_s: left.speedRadS, wheel_left_torque_nm: left.torqueNm }),
      ...(right && { wheel_right_rad_s: right.speedRadS, wheel_right_torque_nm: right.torqueNm }),
      gimbal_yaw_rad: tick.gimbalYawRad,
      gimbal_pitch_rad: tick.gimbalPitchRad,
      ...(feeder && { feeder_rad_s: feeder.speedRadS }),
      ...(friction && { friction_wheel_rad_s: friction.speedRadS }),
      battery_bus_voltage_v: battery.voltageV,
      battery_bus_current_a: battery.currentA,
      battery_bus_power_w: battery.powerW,
      battery_voltage_drop_v: battery.dropV,
      cap_energy_pct: charge,
      cap_energy_j: capacitor.energyJ,
      cap_terminal_v: capacitor.terminalV,
      cap_target_power_w: capacitor.targetPowerW,
      ...(boards[0] && { 'mcu.can_tx_hz': boards[0].canTxRateHz, 'mcu.can_rx_hz': boards[0].canRxRateHz }),
      'mcu.cpu_load_pct': tick.cpuLoadPct,
    },
  };
}

interface ScopeSources {
  pending: readonly (Tick | null)[];
  local?: RobotLocalMetadata;
  session: SimMasterRuntime['session'];
  manifestRegistry: RobotManifestRegistry;
  selfMatch: MatchRobotSnapshot;
  selfYawRad: number;
  frame: RenderFrameState;
  snap: ReturnType<SimMasterRuntime['session']['getLatestMatchSnapshot']>;
  effectivePerf: SimPerformanceStats;
  nowMs: number;
  previous?: ScopeSample;
  events?: DirectScopeSample;
}

export function collectScopeSamples(sources: ScopeSources): OscilloscopeSample[] {
  const { pending, session, manifestRegistry, selfMatch, selfYawRad, frame, snap, effectivePerf, nowMs, previous } = sources;
  const samples: ScopeSample[] = [];
  const manifest = session.getRobotManifest?.(selfMatch.profileId) ?? manifestRegistry.getSync(selfMatch.profileId);
  const { launcher } = manifest;
  const wheelJoints = manifest.kinematics.wheelJoints;
  const wheelRadiusM = Math.max(0.03, manifest.standingPose.wheelRadiusM);
  for (const activeHilPose of pending) {
    if (activeHilPose) {
      if (activeHilPose.refereeResetSequence === undefined || activeHilPose.refereeResetSequence === snap.resetSequence) {
        samples.push(capturedSample(activeHilPose, manifest, effectivePerf.localRobotTimeScale, sources.local?.launcher));
      }
      continue;
    }
    const sampleT = snap.elapsedSeconds || nowMs / 1000;
    const last = samples.at(-1) ?? previous;
    const prevSample = last && last.timestampS < sampleT ? last : undefined;
    const selfFrame = frame.robots.find((r) => r.robotId === selfMatch.robotId);
    const physics = session.getPhysicsBridge?.();
    const selfPhys = physics?.getRobotState?.(selfMatch.robotId) ?? null;
    const localEnergy =
      physics?.getLocalEnergyTelemetry?.(selfMatch.robotId) ??
      (snap.localChassisEnergy?.robotId === selfMatch.robotId ? snap.localChassisEnergy : null);

    const pos = selfPhys?.position ?? selfFrame?.position;
    const linVel = selfPhys?.linearVelocity;
    const angVel = selfPhys?.angularVelocity;
    const chassisSpeedMps = linVel ? Math.hypot(linVel.x, linVel.y) : 0;
    const baseYawRad = selfYawRad;
    const gimbalYawRad =
      selfFrame?.gimbalYawRad ??
      selfPhys?.gimbalWorldYawRad ??
      baseYawRad;
    const gimbalPitchRad =
      selfFrame?.gimbalPitchRad ??
      selfPhys?.gimbalPitchRad ??
      0;
    // Exact native RefereeLink.Downlink.cs 0x0203 / 0x020B coordinate & heading mapping:
    // glTF XZ = (posMj.x, -posMj.y); refX = width/2 - posMj.x; refY = depth/2 - posMj.y;
    // angle = (270 - gimbalYawDeg) mod 360.
    const refArenaWidth =
      snap.arenaId === 'rmuc2027_7v7'
        ? 28
        : snap.arenaId === 'rmul2027_3v3'
          ? 12
          : snap.arenaId === 'rmul2027_1v1'
            ? 5
            : 32;
    const refArenaDepth =
      snap.arenaId === 'rmuc2027_7v7'
        ? 15
        : snap.arenaId === 'rmul2027_3v3'
          ? 8
          : snap.arenaId === 'rmul2027_1v1'
            ? 5
            : 32;
    const toRefPos = (p: Vec3Tuple | undefined) =>
      p ? { x: refArenaWidth * 0.5 - p.x, y: refArenaDepth * 0.5 - p.y } : { x: 0, y: 0 };
    const selfRefPos = toRefPos(pos);
    const headingDeg = ((((270 - (gimbalYawRad * 180) / Math.PI) % 360) + 360) % 360);

    const chassisPowerW = localEnergy?.powerW ?? selfMatch.chassisPowerWatts;
    const capCapacityJ = localEnergy?.capacityJ ?? 2000;
    const capEnergyJ = localEnergy?.capacitorJ ?? Math.max(0, Math.min(1, selfMatch.superCapEnergyRatio)) * capCapacityJ;
    const capRatio = capCapacityJ > 0 ? Math.max(0, Math.min(1, capEnergyJ / capCapacityJ)) : 0;
    const capTerminalV = 23.85 * Math.sqrt(capRatio);
    const capTargetPowerW = localEnergy?.limitW ?? selfMatch.chassisPowerLimitWatts;
    const busVoltageV = 24.0 - Math.min(2.4, chassisPowerW * 0.0085);
    const busCurrentA = busVoltageV > 0.1 ? chassisPowerW / busVoltageV : 0;

    const forwardMps = linVel ? linVel.x * Math.cos(baseYawRad) + linVel.y * Math.sin(baseYawRad) : 0;
    const yawRateRadS = angVel?.z ?? 0;
    const wheels = selfPhys && physics?.isWasmReady?.() ? {
      source: [snap.arenaId, snap.resetSequence, selfMatch.robotId, selfMatch.profileId].join('|'),
      timeS: session.getClockIsolator().localRobotClockSec,
      left: selfPhys.joints[wheelJoints.find(j => LEFT.test(j)) ?? ''],
      right: selfPhys.joints[wheelJoints.find(j => RIGHT.test(j)) ?? ''],
    } : undefined;
    const wLeftRadS = angularSpeed(prevSample?.wheels, wheels, 'left', (forwardMps - yawRateRadS * 0.22) / wheelRadiusM);
    const wRightRadS = angularSpeed(prevSample?.wheels, wheels, 'right', (forwardMps + yawRateRadS * 0.22) / wheelRadiusM);
    const wheelLeftTorqueNm = Math.abs(wLeftRadS) > 0.25
      ? Math.max(-12, Math.min(12, (chassisPowerW * 0.5) / wLeftRadS))
      : 0;
    const wheelRightTorqueNm = Math.abs(wRightRadS) > 0.25
      ? Math.max(-12, Math.min(12, (chassisPowerW * 0.5) / wRightRadS))
      : 0;

    const isHeavy = hasHeavyLauncher(selfMatch);
    const dtSec = prevSample ? Math.max(0.01, sampleT - prevSample.timestampS) : 0.05;
    const shotsInStep = sources.events?.shots ?? 0;
    const feederRateHz = Math.min(30, shotsInStep / dtSec);
    const resolvedInitialSpeed = selfMatch.lastShotSpeedMps ?? snap.muzzleSpeedMps;
    // Direct control uses the body's transmission ratio (8 pockets and 30 mm rollers if unspecified).
    const feederRadS = (feederRateHz * 2 * Math.PI) / (launcher?.shotsPerRev ?? 8);
    const shooterRailOn =
      selfMatch.shooterPowerOn ??
      (snap.stage !== 5 &&
        selfMatch.isOnline &&
        selfMatch.isAlive &&
        !selfMatch.isRedCardEjected &&
        !selfMatch.isHeatLocked &&
        selfMatch.fireLockRemainingSeconds <= 0 &&
        selfMatch.weaknessRemainingSeconds <= 0);
    const frictionWheelRadS = shooterRailOn ? snap.muzzleSpeedMps / (launcher?.wheelRadiusM ?? 0.03) : 0;

    const hit = sources.events?.hit;
    const stage = snap.stage === 6 ? snap.pausedFromStage ?? 4 : snap.stage;
    const dart = dartFields(stage === 5 ? 0 : snap[`${selfMatch.team}DartWindowSeconds`] ?? 0, snap[`${selfMatch.team}DartInfo`] ?? 0);
    const ammo = Math.max(0, selfMatch.ammoRemaining);

    const allyPosBySlot = (slot: number) => toRefPos(frame.robots.find(
      r => r.isAlive && r.team === selfMatch.team && r.robotId % 100 === slot,
    )?.position);
    let allies;
    if (selfMatch.robotId % 100 === 7) {
      const hero = allyPosBySlot(1);
      const third = allyPosBySlot(3);
      const fourth = allyPosBySlot(4);
      allies = {
        heavyengineer_x: hero.x, heavyengineer_y: hero.y,
        standard_3_x: third.x, standard_3_y: third.y,
        standard_4_x: fourth.x, standard_4_y: fourth.y,
      };
    }

    samples.push({
      timestampS: sampleT,
      wheels,
      values: {
        'power.chassis_w': chassisPowerW,
        'power.supercap_pct': capRatio * 100,
        'referee.heat': selfMatch.currentHeat,
        'referee.hp': selfMatch.hp,
        'motor.gimbal_yaw': gimbalYawRad * (180 / Math.PI),
        'sim.local_scale': effectivePerf.localRobotTimeScale * 100,
        'robot_pos.x': selfRefPos.x,
        'robot_pos.y': selfRefPos.y,
        'chassis.speed_mps': chassisSpeedMps,
        stage_remain_time: snap.phaseRemainingSeconds,
        current_HP: selfMatch.hp,
        chassis_power: chassisPowerW,
        ...(localEnergy && { buffer_energy: localEnergy.bufferJ }),
        shooter_17mm_barrel_heat: isHeavy ? 0 : selfMatch.currentHeat,
        shooter_42mm_barrel_heat: isHeavy ? selfMatch.currentHeat : 0,
        projectile_allowance_17mm: isHeavy ? 0 : ammo,
        projectile_allowance_42mm: isHeavy ? ammo : 0,
        x: selfRefPos.x,
        y: selfRefPos.y,
        angle: headingDeg,
        ...(hit && {
          armor_id: hit.armorId,
          HP_deduction_reason: 0,
          hit_sequence: hit.sequence,
          hit_position_x: hit.xMm,
          hit_position_y: hit.yMm,
        }),
        ...dart,
        SyncTimeStamp: Date.now() * 1000,
        'referee.shots': shotsInStep,
        launching_frequency: Math.round(sources.events?.shotRateHz ?? 0),
        initial_speed: resolvedInitialSpeed,
        ...allies,
        chassis_speed_mps: chassisSpeedMps,
        wheel_left_rad_s: wLeftRadS,
        wheel_right_rad_s: wRightRadS,
        wheel_left_torque_nm: wheelLeftTorqueNm,
        wheel_right_torque_nm: wheelRightTorqueNm,
        gimbal_yaw_rad: gimbalYawRad,
        gimbal_pitch_rad: gimbalPitchRad,
        feeder_rad_s: feederRadS,
        friction_wheel_rad_s: frictionWheelRadS,
        battery_bus_voltage_v: busVoltageV,
        battery_bus_current_a: busCurrentA,
        battery_bus_power_w: chassisPowerW,
        battery_voltage_drop_v: Math.max(0, 24.0 - busVoltageV),
        cap_energy_pct: capRatio * 100,
        cap_energy_j: capEnergyJ,
        cap_terminal_v: capTerminalV,
        cap_target_power_w: capTargetPowerW,
      },
    });
  }
  return samples;
}
