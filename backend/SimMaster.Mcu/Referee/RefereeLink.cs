using System.Buffers.Binary;
using SimMaster.Core;
using SimMaster.Referee;

namespace SimMaster.Mcu;

internal readonly record struct RefereePower(PowerPorts Ports, int LimitW, double BufferJ);

public sealed partial class RefereeLink
{
    private static readonly (int Command, int Hz)[] Schedule =
    [
        (0x0001, 1), (0x0002, 0), (0x0003, 3), (0x0101, 1), (0x0104, 1), (0x0105, 1),
        (0x0201, 10), (0x0202, 10), (0x0203, 1), (0x0204, 3), (0x0206, 0), (0x0207, 0),
        (0x0208, 10), (0x0209, 3), (0x020B, 1), (0x020D, 1), (0x0301, 0)
    ];
    private readonly object gate = new();
    private readonly string boardId;
    private readonly string peripheral;
    private readonly uint? txId;
    private readonly RefereeTransport transport;
    private readonly Dictionary<int, Counter> counters = Schedule.ToDictionary(
        entry => entry.Command, entry => new Counter(entry.Command, entry.Hz == 0));
    private readonly Dictionary<int, RefereeGraphic> graphics = new();
    private IReadOnlyList<RefereeGraphic>? publishedGraphics;
    private readonly long[] lastSlots = Enumerable.Repeat(-1L, Schedule.Length).ToArray();
    private RefereeState current = new();
    private PowerPorts ports = new(true, true, true);
    private long clock;
    private byte sequence;
    private ushort hitSequence;
    private bool finished;
    private readonly byte[] warning = new byte[3];

    public RefereeLink(string type, string boardId, string peripheral, uint rxId = 0, uint txId = 1)
    {
        this.boardId = boardId;
        this.peripheral = peripheral;
        this.txId = type switch
        {
            "uart" => null,
            "can_relay" when rxId <= 0x7ff && txId <= 0x7ff => txId,
            _ => throw new InvalidDataException("Invalid referee UART or CAN relay binding.")
        };
        transport = new RefereeTransport(boardId, peripheral, this.txId.HasValue ? rxId : null,
            ReadByte, (frame, tail) => counters[BinaryPrimitives.ReadUInt16LittleEndian(frame.AsSpan(5))].Record(frame, tail));
    }

    public PowerPorts Ports { get { lock (gate) return ports; } }
    public void ClearGraphics()
    {
        lock (gate)
        {
            graphics.Clear();
            publishedGraphics = Array.Empty<RefereeGraphic>();
        }
    }
    public IReadOnlyList<RefereeGraphic> Graphics
    {
        // A pose can outlive the next interaction frame. Never mutate a published array.
        get { lock (gate) return publishedGraphics ??= graphics.Values.OrderBy(item => item.Layer).ToArray(); }
    }
    public IReadOnlyList<RefereeDiagnostic> Diagnostics
    {
        get { lock (gate) return counters.Values.Select(item => item.Snapshot(clock)).ToArray(); }
    }

    public void Receive(SerialPacket packet, long nowUs)
    {
        if (txId.HasValue || packet.BoardId != boardId || packet.Peripheral != peripheral) return;
        lock (gate) transport.ReceiveUart(packet.Data, packet.TimestampNs ?? nowUs * 1000);
    }

    public void Receive(BusFrame packet, long nowUs)
    {
        if (packet.Frame.Id != txId || packet.BoardId != boardId || packet.Bus != peripheral ||
            packet.Frame.Extended) return;
        long timestamp = packet.Frame.TimestampUs > 0 ? packet.Frame.TimestampUs : nowUs;
        lock (gate) transport.Receive(packet.Frame.Data, timestamp);
    }

    public void Update(RefereeState state, long nowUs, ICollection<SerialPacket> serial, ICollection<BusFrame> can)
        => Update(state, nowUs, serial, can, new(state.Ports, state.PowerLimitW, state.BufferJ));

    // The 1 kHz electrical clock can change the supply between referee snapshots.
    internal void Update(RefereeState state, long nowUs, ICollection<SerialPacket> serial,
        ICollection<BusFrame> can, RefereePower power)
    {
        lock (gate)
        {
            clock = nowUs * RefereeTransport.TicksPerUs;
            bool penalty = UpdateWarning(state);
            current = state;
            ports = power.Ports;
            bool ended = state.Match.Phase == MatchPhase.Finished;
            if (ended && !finished)
            {
                byte winner = state.Match.Winner switch { RefereeTeam.Red => 1, RefereeTeam.Blue => 2, _ => 0 };
                Send(0x0002, [winner], nowUs);
            }
            finished = ended;
            for (int i = 0; i < Schedule.Length; i++)
            {
                var (command, rate) = Schedule[i];
                if (rate == 0 || command is 0x020B or 0x020D && state.RobotId % 100 != 7) continue;
                long slot = nowUs * rate / 1_000_000;
                if (slot == lastSlots[i] && !(command == 0x0104 && penalty)) continue;
                lastSlots[i] = slot;
                Send(command, Payload(command, state, power), nowUs);
            }
            transport.Advance(nowUs, serial, can);
        }
    }

    private bool UpdateWarning(RefereeState state)
    {
        if (ReferenceEquals(current.Match, state.Match) && current.Team == state.Team) return false;
        bool reset = current.Match.ResetSequence != state.Match.ResetSequence || current.Team != state.Team;
        if (reset) Array.Clear(warning);
        var robots = state.Match.Robots;
        for (int i = 0; i < robots.Count; i++)
        {
            var robot = robots[i];
            if (robot.Team != state.Team || !robot.IsRedCardEjected && robot.YellowCards == 0) continue;
            var old = reset ? null : current.Match.Robots.FirstOrDefault(r => r.Slot == robot.Slot);
            if (old?.IsRedCardEjected == robot.IsRedCardEjected && old.YellowCards == robot.YellowCards) continue;
            warning[0] = robot.IsRedCardEjected ? (byte)3 : (byte)2;
            warning[1] = (byte)robot.RobotId;
            warning[2] = robot.IsRedCardEjected ? (byte)1 : (byte)Math.Clamp(robot.YellowCards, 0, 255);
            return true;
        }
        return reset;
    }

    public void TriggerHit(int armorId, int reason, long nowUs, int xMm = 0, int yMm = 0)
    {
        lock (gate)
        {
            Span<byte> data = stackalloc byte[7];
            data[0] = (byte)((reason << 4) | (reason is 0 or 1 or 5 ? armorId & 15 : 0));
            BinaryPrimitives.WriteUInt16LittleEndian(data[1..], ++hitSequence);
            BinaryPrimitives.WriteInt16LittleEndian(data[3..], (short)Math.Clamp(xMm, short.MinValue, short.MaxValue));
            BinaryPrimitives.WriteInt16LittleEndian(data[5..], (short)Math.Clamp(yMm, short.MinValue, short.MaxValue));
            Send(0x0206, data, nowUs);
        }
    }

    public void TriggerShot(float speedMps, int hz, long nowUs)
    {
        lock (gate)
        {
            Span<byte> data = stackalloc byte[7];
            data[0] = current.Heavy ? (byte)2 : (byte)1;
            data[1] = current.Heavy ? (byte)3 : (byte)1;
            data[2] = (byte)Math.Clamp(hz, 0, 255);
            BinaryPrimitives.WriteSingleLittleEndian(data[3..], speedMps);
            Send(0x0207, data, nowUs);
        }
    }

    private void Send(int command, ReadOnlySpan<byte> payload, long nowUs)
    {
        Span<byte> frame = stackalloc byte[9 + payload.Length];
        frame[0] = 0xa5;
        BinaryPrimitives.WriteUInt16LittleEndian(frame[1..], (ushort)payload.Length);
        frame[3] = sequence++;
        frame[4] = Crc8(frame[..4]);
        BinaryPrimitives.WriteUInt16LittleEndian(frame[5..], (ushort)command);
        payload.CopyTo(frame[7..]);
        BinaryPrimitives.WriteUInt16LittleEndian(frame[^2..], Crc16(frame[..^2]));
        transport.Send(frame, nowUs);
    }

    private static byte Crc8(ReadOnlySpan<byte> bytes)
    {
        int crc = 0xff;
        foreach (byte value in bytes)
        {
            crc ^= value;
            for (int bit = 0; bit < 8; bit++) crc = (crc >> 1) ^ ((crc & 1) * 0x8c);
        }
        return (byte)crc;
    }

    internal static ushort Crc16(ReadOnlySpan<byte> bytes)
    {
        int crc = 0xffff;
        foreach (byte value in bytes)
        {
            crc ^= value;
            for (int bit = 0; bit < 8; bit++) crc = (crc >> 1) ^ ((crc & 1) * 0x8408);
        }
        return (ushort)crc;
    }
}
