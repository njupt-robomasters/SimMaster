import type {
  ControlSource,
  MatchRobotSnapshot,
  MatchSnapshot,
  McuBoardTelemetry,
  OscilloscopeSample,
  SimPerformanceStats,
} from '@/contracts';
import type {
  RefereeSignalDef,
  ScopeCategoryDef,
  ScopeCategoryId,
  ScopePacketDef,
} from './oscilloscopeTypes';

/**
 * Curated vivid 10-color high-contrast waveform palette.
 * Channels are assigned the first unused color so simultaneous traces stay visually distinct.
 */
export const SCOPE_CHANNEL_PALETTE: readonly string[] = [
  '#00D4FF', // cyan
  '#36D97C', // emerald
  '#F4A261', // amber
  '#FF5A6E', // coral
  '#A78BFA', // violet
  '#A8FD2D', // lime
  '#38BDF8', // sky
  '#F472B6', // pink
  '#FACC15', // gold
  '#2DD4BF', // teal
];

/** Picks the first palette color not currently held by any active channel, cycling cleanly if full. */
export function allocateChannelColor(usedColors: readonly string[]): string {
  const used = new Set(usedColors.map((c) => c.toUpperCase()));
  for (const color of SCOPE_CHANNEL_PALETTE) {
    if (!used.has(color.toUpperCase())) return color;
  }
  return SCOPE_CHANNEL_PALETTE[usedColors.length % SCOPE_CHANNEL_PALETTE.length];
}

/** Cycles to the next distinct color in `SCOPE_CHANNEL_PALETTE`. */
export function nextPaletteColor(currentColor: string): string {
  const idx = SCOPE_CHANNEL_PALETTE.findIndex(
    (c) => c.toUpperCase() === currentColor.toUpperCase(),
  );
  return SCOPE_CHANNEL_PALETTE[(idx + 1) % SCOPE_CHANNEL_PALETTE.length];
}

/** Level-1 Selector categories (`裁判系统` first & default). */
export const SCOPE_CATEGORIES: readonly ScopeCategoryDef[] = [
  { id: 'referee', label: '裁判系统' },
  { id: 'motor', label: '电机与执行器' },
  { id: 'battery', label: '电池供电' },
  { id: 'capacitor', label: '超级电容' },
];

function refPacket(
  packetHex: string,
  zhName: string,
  englishName: string,
  cadenceLabel: string,
  triggered = false,
): ScopePacketDef {
  return {
    id: packetHex,
    categoryId: 'referee',
    packetHex,
    zhName,
    englishName,
    displayLabel: `${zhName} (${packetHex} ${englishName})`,
    cadenceLabel,
    triggered,
  };
}

function groupPacket(
  id: string,
  categoryId: Exclude<ScopeCategoryId, 'referee'>,
  zhName: string,
  englishName: string,
  cadenceLabel: string,
): ScopePacketDef {
  return {
    id,
    categoryId,
    zhName,
    englishName,
    displayLabel: `${zhName} (${englishName})`,
    cadenceLabel,
  };
}

/**
 * Level-2 Selector packets/groups.
 * Every 2027 RoboMaster referee packet uses `中文名 (0xXXXX 英文名)` format matching Native `RefereeLink`.
 */
export const SCOPE_PACKETS: readonly ScopePacketDef[] = [
  // 2027 RoboMaster Referee System Packets (exact protocol order from Native RefereeLink.cs)
  refPacket('0x0001', '比赛状态数据', 'game_status', '周期 · 1 Hz'),
  refPacket('0x0002', '比赛结果数据', 'game_result', '触发报文', true),
  refPacket('0x0003', '机器人血量数据', 'game_robot_HP', '周期 · 3 Hz'),
  refPacket('0x0101', '场地事件数据', 'event_data', '周期 · 1 Hz'),
  refPacket('0x0104', '裁判警告数据', 'referee_warning', '周期 · 1 Hz'),
  refPacket('0x0105', '飞镖发射相关数据', 'dart_info', '周期 · 1 Hz'),
  refPacket('0x0201', '机器人性能体系数据', 'robot_status', '周期 · 10 Hz'),
  refPacket('0x0202', '实时底盘缓冲能量和射击热量', 'power_heat_data', '周期 · 10 Hz'),
  refPacket('0x0203', '机器人位置数据', 'robot_pos', '周期 · 1 Hz'),
  refPacket('0x0204', '机器人增益数据', 'buff', '周期 · 3 Hz'),
  refPacket('0x0206', '伤害状态数据', 'hurt_data', '触发报文', true),
  refPacket('0x0207', '实时射击数据', 'shoot_data', '触发报文', true),
  refPacket('0x0208', '允许发弹量', 'projectile_allowance', '周期 · 10 Hz'),
  refPacket('0x0209', '机器人 RFID 模块状态', 'rfid_status', '周期 · 3 Hz'),
  refPacket('0x020B', '地面机器人位置数据', 'ground_robot_position', '周期 · 1 Hz'),
  refPacket('0x020D', '哨兵自主决策信息', 'sentry_info', '周期 · 1 Hz'),
  refPacket('0x0301', '机器人交互数据', 'robot_interaction_data', '触发报文', true),

  // Motors & Actuators
  groupPacket('chassis_wheels', 'motor', '底盘轮毂电机', 'chassis_wheels', '实时遥测'),
  groupPacket('gimbal_motors', 'motor', '云台电机', 'gimbal_motors', '实时遥测'),
  groupPacket('launcher_motors', 'motor', '拨弹与摩擦轮', 'launcher_motors', '实时遥测'),

  // Battery
  groupPacket('battery_bus', 'battery', '动力电池总线', 'battery_bus', '实时遥测'),

  // Supercapacitor
  groupPacket('supercap_module', 'capacitor', '双向 DC/DC 与电容模组', 'supercap_module', '实时遥测'),
];

function sig(
  id: string,
  categoryId: ScopeCategoryId,
  packetId: string,
  fieldName: string,
  zhLabel: string,
  packetCode: string,
  unit: string,
  precision: number,
  legacySampleKeys?: readonly string[],
  legacyScale?: number,
): RefereeSignalDef {
  return {
    id,
    categoryId,
    packetId,
    fieldName,
    zhLabel,
    packetCode,
    unit,
    precision,
    legacySampleKeys,
    legacyScale,
  };
}

export const REFEREE_SIGNAL_CATALOG: readonly RefereeSignalDef[] = [
  // 0x0001 game_status
  sig('ref.0x0001.game_type', 'referee', '0x0001', 'game_type', '比赛类型', '0x0001', '', 0),
  sig('ref.0x0001.game_progress', 'referee', '0x0001', 'game_progress', '当前比赛阶段', '0x0001', '', 0),
  sig('ref.0x0001.stage_remain_time', 'referee', '0x0001', 'stage_remain_time', '阶段剩余时间', '0x0001', 's', 1),
  sig('ref.0x0001.SyncTimeStamp', 'referee', '0x0001', 'SyncTimeStamp', '同步时间戳', '0x0001', 'ms', 0),

  // 0x0002 game_result
  sig('ref.0x0002.winner', 'referee', '0x0002', 'winner', '获胜方标识', '0x0002', '', 0),

  // 0x0003 game_robot_HP
  sig('ref.0x0003.ally_1_robot_HP', 'referee', '0x0003', 'ally_1_robot_HP', '己方 1 号英雄血量', '0x0003', 'HP', 0),
  sig('ref.0x0003.ally_3_robot_HP', 'referee', '0x0003', 'ally_3_robot_HP', '己方 3 号步兵血量', '0x0003', 'HP', 0),
  sig('ref.0x0003.ally_4_robot_HP', 'referee', '0x0003', 'ally_4_robot_HP', '己方 4 号步兵血量', '0x0003', 'HP', 0),
  sig('ref.0x0003.ally_7_robot_HP', 'referee', '0x0003', 'ally_7_robot_HP', '己方 7 号哨兵血量', '0x0003', 'HP', 0),
  sig('ref.0x0003.damage_difference', 'referee', '0x0003', 'damage_difference', '双方伤害差值', '0x0003', 'HP', 0),
  sig('ref.0x0003.outpost_R_HP', 'referee', '0x0003', 'outpost_R_HP', '红方前哨站血量', '0x0003', 'HP', 0),
  sig('ref.0x0003.outpost_B_HP', 'referee', '0x0003', 'outpost_B_HP', '蓝方前哨站血量', '0x0003', 'HP', 0),
  sig('ref.0x0003.ally_base_HP', 'referee', '0x0003', 'ally_base_HP', '己方基地血量', '0x0003', 'HP', 0, ['red_base_HP']),
  sig('ref.0x0003.enemy_base_HP', 'referee', '0x0003', 'enemy_base_HP', '敌方基地血量', '0x0003', 'HP', 0, ['blue_base_HP']),
  sig('ref.0x0003.ally_control_degree', 'referee', '0x0003', 'ally_control_degree', '己方控制度', '0x0003', '', 0),
  sig('ref.0x0003.enemy_control_degree', 'referee', '0x0003', 'enemy_control_degree', '敌方控制度', '0x0003', '', 0),

  // 0x0101 event_data
  sig('ref.0x0101.event_data', 'referee', '0x0101', 'event_data', '场地事件状态字 1', '0x0101', '', 0),
  sig('ref.0x0101.event_data_2', 'referee', '0x0101', 'event_data_2', '场地事件状态字 2', '0x0101', '', 0),

  // 0x0104 referee_warning
  sig('ref.0x0104.level', 'referee', '0x0104', 'level', '判罚等级', '0x0104', '', 0),
  sig('ref.0x0104.offending_robot_id', 'referee', '0x0104', 'offending_robot_id', '违规机器人 ID', '0x0104', '', 0),
  sig('ref.0x0104.count', 'referee', '0x0104', 'count', '违规次数', '0x0104', '次', 0),

  // 0x0105 dart_info
  sig('ref.0x0105.dart_remaining_time', 'referee', '0x0105', 'dart_remaining_time', '飞镖发射倒计时', '0x0105', 's', 0),
  sig('ref.0x0105.dart_info', 'referee', '0x0105', 'dart_info', '飞镖状态位域', '0x0105', '', 0),
  sig('ref.0x0105.last_target', 'referee', '0x0105', 'last_target', '最近击中目标', '0x0105', '', 0),
  sig('ref.0x0105.target_hits', 'referee', '0x0105', 'target_hits', '目标击中次数', '0x0105', '次', 0),
  sig('ref.0x0105.selected_target', 'referee', '0x0105', 'selected_target', '当前选定目标', '0x0105', '', 0),

  // 0x0201 robot_status
  sig('ref.0x0201.robot_id', 'referee', '0x0201', 'robot_id', '本机器人 ID', '0x0201', '', 0),
  sig('ref.0x0201.robot_level', 'referee', '0x0201', 'robot_level', '机器人等级', '0x0201', 'Lv', 0),
  sig('ref.0x0201.current_HP', 'referee', '0x0201', 'current_HP', '当前血量', '0x0201', 'HP', 0, ['referee.hp']),
  sig('ref.0x0201.maximum_HP', 'referee', '0x0201', 'maximum_HP', '血量上限', '0x0201', 'HP', 0),
  sig('ref.0x0201.shooter_barrel_cooling_value', 'referee', '0x0201', 'shooter_barrel_cooling_value', '枪口每秒冷却值', '0x0201', '/s', 0),
  sig('ref.0x0201.shooter_barrel_heat_limit', 'referee', '0x0201', 'shooter_barrel_heat_limit', '枪口热量上限', '0x0201', '', 0),
  sig('ref.0x0201.chassis_power_limit', 'referee', '0x0201', 'chassis_power_limit', '底盘功率上限', '0x0201', 'W', 1),
  sig('ref.0x0201.bullet_speed_limit', 'referee', '0x0201', 'bullet_speed_limit', '弹速上限', '0x0201', 'm/s', 1),
  sig('ref.0x0201.power_management_gimbal_output', 'referee', '0x0201', 'power_management_gimbal_output', '云台电源输出', '0x0201', '', 0),
  sig('ref.0x0201.power_management_chassis_output', 'referee', '0x0201', 'power_management_chassis_output', '底盘电源输出', '0x0201', '', 0),
  sig('ref.0x0201.power_management_shooter_output', 'referee', '0x0201', 'power_management_shooter_output', '发射机构电源输出', '0x0201', '', 0),

  // 0x0202 power_heat_data
  sig('ref.0x0202.chassis_power', 'referee', '0x0202', 'chassis_power', '底盘实时功率', '0x0202', 'W', 1, ['power.chassis_w']),
  sig('ref.0x0202.buffer_energy', 'referee', '0x0202', 'buffer_energy', '缓冲能量', '0x0202', 'J', 1, ['power.supercap_pct'], 0.6),
  sig('ref.0x0202.chassis_voltage', 'referee', '0x0202', 'chassis_voltage', '底盘输出电压', '0x0202', 'mV', 0),
  sig('ref.0x0202.chassis_current', 'referee', '0x0202', 'chassis_current', '底盘输出电流', '0x0202', 'mA', 0),
  sig(
    'ref.0x0202.shooter_17mm_barrel_heat',
    'referee',
    '0x0202',
    'shooter_17mm_barrel_heat',
    '17mm 枪口热量',
    '0x0202',
    '',
    1,
    ['shooter_17mm_1_barrel_heat', 'referee.heat'],
  ),
  sig('ref.0x0202.shooter_42mm_barrel_heat', 'referee', '0x0202', 'shooter_42mm_barrel_heat', '42mm 枪口热量', '0x0202', '', 1),

  // 0x0203 robot_pos
  sig('ref.0x0203.x', 'referee', '0x0203', 'x', '赛场 X 坐标', '0x0203', 'm', 2),
  sig('ref.0x0203.y', 'referee', '0x0203', 'y', '赛场 Y 坐标', '0x0203', 'm', 2),
  sig('ref.0x0203.angle', 'referee', '0x0203', 'angle', '枪口朝向角度', '0x0203', '°', 1),

  // 0x0204 buff
  sig('ref.0x0204.recovery_buff', 'referee', '0x0204', 'recovery_buff', '回血增益', '0x0204', '%', 0),
  sig('ref.0x0204.cooling_buff', 'referee', '0x0204', 'cooling_buff', '冷却增益', '0x0204', '/s', 1),
  sig('ref.0x0204.defence_buff', 'referee', '0x0204', 'defence_buff', '防御增益', '0x0204', '%', 0),
  sig('ref.0x0204.vulnerability_buff', 'referee', '0x0204', 'vulnerability_buff', '负防御增益', '0x0204', '%', 0),
  sig('ref.0x0204.attack_buff', 'referee', '0x0204', 'attack_buff', '攻击增益', '0x0204', '%', 0),

  // 0x0206 hurt_data
  sig('ref.0x0206.armor_id', 'referee', '0x0206', 'armor_id', '受击装甲板 ID', '0x0206', '', 0),
  sig('ref.0x0206.HP_deduction_reason', 'referee', '0x0206', 'HP_deduction_reason', '扣血原因码', '0x0206', '', 0),
  sig('ref.0x0206.hit_sequence', 'referee', '0x0206', 'hit_sequence', '受击序号', '0x0206', '', 0),
  sig('ref.0x0206.hit_position_x', 'referee', '0x0206', 'hit_position_x', '击中坐标 X', '0x0206', 'mm', 0),
  sig('ref.0x0206.hit_position_y', 'referee', '0x0206', 'hit_position_y', '击中坐标 Y', '0x0206', 'mm', 0),

  // 0x0207 shoot_data
  sig('ref.0x0207.bullet_type', 'referee', '0x0207', 'bullet_type', '弹丸类型', '0x0207', '', 0),
  sig('ref.0x0207.shooter_number', 'referee', '0x0207', 'shooter_number', '发射机构编号', '0x0207', '', 0),
  sig('ref.0x0207.launching_frequency', 'referee', '0x0207', 'launching_frequency', '弹丸射频', '0x0207', 'Hz', 0),
  sig('ref.0x0207.initial_speed', 'referee', '0x0207', 'initial_speed', '弹丸初速', '0x0207', 'm/s', 2),

  // 0x0208 projectile_allowance
  sig('ref.0x0208.projectile_allowance_17mm', 'referee', '0x0208', 'projectile_allowance_17mm', '17mm 允许发弹量', '0x0208', '发', 0),
  sig('ref.0x0208.projectile_allowance_42mm', 'referee', '0x0208', 'projectile_allowance_42mm', '42mm 允许发弹量', '0x0208', '发', 0),
  sig('ref.0x0208.remaining_gold_coin', 'referee', '0x0208', 'remaining_gold_coin', '剩余金币', '0x0208', '枚', 0),
  sig('ref.0x0208.projectile_allowance_fortress', 'referee', '0x0208', 'projectile_allowance_fortress', '堡垒储备发弹量', '0x0208', '发', 0),

  // 0x0209 rfid_status
  sig('ref.0x0209.rfid_status', 'referee', '0x0209', 'rfid_status', 'RFID 状态位域 1', '0x0209', '', 0),
  sig('ref.0x0209.rfid_status_2', 'referee', '0x0209', 'rfid_status_2', 'RFID 状态位域 2', '0x0209', '', 0),

  // 0x020B ground_robot_position
  sig('ref.0x020B.heavyengineer_x', 'referee', '0x020B', 'heavyengineer_x', '己方英雄/重装 X', '0x020B', 'm', 2),
  sig('ref.0x020B.heavyengineer_y', 'referee', '0x020B', 'heavyengineer_y', '己方英雄/重装 Y', '0x020B', 'm', 2),
  sig('ref.0x020B.standard_3_x', 'referee', '0x020B', 'standard_3_x', '己方 3 号步兵 X', '0x020B', 'm', 2),
  sig('ref.0x020B.standard_3_y', 'referee', '0x020B', 'standard_3_y', '己方 3 号步兵 Y', '0x020B', 'm', 2),
  sig('ref.0x020B.standard_4_x', 'referee', '0x020B', 'standard_4_x', '己方 4 号步兵 X', '0x020B', 'm', 2),
  sig('ref.0x020B.standard_4_y', 'referee', '0x020B', 'standard_4_y', '己方 4 号步兵 Y', '0x020B', 'm', 2),

  // 0x020D sentry_info
  sig('ref.0x020D.out_of_combat', 'referee', '0x020D', 'out_of_combat', '脱战状态', '0x020D', '', 0),
  sig('ref.0x020D.free_respawn_ready', 'referee', '0x020D', 'free_respawn_ready', '免费复活就绪', '0x020D', '', 0),
  sig('ref.0x020D.team_ammo_quota_left', 'referee', '0x020D', 'team_ammo_quota_left', '队伍剩余可购弹量', '0x020D', '发', 0),
  sig('ref.0x020D.rune_available', 'referee', '0x020D', 'rune_available', '能量机关可激活', '0x020D', '', 0),

  // 0x0301 robot_interaction_data
  sig('ref.0x0301.data_cmd_id', 'referee', '0x0301', 'data_cmd_id', '子内容 ID', '0x0301', '', 0),
  sig('ref.0x0301.sender_id', 'referee', '0x0301', 'sender_id', '发送者 ID', '0x0301', '', 0),
  sig('ref.0x0301.receiver_id', 'referee', '0x0301', 'receiver_id', '接收者 ID', '0x0301', '', 0),
  sig('ref.0x0301.user_data_length', 'referee', '0x0301', 'user_data_length', '自定义数据长度', '0x0301', 'B', 0),

  // Motors & Actuators
  sig('motor.wheel_left_rpm', 'motor', 'chassis_wheels', 'wheel_left_rpm', '左轮转速', 'MOTOR', 'rpm', 1, ['motor.wheel_l_rpm']),
  sig('motor.wheel_right_rpm', 'motor', 'chassis_wheels', 'wheel_right_rpm', '右轮转速', 'MOTOR', 'rpm', 1, ['motor.wheel_r_rpm']),
  sig('motor.wheel_left_torque_nm', 'motor', 'chassis_wheels', 'wheel_left_torque_nm', '左轮输出扭矩', 'MOTOR', 'N·m', 2),
  sig('motor.wheel_right_torque_nm', 'motor', 'chassis_wheels', 'wheel_right_torque_nm', '右轮输出扭矩', 'MOTOR', 'N·m', 2),
  sig('motor.gimbal_yaw_rad', 'motor', 'gimbal_motors', 'gimbal_yaw_rad', '云台偏航角', 'MOTOR', 'rad', 3, ['motor.gimbal_yaw'], Math.PI / 180),
  sig('motor.gimbal_pitch_rad', 'motor', 'gimbal_motors', 'gimbal_pitch_rad', '云台俯仰角', 'MOTOR', 'rad', 3),
  sig('motor.feeder_rpm', 'motor', 'launcher_motors', 'feeder_rpm', '拨弹电机转速', 'MOTOR', 'rpm', 1),
  sig('motor.friction_wheel_rpm', 'motor', 'launcher_motors', 'friction_wheel_rpm', '摩擦轮转速', 'MOTOR', 'rpm', 0),

  // Battery
  sig('battery.bus_voltage_v', 'battery', 'battery_bus', 'battery_bus_voltage_v', '母线电压', 'BAT', 'V', 2),
  sig('battery.bus_current_a', 'battery', 'battery_bus', 'battery_bus_current_a', '总电流', 'BAT', 'A', 2),
  sig('battery.bus_power_w', 'battery', 'battery_bus', 'battery_bus_power_w', '输出总功率', 'BAT', 'W', 1, ['power.chassis_w']),
  sig('battery.voltage_drop_v', 'battery', 'battery_bus', 'battery_voltage_drop_v', '内阻压降', 'BAT', 'V', 2),

  // Supercapacitor
  sig('cap.energy_pct', 'capacitor', 'supercap_module', 'cap_energy_pct', '剩余电量比例', 'CAP', '%', 1, ['power.supercap_pct']),
  sig('cap.energy_j', 'capacitor', 'supercap_module', 'cap_energy_j', '电容剩余能量', 'CAP', 'J', 1),
  sig('cap.terminal_v', 'capacitor', 'supercap_module', 'cap_terminal_v', '电容端电压', 'CAP', 'V', 2),
  sig('cap.virtual_buffer_j', 'capacitor', 'supercap_module', 'cap_virtual_buffer_j', '虚拟缓冲能量', 'CAP', 'J', 1, ['power.supercap_pct'], 0.6),
  sig('cap.target_power_w', 'capacitor', 'supercap_module', 'cap_target_power_w', '目标功率上限', 'CAP', 'W', 1),
];

export const DEFAULT_SCOPE_SIGNAL_IDS: readonly string[] = [
  'ref.0x0201.current_HP',
  'ref.0x0202.chassis_power',
  'ref.0x0202.buffer_energy',
];

const SIGNAL_BY_ID = new Map<string, RefereeSignalDef>(
  REFEREE_SIGNAL_CATALOG.map((item) => [item.id, item]),
);

const PACKET_BY_ID = new Map<string, ScopePacketDef>(
  SCOPE_PACKETS.map((pkt) => [pkt.id, pkt]),
);

export function getRefereeSignalById(signalId: string): RefereeSignalDef | undefined {
  return SIGNAL_BY_ID.get(signalId);
}

export function getPacketById(packetId: string): ScopePacketDef | undefined {
  return PACKET_BY_ID.get(packetId);
}

export function getPacketsForCategory(categoryId: ScopeCategoryId): ScopePacketDef[] {
  return SCOPE_PACKETS.filter((pkt) => pkt.categoryId === categoryId);
}

export function getSignalsForPacket(packetId: string): RefereeSignalDef[] {
  return REFEREE_SIGNAL_CATALOG.filter((item) => item.packetId === packetId);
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

/** Formats a signal value cleanly for display in the picker and active channel manager. */
export function formatSignalValue(
  value: number | undefined,
  signal: Pick<RefereeSignalDef, 'precision' | 'unit'>,
): string {
  if (value === undefined || !Number.isFinite(value)) return '--';
  const num = value.toFixed(signal.precision);
  return signal.unit ? `${num} ${signal.unit}` : num;
}

/** Derives a complete 2027 Referee + Motor + Battery + Capacitor telemetry map from live MatchSnapshot. */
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

  const effectiveId = robot?.robotId ?? (selectedRobotId > 0 ? selectedRobotId : 3);
  const allyTeam: 'red' | 'blue' = robot?.team ?? (effectiveId >= 100 ? 'blue' : 'red');
  const isHeavy = effectiveId % 100 === 1;

  const hp = robot?.hp ?? rawSample?.['referee.hp'] ?? 200;
  const chassisPower = robot?.chassisPowerWatts ?? rawSample?.['power.chassis_w'] ?? 0;
  const powerLimit = robot?.chassisPowerLimitWatts ?? 60;
  const capRatio =
    robot !== undefined
      ? Math.max(0, Math.min(1, robot.superCapEnergyRatio))
      : rawSample?.['power.supercap_pct'] !== undefined
        ? Math.max(0, Math.min(1, rawSample['power.supercap_pct'] / 100))
        : 1;
  const bufferEnergy = capRatio * 60;
  const heat = robot?.currentHeat ?? rawSample?.['referee.heat'] ?? 0;
  const gold = allyTeam === 'blue' ? (matchSnapshot?.blueGold ?? 0) : (matchSnapshot?.redGold ?? 0);
  const buffOf = (kind: number) => robot?.buffs.find((b) => b.kind === kind)?.value ?? 0;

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
    const runeStage = allyTeam === 'blue' ? matchSnapshot.rune.blueStage : matchSnapshot.rune.redStage;
    eventBits1 |= (runeStage & 3) << (matchSnapshot.rune.isLarge ? 3 : 1);
    for (const z of matchSnapshot.controlZones ?? []) {
      const active = (z.redActive ? 1 : 0) | (z.blueActive ? 2 : 0);
      const owner = z.owner === null || z.owner === 'none' ? 0 : z.owner === allyTeam ? 1 : 2;
      eventBits2 |= ((active | (owner << 2)) << (16 + 4 * z.id)) >>> 0;
    }
  }

  const voltageMv = 24000 - Math.min(1800, chassisPower * 8.5);
  const currentMa = voltageMv > 0 ? (chassisPower * 1_000_000) / voltageMv : 0;
  const voltageV = voltageMv / 1000;
  const currentA = currentMa / 1000;
  const yawDeg = rawSample?.['motor.gimbal_yaw'] ?? 0;
  const yawRad = yawDeg * (Math.PI / 180);
  const headingAngle = ((270 - yawDeg) % 360 + 360) % 360;

  const motorActivity =
    controlSource === 'mcu' && mcuBoards.length > 0
      ? Math.max(0.2, mcuBoards[0].canTxRateHz / 500)
      : Math.max(0, chassisPower / Math.max(1, powerLimit));
  const estWheelRpm = Math.sqrt(Math.max(0, chassisPower)) * 28;
  const estTorqueNm = chassisPower > 0.5 ? Math.min(12, chassisPower / 18) : 0;
  const muzzleSpeed = matchSnapshot?.muzzleSpeedMps ?? (isHeavy ? 16 : 25);

  return {
    ...(rawSample ?? {}),
    // 0x0001 game_status
    game_type: gameType,
    game_progress: matchSnapshot?.stage ?? 0,
    stage_remain_time: matchSnapshot?.phaseRemainingSeconds ?? 0,
    SyncTimeStamp: Math.round(timeSec * 1000),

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
    ally_base_HP: allyTeam === 'blue' ? (matchSnapshot?.blueBaseHp ?? 5000) : (matchSnapshot?.redBaseHp ?? 5000),
    enemy_base_HP: allyTeam === 'blue' ? (matchSnapshot?.redBaseHp ?? 5000) : (matchSnapshot?.blueBaseHp ?? 5000),
    ally_control_degree: allyTeam === 'blue' ? (matchSnapshot?.blueControl ?? 0) : (matchSnapshot?.redControl ?? 0),
    enemy_control_degree: allyTeam === 'blue' ? (matchSnapshot?.redControl ?? 0) : (matchSnapshot?.blueControl ?? 0),

    // 0x0101 event_data
    event_data: eventBits1,
    event_data_2: eventBits2,

    // 0x0104 referee_warning
    level: warnLevel,
    offending_robot_id: warnRobotId,
    count: warnCount,

    // 0x0105 dart_info
    dart_remaining_time: 0,
    dart_info: 0,
    last_target: 0,
    target_hits: 0,
    selected_target: 0,

    // 0x0201 robot_status
    robot_id: effectiveId,
    robot_level: robot?.level ?? 1,
    current_HP: hp,
    maximum_HP: robot?.maxHp ?? 200,
    shooter_barrel_cooling_value: robot?.coolingRate ?? 20,
    shooter_barrel_heat_limit: robot?.heatLimit ?? 100,
    chassis_power_limit: powerLimit,
    bullet_speed_limit: isHeavy ? 16.5 : 25,
    power_management_gimbal_output: robot && !robot.isDisabled ? 1 : 0,
    power_management_chassis_output: robot && !robot.isDisabled && robot.chassisCutSeconds <= 0 ? 1 : 0,
    power_management_shooter_output: robot && !robot.isDisabled && !robot.isHeatLocked ? 1 : 0,

    // 0x0202 power_heat_data
    chassis_power: chassisPower,
    buffer_energy: bufferEnergy,
    chassis_voltage: voltageMv,
    chassis_current: currentMa,
    shooter_17mm_barrel_heat: isHeavy ? 0 : heat,
    shooter_17mm_1_barrel_heat: isHeavy ? 0 : heat,
    shooter_42mm_barrel_heat: isHeavy ? heat : 0,

    // 0x0203 robot_pos
    x: rawSample?.['robot_pos.x'] ?? 0,
    y: rawSample?.['robot_pos.y'] ?? 0,
    angle: headingAngle,

    // 0x0204 buff
    recovery_buff: buffOf(1),
    cooling_buff: buffOf(2),
    defence_buff: buffOf(3),
    vulnerability_buff: buffOf(4),
    attack_buff: buffOf(5),

    // 0x0206 hurt_data
    armor_id: 0,
    HP_deduction_reason: 0,
    hit_sequence: 0,
    hit_position_x: 0,
    hit_position_y: 0,

    // 0x0207 shoot_data
    bullet_type: isHeavy ? 2 : 1,
    shooter_number: isHeavy ? 3 : 1,
    launching_frequency: heat > 0.5 ? Math.round(6 + motorActivity * 8) : 0,
    initial_speed: muzzleSpeed,

    // 0x0208 projectile_allowance
    projectile_allowance_17mm: isHeavy ? 0 : (robot?.ammoRemaining ?? 0),
    projectile_allowance_42mm: isHeavy ? (robot?.ammoRemaining ?? 0) : 0,
    remaining_gold_coin: gold,
    projectile_allowance_fortress: robot?.ammoReserve ?? 0,

    // 0x0209 rfid_status
    rfid_status: robot?.rfidMask1 ?? 0,
    rfid_status_2: robot?.rfidMask2 ?? 0,

    // 0x020B ground_robot_position
    heavyengineer_x: 0,
    heavyengineer_y: 0,
    standard_3_x: 0,
    standard_3_y: 0,
    standard_4_x: 0,
    standard_4_y: 0,

    // 0x020D sentry_info
    out_of_combat: (robot?.outOfCombatSeconds ?? 0) <= 0 ? 1 : 0,
    free_respawn_ready: robot && !robot.isAlive && robot.respawnRemainingSeconds <= 0 ? 1 : 0,
    team_ammo_quota_left: Math.max(0, 750 - Math.max(0, robot?.ammoReserve ?? 0)),
    rune_available:
      (allyTeam === 'blue' ? matchSnapshot?.rune.blueStage : matchSnapshot?.rune.redStage) === 1
        ? 1
        : 0,

    // 0x0301 robot_interaction_data
    data_cmd_id: (matchSnapshot?.customUiGraphics.length ?? 0) > 0 ? 0x0101 : 0,
    sender_id: effectiveId,
    receiver_id: effectiveId + 0x0100,
    user_data_length: matchSnapshot?.customUiGraphics.length ?? 0,

    // Motors & Actuators
    wheel_left_rpm:
      rawSample?.['motor.wheel_l_rpm'] ?? estWheelRpm * (0.98 + 0.04 * Math.sin(timeSec * 3)),
    wheel_right_rpm:
      rawSample?.['motor.wheel_r_rpm'] ?? estWheelRpm * (0.98 - 0.04 * Math.sin(timeSec * 3)),
    wheel_left_torque_nm: estTorqueNm,
    wheel_right_torque_nm: estTorqueNm * 0.98,
    gimbal_yaw_rad: yawRad,
    gimbal_pitch_rad: rawSample?.['gimbal_pitch_rad'] ?? 0,
    feeder_rpm: heat > 0.5 ? 120 + motorActivity * 60 : 0,
    friction_wheel_rpm: robot?.isAlive ? 5800 + Math.round(motorActivity * 400) : 0,

    // Battery
    battery_bus_voltage_v: voltageV,
    battery_bus_current_a: currentA,
    battery_bus_power_w: chassisPower,
    battery_voltage_drop_v: Math.max(0, 24 - voltageV),

    // Supercapacitor
    cap_energy_pct: capRatio * 100,
    cap_energy_j: capRatio * 2000,
    cap_terminal_v: 10 + capRatio * 14,
    cap_virtual_buffer_j: bufferEnergy,
    cap_target_power_w: powerLimit,
  };
}

/** Deterministic demo waveform generator covering all 2027 Referee + Motor + Battery + Capacitor fields. */
export function buildDemoRefereeSample(timeSec: number): OscilloscopeSample {
  const power = 48 + 24 * Math.sin(timeSec * 1.1) + 8 * Math.sin(timeSec * 3.4);
  const buffer = Math.max(12, Math.min(60, 44 + 14 * Math.cos(timeSec * 0.65)));
  const capRatio = buffer / 60;
  const heat = Math.max(0, 45 + 36 * Math.sin(timeSec * 0.85));
  const voltageMv = 24000 - power * 9;
  const currentMa = (power / Math.max(1, voltageMv / 1000)) * 1000;
  return {
    timestampS: timeSec,
    values: {
      game_type: 1,
      game_progress: 4,
      stage_remain_time: Math.max(0, 420 - timeSec),
      SyncTimeStamp: Math.round(timeSec * 1000),
      winner: 0,
      ally_1_robot_HP: Math.max(80, Math.round(250 + 18 * Math.sin(timeSec * 0.25))),
      ally_3_robot_HP: Math.max(40, Math.round(185 + 15 * Math.cos(timeSec * 0.35))),
      ally_4_robot_HP: 200,
      ally_7_robot_HP: 400,
      damage_difference: Math.round(120 + 60 * Math.sin(timeSec * 0.3)),
      outpost_R_HP: 1500,
      outpost_B_HP: 1350,
      ally_base_HP: 5000,
      enemy_base_HP: 4850,
      ally_control_degree: Math.min(100, Math.round(45 + 10 * Math.sin(timeSec * 0.2))),
      enemy_control_degree: 30,
      event_data: 1,
      event_data_2: 0,
      level: 0,
      offending_robot_id: 0,
      count: 0,
      dart_remaining_time: Math.max(0, Math.round(15 - (timeSec % 15))),
      dart_info: 0,
      last_target: 1,
      target_hits: 2,
      selected_target: 2,
      robot_id: 3,
      robot_level: 1,
      current_HP: Math.max(40, Math.round(185 + 15 * Math.cos(timeSec * 0.35))),
      maximum_HP: 200,
      shooter_barrel_cooling_value: 20,
      shooter_barrel_heat_limit: 100,
      chassis_power_limit: 80,
      bullet_speed_limit: 25,
      power_management_gimbal_output: 1,
      power_management_chassis_output: 1,
      power_management_shooter_output: 1,
      chassis_power: power,
      buffer_energy: buffer,
      chassis_voltage: voltageMv,
      chassis_current: currentMa,
      shooter_17mm_barrel_heat: heat,
      shooter_17mm_1_barrel_heat: heat,
      shooter_42mm_barrel_heat: 0,
      x: 14 + 4.5 * Math.cos(timeSec * 0.4),
      y: 7.5 + 2.5 * Math.sin(timeSec * 0.4),
      angle: ((timeSec * 45) % 360 + 360) % 360,
      recovery_buff: 10,
      cooling_buff: 20,
      defence_buff: 25,
      vulnerability_buff: 0,
      attack_buff: 50,
      armor_id: 1,
      HP_deduction_reason: 0,
      hit_sequence: Math.floor(timeSec / 3),
      hit_position_x: 12,
      hit_position_y: -8,
      bullet_type: 1,
      shooter_number: 1,
      launching_frequency: heat > 30 ? 12 : 0,
      initial_speed: 24.4 + 0.35 * Math.sin(timeSec * 1.7),
      projectile_allowance_17mm: Math.max(0, 120 - Math.floor(timeSec * 2)),
      projectile_allowance_42mm: 0,
      remaining_gold_coin: 350,
      projectile_allowance_fortress: 200,
      rfid_status: 1,
      rfid_status_2: 0,
      heavyengineer_x: 11.2,
      heavyengineer_y: 6.4,
      standard_3_x: 14 + 4.5 * Math.cos(timeSec * 0.4),
      standard_3_y: 7.5 + 2.5 * Math.sin(timeSec * 0.4),
      standard_4_x: 16.5,
      standard_4_y: 8.1,
      out_of_combat: 1,
      free_respawn_ready: 0,
      team_ammo_quota_left: 550,
      rune_available: 1,
      data_cmd_id: 0x0101,
      sender_id: 3,
      receiver_id: 0x0103,
      user_data_length: 15,
      wheel_left_rpm: 210 * Math.sin(timeSec * 1.4) + 25 * Math.sin(timeSec * 5.2),
      wheel_right_rpm: 205 * Math.sin(timeSec * 1.4 + 0.3),
      wheel_left_torque_nm: 3.2 * Math.sin(timeSec * 1.4),
      wheel_right_torque_nm: 3.1 * Math.sin(timeSec * 1.4 + 0.3),
      gimbal_yaw_rad: 0.75 * Math.cos(timeSec * 1.1),
      gimbal_pitch_rad: 0.22 * Math.sin(timeSec * 0.9),
      feeder_rpm: heat > 30 ? 180 : 0,
      friction_wheel_rpm: 6200,
      battery_bus_voltage_v: voltageMv / 1000,
      battery_bus_current_a: currentMa / 1000,
      battery_bus_power_w: power,
      battery_voltage_drop_v: (24000 - voltageMv) / 1000,
      cap_energy_pct: capRatio * 100,
      cap_energy_j: capRatio * 2000,
      cap_terminal_v: 10 + capRatio * 14,
      cap_virtual_buffer_j: buffer,
      cap_target_power_w: 80,
    },
  };
}
