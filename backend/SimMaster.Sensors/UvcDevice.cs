using SimMaster.Core;
using static System.Buffers.Binary.BinaryPrimitives;

namespace SimMaster.Sensors;

/// <summary>UVC 1.1 over USB 3 bulk. The first reservation for a VS transfer starts capture.</summary>
internal sealed class UvcDevice : UsbDevice
{
    private const int Payload = 16 * 1024;
    private const int ClockHz = 48_000_000;
    internal static readonly (int Width, int Height)[] StandardPresets = [(1440, 1080), (1280, 1024), (1280, 720), (640, 480)];
    private readonly (int Width, int Height)[] sizes;

    internal static bool IsStandardPreset(int width, int height) => StandardPresets.Contains((width, height));
    internal bool SupportsSize(int width, int height) => sizes.Contains((width, height));

    internal void SyncDefaultSize(int width, int height, int fps)
    {
        lock (delivery)
        {
            if (stream.Streaming) return;
            int idx = Array.IndexOf(sizes, (width, height));
            if (idx < 0) return;
            probe = committed = Negotiate(committed[2] is 1 or 2 ? committed[2] : 1, idx + 1, fps);
        }
    }
    private readonly CameraStream stream;
    private readonly LockState delivery = new();
    private byte[] probe;
    private byte[] committed;
    private byte[]? image;
    private int imageLength;
    private byte[]? convertScratch;
    private int position;
    private byte fid;
    private uint pts;
    private long lastRead;
    private bool waiting;
    private readonly record struct Chunk(ReadOnlyMemory<byte> Bytes, bool End);
    private sealed class LockState
    {
        public Timer? Idle;
        public Chunk Pending;
    }

    public UvcIdentity Identity { get; }

    public UvcDevice(CameraStream stream, UvcIdentity? identity = null)
        : this(stream, (identity ?? UvcIdentity.Default).Normalize(), true) { }

    private UvcDevice(CameraStream stream, UvcIdentity id, bool _)
        : base(1, id.VendorId, id.ProductId, id.Vendor, id.Product, id.Serial, true, 0xef, 2, 1)
    {
        Identity = id;
        this.stream = stream;
        var current = stream.Settings;
        sizes = StandardPresets.Contains((current.Width, current.Height)) ? StandardPresets : [.. StandardPresets, (current.Width, current.Height)];
        probe = committed = Negotiate(1, Array.IndexOf(sizes, (current.Width, current.Height)) + 1, current.Fps);
        BuildConfiguration();
    }

    private void BuildConfiguration()
    {
        List<byte> body =
        [
            8, 11, 0, 2, 14, 3, 0, 0,
            9, 4, 0, 0, 0, 14, 1, 0, 0,
            13, 36, 1, 0x10, 1, 52, 0, 0, 0x6c, 0xdc, 2, 1, 1,
            18, 36, 2, 1, 1, 2, 0, 0, 0, 0, 0, 0, 0, 0, 3, 0x0a, 0, 0,
            12, 36, 5, 2, 1, 0, 0, 2, 0, 2, 0, 0,
            9, 36, 3, 3, 1, 1, 0, 2, 0,
            9, 4, 1, 0, 1, 14, 2, 0, 0
        ];
        int start = body.Count;
        body.AddRange(new byte[] { 15, 36, 1, 2, 0, 0, 0x81, 0, 3, 0, 0, 0, 1, 0, 0 });
        for (byte format = 1; format <= 2; format++)
        {
            if (format == 1)
                body.AddRange(new byte[] { 11, 36, 6, 1, (byte)sizes.Length, 0, 1, 0, 0, 0, 0 });
            else
                body.AddRange(new byte[] { 27, 36, 4, 2, (byte)sizes.Length, 89, 85, 89, 50, 0, 0, 16, 0,
                    0x80, 0, 0, 0xaa, 0, 0x38, 0x9b, 0x71, 16, 1, 0, 0, 0, 0 });
            for (int i = 0; i < sizes.Length; i++)
            {
                var (width, height) = sizes[i];
                var frame = new byte[38];
                frame[0] = 38;
                frame[1] = 36;
                frame[2] = format == 1 ? (byte)7 : (byte)5;
                frame[3] = (byte)(i + 1);
                WriteUInt16LittleEndian(frame.AsSpan(5), (ushort)width);
                WriteUInt16LittleEndian(frame.AsSpan(7), (ushort)height);
                WriteInt32LittleEndian(frame.AsSpan(9), width * height * (format == 1 ? 8 : 160));
                WriteUInt32LittleEndian(frame.AsSpan(13), (uint)Math.Min(uint.MaxValue, width * height * 16L * 240));
                WriteInt32LittleEndian(frame.AsSpan(17), width * height * 2);
                WriteInt32LittleEndian(frame.AsSpan(21), Interval(120));
                WriteInt32LittleEndian(frame.AsSpan(26), Interval(240));
                WriteInt32LittleEndian(frame.AsSpan(30), Interval(10));
                WriteInt32LittleEndian(frame.AsSpan(34), 1);
                body.AddRange(frame);
            }
            body.AddRange(new byte[] { 6, 36, 13, 1, 1, 4 });
        }
        int total = body.Count - start;
        body[start + 4] = (byte)total;
        body[start + 5] = (byte)(total >> 8);
        body.AddRange(new byte[] { 7, 5, 0x81, 2, 0, 4, 0, 6, 48, 15, 0, 0, 0 });
        Configure(2, body);
    }

    private static int Interval(int fps) => (int)Math.Round(10_000_000d / fps);

    private byte[] Negotiate(int format, int index, int fps)
    {
        var (width, height) = sizes[index - 1];
        var data = new byte[34];
        data[0] = 1;
        data[2] = (byte)format;
        data[3] = (byte)index;
        WriteInt32LittleEndian(data.AsSpan(4), Interval(fps));
        WriteInt32LittleEndian(data.AsSpan(18), width * height * 2);
        WriteInt32LittleEndian(data.AsSpan(22), Payload);
        WriteInt32LittleEndian(data.AsSpan(26), ClockHz);
        data[30] = 3;
        data[31] = data[32] = data[33] = 1;
        return data;
    }

    protected override byte[]? ClassControl(UsbSetup request, byte[] output)
    {
        int unit = request.Index >> 8, selector = request.Value >> 8;
        if (request.Index == 1 && selector is 1 or 2)
        {
            lock (delivery) return VideoControl(request.Request, selector, output);
        }
        if (unit == 1 && selector == 2) return Scalar(request.Request, output, 1, 1, 1, 1, 1, _ => { }); // manual
        if (unit == 1 && selector == 4)
            return Scalar(request.Request, output, 4, 1, 10000, 20, (int)Math.Round(stream.Settings.ExposureUs / 100),
                v => stream.Update(s => s with { ExposureUs = v * 100d }));
        if (unit == 2 && selector == 4)
            return Scalar(request.Request, output, 2, 0, 480, 0, (int)Math.Round(stream.Settings.GainDb * 10),
                v => stream.Update(s => s with { GainDb = v * .1 }));
        return null;
    }

    private static byte[]? Scalar(byte request, byte[] output, int size, int min, int max, int standard, int current, Action<int> set)
    {
        if (request == 0x86) return [3];
        if (request == 0x85) return [(byte)size, 0];
        if (request == 1 && output.Length == size)
        {
            int value = size switch { 1 => output[0], 2 => ReadUInt16LittleEndian(output), _ => ReadInt32LittleEndian(output) };
            if (value < min || value > max) return null;
            set(value);
            return [];
        }
        int read = request switch { 0x81 => Math.Clamp(current, min, max), 0x82 => min, 0x83 => max, 0x84 => 1, 0x87 => standard, _ => -1 };
        if (read < 0) return null;
        byte[] answer = new byte[4];
        WriteInt32LittleEndian(answer, read);
        return answer[..size];
    }

    private byte[]? VideoControl(byte request, int selector, byte[] output)
    {
        if (request == 0x85) return [34, 0];
        if (request == 0x86) return [3];
        if (request == 0x81) return selector == 1 ? probe : committed;
        if (request == 0x87) return Negotiate(1, 1, 120);
        if (request is 0x82 or 0x83) return Negotiate(probe[2], probe[3], request == 0x82 ? 240 : 10);
        if (request != 1 || output.Length < 26 || output[2] is < 1 or > 2 || output[3] < 1 || output[3] > sizes.Length) return null;
        uint interval = ReadUInt32LittleEndian(output.AsSpan(4));
        int fps = interval == 0 ? 120 : Math.Clamp((int)Math.Round(10_000_000d / interval), 10, 240);
        probe = Negotiate(output[2], output[3], fps);
        if (selector == 2)
        {
            committed = probe;
            image = null;
            imageLength = 0;
            delivery.Pending = default;
            stream.SetPreferRawMjpeg(committed[2] == 1);
            var (width, height) = sizes[output[3] - 1];
            stream.Update(s => s with { Width = width, Height = height, Fps = fps });
        }
        return [];
    }

    public override async ValueTask<ReadOnlyMemory<byte>?> TransferAsync(int endpoint, int length, byte[] output, CancellationToken ct)
    {
        if (endpoint != 0x81 || length == 0) return null;
        lock (delivery)
        {
            stream.SetPreferRawMjpeg(committed[2] == 1);
            stream.SetStreaming(true);
            lastRead = Environment.TickCount64;
            delivery.Idle ??= new Timer(CheckIdle, null, 1000, 500);
        }
        while (true)
        {
            byte[] reservation;
            byte[]? scratch;
            lock (delivery)
            {
                if (image != null) return ReadChunk(length);
                reservation = committed;
                scratch = convertScratch;
                waiting = true;
            }
            IndustrialFrame frame;
            try { frame = await stream.ReadAsync(ct).ConfigureAwait(false); }
            finally
            {
                lock (delivery)
                {
                    waiting = false;
                    lastRead = Environment.TickCount64;
                }
            }
            try
            {
                bool wantMjpeg = reservation[2] == 1;
                byte[]? nextImage;
                int nextLength;
                if (wantMjpeg && frame.EncodedMjpeg is { Length: > 0 } rawMjpeg)
                {
                    nextImage = rawMjpeg;
                    nextLength = rawMjpeg.Length;
                }
                else
                {
                    int pixelCount = frame.Width * frame.Height;
                    bool hasBgra = frame.Bgra.Length >= pixelCount * 4;
                    bool hasBayer = frame.BayerRg8 is { Length: > 0 } b && b.Length >= pixelCount;
                    if (!hasBgra && !hasBayer)
                        continue;
                    nextLength = CameraPixels.ConvertInto(frame, wantMjpeg ? CameraFormat.Mjpeg : CameraFormat.Yuy2, ref scratch);
                    if (nextLength == 0 || scratch == null)
                        continue;
                    nextImage = scratch;
                }
                lock (delivery)
                {
                    if (committed != reservation) continue;
                    if (!wantMjpeg || frame.EncodedMjpeg is not { Length: > 0 })
                        convertScratch = scratch;
                    pts = (uint)(frame.TimestampNs / 1000 * 48);
                    image = nextImage;
                    imageLength = nextLength;
                    position = 0;
                    fid ^= 1;
                }
            }
            finally { stream.Return(frame); }
        }
    }

    private ReadOnlyMemory<byte> ReadChunk(int length)
    {
        if (delivery.Pending.Bytes.IsEmpty)
        {
            int count = Math.Min(Payload - 6, imageLength - position);
            // A short payload that ends exactly on a packet boundary would need a USB ZLP.
            if (count < Payload - 6 && (count + 6) % 1024 == 0) count--;
            bool end = position + count == imageLength;
            byte[] packet = GC.AllocateUninitializedArray<byte>(count + 6);
            packet[0] = 6;
            packet[1] = (byte)(0x84 | fid | (end ? 2 : 0));
            WriteUInt32LittleEndian(packet.AsSpan(2), pts);
            image!.AsSpan(position, count).CopyTo(packet.AsSpan(6));
            position += count;
            delivery.Pending = new(packet, end);
        }
        var chunk = delivery.Pending;
        int take = Math.Min(length, chunk.Bytes.Length);
        delivery.Pending = new(chunk.Bytes[take..], chunk.End);
        if (delivery.Pending.Bytes.IsEmpty && chunk.End)
        {
            image = null;
            imageLength = 0;
        }
        return chunk.Bytes[..take];
    }

    private void CheckIdle(object? unused)
    {
        lock (delivery)
        {
            if (!waiting && image == null && Environment.TickCount64 - lastRead >= 5000) Stop();
        }
    }

    private void Stop()
    {
        delivery.Idle?.Dispose();
        delivery.Idle = null;
        delivery.Pending = default;
        image = null;
        imageLength = 0;
        stream.SetPreferRawMjpeg(false);
        stream.SetStreaming(false);
    }

    protected override void ResetDeviceState()
    {
        lock (delivery) Stop();
    }

    protected override void ClearEndpointHalt(byte endpoint)
    {
        if (endpoint == 0x81)
        {
            lock (delivery)
            {
                image = null;
                imageLength = 0;
                delivery.Pending = default;
            }
        }
    }

    protected override void Disconnect()
    {
        lock (delivery)
        {
            base.Disconnect();
            Stop();
        }
    }
}
