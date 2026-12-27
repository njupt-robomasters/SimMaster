namespace SimMaster.Mcu;

// A physical wire can join any set of CAN controllers, including two on one board.
// Host device frames go to every controller. A board never receives its own TX.
internal sealed class QemuBusRouter
{
    internal sealed class Channel
    {
        public uint LinkedMask;
        public readonly List<SerialPacket> Serial = [];
        public readonly List<BusFrame> Can = [];
        public readonly List<BusFrame> Forwarded = [];
    }

    private sealed record Port(string BoardId, string Bus, int Index, Channel Channel)
    {
        public Port[] Wire = [];
    }

    private readonly Dictionary<string, Channel> serialRoutes = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<(string BoardId, string Bus), Port> ports = new(PairIgnoreCaseComparer.Instance);
    public Channel[] Channels { get; }

    public QemuBusRouter(IReadOnlyList<RenodeBoard> boards, IReadOnlyList<string[]> links)
    {
        Channels = new Channel[boards.Count];
        var names = new Dictionary<string, Port>(StringComparer.OrdinalIgnoreCase);
        for (int i = 0; i < boards.Count; i++)
        {
            var channel = Channels[i] = new Channel();
            var board = boards[i];
            serialRoutes.Add(board.BoardId, channel);
            int index = 0;
            foreach (string bus in board.Profile.CanPorts)
            {
                var port = new Port(board.BoardId, bus, index++, channel);
                ports.Add((board.BoardId, bus), port);
                names.Add(board.BoardId + "." + bus, port);
            }
        }
        foreach (var link in links)
        {
            var wire = link.Select(name => names.TryGetValue(name, out var port)
                ? port : throw new InvalidDataException("Unknown CAN endpoint: " + name)).ToArray();
            foreach (var port in wire)
            {
                if (port.Wire.Length != 0) throw new InvalidDataException($"Repeated CAN endpoint: {port.BoardId}.{port.Bus}");
                port.Wire = wire;
                port.Channel.LinkedMask |= 1u << port.Index;
            }
        }
    }

    internal uint LinkedMask(string boardId) => serialRoutes[boardId].LinkedMask;

    private Port Resolve(BusFrame frame) => ports.TryGetValue((frame.BoardId, frame.Bus), out var port)
        ? port : throw new InvalidDataException($"Unknown CAN bus {frame.BoardId}.{frame.Bus}");

    internal void Prepare(IReadOnlyList<SerialPacket> serial, IReadOnlyList<BusFrame> can)
    {
        foreach (var channel in Channels)
        {
            channel.Serial.Clear();
            channel.Can.Clear();
        }
        for (int i = 0; i < serial.Count; i++)
        {
            var packet = serial[i];
            if (!serialRoutes.TryGetValue(packet.BoardId, out var channel))
                throw new InvalidDataException("Unknown UART board: " + packet.BoardId);
            channel.Serial.Add(packet);
        }
        for (int i = 0; i < can.Count; i++)
        {
            var source = Resolve(can[i]);
            if (source.Wire.Length == 0) source.Channel.Can.Add(can[i]);
            else foreach (var port in source.Wire) port.Channel.Can.Add(new(port.BoardId, port.Bus, can[i].Frame));
        }
    }

    internal void Forward(IReadOnlyList<BusFrame> submitted)
    {
        foreach (var channel in Channels) channel.Forwarded.Clear();
        for (int i = 0; i < submitted.Count; i++)
        {
            var packet = submitted[i];
            var source = Resolve(packet);
            foreach (var target in source.Wire)
                if (target != source)
                    target.Channel.Forwarded.Add(new(target.BoardId, target.Bus, packet.Frame));
        }
    }
}
