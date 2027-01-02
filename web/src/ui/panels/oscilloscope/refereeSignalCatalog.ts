import type { OscilloscopeSample } from '@/contracts';
import { createLanguageTranslator, resolveLanguagePreference, type I18nContextValue, type LanguagePreference } from '@/i18n';
import type {
  RefereeSignalDef,
  ScopeCategoryDef,
  ScopeCategoryId,
  ScopePacketDef,
  ScopeQuantizeRounding,
  ScopeWireType,
} from './oscilloscopeTypes';

export { deriveLiveRefereeValues } from './liveRefereeValues';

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
  { id: 'motor', label: '电机' },
  { id: 'battery', label: '电池母线' },
  { id: 'capacitor', label: '超级电容' },
];

const SCOPE_CATEGORY_KEYS: Readonly<Record<ScopeCategoryId, string>> = {
  referee: 'web.scope.cat.referee',
  motor: 'web.scope.cat.motor',
  battery: 'web.scope.cat.battery',
  capacitor: 'web.scope.cat.capacitor',
};

export function formatScopeCategoryLabel(
  cat: ScopeCategoryDef,
  t: I18nContextValue['t'] = createLanguageTranslator(),
): string {
  return t(SCOPE_CATEGORY_KEYS[cat.id]);
}

export function formatScopePacketDisplayLabel(
  pkt: ScopePacketDef,
  language: LanguagePreference = 'zh-CN',
): string {
  if (resolveLanguagePreference(language) !== 'en-US') return pkt.displayLabel;
  const title = pkt.enName ?? pkt.englishName ?? pkt.zhName;
  if (pkt.packetHex) {
    return pkt.englishName ? `${title} (${pkt.packetHex} ${pkt.englishName})` : `${title} (${pkt.packetHex})`;
  }
  return pkt.englishName && pkt.englishName.toLowerCase() !== title.toLowerCase()
    ? `${title} (${pkt.englishName})`
    : title;
}

export function formatScopePacketCadenceLabel(
  pkt: ScopePacketDef,
  t: I18nContextValue['t'] = createLanguageTranslator(),
): string {
  if (pkt.categoryId !== 'referee') return t('web.scope.cadenceRealtime');
  if (pkt.triggered) return t('web.scope.cadenceTriggered');
  return t('web.scope.cadencePeriodic', pkt.hz ?? 1);
}

export function formatScopeSignalLabel(
  sig: Pick<RefereeSignalDef, 'id' | 'zhLabel' | 'enLabel' | 'fieldName'>,
  language: LanguagePreference = 'zh-CN',
): string {
  if (resolveLanguagePreference(language) !== 'en-US') return sig.zhLabel;
  return sig.enLabel ?? EN_SIGNAL_LABELS[sig.id] ?? sig.fieldName;
}

function refPacket(
  packetHex: string,
  zhName: string,
  enName: string,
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
    enName,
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
  enName: string,
  englishName?: string,
): ScopePacketDef {
  return {
    id,
    categoryId,
    zhName,
    enName,
    englishName,
    displayLabel: englishName ? `${zhName} (${englishName})` : zhName,
    cadenceLabel: '实时遥测',
  };
}

/**
 * Level-2 Selector packets/groups.
 * Every 2027 RoboMaster referee packet uses `中文名 (0xXXXX 英文名)` format
 * and exact discrete downlink Hz schedule matching Native `RefereeLink.cs`.
 */
export const SCOPE_PACKETS: readonly ScopePacketDef[] = [
  // 2027 RoboMaster Referee System Packets (exact protocol order & Hz from Native RefereeLink.cs)
  refPacket('0x0001', '比赛状态数据', 'Game Status', 'game_status', 1, '周期 · 1 Hz'),
  refPacket('0x0002', '比赛结果数据', 'Game Result', 'game_result', 0, '触发报文', true),
  refPacket('0x0003', '机器人血量数据', 'Robot HP', 'game_robot_HP', 3, '周期 · 3 Hz'),
  refPacket('0x0101', '场地事件数据', 'Field Events', 'event_data', 1, '周期 · 1 Hz'),
  refPacket('0x0104', '裁判警告数据', 'Referee Warning', 'referee_warning', 1, '周期 · 1 Hz'),
  refPacket('0x0105', '飞镖发射相关数据', 'Dart Launch Info', 'dart_info', 1, '周期 · 1 Hz'),
  refPacket('0x0201', '机器人性能体系数据', 'Robot Status', 'robot_status', 10, '周期 · 10 Hz'),
  refPacket('0x0202', '实时底盘缓冲能量和射击热量', 'Power & Heat Data', 'power_heat_data', 10, '周期 · 10 Hz'),
  refPacket('0x0203', '机器人位置数据', 'Robot Position', 'robot_pos', 1, '周期 · 1 Hz'),
  refPacket('0x0204', '机器人增益数据', 'Robot Buffs', 'buff', 3, '周期 · 3 Hz'),
  refPacket('0x0206', '伤害状态数据', 'Damage Event', 'hurt_data', 0, '触发报文', true),
  refPacket('0x0207', '实时射击数据', 'Shoot Data', 'shoot_data', 0, '触发报文', true),
  refPacket('0x0208', '允许发弹量', 'Projectile Allowance', 'projectile_allowance', 10, '周期 · 10 Hz'),
  refPacket('0x0209', '机器人 RFID 模块状态', 'RFID Status', 'rfid_status', 3, '周期 · 3 Hz'),
  refPacket('0x020B', '地面机器人位置数据', 'Ground Robot Positions', 'ground_robot_position', 1, '周期 · 1 Hz'),
  refPacket('0x020D', '哨兵自主决策信息', 'Sentry Info', 'sentry_info', 1, '周期 · 1 Hz'),
  refPacket('0x0301', '机器人交互数据', 'Robot Interaction', 'robot_interaction_data', 0, '触发报文', true),

  groupPacket('chassis_wheels', 'motor', '底盘', 'Chassis', 'chassis'),
  groupPacket('gimbal_motors', 'motor', '云台', 'Gimbal', 'gimbal'),
  groupPacket('launcher_motors', 'motor', '发射机构', 'Launcher', 'ammo-booster'),
  groupPacket('battery_bus', 'battery', '电池母线', 'Battery Bus'),
  groupPacket('supercap_module', 'capacitor', '超级电容', 'Supercapacitor'),
];

const EN_SIGNAL_LABELS: Readonly<Record<string, string>> = {
  'ref.0x0001.game_type': 'Game Type',
  'ref.0x0001.game_progress': 'Match Stage',
  'ref.0x0001.stage_remain_time': 'Stage Time Left',
  'ref.0x0001.SyncTimeStamp': 'Sync Timestamp',
  'ref.0x0002.winner': 'Winner Code',
  'ref.0x0003.ally_1_robot_HP': 'Ally #1 Heavy HP',
  'ref.0x0003.ally_3_robot_HP': 'Ally #3 Infantry HP',
  'ref.0x0003.ally_4_robot_HP': 'Ally #4 Infantry HP',
  'ref.0x0003.ally_7_robot_HP': 'Ally #7 Sentry HP',
  'ref.0x0003.damage_difference': 'Damage Differential',
  'ref.0x0003.outpost_R_HP': 'Red Outpost HP',
  'ref.0x0003.outpost_B_HP': 'Blue Outpost HP',
  'ref.0x0003.ally_base_HP': 'Ally Base HP',
  'ref.0x0003.enemy_base_HP': 'Enemy Base HP',
  'ref.0x0003.ally_control_degree': 'Ally Control',
  'ref.0x0003.enemy_control_degree': 'Enemy Control',
  'ref.0x0101.event_data': 'Field Events Word 1',
  'ref.0x0101.event_data_2': 'Field Events Word 2',
  'ref.0x0104.level': 'Penalty Level',
  'ref.0x0104.offending_robot_id': 'Offending Robot ID',
  'ref.0x0104.count': 'Offense Count',
  'ref.0x0105.dart_remaining_time': 'Dart Countdown',
  'ref.0x0105.dart_info': 'Dart Status Bits',
  'ref.0x0105.last_target': 'Last Dart Target',
  'ref.0x0105.target_hits': 'Target Hit Count',
  'ref.0x0105.selected_target': 'Selected Target',
  'ref.0x0201.robot_id': 'Own Robot ID',
  'ref.0x0201.robot_level': 'Robot Level',
  'ref.0x0201.current_HP': 'Current HP',
  'ref.0x0201.maximum_HP': 'Max HP',
  'ref.0x0201.shooter_barrel_cooling_value': 'Barrel Cooling Rate',
  'ref.0x0201.shooter_barrel_heat_limit': 'Barrel Heat Limit',
  'ref.0x0201.chassis_power_limit': 'Chassis Power Limit',
  'ref.0x0201.bullet_speed_limit': 'Projectile Speed Limit',
  'ref.0x0201.power_management_gimbal_output': 'Gimbal Power Rail',
  'ref.0x0201.power_management_chassis_output': 'Chassis Power Rail',
  'ref.0x0201.power_management_shooter_output': 'Shooter Power Rail',
  'ref.0x0202.buffer_energy': 'Buffer Energy',
  'ref.0x0202.shooter_17mm_barrel_heat': '17mm Barrel Heat',
  'ref.0x0202.shooter_42mm_barrel_heat': '42mm Barrel Heat',
  'ref.0x0203.x': 'Arena X Position',
  'ref.0x0203.y': 'Arena Y Position',
  'ref.0x0203.angle': 'Muzzle Heading',
  'ref.0x0204.recovery_buff': 'Healing Buff',
  'ref.0x0204.cooling_buff': 'Cooling Buff',
  'ref.0x0204.defence_buff': 'Defense Buff',
  'ref.0x0204.vulnerability_buff': 'Vulnerability Debuff',
  'ref.0x0204.attack_buff': 'Attack Buff',
  'ref.0x0206.armor_id': 'Hit Armor ID',
  'ref.0x0206.HP_deduction_reason': 'Damage Reason Code',
  'ref.0x0206.hit_sequence': 'Hit Sequence',
  'ref.0x0206.hit_position_x': 'Hit Position X',
  'ref.0x0206.hit_position_y': 'Hit Position Y',
  'ref.0x0207.bullet_type': 'Projectile Type',
  'ref.0x0207.shooter_number': 'Shooter Index',
  'ref.0x0207.launching_frequency': 'Fire Rate',
  'ref.0x0207.initial_speed': 'Muzzle Velocity',
  'ref.0x0208.projectile_allowance_17mm': '17mm Allowance',
  'ref.0x0208.projectile_allowance_42mm': '42mm Allowance',
  'ref.0x0208.remaining_gold_coin': 'Remaining Gold',
  'ref.0x0208.projectile_allowance_fortress': 'Fortress Reserve Ammo',
  'ref.0x0209.rfid_status': 'RFID Status Bits 1',
  'ref.0x0209.rfid_status_2': 'RFID Status Bits 2',
  'ref.0x020B.heavyengineer_x': 'Ally #1 Heavy X',
  'ref.0x020B.heavyengineer_y': 'Ally #1 Heavy Y',
  'ref.0x020B.standard_3_x': 'Ally #3 Infantry X',
  'ref.0x020B.standard_3_y': 'Ally #3 Infantry Y',
  'ref.0x020B.standard_4_x': 'Ally #4 Infantry X',
  'ref.0x020B.standard_4_y': 'Ally #4 Infantry Y',
  'ref.0x020D.out_of_combat': 'Out of Combat',
  'ref.0x020D.free_respawn_ready': 'Free Respawn Ready',
  'ref.0x020D.team_ammo_quota_left': 'Team 17mm Quota Left',
  'ref.0x020D.rune_available': 'Power Rune Available',
  'ref.0x020D.sentry_ammo_purchased': 'Supply Ammo Purchased',
  'ref.0x020D.remote_ammo_orders': 'Remote Ammo Orders',
  'ref.0x020D.remote_heal_orders': 'Remote Heal Orders',
  'ref.0x020D.buy_respawn_ready': 'Instant Respawn Ready',
  'ref.0x020D.buy_respawn_cost': 'Instant Respawn Cost',
  'ref.0x020D.sentry_posture': 'Current Posture',
  'ref.0x020D.posture_enhanced': 'Posture Enhanced',
  'ref.0x020D.attack_remaining': 'Attack Posture Left',
  'ref.0x020D.defence_remaining': 'Defense Posture Left',
  'ref.0x020D.movement_remaining': 'Mobility Posture Left',
  'ref.0x020D.enhanced_attack_remaining': 'Enhanced Attack Left',
  'ref.0x020D.enhanced_defence_remaining': 'Enhanced Defense Left',
  'ref.0x020D.enhanced_movement_remaining': 'Enhanced Mobility Left',
  'ref.0x0301.data_cmd_id': 'Sub-Command ID',
  'ref.0x0301.sender_id': 'Sender ID',
  'ref.0x0301.receiver_id': 'Receiver ID',
  'ref.0x0301.user_data_length': 'Payload Length',
  'motor.chassis_power': 'Chassis Power',
  'motor.chassis_speed_mps': 'Chassis Speed',
  'motor.wheel_left_rad_s': 'Left Wheel Speed',
  'motor.wheel_right_rad_s': 'Right Wheel Speed',
  'motor.wheel_left_torque_nm': 'Left Wheel Torque',
  'motor.wheel_right_torque_nm': 'Right Wheel Torque',
  'motor.gimbal_yaw_rad': 'Gimbal Yaw',
  'motor.gimbal_pitch_rad': 'Gimbal Pitch',
  'motor.feeder_rad_s': 'Feeder Speed',
  'motor.friction_wheel_rad_s': 'Friction Wheel Speed',
  'battery.bus_voltage_v': 'Bus Voltage',
  'battery.bus_current_a': 'Bus Current',
  'battery.bus_power_w': 'Bus Power',
  'battery.voltage_drop_v': 'Internal Voltage Drop',
  'cap.energy_pct': 'Supercap Charge',
  'cap.energy_j': 'Supercap Energy',
  'cap.terminal_v': 'Supercap Voltage',
  'cap.target_power_w': 'Target Power',
};

interface SignalExtraOptions {
  quantizeRounding?: ScopeQuantizeRounding;
  bitMask?: number;
  maxValue?: number;
  legacySampleKeys?: readonly string[];
  legacyScale?: number;
}

function sig(
  id: string,
  categoryId: 'referee',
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

/** Local sample keys identify plot data, not protocol fields. */
function telemetry(
  id: string,
  categoryId: Exclude<ScopeCategoryId, 'referee'>,
  packetId: string,
  fieldName: string,
  zhLabel: string,
  unit: string,
  precision: number,
  extra?: Pick<SignalExtraOptions, 'legacySampleKeys' | 'legacyScale'>,
): RefereeSignalDef {
  return { id, categoryId, packetId, fieldName, zhLabel, unit, precision, ...extra };
}

export const REFEREE_SIGNAL_CATALOG: readonly RefereeSignalDef[] = [
  // 0x0001 game_status (1 Hz)
  sig('ref.0x0001.game_type', 'referee', '0x0001', 'game_type', '比赛类型', '0x0001', 'uint8', '', 0, { bitMask: 0x0f }),
  sig('ref.0x0001.game_progress', 'referee', '0x0001', 'game_progress', '当前比赛阶段', '0x0001', 'uint8', '', 0, { bitMask: 0x0f }),
  sig('ref.0x0001.stage_remain_time', 'referee', '0x0001', 'stage_remain_time', '阶段剩余时间', '0x0001', 'uint16', 's', 0, { quantizeRounding: 'ceil' }),
  sig('ref.0x0001.SyncTimeStamp', 'referee', '0x0001', 'SyncTimeStamp', '同步时间戳', '0x0001', 'uint64', 'µs', 0, { quantizeRounding: 'trunc' }),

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
  sig('ref.0x0105.dart_info', 'referee', '0x0105', 'dart_info', '飞镖状态位域', '0x0105', 'uint16', '', 0, { bitMask: 0x1ff }),
  sig('ref.0x0105.last_target', 'referee', '0x0105', 'last_target', '最近击中目标', '0x0105', 'uint8', '', 0, { bitMask: 0x07 }),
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
  sig('ref.0x0202.buffer_energy', 'referee', '0x0202', 'buffer_energy', '缓冲能量', '0x0202', 'uint16', 'J', 0),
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
  sig('ref.0x020D.team_ammo_quota_left', 'referee', '0x020D', 'team_ammo_quota_left', '队伍剩余可购 17mm 弹量', '0x020D', 'uint16', '发', 0, { maxValue: 2047 }),
  sig('ref.0x020D.rune_available', 'referee', '0x020D', 'rune_available', '能量机关可激活', '0x020D', 'bool', '', 0),
  sig('ref.0x020D.sentry_ammo_purchased', 'referee', '0x020D', 'sentry_ammo_purchased', '补给区累计兑换发弹量', '0x020D', 'uint16', '发', 0, { maxValue: 2047 }),
  sig('ref.0x020D.remote_ammo_orders', 'referee', '0x020D', 'remote_ammo_orders', '远程兑换弹量次数', '0x020D', 'uint8', '次', 0, { maxValue: 15 }),
  sig('ref.0x020D.remote_heal_orders', 'referee', '0x020D', 'remote_heal_orders', '远程兑换血量次数', '0x020D', 'uint8', '次', 0, { maxValue: 15 }),
  sig('ref.0x020D.buy_respawn_ready', 'referee', '0x020D', 'buy_respawn_ready', '立即复活就绪', '0x020D', 'bool', '', 0),
  sig('ref.0x020D.buy_respawn_cost', 'referee', '0x020D', 'buy_respawn_cost', '立即复活花费', '0x020D', 'uint16', '枚', 0, { maxValue: 1023 }),
  sig('ref.0x020D.sentry_posture', 'referee', '0x020D', 'sentry_posture', '当前姿态', '0x020D', 'uint8', '', 0, { maxValue: 3 }),
  sig('ref.0x020D.posture_enhanced', 'referee', '0x020D', 'posture_enhanced', '姿态强化', '0x020D', 'bool', '', 0),
  sig('ref.0x020D.attack_remaining', 'referee', '0x020D', 'attack_remaining', '进攻姿态剩余时长', '0x020D', 'uint8', 's', 0),
  sig('ref.0x020D.defence_remaining', 'referee', '0x020D', 'defence_remaining', '防御姿态剩余时长', '0x020D', 'uint8', 's', 0),
  sig('ref.0x020D.movement_remaining', 'referee', '0x020D', 'movement_remaining', '移动姿态剩余时长', '0x020D', 'uint8', 's', 0),
  sig('ref.0x020D.enhanced_attack_remaining', 'referee', '0x020D', 'enhanced_attack_remaining', '强化进攻姿态剩余时长', '0x020D', 'uint8', 's', 0),
  sig('ref.0x020D.enhanced_defence_remaining', 'referee', '0x020D', 'enhanced_defence_remaining', '强化防御姿态剩余时长', '0x020D', 'uint8', 's', 0),
  sig('ref.0x020D.enhanced_movement_remaining', 'referee', '0x020D', 'enhanced_movement_remaining', '强化移动姿态剩余时长', '0x020D', 'uint8', 's', 0),

  // 0x0301 robot_interaction_data (triggered)
  sig('ref.0x0301.data_cmd_id', 'referee', '0x0301', 'data_cmd_id', '子内容 ID', '0x0301', 'uint16', '', 0),
  sig('ref.0x0301.sender_id', 'referee', '0x0301', 'sender_id', '发送者 ID', '0x0301', 'uint16', '', 0),
  sig('ref.0x0301.receiver_id', 'referee', '0x0301', 'receiver_id', '接收者 ID', '0x0301', 'uint16', '', 0),
  sig('ref.0x0301.user_data_length', 'referee', '0x0301', 'user_data_length', '自定义数据长度', '0x0301', 'uint16', 'B', 0),

  // Motors
  telemetry('motor.chassis_power', 'motor', 'chassis_wheels', 'chassis_power', '底盘实时功率', 'W', 1, { legacySampleKeys: ['power.chassis_w'] }),
  telemetry('motor.chassis_speed_mps', 'motor', 'chassis_wheels', 'chassis_speed_mps', '底盘线速度', 'm/s', 2, { legacySampleKeys: ['chassis.speed_mps'] }),
  telemetry('motor.wheel_left_rad_s', 'motor', 'chassis_wheels', 'wheel_left_rad_s', '左轮转速', 'rad/s', 1),
  telemetry('motor.wheel_right_rad_s', 'motor', 'chassis_wheels', 'wheel_right_rad_s', '右轮转速', 'rad/s', 1),
  telemetry('motor.wheel_left_torque_nm', 'motor', 'chassis_wheels', 'wheel_left_torque_nm', '左轮输出扭矩', 'N·m', 2),
  telemetry('motor.wheel_right_torque_nm', 'motor', 'chassis_wheels', 'wheel_right_torque_nm', '右轮输出扭矩', 'N·m', 2),
  telemetry('motor.gimbal_yaw_rad', 'motor', 'gimbal_motors', 'gimbal_yaw_rad', '云台偏航角', 'rad', 3, { legacySampleKeys: ['motor.gimbal_yaw'], legacyScale: Math.PI / 180 }),
  telemetry('motor.gimbal_pitch_rad', 'motor', 'gimbal_motors', 'gimbal_pitch_rad', '云台俯仰角', 'rad', 3),
  telemetry('motor.feeder_rad_s', 'motor', 'launcher_motors', 'feeder_rad_s', '拨弹电机转速', 'rad/s', 1),
  telemetry('motor.friction_wheel_rad_s', 'motor', 'launcher_motors', 'friction_wheel_rad_s', '摩擦轮转速', 'rad/s', 1),

  // Battery
  telemetry('battery.bus_voltage_v', 'battery', 'battery_bus', 'battery_bus_voltage_v', '母线电压', 'V', 2),
  telemetry('battery.bus_current_a', 'battery', 'battery_bus', 'battery_bus_current_a', '母线电流', 'A', 2),
  telemetry('battery.bus_power_w', 'battery', 'battery_bus', 'battery_bus_power_w', '母线功率', 'W', 1, { legacySampleKeys: ['power.chassis_w'] }),
  telemetry('battery.voltage_drop_v', 'battery', 'battery_bus', 'battery_voltage_drop_v', '内阻压降', 'V', 2),

  // Supercapacitor
  telemetry('cap.energy_pct', 'capacitor', 'supercap_module', 'cap_energy_pct', '电容电量', '%', 1, { legacySampleKeys: ['power.supercap_pct'] }),
  telemetry('cap.energy_j', 'capacitor', 'supercap_module', 'cap_energy_j', '电容能量', 'J', 1),
  telemetry('cap.terminal_v', 'capacitor', 'supercap_module', 'cap_terminal_v', '电容电压', 'V', 2),
  telemetry('cap.target_power_w', 'capacitor', 'supercap_module', 'cap_target_power_w', '目标功率', 'W', 1),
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

const EN_UNIT_MAP: Readonly<Record<string, string>> = {
  '次': '',
  '发': 'rds',
  '枚': 'G',
};

/** Formats a signal value cleanly for display in the picker and active channel manager. */
export function formatSignalValue(
  value: number | undefined,
  signal: Pick<RefereeSignalDef, 'precision' | 'unit'> & { wireType?: ScopeWireType },
  language: LanguagePreference = 'zh-CN',
): string {
  if (value === undefined || !Number.isFinite(value)) return '--';
  const decimals =
    signal.wireType && isIntegerWireType(signal.wireType) ? 0 : signal.precision;
  const num = decimals === 0 ? Math.round(value).toString() : value.toFixed(decimals);
  const resolvedUnit =
    resolveLanguagePreference(language) === 'en-US' && Object.prototype.hasOwnProperty.call(EN_UNIT_MAP, signal.unit)
      ? EN_UNIT_MAP[signal.unit]
      : signal.unit;
  return resolvedUnit ? `${num} ${resolvedUnit}` : num;
}
