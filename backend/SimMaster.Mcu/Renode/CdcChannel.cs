using SimMaster.Core;

namespace SimMaster.Mcu;

/// <summary>Bounded, full duplex stream. The 1 kHz worker never waits for a host reader.</summary>
public sealed class CdcChannel
{
    private const int MaxQueuedBytes = 256 * 1024;
    private const int MaxPackets = 2048;
    private const int MaxTransfer = 1024;
    private readonly object gate = new();
    private readonly Queue<byte[]> outgoing = new();
    private readonly Queue<SerialPacket> incoming = new();
    private int offset, outgoingBytes, incomingBytes;
    private bool connected, closed;
    private int generation, sentGeneration, sentLength;
    private FirmwareUsbDescriptor? firmwareDescriptor;

    internal CdcChannel(string boardId, byte endpoint)
    {
        BoardId = boardId;
        Endpoint = endpoint;
        Peripheral = $"CDC{endpoint}";
    }

    internal byte Endpoint { get; }
    public string BoardId { get; }
    public string Peripheral { get; }
    public FirmwareUsbDescriptor? FirmwareDescriptor
    {
        get { lock (gate) return firmwareDescriptor; }
        internal set { lock (gate) firmwareDescriptor = value; }
    }
    public bool Connected
    {
        get { lock (gate) return connected; }
        set
        {
            lock (gate)
            {
                if (closed || connected == value) return;
                connected = value;
                generation++;
                outgoing.Clear();
                incoming.Clear();
                offset = outgoingBytes = incomingBytes = 0;
            }
        }
    }

    public bool TryWrite(ReadOnlySpan<byte> data)
    {
        lock (gate)
        {
            if (!connected || data.Length > ushort.MaxValue || outgoing.Count >= MaxPackets ||
                data.Length > MaxQueuedBytes - outgoingBytes) return false;
            if (!data.IsEmpty)
            {
                outgoing.Enqueue(data.ToArray());
                outgoingBytes += data.Length;
            }
            return true;
        }
    }

    public bool TryRead(out SerialPacket packet)
    {
        lock (gate)
        {
            if (!incoming.TryDequeue(out packet)) return false;
            incomingBytes -= packet.Data.Length;
            return true;
        }
    }

    internal void WriteRequest(BinaryWriter writer)
    {
        lock (gate)
        {
            bool changed = sentGeneration != generation;
            sentGeneration = generation;
            writer.Write(connected);
            writer.Write(changed);
            sentLength = 0;
            if (!connected) return;
            writer.Write(incoming.Count < MaxPackets && incomingBytes <= MaxQueuedBytes - ushort.MaxValue);
            var data = outgoing.Count == 0 ? [] : outgoing.Peek();
            sentLength = Math.Min(MaxTransfer, data.Length - offset);
            writer.Write((ushort)sentLength);
            if (sentLength > 0) writer.Write(data, offset, sentLength);
        }
    }

    internal void ReadReply(BinaryReader reader, long epochNs)
    {
        int consumed = reader.ReadUInt16();
        int length = reader.ReadUInt16();
        long time = length == 0 ? 0 : epochNs + reader.ReadInt64();
        var data = length == 0 ? [] : reader.ReadBytes(length);
        if (data.Length != length || consumed > sentLength) throw new InvalidDataException("Invalid CDC reply.");
        lock (gate)
        {
            // Unplug/replug can happen while Renode is executing the current quantum.
            if (!connected || sentGeneration != generation) return;
            if (consumed > 0)
            {
                outgoingBytes -= consumed;
                offset += consumed;
                if (offset == outgoing.Peek().Length)
                {
                    outgoing.Dequeue();
                    offset = 0;
                }
            }
            if (length > 0)
            {
                incoming.Enqueue(new SerialPacket(BoardId, Peripheral, data, time));
                incomingBytes += length;
            }
        }
    }

    internal void Close()
    {
        lock (gate)
        {
            Connected = false;
            closed = true;
        }
    }
}
