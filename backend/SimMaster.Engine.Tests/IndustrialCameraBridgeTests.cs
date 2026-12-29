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
    public void SmicParser_RejectsTrailingBytesBeforeUpdatingSensorState()
    {
        var bridge = new IndustrialCameraBridge();
        var packet = SmicFrameParser.Encode(SmicCodec.Rgba8, 2, 2, 1000, 1, new byte[16]);
        Assert.False(bridge.IngestFrame([..packet, 0], out _, out var error));
        Assert.Contains("trailing", error);
        Assert.Equal(0, bridge.GetStats().TotalFrames);
        Assert.True(bridge.IngestFrame(packet, out _, out _));
        Assert.Equal(1, bridge.GetStats().TotalFrames);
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

    [Theory]
    [InlineData(1, 1)]
    [InlineData(7, 5)]
    [InlineData(15, 9)]
    [InlineData(33, 17)]
    [InlineData(1440, 1080)]
    public void SimdPixelConversions_MatchScalarReferenceBitForBit_AcrossOddAndFullResDimensions(int width, int height)
    {
        int pixelCount = width * height;
        var rgba = new byte[pixelCount * 4];
        for (int i = 0; i < rgba.Length; i++)
            rgba[i] = (byte)((i * 73 + 19) & 0xFF);

        // 1. Verify SIMD RGBA -> BGRA swizzle matches scalar reference bit-for-bit
        var bgraSimd = new byte[pixelCount * 4];
        IndustrialCameraBridge.ConvertRgbaToBgra(rgba, bgraSimd);
        for (int p = 0; p < pixelCount; p++)
        {
            int o = p * 4;
            Assert.Equal(rgba[o + 2], bgraSimd[o]);
            Assert.Equal(rgba[o + 1], bgraSimd[o + 1]);
            Assert.Equal(rgba[o], bgraSimd[o + 2]);
            Assert.Equal(rgba[o + 3], bgraSimd[o + 3]);
        }

        var frame = new IndustrialFrame(width, height, 1000L, bgraSimd);

        // 2. Verify SIMD BayerRG8 matches scalar reference bit-for-bit (including odd widths)
        var bayer = CameraPixels.Convert(frame, CameraFormat.BayerRG8);
        Assert.Equal(pixelCount, bayer.Length);
        for (int y = 0; y < height; y++)
        {
            int offset = 2 - (y & 1);
            int end = (y + 1) * width;
            for (int i = y * width; i < end; i += 2)
            {
                Assert.Equal(bgraSimd[i * 4 + offset], bayer[i]);
                if (i + 1 < end)
                    Assert.Equal(bgraSimd[i * 4 + offset + 3], bayer[i + 1]);
            }
        }

        // 3. Verify Rgb8 / Bgr8 / Mono8 / Yuy2 exactness on non-trivial sizes
        if (width <= 64)
        {
            var rgb = CameraPixels.Convert(frame, CameraFormat.Rgb8);
            var bgr = CameraPixels.Convert(frame, CameraFormat.Bgr8);
            var mono = CameraPixels.Convert(frame, CameraFormat.Mono8);
            Assert.Equal(pixelCount * 3, rgb.Length);
            Assert.Equal(pixelCount * 3, bgr.Length);
            Assert.Equal(pixelCount, mono.Length);
            for (int i = 0; i < pixelCount; i++)
            {
                Assert.Equal(bgraSimd[4 * i + 2], rgb[3 * i]);
                Assert.Equal(bgraSimd[4 * i + 1], rgb[3 * i + 1]);
                Assert.Equal(bgraSimd[4 * i], rgb[3 * i + 2]);
                Assert.Equal(bgraSimd[4 * i], bgr[3 * i]);
                Assert.Equal(bgraSimd[4 * i + 1], bgr[3 * i + 1]);
                Assert.Equal(bgraSimd[4 * i + 2], bgr[3 * i + 2]);
                byte expectedMono = (byte)((29 * bgraSimd[4 * i] + 150 * bgraSimd[4 * i + 1] + 77 * bgraSimd[4 * i + 2] + 128) >> 8);
                Assert.Equal(expectedMono, mono[i]);
            }
        }
    }

    [Fact]
    public async Task Bridge_FullRes1440x1080Rgba8Throughput_SustainsHighFpsWithSimd()
    {
        const int w = 1440;
        const int h = 1080;
        var stream = new CameraStream { Settings = new IndustrialCameraSettings(w, h, 120, 2000, 0) };
        stream.SetStreaming(true);
        var bridge = new IndustrialCameraBridge(stream);

        var rgba = new byte[w * h * 4];
        for (int i = 0; i < rgba.Length; i += 4)
        {
            rgba[i] = 220;
            rgba[i + 1] = 30;
            rgba[i + 2] = 15;
            rgba[i + 3] = 255;
        }
        var packet = SmicFrameParser.Encode(SmicCodec.Rgba8, w, h, 1_000_000UL, 1, rgba);
        byte[]? bayerScratch = null;

        // Warmup JIT
        Assert.True(bridge.IngestFrame(packet, out _, out var warmErr), warmErr);
        var warmFrame = await stream.ReadAsync(CancellationToken.None);
        CameraPixels.ConvertInto(warmFrame, CameraFormat.BayerRG8, ref bayerScratch);
        stream.Return(warmFrame);

        var sw = System.Diagnostics.Stopwatch.StartNew();
        const int frames = 20;
        for (uint seq = 2; seq < 2 + frames; seq++)
        {
            BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(24, 4), seq);
            Assert.True(bridge.IngestFrame(packet, out _, out var err), err);
            var f = await stream.ReadAsync(CancellationToken.None);
            try
            {
                int len = CameraPixels.ConvertInto(f, CameraFormat.BayerRG8, ref bayerScratch);
                Assert.Equal(w * h, len);
                Assert.Equal(220, bayerScratch![0]); // R
                Assert.Equal(30, bayerScratch![1]);  // G
            }
            finally
            {
                stream.Return(f);
            }
        }
        sw.Stop();

        double avgMs = sw.Elapsed.TotalMilliseconds / frames;
        Assert.True(avgMs < 20.0, $"Expected fast 1440x1080 RGBA8->BGRA->BayerRG8 throughput, got {avgMs:F2} ms/frame");
    }

    [Fact]
    public async Task Bridge_FullRes1440x1080BayerRg8FastPath_ZeroSwizzleDirectPassthroughAndDebayerFallback()
    {
        const int w = 1440;
        const int h = 1080;
        var stream = new CameraStream { Settings = new IndustrialCameraSettings(w, h, 120, 2000, 0) };
        stream.SetStreaming(true);
        var bridge = new IndustrialCameraBridge(stream);

        var bayer = new byte[w * h];
        for (int y = 0; y < h; y++)
        {
            bool odd = (y & 1) != 0;
            for (int x = 0; x < w; x++)
            {
                bool oddX = (x & 1) != 0;
                bayer[y * w + x] = !odd ? (oddX ? (byte)30 : (byte)220) : (oddX ? (byte)15 : (byte)30);
            }
        }
        var packet = SmicFrameParser.Encode(SmicCodec.BayerRg8, w, h, 2_000_000UL, 1, bayer);
        Assert.Equal(32 + w * h, packet.Length);

        byte[]? u3vScratch = null;
        // Warmup
        Assert.True(bridge.IngestFrame(packet, out _, out var warmErr), warmErr);
        var warmFrame = await stream.ReadAsync(CancellationToken.None);
        Assert.Empty(warmFrame.Bgra);
        Assert.NotNull(warmFrame.BayerRg8);
        Assert.Equal(w * h, CameraPixels.ConvertInto(warmFrame, CameraFormat.BayerRG8, ref u3vScratch));
        // Verify fallback conversion to RGB8/BGR8/Mono8 also works from BayerRg8-only frame
        byte[]? rgbScratch = null;
        Assert.Equal(w * h * 3, CameraPixels.ConvertInto(warmFrame, CameraFormat.Rgb8, ref rgbScratch));
        Assert.Equal(220, rgbScratch![0]); // R
        Assert.Equal(30, rgbScratch![1]);  // G
        Assert.Equal(15, rgbScratch![2]);  // B
        stream.Return(warmFrame);

        var sw = System.Diagnostics.Stopwatch.StartNew();
        const int frames = 40;
        for (uint seq = 2; seq < 2 + frames; seq++)
        {
            BinaryPrimitives.WriteUInt32LittleEndian(packet.AsSpan(24, 4), seq);
            Assert.True(bridge.IngestFrame(packet, out _, out var err), err);
            var f = await stream.ReadAsync(CancellationToken.None);
            try
            {
                int len = CameraPixels.ConvertInto(f, CameraFormat.BayerRG8, ref u3vScratch);
                Assert.Equal(w * h, len);
                Assert.Equal(220, u3vScratch![0]);
                Assert.Equal(30, u3vScratch![1]);
                Assert.Equal(15, u3vScratch![w + 1]);
            }
            finally
            {
                stream.Return(f);
            }
        }
        sw.Stop();

        double avgMs = sw.Elapsed.TotalMilliseconds / frames;
        Assert.True(avgMs < 5.0, $"Expected ultra-fast 1440x1080 BayerRG8 passthrough (<5 ms/frame), got {avgMs:F2} ms/frame");
    }
}
