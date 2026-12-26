using System.Security.Cryptography;
using System.Text;
using SimMaster.Core;
using static System.Buffers.Binary.BinaryPrimitives;
using static SimMaster.Sensors.U3vFeatures;

namespace SimMaster.Sensors;

/// <summary>GenCP bootstrap, USB3 Vision stream/event maps and SFNC features. Serialized by U3vDevice.</summary>
internal sealed class U3vRegisters
{
    internal const int MaxTransfer = 65536;
    private const int Sbrm = 0x1000, Sirm = 0x2000, Eirm = 0x2100, Manifest = 0x3000, Xml = 0x10000;
    private const ushort InvalidParameter = 0x8002, InvalidAddress = 0x8003, ReadOnly = 0x8004;
    private readonly byte[] memory;
    private readonly CameraStream stream;
    private long lastAdjustment;
    public long TimestampNs { get; set; }
    public bool Streaming => Get(Sirm + 4) == 1 && Get(Acquisition) == 1;
    public bool Events => Get(Eirm) == 1;
    public bool TestEvent => Get(Eirm + 8) == 1;
    public int Format => Get(PixelFormat);
    public int TransferSize => Get(Sirm + 0x1c);
    public int TransferCount => Get(Sirm + 0x20);
    public int Final1 => Get(Sirm + 0x24);
    public int Final2 => Get(Sirm + 0x28);

    public U3vRegisters(CameraStream stream, U3vIdentity? identity = null)
    {
        var id = (identity ?? U3vIdentity.Default).Normalize();
        var archive = GetArchive(id.Model);
        memory = new byte[Xml + archive.Length];
        this.stream = stream;
        Set(0, 0x00010002); // GenCP 1.2
        Text(4, Vendor);
        Text(0x44, id.Model);
        Text(0x84, "SimMaster");
        Text(0xc4, "1.0.0");
        Text(0x104, "SimMaster virtual industrial camera");
        Text(0x144, id.Serial);
        Text(0x184, id.DeviceUserId);
        Set64(0x1c4, 0xf0d); // Name, events, timestamp, family, SBRM, endianness, written length
        Set(0x1cc, 500);
        Set64(0x1d0, Manifest);
        Set64(0x1d8, Sbrm);
        Set(0x1e8, 3000);
        Set64(0x1fc, 1); // nanoseconds per device tick
        Set(0x208, -1);
        Set(0x20c, -1);
        Set(Sbrm, 0x00010002);
        Set64(Sbrm + 4, 3); // SIRM and EIRM present
        Set(Sbrm + 0x14, MaxTransfer);
        Set(Sbrm + 0x18, MaxTransfer);
        Set(Sbrm + 0x1c, 1);
        Set64(Sbrm + 0x20, Sirm);
        Set(Sbrm + 0x28, 0x30);
        Set64(Sbrm + 0x2c, Eirm);
        Set(Sbrm + 0x34, 12);
        Set(Sbrm + 0x40, 8); // SuperSpeed
        Set(Sirm, 10 << 24); // 1 KiB transfer alignment
        Set(Sirm + 0x10, 52);
        Set(Sirm + 0x14, 32);
        Set(Sirm + 0x18, 1024);
        Set(Sirm + 0x2c, 1024);
        Set(Eirm + 4, 1024);
        Set64(Manifest, 1);
        Set(Manifest + 8, 0x01000000);
        Set(Manifest + 12, 0x01010400); // GenApi 1.1, ZIP, Device XML
        Set64(Manifest + 16, Xml);
        Set64(Manifest + 24, archive.Length);
        SHA1.HashData(archive, memory.AsSpan(Manifest + 32, 20)); // GenCP manifest field
        archive.CopyTo(memory, Xml);
        Set(PixelFormat, BayerRG8);
        Set(RateEnable, 1);
        SetFloat(FrameRate, stream.Settings.Fps);
        Refresh();
    }

    private void Text(int address, string value)
    {
        var slot = memory.AsSpan(address, 64);
        slot.Clear();
        if (!string.IsNullOrEmpty(value))
            Encoding.ASCII.GetBytes(value.AsSpan(0, Math.Min(value.Length, 63)), slot);
    }
    private void Set(int address, int value) => WriteInt32LittleEndian(memory.AsSpan(address), value);
    private void Set64(int address, long value) => WriteInt64LittleEndian(memory.AsSpan(address), value);
    private void SetFloat(int address, double value) => WriteSingleLittleEndian(memory.AsSpan(address), (float)value);
    private int Get(int address) => ReadInt32LittleEndian(memory.AsSpan(address));

    private void Refresh()
    {
        var current = stream.Settings;
        Set(Width, current.Width);
        Set(Height, current.Height);
        if (Get(RateEnable) != 0) SetFloat(FrameRate, current.Fps);
        SetFloat(Exposure, current.ExposureUs);
        SetFloat(Gain, current.GainDb);
        bool streamAuto = stream.AutoExposure;
        if (!streamAuto && Get(ExposureAuto) != 0) Set(ExposureAuto, 0);
        else if (streamAuto && Get(ExposureAuto) == 0) Set(ExposureAuto, 2);
        SetFloat(RateMeasured, stream.MeasuredFps);
        int size = current.Width * current.Height * ((Format >> 16) & 255) / 8;
        Set64(Sirm + 8, size);
        Set(PayloadSize, size);
    }

    public ushort Read(ulong address, Span<byte> target)
    {
        if (address > (ulong)(memory.Length - target.Length)) return InvalidAddress;
        if (address < Xml) Refresh();
        memory.AsSpan((int)address, target.Length).CopyTo(target);
        return 0;
    }

    public ushort Write(ulong address, ReadOnlySpan<byte> data)
    {
        if (address > (ulong)(memory.Length - data.Length)) return InvalidAddress;
        int start = (int)address, end = start + data.Length;
        if (data.Length == 0) return InvalidParameter;
        if ((start >= 0x184 && end <= 0x1c4) || (start >= 0x1e0 && end <= 0x1ec) ||
            (start >= Sbrm + 12 && end <= Sbrm + 20) || (start >= Sirm + 0x18 && end <= Sirm + 0x30))
        {
            data.CopyTo(memory.AsSpan(start));
            return 0;
        }
        if (data.Length != 4) return InvalidParameter;
        int value = ReadInt32LittleEndian(data);
        float number = ReadSingleLittleEndian(data);
        try
        {
            switch (start)
            {
                case 0x1f8:
                    if ((value & 1) != 0) Set64(0x1f0, TimestampNs);
                    return 0;
                case 0x204: break;
                case Sirm + 4: case Eirm: case Eirm + 8: case Acquisition:
                    if (value is < 0 or > 1) return InvalidParameter;
                    break;
                case PixelFormat:
                    if (!Formats.ContainsKey(value)) return InvalidParameter;
                    break;
                case Width: stream.Update(s => s with { Width = value }); break;
                case Height: stream.Update(s => s with { Height = value }); break;
                case FrameRate:
                    if (!float.IsFinite(number) || number is < 10 or > 240) return InvalidParameter;
                    if (Get(RateEnable) != 0) stream.Update(s => s with { Fps = (int)Math.Round(number) });
                    break;
                case RateEnable:
                    if (value is < 0 or > 1) return InvalidParameter;
                    int selected = (int)Math.Round(ReadSingleLittleEndian(memory.AsSpan(FrameRate)));
                    stream.Update(s => s with { Fps = value == 1 ? selected : 240 });
                    break;
                case Exposure: stream.Update(s => s with { ExposureUs = number }); break;
                case Gain: stream.Update(s => s with { GainDb = number }); break;
                case ExposureAuto:
                    if (value is < 0 or > 2) return InvalidParameter;
                    lastAdjustment = 0;
                    Set(start, value);
                    stream.SetAutoExposure(value != 0);
                    return 0;
                case GainAuto:
                    if (value is < 0 or > 2) return InvalidParameter;
                    lastAdjustment = 0;
                    break;
                case BalanceWhiteAuto:
                    if (value is < 0 or > 2) return InvalidParameter;
                    break;
                default: return ReadOnly;
            }
        }
        catch (ArgumentOutOfRangeException) { return InvalidParameter; }
        Set(start, value);
        return 0;
    }

    public void ConsumeTestEvent() => Set(Eirm + 8, 0);

    public void Reset()
    {
        Set(Sirm + 4, 0);
        Set(Acquisition, 0);
        Set(Eirm, 0);
        Set(Eirm + 8, 0);
        Set(0x204, 0);
        lastAdjustment = 0;
    }

    public void Meter(IndustrialFrame frame)
    {
        int exposure = Get(ExposureAuto), gain = Get(GainAuto);
        if (exposure == 0 && gain == 0) return;
        if (lastAdjustment != 0 && frame.TimestampNs >= lastAdjustment && frame.TimestampNs - lastAdjustment < 100_000_000) return;
        lastAdjustment = frame.TimestampNs;
        // Meter at most 64 x 64 evenly spaced samples of the actual rendered ROI.
        long sum = 0;
        int count = 0;
        int pixelCount = frame.Width * frame.Height;
        if (frame.Bgra.Length >= pixelCount * 4)
        {
            for (int y = 0; y < frame.Height; y += (frame.Height + 63) / 64)
            for (int x = 0; x < frame.Width; x += (frame.Width + 63) / 64)
            {
                int p = (y * frame.Width + x) * 4;
                sum += 29 * frame.Bgra[p] + 150 * frame.Bgra[p + 1] + 77 * frame.Bgra[p + 2];
                count++;
            }
        }
        else if (frame.BayerRg8 is { Length: > 0 } bayer && bayer.Length >= pixelCount)
        {
            int stepY = Math.Max(2, ((frame.Height + 63) / 64) & ~1);
            int stepX = Math.Max(2, ((frame.Width + 63) / 64) & ~1);
            int maxY = frame.Height - 1;
            int maxX = frame.Width - 1;
            for (int y = 0; y < frame.Height; y += stepY)
            {
                int yOdd = Math.Min(y + 1, maxY);
                int rowEven = y * frame.Width;
                int rowOdd = yOdd * frame.Width;
                for (int x = 0; x < frame.Width; x += stepX)
                {
                    int xOdd = Math.Min(x + 1, maxX);
                    int r = bayer[rowEven + x];
                    int g = (bayer[rowEven + xOdd] + bayer[rowOdd + x]) >> 1;
                    int b = bayer[rowOdd + xOdd];
                    sum += 29 * b + 150 * g + 77 * r;
                    count++;
                }
            }
        }
        if (count == 0) return;
        double correction = Math.Clamp(96 / Math.Max(1, sum / (256d * count)), .5, 2);
        if (Math.Abs(1 - correction) > .03)
        {
            stream.Update(s =>
            {
                double adjusted = exposure == 0 ? s.ExposureUs : Math.Clamp(s.ExposureUs * correction, 10, 1e6);
                double residual = correction * s.ExposureUs / adjusted;
                double db = gain == 0 ? s.GainDb : Math.Clamp(s.GainDb + 20 * Math.Log10(residual), 0, 48);
                return s with { ExposureUs = adjusted, GainDb = db };
            });
        }
        if (exposure == 1)
        {
            Set(ExposureAuto, 0);
            stream.SetAutoExposure(false);
        }
        if (gain == 1) Set(GainAuto, 0);
    }
}
