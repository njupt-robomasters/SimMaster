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
  // Exact native RefereeLink.Downlink.cs:153-174 buff kind & unit mapping:
  // RefereeBuffKind: 0=Defense (0..1), 1=Healing (HP/s), 2=CoolingMultiplier, 3=CoolingBonus, 4=Attack (mult), 5=Vulnerability (0..1).
  let buffDefense = 0;
  let buffHealingHpPerSec = 0;
  let buffVulnerability = 0;
  let buffAttackMult = 1;
  let buffCoolingMult = 1;
  let buffCoolingBonus = 0;
  for (const b of robot?.buffs ?? []) {
    if (!Number.isFinite(b.value)) continue;
    switch (b.kind) {
      case 0: buffDefense = Math.max(buffDefense, b.value); break;
      case 1: buffHealingHpPerSec = Math.max(buffHealingHpPerSec, b.value); break;
      case 2: buffCoolingMult = Math.max(buffCoolingMult, b.value); break;
      case 3: buffCoolingBonus = Math.max(buffCoolingBonus, b.value); break;
      case 4: buffAttackMult = Math.max(buffAttackMult, b.value); break;
      case 5: buffVulnerability = Math.max(buffVulnerability, b.value); break;
    }
  }
  const baseCooling = robot?.baseCoolingRate ?? robot?.coolingRate ?? 20;
  const effectiveCooling = Math.max(baseCooling * buffCoolingMult, baseCooling + buffCoolingBonus);
  const recoveryBuffPct = Math.round((buffHealingHpPerSec / Math.max(1, robot?.maxHp ?? 200)) * 100);
  const coolingBuffDelta = Math.max(0, Math.round(effectiveCooling - baseCooling));
  const defenceBuffPct = Math.round(buffDefense * 100);
  const vulnerabilityBuffPct = Math.round(buffVulnerability * 100);
  const attackBuffPct = Math.max(0, Math.round((buffAttackMult - 1) * 100));
  return { baseCooling, recoveryBuffPct, coolingBuffDelta, defenceBuffPct, vulnerabilityBuffPct, attackBuffPct };
}

function readTeamEvents(matchSnapshot: MatchSnapshot | null, allyTeam: 'red' | 'blue') {
  let allyDamage = 0;
  let enemyDamage = 0;
  let warnLevel = 0;
  let warnRobotId = 0;
  let warnCount = 0;
  if (matchSnapshot) {
    for (const r of matchSnapshot.robots) {
      if (r.team === allyTeam) {
        allyDamage += r.damageDealt;
        if (r.isRedCardEjected) {
          warnLevel = 3;
          warnRobotId = r.robotId;
          warnCount = 1;
        } else if (r.yellowCards > 0 && warnLevel < 2) {
          warnLevel = 2;
          warnRobotId = r.robotId;
          warnCount = r.yellowCards;
        }
      } else {
        enemyDamage += r.damageDealt;
      }
    }
  }

  let eventBits1 = 0;
  let eventBits2 = 0;
  if (matchSnapshot) {
    const rawRuneStage = allyTeam === 'blue' ? matchSnapshot.rune.blueStage : matchSnapshot.rune.redStage;
    // Native RefereeLink.Downlink.cs:194: RuneStage.Active (2) -> 1, RuneStage.Activating (1) -> 2, Idle (0) -> 0.
    const wireRuneStage = rawRuneStage === 2 ? 1 : rawRuneStage === 1 ? 2 : 0;
    const allyRuneLarge = allyTeam === 'blue'
      ? Boolean(matchSnapshot.rune.blueLarge ?? matchSnapshot.rune.isLarge)
      : Boolean(matchSnapshot.rune.redLarge ?? matchSnapshot.rune.isLarge);
    eventBits1 |= (wireRuneStage & 3) << (allyRuneLarge ? 3 : 1);
    for (const z of matchSnapshot.controlZones ?? []) {
      let active = (z.redActive ? 1 : 0) | (z.blueActive ? 2 : 0);
      if (allyTeam === 'blue' && (active === 1 || active === 2)) active = 3 - active;
      const owner = z.owner === null || z.owner === 'none' ? 0 : z.owner === allyTeam ? 1 : 2;
      eventBits2 |= ((active | (owner << 2)) << (16 + 4 * z.id)) >>> 0;
    }
  }
  return { allyDamage, enemyDamage, warnLevel, warnRobotId, warnCount, eventBits1, eventBits2 };
}

/** Derives a complete 2027 Referee + Motor + Battery + Capacitor telemetry map from live MatchSnapshot & physics/MCU samples. */
export function deriveLiveRefereeValues(params: LiveTelemetry & {
  timeSec: number;
  rawSample?: Record<string, number>;
}): Record<string, number> {
  const { matchSnapshot, selectedRobotId, mcuBoards, controlSource, timeSec, rawSample } = params;
  const robot: MatchRobotSnapshot | undefined =
    matchSnapshot?.robots.find((r) => r.robotId === selectedRobotId) ?? matchSnapshot?.robots[0];

  const effectiveId = robot?.robotId ?? (selectedRobotId > 0 ? selectedRobotId : 3);
  const allyTeam: 'red' | 'blue' = robot?.team ?? (effectiveId >= 100 ? 'blue' : 'red');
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
  const bufferEnergy = finiteRaw(rawSample, 'buffer_energy') ?? localEnergy?.bufferJ ?? capRatio * 60;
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

  const allyRobotBySlot = (slot: number) =>
    matchSnapshot?.robots.find((r) => r.team === allyTeam && r.robotId % 100 === slot);
  const allySlotHp = (slot: number) => {
    const r = allyRobotBySlot(slot);
    return r && r.isAlive ? r.hp : 0;
  };

  const { allyDamage, enemyDamage, warnLevel, warnRobotId, warnCount, eventBits1, eventBits2 } =
    readTeamEvents(matchSnapshot, allyTeam);

  const voltageV =
    finiteRaw(rawSample, 'battery_bus_voltage_v') ?? 24.0 - Math.min(2.4, chassisPower * 0.0085);
  const voltageMv = finiteRaw(rawSample, 'chassis_voltage') ?? Math.round(voltageV * 1000);
  const currentA =
    finiteRaw(rawSample, 'battery_bus_current_a') ?? (voltageV > 0.1 ? chassisPower / voltageV : 0);
  const currentMa = finiteRaw(rawSample, 'chassis_current') ?? Math.round(currentA * 1000);

  const yawRad =
    finiteRaw(rawSample, 'gimbal_yaw_rad') ??
    ((finiteRaw(rawSample, 'motor.gimbal_yaw') ?? 0) * Math.PI) / 180;
  const pitchRad = finiteRaw(rawSample, 'gimbal_pitch_rad') ?? 0;
  const headingAngle =
    finiteRaw(rawSample, 'angle') ?? ((((270 - (yawRad * 180) / Math.PI) % 360) + 360) % 360);
  const muzzleSpeed =
    finiteRaw(rawSample, 'initial_speed') ?? matchSnapshot?.muzzleSpeedMps ?? speedLimit;

  const effectiveStage =
    matchSnapshot?.stage === 6 && matchSnapshot.pausedFromStage !== undefined
      ? matchSnapshot.pausedFromStage
      : (matchSnapshot?.stage ?? 0);
  const matchFinished = matchSnapshot?.stage === 5 || effectiveStage === 5;
  const powerRails = robot
    ? resolveRobotPowerRails(robot, matchSnapshot ?? undefined)
    : {
        chassisPowerOn: !matchFinished,
        gimbalPowerOn: !matchFinished,
        shooterPowerOn: !matchFinished,
      };
  const teamAmmoPurchased =
    allyTeam === 'blue' ? (matchSnapshot?.blueAmmoPurchased ?? 0) : (matchSnapshot?.redAmmoPurchased ?? 0);
  const allyRuneStage = allyTeam === 'blue' ? (matchSnapshot?.rune.blueStage ?? 0) : (matchSnapshot?.rune.redStage ?? 0);
  const allyRuneOpps = allyTeam === 'blue' ? (matchSnapshot?.rune.blueOpportunities ?? 0) : (matchSnapshot?.rune.redOpportunities ?? 0);

  const primaryMcuBoard = controlSource === 'mcu' ? mcuBoards[0] : undefined;
  const syncTimestampMs =
    finiteRaw(rawSample, 'SyncTimeStamp') ??
    (primaryMcuBoard?.uptimeUs !== undefined
      ? Math.round(primaryMcuBoard.uptimeUs / 1000)
      : Math.round(timeSec * 1000));

  return {
    ...(rawSample ?? {}),
    // 0x0001 game_status
    game_type: gameType,
    game_progress: matchSnapshot?.stage ?? 0,
    stage_remain_time:
      finiteRaw(rawSample, 'stage_remain_time') ?? matchSnapshot?.phaseRemainingSeconds ?? 0,
    SyncTimeStamp: syncTimestampMs,

    // 0x0002 game_result
    winner: matchSnapshot?.winnerTeam ?? 0,

    // 0x0003 game_robot_HP
    ally_1_robot_HP: allySlotHp(1),
    ally_3_robot_HP: allySlotHp(3),
    ally_4_robot_HP: allySlotHp(4),
    ally_7_robot_HP: allySlotHp(7),
    damage_difference: Math.round(allyDamage - enemyDamage),
    outpost_R_HP: matchSnapshot?.redOutpostHp ?? 1500,
    outpost_B_HP: matchSnapshot?.blueOutpostHp ?? 1500,
    ally_base_HP:
      allyTeam === 'blue'
        ? (matchSnapshot?.blueBaseHp ?? 5000)
        : (matchSnapshot?.redBaseHp ?? 5000),
    enemy_base_HP:
      allyTeam === 'blue'
        ? (matchSnapshot?.redBaseHp ?? 5000)
        : (matchSnapshot?.blueBaseHp ?? 5000),
    ally_control_degree:
      allyTeam === 'blue' ? (matchSnapshot?.blueControl ?? 0) : (matchSnapshot?.redControl ?? 0),
    enemy_control_degree:
      allyTeam === 'blue' ? (matchSnapshot?.redControl ?? 0) : (matchSnapshot?.blueControl ?? 0),

    // 0x0101 event_data
    event_data: eventBits1,
    event_data_2: eventBits2,

    // 0x0104 referee_warning
    level: warnLevel,
    offending_robot_id: warnRobotId,
    count: warnCount,

    // 0x0105 dart_info
    dart_remaining_time: finiteRaw(rawSample, 'dart_remaining_time') ?? 0,
    dart_info: finiteRaw(rawSample, 'dart_info') ?? 0,
    last_target: finiteRaw(rawSample, 'last_target') ?? 0,
    target_hits: finiteRaw(rawSample, 'target_hits') ?? 0,
    selected_target: finiteRaw(rawSample, 'selected_target') ?? 0,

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
    chassis_power: chassisPower,
    buffer_energy: bufferEnergy,
    chassis_voltage: voltageMv,
    chassis_current: currentMa,
    shooter_17mm_barrel_heat: isHeavy ? 0 : heat,
    shooter_17mm_1_barrel_heat: isHeavy ? 0 : heat,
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
    projectile_allowance_17mm: isHeavy ? 0 : (robot?.ammoRemaining ?? 0),
    projectile_allowance_42mm: isHeavy ? (robot?.ammoRemaining ?? 0) : 0,
    remaining_gold_coin: gold,
    projectile_allowance_fortress: robot?.ammoReserve ?? 0,

    // 0x0209 rfid_status (active strictly during MatchStage.InProgress; native mask 31-bit + 9-bit)
    rfid_status: effectiveStage === 4 ? ((robot?.rfidMask1 ?? 0) & 0x7fffffff) >>> 0 : 0,
    rfid_status_2: effectiveStage === 4 ? ((robot?.rfidMask2 ?? 0) & 0x1ff) >>> 0 : 0,

    // 0x020B ground_robot_position
    heavyengineer_x: finiteRaw(rawSample, 'heavyengineer_x') ?? 0,
    heavyengineer_y: finiteRaw(rawSample, 'heavyengineer_y') ?? 0,
    standard_3_x: finiteRaw(rawSample, 'standard_3_x') ?? 0,
    standard_3_y: finiteRaw(rawSample, 'standard_3_y') ?? 0,
    standard_4_x: finiteRaw(rawSample, 'standard_4_x') ?? 0,
    standard_4_y: finiteRaw(rawSample, 'standard_4_y') ?? 0,

    // 0x020D sentry_info (RMUC team ammo quota = 1000; rune_available = Idle && opportunities > 0)
    out_of_combat: (robot?.outOfCombatSeconds ?? 0) <= 0 ? 1 : 0,
    free_respawn_ready: robot && !robot.isAlive && robot.respawnRemainingSeconds <= 0 ? 1 : 0,
    team_ammo_quota_left: Math.max(0, Math.min(2047, 1000 - Math.max(0, teamAmmoPurchased))),
    rune_available: allyRuneStage === 0 && allyRuneOpps > 0 ? 1 : 0,

    // 0x0301 robot_interaction_data
    data_cmd_id: (matchSnapshot?.customUiGraphics.length ?? 0) > 0 ? 0x0101 : 0,
    sender_id: effectiveId,
    receiver_id: effectiveId + 0x0100,
    user_data_length: matchSnapshot?.customUiGraphics.length ?? 0,

    // Motors (real physics / MCU HIL telemetry only)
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
