import { describe, expect, it } from 'vitest';
import { applyRefereeFrames } from '../ScopeRefereeFrames';
import { serialFrame, serialFrames } from './scopeFrameFixtures';

describe('2027 HIL wire capture', () => {
  it('decodes all 17 packets at the documented offsets, including reserved holes and signed fields', () => {
    const fields = applyRefereeFrames({}, serialFrames);
    expect(fields).toEqual({
      game_type: 1, game_progress: 4, stage_remain_time: 16, SyncTimeStamp: 1_798_743_581_170_376, winner: 2,
      ally_1_robot_HP: 123, ally_3_robot_HP: 0, ally_4_robot_HP: 180, ally_7_robot_HP: 357,
      damage_difference: -68, outpost_R_HP: 900, outpost_B_HP: 300, ally_base_HP: 4350, enemy_base_HP: 3900,
      ally_control_degree: 46, enemy_control_degree: 57, event_data: 0x88310400, event_data_2: 8,
      level: 1, offending_robot_id: 0, count: 2,
      dart_remaining_time: 2, dart_info: 0x126, last_target: 6, target_hits: 4, selected_target: 4,
      robot_id: 7, robot_level: 2, current_HP: 357, maximum_HP: 400, shooter_barrel_cooling_value: 20,
      shooter_barrel_heat_limit: 97, chassis_power_limit: 96, bullet_speed_limit: 25,
      power_management_gimbal_output: 1, power_management_chassis_output: 1, power_management_shooter_output: 1,
      buffer_energy: 42, shooter_17mm_barrel_heat: 43, shooter_42mm_barrel_heat: 0,
      x: 10, y: 1.5, angle: 180, recovery_buff: 10, cooling_buff: 40, defence_buff: 25,
      vulnerability_buff: 30, attack_buff: 50,
      armor_id: 3, HP_deduction_reason: 0, hit_sequence: 2, hit_position_x: 72, hit_position_y: 44,
      bullet_type: 1, shooter_number: 1, launching_frequency: 13, initial_speed: 23.25,
      projectile_allowance_17mm: 83, projectile_allowance_42mm: 0,
      remaining_gold_coin: 685, projectile_allowance_fortress: 103, rfid_status: 5, rfid_status_2: 257,
      heavyengineer_x: 0, heavyengineer_y: 0, standard_3_x: 0, standard_3_y: 0, standard_4_x: 0, standard_4_y: 0,
      sentry_ammo_purchased: 107, remote_ammo_orders: 3, remote_heal_orders: 8, free_respawn_ready: 0,
      buy_respawn_ready: 1, buy_respawn_cost: 485, out_of_combat: 1, team_ammo_quota_left: 850,
      sentry_posture: 2, rune_available: 1, posture_enhanced: 1,
      attack_remaining: 2, defence_remaining: 90, movement_remaining: 0,
      enhanced_attack_remaining: 12, enhanced_defence_remaining: 1, enhanced_movement_remaining: 15,
      data_cmd_id: 0x120, sender_id: 7, receiver_id: 0x8080, user_data_length: 4,
    });
  });

  it('retains the previous sample across receive gaps and discards damaged frames', () => {
    const packet = serialFrame(0x0206);
    const first = applyRefereeFrames({}, [packet]);
    expect(first).toMatchObject({ hit_sequence: 1, armor_id: 1, hit_position_x: -22, hit_position_y: 33 });
    const badHeader = packet.slice();
    badHeader[4] ^= 1;
    const badBody = packet.slice();
    badBody[10] ^= 1;
    expect(applyRefereeFrames(first, [[], packet.slice(1), packet.slice(0, -1), badHeader, badBody])).toBe(first);
    const later = applyRefereeFrames(first, serialFrames);
    expect(later.hit_sequence).toBe(2);
    expect(first.hit_sequence).toBe(1);
    expect(first).not.toHaveProperty('current_HP');
    expect(applyRefereeFrames(later, [])).toBe(later);
  });
});
