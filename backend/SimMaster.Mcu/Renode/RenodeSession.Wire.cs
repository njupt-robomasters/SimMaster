using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Mcu;

public sealed partial class RenodeSession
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
    private readonly MemoryStream rxBuffer = new(4096);
    private BinaryWriter? txWriter;
    private BinaryReader? rxReader;
    private long tick;

    private sealed class PairIgnoreCaseComparer : IEqualityComparer<(string A, string B)>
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

    public RenodeTick Step(IReadOnlyList<BoardImu> imu, IReadOnlyList<SerialPacket> serial, IReadOnlyList<BusFrame> can)
        => Step(imu, serial, can, null);

    internal RenodeTick Step(IReadOnlyList<BoardImu> imu, IReadOnlyList<SerialPacket> serial, IReadOnlyList<BusFrame> can,
        Action<long, IReadOnlyList<BusFrame>>? advance)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            txBuffer.Position = 0;
            var writer = txWriter ??= new BinaryWriter(txBuffer, System.Text.Encoding.UTF8, true);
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
            writer.Write(checked((ushort)can.Count));
            for (int i = 0; i < can.Count; i++)
            {
                var packet = can[i];
                var frame = packet.Frame;
                if (frame.Id > (frame.Extended ? 0x1fffffff : 0x7ff) || frame.Data.Length > 8)
                    throw new InvalidDataException("Invalid classical CAN frame.");
                if (!wireIndex.TryGetValue((packet.BoardId, packet.Bus), out byte wireId))
                    throw new InvalidDataException($"Unknown CAN bus {packet.BoardId}.{packet.Bus}");
                writer.Write(wireId);
                writer.Write(Math.Max(frame.TimestampUs, tick * 1000));
                writer.Write(frame.Id);
                writer.Write(frame.Extended);
                writer.Write((byte)frame.Data.Length);
                writer.Write(frame.Data);
            }
            var stream = client!.GetStream();
            stream.Write(txBuffer.GetBuffer(), 0, (int)txBuffer.Position);
            // The wire schedule for this millisecond is already final. Run the
            // plant in parallel with the CPUs, joining before the next sample.
            ReadPacket();
            var arrivals = ReadArrivals();
            if (rxBuffer.Position != rxBuffer.Length) throw new InvalidDataException("Unexpected CAN batch size.");
            advance?.Invoke((tick + 1) * 1000, arrivals);
            ReadPacket();
            var state = ReadReply(arrivals);
            if (state.TimeUs != (++tick) * 1000 || rxBuffer.Position != rxBuffer.Length)
                throw new InvalidDataException("Unexpected board response or clock drift.");
            return state;
        }
    }

    private void ReadPacket()
    {
        int length = input.ReadInt32();
        if (length < 2 || length > 1024 * 1024) throw new InvalidDataException("Invalid board reply length.");
        rxBuffer.SetLength(length);
        rxBuffer.Position = 0;
        input.BaseStream.ReadExactly(rxBuffer.GetBuffer().AsSpan(0, length));
    }

    private static void WriteVector(BinaryWriter writer, Vector3 v, double scale)
    {
        for (int axis = 0; axis < 3; axis++)
            writer.Write((short)Math.Clamp(Math.Round(v[axis] / scale), short.MinValue, short.MaxValue));
    }

    private BusFrame[] ReadArrivals()
    {
        var reader = rxReader ??= new BinaryReader(rxBuffer, System.Text.Encoding.UTF8, true);
        int count = reader.ReadUInt16();
        if (count == 0) return [];
        var can = new BusFrame[count];
        for (int i = 0; i < can.Length; i++)
        {
            var port = canPorts[reader.ReadByte()];
            long sent = reader.ReadInt64();
            uint id = reader.ReadUInt32();
            bool extended = reader.ReadBoolean();
            var data = reader.ReadBytes(reader.ReadByte());
            can[i] = new BusFrame(port.Board, port.Name, new CanFrame(id, data, extended, sent));
        }
        return can;
    }

    private RenodeTick ReadReply(BusFrame[] can)
    {
        var reader = rxReader ??= new BinaryReader(rxBuffer, System.Text.Encoding.UTF8, true);
        long time = reader.ReadInt64();
        var status = new BoardStatus[boards.Length];
        for (int i = 0; i < status.Length; i++)
            status[i] = new BoardStatus(boards[i].BoardId, reader.ReadUInt64(), reader.ReadUInt64(),
                reader.ReadBoolean(), reader.ReadUInt32(), reader.ReadBoolean(), Math.Max(0L, time - boardEpochUs[i]));
        int bursts = reader.ReadInt32();
        if (bursts < 0 || bursts > (rxBuffer.Length - rxBuffer.Position) / 12)
            throw new InvalidDataException("Invalid UART burst count.");
        var serial = new SerialPacket[bursts];
        for (int i = 0; i < serial.Length; i++)
        {
            var port = uartPorts[reader.ReadByte()];
            long timestampNs = reader.ReadInt64();
            int size = reader.ReadUInt16();
            if (size == 0 || size > rxBuffer.Length - rxBuffer.Position)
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
        return new RenodeTick(time, can, serial, status);
    }
}
