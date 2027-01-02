import { dartFields, fieldEvents, sentryFields } from '@/app/runtime/ScopeRefereeFields';
import { hasHeavyLauncher, launcherSpeedLimitMps } from '@/sim/launcherSettings';
import {
  resolveRobotPowerRails,
  type ControlSource,
  type MatchRobotSnapshot,
  type MatchSnapshot,
  type McuBoardTelemetry,
  type SimPerformanceStats,
} from '@/contracts';

export interface LiveTelemetry {
  matchSnapshot: MatchSnapshot | null;
  selectedRobotId: number;
  perfStats: SimPerformanceStats;
  mcuBoards: readonly McuBoardTelemetry[];
  controlSource: ControlSource;
}

function finiteRaw(
  rawSample: Record<string, number> | undefined,
  ...keys: string[]
): number | undefined {
  if (!rawSample) return undefined;
  for (const key of keys) {
    const v = rawSample[key];
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return undefined;
}

interface SnapshotLocalChassisEnergy {
  robotId: number;
  powerW: number;
  bufferJ: number;
  capacitorJ: number;
  capacityJ: number;
  capacitorRatio: number;
  limitW: number;
}

function readBuffs(robot: MatchRobotSnapshot | undefined) {
  // RefereeBuffKind: 0=Defense (0..1), 1=Healing (HP/s), 2=CoolingMultiplier, 3=CoolingBonus, 4=Attack (mult), 5=Vulnerability (0..1).
  let buffDefense = 0;
  let buffHealingHpPerSec = 0;
  let buffVulnerability = 0;
  let buffAttackMult = 1;
  for (const b of robot?.buffs ?? []) {
    if (!Number.isFinite(b.value)) continue;
    switch (b.kind) {
      case 0: buffDefense = Math.max(buffDefense, b.value); break;
      case 1: buffHealingHpPerSec = Math.max(buffHealingHpPerSec, b.value); break;
      case 4: buffAttackMult = Math.max(buffAttackMult, b.value); break;
      case 5: buffVulnerability = Math.max(buffVulnerability, b.value); break;
    }
  }
  const baseCooling = robot?.baseCoolingRate ?? robot?.coolingRate ?? 0;
  const effectiveCooling = robot?.coolingRate ?? baseCooling;
  const recoveryBuffPct = Math.round((buffHealingHpPerSec / Math.max(1, robot?.maxHp ?? 200)) * 100);
  const coolingBuffDelta = Math.max(0, Math.round(effectiveCooling - baseCooling));
  const defenceBuffPct = Math.round(buffDefense * 100);
  const vulnerabilityBuffPct = Math.round(buffVulnerability * 100);
  const attackBuffPct = Math.max(0, Math.round((buffAttackMult - 1) * 100));
  return { baseCooling, recoveryBuffPct, coolingBuffDelta, defenceBuffPct, vulnerabilityBuffPct, attackBuffPct };
}

/** Project direct-control telemetry. Complete HIL frames bypass this projection. */
export function deriveLiveRefereeValues(params: LiveTelemetry & {
  timeSec: number;
  rawSample?: Record<string, number>;
}): Record<string, number> {
  const { matchSnapshot, selectedRobotId, rawSample } = params;
  const robots = matchSnapshot?.robots;
  let robot: MatchRobotSnapshot | undefined;
  let ally1: MatchRobotSnapshot | undefined;
  let ally3: MatchRobotSnapshot | undefined;
  let ally4: MatchRobotSnapshot | undefined;
  let ally7: MatchRobotSnapshot | undefined;
  const defaultTeam: 'red' | 'blue' = selectedRobotId >= 100 ? 'blue' : 'red';
  if (robots) {
    for (let i = 0; i < robots.length; i += 1) {
      const r = robots[i];
      if (r.robotId === selectedRobotId) {
        robot = r;
        break;
      }
    }
  }
  const effectiveId = robot?.robotId ?? selectedRobotId;
  const allyTeam: 'red' | 'blue' = robot?.team ?? defaultTeam;
  if (robots) {
    for (let i = 0; i < robots.length; i += 1) {
      const r = robots[i];
      if (r.team !== allyTeam) continue;
      const slot = r.robotId % 100;
      if (slot === 1) ally1 = r;
      else if (slot === 3) ally3 = r;
      else if (slot === 4) ally4 = r;
      else if (slot === 7) ally7 = r;
    }
  }
  const launcher = robot ?? { robotId: effectiveId };
  const isHeavy = hasHeavyLauncher(launcher);
  const speedLimit = launcherSpeedLimitMps(launcher);

  const snapEnergy = (
    matchSnapshot as (MatchSnapshot & { localChassisEnergy?: SnapshotLocalChassisEnergy }) | null
  )?.localChassisEnergy;
  const localEnergy = snapEnergy && snapEnergy.robotId === effectiveId ? snapEnergy : undefined;

  const hp = finiteRaw(rawSample, 'current_HP', 'referee.hp') ?? robot?.hp ?? 0;
  const chassisPower =
    finiteRaw(rawSample, 'chassis_power', 'power.chassis_w') ??
    localEnergy?.powerW ??
    robot?.chassisPowerWatts ??
    0;
  const powerLimit =
    finiteRaw(rawSample, 'chassis_power_limit') ??
    localEnergy?.limitW ??
    robot?.chassisPowerLimitWatts ??
    60;
  const capRatio =
    localEnergy !== undefined
      ? Math.max(0, Math.min(1, localEnergy.capacitorRatio))
      : robot !== undefined
        ? Math.max(0, Math.min(1, robot.superCapEnergyRatio))
        : rawSample?.['power.supercap_pct'] !== undefined
          ? Math.max(0, Math.min(1, rawSample['power.supercap_pct'] / 100))
          : 1;
  const bufferEnergy = finiteRaw(rawSample, 'buffer_energy') ?? localEnergy?.bufferJ;
  const capCapacityJ = localEnergy?.capacityJ ?? 2000;
  const capEnergyJ = finiteRaw(rawSample, 'cap_energy_j') ?? localEnergy?.capacitorJ ?? capRatio * capCapacityJ;
  const capTerminalV = finiteRaw(rawSample, 'cap_terminal_v') ?? 23.85 * Math.sqrt(capRatio);
  const heat =
    finiteRaw(
      rawSample,
      isHeavy ? 'shooter_42mm_barrel_heat' : 'shooter_17mm_barrel_heat',
      'referee.heat',
    ) ??
    robot?.currentHeat ??
    0;
  const gold = allyTeam === 'blue' ? (matchSnapshot?.blueGold ?? 0) : (matchSnapshot?.redGold ?? 0);

  const { baseCooling, recoveryBuffPct, coolingBuffDelta, defenceBuffPct, vulnerabilityBuffPct, attackBuffPct } =
    readBuffs(robot);

  const gameType =
    matchSnapshot?.arenaId === 'rmul2027_3v3'
      ? 4
      : matchSnapshot?.arenaId === 'rmul2027_1v1'
        ? 5
        : 1;

  const activeAllyHp = (r: MatchRobotSnapshot | undefined) =>
    r && r.isAlive && !r.isRedCardEjected && (r.isOnline || r.hasParticipated) ? r.hp : 0;

  const enemyTeam = allyTeam === 'red' ? 'blue' : 'red';
  const allyDamage = matchSnapshot?.[`${allyTeam}DamageDealt`] ?? 0;
  const enemyDamage = matchSnapshot?.[`${enemyTeam}DamageDealt`] ?? 0;
  const warning = matchSnapshot?.[`${allyTeam}Warning`];
  const ammo = Math.max(0, robot?.ammoRemaining ?? 0);

  const voltageV =
    finiteRaw(rawSample, 'battery_bus_voltage_v') ?? 24.0 - Math.min(2.4, chassisPower * 0.0085);
  const currentA =
    finiteRaw(rawSample, 'battery_bus_current_a') ?? (voltageV > 0.1 ? chassisPower / voltageV : 0);

  const yawRad =
    finiteRaw(rawSample, 'gimbal_yaw_rad') ??
    ((finiteRaw(rawSample, 'motor.gimbal_yaw') ?? 0) * Math.PI) / 180;
  const pitchRad = finiteRaw(rawSample, 'gimbal_pitch_rad') ?? 0;
  const headingAngle =
    finiteRaw(rawSample, 'angle') ?? ((((270 - (yawRad * 180) / Math.PI) % 360) + 360) % 360);
  const muzzleSpeed =
    finiteRaw(rawSample, 'initial_speed') ?? matchSnapshot?.muzzleSpeedMps ?? speedLimit;

  const effectiveStage =
    matchSnapshot?.stage === 6
      ? (matchSnapshot.pausedFromStage ?? 4)
      : (matchSnapshot?.stage ?? 0);
  const matchFinished = matchSnapshot?.stage === 5 || effectiveStage === 5;
  const powerRails = resolveRobotPowerRails(robot, matchSnapshot ?? undefined);
  const dartTime = finiteRaw(rawSample, 'dart_remaining_time') ?? matchSnapshot?.[`${allyTeam}DartWindowSeconds`] ?? 0;
  const dartInfo = finiteRaw(rawSample, 'dart_info') ?? matchSnapshot?.[`${allyTeam}DartInfo`] ?? 0;

  return {
    ...(rawSample ?? {}),
    // 0x0001 game_status
    game_type: gameType,
    game_progress: effectiveStage,
    stage_remain_time:
      finiteRaw(rawSample, 'stage_remain_time') ?? matchSnapshot?.phaseRemainingSeconds ?? 0,
    SyncTimeStamp: finiteRaw(rawSample, 'SyncTimeStamp') ?? Date.now() * 1000,

    // 0x0002 game_result
    winner: matchSnapshot?.winnerTeam ?? 0,

    // 0x0003 game_robot_HP
    ally_1_robot_HP: activeAllyHp(ally1),
    ally_3_robot_HP: activeAllyHp(ally3),
    ally_4_robot_HP: activeAllyHp(ally4),
    ally_7_robot_HP: activeAllyHp(ally7),
    damage_difference: Math.round(allyDamage - enemyDamage),
    outpost_R_HP: matchSnapshot?.redOutpostHp ?? 0,
    outpost_B_HP: matchSnapshot?.blueOutpostHp ?? 0,
    ally_base_HP:
      allyTeam === 'blue'
        ? (matchSnapshot?.blueBaseHp ?? 0)
        : (matchSnapshot?.redBaseHp ?? 0),
    enemy_base_HP:
      allyTeam === 'blue'
        ? (matchSnapshot?.redBaseHp ?? 0)
        : (matchSnapshot?.blueBaseHp ?? 0),
    ally_control_degree:
      allyTeam === 'blue' ? (matchSnapshot?.blueControl ?? 0) : (matchSnapshot?.redControl ?? 0),
    enemy_control_degree:
      allyTeam === 'blue' ? (matchSnapshot?.redControl ?? 0) : (matchSnapshot?.blueControl ?? 0),

    // 0x0101 event_data
    ...fieldEvents(matchSnapshot, allyTeam),

    // 0x0104 referee_warning
    level: warning?.level ?? 0,
    offending_robot_id: warning?.level === 2 || warning?.level === 3 ? warning.offendingRobotId : 0,
    count: warning?.count ?? 0,

    // 0x0105 dart_info
    ...dartFields(matchFinished ? 0 : dartTime, dartInfo),

    // 0x0201 robot_status
    robot_id: effectiveId,
    robot_level: robot?.level ?? 1,
    current_HP: hp,
    maximum_HP: robot?.maxHp ?? 200,
    shooter_barrel_cooling_value: baseCooling,
    shooter_barrel_heat_limit: robot?.heatLimit ?? 100,
    chassis_power_limit: powerLimit,
    bullet_speed_limit: speedLimit,
    power_management_gimbal_output: powerRails.gimbalPowerOn ? 1 : 0,
    power_management_chassis_output: powerRails.chassisPowerOn ? 1 : 0,
    power_management_shooter_output: powerRails.shooterPowerOn ? 1 : 0,

    // 0x0202 power_heat_data
    ...(bufferEnergy !== undefined && { buffer_energy: bufferEnergy }),
    shooter_17mm_barrel_heat: isHeavy ? 0 : heat,
    shooter_42mm_barrel_heat: isHeavy ? heat : 0,

    // 0x0203 robot_pos
    x: finiteRaw(rawSample, 'x', 'robot_pos.x') ?? 0,
    y: finiteRaw(rawSample, 'y', 'robot_pos.y') ?? 0,
    angle: headingAngle,

    // 0x0204 buff
    recovery_buff: recoveryBuffPct,
    cooling_buff: coolingBuffDelta,
    defence_buff: defenceBuffPct,
    vulnerability_buff: vulnerabilityBuffPct,
    attack_buff: attackBuffPct,

    // 0x0206 hurt_data
    armor_id: finiteRaw(rawSample, 'armor_id') ?? 0,
    HP_deduction_reason: finiteRaw(rawSample, 'HP_deduction_reason') ?? 0,
    hit_sequence: finiteRaw(rawSample, 'hit_sequence') ?? 0,
    hit_position_x: finiteRaw(rawSample, 'hit_position_x') ?? 0,
    hit_position_y: finiteRaw(rawSample, 'hit_position_y') ?? 0,

    // 0x0207 shoot_data
    bullet_type: isHeavy ? 2 : 1,
    shooter_number: isHeavy ? 3 : 1,
    launching_frequency: finiteRaw(rawSample, 'launching_frequency') ?? 0,
    initial_speed: muzzleSpeed,

    // 0x0208 projectile_allowance
    projectile_allowance_17mm: isHeavy ? 0 : ammo,
    projectile_allowance_42mm: isHeavy ? ammo : 0,
    remaining_gold_coin: gold,
    projectile_allowance_fortress: matchSnapshot?.[`${allyTeam}FortressAmmo`] ?? 0,

    // 0x0209 rfid_status (active strictly during MatchStage.InProgress; native mask 31-bit + 9-bit)
    rfid_status: effectiveStage === 4 ? ((robot?.rfidMask1 ?? 0) & 0x7fffffff) >>> 0 : 0,
    rfid_status_2: effectiveStage === 4 ? ((robot?.rfidMask2 ?? 0) & 0x1ff) >>> 0 : 0,

    // 0x020D sentry_info. 0x020B and 0x0301 require observed poses or interactions.
    ...sentryFields(matchSnapshot, robot),

    // Motor and electrical telemetry remain continuous between referee packets.
    chassis_power: chassisPower,
    chassis_speed_mps: finiteRaw(rawSample, 'chassis_speed_mps', 'chassis.speed_mps') ?? 0,
    wheel_left_rad_s: finiteRaw(rawSample, 'wheel_left_rad_s') ?? 0,
    wheel_right_rad_s: finiteRaw(rawSample, 'wheel_right_rad_s') ?? 0,
    wheel_left_torque_nm: finiteRaw(rawSample, 'wheel_left_torque_nm') ?? 0,
    wheel_right_torque_nm: finiteRaw(rawSample, 'wheel_right_torque_nm') ?? 0,
    gimbal_yaw_rad: yawRad,
    gimbal_pitch_rad: pitchRad,
    feeder_rad_s: finiteRaw(rawSample, 'feeder_rad_s') ?? 0,
    friction_wheel_rad_s: finiteRaw(rawSample, 'friction_wheel_rad_s') ?? 0,

    // Battery
    battery_bus_voltage_v: voltageV,
    battery_bus_current_a: currentA,
    battery_bus_power_w: finiteRaw(rawSample, 'battery_bus_power_w') ?? chassisPower,
    battery_voltage_drop_v: finiteRaw(rawSample, 'battery_voltage_drop_v') ?? Math.max(0, 24.0 - voltageV),

    // Supercapacitor
    cap_energy_pct: finiteRaw(rawSample, 'cap_energy_pct') ?? capRatio * 100,
    cap_energy_j: capEnergyJ,
    cap_terminal_v: capTerminalV,
    cap_target_power_w: finiteRaw(rawSample, 'cap_target_power_w') ?? powerLimit,
  };
}
