using System.Buffers.Binary;
using System.Numerics;
using SimMaster.Core;
using SimMaster.Referee;

namespace SimMaster.Mcu;

public sealed partial class RefereeLink
{
    private byte[] Payload(int command, RefereeState state, RefereePower supplyState)
    {
        var match = state.Match;
        var unit = state.Unit;
        var phase = match.Phase == MatchPhase.Paused ? match.PausedFromPhase : match.Phase;
        switch (command)
        {
            case 0x0001:
                var status = new byte[11];
                int type = match.Format switch { MatchFormat.Rmul3v3 => 4, MatchFormat.Rmul1v1 => 5, _ => 1 };
                int progress = phase == MatchPhase.Finished ? 5 : (int)phase;
                status[0] = (byte)(type | progress << 4);
                Write16(status, 1, Math.Ceiling(match.RemainingSeconds));
                BinaryPrimitives.WriteUInt64LittleEndian(status.AsSpan(3), state.UnixTimeUs);
                return status;
            case 0x0003:
                var health = new byte[24];
                foreach (var robot in match.Robots)
                {
                    if (robot.Team != state.Team || !robot.IsAlive || !robot.HasEverJoined && !robot.IsOnline) continue;
                    int offset = (robot.RobotId % 100) switch { 1 => 0, 3 => 4, 4 => 6, 7 => 10, _ => -1 };
                    if (offset >= 0) Write16(health, offset, robot.RobotId == state.RobotId ? state.Hp : robot.Hp);
                }
                long difference = state.Allies.DamageDealt - state.Enemies.DamageDealt;
                BinaryPrimitives.WriteInt16LittleEndian(health.AsSpan(8), (short)Math.Clamp(difference, short.MinValue, short.MaxValue));
                Write16(health, 12, match.Red.OutpostHp);
                Write16(health, 14, state.Allies.BaseHp);
                Write16(health, 16, match.Blue.OutpostHp);
                Write16(health, 18, state.Enemies.BaseHp);
                Write16(health, 20, state.Allies.Control);
                Write16(health, 22, state.Enemies.Control);
                return health;
            case 0x0101:
                return Events(state);
            case 0x0104:
                return warning;
            case 0x0105:
                return [state.DartRemainingSeconds, (byte)state.DartInfo, (byte)(state.DartInfo >> 8)];
            case 0x0201:
                var robotStatus = new byte[17];
                robotStatus[0] = (byte)state.RobotId;
                robotStatus[1] = (byte)(unit?.Level ?? 1);
                Write16(robotStatus, 2, state.Hp);
                Write16(robotStatus, 4, unit?.MaxHp ?? state.Hp);
                // Free-roam slots have no referee performance profile. Pair the
                // default heat limit with its cooling rate, preserving real cuts.
                Write16(robotStatus, 6, unit is { HeatLimit: > 0 } ? unit.CoolingPerSecond : 12);
                Write16(robotStatus, 8, state.HeatLimit);
                Write16(robotStatus, 10, supplyState.LimitW);
                BinaryPrimitives.WriteSingleLittleEndian(robotStatus.AsSpan(12), state.Heavy ? 16.5f : 25);
                var ports = supplyState.Ports;
                robotStatus[16] = (byte)((ports.Gimbal ? 1 : 0) | (ports.Chassis ? 2 : 0) | (ports.Shooter ? 4 : 0));
                return robotStatus;
            case 0x0202:
                var power = new byte[14];
                Write16(power, 8, Math.Clamp(supplyState.BufferJ, 0, 60));
                Write16(power, state.Heavy ? 12 : 10, state.Heat);
                return power;
            case 0x0203:
                var position = new byte[12];
                WritePosition(position, 0, state.PositionGltf, match.Format);
                float angle = (270f - state.YawRad * (180f / MathF.PI)) % 360f;
                BinaryPrimitives.WriteSingleLittleEndian(position.AsSpan(8), angle < 0 ? angle + 360 : angle);
                return position;
            case 0x0204:
                return Buffs(unit);
            case 0x0208:
                var supply = new byte[8];
                Write16(supply, state.Heavy ? 2 : 0, unit?.AllowedAmmo ?? 0);
                Write16(supply, 4, state.Allies.Gold);
                Write16(supply, 6, unit?.ReserveAmmo ?? 0);
                return supply;
            case 0x0209:
                var cards = new byte[6];
                ulong mask = phase == MatchPhase.Running ? unit?.RfidMask ?? 0 : 0;
                BinaryPrimitives.WriteUInt32LittleEndian(cards, (uint)mask & 0x7fffffff);
                BinaryPrimitives.WriteUInt16LittleEndian(cards.AsSpan(4), (ushort)(mask >> 32 & 511));
                return cards;
            case 0x020B:
                var allies = new byte[40];
                if (state.PositionsGltf is null) return allies;
                foreach (var (slot, point) in state.PositionsGltf)
                {
                    if ((int)slot / 100 != state.RobotId / 100) continue;
                    int offset = ((int)slot % 100) switch { 1 => 0, 3 => 16, 4 => 24, _ => -1 };
                    if (offset >= 0) WritePosition(allies, offset, point, match.Format);
                }
                return allies;
            case 0x020D:
                var sentry = new byte[14];
                uint info = state.SentryInfo;
                int mode = state.SentryMode;
                if (match.Format == MatchFormat.Rmuc7v7)
                {
                    int quota = Math.Clamp(RefereeTeamSnapshot.RmucAmmoQuota - state.Allies.AmmoPurchased, 0, 2047);
                    mode |= quota << 1;
                }
                if (unit is { Hp: <= 0, IsOnline: true, IsRedCardEjected: false } &&
                    phase != MatchPhase.Finished && match.Format is MatchFormat.Rmuc7v7 or MatchFormat.Rmul3v3)
                {
                    if (unit.RespawnRemainingSeconds <= 0) info |= 1u << 19;
                    if (match.Format == MatchFormat.Rmuc7v7)
                    {
                        int cost = RefereeTeamSnapshot.ImmediateRespawnCost(match.MatchElapsedSeconds, unit.Level);
                        if (match.IsPractice || state.Allies.Gold >= cost) info |= 1u << 20;
                        info |= (uint)Math.Clamp(cost, 0, 1023) << 21;
                    }
                }
                if (unit?.OutOfCombatRemainingSeconds <= 0) mode |= 1;
                if (state.Rune is { Stage: RuneStage.Idle, Opportunities: > 0 }) mode |= 1 << 14;
                BinaryPrimitives.WriteUInt32LittleEndian(sentry, info);
                BinaryPrimitives.WriteUInt16LittleEndian(sentry.AsSpan(4), (ushort)mode);
                BinaryPrimitives.WriteUInt64LittleEndian(sentry.AsSpan(6), state.SentryTimers);
                return sentry;
            default:
                throw new ArgumentOutOfRangeException(nameof(command));
        }
    }

    private static void Write16(byte[] data, int offset, double value) =>
        BinaryPrimitives.WriteUInt16LittleEndian(data.AsSpan(offset),
            (ushort)Math.Clamp(Math.Round(value, MidpointRounding.AwayFromZero), 0, ushort.MaxValue));

    private static void WritePosition(byte[] data, int offset, Vector3 gltf, MatchFormat format)
    {
        // The red supply corner is (+width/2, -depth/2) in arena-centred
        // glTF XZ. +X on the referee map points from red toward blue.
        var (width, depth) = format switch
        {
            MatchFormat.Rmuc7v7 => (28f, 15f),
            MatchFormat.Rmul3v3 => ArenaMapMetadata.GetDimensions(ArenaMapId.Arena3v3),
            MatchFormat.Rmul1v1 => ArenaMapMetadata.GetDimensions(ArenaMapId.Arena1v1),
            _ => ArenaMapMetadata.GetDimensions(ArenaMapId.LabFlat)
        };
        BinaryPrimitives.WriteSingleLittleEndian(data.AsSpan(offset), width / 2 - gltf.X);
        BinaryPrimitives.WriteSingleLittleEndian(data.AsSpan(offset + 4), depth / 2 + gltf.Z);
    }

    private static byte[] Buffs(RobotMatchUnitState? unit)
    {
        var data = new byte[7];
        if (unit is null) return data;
        double heal = 0, defense = 0, vulnerability = 0, attack = 1;
        foreach (var buff in unit.Buffs)
        {
            switch (buff.Kind)
            {
                case RefereeBuffKind.Healing: heal = Math.Max(heal, buff.Value); break;
                case RefereeBuffKind.Defense: defense = Math.Max(defense, buff.Value); break;
                case RefereeBuffKind.Vulnerability: vulnerability = Math.Max(vulnerability, buff.Value); break;
                case RefereeBuffKind.Attack: attack = Math.Max(attack, buff.Value); break;
            }
        }
        data[0] = Percent(heal / Math.Max(1, unit.MaxHp));
        Write16(data, 1, unit.EffectiveCoolingPerSecond - unit.CoolingPerSecond);
        data[3] = Percent(defense);
        data[4] = Percent(vulnerability);
        Write16(data, 5, (attack - 1) * 100);
        return data;

        static byte Percent(double value) => (byte)Math.Clamp(Math.Round(value * 100, MidpointRounding.AwayFromZero), 0, 255);
    }

    private static byte[] Events(RefereeState state)
    {
        var match = state.Match;
        ulong allied = 0, enemy = 0;
        foreach (var robot in match.Robots)
        {
            if (!robot.IsOnline || !robot.IsAlive || robot.IsWeak) continue;
            var activated = robot.RfidMask;
            // 0x0209 reports physical cards. 0x0101 reports activation, including fortress unlocks.
            foreach (var post in match.Territories)
            {
                if (post.Kind != RefereeTerritoryKind.Outpost) continue;
                if (!RefereeTerritorySnapshot.CanActivateFortress(post.Team, post.Controller, robot.Team, match.IsPractice, match.MatchElapsedSeconds))
                    activated &= ~(1UL << (4 + (int)post.Team));
            }
            if (robot.Team == state.Team) allied |= activated;
            else enemy |= activated;
        }
        uint first = (uint)(allied & 1) | (uint)(allied & (1 << 10)) << 7;
        uint second = 0;
        if (state.Rune is { } rune)
        {
            uint stage = rune.Stage switch { RuneStage.Active => 1u, RuneStage.Activating => 2u, _ => 0u };
            first |= stage << (rune.Large ? 3 : 1);
        }
        foreach (var territory in match.Territories)
        {
            int side = (int)territory.Team;
            uint owner = territory.TemporaryOwner == state.Team ? 1u
                : territory.FullOwner == state.Team && territory.TemporaryOwner is null ? 0u : 2u;
            if (territory.Kind == RefereeTerritoryKind.Base)
            {
                first |= Activation(4 + side, owner) << (5 + 3 * side);
                first |= Activation(2 + side, owner) << (11 + 3 * side);
                second |= owner << (2 * side);
            }
            else
            {
                uint hill = owner == 2 ? 3u : territory.HighGroundHolder is null ? 0u
                    : territory.HighGroundHolder == state.Team ? 1u : 2u;
                first |= hill << (18 + 2 * side);
                first |= Activation(8 + side, owner) << (22 + 3 * side);
                first |= owner << (28 + 2 * side);
            }
        }
        foreach (var zone in match.ControlZones)
        {
            uint activity = (zone.RedActive ? 1u : 0u) | (zone.BlueActive ? 2u : 0u);
            if (state.Team == RefereeTeam.Blue && activity is 1 or 2) activity = 3 - activity;
            uint control = zone.Owner is null ? 0u : zone.Owner == state.Team ? 1u : 2u;
            second |= (activity | control << 2) << (16 + 4 * zone.Id);
        }
        var data = new byte[8];
        BinaryPrimitives.WriteUInt32LittleEndian(data, first);
        BinaryPrimitives.WriteUInt32LittleEndian(data.AsSpan(4), second);
        return data;

        uint Activation(int bit, uint owner) => owner == 2 ? 4u
            : (uint)((allied >> bit & 1) | (enemy >> bit & 1) << 1);
    }
}
