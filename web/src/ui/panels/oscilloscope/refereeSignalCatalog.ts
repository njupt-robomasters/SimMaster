import type {
  ControlSource,
  MatchRobotSnapshot,
  MatchSnapshot,
  McuBoardTelemetry,
  OscilloscopeSample,
  SimPerformanceStats,
} from '@/contracts';
import type {
  RefereeSignalCategory,
  RefereeSignalCategoryId,
  RefereeSignalDef,
  RefereeSignalSubgroup,
} from './oscilloscopeTypes';

export const REFEREE_SIGNAL_CATEGORIES: readonly RefereeSignalCategory[] = [
  { id: 'robot_status', label: '裁判系统 · 机器人状态', packetTag: '0x0201 game_robot_status' },
  { id: 'power_heat', label: '裁判系统 · 功率热量', packetTag: '0x0202 power_heat_data' },
  { id: 'projectile_economy', label: '裁判系统 · 弹丸与经济', packetTag: '0x0208 projectile_allowance' },
  { id: 'match_buff', label: '裁判系统 · 比赛与增益', packetTag: '0x0001 / 0x0204' },
  { id: 'motor_chassis', label: '电机与底盘', packetTag: 'Motor Telemetry' },
];

export const REFEREE_SIGNAL_SUBGROUPS: readonly RefereeSignalSubgroup[] = [
  { id: 'hp_level', categoryId: 'robot_status', label: '血量与等级' },
  { id: 'limits_cooling', categoryId: 'robot_status', label: '功率与热量上限' },
  { id: 'power_outputs', categoryId: 'robot_status', label: '电源输出开关' },
  { id: 'power_buffer', categoryId: 'power_heat', label: '功率与缓冲' },
  { id: 'barrel_heat', categoryId: 'power_heat', label: '枪口热量' },
  { id: 'ammo_allowance', categoryId: 'projectile_economy', label: '允许发弹量' },
  { id: 'gold_reserve', categoryId: 'projectile_economy', label: '金币与储备' },
  { id: 'game_status', categoryId: 'match_buff', label: '比赛进程 (0x0001)' },
  { id: 'robot_buff', categoryId: 'match_buff', label: '机器人增益 (0x0204)' },
  { id: 'chassis_wheels', categoryId: 'motor_chassis', label: '底盘轮毂电机' },
  { id: 'gimbal_motors', categoryId: 'motor_chassis', label: '云台电机' },
  { id: 'feeder_launcher', categoryId: 'motor_chassis', label: '拨弹机构' },
];

function def(
  id: string,
  categoryId: RefereeSignalCategoryId,
  subgroupId: string,
  fieldName: string,
  zhLabel: string,
  packetCode: string,
  unit: string,
  precision: number,
  defaultColor: string,
  legacySampleKeys?: readonly string[],
  legacyScale?: number,
): RefereeSignalDef {
  return {
    id, categoryId, subgroupId, fieldName, zhLabel, packetCode, unit, precision,
    defaultColor, legacySampleKeys, legacyScale,
  };
}

export const REFEREE_SIGNAL_CATALOG: readonly RefereeSignalDef[] = [
  // 0x0201 game_robot_status
  def('ref.0x0201.current_HP', 'robot_status', 'hp_level', 'current_HP', '当前血量', '0x0201', 'HP', 0, '#00D4FF', ['referee.hp']),
  def('ref.0x0201.maximum_HP', 'robot_status', 'hp_level', 'maximum_HP', '血量上限', '0x0201', 'HP', 0, '#60A5FA'),
  def('ref.0x0201.robot_level', 'robot_status', 'hp_level', 'robot_level', '机器人等级', '0x0201', 'Lv', 0, '#38BDF8'),
  def('ref.0x0201.chassis_power_limit', 'robot_status', 'limits_cooling', 'chassis_power_limit', '底盘功率上限', '0x0201', 'W', 1, '#818CF8'),
  def('ref.0x0201.shooter_barrel_heat_limit', 'robot_status', 'limits_cooling', 'shooter_barrel_heat_limit', '枪口热量上限', '0x0201', '', 0, '#C084FC'),
  def('ref.0x0201.shooter_barrel_cooling_value', 'robot_status', 'limits_cooling', 'shooter_barrel_cooling_value', '枪口每秒冷却值', '0x0201', '/s', 0, '#2DD4BF'),
  def('ref.0x0201.power_management_chassis_output', 'robot_status', 'power_outputs', 'power_management_chassis_output', '底盘电源输出', '0x0201', '', 0, '#4ADE80'),
  def('ref.0x0201.power_management_gimbal_output', 'robot_status', 'power_outputs', 'power_management_gimbal_output', '云台电源输出', '0x0201', '', 0, '#34D399'),
  def('ref.0x0201.power_management_shooter_output', 'robot_status', 'power_outputs', 'power_management_shooter_output', '发射机构电源输出', '0x0201', '', 0, '#22D3EE'),

  // 0x0202 power_heat_data
  def('ref.0x0202.chassis_power', 'power_heat', 'power_buffer', 'chassis_power', '底盘实时功率', '0x0202', 'W', 1, '#34D399', ['power.chassis_w']),
  def('ref.0x0202.buffer_energy', 'power_heat', 'power_buffer', 'buffer_energy', '缓冲能量', '0x0202', 'J', 1, '#A78BFA', ['power.supercap_pct'], 0.6),
  def('ref.0x0202.chassis_voltage', 'power_heat', 'power_buffer', 'chassis_voltage', '底盘输出电压', '0x0202', 'mV', 0, '#38BDF8'),
  def('ref.0x0202.chassis_current', 'power_heat', 'power_buffer', 'chassis_current', '底盘输出电流', '0x0202', 'mA', 0, '#F472B6'),
  def('ref.0x0202.shooter_17mm_1_barrel_heat', 'power_heat', 'barrel_heat', 'shooter_17mm_1_barrel_heat', '17mm枪口热量', '0x0202', '', 1, '#FB7185', ['referee.heat']),
  def('ref.0x0202.shooter_17mm_2_barrel_heat', 'power_heat', 'barrel_heat', 'shooter_17mm_2_barrel_heat', '17mm副枪口热量', '0x0202', '', 1, '#FDA4AF'),
  def('ref.0x0202.shooter_42mm_barrel_heat', 'power_heat', 'barrel_heat', 'shooter_42mm_barrel_heat', '42mm枪口热量', '0x0202', '', 1, '#F97316'),

  // 0x0208 projectile_allowance
  def('ref.0x0208.projectile_allowance_17mm', 'projectile_economy', 'ammo_allowance', 'projectile_allowance_17mm', '允许发弹量', '0x0208', '发', 0, '#FACC15'),
  def('ref.0x0208.projectile_allowance_42mm', 'projectile_economy', 'ammo_allowance', 'projectile_allowance_42mm', '42mm允许发弹量', '0x0208', '发', 0, '#FDE047'),
  def('ref.0x0208.remaining_gold_coin', 'projectile_economy', 'gold_reserve', 'remaining_gold_coin', '剩余金币', '0x0208', '枚', 0, '#FBBF24'),
  def('ref.0x0208.projectile_allowance_fortress', 'projectile_economy', 'gold_reserve', 'projectile_allowance_fortress', '堡垒储备发弹量', '0x0208', '发', 0, '#A3E635'),

  // 0x0001 / 0x0204 game_status & buff
  def('ref.0x0001.stage_remain_time', 'match_buff', 'game_status', 'stage_remain_time', '阶段剩余时间', '0x0001', 's', 1, '#38BDF8'),
  def('ref.0x0001.game_progress', 'match_buff', 'game_status', 'game_progress', '比赛阶段码', '0x0001', '', 0, '#94A3B8'),
  def('ref.0x0001.red_base_HP', 'match_buff', 'game_status', 'red_base_HP', '红方基地血量', '0x0001', 'HP', 0, '#F87171'),
  def('ref.0x0001.blue_base_HP', 'match_buff', 'game_status', 'blue_base_HP', '蓝方基地血量', '0x0001', 'HP', 0, '#60A5FA'),
  def('ref.0x0204.recovery_buff', 'match_buff', 'robot_buff', 'recovery_buff', '回血增益', '0x0204', '%', 0, '#4ADE80'),
  def('ref.0x0204.cooling_buff', 'match_buff', 'robot_buff', 'cooling_buff', '冷却倍率增益', '0x0204', '×', 1, '#22D3EE'),
  def('ref.0x0204.defence_buff', 'match_buff', 'robot_buff', 'defence_buff', '防御增益', '0x0204', '%', 0, '#818CF8'),
  def('ref.0x0204.attack_buff', 'match_buff', 'robot_buff', 'attack_buff', '攻击增益', '0x0204', '%', 0, '#FB7185'),
  def('ref.0x0204.remaining_energy', 'match_buff', 'robot_buff', 'remaining_energy', '剩余能量反馈', '0x0204', '%', 0, '#2DD4BF'),

  // Motor & Chassis Telemetry
  def('motor.wheel_left_rpm', 'motor_chassis', 'chassis_wheels', 'wheel_left_rpm', '左轮转速', 'MOTOR', 'rpm', 1, '#38BDF8', ['motor.wheel_l_rpm']),
  def('motor.wheel_right_rpm', 'motor_chassis', 'chassis_wheels', 'wheel_right_rpm', '右轮转速', 'MOTOR', 'rpm', 1, '#818CF8', ['motor.wheel_r_rpm']),
  def('motor.wheel_left_torque_nm', 'motor_chassis', 'chassis_wheels', 'wheel_left_torque_nm', '左轮输出扭矩', 'MOTOR', 'N·m', 2, '#67E8F9'),
  def('motor.wheel_right_torque_nm', 'motor_chassis', 'chassis_wheels', 'wheel_right_torque_nm', '右轮输出扭矩', 'MOTOR', 'N·m', 2, '#A5B4FC'),
  def('motor.gimbal_yaw_rad', 'motor_chassis', 'gimbal_motors', 'gimbal_yaw_rad', '云台偏航角', 'MOTOR', 'rad', 3, '#22D3EE', ['motor.gimbal_yaw'], Math.PI / 180),
  def('motor.gimbal_pitch_rad', 'motor_chassis', 'gimbal_motors', 'gimbal_pitch_rad', '云台俯仰角', 'MOTOR', 'rad', 3, '#C084FC'),
  def('motor.feeder_rpm', 'motor_chassis', 'feeder_launcher', 'feeder_rpm', '拨弹电机转速', 'MOTOR', 'rpm', 1, '#F472B6'),
  def('motor.friction_wheel_rpm', 'motor_chassis', 'feeder_launcher', 'friction_wheel_rpm', '摩擦轮转速', 'MOTOR', 'rpm', 0, '#34D399'),
];

export const DEFAULT_SCOPE_SIGNAL_IDS: readonly string[] = [
  'ref.0x0201.current_HP',
  'ref.0x0202.chassis_power',
  'ref.0x0202.buffer_energy',
];

const SIGNAL_BY_ID = new Map<string, RefereeSignalDef>(
  REFEREE_SIGNAL_CATALOG.map((sig) => [sig.id, sig]),
);

export function getRefereeSignalById(signalId: string): RefereeSignalDef | undefined {
  return SIGNAL_BY_ID.get(signalId);
}

export function getSubgroupsForCategory(categoryId: RefereeSignalCategoryId): RefereeSignalSubgroup[] {
  return REFEREE_SIGNAL_SUBGROUPS.filter((g) => g.categoryId === categoryId);
}

export function getSignalsForSubgroup(
  categoryId: RefereeSignalCategoryId,
  subgroupId: string,
): RefereeSignalDef[] {
  return REFEREE_SIGNAL_CATALOG.filter(
    (s) => s.categoryId === categoryId && s.subgroupId === subgroupId,
  );
}

/** Resolves a channel value from an OscilloscopeSample supporting official field names & legacy keys. */
export function resolveSampleSignalValue(
  sample: OscilloscopeSample | null | undefined,
  signal: RefereeSignalDef,
): number | undefined {
  if (!sample) return undefined;
  const direct = sample.values[signal.fieldName] ?? sample.values[signal.id];
  if (typeof direct === 'number' && Number.isFinite(direct)) return direct;
  if (signal.legacySampleKeys) {
    for (const alias of signal.legacySampleKeys) {
      const v = sample.values[alias];
      if (typeof v === 'number' && Number.isFinite(v)) {
        return signal.legacyScale !== undefined ? v * signal.legacyScale : v;
      }
    }
  }
  return undefined;
}

/** Derives a complete 2027 Referee + Motor signal map from live MatchSnapshot / telemetry. */
export function deriveLiveRefereeValues(params: {
  matchSnapshot: MatchSnapshot | null;
  selectedRobotId: number;
  perfStats: SimPerformanceStats;
  mcuBoards: readonly McuBoardTelemetry[];
  controlSource: ControlSource;
  timeSec: number;
  rawSample?: Record<string, number>;
}): Record<string, number> {
  const { matchSnapshot, selectedRobotId, mcuBoards, controlSource, timeSec, rawSample } = params;
  const robot: MatchRobotSnapshot | undefined =
    matchSnapshot?.robots.find((r) => r.robotId === selectedRobotId) ?? matchSnapshot?.robots[0];

  const isHeavy = ((robot?.robotId ?? selectedRobotId) % 100) === 1;
  const hp = robot?.hp ?? rawSample?.['referee.hp'] ?? 200;
  const chassisPower = robot?.chassisPowerWatts ?? rawSample?.['power.chassis_w'] ?? 0;
  const powerLimit = robot?.chassisPowerLimitWatts ?? 60;
  const bufferEnergy =
    robot !== undefined
      ? Math.max(0, Math.min(60, robot.superCapEnergyRatio * 60))
      : rawSample?.['power.supercap_pct'] !== undefined
        ? rawSample['power.supercap_pct'] * 0.6
        : 60;
  const heat = robot?.currentHeat ?? rawSample?.['referee.heat'] ?? 0;
  const gold = robot?.team === 'blue' ? (matchSnapshot?.blueGold ?? 0) : (matchSnapshot?.redGold ?? 0);
  const buffOf = (kind: number) => robot?.buffs.find((b) => b.kind === kind)?.value ?? 0;

  const voltageMv = 24000 - Math.min(1800, chassisPower * 8.5);
  const currentMa = voltageMv > 0 ? (chassisPower * 1_000_000) / voltageMv : 0;
  const yawRad = (rawSample?.['motor.gimbal_yaw'] ?? 0) * (Math.PI / 180);
  const motorActivity =
    controlSource === 'mcu' && mcuBoards.length > 0
      ? Math.max(0.2, mcuBoards[0].canTxRateHz / 500)
      : Math.max(0, chassisPower / Math.max(1, powerLimit));
  const estWheelRpm = Math.sqrt(Math.max(0, chassisPower)) * 28;
  const estTorqueNm = chassisPower > 0.5 ? Math.min(12, chassisPower / 18) : 0;

  return {
    ...(rawSample ?? {}),
    current_HP: hp,
    maximum_HP: robot?.maxHp ?? 200,
    robot_level: robot?.level ?? 1,
    chassis_power_limit: powerLimit,
    shooter_barrel_heat_limit: robot?.heatLimit ?? 100,
    shooter_barrel_cooling_value: robot?.coolingRate ?? 20,
    power_management_chassis_output: robot && !robot.isDisabled && robot.chassisCutSeconds <= 0 ? 1 : 0,
    power_management_gimbal_output: robot && !robot.isDisabled ? 1 : 0,
    power_management_shooter_output: robot && !robot.isDisabled && !robot.isHeatLocked ? 1 : 0,
    chassis_power: chassisPower,
    buffer_energy: bufferEnergy,
    chassis_voltage: voltageMv,
    chassis_current: currentMa,
    shooter_17mm_1_barrel_heat: isHeavy ? 0 : heat,
    shooter_17mm_2_barrel_heat: 0,
    shooter_42mm_barrel_heat: isHeavy ? heat : 0,
    projectile_allowance_17mm: isHeavy ? 0 : (robot?.ammoRemaining ?? 0),
    projectile_allowance_42mm: isHeavy ? (robot?.ammoRemaining ?? 0) : 0,
    remaining_gold_coin: gold,
    projectile_allowance_fortress: robot?.ammoReserve ?? 0,
    stage_remain_time: matchSnapshot?.phaseRemainingSeconds ?? 0,
    game_progress: matchSnapshot?.stage ?? 0,
    red_base_HP: matchSnapshot?.redBaseHp ?? 5000,
    blue_base_HP: matchSnapshot?.blueBaseHp ?? 5000,
    recovery_buff: buffOf(1),
    cooling_buff: buffOf(2) || 1,
    defence_buff: buffOf(3),
    attack_buff: buffOf(5),
    remaining_energy: Math.round((bufferEnergy / 60) * 100),
    wheel_left_rpm: rawSample?.['motor.wheel_l_rpm'] ?? estWheelRpm * (0.98 + 0.04 * Math.sin(timeSec * 3)),
    wheel_right_rpm: rawSample?.['motor.wheel_r_rpm'] ?? estWheelRpm * (0.98 - 0.04 * Math.sin(timeSec * 3)),
    wheel_left_torque_nm: estTorqueNm,
    wheel_right_torque_nm: estTorqueNm * 0.98,
    gimbal_yaw_rad: yawRad,
    gimbal_pitch_rad: rawSample?.['gimbal_pitch_rad'] ?? 0,
    feeder_rpm: heat > 0.5 ? 120 + motorActivity * 60 : 0,
    friction_wheel_rpm: robot?.isAlive ? 5800 + Math.round(motorActivity * 400) : 0,
  };
}

/** Deterministic demo waveform generator covering all 2027 Referee + Motor fields. */
export function buildDemoRefereeSample(timeSec: number): OscilloscopeSample {
  const power = 48 + 24 * Math.sin(timeSec * 1.1) + 8 * Math.sin(timeSec * 3.4);
  const buffer = Math.max(12, Math.min(60, 44 + 14 * Math.cos(timeSec * 0.65)));
  const heat = Math.max(0, 45 + 36 * Math.sin(timeSec * 0.85));
  return {
    timestampS: timeSec,
    values: {
      current_HP: Math.max(40, Math.round(185 + 15 * Math.cos(timeSec * 0.35))),
      maximum_HP: 200,
      robot_level: 1,
      chassis_power_limit: 80,
      shooter_barrel_heat_limit: 100,
      shooter_barrel_cooling_value: 20,
      power_management_chassis_output: 1,
      power_management_gimbal_output: 1,
      power_management_shooter_output: 1,
      chassis_power: power,
      buffer_energy: buffer,
      chassis_voltage: 24000 - power * 9,
      chassis_current: (power / 23.6) * 1000,
      shooter_17mm_1_barrel_heat: heat,
      shooter_17mm_2_barrel_heat: 0,
      shooter_42mm_barrel_heat: 0,
      projectile_allowance_17mm: Math.max(0, 120 - Math.floor(timeSec * 2)),
      projectile_allowance_42mm: 0,
      remaining_gold_coin: 350,
      projectile_allowance_fortress: 200,
      stage_remain_time: Math.max(0, 420 - timeSec),
      game_progress: 4,
      red_base_HP: 5000,
      blue_base_HP: 4850,
      recovery_buff: 10,
      cooling_buff: 2,
      defence_buff: 25,
      attack_buff: 50,
      remaining_energy: Math.round((buffer / 60) * 100),
      wheel_left_rpm: 210 * Math.sin(timeSec * 1.4) + 25 * Math.sin(timeSec * 5.2),
      wheel_right_rpm: 205 * Math.sin(timeSec * 1.4 + 0.3),
      wheel_left_torque_nm: 3.2 * Math.sin(timeSec * 1.4),
      wheel_right_torque_nm: 3.1 * Math.sin(timeSec * 1.4 + 0.3),
      gimbal_yaw_rad: 0.75 * Math.cos(timeSec * 1.1),
      gimbal_pitch_rad: 0.22 * Math.sin(timeSec * 0.9),
      feeder_rpm: heat > 30 ? 180 : 0,
      friction_wheel_rpm: 6200,
    },
  };
}
