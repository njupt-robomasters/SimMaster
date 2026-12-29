using SimMaster.Core.Platform;
using System.Buffers.Binary;
using System.IO.MemoryMappedFiles;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;

namespace SimMaster.Core;

/// <summary>
/// 4-byte little-endian length-prefixed UTF-8 JSON-RPC 2.0 framing matching backend/render/ipc/rpc.cpp.
/// Enforces a hard 1 MB packet cap and disconnects cleanly on malformed frames.
/// </summary>
public static class JsonRpcFraming
{
    public const int ProtocolVersion = 1;
    public const int MaxMessageBytes = 1 * 1024 * 1024; // 1 MB hard ceiling

    public static byte[] EncodeMessage(string jsonUtf8)
    {
        var payload = Encoding.UTF8.GetBytes(jsonUtf8);
        if (payload.Length == 0 || payload.Length > MaxMessageBytes)
            throw new InvalidDataException($"JSON-RPC frame length out of bounds: {payload.Length} bytes.");
        var framed = new byte[4 + payload.Length];
        BinaryPrimitives.WriteUInt32LittleEndian(framed.AsSpan(0, 4), (uint)payload.Length);
        Buffer.BlockCopy(payload, 0, framed, 4, payload.Length);
        return framed;
    }

    public static async Task WriteMessageAsync(Stream stream, string jsonUtf8, CancellationToken ct = default)
    {
        var framed = EncodeMessage(jsonUtf8);
        await stream.WriteAsync(framed, ct).ConfigureAwait(false);
        await stream.FlushAsync(ct).ConfigureAwait(false);
    }

    public static async Task WriteUtf8MessageAsync(Stream stream, ReadOnlyMemory<byte> utf8Payload, CancellationToken ct = default)
    {
        if (utf8Payload.Length == 0 || utf8Payload.Length > MaxMessageBytes)
            throw new InvalidDataException($"JSON-RPC frame length out of bounds: {utf8Payload.Length} bytes.");
        var lenBuf = new byte[4];
        BinaryPrimitives.WriteUInt32LittleEndian(lenBuf, (uint)utf8Payload.Length);
        await stream.WriteAsync(lenBuf, ct).ConfigureAwait(false);
        await stream.WriteAsync(utf8Payload, ct).ConfigureAwait(false);
        await stream.FlushAsync(ct).ConfigureAwait(false);
    }

    public static async Task<JsonDocument?> ReadMessageAsync(Stream stream, CancellationToken ct = default)
    {
        var lenBuf = new byte[4];
        if (!await ReadExactAsync(stream, lenBuf, ct).ConfigureAwait(false))
            return null;

        var len = BinaryPrimitives.ReadUInt32LittleEndian(lenBuf);
        if (len == 0 || len > MaxMessageBytes)
            throw new InvalidDataException($"Invalid JSON-RPC frame length: {len} (max {MaxMessageBytes}).");

        var payload = new byte[len];
        if (!await ReadExactAsync(stream, payload, ct).ConfigureAwait(false))
            throw new EndOfStreamException("Connection closed mid-frame.");

        try
        {
            return JsonDocument.Parse(payload);
        }
        catch (JsonException ex)
        {
            throw new InvalidDataException($"Malformed JSON-RPC payload: {ex.Message}", ex);
        }
    }

    private static async Task<bool> ReadExactAsync(Stream stream, byte[] buffer, CancellationToken ct)
    {
        var read = 0;
        while (read < buffer.Length)
        {
            var n = await stream.ReadAsync(buffer.AsMemory(read, buffer.Length - read), ct).ConfigureAwait(false);
            if (n == 0)
            {
                if (read == 0) return false;
                throw new EndOfStreamException("Unexpected EOF while reading frame.");
            }
            read += n;
        }
        return true;
    }
}

/// <summary>
/// Byte-exact 64-byte header matching backend/render/platform/platform.hpp SharedFrameHeader.
/// </summary>
[StructLayout(LayoutKind.Explicit, Size = 64)]
public struct SharedFrameHeader
{
    public const uint MagicValue = 0x534D4642u; // 'SMFB'
    public const uint VersionValue = 2u;
    public const uint FormatBgra8 = 1u;

    [FieldOffset(0)] public uint Magic;
    [FieldOffset(4)] public uint Version;
    [FieldOffset(8)] public uint Width;
    [FieldOffset(12)] public uint Height;
    [FieldOffset(16)] public uint Stride;
    [FieldOffset(20)] public uint Format;
    [FieldOffset(24)] public uint SlotBytes;
    [FieldOffset(28)] public uint WriteBeginSeq;
    [FieldOffset(32)] public ulong FrameSeq;
    [FieldOffset(40)] public uint ActiveSlot;
    [FieldOffset(44)] public uint Flags;
    [FieldOffset(48)] public ulong Timestamp0;
    [FieldOffset(56)] public ulong Timestamp1;
}

/// <summary>
/// Pure .NET 8 double-buffered shared memory framebuffer reader (zero native P/Invoke).
/// Opens Windows named file mappings via MemoryMappedFile.OpenExisting and Linux POSIX shm via /dev/shm/<name>.
/// </summary>
public sealed class SharedFramebufferReader : IDisposable
{
    private MemoryMappedFile? _mmf;
    private MemoryMappedViewAccessor? _view;
    private long _mappedCapacity;
    private ulong _lastSeq;

    public string Name { get; private set; } = string.Empty;
    public int Width { get; private set; }
    public int Height { get; private set; }
    public int Stride { get; private set; }
    public uint SlotBytes { get; private set; }
    public ulong LastFrameSeq => _lastSeq;
    public bool IsOpen => _view is not null;
    public string? OpenError { get; private set; }

    public bool TryOpen(string name, int expectedWidth, int expectedHeight, uint expectedSlotBytes)
    {
        Close();
        OpenError = null;
        try
        {
            if (string.IsNullOrWhiteSpace(name) || expectedWidth <= 0 || expectedHeight <= 0 ||
                expectedSlotBytes is 0 or > int.MaxValue)
                throw new InvalidDataException("Invalid framebuffer descriptor.");
            var totalBytes = 64L + (long)expectedSlotBytes * 2L;
            _mmf = SharedFrameMapping.Open(name, totalBytes);
            _view = _mmf.CreateViewAccessor(0, totalBytes, MemoryMappedFileAccess.Read);
            _mappedCapacity = totalBytes;
            _view.Read(0, out SharedFrameHeader hdr);
            if (hdr.Magic != SharedFrameHeader.MagicValue || hdr.Version != SharedFrameHeader.VersionValue ||
                hdr.Format != SharedFrameHeader.FormatBgra8 || hdr.Width != expectedWidth || hdr.Height != expectedHeight ||
                hdr.Stride < 4L * expectedWidth || hdr.SlotBytes != expectedSlotBytes || (long)hdr.Stride * hdr.Height > hdr.SlotBytes)
                throw new InvalidDataException("Shared frame header does not match the announced BGRA8 surface.");

            Name = name;
            Width = (int)hdr.Width;
            Height = (int)hdr.Height;
            Stride = (int)hdr.Stride;
            SlotBytes = hdr.SlotBytes;
            _lastSeq = 0;
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or InvalidDataException)
        {
            OpenError = ex.Message;
            Close();
            return false;
        }
    }

    /// <summary>
    /// Fast lock-free check whether render has published a newer frame sequence in shared memory.
    /// </summary>
    public unsafe bool HasNewFrame()
    {
        if (_view is null || Width <= 0 || Height <= 0) return false;
        byte* basePtr = null;
        _view.SafeMemoryMappedViewHandle.AcquirePointer(ref basePtr);
        if (basePtr == null) return false;
        try
        {
            var seq = Volatile.Read(ref *(long*)(basePtr + 32));
            return seq > 0 && (ulong)seq != _lastSeq;
        }
        finally
        {
            _view.SafeMemoryMappedViewHandle.ReleasePointer();
        }
    }

    // Integrate the exact covered area of each source texel before the UI scales the image back up.
    private static unsafe void Downsample(nint source, int stride, int w, int h, nint target, int rowBytes, int dw, int dh)
    {
        float dx = (float)w / dw, dy = (float)h / dh;
        var weights = new (int First, int End, float Start, float Stop)[dw];
        for (int x = 0; x < dw; x++)
            weights[x] = ((int)(x * dx), Math.Min(w, (int)MathF.Ceiling((x + 1) * dx)), x * dx, (x + 1) * dx);
        Parallel.For(0, dh, y =>
        {
            var dst = (byte*)target + y * rowBytes;
            var top = y * dy;
            var bottom = Math.Min(h, (y + 1) * dy);
            for (int x = 0; x < dw; x++)
            {
                var range = weights[x];
                float b = 0, g = 0, r = 0;
                for (int j = (int)top; j < bottom; j++)
                {
                    var row = (byte*)source + j * stride;
                    float height = Math.Min(j + 1, bottom) - Math.Max(j, top);
                    for (int i = range.First; i < range.End; i++)
                    {
                        float weight = height * (Math.Min(i + 1, range.Stop) - Math.Max(i, range.Start));
                        var src = row + 4 * i;
                        b += src[0] * weight;
                        g += src[1] * weight;
                        r += src[2] * weight;
                    }
                }
                dst[0] = (byte)(b / (dx * dy) + 0.5f);
                dst[1] = (byte)(g / (dx * dy) + 0.5f);
                dst[2] = (byte)(r / (dx * dy) + 0.5f);
                dst[3] = 255;
                dst += 4;
            }
        });
    }

    /// <summary>
    /// Zero-intermediate-copy read directly from shared memory into the caller's locked WriteableBitmap buffer.
    /// Locks target buffer ONLY after confirming frameSeq actually advanced.
    /// </summary>
    public unsafe bool TryCopyLatestFrameDirect(
        Func<int, int, (IntPtr Address, int RowBytes)> lockTarget,
        Action unlockTarget,
        out int width,
        out int height,
        out ulong frameSeq, float scale = 1)
    {
        width = 0;
        height = 0;
        frameSeq = _lastSeq;
        if (_view is null || Width <= 0 || Height <= 0) return false;

        var srcStride = Stride;
        var h = Height;
        var w = Width;
        var needed = (long)srcStride * h;

        byte* basePtr = null;
        _view.SafeMemoryMappedViewHandle.AcquirePointer(ref basePtr);
        if (basePtr == null) return false;

        try
        {
            var seqCheck = Volatile.Read(ref *(long*)(basePtr + 32));
            if (seqCheck <= 0 || (ulong)seqCheck == _lastSeq) return false;

            var dw = Math.Clamp((int)Math.Round(w * scale), 1, w);
            var dh = Math.Clamp((int)Math.Round(h * scale), 1, h);
            var (dstAddr, dstStride) = lockTarget(dw, dh);
            try
            {
                if (dstAddr == IntPtr.Zero || dstStride < 4L * dw) return false;
                for (var attempt = 0; attempt < 3; attempt++)
                {
                    var seqBefore = (ulong)Volatile.Read(ref *(long*)(basePtr + 32));
                    if (seqBefore == 0 || seqBefore == _lastSeq) return false;
                    var slot = (uint)Volatile.Read(ref *(int*)(basePtr + 40)) & 1u;
                    var offset = 64L + (long)slot * SlotBytes;
                    if (offset + needed > _mappedCapacity) return false;

                    var srcPtr = basePtr + offset;
                    var dstPtr = (byte*)dstAddr.ToPointer();
                    if (dw != w || dh != h)
                    {
                        Downsample((nint)srcPtr, srcStride, w, h, dstAddr, dstStride, dw, dh);
                    }
                    else if (dstStride == srcStride)
                    {
                        Buffer.MemoryCopy(srcPtr, dstPtr, needed, needed);
                    }
                    else
                    {
                        var rowBytes = Math.Min(srcStride, dstStride);
                        for (var y = 0; y < h; y++)
                            Buffer.MemoryCopy(srcPtr + (long)y * srcStride, dstPtr + (long)y * dstStride, rowBytes, rowBytes);
                    }

                    // Complete every pixel read before re-checking the producer sequence (also on ARM64).
                    Interlocked.MemoryBarrier();
                    var seqAfter = (ulong)Volatile.Read(ref *(long*)(basePtr + 32));
                    if (seqAfter == seqBefore)
                    {
                        _lastSeq = seqAfter;
                        frameSeq = seqAfter;
                        width = dw;
                        height = dh;
                        return true;
                    }
                }
                return false;
            }
            finally
            {
                unlockTarget();
            }
        }
        finally
        {
            _view.SafeMemoryMappedViewHandle.ReleasePointer();
        }
    }

    /// <summary>
    /// Reads the latest published BGRA8 frame into <paramref name="destBgra"/> only if frameSeq advanced.
    /// Uses double-check on frameSeq before and after copy to prevent tearing.
    /// </summary>
    public bool TryReadLatestFrame(byte[] destBgra, out ulong frameSeq) =>
        TryReadLatestFrame(destBgra, out frameSeq, out _);

    public unsafe bool TryReadLatestFrame(byte[] destBgra, out ulong frameSeq, out long timestampNs)
    {
        timestampNs = 0;
        frameSeq = _lastSeq;
        if (_view is null || Width <= 0 || Height <= 0) return false;

        var needed = Stride * Height;
        if (destBgra.Length < needed) return false;

        byte* basePtr = null;
        _view.SafeMemoryMappedViewHandle.AcquirePointer(ref basePtr);
        if (basePtr == null) return false;

        try
        {
            fixed (byte* dstPtr = destBgra)
            {
                for (var attempt = 0; attempt < 3; attempt++)
                {
                    var seqBefore = (ulong)Volatile.Read(ref *(long*)(basePtr + 32));
                    if (seqBefore == 0 || seqBefore == _lastSeq) return false;
                    Interlocked.MemoryBarrier();
                    var slot = (uint)Volatile.Read(ref *(int*)(basePtr + 40)) & 1u;
                    var offset = 64L + (long)slot * SlotBytes;
                    if (offset + needed > _mappedCapacity) return false;

                    var time = Volatile.Read(ref *(long*)(basePtr + 48 + 8L * slot));
                    Buffer.MemoryCopy(basePtr + offset, dstPtr, destBgra.Length, needed);
                    Interlocked.MemoryBarrier();
                    var seqAfter = (ulong)Volatile.Read(ref *(long*)(basePtr + 32));
                    if (seqAfter == seqBefore && (seqAfter & 1u) == slot)
                    {
                        timestampNs = time;
                        _lastSeq = seqAfter;
                        frameSeq = seqAfter;
                        return true;
                    }
                }
            }
            return false;
        }
        finally
        {
            _view.SafeMemoryMappedViewHandle.ReleasePointer();
        }
    }

    public void Close()
    {
        _view?.Dispose();
        _view = null;
        _mmf?.Dispose();
        _mmf = null;
        _mappedCapacity = 0;
        Width = 0;
        Height = 0;
        Stride = 0;
        SlotBytes = 0;
        _lastSeq = 0;
        Name = string.Empty;
    }

    public void Dispose() => Close();
}

/// <summary>
/// Pure .NET 8 writer counterpart used by unit tests to verify the double-buffered SHM contract without GPU.
/// </summary>
public sealed class SharedFramebufferWriter : IDisposable
{
    private MemoryMappedFile? _mmf;
    private MemoryMappedViewAccessor? _view;
    private uint _slotBytes;
    private ulong _seq;

    public string Name { get; private set; } = string.Empty;
    public int Width { get; private set; }
    public int Height { get; private set; }
    public int Stride { get; private set; }
    public uint SlotBytes => _slotBytes;

    public bool Create(string name, int width, int height)
    {
        Dispose();
        Name = name;
        Width = width;
        Height = height;
        Stride = width * 4;
        _slotBytes = (uint)(((Stride * height) + 63) & ~63);
        var totalBytes = 64L + (long)_slotBytes * 2L;

        _mmf = SharedFrameMapping.Open(name, totalBytes, create: true);
        _view = _mmf.CreateViewAccessor(0, totalBytes, MemoryMappedFileAccess.ReadWrite);
        var hdr = new SharedFrameHeader
        {
            Magic = SharedFrameHeader.MagicValue,
            Version = SharedFrameHeader.VersionValue,
            Width = (uint)width,
            Height = (uint)height,
            Stride = (uint)Stride,
            Format = SharedFrameHeader.FormatBgra8,
            SlotBytes = _slotBytes,
            FrameSeq = 0,
            ActiveSlot = 0
        };
        _view.Write(0, ref hdr);
        _seq = 0;
        return true;
    }

    public ulong PublishFrame(byte[] bgraPixels, long timestampNs = 0)
    {
        if (_view is null) throw new ObjectDisposedException(nameof(SharedFramebufferWriter));
        var nextSlot = (uint)((_seq + 1) & 1u);
        var offset = 64L + (long)nextSlot * _slotBytes;
        _view.Write(28, unchecked((uint)(_seq + 1)));
        Interlocked.MemoryBarrier();
        _view.WriteArray(offset, bgraPixels, 0, Math.Min(bgraPixels.Length, Stride * Height));
        Interlocked.MemoryBarrier();
        _view.Write(48 + 8 * nextSlot, timestampNs);
        _view.Write(40, nextSlot);
        Interlocked.MemoryBarrier();
        _seq++;
        _view.Write(32, (long)_seq);
        return _seq;
    }

    public void Dispose()
    {
        _view?.Dispose();
        _view = null;
        if (_mmf is null) return;
        _mmf.Dispose();
        _mmf = null;
        SharedFrameMapping.Unlink(Name);
    }
}

public enum RenderRecoveryStatus
{
    Healthy,
    Reconnecting,
    Failed
}

public sealed record RenderRecoveryState(
    RenderRecoveryStatus Status,
    int Attempt,
    int MaxAttempts,
    int BackoffMs,
    string Reason)
{
    public static RenderRecoveryState Healthy { get; } = new(RenderRecoveryStatus.Healthy, 0, RenderRestartPolicy.DefaultBackoffMs.Length, 0, string.Empty);
}

/// <summary>
/// Backoff and consecutive-crash guard for render automatic hot-restart.
/// Up to 3 consecutive retries (300ms / 800ms / 1500ms); resets after sustained healthy uptime.
/// </summary>
public sealed class RenderRestartPolicy
{
    public static readonly int[] DefaultBackoffMs = [300, 800, 1500];

    private readonly int[] _backoffsMs;
    private readonly TimeSpan _healthyResetWindow;
    private int _consecutiveFailures;
    private DateTimeOffset _lastReadyUtc = DateTimeOffset.MinValue;

    public int MaxAttempts => _backoffsMs.Length;
    public int ConsecutiveFailures => _consecutiveFailures;

    public RenderRestartPolicy(int[]? backoffsMs = null, TimeSpan? healthyResetWindow = null)
    {
        _backoffsMs = backoffsMs is { Length: > 0 } ? backoffsMs : DefaultBackoffMs;
        _healthyResetWindow = healthyResetWindow ?? TimeSpan.FromSeconds(5);
    }

    public void MarkReady(DateTimeOffset nowUtc)
    {
        _lastReadyUtc = nowUtc;
    }

    public void Reset()
    {
        _consecutiveFailures = 0;
        _lastReadyUtc = DateTimeOffset.MinValue;
    }

    public RenderRecoveryState OnUnexpectedDisconnect(string reason, DateTimeOffset nowUtc)
    {
        if (_lastReadyUtc != DateTimeOffset.MinValue && (nowUtc - _lastReadyUtc) >= _healthyResetWindow)
        {
            _consecutiveFailures = 0;
        }
        _lastReadyUtc = DateTimeOffset.MinValue;

        if (_consecutiveFailures >= _backoffsMs.Length)
        {
            return new RenderRecoveryState(
                RenderRecoveryStatus.Failed,
                _consecutiveFailures,
                _backoffsMs.Length,
                0,
                reason);
        }

        var backoff = _backoffsMs[_consecutiveFailures];
        _consecutiveFailures++;
        return new RenderRecoveryState(
            RenderRecoveryStatus.Reconnecting,
            _consecutiveFailures,
            _backoffsMs.Length,
            backoff,
            reason);
    }
}
