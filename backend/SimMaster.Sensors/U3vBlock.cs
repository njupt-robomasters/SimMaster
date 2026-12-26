using SimMaster.Core;
using static System.Buffers.Binary.BinaryPrimitives;

namespace SimMaster.Sensors;

/// <summary>One immutable acquisition. Honor host transfer boundaries even for smaller USB/IP URBs.</summary>
internal sealed class U3vBlock
{
    private readonly byte[] trailer = new byte[32];
    private readonly byte[] pixels;
    private readonly int pixelLength;
    private readonly int transferSize, transferCount, final1, final2;
    private int index, offset;
    private ReadOnlyMemory<byte> pending;
    private bool sendingTrailer;

    public bool Done => sendingTrailer && pending.IsEmpty;

    public U3vBlock(ulong id, IndustrialFrame frame, int format, byte[] pixels, U3vRegisters registers)
        : this(id, frame, format, pixels, pixels.Length, registers) { }

    public U3vBlock(ulong id, IndustrialFrame frame, int format, byte[] pixels, int pixelLength, U3vRegisters registers)
    {
        this.pixels = pixels;
        this.pixelLength = Math.Clamp(pixelLength, 0, pixels.Length);
        byte[] leader = new byte[52];
        "U3VL"u8.CopyTo(leader);
        WriteUInt16LittleEndian(leader.AsSpan(6), (ushort)leader.Length);
        WriteUInt64LittleEndian(leader.AsSpan(8), id);
        WriteUInt16LittleEndian(leader.AsSpan(18), 1); // Image
        WriteInt64LittleEndian(leader.AsSpan(20), frame.TimestampNs);
        WriteInt32LittleEndian(leader.AsSpan(28), format);
        WriteInt32LittleEndian(leader.AsSpan(32), frame.Width);
        WriteInt32LittleEndian(leader.AsSpan(36), frame.Height);
        pending = leader;

        "U3VT"u8.CopyTo(trailer);
        WriteUInt16LittleEndian(trailer.AsSpan(6), (ushort)trailer.Length);
        WriteUInt64LittleEndian(trailer.AsSpan(8), id);
        WriteInt64LittleEndian(trailer.AsSpan(20), this.pixelLength);
        WriteInt32LittleEndian(trailer.AsSpan(28), frame.Height);
        transferSize = registers.TransferSize;
        transferCount = registers.TransferCount;
        final1 = registers.Final1;
        final2 = registers.Final2;
    }

    public ReadOnlyMemory<byte> Read(int length)
    {
        if (pending.IsEmpty)
        {
            if (offset == pixelLength)
            {
                sendingTrailer = true;
                pending = trailer;
            }
            else
            {
                int request = index < transferCount ? transferSize : index == transferCount ? final1 : final2;
                int remaining = pixelLength - offset;
                int take = request > 0 ? Math.Min(request, remaining) : remaining;
                pending = pixels.AsMemory(offset, take);
                offset += take;
                index++;
            }
        }
        int count = Math.Min(length, pending.Length);
        var result = pending[..count];
        pending = pending[count..];
        return result;
    }
}
