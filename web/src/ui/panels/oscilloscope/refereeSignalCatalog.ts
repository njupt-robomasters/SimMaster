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
  ScopeQuantizeRounding,
  ScopeWireType,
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
  hz: number,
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
    hz,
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
 * Every 2027 RoboMaster referee packet uses `中文名 (0xXXXX 英文名)` format
 * and exact discrete downlink Hz schedule matching Native `RefereeLink.cs`.
 */
export const SCOPE_PACKETS: readonly ScopePacketDef[] = [
  // 2027 RoboMaster Referee System Packets (exact protocol order & Hz from Native RefereeLink.cs)
  refPacket('0x0001', '比赛状态数据', 'game_status', 1, '周期 · 1 Hz'),
  refPacket('0x0002', '比赛结果数据', 'game_result', 0, '触发报文', true),
  refPacket('0x0003', '机器人血量数据', 'game_robot_HP', 3, '周期 · 3 Hz'),
  refPacket('0x0101', '场地事件数据', 'event_data', 1, '周期 · 1 Hz'),
  refPacket('0x0104', '裁判警告数据', 'referee_warning', 1, '周期 · 1 Hz'),
  refPacket('0x0105', '飞镖发射相关数据', 'dart_info', 1, '周期 · 1 Hz'),
  refPacket('0x0201', '机器人性能体系数据', 'robot_status', 10, '周期 · 10 Hz'),
  refPacket('0x0202', '实时底盘缓冲能量和射击热量', 'power_heat_data', 10, '周期 · 10 Hz'),
  refPacket('0x0203', '机器人位置数据', 'robot_pos', 1, '周期 · 1 Hz'),
  refPacket('0x0204', '机器人增益数据', 'buff', 3, '周期 · 3 Hz'),
  refPacket('0x0206', '伤害状态数据', 'hurt_data', 0, '触发报文', true),
  refPacket('0x0207', '实时射击数据', 'shoot_data', 0, '触发报文', true),
  refPacket('0x0208', '允许发弹量', 'projectile_allowance', 10, '周期 · 10 Hz'),
  refPacket('0x0209', '机器人 RFID 模块状态', 'rfid_status', 3, '周期 · 3 Hz'),
  refPacket('0x020B', '地面机器人位置数据', 'ground_robot_position', 1, '周期 · 1 Hz'),
  refPacket('0x020D', '哨兵自主决策信息', 'sentry_info', 1, '周期 · 1 Hz'),
  refPacket('0x0301', '机器人交互数据', 'robot_interaction_data', 0, '触发报文', true),

  // Motors & Actuators (real-time continuous)
  groupPacket('chassis_wheels', 'motor', '底盘轮毂电机', 'chassis_wheels', '实时遥测'),
  groupPacket('gimbal_motors', 'motor', '云台电机', 'gimbal_motors', '实时遥测'),
  groupPacket('launcher_motors', 'motor', '拨弹与摩擦轮', 'launcher_motors', '实时遥测'),

  // Battery (real-time continuous)
  groupPacket('battery_bus', 'battery', '动力电池总线', 'battery_bus', '实时遥测'),

  // Supercapacitor (real-time continuous)
  groupPacket('supercap_module', 'capacitor', '双向 DC/DC 与电容模组', 'supercap_module', '实时遥测'),
];

interface SignalExtraOptions {
  quantizeRounding?: ScopeQuantizeRounding;
  bitMask?: number;
  maxValue?: number;
  legacySampleKeys?: readonly string[];
  legacyScale?: number;
}

function sig(
  id: string,
  categoryId: ScopeCategoryId,
  packetId: string,
  fieldName: string,
  zhLabel: string,
  packetCode: string,
  wireType: ScopeWireType,
  unit: string,
  precision: number,
  extra?: SignalExtraOptions,
): RefereeSignalDef {
  return {
    id,
    categoryId,
    packetId,
    fieldName,
    zhLabel,
    packetCode,
    wireType,
    unit,
    precision,
    quantizeRounding: extra?.quantizeRounding,
    bitMask: extra?.bitMask,
    maxValue: extra?.maxValue,
    legacySampleKeys: extra?.legacySampleKeys,
    legacyScale: extra?.legacyScale,
  };
}

export const REFEREE_SIGNAL_CATALOG: readonly RefereeSignalDef[] = [
  // 0x0001 game_status (1 Hz)
  sig('ref.0x0001.game_type', 'referee', '0x0001', 'game_type', '比赛类型', '0x0001', 'uint8', '', 0, { bitMask: 0x0f }),
  sig('ref.0x0001.game_progress', 'referee', '0x0001', 'game_progress', '当前比赛阶段', '0x0001', 'uint8', '', 0, { bitMask: 0x0f }),
  sig('ref.0x0001.stage_remain_time', 'referee', '0x0001', 'stage_remain_time', '阶段剩余时间', '0x0001', 'uint16', 's', 0, { quantizeRounding: 'ceil' }),
  sig('ref.0x0001.SyncTimeStamp', 'referee', '0x0001', 'SyncTimeStamp', '同步时间戳', '0x0001', 'uint64', 'ms', 0, { quantizeRounding: 'trunc' }),

  // 0x0002 game_result (triggered)
  sig('ref.0x0002.winner', 'referee', '0x0002', 'winner', '获胜方标识', '0x0002', 'uint8', '', 0),

  // 0x0003 game_robot_HP (3 Hz)
  sig('ref.0x0003.ally_1_robot_HP', 'referee', '0x0003', 'ally_1_robot_HP', '己方 1 号重装血量', '0x0003', 'uint16', 'HP', 0),
  sig('ref.0x0003.ally_3_robot_HP', 'referee', '0x0003', 'ally_3_robot_HP', '己方 3 号步兵血量', '0x0003', 'uint16', 'HP', 0),
  sig('ref.0x0003.ally_4_robot_HP', 'referee', '0x0003', 'ally_4_robot_HP', '己方 4 号步兵血量', '0x0003', 'uint16', 'HP', 0),
  sig('ref.0x0003.ally_7_robot_HP', 'referee', '0x0003', 'ally_7_robot_HP', '己方 7 号哨兵血量', '0x0003', 'uint16', 'HP', 0),
  sig('ref.0x0003.damage_difference', 'referee', '0x0003', 'damage_difference', '双方伤害差值', '0x0003', 'int16', 'HP', 0),
  sig('ref.0x0003.outpost_R_HP', 'referee', '0x0003', 'outpost_R_HP', '红方前哨站血量', '0x0003', 'uint16', 'HP', 0),
  sig('ref.0x0003.outpost_B_HP', 'referee', '0x0003', 'outpost_B_HP', '蓝方前哨站血量', '0x0003', 'uint16', 'HP', 0),
  sig('ref.0x0003.ally_base_HP', 'referee', '0x0003', 'ally_base_HP', '己方基地血量', '0x0003', 'uint16', 'HP', 0, { legacySampleKeys: ['red_base_HP'] }),
  sig('ref.0x0003.enemy_base_HP', 'referee', '0x0003', 'enemy_base_HP', '敌方基地血量', '0x0003', 'uint16', 'HP', 0, { legacySampleKeys: ['blue_base_HP'] }),
  sig('ref.0x0003.ally_control_degree', 'referee', '0x0003', 'ally_control_degree', '己方控制度', '0x0003', 'uint16', '', 0),
  sig('ref.0x0003.enemy_control_degree', 'referee', '0x0003', 'enemy_control_degree', '敌方控制度', '0x0003', 'uint16', '', 0),

  // 0x0101 event_data (1 Hz)
  sig('ref.0x0101.event_data', 'referee', '0x0101', 'event_data', '场地事件状态字 1', '0x0101', 'uint32', '', 0),
  sig('ref.0x0101.event_data_2', 'referee', '0x0101', 'event_data_2', '场地事件状态字 2', '0x0101', 'uint32', '', 0),

  // 0x0104 referee_warning (1 Hz + immediate on penalty change)
  sig('ref.0x0104.level', 'referee', '0x0104', 'level', '判罚等级', '0x0104', 'uint8', '', 0),
  sig('ref.0x0104.offending_robot_id', 'referee', '0x0104', 'offending_robot_id', '违规机器人 ID', '0x0104', 'uint8', '', 0),
  sig('ref.0x0104.count', 'referee', '0x0104', 'count', '违规次数', '0x0104', 'uint8', '次', 0),

  // 0x0105 dart_info (1 Hz)
  sig('ref.0x0105.dart_remaining_time', 'referee', '0x0105', 'dart_remaining_time', '飞镖发射倒计时', '0x0105', 'uint8', 's', 0),
  sig('ref.0x0105.dart_info', 'referee', '0x0105', 'dart_info', '飞镖状态位域', '0x0105', 'uint16', '', 0),
  sig('ref.0x0105.last_target', 'referee', '0x0105', 'last_target', '最近击中目标', '0x0105', 'uint8', '', 0, { bitMask: 0x03 }),
  sig('ref.0x0105.target_hits', 'referee', '0x0105', 'target_hits', '目标击中次数', '0x0105', 'uint8', '次', 0, { bitMask: 0x07 }),
  sig('ref.0x0105.selected_target', 'referee', '0x0105', 'selected_target', '当前选定目标', '0x0105', 'uint8', '', 0, { bitMask: 0x07 }),

  // 0x0201 robot_status (10 Hz)
  sig('ref.0x0201.robot_id', 'referee', '0x0201', 'robot_id', '本机器人 ID', '0x0201', 'uint8', '', 0),
  sig('ref.0x0201.robot_level', 'referee', '0x0201', 'robot_level', '机器人等级', '0x0201', 'uint8', 'Lv', 0),
  sig('ref.0x0201.current_HP', 'referee', '0x0201', 'current_HP', '当前血量', '0x0201', 'uint16', 'HP', 0, { legacySampleKeys: ['referee.hp'] }),
  sig('ref.0x0201.maximum_HP', 'referee', '0x0201', 'maximum_HP', '血量上限', '0x0201', 'uint16', 'HP', 0),
  sig('ref.0x0201.shooter_barrel_cooling_value', 'referee', '0x0201', 'shooter_barrel_cooling_value', '枪口每秒冷却值', '0x0201', 'uint16', '/s', 0),
  sig('ref.0x0201.shooter_barrel_heat_limit', 'referee', '0x0201', 'shooter_barrel_heat_limit', '枪口热量上限', '0x0201', 'uint16', '', 0),
  sig('ref.0x0201.chassis_power_limit', 'referee', '0x0201', 'chassis_power_limit', '底盘功率上限', '0x0201', 'uint16', 'W', 0),
  sig('ref.0x0201.bullet_speed_limit', 'referee', '0x0201', 'bullet_speed_limit', '弹速上限', '0x0201', 'float32', 'm/s', 1),
  sig('ref.0x0201.power_management_gimbal_output', 'referee', '0x0201', 'power_management_gimbal_output', '云台电源输出', '0x0201', 'bool', '', 0),
  sig('ref.0x0201.power_management_chassis_output', 'referee', '0x0201', 'power_management_chassis_output', '底盘电源输出', '0x0201', 'bool', '', 0),
  sig('ref.0x0201.power_management_shooter_output', 'referee', '0x0201', 'power_management_shooter_output', '发射机构电源输出', '0x0201', 'bool', '', 0),

  // 0x0202 power_heat_data (10 Hz)
  sig('ref.0x0202.chassis_power', 'referee', '0x0202', 'chassis_power', '底盘实时功率', '0x0202', 'float32', 'W', 1, { legacySampleKeys: ['power.chassis_w'] }),
  sig('ref.0x0202.buffer_energy', 'referee', '0x0202', 'buffer_energy', '缓冲能量', '0x0202', 'uint16', 'J', 0, { legacySampleKeys: ['power.supercap_pct'], legacyScale: 0.6 }),
  sig('ref.0x0202.chassis_voltage', 'referee', '0x0202', 'chassis_voltage', '底盘输出电压', '0x0202', 'uint16', 'mV', 0),
  sig('ref.0x0202.chassis_current', 'referee', '0x0202', 'chassis_current', '底盘输出电流', '0x0202', 'uint16', 'mA', 0),
  sig(
    'ref.0x0202.shooter_17mm_barrel_heat',
    'referee',
    '0x0202',
    'shooter_17mm_barrel_heat',
    '17mm 枪口热量',
    '0x0202',
    'uint16',
    '',
    0,
    { legacySampleKeys: ['shooter_17mm_1_barrel_heat', 'referee.heat'] },
  ),
  sig('ref.0x0202.shooter_42mm_barrel_heat', 'referee', '0x0202', 'shooter_42mm_barrel_heat', '42mm 枪口热量', '0x0202', 'uint16', '', 0),

  // 0x0203 robot_pos (1 Hz)
  sig('ref.0x0203.x', 'referee', '0x0203', 'x', '赛场 X 坐标', '0x0203', 'float32', 'm', 2),
  sig('ref.0x0203.y', 'referee', '0x0203', 'y', '赛场 Y 坐标', '0x0203', 'float32', 'm', 2),
  sig('ref.0x0203.angle', 'referee', '0x0203', 'angle', '枪口朝向角度', '0x0203', 'float32', '°', 1),

  // 0x0204 buff (3 Hz)
  sig('ref.0x0204.recovery_buff', 'referee', '0x0204', 'recovery_buff', '回血增益', '0x0204', 'uint8', '%', 0),
  sig('ref.0x0204.cooling_buff', 'referee', '0x0204', 'cooling_buff', '冷却增益', '0x0204', 'uint16', '/s', 0),
  sig('ref.0x0204.defence_buff', 'referee', '0x0204', 'defence_buff', '防御增益', '0x0204', 'uint8', '%', 0),
  sig('ref.0x0204.vulnerability_buff', 'referee', '0x0204', 'vulnerability_buff', '负防御增益', '0x0204', 'uint8', '%', 0),
  sig('ref.0x0204.attack_buff', 'referee', '0x0204', 'attack_buff', '攻击增益', '0x0204', 'uint16', '%', 0),

  // 0x0206 hurt_data (triggered)
  sig('ref.0x0206.armor_id', 'referee', '0x0206', 'armor_id', '受击装甲板 ID', '0x0206', 'uint8', '', 0, { bitMask: 0x0f }),
  sig('ref.0x0206.HP_deduction_reason', 'referee', '0x0206', 'HP_deduction_reason', '扣血原因码', '0x0206', 'uint8', '', 0, { bitMask: 0x0f }),
  sig('ref.0x0206.hit_sequence', 'referee', '0x0206', 'hit_sequence', '受击序号', '0x0206', 'uint16', '', 0),
  sig('ref.0x0206.hit_position_x', 'referee', '0x0206', 'hit_position_x', '击中坐标 X', '0x0206', 'int16', 'mm', 0),
  sig('ref.0x0206.hit_position_y', 'referee', '0x0206', 'hit_position_y', '击中坐标 Y', '0x0206', 'int16', 'mm', 0),

  // 0x0207 shoot_data (triggered)
  sig('ref.0x0207.bullet_type', 'referee', '0x0207', 'bullet_type', '弹丸类型', '0x0207', 'uint8', '', 0),
  sig('ref.0x0207.shooter_number', 'referee', '0x0207', 'shooter_number', '发射机构编号', '0x0207', 'uint8', '', 0),
  sig('ref.0x0207.launching_frequency', 'referee', '0x0207', 'launching_frequency', '弹丸射频', '0x0207', 'uint8', 'Hz', 0),
  sig('ref.0x0207.initial_speed', 'referee', '0x0207', 'initial_speed', '弹丸初速', '0x0207', 'float32', 'm/s', 2),

  // 0x0208 projectile_allowance (10 Hz)
  sig('ref.0x0208.projectile_allowance_17mm', 'referee', '0x0208', 'projectile_allowance_17mm', '17mm 允许发弹量', '0x0208', 'uint16', '发', 0),
  sig('ref.0x0208.projectile_allowance_42mm', 'referee', '0x0208', 'projectile_allowance_42mm', '42mm 允许发弹量', '0x0208', 'uint16', '发', 0),
  sig('ref.0x0208.remaining_gold_coin', 'referee', '0x0208', 'remaining_gold_coin', '剩余金币', '0x0208', 'uint16', '枚', 0),
  sig('ref.0x0208.projectile_allowance_fortress', 'referee', '0x0208', 'projectile_allowance_fortress', '堡垒储备发弹量', '0x0208', 'uint16', '发', 0),

  // 0x0209 rfid_status (3 Hz)
  sig('ref.0x0209.rfid_status', 'referee', '0x0209', 'rfid_status', 'RFID 状态位域 1', '0x0209', 'uint32', '', 0),
  sig('ref.0x0209.rfid_status_2', 'referee', '0x0209', 'rfid_status_2', 'RFID 状态位域 2', '0x0209', 'uint16', '', 0),

  // 0x020B ground_robot_position (1 Hz)
  sig('ref.0x020B.heavyengineer_x', 'referee', '0x020B', 'heavyengineer_x', '己方 1 号重装 X', '0x020B', 'float32', 'm', 2),
  sig('ref.0x020B.heavyengineer_y', 'referee', '0x020B', 'heavyengineer_y', '己方 1 号重装 Y', '0x020B', 'float32', 'm', 2),
  sig('ref.0x020B.standard_3_x', 'referee', '0x020B', 'standard_3_x', '己方 3 号步兵 X', '0x020B', 'float32', 'm', 2),
  sig('ref.0x020B.standard_3_y', 'referee', '0x020B', 'standard_3_y', '己方 3 号步兵 Y', '0x020B', 'float32', 'm', 2),
  sig('ref.0x020B.standard_4_x', 'referee', '0x020B', 'standard_4_x', '己方 4 号步兵 X', '0x020B', 'float32', 'm', 2),
  sig('ref.0x020B.standard_4_y', 'referee', '0x020B', 'standard_4_y', '己方 4 号步兵 Y', '0x020B', 'float32', 'm', 2),

  // 0x020D sentry_info (1 Hz)
  sig('ref.0x020D.out_of_combat', 'referee', '0x020D', 'out_of_combat', '脱战状态', '0x020D', 'bool', '', 0),
  sig('ref.0x020D.free_respawn_ready', 'referee', '0x020D', 'free_respawn_ready', '免费复活就绪', '0x020D', 'bool', '', 0),
  sig('ref.0x020D.team_ammo_quota_left', 'referee', '0x020D', 'team_ammo_quota_left', '队伍剩余可购弹量', '0x020D', 'uint16', '发', 0, { maxValue: 2047 }),
  sig('ref.0x020D.rune_available', 'referee', '0x020D', 'rune_available', '能量机关可激活', '0x020D', 'bool', '', 0),

  // 0x0301 robot_interaction_data (triggered)
  sig('ref.0x0301.data_cmd_id', 'referee', '0x0301', 'data_cmd_id', '子内容 ID', '0x0301', 'uint16', '', 0),
  sig('ref.0x0301.sender_id', 'referee', '0x0301', 'sender_id', '发送者 ID', '0x0301', 'uint16', '', 0),
  sig('ref.0x0301.receiver_id', 'referee', '0x0301', 'receiver_id', '接收者 ID', '0x0301', 'uint16', '', 0),
  sig('ref.0x0301.user_data_length', 'referee', '0x0301', 'user_data_length', '自定义数据长度', '0x0301', 'uint16', 'B', 0),

  // Motors & Actuators (real-time continuous float64)
  sig('motor.chassis_speed_mps', 'motor', 'chassis_wheels', 'chassis_speed_mps', '底盘线速度', 'MOTOR', 'float64', 'm/s', 2, { legacySampleKeys: ['chassis.speed_mps'] }),
  sig('motor.wheel_left_rpm', 'motor', 'chassis_wheels', 'wheel_left_rpm', '左轮转速', 'MOTOR', 'float64', 'rpm', 1, { legacySampleKeys: ['motor.wheel_l_rpm'] }),
  sig('motor.wheel_right_rpm', 'motor', 'chassis_wheels', 'wheel_right_rpm', '右轮转速', 'MOTOR', 'float64', 'rpm', 1, { legacySampleKeys: ['motor.wheel_r_rpm'] }),
  sig('motor.wheel_left_torque_nm', 'motor', 'chassis_wheels', 'wheel_left_torque_nm', '左轮输出扭矩', 'MOTOR', 'float64', 'N·m', 2),
  sig('motor.wheel_right_torque_nm', 'motor', 'chassis_wheels', 'wheel_right_torque_nm', '右轮输出扭矩', 'MOTOR', 'float64', 'N·m', 2),
  sig('motor.gimbal_yaw_rad', 'motor', 'gimbal_motors', 'gimbal_yaw_rad', '云台偏航角', 'MOTOR', 'float64', 'rad', 3, { legacySampleKeys: ['motor.gimbal_yaw'], legacyScale: Math.PI / 180 }),
  sig('motor.gimbal_pitch_rad', 'motor', 'gimbal_motors', 'gimbal_pitch_rad', '云台俯仰角', 'MOTOR', 'float64', 'rad', 3),
  sig('motor.feeder_rpm', 'motor', 'launcher_motors', 'feeder_rpm', '拨弹电机转速', 'MOTOR', 'float64', 'rpm', 1),
  sig('motor.friction_wheel_rpm', 'motor', 'launcher_motors', 'friction_wheel_rpm', '摩擦轮转速', 'MOTOR', 'float64', 'rpm', 0),

  // Battery (real-time continuous float64)
  sig('battery.bus_voltage_v', 'battery', 'battery_bus', 'battery_bus_voltage_v', '母线电压', 'BAT', 'float64', 'V', 2),
  sig('battery.bus_current_a', 'battery', 'battery_bus', 'battery_bus_current_a', '总电流', 'BAT', 'float64', 'A', 2),
  sig('battery.bus_power_w', 'battery', 'battery_bus', 'battery_bus_power_w', '输出总功率', 'BAT', 'float64', 'W', 1, { legacySampleKeys: ['power.chassis_w'] }),
  sig('battery.voltage_drop_v', 'battery', 'battery_bus', 'battery_voltage_drop_v', '内阻压降', 'BAT', 'float64', 'V', 2),

  // Supercapacitor (real-time continuous float64)
  sig('cap.energy_pct', 'capacitor', 'supercap_module', 'cap_energy_pct', '剩余电量比例', 'CAP', 'float64', '%', 1, { legacySampleKeys: ['power.supercap_pct'] }),
  sig('cap.energy_j', 'capacitor', 'supercap_module', 'cap_energy_j', '电容剩余能量', 'CAP', 'float64', 'J', 1),
  sig('cap.terminal_v', 'capacitor', 'supercap_module', 'cap_terminal_v', '电容端电压', 'CAP', 'float64', 'V', 2),
  sig('cap.virtual_buffer_j', 'capacitor', 'supercap_module', 'cap_virtual_buffer_j', '虚拟缓冲能量', 'CAP', 'float64', 'J', 1, { legacySampleKeys: ['power.supercap_pct'], legacyScale: 0.6 }),
  sig('cap.target_power_w', 'capacitor', 'supercap_module', 'cap_target_power_w', '目标功率上限', 'CAP', 'float64', 'W', 1),
];

export const DEFAULT_SCOPE_SIGNAL_IDS: readonly string[] = [];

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

function roundAwayFromZero(value: number): number {
  return value >= 0 ? Math.floor(value + 0.5) : Math.ceil(value - 0.5);
}

/** Returns true for integer/bitfield/bool binary wire types that must never display fractional decimals. */
export function isIntegerWireType(wireType: ScopeWireType): boolean {
  return (
    wireType === 'uint8' ||
    wireType === 'uint16' ||
    wireType === 'uint32' ||
    wireType === 'uint64' ||
    wireType === 'int16' ||
    wireType === 'bitfield' ||
    wireType === 'bool'
  );
}

/**
 * Quantizes a raw numeric value through the exact C binary wire type matching
 * native `RefereeLink.Downlink.cs` (simulating real integer truncation/rounding,
 * range clamping, and IEEE-754 float32 precision loss).
 */
export function quantizeSignalValue(
  value: number,
  signal: Pick<RefereeSignalDef, 'wireType' | 'quantizeRounding' | 'bitMask' | 'maxValue'>,
): number {
  if (!Number.isFinite(value)) return 0;
  const rounded =
    signal.quantizeRounding === 'ceil'
      ? Math.ceil(value)
      : signal.quantizeRounding === 'trunc'
        ? Math.trunc(value)
        : roundAwayFromZero(value);

  let out: number;
  switch (signal.wireType) {
    case 'bool':
      out = value !== 0 ? 1 : 0;
      break;
    case 'uint8':
      out = Math.max(0, Math.min(255, rounded));
      break;
    case 'uint16':
      out = Math.max(0, Math.min(65535, rounded));
      break;
    case 'int16':
      out = Math.max(-32768, Math.min(32767, rounded));
      break;
    case 'uint32':
    case 'bitfield':
      out = Math.max(0, Math.trunc(value)) >>> 0;
      break;
    case 'uint64':
      out = Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.trunc(value)));
      break;
    case 'float32':
      out = Math.fround(value);
      break;
    case 'float64':
    default:
      out = value;
      break;
  }

  if (signal.bitMask !== undefined) {
    out = (out >>> 0) & signal.bitMask;
  }
  if (signal.maxValue !== undefined && out > signal.maxValue) {
    out = signal.maxValue;
  }
  return Object.is(out, -0) ? 0 : out;
}

/** Quantizes all referee fields in a telemetry map in-place into a new object (leaving continuous signals untouched). */
export function quantizeRefereeValues(
  values: Readonly<Record<string, number>>,
): Record<string, number> {
  const out: Record<string, number> = { ...values };
  const wrapper: OscilloscopeSample = { timestampS: 0, values: values as Record<string, number> };
  for (const sigDef of REFEREE_SIGNAL_CATALOG) {
    if (sigDef.categoryId !== 'referee') continue;
    const rawVal = resolveSampleSignalValue(wrapper, sigDef);
    if (rawVal !== undefined) {
      out[sigDef.fieldName] = quantizeSignalValue(rawVal, sigDef);
    }
  }
  return out;
}

/** Formats a signal value cleanly for display in the picker and active channel manager. */
export function formatSignalValue(
  value: number | undefined,
  signal: Pick<RefereeSignalDef, 'precision' | 'unit'> & { wireType?: ScopeWireType },
): string {
  if (value === undefined || !Number.isFinite(value)) return '--';
  const decimals =
    signal.wireType && isIntegerWireType(signal.wireType) ? 0 : signal.precision;
  const num = decimals === 0 ? Math.round(value).toString() : value.toFixed(decimals);
  return signal.unit ? `${num} ${signal.unit}` : num;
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

/** Derives a complete 2027 Referee + Motor + Battery + Capacitor telemetry map from live MatchSnapshot & physics/MCU samples. */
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
    finiteRaw(rawSample, 'initial_speed') ?? matchSnapshot?.muzzleSpeedMps ?? (isHeavy ? 16.5 : 25);

  const effectiveStage =
    matchSnapshot?.stage === 6 && matchSnapshot.pausedFromStage !== undefined
      ? matchSnapshot.pausedFromStage
      : (matchSnapshot?.stage ?? 0);
  const matchFinished = effectiveStage === 5;
  const inMatch = matchSnapshot?.arenaId !== 'lab_flat' && effectiveStage === 4;
  const unitOnlineAndAlive = Boolean(!matchFinished && (!robot || (robot.isAlive && robot.isOnline)));
  const unitFireLocked = Boolean(
    robot && (robot.fireLockRemainingSeconds > 0 || robot.isHeatLocked || robot.weaknessRemainingSeconds > 0),
  );
  const availableAmmo = (robot?.ammoRemaining ?? 0) + (robot?.ammoReserve ?? 0);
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
    bullet_speed_limit: isHeavy ? 16.5 : 25,
    power_management_gimbal_output: unitOnlineAndAlive ? 1 : 0,
    power_management_chassis_output: unitOnlineAndAlive && (robot?.chassisCutSeconds ?? 0) <= 0 ? 1 : 0,
    power_management_shooter_output:
      unitOnlineAndAlive && !unitFireLocked && (!inMatch || availableAmmo > 0) ? 1 : 0,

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

    // Motors & Actuators (real physics / MCU HIL telemetry only)
    chassis_speed_mps: finiteRaw(rawSample, 'chassis_speed_mps', 'chassis.speed_mps') ?? 0,
    wheel_left_rpm: finiteRaw(rawSample, 'wheel_left_rpm', 'motor.wheel_l_rpm') ?? 0,
    wheel_right_rpm: finiteRaw(rawSample, 'wheel_right_rpm', 'motor.wheel_r_rpm') ?? 0,
    wheel_left_torque_nm: finiteRaw(rawSample, 'wheel_left_torque_nm') ?? 0,
    wheel_right_torque_nm: finiteRaw(rawSample, 'wheel_right_torque_nm') ?? 0,
    gimbal_yaw_rad: yawRad,
    gimbal_pitch_rad: pitchRad,
    feeder_rpm: finiteRaw(rawSample, 'feeder_rpm') ?? 0,
    friction_wheel_rpm: finiteRaw(rawSample, 'friction_wheel_rpm') ?? 0,

    // Battery
    battery_bus_voltage_v: voltageV,
    battery_bus_current_a: currentA,
    battery_bus_power_w: chassisPower,
    battery_voltage_drop_v: Math.max(0, 24.0 - voltageV),

    // Supercapacitor
    cap_energy_pct: capRatio * 100,
    cap_energy_j: capEnergyJ,
    cap_terminal_v: capTerminalV,
    cap_virtual_buffer_j: bufferEnergy,
    cap_target_power_w: powerLimit,
  };
}
