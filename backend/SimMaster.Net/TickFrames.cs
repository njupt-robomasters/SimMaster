using Google.Protobuf;
using P = SimMaster.Proto;

namespace SimMaster.Net;

// Sequenced packets cannot use LiteNetLib reliable fragmentation. Never publish a partial tick.
internal sealed class TickFrames
{
    private const int PayloadLimit = LanUdpRoomTransport.SafeMtu - 64;
    private ulong _frameId;
    private readonly MemoryStream _buffer = new();
    private uint _nextPart;

    internal static P.NetEnvelope[] Encode(P.MatchTick tick, ulong frameId)
    {
        if (tick.CalculateSize() <= PayloadLimit) return [new() { MatchTick = tick }];
        var bytes = tick.ToByteArray();
        var count = (bytes.Length + PayloadLimit - 1) / PayloadLimit;
        var packets = new P.NetEnvelope[count];
        for (var i = 0; i < count; i++)
        {
            var offset = i * PayloadLimit;
            packets[i] = new() { TickPart = new()
            {
                FrameId = frameId, Index = (uint)i, Count = (uint)count,
                Data = ByteString.CopyFrom(bytes, offset, Math.Min(PayloadLimit, bytes.Length - offset))
            } };
        }
        return packets;
    }

    internal P.MatchTick? Accept(P.TickPart part)
    {
        if (part.Count is < 2 or > 64 || part.Data.Length > PayloadLimit) return null;
        if (part.Index == 0)
        {
            _buffer.SetLength(0);
            _frameId = part.FrameId;
            _nextPart = 0;
        }
        if (part.FrameId != _frameId || part.Index != _nextPart) return null;
        _buffer.Write(part.Data.Span);
        if (++_nextPart != part.Count) return null;
        return P.MatchTick.Parser.ParseFrom(_buffer.GetBuffer(), 0, (int)_buffer.Length);
    }
}
