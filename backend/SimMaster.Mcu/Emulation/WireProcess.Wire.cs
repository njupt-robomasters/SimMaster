using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Mcu;

internal sealed partial class WireProcess
{
    private readonly Dictionary<string, byte> wires = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<(string Board, string Bus), byte> wireIndex = new(PairIgnoreCaseComparer.Instance);
    private readonly Dictionary<(string Board, string Peripheral), byte> uartIndex = new(PairIgnoreCaseComparer.Instance);
    private readonly List<(string Board, string Name)> canPorts = [];
    private readonly List<(string Board, string Name)> uartPorts = [];
    private readonly List<CdcChannel> cdc = [];
    public IReadOnlyList<CdcChannel> Cdc => cdc;
    internal long CdcEpochNs { get; set; }
    private readonly MemoryStream txBuffer = new(1024);
    private BinaryWriter txWriter = null!;
    private long tick;

    private void MapWires(IReadOnlyList<string[]> links)
    {
        foreach (var board in boards)
        {
            foreach (string name in board.Profile.SerialPorts) uartPorts.Add((board.BoardId, name));
            foreach (byte endpoint in board.CdcEndpoints)
            {
                if (endpoint == 0 || endpoint > board.Profile.CdcCount ||
                    cdc.Any(p => p.BoardId == board.BoardId && p.Endpoint == endpoint))
                    throw new InvalidDataException($"Invalid CDC endpoint {board.BoardId}.{endpoint}");
                cdc.Add(new CdcChannel(board.BoardId, endpoint));
            }
            foreach (string name in board.Profile.CanPorts) canPorts.Add((board.BoardId, name));
        }
        byte next = 0;
        foreach (var link in links)
        {
            foreach (var name in link)
            {
                if (!canPorts.Any(p => name.Equals(p.Board + "." + p.Name, StringComparison.OrdinalIgnoreCase)))
                    throw new InvalidDataException($"Unknown CAN endpoint: {name}");
                wires.Add(name, next);
            }
            next++;
        }
        foreach (var port in canPorts)
            if (wires.TryAdd(port.Board + "." + port.Name, next)) next++;
        for (int i = 0; i < uartPorts.Count; i++)
            uartIndex[uartPorts[i]] = checked((byte)i);
        foreach (var port in canPorts)
            wireIndex[port] = wires[port.Board + "." + port.Name];
    }

    private void Configure(BinaryWriter setup, BoardStorage[] stores)
    {
        setup.Write((byte)boards.Length);
        for (int i = 0; i < boards.Length; i++)
        {
            var board = boards[i];
            setup.Write(board.BoardId);
            setup.Write(board.Profile.Platform);
            setup.Write(stores[i].DirectoryPath);
            setup.Write(Path.GetFullPath(board.FactoryElf));
            var serial = uartPorts.Where(port => port.Board == board.BoardId).ToArray();
            setup.Write((byte)serial.Length);
            foreach (var port in serial) setup.Write(port.Name.ToLowerInvariant());
            setup.Write(checked((byte)board.CdcEndpoints.Count));
            foreach (byte endpoint in board.CdcEndpoints) setup.Write(endpoint);
            var can = canPorts.Where(port => port.Board == board.BoardId).ToArray();
            setup.Write((byte)can.Length);
            foreach (var port in can)
            {
                setup.Write(port.Name.ToLowerInvariant());
                setup.Write(wires[port.Board + "." + port.Name]);
            }
        }
        setup.Flush();
    }

    internal long EndUs => (tick + 1) * 1000;

    internal void Send(IReadOnlyList<BoardImu> imu, IReadOnlyList<SerialPacket> serial,
        IReadOnlyList<BusFrame> can, IReadOnlyList<BusFrame>? forwarded = null)
    {
        txBuffer.Position = 0;
        var writer = txWriter;
        writer.Write(tick);
        foreach (var board in boards)
        {
            var sample = new BoardImu(board.BoardId, Vector3.UnitZ * 9.81f, Vector3.Zero);
            for (int i = 0; i < imu.Count; i++)
                if (imu[i].BoardId == board.BoardId) { sample = imu[i]; break; }
            WriteVector(writer, sample.Acceleration, 0.00179443359375);
            WriteVector(writer, sample.AngularVelocity, 0.0010652644360316953);
        }
        writer.Write(checked((ushort)serial.Count));
        for (int i = 0; i < serial.Count; i++)
        {
            var packet = serial[i];
            if (!uartIndex.TryGetValue((packet.BoardId, packet.Peripheral), out byte index))
                throw new InvalidDataException($"Unknown UART {packet.BoardId}.{packet.Peripheral}");
            writer.Write(index);
            writer.Write(checked((ushort)packet.Data.Length));
            writer.Write(packet.Data);
        }
        for (int i = 0; i < cdc.Count; i++) cdc[i].WriteRequest(writer);
        int total = can.Count + (forwarded?.Count ?? 0);
        writer.Write(checked((ushort)total));
        for (int i = 0; i < total; i++)
        {
            bool peer = i >= can.Count;
            var packet = peer ? forwarded![i - can.Count] : can[i];
            var frame = packet.Frame;
            if (frame.Id > (frame.Extended ? 0x1fffffff : 0x7ff))
                throw new InvalidDataException("Invalid classical CAN frame.");
            if (!wireIndex.TryGetValue((packet.BoardId, packet.Bus), out byte wireId))
                throw new InvalidDataException($"Unknown CAN bus {packet.BoardId}.{packet.Bus}");
            writer.Write(wireId);
            // A peer's pending TX competes with our own TX in this quantum.
            // Its original submission timestamp breaks ties consistently.
            writer.Write(peer ? frame.TimestampUs : Math.Max(frame.TimestampUs, tick * 1000));
            writer.Write(frame.Id);
            writer.Write(frame.Extended);
            writer.Write((byte)frame.Data.Length);
            writer.Write(frame.Data);
        }
        var stream = client!.GetStream();
        stream.Write(txBuffer.GetBuffer(), 0, (int)txBuffer.Position);
    }

    internal BusFrame[] ReceiveCan()
    {
        int count = ReadFrameCount();
        var frames = count == 0 ? Array.Empty<BusFrame>() : new BusFrame[count];
        for (int i = 0; i < count; i++) frames[i] = ReadFrame();
        input.Finish();
        return frames;
    }

    internal void ReceiveCan(List<BusFrame> frames)
    {
        int count = ReadFrameCount();
        for (int i = 0; i < count; i++) frames.Add(ReadFrame());
        input.Finish();
    }

    private int ReadFrameCount()
    {
        input.BeginPacket();
        int count = input.ReadUInt16();
        if (count > input.Remaining / 15) throw new InvalidDataException("Invalid CAN batch size.");
        return count;
    }

    private BusFrame ReadFrame()
    {
        var port = canPorts[input.ReadByte()];
        long sent = input.ReadInt64();
        uint id = input.ReadUInt32();
        bool extended = input.ReadBoolean();
        int size = input.ReadByte();
        if (size > 8) throw new InvalidDataException("Invalid classical CAN length.");
        return new BusFrame(port.Board, port.Name, new CanFrame(id, input.Take(size), extended, sent));
    }

    private static void WriteVector(BinaryWriter writer, Vector3 v, double scale)
    {
        for (int axis = 0; axis < 3; axis++)
            writer.Write((short)Math.Clamp(Math.Round(v[axis] / scale), short.MinValue, short.MaxValue));
    }

    internal SerialPacket[] ReceiveState(Span<BoardStatus> status)
    {
        var reader = input;
        reader.BeginPacket();
        long time = reader.ReadInt64();
        if (time != EndUs) throw new InvalidDataException("Unexpected board clock.");
        for (int i = 0; i < status.Length; i++)
            status[i] = new BoardStatus(boards[i].BoardId, reader.ReadUInt64(), reader.ReadUInt64(),
                reader.ReadBoolean(), reader.ReadUInt32(), reader.ReadBoolean(), Math.Max(0L, time - boardEpochUs[i]));
        int bursts = reader.ReadInt32();
        if (bursts < 0 || bursts > reader.Remaining / 12)
            throw new InvalidDataException("Invalid UART burst count.");
        var serial = bursts == 0 ? Array.Empty<SerialPacket>() : new SerialPacket[bursts];
        for (int i = 0; i < serial.Length; i++)
        {
            var port = uartPorts[reader.ReadByte()];
            long timestampNs = reader.ReadInt64();
            int size = reader.ReadUInt16();
            if (size == 0 || size > reader.Remaining)
                throw new InvalidDataException("Invalid UART burst length.");
            serial[i] = new SerialPacket(port.Board, port.Name, reader.ReadBytes(size), timestampNs);
        }
        int cdcIndex = 0;
        foreach (var board in boards)
        {
            int count = board.CdcEndpoints.Count;
            if (count == 0) continue;
            if (reader.ReadBoolean())
            {
                ushort vid = reader.ReadUInt16();
                ushort pid = reader.ReadUInt16();
                string mfr = reader.ReadString();
                string prod = reader.ReadString();
                string ser = reader.ReadString();
                var desc = vid != 0 && pid != 0 ? new FirmwareUsbDescriptor(vid, pid, mfr, prod, ser) : null;
                for (int j = 0; j < count; j++) cdc[cdcIndex + j].FirmwareDescriptor = desc;
            }
            for (int j = 0; j < count; j++) cdc[cdcIndex + j].ReadReply(reader, CdcEpochNs);
            cdcIndex += count;
        }
        reader.Finish();
        tick++;
        return serial;
    }
}

internal sealed class PairIgnoreCaseComparer : IEqualityComparer<(string A, string B)>
{
    public static readonly PairIgnoreCaseComparer Instance = new();
    public bool Equals((string A, string B) x, (string A, string B) y) =>
        string.Equals(x.A, y.A, StringComparison.OrdinalIgnoreCase) &&
        string.Equals(x.B, y.B, StringComparison.OrdinalIgnoreCase);
    public int GetHashCode((string A, string B) obj) =>
        HashCode.Combine(
            StringComparer.OrdinalIgnoreCase.GetHashCode(obj.A),
            StringComparer.OrdinalIgnoreCase.GetHashCode(obj.B));
}
