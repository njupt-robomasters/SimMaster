using System.Buffers.Binary;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using SimMaster.Sensors;
using SkiaSharp;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class IndustrialCameraBridgeTests
{
    [Fact]
    public void SmicParser_ParsesValid32ByteLittleEndianHeader()
    {
        var payload = new byte[] { 0xFF, 0xD8, 0xFF, 0xE0, 0x01, 0x02, 0xFF, 0xD9 };
        var packet = SmicFrameParser.Encode(
            SmicCodec.Mjpeg,
            width: 640,
            height: 480,
            timestampNs: 123_456_789_012UL,
            seq: 42,
            payload);

        Assert.Equal(32 + payload.Length, packet.Length);
        Assert.Equal(0x534D4943u, BinaryPrimitives.ReadUInt32LittleEndian(packet.AsSpan(0, 4)));

        var ok = SmicFrameParser.TryParse(packet, out var hdr, out var parsedPayload, out var err);
        Assert.True(ok, err);
        Assert.Null(err);
        Assert.Equal(EngineProtocolConstants.SmicMagic, hdr.Magic);
        Assert.Equal(SmicCodec.Mjpeg, hdr.Codec);
        Assert.Equal(640u, hdr.Width);
        Assert.Equal(480u, hdr.Height);
        Assert.Equal(123_456_789_012UL, hdr.TimestampNs);
        Assert.Equal(42u, hdr.Seq);
        Assert.Equal((uint)payload.Length, hdr.PayloadLength);
        Assert.Equal(payload, parsedPayload.ToArray());
    }

    [Fact]
    public void SmicParser_RejectsInvalidMagicAndTruncatedPayload()
    {
        var badMagic = new byte[40];
        BinaryPrimitives.WriteUInt32LittleEndian(badMagic.AsSpan(0, 4), 0xDEADBEEFu);
        Assert.False(SmicFrameParser.TryParse(badMagic, out _, out _, out var err1));
        Assert.Contains("magic", err1, StringComparison.OrdinalIgnoreCase);

        var truncated = SmicFrameParser.Encode(SmicCodec.Rgba8, 64, 64, 1000, 1, new byte[16]);
        BinaryPrimitives.WriteUInt32LittleEndian(truncated.AsSpan(28, 4), 1024); // claim 1024 bytes when only 16 exist
        Assert.False(SmicFrameParser.TryParse(truncated, out _, out _, out var err2));
        Assert.Contains("truncated", err2, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Bridge_IngestsRgba8_SwizzlesToBgra8_AndPublishesToCameraStream()
    {
        var stream = new CameraStream { Settings = new IndustrialCameraSettings(64, 64, 60, 2000, 0) };
        stream.SetStreaming(true);
        var bridge = new IndustrialCameraBridge(stream);

        var rgba = new byte[64 * 64 * 4];
        // Pixel 0: R=10, G=20, B=30, A=255 -> BGRA should be B=30, G=20, R=10, A=255
        rgba[0] = 10;
        rgba[1] = 20;
        rgba[2] = 30;
        rgba[3] = 255;

        var packet = SmicFrameParser.Encode(SmicCodec.Rgba8, 64, 64, 987654321UL, 1, rgba);
        Assert.True(bridge.IngestFrame(packet, out _, out var err), err);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        var frame = await stream.ReadAsync(cts.Token);
        try
        {
            Assert.Equal(64, frame.Width);
            Assert.Equal(64, frame.Height);
            Assert.Equal(987654321L, frame.TimestampNs);
            Assert.Equal(30, frame.Bgra[0]); // B
            Assert.Equal(20, frame.Bgra[1]); // G
            Assert.Equal(10, frame.Bgra[2]); // R
            Assert.Equal(255, frame.Bgra[3]); // A
        }
        finally
        {
            stream.Return(frame);
        }

        var stats = bridge.GetStats();
        Assert.Equal(1, stats.TotalFrames);
        Assert.Equal(1, stats.DecodedFrames);
        Assert.Equal(0, stats.DroppedFrames);
        Assert.True(stats.BandwidthMbps > 0);
    }

    [Fact]
    public async Task Bridge_IngestsRealMjpeg_DecodesToBgra8_TracksPassthroughAndDroppedSequence()
    {
        const int w = 128;
        const int h = 96;

        // Encode a real solid-color JPEG using SkiaSharp (cross-platform headless, no GDI+)
        byte[] jpegBytes;
        using (var bmp = new SKBitmap(w, h, SKColorType.Bgra8888, SKAlphaType.Opaque))
        {
            bmp.Erase(new SKColor(red: 220, green: 40, blue: 30, alpha: 255));
            using var img = SKImage.FromBitmap(bmp);
            using var encoded = img.Encode(SKEncodedImageFormat.Jpeg, 90);
            jpegBytes = encoded.ToArray();
        }

        var stream = new CameraStream { Settings = new IndustrialCameraSettings(w, h, 120, 2000, 0) };
        stream.SetStreaming(true);
        var bridge = new IndustrialCameraBridge(stream);

        var pkt1 = SmicFrameParser.Encode(SmicCodec.Mjpeg, w, h, 1_000_000UL, 10, jpegBytes);
        var pkt2 = SmicFrameParser.Encode(SmicCodec.Mjpeg, w, h, 2_000_000UL, 13, jpegBytes); // gap of 2 frames (11, 12)

        Assert.True(bridge.IngestFrame(pkt1, out _, out var err1), err1);
        Assert.True(bridge.IngestFrame(pkt2, out _, out var err2), err2);

        // Verify passthrough MJPEG bytes preserved verbatim
        var latestMjpeg = bridge.GetLatestMjpegCopy(out var tsNs);
        Assert.NotNull(latestMjpeg);
        Assert.Equal(jpegBytes, latestMjpeg);
        Assert.Equal(2_000_000L, tsNs);

        // Verify CameraStream received decoded BGRA8 pixels
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        var frame = await stream.ReadAsync(cts.Token);
        try
        {
            Assert.Equal(w, frame.Width);
            Assert.Equal(h, frame.Height);
            // Center pixel should be roughly R~220, G~40, B~30 (JPEG lossy tolerance)
            int center = ((h / 2) * w + (w / 2)) * 4;
            Assert.InRange(frame.Bgra[center + 2], 190, 255); // R
            Assert.InRange(frame.Bgra[center + 1], 10, 75);   // G
            Assert.InRange(frame.Bgra[center + 0], 0, 65);    // B
        }
        finally
        {
            stream.Return(frame);
        }

        var stats = bridge.GetStats();
        Assert.Equal(2, stats.TotalFrames);
        Assert.Equal(2, stats.DecodedFrames);
        Assert.Equal(2, stats.DroppedFrames);
        Assert.Equal(13u, stats.LastSeq);
        Assert.Equal(SmicCodec.Mjpeg, stats.LastCodec);
        Assert.True(stats.MeasuredFps > 0);
        Assert.True(stats.BandwidthMbps > 0);
    }
}
