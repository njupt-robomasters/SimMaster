using System.Buffers.Binary;
using System.Numerics;
using System.Threading.Channels;
using SimMaster.Core;

namespace SimMaster.Sensors;

/// <summary>Single Livox MID-360 return in the sensor local frame (SI meters, Z-up).</summary>
public readonly record struct Mid360Point(
    float X,
    float Y,
    float Z,
    byte Reflectivity = 100,
    byte Tag = 0)
{
    public bool IsEmpty => X == 0f && Y == 0f && Z == 0f;

    public static Mid360Point FromVector3(Vector3 point, byte reflectivity = 100, byte tag = 0) =>
        new(point.X, point.Y, point.Z, point == Vector3.Zero ? (byte)0 : reflectivity, tag);
}

/// <summary>Point-cloud scan batch in sensor-local SI meters, Z-up. Timestamp denotes the first return.</summary>
public sealed record Mid360Scan(int Index, long TimestampNs, Mid360Point[] Points);

/// <summary>MID-360 built-in IMU sample in sensor-local frame (rad/s and m/s^2 specific force).</summary>
public readonly record struct Mid360Imu(int Index, long TimestampNs, Vector3 AngularVelocity, Vector3 SpecificForce);

/// <summary>Physics-agnostic producer abstraction consumed by <see cref="Mid360Bridge"/>.</summary>
public interface IMid360Source : IDisposable
{
    IReadOnlyList<RobotMount> Sensors { get; }
    ChannelReader<Mid360Scan> Scans { get; }
    ChannelReader<Mid360Imu> Imu { get; }
}

/// <summary>Parsed 32-byte little-endian SMLD binary point-cloud header.</summary>
public readonly record struct Mid360BinaryHeader(
    uint Magic,
    uint Flags,
    uint SensorIndex,
    uint PointCount,
    ulong TimestampNs,
    uint Seq,
    uint PayloadLength);

/// <summary>
/// Parses and encodes 32-byte little-endian SMLD ("SimMaster LiDAR") binary frames
/// streamed over WebSocket from the frontend raycaster into <see cref="Mid360Feed"/>.
/// Header layout:
///  0..3:   uint32 magic = 0x534D4C44 ("SMLD")
///  4..7:   uint32 flags (0 = XYZ float32[3] 12B/pt, 1 = XYZ float32[3] + reflectivity u8 + tag u8 + pad u16 16B/pt)
///  8..11:  uint32 sensorIndex
///  12..15: uint32 pointCount
///  16..23: uint64 timestampNs
///  24..27: uint32 seq
///  28..31: uint32 payloadLength
///  32..end: packed point entries
/// </summary>
public static class Mid360BinaryFrameParser
{
    public const uint Magic = 0x534D4C44u; // "SMLD"
    public const int HeaderBytes = 32;
    public const uint FlagsXyzFloat32 = 0;
    public const uint FlagsXyzReflectivityTag = 1;
    public const int MaxPointsPerFrame = 250_000;

    public static bool TryParse(
        ReadOnlySpan<byte> frame,
        out Mid360BinaryHeader header,
        out Mid360Point[] points,
        out string? error)
    {
        header = default;
        points = [];

        if (frame.Length < HeaderBytes)
        {
            error = $"SMLD frame too short ({frame.Length} < {HeaderBytes} bytes).";
            return false;
        }

        var magic = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(0, 4));
        if (magic != Magic)
        {
            error = $"Invalid SMLD magic 0x{magic:X8}, expected 0x{Magic:X8}.";
            return false;
        }

        var flags = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(4, 4));
        if (flags is not (FlagsXyzFloat32 or FlagsXyzReflectivityTag))
        {
            error = $"Unsupported SMLD flags {flags}.";
            return false;
        }

        var sensorIndex = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(8, 4));
        var pointCount = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(12, 4));
        var timestampNs = BinaryPrimitives.ReadUInt64LittleEndian(frame.Slice(16, 8));
        var seq = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(24, 4));
        var payloadLength = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(28, 4));

        if (pointCount > MaxPointsPerFrame)
        {
            error = $"SMLD point count {pointCount} exceeds maximum {MaxPointsPerFrame}.";
            return false;
        }

        int stride = flags == FlagsXyzReflectivityTag ? 16 : 12;
        long expectedPayload = (long)pointCount * stride;
        if (payloadLength < expectedPayload)
        {
            error = $"SMLD payload length {payloadLength} smaller than required {expectedPayload} bytes for {pointCount} points.";
            return false;
        }

        long available = frame.Length - HeaderBytes;
        if (payloadLength > available)
        {
            error = $"SMLD payload truncated: header claims {payloadLength} bytes, only {available} available.";
            return false;
        }

        var payload = frame.Slice(HeaderBytes, (int)expectedPayload);
        var parsed = pointCount == 0 ? [] : new Mid360Point[pointCount];
        for (int i = 0; i < parsed.Length; i++)
        {
            int off = i * stride;
            float x = BinaryPrimitives.ReadSingleLittleEndian(payload.Slice(off, 4));
            float y = BinaryPrimitives.ReadSingleLittleEndian(payload.Slice(off + 4, 4));
            float z = BinaryPrimitives.ReadSingleLittleEndian(payload.Slice(off + 8, 4));
            if (!float.IsFinite(x) || !float.IsFinite(y) || !float.IsFinite(z))
            {
                parsed[i] = default;
                continue;
            }
            if (flags == FlagsXyzReflectivityTag)
            {
                parsed[i] = new Mid360Point(x, y, z, payload[off + 12], payload[off + 13]);
            }
            else
            {
                byte refl = (x == 0f && y == 0f && z == 0f) ? (byte)0 : (byte)100;
                parsed[i] = new Mid360Point(x, y, z, refl, 0);
            }
        }

        header = new Mid360BinaryHeader(magic, flags, sensorIndex, pointCount, timestampNs, seq, payloadLength);
        points = parsed;
        error = null;
        return true;
    }

    public static byte[] Encode(
        uint sensorIndex,
        ulong timestampNs,
        uint seq,
        ReadOnlySpan<Mid360Point> points,
        bool includeReflectivity = true)
    {
        uint flags = includeReflectivity ? FlagsXyzReflectivityTag : FlagsXyzFloat32;
        int stride = includeReflectivity ? 16 : 12;
        int payloadLength = checked(points.Length * stride);
        var packet = new byte[HeaderBytes + payloadLength];

        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(0, 4), Magic);
        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(4, 4), flags);
        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(8, 4), sensorIndex);
        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(12, 4), (uint)points.Length);
        BinaryPrimitives.WriteUInt64LittleEndian(packet.AsSpan(16, 8), timestampNs);
        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(24, 4), seq);
        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(28, 4), (uint)payloadLength);

        for (int i = 0; i < points.Length; i++)
        {
            int off = HeaderBytes + i * stride;
            var pt = points[i];
            BinaryPrimitives.WriteSingleLittleEndian(packet.AsSpan(off, 4), pt.X);
            BinaryPrimitives.WriteSingleLittleEndian(packet.AsSpan(off + 4, 4), pt.Y);
            BinaryPrimitives.WriteSingleLittleEndian(packet.AsSpan(off + 8, 4), pt.Z);
            if (includeReflectivity)
            {
                packet[off + 12] = pt.Reflectivity;
                packet[off + 13] = pt.Tag;
            }
        }

        return packet;
    }
}

/// <summary>
/// Thread-safe, physics-decoupled point-cloud and IMU feed for <see cref="Mid360Bridge"/>.
/// Accepts scans pushed from frontend WebSocket SMLD binary frames or any optional local producer.
/// </summary>
public sealed class Mid360Feed : IMid360Source
{
    private static readonly RobotMount DefaultMount = new(
        "mid360",
        "base_link",
        Vector3.Zero,
        Vector3.Zero);

    private readonly Channel<Mid360Scan> scans;
    private readonly Channel<Mid360Imu> imu;
    private int disposed;

    public IReadOnlyList<RobotMount> Sensors { get; }
    public ChannelReader<Mid360Scan> Scans => scans.Reader;
    public ChannelReader<Mid360Imu> Imu => imu.Reader;

    public Mid360Feed(IReadOnlyList<RobotMount>? sensors = null)
    {
        Sensors = sensors is { Count: > 0 } ? sensors.ToArray() : [DefaultMount];
        scans = Channel.CreateBounded<Mid360Scan>(new BoundedChannelOptions(Math.Max(4, Sensors.Count * 4))
        {
            FullMode = BoundedChannelFullMode.DropOldest
        });
        imu = Channel.CreateBounded<Mid360Imu>(new BoundedChannelOptions(Math.Max(200, Sensors.Count * 200))
        {
            FullMode = BoundedChannelFullMode.DropOldest
        });
    }

    public bool TryPublishScan(int sensorIndex, long timestampNs, ReadOnlySpan<Mid360Point> points)
    {
        if (Volatile.Read(ref disposed) != 0) return false;
        if ((uint)sensorIndex >= (uint)Sensors.Count || points.IsEmpty) return false;
        return scans.Writer.TryWrite(new Mid360Scan(sensorIndex, timestampNs, points.ToArray()));
    }

    public bool TryPublishScan(int sensorIndex, long timestampNs, ReadOnlySpan<Vector3> points)
    {
        if (Volatile.Read(ref disposed) != 0) return false;
        if ((uint)sensorIndex >= (uint)Sensors.Count || points.IsEmpty) return false;
        var converted = new Mid360Point[points.Length];
        for (int i = 0; i < points.Length; i++)
            converted[i] = Mid360Point.FromVector3(points[i]);
        return scans.Writer.TryWrite(new Mid360Scan(sensorIndex, timestampNs, converted));
    }

    public bool TryPublishImu(int sensorIndex, long timestampNs, Vector3 angularVelocity, Vector3 specificForce)
    {
        if (Volatile.Read(ref disposed) != 0) return false;
        if ((uint)sensorIndex >= (uint)Sensors.Count) return false;
        return imu.Writer.TryWrite(new Mid360Imu(sensorIndex, timestampNs, angularVelocity, specificForce));
    }

    public bool TryPublishBinaryFrame(ReadOnlySpan<byte> frame, out int pointCount, out string? error)
    {
        pointCount = 0;
        if (!Mid360BinaryFrameParser.TryParse(frame, out var header, out var points, out error))
            return false;

        if (header.SensorIndex >= (uint)Sensors.Count)
        {
            error = $"SMLD sensorIndex {header.SensorIndex} out of range (count={Sensors.Count}).";
            return false;
        }

        if (points.Length == 0)
            return true;

        long tsNs = header.TimestampNs > long.MaxValue ? long.MaxValue : (long)header.TimestampNs;
        if (!scans.Writer.TryWrite(new Mid360Scan((int)header.SensorIndex, tsNs, points)))
        {
            error = "MID-360 feed is closed.";
            return false;
        }

        pointCount = points.Length;
        return true;
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        scans.Writer.TryComplete();
        imu.Writer.TryComplete();
    }
}
