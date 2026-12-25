using System.Buffers.Binary;
using System.Numerics;

namespace SimMaster.Net;

public readonly record struct PackedRobotPose(
    byte RobotId,
    byte Flags,
    Vector3 PositionMeters,
    Quaternion Orientation,
    Vector3 LinearVelocityMetersPerSecond,
    float AngularVelocityZRadiansPerSecond);

public static class PackedRobotPoseCodec
{
    public const int BaseSize = 22;

    public static byte[] Encode(PackedRobotPose pose)
    {
        var data = new byte[BaseSize];
        data[0] = pose.RobotId;
        var normalized = Quaternion.Normalize(pose.Orientation);
        var components = new[] { normalized.X, normalized.Y, normalized.Z, normalized.W };
        var largestIndex = 0;
        for (var index = 1; index < components.Length; index++)
            if (MathF.Abs(components[index]) > MathF.Abs(components[largestIndex])) largestIndex = index;
        if (components[largestIndex] < 0.0f)
            for (var index = 0; index < components.Length; index++) components[index] = -components[index];
        var flags = (byte)(pose.Flags & 0xCF);
        flags |= (byte)(largestIndex << 4);
        data[1] = flags;

        WriteUInt16(data, 2, QuantizeUnsignedMillimeters(pose.PositionMeters.X));
        WriteUInt16(data, 4, QuantizeUnsignedMillimeters(pose.PositionMeters.Y));
        WriteUInt16(data, 6, QuantizeUnsignedMillimeters(pose.PositionMeters.Z));

        var quaternionOffset = 8;
        var destination = 0;
        for (var index = 0; index < components.Length; index++)
        {
            if (index == largestIndex) continue;
            WriteInt16(data, quaternionOffset + destination * 2, QuantizeSigned(components[index], 1.0f / MathF.Sqrt(2.0f)));
            destination++;
        }

        WriteInt16(data, 14, QuantizeSigned(pose.LinearVelocityMetersPerSecond.X, 32.767f));
        WriteInt16(data, 16, QuantizeSigned(pose.LinearVelocityMetersPerSecond.Y, 32.767f));
        WriteInt16(data, 18, QuantizeSigned(pose.LinearVelocityMetersPerSecond.Z, 32.767f));
        WriteInt16(data, 20, QuantizeSigned(pose.AngularVelocityZRadiansPerSecond, 32.767f));
        return data;
    }

    public static PackedRobotPose Decode(ReadOnlySpan<byte> data)
    {
        if (data.Length < BaseSize) throw new ArgumentException($"Packed robot pose requires {BaseSize} bytes.", nameof(data));
        var flags = data[1];
        var largestIndex = (flags >> 4) & 0x03;
        var components = new float[4];
        var sum = 0.0f;
        var source = 0;
        for (var index = 0; index < components.Length; index++)
        {
            if (index == largestIndex) continue;
            components[index] = ReadInt16(data, 8 + source * 2) / 32767.0f * (1.0f / MathF.Sqrt(2.0f));
            sum += components[index] * components[index];
            source++;
        }
        components[largestIndex] = MathF.Sqrt(MathF.Max(0.0f, 1.0f - sum));
        var orientation = Quaternion.Normalize(new Quaternion(components[0], components[1], components[2], components[3]));
        return new PackedRobotPose(
            data[0],
            flags,
            new Vector3(ReadUInt16(data, 2) / 1000.0f, ReadUInt16(data, 4) / 1000.0f, ReadUInt16(data, 6) / 1000.0f),
            orientation,
            new Vector3(ReadInt16(data, 14) / 1000.0f, ReadInt16(data, 16) / 1000.0f, ReadInt16(data, 18) / 1000.0f),
            ReadInt16(data, 20) / 1000.0f);
    }

    private static ushort QuantizeUnsignedMillimeters(float meters) => (ushort)Math.Clamp(MathF.Round(meters * 1000.0f), 0.0f, ushort.MaxValue);
    private static short QuantizeSigned(float value, float range) => (short)Math.Clamp(MathF.Round(value / range * short.MaxValue), short.MinValue, short.MaxValue);
    private static void WriteUInt16(byte[] data, int offset, ushort value) => BinaryPrimitives.WriteUInt16LittleEndian(data.AsSpan(offset, 2), value);
    private static void WriteInt16(byte[] data, int offset, short value) => BinaryPrimitives.WriteInt16LittleEndian(data.AsSpan(offset, 2), value);
    private static ushort ReadUInt16(ReadOnlySpan<byte> data, int offset) => BinaryPrimitives.ReadUInt16LittleEndian(data.Slice(offset, 2));
    private static short ReadInt16(ReadOnlySpan<byte> data, int offset) => BinaryPrimitives.ReadInt16LittleEndian(data.Slice(offset, 2));
}
