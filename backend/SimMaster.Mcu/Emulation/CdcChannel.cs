using SimMaster.Core;

namespace SimMaster.Mcu;

/// <summary>Bounded, full duplex stream. The 1 kHz worker never waits for a host reader.</summary>
public sealed class CdcChannel
{
    private const int MaxQueuedBytes = 256 * 1024;
    private const int MaxPackets = 2048;
    private const int MaxBytesPerStep = 1024;
    private readonly object gate = new();
    private readonly Queue<byte[]> outgoing = new();
    private readonly Queue<SerialPacket> incoming = new();
    private readonly byte[] stepBuffer = new byte[MaxBytesPerStep];
    private readonly SemaphoreSlim rxSignal = new(0, 1);
    private readonly SemaphoreSlim txSignal = new(0, 1);
    private int offset, outgoingBytes, incomingBytes;
    private bool connected, closed;
    private long bytesAccepted;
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
    public long BytesAccepted { get { lock (gate) return bytesAccepted; } }
    public bool IsClosed { get { lock (gate) return closed; } }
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
            bool changed;
            lock (gate)
            {
                if (closed || connected == value) return;
                connected = value;
                generation++;
                outgoing.Clear();
                incoming.Clear();
                offset = outgoingBytes = incomingBytes = 0;
                changed = true;
            }
            if (changed) NotifyStateChanged();
        }
    }

    public Task WaitRxAsync(CancellationToken ct) => rxSignal.WaitAsync(ct);
    public Task WaitTxAsync(CancellationToken ct) => txSignal.WaitAsync(ct);

    public void NotifyStateChanged()
    {
        Pulse(rxSignal);
        Pulse(txSignal);
    }

    private static void Pulse(SemaphoreSlim signal)
    {
        if (signal.CurrentCount == 0)
        {
            try { signal.Release(); }
            catch (SemaphoreFullException) { }
            catch (ObjectDisposedException) { }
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
        bool signalTx = false;
        lock (gate)
        {
            bool changed = sentGeneration != generation;
            sentGeneration = generation;
            writer.Write(connected);
            writer.Write(changed);
            sentLength = 0;
            if (!connected)
            {
                signalTx = changed;
            }
            else
            {
                writer.Write(incoming.Count < MaxPackets && incomingBytes <= MaxQueuedBytes - ushort.MaxValue);
                int total = 0;
                int skip = offset;
                foreach (var chunk in outgoing)
                {
                    int avail = chunk.Length - skip;
                    if (avail > 0)
                    {
                        int take = Math.Min(MaxBytesPerStep - total, avail);
                        Buffer.BlockCopy(chunk, skip, stepBuffer, total, take);
                        total += take;
                    }
                    skip = 0;
                    if (total == MaxBytesPerStep) break;
                }
                sentLength = total;
                writer.Write((ushort)sentLength);
                if (sentLength > 0) writer.Write(stepBuffer, 0, sentLength);
            }
        }
        if (signalTx) Pulse(txSignal);
    }

    internal void ReadReply(BinaryReader reader, long epochNs)
    {
        int consumed = reader.ReadUInt16();
        int length = reader.ReadUInt16();
        long time = length == 0 ? 0 : epochNs + reader.ReadInt64();
        var data = length == 0 ? [] : reader.ReadBytes(length);
        if (data.Length != length || consumed > sentLength) throw new InvalidDataException("Invalid CDC reply.");
        bool txDrained = false;
        bool rxAvailable = false;
        lock (gate)
        {
            // Unplug/replug can happen while the emulator is executing the current quantum.
            if (!connected || sentGeneration != generation) return;
            if (consumed > 0)
            {
                bytesAccepted += consumed;
                int remaining = consumed;
                outgoingBytes = Math.Max(0, outgoingBytes - consumed);
                while (remaining > 0 && outgoing.Count > 0)
                {
                    int headAvail = outgoing.Peek().Length - offset;
                    if (remaining >= headAvail)
                    {
                        remaining -= headAvail;
                        outgoing.Dequeue();
                        offset = 0;
                    }
                    else
                    {
                        offset += remaining;
                        remaining = 0;
                    }
                }
                txDrained = true;
            }
            if (length > 0)
            {
                incoming.Enqueue(new SerialPacket(BoardId, Peripheral, data, time));
                incomingBytes += length;
                rxAvailable = true;
            }
        }
        if (txDrained) Pulse(txSignal);
        if (rxAvailable) Pulse(rxSignal);
    }

    internal void Close()
    {
        lock (gate)
        {
            if (closed) return;
            if (connected)
            {
                connected = false;
                generation++;
                outgoing.Clear();
                incoming.Clear();
                offset = outgoingBytes = incomingBytes = 0;
            }
            closed = true;
        }
        NotifyStateChanged();
    }
}
