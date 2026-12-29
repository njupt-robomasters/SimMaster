using System.Buffers.Binary;
using System.Globalization;
using System.Text;

namespace SimMaster.Mcu;

public sealed partial class RefereeLink
{
    private readonly byte[] input = new byte[9 + 118];
    private int buffered;
    private long? acceptedTail;

    private void ReadByte(byte value, long tail)
    {
        if (buffered == 0 && value != 0xa5) return;
        input[buffered++] = value;
        while (buffered >= 5)
        {
            var data = input.AsSpan(0, buffered);
            int length = BinaryPrimitives.ReadUInt16LittleEndian(data[1..]) + 9;
            if (length <= input.Length && data[4] == Crc8(data[..4]))
            {
                if (buffered < length) return;
                var frame = data[..length];
                if (BinaryPrimitives.ReadUInt16LittleEndian(frame[^2..]) == Crc16(frame[..^2]))
                {
                    if (BinaryPrimitives.ReadUInt16LittleEndian(frame[5..]) == 0x0301)
                        Interaction(frame, tail);
                    data[length..].CopyTo(input);
                    buffered -= length;
                    if (buffered == 0 || input[0] == 0xa5) continue;
                    data = input.AsSpan(0, buffered);
                }
            }
            // A corrupted header or payload can contain the start of the next frame.
            int next = data[1..].IndexOf((byte)0xa5) + 1;
            if (next == 0) buffered = 0;
            else
            {
                data[next..].CopyTo(input);
                buffered -= next;
            }
        }
    }

    private void Interaction(ReadOnlySpan<byte> frame, long tail)
    {
        var payload = frame[7..^2];
        if (payload.Length < 6) return;
        int command = BinaryPrimitives.ReadUInt16LittleEndian(payload);
        int sender = BinaryPrimitives.ReadUInt16LittleEndian(payload[2..]);
        int receiver = BinaryPrimitives.ReadUInt16LittleEndian(payload[4..]);
        if (sender != current.RobotId) return;
        var content = payload[6..];
        bool valid = command switch
        {
            0x0120 => receiver == 0x8080 && sender % 100 == 7 && content.Length == 4,
            >= 0x0200 and <= 0x02ff => receiver / 100 == sender / 100 && receiver % 100 is 1 or 3 or 4 or 6 or 7 or 9,
            _ => receiver == sender + 0x100 && ValidGraphics(command, content)
        };
        if (!valid) return;
        // The threshold is an exact integer on the serial clock. Dropped frames do not move it.
        bool drop = acceptedTail.HasValue && tail - acceptedTail.Value < 1_000_000 * RefereeTransport.TicksPerUs / 30;
        counters[0x0301].Record(frame, tail, drop);
        if (drop) return;
        acceptedTail = tail;
        if (command == 0x0100)
        {
            if (content[0] == 2) ClearGraphics();
            if (content[0] == 1)
            {
                int layer = content[1];
                foreach (var graphic in graphics.Values.Where(g => g.Layer == layer).ToArray())
                {
                    graphics.Remove(graphic.Name);
                    publishedGraphics = null;
                }
            }
        }
        else if (command == 0x0110) Draw(content);
        else if (command is >= 0x0101 and <= 0x0104)
        {
            for (int offset = 0; offset < content.Length; offset += 15)
                Draw(content.Slice(offset, 15));
        }
    }

    private static bool ValidGraphics(int command, ReadOnlySpan<byte> content)
    {
        if (command == 0x0100)
            return content.Length == 2 && content[0] <= 2 && (content[0] != 1 || content[1] <= 9);
        int length = command switch { 0x0101 => 15, 0x0102 => 30, 0x0103 => 75, 0x0104 => 105, 0x0110 => 45, _ => -1 };
        if (content.Length != length) return false;
        for (int offset = 0; offset < length; offset += 15)
        {
            uint config = BinaryPrimitives.ReadUInt32LittleEndian(content[(offset + 3)..]);
            uint operation = config & 7;
            if (operation > 3) return false;
            if (operation is 1 or 2)
            {
                if (((config >> 6) & 15) > 9 || ((config >> 10) & 15) > 8) return false;
                bool isText = ((config >> 3) & 7) == 7;
                if (isText != (command == 0x0110) || isText && config >> 23 > 30) return false;
            }
            if (command == 0x0110) break;
        }
        return true;
    }

    private void Draw(ReadOnlySpan<byte> data)
    {
        int name = data[0] | data[1] << 8 | data[2] << 16;
        uint config = BinaryPrimitives.ReadUInt32LittleEndian(data[3..]);
        uint operation = config & 7;
        if (operation == 0) return;
        if (operation == 3)
        {
            if (graphics.Remove(name)) publishedGraphics = null;
            return;
        }
        if (!graphics.TryGetValue(name, out var previous) && operation == 2) return;
        int type = (int)(config >> 3 & 7);
        int layer = (int)(config >> 6 & 15);
        int color = (int)(config >> 10 & 15);
        int a = (int)(config >> 14 & 511);
        int b = (int)(config >> 23);
        uint start = BinaryPrimitives.ReadUInt32LittleEndian(data[7..]);
        uint end = BinaryPrimitives.ReadUInt32LittleEndian(data[11..]);
        string text = type switch
        {
            5 => (unchecked((int)end) / 1000d).ToString("0.000", CultureInfo.InvariantCulture),
            6 => unchecked((int)end).ToString(CultureInfo.InvariantCulture),
            7 => Encoding.UTF8.GetString(data.Slice(15, b)).TrimEnd('\0'),
            _ => string.Empty
        };
        var next = new RefereeGraphic(name, type, layer, color, (int)(start & 1023),
            (int)(start >> 10 & 2047), (int)(start >> 21), (int)(end >> 10 & 2047),
            (int)(end >> 21), (int)(end & 1023), a, b, a, text);
        if (previous == next) return;
        graphics[name] = next;
        publishedGraphics = null;
    }
}
