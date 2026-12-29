using System.Buffers.Binary;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using SimMaster.Mcu;
using SimMaster.Sensors;
using SkiaSharp;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class BackendReliabilityFixesTests : IDisposable
{
    private readonly string _tempRoot;
    private readonly AssetSlotPaths _assets;

    public BackendReliabilityFixesTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"rel-fixes-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
        _assets = EngineAssetLocator.BuildAssetSlotPaths(Path.Combine(repoRoot, "assets"));
    }

    private static byte[] BuildU3vWriteMem(ushort reqId, ulong address, int value)
    {
        var cmd = new byte[24];
        "U3VC"u8.CopyTo(cmd);
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(6), 0x0802); // WRITE_MEM
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(8), 12);     // payload length (8B addr + 4B val)
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(10), reqId);
        BinaryPrimitives.WriteUInt64LittleEndian(cmd.AsSpan(12), address);
        BinaryPrimitives.WriteInt32LittleEndian(cmd.AsSpan(20), value);
        return cmd;
    }

    private static byte[] BuildU3vReadMem(ushort reqId, ulong address, ushort readBytes)
    {
        var cmd = new byte[24];
        "U3VC"u8.CopyTo(cmd);
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(6), 0x0800); // READ_MEM
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(8), 12);
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(10), reqId);
        BinaryPrimitives.WriteUInt64LittleEndian(cmd.AsSpan(12), address);
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(22), readBytes);
        return cmd;
    }

    [Fact]
    public async Task U3vDevice_AcquisitionStop_WakesPendingStreamRead_AndDoesNotWedge()
    {
        var stream = new CameraStream { Settings = new IndustrialCameraSettings(64, 64, 60, 2000, 0) };
        var u3v = new U3vDevice(stream);

        // Initial SET_CONFIGURATION(1)
        Assert.NotNull(u3v.Control(new UsbSetup(0x00, 9, 1, 0, 0), []));

        // Enable SIRM stream (0x2004 = 1) and AcquisitionStart (0x4010 = 1)
        Assert.NotNull(await u3v.TransferAsync(0x01, 24, BuildU3vWriteMem(1, 0x2004, 1), CancellationToken.None));
        var ack1 = await u3v.TransferAsync(0x81, 64, [], CancellationToken.None);
        Assert.NotNull(ack1);
        Assert.Equal(0, BinaryPrimitives.ReadUInt16LittleEndian(ack1!.Value.Span[4..6]));

        Assert.NotNull(await u3v.TransferAsync(0x01, 24, BuildU3vWriteMem(2, (ulong)U3vFeatures.Acquisition, 1), CancellationToken.None));
        var ack2 = await u3v.TransferAsync(0x81, 64, [], CancellationToken.None);
        Assert.NotNull(ack2);
        Assert.Equal(0, BinaryPrimitives.ReadUInt16LittleEndian(ack2!.Value.Span[4..6]));
        Assert.True(stream.Streaming);

        // Start a bulk IN read on EP 0x83 with NO frames published yet -> blocked in stream.ReadAsync.
        using var readTimeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        var pendingRead = u3v.TransferAsync(0x83, 4096, [], readTimeout.Token).AsTask();
        await Task.Delay(40);
        Assert.False(pendingRead.IsCompleted);

        // Stop acquisition via GenCP write -> pending EP 0x83 read MUST wake immediately instead of wedging!
        Assert.NotNull(await u3v.TransferAsync(0x01, 24, BuildU3vWriteMem(3, (ulong)U3vFeatures.Acquisition, 0), CancellationToken.None));
        var ack3 = await u3v.TransferAsync(0x81, 64, [], CancellationToken.None);
        Assert.NotNull(ack3);

        var completed = await pendingRead.WaitAsync(TimeSpan.FromSeconds(1));
        Assert.NotNull(completed);
        Assert.True(completed!.Value.IsEmpty);
        Assert.False(stream.Streaming);
    }

    [Fact]
    public async Task U3vDevice_ResetsCleanlyOnReSetConfiguration_SetAddress_AndClearEndpointHalt()
    {
        var stream = new CameraStream { Settings = new IndustrialCameraSettings(64, 64, 60, 2000, 0) };
        var u3v = new U3vDevice(stream);

        // Configure and start streaming.
        Assert.NotNull(u3v.Control(new UsbSetup(0x00, 9, 1, 0, 0), []));
        Assert.NotNull(await u3v.TransferAsync(0x01, 24, BuildU3vWriteMem(10, 0x2004, 1), CancellationToken.None));
        // Deliberately leave response #10 unread in responses pipe!
        Assert.NotNull(await u3v.TransferAsync(0x01, 24, BuildU3vWriteMem(11, (ulong)U3vFeatures.Acquisition, 1), CancellationToken.None));
        // Deliberately leave a partial (6-byte) command fragment in EP 0x01 receive buffer!
        Assert.NotNull(await u3v.TransferAsync(0x01, 6, "U3VC\0\0"u8.ToArray(), CancellationToken.None));
        Assert.True(stream.Streaming);

        // Re-issuing SET_CONFIGURATION(1) while already configured MUST reset registers, responses, and partial command state.
        Assert.NotNull(u3v.Control(new UsbSetup(0x00, 9, 1, 0, 0), []));
        Assert.False(stream.Streaming);

        // A brand-new GenCP READ_MEM (reqId=99) must execute cleanly and return reqId=99 (NOT stale reqId=10!).
        Assert.NotNull(await u3v.TransferAsync(0x01, 24, BuildU3vReadMem(99, 0x0000, 4), CancellationToken.None));
        var readAck = await u3v.TransferAsync(0x81, 64, [], CancellationToken.None);
        Assert.NotNull(readAck);
        Assert.Equal((ushort)99, BinaryPrimitives.ReadUInt16LittleEndian(readAck!.Value.Span[10..12]));
        Assert.Equal(0, BinaryPrimitives.ReadUInt16LittleEndian(readAck.Value.Span[4..6]));

        // Verify CLEAR_FEATURE(ENDPOINT_HALT) on EP 0x81 clears stale responses, and on EP 0x83 wakes a pending stream read!
        Assert.NotNull(await u3v.TransferAsync(0x01, 24, BuildU3vWriteMem(12, 0x2004, 1), CancellationToken.None));
        Assert.NotNull(await u3v.TransferAsync(0x01, 24, BuildU3vWriteMem(13, (ulong)U3vFeatures.Acquisition, 1), CancellationToken.None));
        // Leave acks 12 & 13 unread, then CLEAR_FEATURE(ENDPOINT_HALT) on EP 0x81 (bmRequestType=0x02, bRequest=1, wValue=0, wIndex=0x81)
        Assert.NotNull(u3v.Control(new UsbSetup(0x02, 1, 0, 0x81, 0), []));

        // Next READ_MEM (reqId=100) must return reqId=100, proving stale acks 12 & 13 were flushed.
        Assert.NotNull(await u3v.TransferAsync(0x01, 24, BuildU3vReadMem(100, 0x0000, 4), CancellationToken.None));
        var readAck2 = await u3v.TransferAsync(0x81, 64, [], CancellationToken.None);
        Assert.NotNull(readAck2);
        Assert.Equal((ushort)100, BinaryPrimitives.ReadUInt16LittleEndian(readAck2!.Value.Span[10..12]));

        // Pending EP 0x83 read must wake immediately on CLEAR_FEATURE(ENDPOINT_HALT, 0x83).
        var pendingStream = u3v.TransferAsync(0x83, 4096, [], CancellationToken.None).AsTask();
        await Task.Delay(30);
        Assert.False(pendingStream.IsCompleted);
        Assert.NotNull(u3v.Control(new UsbSetup(0x02, 1, 0, 0x83, 0), []));
        var clearedRead = await pendingStream.WaitAsync(TimeSpan.FromSeconds(1));
        Assert.NotNull(clearedRead);
        Assert.True(clearedRead!.Value.IsEmpty);

        // Verify SET_ADDRESS resets streaming state as well.
        Assert.True(stream.Streaming);
        Assert.NotNull(u3v.Control(new UsbSetup(0x00, 5, 2, 0, 0), []));
        Assert.False(stream.Streaming);
    }

    [Fact]
    public async Task SerialDevice_EventDrivenWakeup_NonHangingSendWhenDtrLow_AndCdcCoalescing()
    {
        var cdc = new CdcChannel("up", 1);
        var serial = new SerialDevice([cdc]);

        // 1. DTR is low (Connected == false): SendAsync MUST return immediately without spinning/hanging!
        var sw = Stopwatch.StartNew();
        var disconnectedSend = await serial.TransferAsync(0x02, 64, new byte[64], CancellationToken.None)
            .AsTask().WaitAsync(TimeSpan.FromMilliseconds(500));
        sw.Stop();
        Assert.NotNull(disconnectedSend);
        Assert.True(sw.ElapsedMilliseconds < 250, $"SendAsync with DTR=0 took {sw.ElapsedMilliseconds}ms");

        // 2. Assert DTR=1 via CDC SET_CONTROL_LINE_STATE (0x22, value=1)
        Assert.NotNull(serial.Control(new UsbSetup(0x21, 0x22, 1, 0, 0), []));
        Assert.True(cdc.Connected);

        // 3. Coalesce multiple small TX chunks into a single 1 ms Renode WriteRequest step (up to 1024 B)
        for (int i = 0; i < 10; i++)
        {
            var chunk = Enumerable.Repeat((byte)(0x40 + i), 100).ToArray();
            var res = await serial.TransferAsync(0x02, chunk.Length, chunk, CancellationToken.None);
            Assert.NotNull(res);
        }

        byte[] wireReq;
        using (var ms = new MemoryStream())
        using (var bw = new BinaryWriter(ms))
        {
            cdc.WriteRequest(bw);
            wireReq = ms.ToArray();
        }
        // Header: bool connected (1) + bool changed (1) + bool canReceive (1) + ushort sentLength (2) + 1000B payload
        Assert.Equal(5 + 1000, wireReq.Length);
        Assert.Equal((ushort)1000, BinaryPrimitives.ReadUInt16LittleEndian(wireReq.AsSpan(3, 2)));
        Assert.Equal((byte)0x40, wireReq[5]);
        Assert.Equal((byte)0x49, wireReq[5 + 999]);

        // 4. ReceiveAsync waits event-driven and wakes promptly when ReadReply delivers RX bytes + drains partial TX across chunk boundary!
        var rxTask = serial.TransferAsync(0x82, 512, [], CancellationToken.None).AsTask();
        await Task.Delay(30);
        Assert.False(rxTask.IsCompleted);

        var rxData = Encoding.ASCII.GetBytes("HELLO_RENODE_CDC");
        using (var repMs = new MemoryStream())
        using (var repW = new BinaryWriter(repMs))
        {
            repW.Write((ushort)250);             // consumed 2.5 chunks -> crosses chunk boundaries cleanly
            repW.Write((ushort)rxData.Length);
            repW.Write(5_000_000L);              // deltaNs
            repW.Write(rxData);
            repMs.Position = 0;
            var repR = new WireInput(repMs);
            repR.BeginFixed((int)repMs.Length);
            cdc.ReadReply(repR, 0);
            repR.Finish();
        }

        var received = await rxTask.WaitAsync(TimeSpan.FromSeconds(1));
        Assert.NotNull(received);
        Assert.Equal(rxData, received!.Value.ToArray());

        // Verify next WriteRequest carries remaining 750 coalesced bytes starting at middle of chunk #2 (0x42)
        using (var ms2 = new MemoryStream())
        using (var bw2 = new BinaryWriter(ms2))
        {
            cdc.WriteRequest(bw2);
            var wire2 = ms2.ToArray();
            Assert.Equal((ushort)750, BinaryPrimitives.ReadUInt16LittleEndian(wire2.AsSpan(3, 2)));
            Assert.Equal((byte)0x42, wire2[5]);
            Assert.Equal((byte)0x49, wire2[5 + 749]);
        }

        // 5. Pending ReceiveAsync wakes immediately on SetDtr(false) (line state 0)
        var rxTask2 = serial.TransferAsync(0x82, 512, [], CancellationToken.None).AsTask();
        await Task.Delay(30);
        Assert.False(rxTask2.IsCompleted);
        Assert.NotNull(serial.Control(new UsbSetup(0x21, 0x22, 0, 0, 0), []));
        var dtrDropped = await rxTask2.WaitAsync(TimeSpan.FromSeconds(1));
        Assert.NotNull(dtrDropped);
        Assert.True(dtrDropped!.Value.IsEmpty);
    }

    [Fact]
    public void CameraPixels_OddWidthBayerRG8AndYuy2_AndInvalidMjpeg_DoNotThrow()
    {
        const int w = 5;
        const int h = 3;
        var bgra = new byte[w * h * 4];
        for (int i = 0; i < w * h; i++)
        {
            bgra[i * 4 + 0] = (byte)(i + 1);   // B
            bgra[i * 4 + 1] = (byte)(i + 50);  // G
            bgra[i * 4 + 2] = (byte)(i + 100); // R
            bgra[i * 4 + 3] = 255;             // A
        }

        var frame = new IndustrialFrame(w, h, 1000, bgra);

        // Odd width BayerRG8 must not throw IndexOutOfRangeException
        var bayer = CameraPixels.Convert(frame, CameraFormat.BayerRG8);
        Assert.Equal(w * h, bayer.Length);
        // Row 0 (even): R, G, R, G, R -> last column x=4 is R of pixel 4
        Assert.Equal(bgra[0 * 4 + 2], bayer[0]);
        Assert.Equal(bgra[1 * 4 + 1], bayer[1]);
        Assert.Equal(bgra[4 * 4 + 2], bayer[4]);
        // Row 1 (odd): G, B, G, B, G -> last column x=4 (pixel 9) is G of pixel 9
        Assert.Equal(bgra[5 * 4 + 1], bayer[5]);
        Assert.Equal(bgra[6 * 4 + 0], bayer[6]);
        Assert.Equal(bgra[9 * 4 + 1], bayer[9]);

        // Odd pixel count YUY2 must not throw
        var yuy2 = CameraPixels.Convert(frame, CameraFormat.Yuy2);
        Assert.Equal(w * h * 2, yuy2.Length);

        // Invalid / zero-dimension MJPEG returns empty array instead of NullReferenceException
        var emptyMjpeg = CameraPixels.Convert(new IndustrialFrame(0, 0, 0, []), CameraFormat.Mjpeg);
        Assert.Empty(emptyMjpeg);
    }

    [Fact]
    public async Task IndustrialCameraBridge_ShortCircuitsIdleMjpeg_PreservesNegotiatedSize_AndPassesThroughUvcMjpeg()
    {
        int decodeCalls = 0;
        var stream = new CameraStream { Settings = new IndustrialCameraSettings(128, 96, 60, 2000, 0) };
        var bridge = new IndustrialCameraBridge(stream, customMjpegDecoder: (_, _, _, _) =>
        {
            decodeCalls++;
            return true;
        });

        byte[] fakeJpeg = [0xFF, 0xD8, 0xFF, 0xE0, 0x11, 0x22, 0x33, 0xFF, 0xD9];
        var pkt128 = SmicFrameParser.Encode(SmicCodec.Mjpeg, 128, 96, 1000UL, 1, fakeJpeg);

        // 1. Not streaming & no FrameDecoded subscriber -> MUST skip CPU MJPEG decode!
        Assert.True(bridge.IngestFrame(pkt128, out _, out var err1), err1);
        Assert.Equal(0, decodeCalls);
        Assert.Equal(1, bridge.GetStats().TotalFrames);
        Assert.Equal(fakeJpeg, bridge.GetLatestMjpegCopy(out _));

        // 2. Streaming enabled at 128x96, mismatched 64x64 frame arrives -> MUST NOT mutate stream.Settings mid-stream!
        stream.SetStreaming(true);
        var pkt64 = SmicFrameParser.Encode(SmicCodec.Mjpeg, 64, 64, 2000UL, 2, fakeJpeg);
        Assert.True(bridge.IngestFrame(pkt64, out _, out var err2), err2);
        Assert.Equal(128, stream.Settings.Width);
        Assert.Equal(96, stream.Settings.Height);
        Assert.Equal(0, decodeCalls);

        // 3. UVC MJPEG passthrough mode -> skips both Skia decode AND Skia re-encode, delivering raw JPEG verbatim!
        stream.SetPreferRawMjpeg(true);
        var uvc = new UvcDevice(stream);
        var readTask = uvc.TransferAsync(0x81, 16 * 1024, [], CancellationToken.None).AsTask();
        Assert.True(bridge.IngestFrame(pkt128, out _, out var err3), err3);
        Assert.Equal(0, decodeCalls);

        var usbPacket = await readTask.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.NotNull(usbPacket);
        // UVC bulk packet has 6-byte header followed by verbatim raw MJPEG payload
        Assert.Equal(6 + fakeJpeg.Length, usbPacket!.Value.Length);
        Assert.Equal(fakeJpeg, usbPacket.Value.Span[6..].ToArray());
    }

    [Fact]
    public async Task SensorsBridgeCoordinator_ReportsDiscoveredNodes_SkipsLoopbackFallbackOnRouteFailure_AndOrdersCdcStartStop()
    {
        var openClients = new List<TcpClient>();
        int mountAttempts = 0;

        // 1. Failed WSL2 route detection must surface error and NEVER run reverse attach against 127.0.0.1!
        var failingRouteHooks = new SensorsBridgeTestHooks(
            ForceAutoMountSupported: true,
            ForceWslSupported: true,
            UseEphemeralMid360: true,
            DetectRouteAsync: (_, _) => Task.FromException<SensorRoute>(new InvalidOperationException("wsl ip route failed")),
            StartWslKeepalive: distro => new StubWslKeepaliveHandle(distro),
            RunMountCommandAsync: (_, _, _, _) =>
            {
                mountAttempts++;
                return Task.FromResult((0, "{\"ok\":true}", string.Empty));
            });

        var options = new EngineCliOptions
        {
            Port = 0,
            ConfigDir = Path.Combine(_tempRoot, "cfg-fail"),
            LogDir = Path.Combine(_tempRoot, "logs-fail"),
            LoopbackOnly = false
        };

        await using (var failCoord = new SensorsBridgeCoordinator(options, _assets, (_, _) => { }, (_, _) => { }, null, failingRouteHooks))
        {
            await failCoord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Enabled: true,
                CameraMode: "hikvision-u3v",
                UsbipPort: 0,
                SelectedWslDistro: "Ubuntu"), "wheel_leg", "rf1", messenger: null);

            Assert.Equal(0, mountAttempts);
            var st = failCoord.GetStatus();
            Assert.False(string.IsNullOrWhiteSpace(st.LastError));
            Assert.Contains("route detection failed", st.LastError, StringComparison.OrdinalIgnoreCase);
        }

        // 2. Discovered real device nodes (/dev/bus/usb/001/002 and /dev/ttyACM3) are parsed & reported in GetStatus(),
        //    and rapid Start -> Stop CDC attach never leaves dead channels exported!
        var warnLogs = new System.Collections.Concurrent.ConcurrentBag<string>();
        var nodeHooks = new SensorsBridgeTestHooks(
            ForceAutoMountSupported: true,
            ForceWslSupported: true,
            UseEphemeralMid360: true,
            DetectRouteAsync: (_, _) => Task.FromResult(SensorRoute.Local),
            StartWslKeepalive: distro => new StubWslKeepaliveHandle(distro),
            RunMountCommandAsync: async (spec, server, _, ct) =>
            {
                var busIdx = spec.Arguments.ToList().IndexOf("--bus");
                var bus = busIdx >= 0 ? spec.Arguments[busIdx + 1] : SensorRoute.CameraBus;
                var client = new TcpClient(AddressFamily.InterNetwork);
                await client.ConnectAsync(IPAddress.Loopback, server.Port, ct);
                var s = client.GetStream();
                var req = new byte[40];
                BinaryPrimitives.WriteUInt16BigEndian(req.AsSpan(0, 2), 0x0111);
                BinaryPrimitives.WriteUInt16BigEndian(req.AsSpan(2, 2), 0x8003);
                Encoding.ASCII.GetBytes(bus, req.AsSpan(8, 32));
                await s.WriteAsync(req, ct);
                await s.ReadExactlyAsync(new byte[8], ct);
                await s.ReadExactlyAsync(new byte[312], ct);
                openClients.Add(client);

                if (bus == SensorRoute.CameraBus)
                {
                    return (0, "{\"ok\":true,\"attached\":[{\"rhport\":0,\"nodes\":[\"/dev/bus/usb/001/002\"],\"symlinks\":[]}]}", string.Empty);
                }
                return (0, "{\"ok\":true,\"attached\":[{\"rhport\":1,\"nodes\":[\"/dev/ttyACM3\"],\"symlinks\":[],\"dialoutWarning\":true,\"dialoutHint\":\"sudo usermod -aG dialout $USER\"}]}", string.Empty);
            },
            RunDetachCommandAsync: (_, _, _) => Task.FromResult((0, "{\"ok\":true}", string.Empty)));

        try
        {
            await using var coord = new SensorsBridgeCoordinator(
                options with { ConfigDir = Path.Combine(_tempRoot, "cfg-nodes"), LogDir = Path.Combine(_tempRoot, "logs-nodes") },
                _assets,
                (_, _) => { },
                (_, msg) => warnLogs.Add(msg),
                null,
                nodeHooks);

            var cdc = new CdcChannel("up", 1);
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Enabled: true,
                CameraMode: "hikvision-u3v",
                UsbipPort: 0,
                SelectedWslDistro: "Ubuntu",
                CdcSerialEnabled: true), "wheel_leg", "n1", messenger: null);
            await coord.AttachCdcSerialAsync([cdc]);

            // Real USB/IP mode must NOT force CameraStream.Streaming=true before U3V AcquisitionStart!
            Assert.False(coord.CameraStream.Streaming);

            var status = coord.GetStatus();
            Assert.Equal(["/dev/bus/usb/001/002"], status.CameraNodes);
            var serNode = Assert.Single(status.SerialNodes!);
            Assert.Equal("/dev/ttyACM3", serNode.DevicePath);
            Assert.Contains(warnLogs, m => m.Contains("usermod -aG dialout", StringComparison.Ordinal));

            // Rapid Start then Stop concurrently -> final state MUST be detached (no stale channels!).
            var staleCdc = new CdcChannel("down", 1);
            var startTask = coord.AttachCdcSerialAsync([staleCdc]);
            var stopTask = coord.AttachCdcSerialAsync([]);
            await Task.WhenAll(startTask, stopTask);

            Assert.False(coord.ActiveUsbIpServer?.SerialAttached == true);
        }
        finally
        {
            foreach (var c in openClients) c.Dispose();
        }
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempRoot))
                Directory.Delete(_tempRoot, recursive: true);
        }
        catch { }
    }

    private sealed class StubWslKeepaliveHandle(string distro) : IWslKeepaliveHandle
    {
        public string Distro { get; } = distro;
        public bool HasExited { get; private set; }
        public event Action? Exited { add { } remove { } }
        public void Dispose() => HasExited = true;
    }
}
