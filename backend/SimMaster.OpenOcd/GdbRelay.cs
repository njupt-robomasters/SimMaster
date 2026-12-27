using System.Buffers.Binary;
using System.Globalization;
using System.Net;
using System.Net.Sockets;
using System.Text;

namespace SimMaster.OpenOcd;

/// <summary>Forward core commands verbatim. Intercept monitor and vFlash traffic
/// so a GDB download uses the same erase boundaries as an ELF upload.</summary>
internal sealed class GdbRelay(Commands shell, SwdClient board)
{
    private readonly List<(uint Address, byte[] Data)> blocks = [];
    private bool noAck, local, supported;
    private NetworkStream client = null!;
    private NetworkStream target = null!;

    public void Run(TcpClient connection)
    {
        using var stub = new TcpClient { NoDelay = true };
        int port = board.StartGdb();
        try
        {
            stub.Connect(IPAddress.Loopback, port);
            client = connection.GetStream();
            target = stub.GetStream();
            while (!shell.Shutdown)
            {
                var sockets = new List<Socket> { connection.Client, stub.Client };
                Socket.Select(sockets, null, null, 250000);
                if (sockets.Contains(stub.Client))
                {
                    var packet = Receive(target);
                    if (packet.Length == 0) break;
                    // A freshly attached Renode can send a stop before qSupported.
                    if (!supported && packet[0] == '$' && (packet[1] == 'S' || packet[1] == 'T'))
                    {
                        target.WriteByte((byte)'+');
                        continue;
                    }
                    client.Write(packet);
                }
                if (!sockets.Contains(connection.Client)) continue;
                var data = Receive(client);
                if (data.Length == 0) break;
                if (data[0] != '$')
                {
                    if (data[0] == 3 || !local) target.Write(data);
                    continue;
                }
                string body = Encoding.Latin1.GetString(data, 1, data.Length - 4);
                local = Intercept(body, data);
                if (!local) target.Write(data);
            }
        }
        finally
        {
            stub.Close();
            board.StopGdb();
        }
    }

    private bool Intercept(string body, byte[] packet)
    {
        if (body.StartsWith("vCont;", StringComparison.Ordinal) || body.StartsWith('c') || body.StartsWith('s'))
            board.ReleaseDebugHold();
        if (body.StartsWith("qSupported", StringComparison.Ordinal) || body == "QStartNoAckMode")
        {
            Ack();
            target.Write(packet);
            while (true)
            {
                byte[] data = Receive(target);
                if (data.Length == 0) throw new EndOfStreamException();
                if (data[0] != '$') continue;
                if (!noAck) target.WriteByte((byte)'+');
                var result = Encoding.ASCII.GetString(data, 1, data.Length - 4);
                if (result.StartsWith("S05", StringComparison.Ordinal)) continue;
                if (body == "QStartNoAckMode") noAck = result == "OK";
                else
                {
                    supported = true;
                    if (!result.Contains("qXfer:memory-map:read+", StringComparison.Ordinal))
                        result += ";qXfer:memory-map:read+";
                }
                Reply(result);
                break;
            }
            return true;
        }
        if (body.StartsWith("qXfer:memory-map:read::", StringComparison.Ordinal))
        {
            Ack();
            string map = MemoryMap();
            var range = body.Split(':')[^1].Split(',');
            int offset = int.Parse(range[0], NumberStyles.HexNumber);
            int count = int.Parse(range[1], NumberStyles.HexNumber);
            if (offset >= map.Length) Reply("l");
            else Reply((offset + count >= map.Length ? "l" : "m") + map.Substring(offset, Math.Min(count, map.Length - offset)));
            return true;
        }
        if (!body.StartsWith("qRcmd,", StringComparison.Ordinal) && !body.StartsWith("vFlash", StringComparison.Ordinal))
            return false;
        Ack();
        try
        {
            if (body.StartsWith("qRcmd,", StringComparison.Ordinal))
            {
                string command = Encoding.UTF8.GetString(Convert.FromHexString(body[6..]));
                string result = shell.Execute(command);
                if (result.Length > 0) Reply("O" + Convert.ToHexString(Encoding.UTF8.GetBytes(result + "\n")));
            }
            else if (body.StartsWith("vFlashErase:", StringComparison.Ordinal)) blocks.Clear();
            else if (body.StartsWith("vFlashWrite:", StringComparison.Ordinal))
            {
                int index = body.IndexOf(':', 12);
                uint address = uint.Parse(body.AsSpan(12, index - 12), NumberStyles.HexNumber);
                using var data = new MemoryStream();
                for (int i = index + 1; i < body.Length; i++)
                    data.WriteByte((byte)(body[i] == '}' ? body[++i] ^ 32 : body[i]));
                if (address < board.Profile.Flash.Base || address + data.Length > board.Profile.Flash.End)
                    throw new InvalidDataException("vFlash address outside chip");
                blocks.Add((address, data.ToArray()));
            }
            else if (body == "vFlashDone")
            {
                if (blocks.Count > 0) board.Program(BuildElf(), true, false);
                blocks.Clear();
            }
            else { Reply(""); return true; }
            Reply("OK");
        }
        catch (Exception e)
        {
            Console.Error.WriteLine("Error: " + e.Message);
            Reply("E01");
        }
        return true;
    }

    private string MemoryMap()
    {
        var map = new StringBuilder("<memory-map>");
        int offset = 0;
        foreach (int size in board.Profile.SectorSizesKiB)
        {
            int bytes = size * 1024;
            map.Append($"<memory type=\"flash\" start=\"0x{board.Profile.Flash.Base + offset:x}\" length=\"0x{bytes:x}\"><property name=\"blocksize\">0x{bytes:x}</property></memory>");
            offset += bytes;
        }
        foreach (var memory in board.Profile.Memory.Where(m => m.Ram || m.ReadOnly))
        {
            var type = memory.ReadOnly ? "rom" : "ram";
            map.Append($"<memory type=\"{type}\" start=\"0x{memory.Base:x}\" length=\"0x{memory.Size:x}\"/>");
        }
        return map.Append("</memory-map>").ToString();
    }

    // RSP transmits loadable sections only. Keep the physical addresses and
    // boundaries separate instead of flattening holes into a raw binary.
    private byte[] BuildElf()
    {
        var elf = new byte[checked(52 + blocks.Count * 32 + blocks.Sum(b => b.Data.Length))];
        byte[] magic = [0x7f, 69, 76, 70, 1, 1, 1];
        magic.CopyTo(elf, 0);
        void Set(int offset, uint value) => BinaryPrimitives.WriteUInt32LittleEndian(elf.AsSpan(offset), value);
        Set(16, (40u << 16) | 2);
        Set(20, 1);
        Set(28, 52);
        Set(40, (32u << 16) | 52);
        Set(44, checked((ushort)blocks.Count));
        int cursor = 52 + blocks.Count * 32;
        for (int i = 0; i < blocks.Count; i++)
        {
            var (address, data) = blocks[i];
            int header = 52 + i * 32;
            Set(header, 1);
            Set(header + 4, (uint)cursor);
            Set(header + 8, address);
            Set(header + 12, address);
            Set(header + 16, (uint)data.Length);
            Set(header + 20, (uint)data.Length);
            Set(header + 24, 5);
            data.CopyTo(elf, cursor);
            cursor += data.Length;
            if (address == board.Profile.Flash.Base && data.Length >= 8) Set(24, BinaryPrimitives.ReadUInt32LittleEndian(data.AsSpan(4)));
        }
        return elf;
    }

    private static byte[] Receive(NetworkStream stream)
    {
        int first = stream.ReadByte();
        if (first < 0) return [];
        if (first != '$') return [(byte)first];
        using var buffer = new MemoryStream();
        buffer.WriteByte((byte)first);
        while (buffer.Length <= 1024 * 1024)
        {
            int value = stream.ReadByte();
            if (value < 0) throw new EndOfStreamException();
            buffer.WriteByte((byte)value);
            if (value != '#') continue;
            Span<byte> checksum = stackalloc byte[2];
            stream.ReadExactly(checksum);
            buffer.Write(checksum);
            return buffer.ToArray();
        }
        throw new InvalidDataException("Oversized GDB packet.");
    }

    private void Ack() { if (!noAck) client.WriteByte((byte)'+'); }
    private void Reply(string body)
    {
        int checksum = body.Sum(c => (int)c) & 255;
        client.Write(Encoding.ASCII.GetBytes($"${body}#{checksum:x2}"));
    }
}
