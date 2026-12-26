using System.Text;
using static System.Buffers.Binary.BinaryPrimitives;

namespace SimMaster.Sensors;

internal readonly record struct UsbSetup(byte Type, byte Request, ushort Value, ushort Index, ushort Length)
{
    public static UsbSetup Parse(ReadOnlySpan<byte> s) => new(s[0], s[1], ReadUInt16LittleEndian(s[2..]),
        ReadUInt16LittleEndian(s[4..]), ReadUInt16LittleEndian(s[6..]));
}

internal abstract class UsbDevice
{
    private readonly Dictionary<byte, string> strings = new();
    private int claimed;
    private readonly CancellationTokenSource removed = new();
    public CancellationToken Removed => removed.Token;
    public bool Attached => Volatile.Read(ref claimed) != 0;
    public bool Claim() => Interlocked.CompareExchange(ref claimed, 1, 0) == 0;
    public void Remove() => removed.Cancel();
    public void Release()
    {
        Disconnect();
        Volatile.Write(ref claimed, 0);
    }

    public int Number { get; }
    public string BusId => $"1-{Number}";
    public byte[] Descriptor { get; }
    public byte[] Configuration { get; private set; } = [];
    private bool SuperSpeed => Descriptor[3] == 3;
    private byte configuration;

    protected UsbDevice(int number, ushort vendor, ushort productId, string vendorName, string productName,
        string serial, bool superSpeed, byte deviceClass, byte subclass, byte protocol)
    {
        Number = number;
        strings[1] = vendorName;
        strings[2] = productName;
        strings[3] = serial;
        Descriptor = [18, 1, 0, superSpeed ? (byte)3 : (byte)2, deviceClass, subclass, protocol,
            superSpeed ? (byte)9 : (byte)64, (byte)vendor, (byte)(vendor >> 8), (byte)productId,
            (byte)(productId >> 8), 0, 1, 1, 2, 3, 1];
    }

    protected byte AddString(string value)
    {
        byte index = checked((byte)(strings.Count + 1));
        strings.Add(index, value);
        return index;
    }

    protected void Configure(byte interfaceCount, List<byte> body)
    {
        Configuration = [9, 2, 0, 0, interfaceCount, 1, 0, 0x80, 50, .. body];
        WriteUInt16LittleEndian(Configuration.AsSpan(2), checked((ushort)Configuration.Length));
    }

    public byte[] Export(bool enumerate)
    {
        byte[] data = new byte[312 + (enumerate ? 4 * Configuration[4] : 0)];
        Encoding.ASCII.GetBytes($"/sys/devices/virtual/usb1/{BusId}", data);
        Encoding.ASCII.GetBytes(BusId, data.AsSpan(256));
        WriteInt32BigEndian(data.AsSpan(288), 1);
        WriteInt32BigEndian(data.AsSpan(292), Number);
        WriteInt32BigEndian(data.AsSpan(296), SuperSpeed ? 5 : 3);
        for (int i = 0; i < 6; i++) data[300 + i] = Descriptor[8 + (i ^ 1)];
        Descriptor.AsSpan(4, 3).CopyTo(data.AsSpan(306));
        data[309] = data[310] = 1;
        data[311] = Configuration[4];
        if (enumerate)
        {
            for (int i = 9; i < Configuration.Length; i += Configuration[i])
            {
                if (Configuration[i + 1] == 4 && Configuration[i + 3] == 0)
                    Configuration.AsSpan(i + 5, 3).CopyTo(data.AsSpan(312 + Configuration[i + 2] * 4));
            }
        }
        return data;
    }

    private byte[]? GetDescriptor(int type, byte index)
    {
        if (type == 1) return Descriptor;
        if (type == 2) return Configuration;
        if (type == 15 && SuperSpeed)
            return [5, 15, 22, 0, 2, 7, 16, 2, 2, 0, 0, 0, 10, 16, 3, 0, 0x0e, 0, 1, 10, 0xff, 7];
        if (type != 3) return null;
        if (index == 0) return [4, 3, 9, 4];
        if (!strings.TryGetValue(index, out string? text)) return null;
        byte[] bytes = Encoding.Unicode.GetBytes(text);
        return [checked((byte)(bytes.Length + 2)), 3, .. bytes];
    }

    public byte[]? Control(UsbSetup setup, byte[] output)
    {
        if ((setup.Type & 0x60) != 0) return ClassControl(setup, output);
        switch (setup.Request)
        {
            case 0: return [0, 0]; // GET_STATUS
            case 1: // CLEAR_FEATURE
                if ((setup.Type & 0x1F) == 0x02 && setup.Value == 0)
                    ClearEndpointHalt((byte)setup.Index);
                return [];
            case 3: case 0x30: case 0x31: return [];
            case 5: // SET_ADDRESS
                configuration = 0;
                ResetDeviceState();
                return [];
            case 6: return GetDescriptor(setup.Value >> 8, (byte)setup.Value);
            case 8: return [configuration];
            case 9: // SET_CONFIGURATION
                if (setup.Value > 1) return null;
                byte next = (byte)setup.Value;
                if (next == 0)
                {
                    configuration = 0;
                    Disconnect();
                }
                else
                {
                    bool wasConfigured = configuration != 0;
                    configuration = next;
                    if (wasConfigured) ResetDeviceState();
                }
                return [];
            case 10: return [0];
            case 11: return setup.Value == 0 ? [] : null;
            default: return null;
        }
    }

    protected virtual byte[]? ClassControl(UsbSetup request, byte[] output) => null;
    protected virtual void ResetDeviceState() { }
    protected virtual void ClearEndpointHalt(byte endpoint) { }
    protected virtual void Disconnect() => configuration = 0;
    public abstract ValueTask<ReadOnlyMemory<byte>?> TransferAsync(int endpoint, int length, byte[] output, CancellationToken ct);
}
