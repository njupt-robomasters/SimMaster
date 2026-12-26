using System.Buffers;
using System.Buffers.Binary;
using System.Diagnostics;
using System.Runtime.CompilerServices;
using System.Runtime.InteropServices;
using System.Runtime.Intrinsics;
using System.Runtime.Intrinsics.X86;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Sensors;
using SkiaSharp;

namespace SimMaster.Engine.Services;

/// <summary>
/// Parsed 32-byte little-endian SMIC industrial camera binary header.
/// </summary>
public readonly record struct SmicFrameHeader(
    uint Magic,
    SmicCodec Codec,
    uint Width,
    uint Height,
    ulong TimestampNs,
    uint Seq,
    uint PayloadLength);

public readonly record struct IndustrialBridgeStats(
    long TotalFrames,
    long DecodedFrames,
    long DroppedFrames,
    uint LastSeq,
    int LastWidth,
    int LastHeight,
    SmicCodec LastCodec,
    double MeasuredFps,
    double BandwidthMbps,
    long TotalBytesReceived);

public static class SmicFrameParser
{
    public const int MaxDimension = 4096;
    public const int MaxPayloadBytes = 32 * 1024 * 1024;

    public static bool TryParse(
        ReadOnlySpan<byte> frame,
        out SmicFrameHeader header,
        out ReadOnlySpan<byte> payload,
        out string? error)
    {
        header = default;
        payload = default;

        if (frame.Length < EngineProtocolConstants.SmicHeaderBytes)
        {
            error = $"SMIC frame too short ({frame.Length} < {EngineProtocolConstants.SmicHeaderBytes} bytes).";
            return false;
        }

        var magic = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(0, 4));
        if (magic != EngineProtocolConstants.SmicMagic)
        {
            error = $"Invalid SMIC magic 0x{magic:X8}, expected 0x{EngineProtocolConstants.SmicMagic:X8}.";
            return false;
        }

        var rawCodec = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(4, 4));
        if (rawCodec is not ((uint)SmicCodec.Mjpeg or (uint)SmicCodec.H264 or (uint)SmicCodec.Rgba8 or (uint)SmicCodec.BayerRg8))
        {
            error = $"Unsupported SMIC codec {rawCodec}.";
            return false;
        }

        var width = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(8, 4));
        var height = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(12, 4));
        if (width < 2 || height < 2 || width > MaxDimension || height > MaxDimension)
        {
            error = $"Invalid SMIC frame dimensions {width}x{height}.";
            return false;
        }

        var timestampNs = BinaryPrimitives.ReadUInt64LittleEndian(frame.Slice(16, 8));
        var seq = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(24, 4));
        var payloadLength = BinaryPrimitives.ReadUInt32LittleEndian(frame.Slice(28, 4));

        if (payloadLength > MaxPayloadBytes)
        {
            error = $"SMIC payload length {payloadLength} exceeds maximum {MaxPayloadBytes}.";
            return false;
        }

        long available = frame.Length - EngineProtocolConstants.SmicHeaderBytes;
        if (payloadLength > available)
        {
            error = $"SMIC payload truncated: header claims {payloadLength} bytes, only {available} available.";
            return false;
        }

        header = new SmicFrameHeader(
            magic,
            (SmicCodec)rawCodec,
            width,
            height,
            timestampNs,
            seq,
            payloadLength);
        payload = frame.Slice(EngineProtocolConstants.SmicHeaderBytes, (int)payloadLength);
        error = null;
        return true;
    }

    public static byte[] Encode(SmicCodec codec, uint width, uint height, ulong timestampNs, uint seq, ReadOnlySpan<byte> payload)
    {
        var packet = new byte[EngineProtocolConstants.SmicHeaderBytes + payload.Length];
        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(0, 4), EngineProtocolConstants.SmicMagic);
        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(4, 4), (uint)codec);
        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(8, 4), width);
        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(12, 4), height);
        BinaryPrimitives.WriteUInt64LittleEndian(packet.AsSpan(16, 8), timestampNs);
        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(24, 4), seq);
        BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(28, 4), (uint)payload.Length);
        payload.CopyTo(packet.AsSpan(EngineProtocolConstants.SmicHeaderBytes));
        return packet;
    }
}

/// <summary>
/// Decodes compressed (MJPEG / optional H264) or raw RGBA8 SMIC binary frames received from
/// Three.js secondary industrial camera over WebSocket and bridges them into SimMaster.Sensors.CameraStream
/// (for UVC MJPEG/YUY2 and Hikvision USB3 Vision RGB8/BGR8/BayerRG8 -> WSL/Linux).
/// </summary>
public sealed class IndustrialCameraBridge
{
    public delegate bool CustomDecoder(ReadOnlySpan<byte> payload, int width, int height, byte[] destBgra);

    private readonly object _gate = new();
    private readonly Queue<(long TimestampTicks, int Bytes)> _window = new();
    private readonly CustomDecoder? _customMjpegDecoder;
    private readonly CustomDecoder? _customH264Decoder;

    private CameraStream? _targetStream;
    private byte[]? _latestMjpeg;
    private long _latestMjpegTimestampNs;
    private long _totalFrames;
    private long _decodedFrames;
    private long _droppedFrames;
    private long _totalBytes;
    private long _windowBytes;
    private bool _hasLastSeq;
    private bool _lastFrameWasNative;
    private uint _lastSeq;
    private ulong _lastNativeSeq;
    private int _lastWidth;
    private int _lastHeight;
    private SmicCodec _lastCodec;
    private double _measuredFps;
    private double _bandwidthMbps;

    private static readonly Vector256<byte> RgbaToBgraMask256 = Vector256.Create(
        (byte)2, 1, 0, 3, 6, 5, 4, 7, 10, 9, 8, 11, 14, 13, 12, 15,
        2, 1, 0, 3, 6, 5, 4, 7, 10, 9, 8, 11, 14, 13, 12, 15);

    private static readonly Vector128<byte> RgbaToBgraMask128 = Vector128.Create(
        (byte)2, 1, 0, 3, 6, 5, 4, 7, 10, 9, 8, 11, 14, 13, 12, 15);

    public event Action<IndustrialFrame>? FrameDecoded;
    public event Action<ReadOnlyMemory<byte>, SmicFrameHeader>? MjpegFrameReceived;

    public IndustrialCameraBridge(
        CameraStream? targetStream = null,
        CustomDecoder? customMjpegDecoder = null,
        CustomDecoder? customH264Decoder = null)
    {
        _targetStream = targetStream;
        _customMjpegDecoder = customMjpegDecoder;
        _customH264Decoder = customH264Decoder;
    }

    public void AttachStream(CameraStream? stream)
    {
        lock (_gate)
        {
            _targetStream = stream;
        }
    }

    public byte[]? GetLatestMjpegCopy(out long timestampNs)
    {
        lock (_gate)
        {
            timestampNs = _latestMjpegTimestampNs;
            return _latestMjpeg is null ? null : _latestMjpeg.ToArray();
        }
    }

    public IndustrialBridgeStats GetStats()
    {
        lock (_gate)
        {
            PruneWindowUnlocked(Stopwatch.GetTimestamp());
            return new IndustrialBridgeStats(
                TotalFrames: _totalFrames,
                DecodedFrames: _decodedFrames,
                DroppedFrames: _droppedFrames,
                LastSeq: _lastSeq,
                LastWidth: _lastWidth,
                LastHeight: _lastHeight,
                LastCodec: _lastCodec,
                MeasuredFps: _measuredFps,
                BandwidthMbps: _bandwidthMbps,
                TotalBytesReceived: _totalBytes);
        }
    }

    public bool IngestFrame(ReadOnlySpan<byte> frame, out SmicFrameHeader header, out string? error)
    {
        if (!SmicFrameParser.TryParse(frame, out header, out var payload, out error))
            return false;

        var nowTicks = Stopwatch.GetTimestamp();
        int width = (int)header.Width;
        int height = (int)header.Height;
        long timestampNs = header.TimestampNs > long.MaxValue ? long.MaxValue : (long)header.TimestampNs;

        CameraStream? stream;
        byte[]? mjpegCopy = null;

        lock (_gate)
        {
            if (_hasLastSeq && !_lastFrameWasNative && header.Seq > _lastSeq + 1)
                _droppedFrames += header.Seq - _lastSeq - 1;
            _hasLastSeq = true;
            _lastFrameWasNative = false;
            _lastSeq = header.Seq;
            _lastWidth = width;
            _lastHeight = height;
            _lastCodec = header.Codec;
            _totalFrames++;
            _totalBytes += frame.Length;

            RecordWindowUnlocked(nowTicks, frame.Length);
            stream = _targetStream;
        }

        int requiredBgraBytes = checked(width * height * 4);
        var frameDecodedHandler = FrameDecoded;
        bool streamActive = stream is not null && stream.Streaming;
        bool streamSizeMatches = false;
        if (streamActive)
        {
            var currentSettings = stream!.Settings;
            streamSizeMatches = currentSettings.Width == width && currentSettings.Height == height;
        }

        byte[]? rentedBgra = null;
        try
        {
            bool hasDecodedBgra = false;
            switch (header.Codec)
            {
                case SmicCodec.Rgba8:
                    if (payload.Length < requiredBgraBytes)
                    {
                        error = $"SMIC RGBA8 payload too small ({payload.Length} < {requiredBgraBytes}).";
                        return false;
                    }
                    if (frameDecodedHandler is not null || (streamActive && streamSizeMatches))
                    {
                        rentedBgra = ArrayPool<byte>.Shared.Rent(requiredBgraBytes);
                        ConvertRgbaToBgra(payload[..requiredBgraBytes], rentedBgra.AsSpan(0, requiredBgraBytes));
                        hasDecodedBgra = true;
                    }
                    break;

                case SmicCodec.BayerRg8:
                {
                    int requiredBayerBytes = checked(width * height);
                    if (payload.Length < requiredBayerBytes)
                    {
                        error = $"SMIC BayerRG8 payload too small ({payload.Length} < {requiredBayerBytes}).";
                        return false;
                    }
                    // Direct zero-swizzle fast path for Hikvision U3V (BayerRG8): 4x smaller wire payload,
                    // zero 6.22 MB BGRA allocation/copy, zero RGBA->BGRA, zero BGRA->BayerRG8.
                    if (frameDecodedHandler is null && streamActive && streamSizeMatches && !stream!.PreferRawMjpeg)
                    {
                        lock (_gate) _decodedFrames++;
                        stream.PublishBayerRg8(width, height, timestampNs, payload[..requiredBayerBytes]);
                        break;
                    }
                    if (frameDecodedHandler is not null || (streamActive && streamSizeMatches))
                    {
                        rentedBgra = ArrayPool<byte>.Shared.Rent(requiredBgraBytes);
                        DebayerRg8ToBgra(payload[..requiredBayerBytes], rentedBgra.AsSpan(0, requiredBgraBytes), width, height);
                        hasDecodedBgra = true;
                    }
                    break;
                }

                case SmicCodec.Mjpeg:
                    mjpegCopy = payload.ToArray();
                    lock (_gate)
                    {
                        _latestMjpeg = mjpegCopy;
                        _latestMjpegTimestampNs = timestampNs;
                    }
                    MjpegFrameReceived?.Invoke(mjpegCopy, header);

                    // Short-circuit expensive CPU Skia MJPEG decode when no consumer is streaming and no FrameDecoded listener exists.
                    if (frameDecodedHandler is null && (!streamActive || !streamSizeMatches))
                        break;

                    // When UVC MJPEG passthrough is active and nobody needs BGRA, bypass CPU decode + re-encode entirely.
                    if (frameDecodedHandler is null && streamActive && stream!.PreferRawMjpeg)
                    {
                        PublishMjpegToCameraStream(stream, width, height, timestampNs, mjpegCopy);
                        break;
                    }

                    rentedBgra = ArrayPool<byte>.Shared.Rent(requiredBgraBytes);
                    if (TryDecodeMjpegToBgra(payload, width, height, rentedBgra))
                    {
                        hasDecodedBgra = true;
                    }
                    break;

                case SmicCodec.H264:
                    if (_customH264Decoder is not null && (frameDecodedHandler is not null || (streamActive && streamSizeMatches)))
                    {
                        rentedBgra = ArrayPool<byte>.Shared.Rent(requiredBgraBytes);
                        if (_customH264Decoder(payload, width, height, rentedBgra))
                        {
                            hasDecodedBgra = true;
                        }
                    }
                    break;
            }

            if (hasDecodedBgra && rentedBgra is not null)
            {
                lock (_gate) _decodedFrames++;

                var industrialFrame = new IndustrialFrame(width, height, timestampNs, rentedBgra, mjpegCopy);
                frameDecodedHandler?.Invoke(industrialFrame);

                if (stream is not null)
                {
                    PublishToCameraStream(stream, industrialFrame);
                }
            }
        }
        finally
        {
            if (rentedBgra is not null)
                ArrayPool<byte>.Shared.Return(rentedBgra);
        }

        return true;
    }

    /// <summary>
    /// Zero-copy native BGRA8 ingress for Diligent RT (<c>render.exe</c>) shared-memory camera frames.
    /// Bypasses WebSocket framing, RGBA->BGRA swizzling, and JPEG encode/decode completely.
    /// </summary>
    public bool IngestNativeBgraFrame(int width, int height, long timestampNs, ulong seq, byte[] bgraPixels)
    {
        if (width < 2 || height < 2 || width > SmicFrameParser.MaxDimension || height > SmicFrameParser.MaxDimension)
            return false;
        int requiredBytes = checked(width * height * 4);
        if (bgraPixels is null || bgraPixels.Length < requiredBytes)
            return false;

        var nowTicks = Stopwatch.GetTimestamp();
        CameraStream? stream;
        lock (_gate)
        {
            if (_hasLastSeq && _lastFrameWasNative && seq > _lastNativeSeq + 1)
                _droppedFrames += (long)(seq - _lastNativeSeq - 1);
            _hasLastSeq = true;
            _lastFrameWasNative = true;
            _lastNativeSeq = seq;
            _lastSeq = unchecked((uint)seq);
            _lastWidth = width;
            _lastHeight = height;
            _lastCodec = SmicCodec.Rgba8;
            _totalFrames++;
            _decodedFrames++;
            _totalBytes += requiredBytes;
            RecordWindowUnlocked(nowTicks, requiredBytes);
            stream = _targetStream;
        }

        var industrialFrame = new IndustrialFrame(width, height, timestampNs, bgraPixels);
        FrameDecoded?.Invoke(industrialFrame);
        if (stream is not null)
        {
            PublishToCameraStream(stream, industrialFrame);
        }
        return true;
    }

    internal static void ConvertRgbaToBgra(ReadOnlySpan<byte> rgba, Span<byte> bgra)
    {
        int len = Math.Min(rgba.Length, bgra.Length) & ~3;
        if (len <= 0) return;

        ref byte src = ref MemoryMarshal.GetReference(rgba);
        ref byte dst = ref MemoryMarshal.GetReference(bgra);
        int i = 0;

        if (Avx2.IsSupported && len >= 32)
        {
            var mask = RgbaToBgraMask256;
            int simdEnd = len - 32;
            for (; i <= simdEnd; i += 32)
            {
                var v = Vector256.LoadUnsafe(ref src, (nuint)i);
                Avx2.Shuffle(v, mask).StoreUnsafe(ref dst, (nuint)i);
            }
        }
        if (Vector128.IsHardwareAccelerated && len - i >= 16)
        {
            var mask = RgbaToBgraMask128;
            int simdEnd = len - 16;
            for (; i <= simdEnd; i += 16)
            {
                var v = Vector128.LoadUnsafe(ref src, (nuint)i);
                Vector128.Shuffle(v, mask).StoreUnsafe(ref dst, (nuint)i);
            }
        }
        for (; i < len; i += 4)
        {
            byte r = Unsafe.Add(ref src, i);
            byte g = Unsafe.Add(ref src, i + 1);
            byte b = Unsafe.Add(ref src, i + 2);
            byte a = Unsafe.Add(ref src, i + 3);
            Unsafe.Add(ref dst, i) = b;
            Unsafe.Add(ref dst, i + 1) = g;
            Unsafe.Add(ref dst, i + 2) = r;
            Unsafe.Add(ref dst, i + 3) = a;
        }
    }

    internal static void DebayerRg8ToBgra(ReadOnlySpan<byte> bayer, Span<byte> bgra, int width, int height)
    {
        if (width <= 0 || height <= 0 || bayer.Length < width * height || bgra.Length < width * height * 4)
            return;

        ref byte src = ref MemoryMarshal.GetReference(bayer);
        ref byte dst = ref MemoryMarshal.GetReference(bgra);
        int maxY = height - 1;
        int maxX = width - 1;

        for (int y = 0; y < height; y++)
        {
            int yEven = y & ~1;
            int yOdd = Math.Min(yEven + 1, maxY);
            int rowEven = yEven * width;
            int rowOdd = yOdd * width;
            int dstRow = y * width * 4;

            for (int x = 0; x < width; x++)
            {
                int xEven = x & ~1;
                int xOdd = Math.Min(xEven + 1, maxX);
                byte r = Unsafe.Add(ref src, rowEven + xEven);
                byte g1 = Unsafe.Add(ref src, rowEven + xOdd);
                byte g2 = Unsafe.Add(ref src, rowOdd + xEven);
                byte b = Unsafe.Add(ref src, rowOdd + xOdd);
                byte g = (byte)((g1 + g2 + 1) >> 1);
                int o = dstRow + x * 4;
                Unsafe.Add(ref dst, o) = b;
                Unsafe.Add(ref dst, o + 1) = g;
                Unsafe.Add(ref dst, o + 2) = r;
                Unsafe.Add(ref dst, o + 3) = 255;
            }
        }
    }

    private unsafe bool TryDecodeMjpegToBgra(ReadOnlySpan<byte> jpegBytes, int expectedWidth, int expectedHeight, byte[] destBgra)
    {
        if (_customMjpegDecoder is not null)
            return _customMjpegDecoder(jpegBytes, expectedWidth, expectedHeight, destBgra);

        if (jpegBytes.Length < 4 || destBgra.Length < checked(expectedWidth * expectedHeight * 4))
            return false;

        try
        {
            fixed (byte* pJpeg = jpegBytes)
            {
                using var skData = SKData.Create((nint)pJpeg, jpegBytes.Length);
                using var codec = SKCodec.Create(skData);
                if (codec is null) return false;

                var targetInfo = new SKImageInfo(expectedWidth, expectedHeight, SKColorType.Bgra8888, SKAlphaType.Opaque);
                if (codec.Info.Width == expectedWidth && codec.Info.Height == expectedHeight)
                {
                    fixed (byte* pDst = destBgra)
                    {
                        var directResult = codec.GetPixels(targetInfo, (nint)pDst);
                        return directResult is SKCodecResult.Success or SKCodecResult.IncompleteInput;
                    }
                }

                using var decoded = new SKBitmap(codec.Info.Width, codec.Info.Height, SKColorType.Bgra8888, SKAlphaType.Opaque);
                var result = codec.GetPixels(decoded.Info, decoded.GetPixels());
                if (result is not (SKCodecResult.Success or SKCodecResult.IncompleteInput))
                    return false;

                using var resized = decoded.Resize(targetInfo, SKFilterQuality.Low);
                if (resized is null) return false;
                var resizedSpan = resized.GetPixelSpan();
                var len = Math.Min(resizedSpan.Length, expectedWidth * expectedHeight * 4);
                resizedSpan[..len].CopyTo(destBgra);
                return true;
            }
        }
        catch
        {
            return false;
        }
    }

    private static void PublishToCameraStream(CameraStream stream, IndustrialFrame frame)
    {
        if (!stream.Streaming) return;
        var current = stream.Settings;
        // Never mutate U3V/UVC negotiated Width/Height mid-stream when an incoming frame has mismatched dimensions.
        if (current.Width != frame.Width || current.Height != frame.Height)
            return;
        stream.Publish(frame);
    }

    private static void PublishMjpegToCameraStream(CameraStream stream, int width, int height, long timestampNs, byte[] mjpegBytes)
    {
        if (!stream.Streaming) return;
        var current = stream.Settings;
        if (current.Width != width || current.Height != height)
            return;
        stream.PublishMjpeg(width, height, timestampNs, mjpegBytes);
    }

    private void RecordWindowUnlocked(long nowTicks, int bytes)
    {
        _window.Enqueue((nowTicks, bytes));
        _windowBytes += bytes;
        PruneWindowUnlocked(nowTicks);
    }

    private void PruneWindowUnlocked(long nowTicks)
    {
        var windowTicks = Stopwatch.Frequency; // 1 second rolling window
        while (_window.Count > 0 && nowTicks - _window.Peek().TimestampTicks > windowTicks)
        {
            var expired = _window.Dequeue();
            _windowBytes -= expired.Bytes;
        }

        if (_window.Count == 0)
        {
            _measuredFps = 0;
            _bandwidthMbps = 0;
            return;
        }

        var spanSeconds = Math.Max(0.05, (nowTicks - _window.Peek().TimestampTicks) / (double)Stopwatch.Frequency);
        if (_window.Count == 1)
        {
            _measuredFps = 1.0;
            _bandwidthMbps = _windowBytes * 8.0 / 1_000_000.0;
        }
        else
        {
            _measuredFps = Math.Round(_window.Count / spanSeconds, 2);
            _bandwidthMbps = Math.Round((_windowBytes * 8.0) / spanSeconds / 1_000_000.0, 3);
        }
    }
}
