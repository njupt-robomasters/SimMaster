using SimMaster.Mcu;

namespace SimMaster.Sensors;

public readonly record struct SerialActivity(string Board, string Name, bool Open, long ToBoard, long FromBoard);

internal sealed class SerialDevice : UsbDevice
{
    private sealed class Port(CdcChannel channel)
    {
        internal readonly CdcChannel Channel = channel;
        internal byte[] Line = [0, 0xc2, 1, 0, 0, 0, 8]; // 115200 8N1
        private ReadOnlyMemory<byte> unread;
        private int generation;
        internal long ToBoard, FromBoard;

        public void SetDtr(bool connected)
        {
            lock (this)
            {
                if (!connected)
                {
                    // A partial IN has already left CdcChannel. Discard that tail
                    // as well as any OUT waiting for capacity on the old handle.
                    unread = default;
                    generation++;
                }
                Channel.Connected = connected;
            }
            if (!connected) Channel.NotifyStateChanged();
        }

        public async ValueTask<ReadOnlyMemory<byte>?> SendAsync(byte[] output, CancellationToken ct)
        {
            int current;
            lock (this) current = generation;
            int offset = 0;
            while (offset < output.Length)
            {
                ct.ThrowIfCancellationRequested();
                int count = Math.Min(16384, output.Length - offset);
                lock (this)
                {
                    // If DTR is low or channel is disconnected/closed, complete immediately rather than
                    // blocking USB/IP tails[bulkOut] (which would stall Linux close(/dev/ttyACM0) for 30s).
                    if (current != generation || !Channel.Connected || Channel.IsClosed)
                        return ReadOnlyMemory<byte>.Empty;
                    if (Channel.TryWrite(output.AsSpan(offset, count)))
                    {
                        Interlocked.Add(ref ToBoard, count);
                        offset += count;
                        continue;
                    }
                }
                await Channel.WaitTxAsync(ct).ConfigureAwait(false);
            }
            return ReadOnlyMemory<byte>.Empty;
        }

        public async ValueTask<ReadOnlyMemory<byte>?> ReceiveAsync(int length, CancellationToken ct)
        {
            if (length == 0) return ReadOnlyMemory<byte>.Empty;
            int current;
            lock (this) current = generation;
            while (true)
            {
                ct.ThrowIfCancellationRequested();
                lock (this)
                {
                    if (current != generation || Channel.IsClosed) return ReadOnlyMemory<byte>.Empty;
                    if (unread.IsEmpty && Channel.TryRead(out var packet)) unread = packet.Data;
                    if (!unread.IsEmpty)
                    {
                        int sent = Math.Min(length, unread.Length);
                        var result = unread[..sent];
                        unread = unread[sent..];
                        Interlocked.Add(ref FromBoard, sent);
                        return result;
                    }
                }
                await Channel.WaitRxAsync(ct).ConfigureAwait(false);
            }
        }
    }

    private readonly Port[] ports;
    public IReadOnlyList<SerialActivity> Activity => ports.Select(p => new SerialActivity(p.Channel.BoardId,
        p.Channel.Peripheral, p.Channel.Connected, Interlocked.Read(ref p.ToBoard), Interlocked.Read(ref p.FromBoard))).ToArray();

    public SerialIdentity Identity { get; }

    public SerialDevice(IReadOnlyList<CdcChannel> channels, SerialIdentity? identity = null)
        : this(channels, (identity ?? SerialIdentity.Default).Normalize(), true) { }

    private SerialDevice(IReadOnlyList<CdcChannel> channels, SerialIdentity id, bool _)
        : base(2, id.VendorId, id.ProductId, id.Vendor, id.Product, id.Serial, false, 0xef, 2, 1)
    {
        Identity = id;
        if (channels.Count is < 1 or > 7) throw new ArgumentOutOfRangeException(nameof(channels));
        ports = channels.Select(c => new Port(c)).ToArray();
        List<byte> body = [];
        for (int i = 0; i < ports.Length; i++)
        {
            byte control = (byte)(2 * i), data = (byte)(control + 1), bulk = (byte)(control + 2);
            var name = AddString($"{channels[i].BoardId} {channels[i].Peripheral}");
            body.AddRange(new byte[]
            {
                8, 11, control, 2, 2, 2, 1, name, // interface association
                9, 4, control, 0, 1, 2, 2, 1, name,
                5, 0x24, 0, 0x20, 1, // CDC 1.20
                5, 0x24, 1, 0, data,
                4, 0x24, 2, 2,
                5, 0x24, 6, control, data,
                7, 5, (byte)(0x80 | data), 3, 16, 0, 9,
                9, 4, data, 0, 2, 10, 0, 0, name,
                7, 5, bulk, 2, 0, 2, 0,
                7, 5, (byte)(0x80 | bulk), 2, 0, 2, 0
            });
        }
        Configure((byte)(2 * ports.Length), body);
    }

    protected override byte[]? ClassControl(UsbSetup request, byte[] output)
    {
        int index = request.Index / 2;
        if (index >= ports.Length || request.Index % 2 != 0) return null;
        var port = ports[index];
        switch (request.Request)
        {
            case 0x20 when output.Length == 7: port.Line = output; return [];
            case 0x21: return port.Line;
            case 0x22: port.SetDtr((request.Value & 1) != 0); return [];
            case 0x23: return [];
            default: return null;
        }
    }

    public override async ValueTask<ReadOnlyMemory<byte>?> TransferAsync(int endpoint, int length, byte[] output, CancellationToken ct)
    {
        int ep = endpoint & 15;
        int index = (ep - 1) / 2;
        if (index >= ports.Length) return null;
        var port = ports[index];
        if (ep % 2 == 1)
        {
            // No serial-state change. Linux keeps the interrupt request outstanding.
            await Task.Delay(Timeout.Infinite, ct).ConfigureAwait(false);
            return null;
        }
        if (endpoint < 128) return await port.SendAsync(output, ct).ConfigureAwait(false);
        return await port.ReceiveAsync(length, ct).ConfigureAwait(false);
    }

    protected override void ResetDeviceState()
    {
        foreach (var port in ports) port.SetDtr(false);
    }

    protected override void Disconnect()
    {
        base.Disconnect();
        foreach (var port in ports) port.SetDtr(false);
    }
}
