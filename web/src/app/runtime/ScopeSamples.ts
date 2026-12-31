import type {
  MatchRobotSnapshot, McuHilPosePayload, McuScopeSample, OscilloscopeSample,
  RenderFrameState, SimPerformanceStats, Vec3Tuple,
} from '@/contracts';
import { yawFromQuat as yawFromQuatZUp, type RobotManifestRegistry } from '@/sim';
import { hasHeavyLauncher } from '@/sim/launcherSettings';
import type { SimMasterRuntime } from '../SimMasterRuntime';

type Tick = McuScopeSample & Pick<McuHilPosePayload, 'boards' | 'cpuLoadPct'> & { shotDelta: number };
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
  private shots: number | null = null;
  private source = '';

  clear(): void {
    this.pending.length = 0;
    this.lastUs = 0;
    this.shots = null;
    this.source = '';
  }

  push(pose: McuHilPosePayload): void {
    const source = [pose.backend, pose.arenaId, pose.profileId, pose.robotId].join('|');
    if (source !== this.source || pose.mcuTimeUs < this.lastUs) this.clear();
    this.source = source;
    for (const sample of pose.scopeSamples ?? []) {
      if (sample.mcuTimeUs <= this.lastUs || sample.mcuTimeUs % 10000 !== 0) continue;
      const shotDelta = Math.max(0, sample.shotCount - (this.shots ?? sample.shotCount));
      this.pending.push({ ...sample, boards: pose.boards, cpuLoadPct: pose.cpuLoadPct, shotDelta });
      this.shots = sample.shotCount;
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

interface ScopeSources {
  pending: readonly (Tick | null)[];
  session: SimMasterRuntime['session'];
  manifestRegistry: RobotManifestRegistry;
  selfMatch: MatchRobotSnapshot;
  selfYawRad: number;
  frame: RenderFrameState;
  snap: ReturnType<SimMasterRuntime['session']['getLatestMatchSnapshot']>;
  effectivePerf: SimPerformanceStats;
  nowMs: number;
  previous?: ScopeSample;
}

export function collectScopeSamples(sources: ScopeSources): OscilloscopeSample[] {
  const { pending, session, manifestRegistry, selfMatch, selfYawRad, frame, snap, effectivePerf, nowMs, previous } = sources;
  const samples: ScopeSample[] = [];
  const manifest = session.getRobotManifest?.(selfMatch.profileId) ?? manifestRegistry.getSync(selfMatch.profileId);
  const { launcher } = manifest as typeof manifest & {
    launcher?: { left: string; right: string; feeder: string; shotsPerRev: number; wheelRadiusM: number };
  };
  const wheelJoints = manifest.kinematics.wheelJoints;
  const wheelRadiusM = Math.max(0.03, manifest.standingPose.wheelRadiusM);
  for (const activeHilPose of pending) {
    const sampleT = activeHilPose ? activeHilPose.mcuTimeUs / 1e6 : snap.elapsedSeconds || nowMs / 1000;
    const last = samples.at(-1) ?? previous;
    const prevSample = last && last.timestampS < sampleT ? last : undefined;
    const prevVals = prevSample?.values;
    const selfFrame = frame.robots.find((r) => r.robotId === selfMatch.robotId);
    const physics = session.getPhysicsBridge?.();
    const selfPhys = physics?.getRobotState?.(selfMatch.robotId) ?? null;
    const localEnergy =
      physics?.getLocalEnergyTelemetry?.(selfMatch.robotId) ??
      (snap.localChassisEnergy?.robotId === selfMatch.robotId ? snap.localChassisEnergy : null);

    const pos = activeHilPose?.position ?? selfPhys?.position ?? selfFrame?.position;
    const linVel = activeHilPose?.linearVelocity ?? selfPhys?.linearVelocity;
    const angVel = activeHilPose?.angularVelocity ?? selfPhys?.angularVelocity;
    const chassisSpeedMps = linVel ? Math.hypot(linVel.x, linVel.y) : 0;
    const baseYawRad = activeHilPose?.orientation
      ? yawFromQuatZUp(activeHilPose.orientation)
      : selfYawRad;
    const gimbalYawRad =
      activeHilPose?.gimbalYawRad ??
      selfFrame?.gimbalYawRad ??
      selfPhys?.gimbalWorldYawRad ??
      baseYawRad;
    const gimbalPitchRad =
      activeHilPose?.gimbalPitchRad ??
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

    const hilEnergy = activeHilPose?.energy ?? null;
    const hilBattery = activeHilPose?.battery ?? null;
    const hilCap = activeHilPose?.capacitor ?? null;
    const chassisPowerW = hilEnergy?.powerW ?? localEnergy?.powerW ?? selfMatch.chassisPowerWatts;
    const capCapacityJ = hilCap?.capacityJ ?? hilEnergy?.capacityJ ?? localEnergy?.capacityJ ?? 2000;
    const capEnergyJ =
      hilCap?.energyJ ??
      hilEnergy?.capacitorJ ??
      localEnergy?.capacitorJ ??
      Math.max(0, Math.min(1, selfMatch.superCapEnergyRatio)) * capCapacityJ;
    const capRatio = capCapacityJ > 0 ? Math.max(0, Math.min(1, capEnergyJ / capCapacityJ)) : 0;
    const bufferEnergyJ = hilEnergy?.bufferJ ?? localEnergy?.bufferJ ?? capRatio * 60;
    const capTerminalV = hilCap?.terminalV ?? 23.85 * Math.sqrt(capRatio);
    const capTargetPowerW = hilCap?.targetPowerW ?? hilEnergy?.limitW ?? localEnergy?.limitW ?? selfMatch.chassisPowerLimitWatts;
    const busVoltageV = hilBattery?.voltageV ?? 24.0 - Math.min(2.4, chassisPowerW * 0.0085);
    const busCurrentA = hilBattery?.currentA ?? (busVoltageV > 0.1 ? chassisPowerW / busVoltageV : 0);
    const busPowerW = hilBattery?.powerW ?? chassisPowerW;
    const busDropV = hilBattery?.dropV ?? Math.max(0, 24.0 - busVoltageV);

    const motors = activeHilPose?.motors;
    const mLeft = motors && wheelMotor(motors, wheelJoints, LEFT);
    const mRight = motors && wheelMotor(motors, wheelJoints, RIGHT);
    const mFeeder = motors?.find(m => launcher ? m.name === launcher.feeder : /feed|loader|dial|trigger/i.test(m.name));
    const mFriction = launcher
      ? motors?.find(m => m.name === launcher.left) ?? motors?.find(m => m.name === launcher.right)
      : motors?.find(m => /fric|flywheel|shoot/i.test(m.name));

    const forwardMps = linVel ? linVel.x * Math.cos(baseYawRad) + linVel.y * Math.sin(baseYawRad) : 0;
    const yawRateRadS = angVel?.z ?? 0;
    const wheels = !activeHilPose && selfPhys && physics?.isWasmReady?.() ? {
      source: [snap.arenaId, snap.resetSequence, selfMatch.robotId, selfMatch.profileId].join('|'),
      timeS: session.getClockIsolator().localRobotClockSec,
      left: selfPhys.joints[wheelJoints.find(j => LEFT.test(j)) ?? ''],
      right: selfPhys.joints[wheelJoints.find(j => RIGHT.test(j)) ?? ''],
    } : undefined;
    const wLeftRadS = mLeft?.speedRadS ??
      angularSpeed(prevSample?.wheels, wheels, 'left', (forwardMps - yawRateRadS * 0.22) / wheelRadiusM);
    const wRightRadS = mRight?.speedRadS ??
      angularSpeed(prevSample?.wheels, wheels, 'right', (forwardMps + yawRateRadS * 0.22) / wheelRadiusM);
    const wheelLeftTorqueNm = mLeft
      ? mLeft.torqueNm
      : Math.abs(wLeftRadS) > 0.25
        ? Math.max(-12, Math.min(12, (chassisPowerW * 0.5) / wLeftRadS))
        : 0;
    const wheelRightTorqueNm = mRight
      ? mRight.torqueNm
      : Math.abs(wRightRadS) > 0.25
        ? Math.max(-12, Math.min(12, (chassisPowerW * 0.5) / wRightRadS))
        : 0;

    const isHeavy = hasHeavyLauncher(selfMatch);
    const prevAmmo = isHeavy
      ? prevVals?.projectile_allowance_42mm
      : prevVals?.projectile_allowance_17mm;
    const dtSec = prevSample ? Math.max(0.01, sampleT - prevSample.timestampS) : 0.05;
    const shotsInStep =
      activeHilPose
        ? activeHilPose.shotDelta
        : prevAmmo !== undefined && selfMatch.ammoRemaining < prevAmmo
          ? prevAmmo - selfMatch.ammoRemaining
          : 0;
    const shotRateHz =
      typeof activeHilPose?.launcherRateHz === 'number' && Number.isFinite(activeHilPose.launcherRateHz) && activeHilPose.launcherRateHz > 0
        ? activeHilPose.launcherRateHz
        : Math.min(30, shotsInStep / dtSec);
    const resolvedInitialSpeed =
      typeof activeHilPose?.lastShotSpeedMps === 'number' && Number.isFinite(activeHilPose.lastShotSpeedMps) && activeHilPose.lastShotSpeedMps > 0
        ? activeHilPose.lastShotSpeedMps
        : typeof selfMatch.lastShotSpeedMps === 'number' && Number.isFinite(selfMatch.lastShotSpeedMps)
          ? selfMatch.lastShotSpeedMps
          : snap.muzzleSpeedMps;
    // Direct control uses a kinematic equivalent (8 pockets and 30 mm rollers without an ECU).
    const feederRadS = mFeeder?.speedRadS ?? (shotRateHz * 2 * Math.PI) / (launcher?.shotsPerRev ?? 8);
    const shooterRailOn =
      selfMatch.shooterPowerOn ??
      (snap.stage !== 5 &&
        selfMatch.isOnline &&
        selfMatch.isAlive &&
        !selfMatch.isRedCardEjected &&
        !selfMatch.isHeatLocked &&
        selfMatch.fireLockRemainingSeconds <= 0 &&
        selfMatch.weaknessRemainingSeconds <= 0);
    const frictionWheelRadS = mFriction?.speedRadS ??
      (shooterRailOn ? snap.muzzleSpeedMps / (launcher?.wheelRadiusM ?? 0.03) : 0);

    const armorHits = activeHilPose === pending.at(-1) ? session.getLastArmorHits?.() ?? [] : [];
    let latestSelfHit = undefined;
    for (let i = armorHits.length - 1; i >= 0; i -= 1) {
      const hit = armorHits[i];
      if (hit.targetId === selfMatch.robotId && hit.surfaceKind === 'robot-armor') {
        latestSelfHit = hit;
        break;
      }
    }
    const prevHp = prevVals?.current_HP ?? prevVals?.['referee.hp'];
    let armorId = prevVals?.armor_id ?? 0;
    let hpDeductReason = prevVals?.HP_deduction_reason ?? 0;
    let hitSeq = prevVals?.hit_sequence ?? 0;
    let hitPosX = prevVals?.hit_position_x ?? 0;
    let hitPosY = prevVals?.hit_position_y ?? 0;
    if (latestSelfHit) {
      armorId = latestSelfHit.armorId;
      hpDeductReason = 0;
      hitSeq += 1;
      hitPosX = Math.round(latestSelfHit.hitPosXMm);
      hitPosY = Math.round(latestSelfHit.hitPosYMm);
    } else if (prevHp !== undefined && selfMatch.hp < prevHp) {
      hpDeductReason = selfMatch.isHeatLocked ? 2 : selfMatch.chassisCutSeconds > 0 ? 4 : 0;
      hitSeq += 1;
    }

    const teamStats = session.getRefereeEngine?.()?.getTeamInternalStats?.(selfMatch.team);
    const propSnap = session.getArenaPropUiSnapshot?.();
    const dartRemainingTime =
      typeof teamStats?.dartWindowSeconds === 'number' && Number.isFinite(teamStats.dartWindowSeconds)
        ? Math.max(0, Math.round(teamStats.dartWindowSeconds))
        : 0;
    const teamStation = propSnap?.station[selfMatch.team === 'blue' ? 1 : 0];
    const stationDoor = teamStation?.door ?? 0;
    const stationMoving = Boolean(teamStation?.moving);
    const dartInfoBits = (stationMoving ? 2 : stationDoor >= 0.95 ? 0 : 1) << 9;

    const allyPosBySlot = (slot: number) =>
      frame.robots.find((r) => r.team === selfMatch.team && r.robotId % 100 === slot)?.position;
    const ally1Pos = allyPosBySlot(1);
    const ally3Pos = allyPosBySlot(3);
    const ally4Pos = allyPosBySlot(4);

    const ally1Ref = toRefPos(ally1Pos);
    const ally3Ref = toRefPos(ally3Pos);
    const ally4Ref = toRefPos(ally4Pos);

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
        buffer_energy: bufferEnergyJ,
        chassis_voltage: Math.round(busVoltageV * 1000),
        chassis_current: Math.round(busCurrentA * 1000),
        shooter_17mm_barrel_heat: isHeavy ? 0 : selfMatch.currentHeat,
        shooter_42mm_barrel_heat: isHeavy ? selfMatch.currentHeat : 0,
        projectile_allowance_17mm: isHeavy ? 0 : selfMatch.ammoRemaining,
        projectile_allowance_42mm: isHeavy ? selfMatch.ammoRemaining : 0,
        x: selfRefPos.x,
        y: selfRefPos.y,
        angle: headingDeg,
        armor_id: armorId,
        HP_deduction_reason: hpDeductReason,
        hit_sequence: hitSeq,
        hit_position_x: hitPosX,
        hit_position_y: hitPosY,
        dart_remaining_time: dartRemainingTime,
        dart_info: dartInfoBits,
        launching_frequency: Math.round(shotRateHz),
        initial_speed: resolvedInitialSpeed,
        heavyengineer_x: ally1Ref.x,
        heavyengineer_y: ally1Ref.y,
        standard_3_x: ally3Ref.x,
        standard_3_y: ally3Ref.y,
        standard_4_x: ally4Ref.x,
        standard_4_y: ally4Ref.y,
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
        battery_bus_power_w: busPowerW,
        battery_voltage_drop_v: busDropV,
        cap_energy_pct: capRatio * 100,
        cap_energy_j: capEnergyJ,
        cap_terminal_v: capTerminalV,
        cap_target_power_w: capTargetPowerW,
        ...(activeHilPose
          ? {
              SyncTimeStamp: activeHilPose.mcuTimeUs / 1000,
              'mcu.can_tx_hz': activeHilPose.boards?.[0]?.canTxRateHz ?? 0,
              'mcu.can_rx_hz': activeHilPose.boards?.[0]?.canRxRateHz ?? 0,
              'mcu.cpu_load_pct': activeHilPose.cpuLoadPct,
            }
          : {}),
      },
    });
  }
  return samples;
}
