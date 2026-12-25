namespace SimMaster.Mcu;

// One 8N1 byte at 115200 baud = 781250/9 ns. This clock represents both
// Renode's nanosecond register writes and fractional stop-bit times exactly.
internal sealed class RefereeTransport(string boardId, string peripheral, uint? relayId,
    Action<byte, long> receiveByte, Action<byte[], long> transmitted) : IRefereeTransport
{
    private const long TicksPerNs = 9;
    internal const long TicksPerUs = TicksPerNs * 1000;
    private const long ByteTicks = 781250;
    private readonly StreamClock inbound = new();
    private readonly StreamClock outbound = new();

    public void Send(ReadOnlySpan<byte> frame, long nowUs) => outbound.Enqueue(frame, nowUs * TicksPerUs);
    public void Receive(ReadOnlySpan<byte> bytes, long nowUs) => inbound.Enqueue(bytes, nowUs * TicksPerUs);
    public void ReceiveUart(ReadOnlySpan<byte> bytes, long timestampNs) => inbound.Enqueue(bytes, timestampNs * TicksPerNs);

    public void Advance(long nowUs, ICollection<SerialPacket> serial, ICollection<BusFrame> can)
    {
        long now = nowUs * TicksPerUs;
        while (inbound.Queue.TryPeek(out var input) && input.NextByte <= now)
        {
            receiveByte(input.Bytes[input.Offset++], input.NextByte);
            input.NextByte += ByteTicks;
            if (input.Offset == input.Bytes.Length) inbound.Queue.Dequeue();
        }
        while (outbound.Queue.TryPeek(out var output) && output.NextByte <= now)
        {
            int remaining = output.Bytes.Length - output.Offset;
            int ready = (int)Math.Min(remaining, 1 + (now - output.NextByte) / ByteTicks);
            if (relayId.HasValue)
            {
                int size = Math.Min(remaining, 8);
                if (ready < size) break;
                long tail = output.NextByte + (size - 1) * ByteTicks;
                var part = output.Bytes.AsSpan(output.Offset, size).ToArray();
                var frame = new CanFrame(relayId.Value, part, false, (tail + TicksPerUs - 1) / TicksPerUs);
                can.Add(new BusFrame(boardId, peripheral, frame));
                ready = size;
            }
            else
            {
                var bytes = output.Bytes.AsSpan(output.Offset, ready).ToArray();
                serial.Add(new SerialPacket(boardId, peripheral, bytes));
            }
            output.NextByte += ready * ByteTicks;
            output.Offset += ready;
            if (output.Offset != output.Bytes.Length) continue;
            outbound.Queue.Dequeue();
            transmitted(output.Bytes, output.NextByte - ByteTicks);
        }
    }

    private sealed class StreamClock
    {
        private long tail;
        public Queue<Packet> Queue { get; } = new();

        public void Enqueue(ReadOnlySpan<byte> bytes, long ready)
        {
            if (bytes.IsEmpty) return;
            long start = Math.Max(ready, tail);
            tail = start + bytes.Length * ByteTicks;
            Queue.Enqueue(new Packet(bytes.ToArray(), start + ByteTicks));
        }
    }

    private sealed class Packet(byte[] bytes, long nextByte)
    {
        public readonly byte[] Bytes = bytes;
        public long NextByte = nextByte;
        public int Offset;
    }
}
