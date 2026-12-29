using System.Buffers.Binary;
using System.Text;

namespace SimMaster.Mcu;

// Wire v7 has a fixed handshake, then length-prefixed replies. A single
// socket read often contains both the board state and the pending CAN batch.
// Retain that suffix in place. A field can never borrow bytes from the next packet.
internal sealed class WireInput(Stream source)
{
    private byte[] buffer = new byte[8192];
    private int offset, limit, filled;
    public int Remaining => limit - offset;

    public void BeginPacket()
    {
        BeginFixed(sizeof(int));
        int length = ReadInt32();
        if (length is < 2 or > 1024 * 1024) throw new InvalidDataException("Invalid board reply length.");
        BeginFixed(length);
    }

    public void BeginFixed(int length)
    {
        if (offset != limit) throw new InvalidDataException("Unread bytes in board reply.");
        int available = filled - offset;
        if (available < length)
        {
            if (length > buffer.Length) Array.Resize(ref buffer, length);
            if (available == 0 || offset + length > buffer.Length)
            {
                if (available != 0) Buffer.BlockCopy(buffer, offset, buffer, 0, available);
                offset = 0;
                filled = available;
            }
            filled += source.ReadAtLeast(buffer.AsSpan(filled), length - available);
        }
        limit = offset + length;
    }

    public void Finish()
    {
        if (Remaining != 0) throw new InvalidDataException("Unexpected board reply size.");
    }

    public ReadOnlySpan<byte> Take(int length)
    {
        if ((uint)length > (uint)Remaining) throw new InvalidDataException("Truncated board reply.");
        var data = buffer.AsSpan(offset, length);
        offset += length;
        return data;
    }

    public byte ReadByte() => Take(1)[0];
    public bool ReadBoolean() => ReadByte() != 0;
    public ushort ReadUInt16() => BinaryPrimitives.ReadUInt16LittleEndian(Take(2));
    public int ReadInt32() => BinaryPrimitives.ReadInt32LittleEndian(Take(4));
    public uint ReadUInt32() => BinaryPrimitives.ReadUInt32LittleEndian(Take(4));
    public long ReadInt64() => BinaryPrimitives.ReadInt64LittleEndian(Take(8));
    public ulong ReadUInt64() => BinaryPrimitives.ReadUInt64LittleEndian(Take(8));
    public byte[] ReadBytes(int count) => Take(count).ToArray();

    public string ReadString()
    {
        // BinaryWriter's 7-bit encoded UTF-8 length. The packet cap is 1 MiB.
        int length = 0;
        for (int shift = 0; shift <= 14; shift += 7)
        {
            byte part = ReadByte();
            length |= (part & 127) << shift;
            if (part < 128) return Encoding.UTF8.GetString(Take(length));
        }
        throw new InvalidDataException("Invalid board string length.");
    }
}
