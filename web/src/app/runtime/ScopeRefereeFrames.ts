import { dartFields } from '@/sim/diagnostics/ScopeRefereeFields';

const lengths = new Map([
  [0x0001, 11], [0x0002, 1], [0x0003, 24], [0x0101, 8], [0x0104, 3], [0x0105, 3],
  [0x0201, 17], [0x0202, 14], [0x0203, 12], [0x0204, 7], [0x0206, 7], [0x0207, 7],
  [0x0208, 8], [0x0209, 6], [0x020b, 40], [0x020d, 14],
]);

function checksum(bytes: Uint8Array, size: number, initial: number, polynomial: number) {
  let value = initial;
  for (let offset = 0; offset < size; offset++) {
    value ^= bytes[offset];
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) * polynomial);
  }
  return value;
}

/** Decode complete 2027 frames, never projecting HIL fields from the current browser snapshot. */
function decode(frame: readonly number[]): Record<string, number> | undefined {
  if (frame.length < 9 || frame.length > 127 || frame[0] !== 0xa5) return;
  const bytes = Uint8Array.from(frame);
  const wire = new DataView(bytes.buffer);
  const length = wire.getUint16(1, true);
  const cmd = wire.getUint16(5, true);
  if (length + 9 !== bytes.length || (cmd === 0x0301 ? length < 6 : lengths.get(cmd) !== length)) return;
  if (checksum(bytes, 4, 0xff, 0x8c) !== bytes[4] ||
      checksum(bytes, length + 7, 0xffff, 0x8408) !== wire.getUint16(length + 7, true)) return;

  const data = new DataView(bytes.buffer, 7, length);
  const u8 = (at: number) => data.getUint8(at);
  const u16 = (at: number) => data.getUint16(at, true);
  const i16 = (at: number) => data.getInt16(at, true);
  const u32 = (at: number) => data.getUint32(at, true);
  const f32 = (at: number) => data.getFloat32(at, true);
  switch (cmd) {
    case 0x0001: return {
      game_type: u8(0) & 15, game_progress: u8(0) >>> 4,
      stage_remain_time: u16(1), SyncTimeStamp: Number(data.getBigUint64(3, true)),
    };
    case 0x0002: return { winner: u8(0) };
    case 0x0003: return {
      ally_1_robot_HP: u16(0), ally_3_robot_HP: u16(4), ally_4_robot_HP: u16(6),
      damage_difference: i16(8), ally_7_robot_HP: u16(10),
      outpost_R_HP: u16(12), ally_base_HP: u16(14), outpost_B_HP: u16(16), enemy_base_HP: u16(18),
      ally_control_degree: u16(20), enemy_control_degree: u16(22),
    };
    case 0x0101: return { event_data: u32(0), event_data_2: u32(4) };
    case 0x0104: return { level: u8(0), offending_robot_id: u8(1), count: u8(2) };
    case 0x0105: return dartFields(u8(0), u16(1));
    case 0x0201: return {
      robot_id: u8(0), robot_level: u8(1), current_HP: u16(2), maximum_HP: u16(4),
      shooter_barrel_cooling_value: u16(6), shooter_barrel_heat_limit: u16(8),
      chassis_power_limit: u16(10), bullet_speed_limit: f32(12),
      power_management_gimbal_output: u8(16) & 1, power_management_chassis_output: (u8(16) >>> 1) & 1,
      power_management_shooter_output: (u8(16) >>> 2) & 1,
    };
    case 0x0202: return {
      buffer_energy: u16(8), shooter_17mm_barrel_heat: u16(10), shooter_42mm_barrel_heat: u16(12),
    };
    case 0x0203: return { x: f32(0), y: f32(4), angle: f32(8) };
    case 0x0204: return {
      recovery_buff: u8(0), cooling_buff: u16(1), defence_buff: u8(3),
      vulnerability_buff: u8(4), attack_buff: u16(5),
    };
    case 0x0206: return {
      armor_id: u8(0) & 15, HP_deduction_reason: u8(0) >>> 4, hit_sequence: u16(1),
      hit_position_x: i16(3), hit_position_y: i16(5),
    };
    case 0x0207: return {
      bullet_type: u8(0), shooter_number: u8(1), launching_frequency: u8(2), initial_speed: f32(3),
    };
    case 0x0208: return {
      projectile_allowance_17mm: u16(0), projectile_allowance_42mm: u16(2),
      remaining_gold_coin: u16(4), projectile_allowance_fortress: u16(6),
    };
    case 0x0209: return { rfid_status: u32(0) & 0x7fffffff, rfid_status_2: u16(4) & 0x1ff };
    case 0x020b: return {
      heavyengineer_x: f32(0), heavyengineer_y: f32(4), standard_3_x: f32(16),
      standard_3_y: f32(20), standard_4_x: f32(24), standard_4_y: f32(28),
    };
    case 0x020d: {
      const info = u32(0);
      const mode = u16(4);
      return {
        sentry_ammo_purchased: info & 2047, remote_ammo_orders: (info >>> 11) & 15,
        remote_heal_orders: (info >>> 15) & 15, free_respawn_ready: (info >>> 19) & 1,
        buy_respawn_ready: (info >>> 20) & 1, buy_respawn_cost: (info >>> 21) & 1023,
        out_of_combat: mode & 1, team_ammo_quota_left: (mode >>> 1) & 2047,
        sentry_posture: (mode >>> 12) & 3, rune_available: (mode >>> 14) & 1,
        posture_enhanced: mode >>> 15, attack_remaining: u8(6), defence_remaining: u8(7),
        movement_remaining: u8(8), enhanced_attack_remaining: u8(10),
        enhanced_defence_remaining: u8(11), enhanced_movement_remaining: u8(12),
      };
    }
    case 0x0301: return {
      data_cmd_id: u16(0), sender_id: u16(2), receiver_id: u16(4), user_data_length: length - 6,
    };
  }
}

/** Reuse unchanged values between serial arrivals. Each recorded tick retains its own immutable view. */
export function applyRefereeFrames(previous: Record<string, number>, frames: readonly number[][]) {
  let next = previous;
  for (const frame of frames) {
    const update = decode(frame);
    if (!update) continue;
    if (next === previous) next = { ...previous };
    Object.assign(next, update);
  }
  return next;
}
