using SimMaster.Core;
using System.Net;
using System.Net.Sockets;
using System.Text;
using SimMaster.Mcu;

namespace SimMaster.OpenOcd;

internal sealed class SwdClient : IDisposable
{
    private readonly TcpClient socket;
    private readonly BinaryReader input;
    private readonly BinaryWriter output;
    private readonly object gate = new();
    public BoardProfile Profile { get; }
    public string Target => Profile.DebugTarget + ".cpu";
    public bool Connected
    {
        get
        {
            // A concurrent reply reader could drain the socket between Poll and
            // Available, making a successful transfer look like a remote close.
            lock (gate) return !socket.Client.Poll(0, SelectMode.SelectRead) || socket.Available != 0;
        }
    }

    public SwdClient(int port)
    {
        socket = new TcpClient { NoDelay = true, ReceiveTimeout = 10000, SendTimeout = 10000 };
        try
        {
            socket.Connect(IPAddress.Loopback, port);
            var stream = socket.GetStream();
            input = new BinaryReader(stream);
            output = new BinaryWriter(stream);
            Profile = Status().Profile;
        }
        catch
        {
            socket.Dispose();
            throw;
        }
    }

    private void Exchange(byte command, Action<BinaryWriter>? arguments = null)
    {
        output.Write(command);
        arguments?.Invoke(output);
        output.Flush();
        if (input.ReadByte() != 0) throw new InvalidOperationException(input.ReadString());
    }

    public (BoardProfile Profile, bool Halted, ulong Instructions, uint Pc) Status()
    {
        lock (gate)
        {
            Exchange(3);
            return (BoardProfile.Resolve(input.ReadString()), input.ReadBoolean(), input.ReadUInt64(), input.ReadUInt32());
        }
    }

    public byte[] Read(uint address, int size)
    {
        if (size < 0 || size > 16 * 1024 * 1024 || address + (long)size > 1L << 32)
            throw new ArgumentOutOfRangeException(nameof(size));
        var data = new byte[size];
        lock (gate)
        {
            for (int i = 0; i < size; i += 32768)
            {
                int length = Math.Min(size - i, 32768);
                Exchange(1, w => { w.Write(address + (uint)i); w.Write((ushort)length); });
                input.BaseStream.ReadExactly(data.AsSpan(i, length));
            }
        }
        return data;
    }

    public void Write(uint address, byte[] data)
    {
        ushort size = checked((ushort)data.Length);
        lock (gate) Exchange(2, w => { w.Write(address); w.Write(size); w.Write(data); });
    }

    public int StartFastTcl(int port, int fallback)
    {
        lock (gate)
        {
            Exchange(5, w => { w.Write((ushort)port); w.Write((ushort)fallback); });
            return input.ReadInt32();
        }
    }

    public int StartGdb()
    {
        lock (gate)
        {
            Exchange(4);
            return input.ReadInt32();
        }
    }

    public void StopGdb() { lock (gate) Exchange(12); }
    public void ReleaseDebugHold() { lock (gate) Exchange(13); }
    public void Halt() { lock (gate) Exchange(8); }
    public void Resume() { lock (gate) Exchange(9); }
    public void Step() { lock (gate) Exchange(11); }
    public void Reset(bool run) { lock (gate) Exchange(7, w => w.Write(run)); }

    public uint Register(byte index, uint? value)
    {
        lock (gate)
        {
            Exchange(10, w => { w.Write(index); w.Write(value.HasValue); if (value.HasValue) w.Write(value.Value); });
            return input.ReadUInt32();
        }
    }

    public void Program(byte[] elf, bool verify, bool run, bool verifyOnly = false)
    {
        var image = new FlashImage(Profile);
        image.OverlayElf(elf);
        lock (gate)
        {
            // Command 6 verifies the entire mapped Flash while halted, before
            // atomically publishing the ELF. A standalone verify never programs.
            if (!verifyOnly) Exchange(6, w => { w.Write(run); w.Write(elf.Length); w.Write(elf); });
            else
            {
                foreach (var (start, length) in image.Segments)
                {
                    var bytes = Read(FlashImage.Base + (uint)start, length);
                    if (!bytes.AsSpan().SequenceEqual(image.Bytes.AsSpan(start, length)))
                        throw new IOException($"Flash verification failed at 0x{FlashImage.Base + start:x8}");
                }
            }
            if (verify || verifyOnly) Console.Error.WriteLine("** Verified OK **");
        }
    }

    public void Dispose() => socket.Dispose();
}
