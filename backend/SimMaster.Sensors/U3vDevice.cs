using System.Threading.Channels;
using SimMaster.Core;
using static System.Buffers.Binary.BinaryPrimitives;
using static SimMaster.Sensors.U3vFeatures;

namespace SimMaster.Sensors;

/// <summary>USB3 Vision 1.2 control, event and stream interfaces over SuperSpeed bulk endpoints.</summary>
internal sealed class U3vDevice : UsbDevice
{
    private const ushort ReadMem = 0x0800, WriteMem = 0x0802;
    private const long IdleTimeoutMs = 10_000;
    private readonly U3vRegisters registers;
    private readonly CameraStream stream;
    private readonly object gate = new();
    private readonly Pipe responses = new(), events = new();
    private readonly byte[] command = new byte[U3vRegisters.MaxTransfer];
    private int received;
    private ushort eventId;
    private ulong blockId;
    private TaskCompletionSource started = new(TaskCreationOptions.RunContinuationsAsynchronously);
    private CancellationTokenSource? acquisitionCts;
    private U3vBlock? block;
    private byte[]? pixelScratch;
    private Timer? idle;
    private long lastRead;
    private int generation, waiting;

    public U3vIdentity Identity { get; }

    public U3vDevice(CameraStream stream, U3vIdentity? identity = null)
        : this(stream, (identity ?? U3vIdentity.Default).Normalize(), true) { }

    private U3vDevice(CameraStream stream, U3vIdentity id, bool _)
        : base(1, U3vIdentity.VendorId, U3vIdentity.ProductId, U3vIdentity.Vendor, id.Model, id.Serial, true, 0xef, 2, 1)
    {
        Identity = id;
        this.stream = stream;
        registers = new(stream, id);
        byte guid = AddString("2BDF" + id.Serial), family = AddString("SimMaster"), version = AddString("1.0.0");
        byte info = AddString("SimMaster virtual industrial camera");
        byte user = string.IsNullOrEmpty(id.DeviceUserId) ? (byte)0 : AddString(id.DeviceUserId);
        Configure(3,
        [
            8, 11, 0, 3, 0xef, 5, 0, 2,
            9, 4, 0, 0, 2, 0xef, 5, 0, 0,
            20, 0x24, 1, 2, 0, 1, 0, 2, 0, 1, 0, guid, 1, 2, family, version, info, 3, user, 8,
            7, 5, 0x01, 2, 0, 4, 0, 6, 0x30, 0, 0, 0, 0,
            7, 5, 0x81, 2, 0, 4, 0, 6, 0x30, 0, 0, 0, 0,
            9, 4, 1, 0, 1, 0xef, 5, 1, 0,
            7, 5, 0x82, 2, 0, 4, 0, 6, 0x30, 0, 0, 0, 0,
            9, 4, 2, 0, 1, 0xef, 5, 2, 0,
            7, 5, 0x83, 2, 0, 4, 0, 6, 0x30, 15, 0, 0, 0
        ]);
    }

    public override async ValueTask<ReadOnlyMemory<byte>?> TransferAsync(int endpoint, int length, byte[] output, CancellationToken ct)
    {
        if (length == 0) return ReadOnlyMemory<byte>.Empty;
        switch (endpoint)
        {
            case 1:
                lock (gate) return Submit(output) ? ReadOnlyMemory<byte>.Empty : (ReadOnlyMemory<byte>?)null;
            case 0x81: return await responses.ReadAsync(length, ct).ConfigureAwait(false);
            case 0x82: return await events.ReadAsync(length, ct).ConfigureAwait(false);
            case 0x83: return await ImageAsync(length, ct).ConfigureAwait(false);
            default: return null;
        }
    }

    private bool Submit(ReadOnlySpan<byte> data)
    {
        // Large writes can cross USB/IP request boundaries.
        while (!data.IsEmpty)
        {
            int expected = received < 12 ? 12 : 12 + ReadUInt16LittleEndian(command.AsSpan(8));
            if (expected > command.Length) { received = 0; return false; }
            int count = Math.Min(expected - received, data.Length);
            data[..count].CopyTo(command.AsSpan(received));
            received += count;
            data = data[count..];
            if (received < 12) continue;
            if (!command.AsSpan(0, 4).SequenceEqual("U3VC"u8)) { received = 0; return false; }
            if (received != 12 + ReadUInt16LittleEndian(command.AsSpan(8))) continue;
            byte[] reply = Execute(command.AsSpan(0, received));
            received = 0;
            if (!responses.Write(reply)) return false;
        }
        return true;
    }

    private byte[] Execute(ReadOnlySpan<byte> request)
    {
        ushort op = ReadUInt16LittleEndian(request[6..]);
        int size = op == ReadMem && request.Length == 24 ? ReadUInt16LittleEndian(request[22..]) : 4;
        if (size + 12 > U3vRegisters.MaxTransfer) size = 0;
        byte[] ack = new byte[size + 12];
        "U3VC"u8.CopyTo(ack);
        WriteUInt16LittleEndian(ack.AsSpan(6), (ushort)(op + 1));
        request[10..12].CopyTo(ack.AsSpan(10));
        ushort status;
        if (op != ReadMem && op != WriteMem) status = 0x8001;
        else if (request.Length < 20 || size == 0 || (op == ReadMem && request.Length != 24)) status = 0x8002;
        else
        {
            ulong address = ReadUInt64LittleEndian(request[12..]);
            if (op == ReadMem) status = registers.Read(address, ack.AsSpan(12));
            else
            {
                bool active = registers.Streaming;
                status = registers.Write(address, request[20..]);
                WriteUInt16LittleEndian(ack.AsSpan(14), (ushort)(request.Length - 20));
                if (status == 0)
                {
                    if (active != registers.Streaming) ChangeAcquisition();
                    if (registers.Events && registers.TestEvent)
                    {
                        Event(0x4fff);
                        registers.ConsumeTestEvent();
                    }
                }
            }
        }
        WriteUInt16LittleEndian(ack.AsSpan(4), status);
        if (status != 0) return ack[..12];
        WriteUInt16LittleEndian(ack.AsSpan(8), (ushort)size);
        return ack;
    }

    private void Event(ushort code)
    {
        byte[] packet = new byte[24];
        "U3VE"u8.CopyTo(packet);
        WriteUInt16LittleEndian(packet.AsSpan(6), 0x0c00);
        WriteUInt16LittleEndian(packet.AsSpan(8), 12);
        WriteUInt16LittleEndian(packet.AsSpan(10), ++eventId);
        WriteUInt16LittleEndian(packet.AsSpan(12), 12);
        WriteUInt16LittleEndian(packet.AsSpan(14), code);
        WriteInt64LittleEndian(packet.AsSpan(16), registers.TimestampNs);
        events.Write(packet);
    }

    private void ChangeAcquisition()
    {
        generation++;
        CancelAcquisitionCtsLocked();
        if (registers.Streaming)
        {
            acquisitionCts = new CancellationTokenSource();
            StartCapture();
            started.TrySetResult();
        }
        else
        {
            if (started.Task.IsCompleted) started = new(TaskCreationOptions.RunContinuationsAsynchronously);
            StopCapture();
        }
    }

    private void CancelAcquisitionCtsLocked()
    {
        var cts = acquisitionCts;
        acquisitionCts = null;
        if (cts != null)
        {
            try { cts.Cancel(); } catch (ObjectDisposedException) { }
            try { cts.Dispose(); } catch (ObjectDisposedException) { }
        }
    }

    private async ValueTask<ReadOnlyMemory<byte>> ImageAsync(int length, CancellationToken ct)
    {
        while (true)
        {
            Task? wait;
            int current;
            CancellationTokenSource? linked = null;
            lock (gate)
            {
                wait = registers.Streaming ? null : started.Task;
                current = generation;
                if (wait == null)
                {
                    StartCapture();
                    if (block != null) return Chunk(length);
                    acquisitionCts ??= new CancellationTokenSource();
                    linked = CancellationTokenSource.CreateLinkedTokenSource(ct, acquisitionCts.Token);
                    waiting++;
                }
            }
            if (wait != null)
            {
                await wait.WaitAsync(ct).ConfigureAwait(false);
                continue;
            }
            IndustrialFrame frame;
            try
            {
                using (linked)
                {
                    frame = await stream.ReadAsync(linked!.Token).ConfigureAwait(false);
                }
            }
            catch (OperationCanceledException) when (!ct.IsCancellationRequested)
            {
                return ReadOnlyMemory<byte>.Empty;
            }
            finally
            {
                lock (gate)
                {
                    waiting--;
                    lastRead = Environment.TickCount64;
                }
            }
            try
            {
                int pixelCount = frame.Width * frame.Height;
                bool hasBgra = frame.Bgra.Length >= pixelCount * 4;
                bool hasBayer = frame.BayerRg8 is { Length: > 0 } b && b.Length >= pixelCount;
                if (!hasBgra && !hasBayer)
                    continue;
                int format;
                byte[]? scratch;
                lock (gate)
                {
                    if (current != generation)
                    {
                        if (!registers.Streaming) return ReadOnlyMemory<byte>.Empty;
                        continue;
                    }
                    format = registers.Format;
                    registers.Meter(frame);
                    scratch = pixelScratch;
                }
                int pixelLen = CameraPixels.ConvertInto(frame, Formats[format], ref scratch);
                lock (gate)
                {
                    if (current != generation)
                    {
                        if (!registers.Streaming) return ReadOnlyMemory<byte>.Empty;
                        continue;
                    }
                    pixelScratch = scratch;
                    registers.TimestampNs = frame.TimestampNs;
                    block = new(++blockId, frame, format, scratch ?? [], pixelLen, registers);
                    return Chunk(length);
                }
            }
            finally { stream.Return(frame); }
        }
    }

    private ReadOnlyMemory<byte> Chunk(int length)
    {
        lastRead = Environment.TickCount64;
        var bytes = block!.Read(length);
        if (block.Done) block = null;
        return bytes;
    }

    private void StartCapture()
    {
        lastRead = Environment.TickCount64;
        stream.SetPreferRawMjpeg(false);
        stream.SetStreaming(true);
        idle ??= new Timer(CheckIdle, null, 1000, 1000);
    }

    private void CheckIdle(object? state)
    {
        lock (gate)
        {
            // Never discard an in-flight block mid-frame; tolerate brief OpenVINO compile pauses between frames.
            if (waiting == 0 && block == null && Environment.TickCount64 - lastRead >= IdleTimeoutMs)
                StopCapture();
        }
    }

    private void StopCapture()
    {
        idle?.Dispose();
        idle = null;
        block = null;
        stream.SetStreaming(false);
    }

    protected override void ResetDeviceState()
    {
        lock (gate)
        {
            registers.Reset();
            ChangeAcquisition();
            responses.Clear();
            events.Clear();
            block = null;
            pixelScratch = null;
            received = 0;
        }
    }

    protected override void ClearEndpointHalt(byte endpoint)
    {
        lock (gate)
        {
            switch (endpoint)
            {
                case 0x01:
                    received = 0;
                    break;
                case 0x81:
                    responses.Clear();
                    break;
                case 0x82:
                    events.Clear();
                    break;
                case 0x83:
                    block = null;
                    pixelScratch = null;
                    generation++;
                    CancelAcquisitionCtsLocked();
                    if (registers.Streaming)
                        acquisitionCts = new CancellationTokenSource();
                    break;
            }
        }
    }

    protected override void Disconnect()
    {
        lock (gate)
        {
            base.Disconnect();
            registers.Reset();
            ChangeAcquisition();
            responses.Clear();
            events.Clear();
            block = null;
            pixelScratch = null;
            received = 0;
        }
    }

    // USB/IP serializes requests per endpoint. Retain unread tails across short IN buffers.
    private sealed class Pipe
    {
        private readonly object unreadGate = new();
        private readonly Channel<byte[]> queue = Channel.CreateBounded<byte[]>(32);
        private ReadOnlyMemory<byte> unread;
        public bool Write(byte[] packet) => queue.Writer.TryWrite(packet);
        public async ValueTask<ReadOnlyMemory<byte>> ReadAsync(int length, CancellationToken ct)
        {
            ReadOnlyMemory<byte> current;
            lock (unreadGate) current = unread;
            if (current.IsEmpty) current = await queue.Reader.ReadAsync(ct).ConfigureAwait(false);
            int count = Math.Min(length, current.Length);
            var result = current[..count];
            lock (unreadGate) unread = current[count..];
            return result;
        }
        public void Clear()
        {
            lock (unreadGate) unread = default;
            while (queue.Reader.TryRead(out _)) { }
        }
    }
}
