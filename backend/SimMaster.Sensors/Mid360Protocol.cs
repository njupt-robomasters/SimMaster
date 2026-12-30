using System.Net;
using System.Text;
using SimMaster.Core;
using static System.Buffers.Binary.BinaryPrimitives;

namespace SimMaster.Sensors;

internal sealed record Mid360Settings(IPEndPoint PointHost, IPEndPoint ImuHost, IPEndPoint StateHost,
    byte Format = 1, byte Mode = 1, bool Points = true, bool Imu = true);

/// <summary>Livox Ethernet protocol v0. Coordinates are local; installation angles use degrees.</summary>
internal sealed class Mid360Protocol
{
    public const int DataHeader = 36;
    public const int PointsPerPacket = 96;
    private const int ControlHeader = 24;
    private const ushort Discovery = 0, SetParameters = 0x100, GetParameters = 0x101, PushMsg = 0x102;
    private static readonly ushort[] StatePushKeys = [0x8006, 0x8007, 0x800c, 0x800e, 0x8011];
    private const byte Unsupported = 0x20, InvalidLength = 0x23, InvalidCount = 0x24;
    private readonly byte[] identity = new byte[24];
    private byte[] attitude = new byte[24];
    private byte[] fovCfg0 = new byte[20];
    private byte[] fovCfg1 = new byte[20];
    private byte fovCfgEn, detectMode;
    private byte[] funcIoCfg = new byte[4];
    private readonly bool loopback;
    private readonly int commandPort, statePort, pointPort, imuPort;
    private volatile Mid360Settings settings;
    public Mid360Settings Settings => settings;
    public long TimeNs;

    public Mid360Protocol(int index, RobotMount mount, IPEndPoint command, int pointPort, int imuPort, Mid360Settings settings,
        int statePort = 56200)
    {
        commandPort = command.Port;
        this.statePort = statePort;
        this.pointPort = pointPort;
        this.imuPort = imuPort;
        this.settings = settings;
        loopback = IPAddress.IsLoopback(command.Address);
        identity[1] = 9; // kLivoxLidarTypeMid360
        Encoding.ASCII.GetBytes($"SIM360_{index + 1:D4}", identity.AsSpan(2, 16));
        command.Address.TryWriteBytes(identity.AsSpan(18), out _);
        WriteUInt16LittleEndian(identity.AsSpan(22), (ushort)command.Port);
        for (int axis = 0; axis < 3; axis++)
        {
            WriteSingleLittleEndian(attitude.AsSpan(axis * 4), mount.LocalRpyDeg[axis]);
            WriteInt32LittleEndian(attitude.AsSpan(12 + axis * 4), (int)MathF.Round(mount.LocalPositionMj[axis] * 1000));
        }
    }

    public byte[] Announce() => Ack(0, Discovery, identity);

    public byte[] BuildStatePush(uint sequence)
    {
        var payload = new byte[256];
        int size = 4;
        ushort count = 0;
        foreach (var key in StatePushKeys)
        {
            var value = QueryValue(key);
            if (value.Length == 0) continue;
            WriteUInt16LittleEndian(payload.AsSpan(size), key);
            WriteUInt16LittleEndian(payload.AsSpan(size + 2), (ushort)value.Length);
            value.CopyTo(payload, size + 4);
            size += 4 + value.Length;
            count++;
        }
        WriteUInt16LittleEndian(payload.AsSpan(0), count);
        WriteUInt16LittleEndian(payload.AsSpan(2), 0);
        return ControlFrame(sequence, PushMsg, cmdType: 2, payload.AsSpan(0, size));
    }

    public byte[]? Respond(ReadOnlySpan<byte> request, bool discoveryOnly)
    {
        if (request.Length < ControlHeader || request[0] != 0xaa || request[1] != 0 || request[10] != 0 || request[11] != 0 ||
            ReadUInt16LittleEndian(request[2..]) != request.Length || ReadUInt16LittleEndian(request[18..]) != Crc16(request[..18]) ||
            ReadUInt32LittleEndian(request[20..]) != Crc32(request[ControlHeader..])) return null;
        ushort id = ReadUInt16LittleEndian(request[8..]);
        if (discoveryOnly && id != Discovery) return null;
        var data = request[ControlHeader..];
        byte[] answer = id switch
        {
            Discovery when data.IsEmpty => identity,
            SetParameters => Configure(data),
            GetParameters => Query(data),
            _ => [Unsupported, 0, 0]
        };
        return Ack(ReadUInt32LittleEndian(request[4..]), id, answer);
    }

    private static byte[] Ack(uint sequence, ushort id, ReadOnlySpan<byte> data) =>
        ControlFrame(sequence, id, cmdType: 1, data);

    private static byte[] ControlFrame(uint sequence, ushort id, byte cmdType, ReadOnlySpan<byte> data)
    {
        var packet = new byte[ControlHeader + data.Length];
        packet[0] = 0xaa;
        WriteUInt16LittleEndian(packet.AsSpan(2), (ushort)packet.Length);
        WriteUInt32LittleEndian(packet.AsSpan(4), sequence);
        WriteUInt16LittleEndian(packet.AsSpan(8), id);
        packet[10] = cmdType;
        packet[11] = 1;
        WriteUInt16LittleEndian(packet.AsSpan(18), Crc16(packet.AsSpan(0, 18)));
        WriteUInt32LittleEndian(packet.AsSpan(20), Crc32(data));
        data.CopyTo(packet.AsSpan(ControlHeader));
        return packet;
    }

    private byte[] Configure(ReadOnlySpan<byte> data)
    {
        if (data.Length < 4) return [InvalidLength, 0, 0];
        int count = ReadUInt16LittleEndian(data);
        data = data[4..];
        var next = settings;
        var nextAttitude = attitude;
        var nextFov0 = fovCfg0;
        var nextFov1 = fovCfg1;
        var nextFovEn = fovCfgEn;
        var nextDetect = detectMode;
        var nextFuncIo = funcIoCfg;
        for (int i = 0; i < count; i++)
        {
            if (data.Length < 4) return [InvalidCount, 0, 0];
            ushort key = ReadUInt16LittleEndian(data);
            int length = ReadUInt16LittleEndian(data[2..]);
            byte[] Error(byte code) => [code, (byte)key, (byte)(key >> 8)];
            if (length > data.Length - 4 || length == 0) return Error(InvalidLength);
            var value = data.Slice(4, length);
            data = data[(4 + length)..];
            if (key is 5 or 6 or 7 or 8 or 9)
            {
                if (length != 8) return Error(InvalidLength);
                var endpoint = new IPEndPoint(new IPAddress(value[..4]), ReadUInt16LittleEndian(value[4..]));
                if (endpoint.Port == 0 || endpoint.Address.Equals(IPAddress.Any) || endpoint.Address.Equals(IPAddress.Broadcast)
                    || (loopback ? !IPAddress.IsLoopback(endpoint.Address) : !endpoint.Address.Equals(settings.PointHost.Address)))
                    return Error(3);
                if (key is 5 or 6 or 7)
                {
                    next = key switch
                    {
                        5 => next with { StateHost = endpoint },
                        6 => next with { PointHost = endpoint },
                        _ => next with { ImuHost = endpoint }
                    };
                }
                continue;
            }
            // ROS writes its installation transform at startup. This is host
            // metadata; the optical source stays on the physical package link.
            if (key == 0x12)
            {
                if (length != 24) return Error(InvalidLength);
                for (int j = 0; j < 12; j += 4)
                    if (!float.IsFinite(ReadSingleLittleEndian(value[j..]))) return Error(3);
                nextAttitude = value.ToArray();
                continue;
            }
            if (key is 0x15 or 0x16)
            {
                if (length != 20) return Error(InvalidLength);
                if (key == 0x15) nextFov0 = value.ToArray();
                else nextFov1 = value.ToArray();
                continue;
            }
            if (key == 0x19)
            {
                if (length != 4) return Error(InvalidLength);
                nextFuncIo = value.ToArray();
                continue;
            }
            if (key is not (0 or 1 or 3 or 0x14 or 0x17 or 0x18 or 0x1a or 0x1c)) return Error(Unsupported);
            if (length != 1) return Error(InvalidLength);
            switch (key)
            {
                case 0 when value[0] is 1 or 2: next = next with { Format = value[0] }; break;
                case 1 or 0x14 when value[0] == 0: break; // Non-repeating, 10 Hz
                case 3 when value[0] <= 1: next = next with { Points = value[0] == 1 }; break;
                case 0x17 when value[0] <= 3: nextFovEn = value[0]; break;
                case 0x18 when value[0] <= 1: nextDetect = value[0]; break;
                case 0x1a when value[0] is 1 or 2 or 9: next = next with { Mode = value[0] }; break;
                case 0x1c when value[0] <= 1: next = next with { Imu = value[0] == 1 }; break;
                default: return Error(3);
            }
        }
        if (!data.IsEmpty) return [InvalidCount, 0, 0];
        attitude = nextAttitude;
        fovCfg0 = nextFov0;
        fovCfg1 = nextFov1;
        fovCfgEn = nextFovEn;
        detectMode = nextDetect;
        funcIoCfg = nextFuncIo;
        settings = next;
        return [0, 0, 0];
    }

    private byte[] QueryValue(ushort key) => key switch
    {
        0 => [settings.Format],
        1 or 0x14 => [0],
        2 => [0],       // single-return mode
        3 => [Convert.ToByte(settings.Points)],
        4 => [.. identity.AsSpan(18, 4), 255, 255, 255, 0, 0, 0, 0, 0],
        5 => Host(settings.StateHost, statePort),
        6 => Host(settings.PointHost, pointPort),
        7 => Host(settings.ImuHost, imuPort),
        8 => Host(new IPEndPoint(settings.PointHost.Address, commandPort + 1), commandPort),
        9 => Host(new IPEndPoint(settings.PointHost.Address, commandPort + 401), commandPort + 400),
        0x12 => attitude,
        0x13 => [50, 0, 0, 0], // 50 cm default blind spot
        0x15 => fovCfg0,
        0x16 => fovCfg1,
        0x17 => [fovCfgEn],
        0x18 => [detectMode],
        0x19 => funcIoCfg,
        0x1a or 0x8006 => [settings.Mode],
        0x1c => [Convert.ToByte(settings.Imu)],
        0x1e => [0],    // glass heat off
        0x8000 => identity[2..18],
        0x8001 => Encoding.ASCII.GetBytes("Mid-360 SimMaster".PadRight(64, '\0')),
        0x8002 or 0x8003 or 0x8004 => [1, 0, 0, 0],
        0x8005 => [2, 0, .. identity.AsSpan(18, 4)],
        0x8007 => [0xac, 0x0d, 0, 0], // 35.00 C core temperature (0.01 C units)
        0x8008 => [1, 0, 0, 0],       // power-up count
        0x8009 or 0x800a => TimeBytes(),
        0x800b => new byte[8], // all sensors use the same clock, zero offset
        0x800c or 0x8010 => [1], // synchronized clock and application firmware
        0x800e => [0, 0],        // lidar diagnostic status: healthy
        0x8011 => new byte[32],  // 8 x uint32 HMS fault codes: all clear
        _ => []
    };

    private byte[] Query(ReadOnlySpan<byte> data)
    {
        if (data.Length < 4 || data.Length != 4 + 2 * ReadUInt16LittleEndian(data)) return [InvalidCount, 0, 0];
        var answer = new byte[1400];
        int size = 3;
        ushort count = 0;
        for (int i = 4; i < data.Length; i += 2)
        {
            ushort key = ReadUInt16LittleEndian(data[i..]);
            byte[] value = QueryValue(key);
            if (value.Length == 0) continue;
            if (size + 4 + value.Length > answer.Length) return [InvalidLength, 0, 0];
            WriteUInt16LittleEndian(answer.AsSpan(size), key);
            WriteUInt16LittleEndian(answer.AsSpan(size + 2), (ushort)value.Length);
            value.CopyTo(answer, size + 4);
            size += 4 + value.Length;
            count++;
        }
        if (count == 0) return [Unsupported, 0, 0];
        WriteUInt16LittleEndian(answer.AsSpan(1), count);
        return answer[..size];
    }

    private byte[] TimeBytes()
    {
        var bytes = new byte[8];
        WriteInt64LittleEndian(bytes, Interlocked.Read(ref TimeNs));
        return bytes;
    }

    private static byte[] Host(IPEndPoint endpoint, int source)
    {
        byte[] bytes = new byte[8];
        endpoint.Address.TryWriteBytes(bytes, out _);
        WriteUInt16LittleEndian(bytes.AsSpan(4), (ushort)endpoint.Port);
        WriteUInt16LittleEndian(bytes.AsSpan(6), (ushort)source);
        return bytes;
    }

    internal static int Points(Span<byte> packet, Mid360Scan scan, int offset, byte format, byte frame)
    {
        int stride = format == 1 ? 14 : 8;
        int count = Math.Min(PointsPerPacket, scan.Points.Length - offset);
        packet = packet[..(DataHeader + count * stride)];
        WriteHeader(packet, format, frame, (ushort)(offset / PointsPerPacket), (ushort)count, scan.TimestampNs + offset * 5000L);
        for (int i = 0; i < count; i++)
        {
            var point = scan.Points[offset + i];
            var entry = packet.Slice(DataHeader + i * stride, stride);
            if (format == 1)
            {
                WriteInt32LittleEndian(entry[0..], (int)MathF.Round(1000f * point.X));
                WriteInt32LittleEndian(entry[4..], (int)MathF.Round(1000f * point.Y));
                WriteInt32LittleEndian(entry[8..], (int)MathF.Round(1000f * point.Z));
            }
            else
            {
                WriteInt16LittleEndian(entry[0..], (short)Math.Clamp((int)MathF.Round(100f * point.X), short.MinValue, short.MaxValue));
                WriteInt16LittleEndian(entry[2..], (short)Math.Clamp((int)MathF.Round(100f * point.Y), short.MinValue, short.MaxValue));
                WriteInt16LittleEndian(entry[4..], (short)Math.Clamp((int)MathF.Round(100f * point.Z), short.MinValue, short.MaxValue));
            }
            entry[^2] = point.IsEmpty ? (byte)0 : point.Reflectivity;
            entry[^1] = point.Tag;
        }
        WriteUInt32LittleEndian(packet[24..], Crc32(packet[28..]));
        return packet.Length;
    }

    internal static void Imu(Span<byte> packet, Mid360Imu sample, ushort counter)
    {
        WriteHeader(packet, 0, 0, counter, 1, sample.TimestampNs);
        for (int i = 0; i < 3; i++)
        {
            WriteSingleLittleEndian(packet[(36 + 4 * i)..], sample.AngularVelocity[i]);
            WriteSingleLittleEndian(packet[(48 + 4 * i)..], sample.SpecificForce[i] / 9.81f);
        }
        WriteUInt32LittleEndian(packet[24..], Crc32(packet[28..]));
    }

    private static void WriteHeader(Span<byte> packet, byte type, byte frame, ushort counter, ushort count, long ns)
    {
        packet[..DataHeader].Clear();
        WriteUInt16LittleEndian(packet[1..], (ushort)packet.Length);
        WriteUInt16LittleEndian(packet[3..], (ushort)((count - 1) * 50));
        WriteUInt16LittleEndian(packet[5..], count);
        WriteUInt16LittleEndian(packet[7..], counter);
        packet[9] = frame;
        packet[10] = type;
        packet[11] = 1; // all sensors synchronized to the simulation master
        WriteInt64LittleEndian(packet[28..], ns);
    }

    internal static ushort Crc16(ReadOnlySpan<byte> data)
    {
        ushort crc = 0xffff;
        foreach (byte value in data)
        {
            crc ^= (ushort)(value << 8);
            for (int n = 0; n < 8; n++) crc = (ushort)((crc << 1) ^ ((crc & 0x8000) == 0 ? 0 : 0x1021));
        }
        return crc;
    }

    private static readonly uint[] Table = Enumerable.Range(0, 256).Select(i =>
    {
        uint value = (uint)i;
        for (int n = 0; n < 8; n++) value = (value >> 1) ^ ((value & 1) == 0 ? 0 : 0xedb88320u);
        return value;
    }).ToArray();

    internal static uint Crc32(ReadOnlySpan<byte> data)
    {
        uint crc = uint.MaxValue;
        foreach (byte value in data) crc = (crc >> 8) ^ Table[(byte)(crc ^ value)];
        return ~crc;
    }
}
