using System.Buffers;
using System.Buffers.Binary;
using System.Text.Json;

namespace SimMaster.Engine.Protocol;

/// <summary>
/// A complete WebSocket message or a batch of length-prefixed render notifications.
/// Keep the lease until all asynchronous writes of Bytes have finished.
/// </summary>
internal sealed class JsonPacket : IBufferWriter<byte>, IDisposable
{
    private byte[] _buffer = [];
    private int _length;
    private int _header;

    public JsonPacket() => Writer = new Utf8JsonWriter(this);

    public Utf8JsonWriter Writer { get; }
    public ReadOnlyMemory<byte> Bytes => _buffer.AsMemory(0, _length);

    public Utf8JsonWriter BeginNotification(string method)
    {
        _header = _length;
        EnsureCapacity(sizeof(int));
        _length += sizeof(int);
        Writer.Reset(this);
        Writer.WriteStartObject();
        Writer.WriteString("jsonrpc"u8, "2.0"u8);
        Writer.WriteString("method"u8, method);
        Writer.WritePropertyName("params"u8);
        return Writer;
    }

    public void EndNotification()
    {
        Writer.WriteEndObject();
        Writer.Flush();
        BinaryPrimitives.WriteInt32LittleEndian(_buffer.AsSpan(_header), _length - _header - sizeof(int));
    }

    public void Advance(int count)
    {
        if ((uint)count > _buffer.Length - _length) throw new ArgumentOutOfRangeException(nameof(count));
        _length += count;
    }

    public Memory<byte> GetMemory(int sizeHint = 0)
    {
        EnsureCapacity(Math.Max(sizeHint, 1));
        return _buffer.AsMemory(_length);
    }

    public Span<byte> GetSpan(int sizeHint = 0) => GetMemory(sizeHint).Span;

    private void EnsureCapacity(int sizeHint)
    {
        if (_buffer.Length - _length >= sizeHint) return;
        var next = ArrayPool<byte>.Shared.Rent(Math.Max(8192, checked(_length + sizeHint)));
        if (_buffer.Length > 0)
        {
            _buffer.AsSpan(0, _length).CopyTo(next);
            ArrayPool<byte>.Shared.Return(_buffer);
        }
        _buffer = next;
    }

    public void Dispose()
    {
        Writer.Dispose();
        if (_buffer.Length > 0) ArrayPool<byte>.Shared.Return(_buffer);
        _buffer = [];
        _length = 0;
    }
}
