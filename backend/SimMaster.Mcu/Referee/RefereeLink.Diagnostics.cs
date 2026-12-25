using System.Buffers.Binary;
using System.Collections.ObjectModel;

namespace SimMaster.Mcu;

public sealed partial class RefereeLink
{
    private sealed class Counter(int command, bool triggered)
    {
        private const long Second = RefereeTransport.TicksPerUs * 1_000_000;
        private readonly Queue<long> recent = new();
        private long? last;
        private double? interval;
        private int dropped;
        private long count;
        private IReadOnlyDictionary<string, double> fields = ReadOnlyDictionary<string, double>.Empty;

        public void Record(ReadOnlySpan<byte> frame, long tail, bool drop = false)
        {
            if (last.HasValue) interval = (tail - last.Value) / (Second / 1000d);
            last = tail;
            recent.Enqueue(tail);
            Prune(tail);
            count++;
            if (drop) dropped++;
            fields = Decode(command, frame[7..^2]).AsReadOnly();
        }

        public RefereeDiagnostic Snapshot(long now)
        {
            Prune(now);
            double hz = 0;
            if (last.HasValue && recent.Count > 1)
                hz = (recent.Count - 1d) * Second / (last.Value - recent.Peek());
            else if (recent.Count == 1 && interval > 0) hz = 1000 / interval.Value;
            return new RefereeDiagnostic(command, fields, hz, (now - last) / (double)Second,
                interval, dropped, triggered, count);
        }

        private void Prune(long now)
        {
            while (recent.TryPeek(out long first) && now - first > Second) recent.Dequeue();
        }
    }

    private static Dictionary<string, double> Decode(int command, ReadOnlySpan<byte> data)
    {
        static int U16(ReadOnlySpan<byte> source, int offset) => BinaryPrimitives.ReadUInt16LittleEndian(source[offset..]);
        static float F32(ReadOnlySpan<byte> source, int offset) => BinaryPrimitives.ReadSingleLittleEndian(source[offset..]);
        var fields = new Dictionary<string, double>();
        switch (command)
        {
            case 0x0001:
                fields["game_type"] = data[0] & 15;
                fields["game_progress"] = data[0] >> 4;
                fields["stage_remain_time"] = U16(data, 1);
                fields["SyncTimeStamp"] = BinaryPrimitives.ReadUInt64LittleEndian(data[3..]);
                break;
            case 0x0002:
                fields["winner"] = data[0];
                break;
            case 0x0003:
                fields["ally_1_robot_HP"] = U16(data, 0);
                fields["ally_3_robot_HP"] = U16(data, 4);
                fields["ally_4_robot_HP"] = U16(data, 6);
                fields["damage_difference"] = BinaryPrimitives.ReadInt16LittleEndian(data[8..]);
                fields["ally_7_robot_HP"] = U16(data, 10);
                fields["outpost_R_HP"] = U16(data, 12);
                fields["ally_base_HP"] = U16(data, 14);
                fields["outpost_B_HP"] = U16(data, 16);
                fields["enemy_base_HP"] = U16(data, 18);
                fields["ally_control_degree"] = U16(data, 20);
                fields["enemy_control_degree"] = U16(data, 22);
                break;
            case 0x0101:
                fields["event_data"] = BinaryPrimitives.ReadUInt32LittleEndian(data);
                fields["event_data_2"] = BinaryPrimitives.ReadUInt32LittleEndian(data[4..]);
                break;
            case 0x0104:
                fields["level"] = data[0];
                fields["offending_robot_id"] = data[1];
                fields["count"] = data[2];
                break;
            case 0x0105:
                fields["dart_remaining_time"] = data[0];
                int dart = U16(data, 1);
                fields["dart_info"] = dart;
                fields["last_target"] = dart & 7;
                fields["target_hits"] = dart >> 3 & 7;
                fields["selected_target"] = dart >> 6 & 7;
                break;
            case 0x0201:
                fields["robot_id"] = data[0];
                fields["robot_level"] = data[1];
                fields["current_HP"] = U16(data, 2);
                fields["maximum_HP"] = U16(data, 4);
                fields["shooter_barrel_cooling_value"] = U16(data, 6);
                fields["shooter_barrel_heat_limit"] = U16(data, 8);
                fields["chassis_power_limit"] = U16(data, 10);
                fields["bullet_speed_limit"] = F32(data, 12);
                fields["power_management_gimbal_output"] = data[16] & 1;
                fields["power_management_chassis_output"] = data[16] >> 1 & 1;
                fields["power_management_shooter_output"] = data[16] >> 2 & 1;
                break;
            case 0x0202:
                fields["buffer_energy"] = U16(data, 8);
                fields["shooter_17mm_barrel_heat"] = U16(data, 10);
                fields["shooter_42mm_barrel_heat"] = U16(data, 12);
                break;
            case 0x0203:
                fields["x"] = F32(data, 0);
                fields["y"] = F32(data, 4);
                fields["angle"] = F32(data, 8);
                break;
            case 0x0204:
                fields["recovery_buff"] = data[0];
                fields["cooling_buff"] = U16(data, 1);
                fields["defence_buff"] = data[3];
                fields["vulnerability_buff"] = data[4];
                fields["attack_buff"] = U16(data, 5);
                break;
            case 0x0206:
                fields["armor_id"] = data[0] & 15;
                fields["HP_deduction_reason"] = data[0] >> 4;
                fields["hit_sequence"] = U16(data, 1);
                fields["hit_position_x"] = BinaryPrimitives.ReadInt16LittleEndian(data[3..]);
                fields["hit_position_y"] = BinaryPrimitives.ReadInt16LittleEndian(data[5..]);
                break;
            case 0x0207:
                fields["bullet_type"] = data[0];
                fields["shooter_number"] = data[1];
                fields["launching_frequency"] = data[2];
                fields["initial_speed"] = F32(data, 3);
                break;
            case 0x0208:
                fields["projectile_allowance_17mm"] = U16(data, 0);
                fields["projectile_allowance_42mm"] = U16(data, 2);
                fields["remaining_gold_coin"] = U16(data, 4);
                fields["projectile_allowance_fortress"] = U16(data, 6);
                break;
            case 0x0209:
                fields["rfid_status"] = BinaryPrimitives.ReadUInt32LittleEndian(data);
                fields["rfid_status_2"] = U16(data, 4);
                break;
            case 0x020B:
                fields["heavyengineer_x"] = F32(data, 0);
                fields["heavyengineer_y"] = F32(data, 4);
                fields["standard_3_x"] = F32(data, 16);
                fields["standard_3_y"] = F32(data, 20);
                fields["standard_4_x"] = F32(data, 24);
                fields["standard_4_y"] = F32(data, 28);
                break;
            case 0x020D:
                uint info = BinaryPrimitives.ReadUInt32LittleEndian(data);
                int mode = U16(data, 4);
                fields["sentry_info"] = info;
                fields["sentry_info_2"] = mode;
                fields["sentry_info_3"] = BinaryPrimitives.ReadUInt64LittleEndian(data[6..]);
                fields["ammo_exchanged"] = info & 2047;
                fields["remote_ammo_orders"] = info >> 11 & 15;
                fields["remote_heal_orders"] = info >> 15 & 15;
                fields["free_respawn_ready"] = info >> 19 & 1;
                fields["instant_respawn_ready"] = info >> 20 & 1;
                fields["instant_respawn_cost"] = info >> 21 & 1023;
                fields["out_of_combat"] = mode & 1;
                fields["team_ammo_quota_left"] = mode >> 1 & 2047;
                fields["stance"] = mode >> 12 & 3;
                fields["rune_available"] = mode >> 14 & 1;
                fields["enhanced"] = mode >> 15;
                fields["attack_seconds"] = data[6];
                fields["defence_seconds"] = data[7];
                fields["movement_seconds"] = data[8];
                fields["enhanced_attack_seconds"] = data[10];
                fields["enhanced_defence_seconds"] = data[11];
                fields["enhanced_movement_seconds"] = data[12];
                break;
            case 0x0301:
                fields["data_cmd_id"] = U16(data, 0);
                fields["sender_id"] = U16(data, 2);
                fields["receiver_id"] = U16(data, 4);
                fields["user_data_length"] = data.Length - 6;
                break;
        }
        return fields;
    }
}
