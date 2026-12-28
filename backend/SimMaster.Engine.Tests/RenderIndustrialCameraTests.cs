using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Nodes;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using SimMaster.Sensors;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class RenderIndustrialCameraTests : IDisposable
{
    private readonly string _tempRoot;

    public RenderIndustrialCameraTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"rt-indcam-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    private static JsonNode EncodePose(JsonElement pose, ulong timestamp, out double fov)
    {
        using var packet = new JsonPacket();
        Assert.True(RenderIndustrialCameraProtocol.TryWritePose(pose, timestamp, packet, out fov));
        var bytes = packet.Bytes.Span;
        Assert.Equal(bytes.Length - 4, BinaryPrimitives.ReadInt32LittleEndian(bytes));
        var body = JsonNode.Parse(bytes[4..])!;
        Assert.Equal("industrial.pose", body["method"]!.GetValue<string>());
        return body["params"]!;
    }

    [Fact]
    public void Protocol_ConvertsMujocoZUpPoseToRenderYUpOrthonormalBasis()
    {
        // Looking along +X_mj with +Z_mj up -> in render Y-up: forward=(1,0,0), up=(0,1,0), right=(0,0,1)
        using var doc = JsonDocument.Parse("""
        {
          "position": { "x": 1.0, "y": 2.0, "z": 0.5 },
          "target":   { "x": 5.0, "y": 2.0, "z": 0.5 },
          "up":       { "x": 0.0, "y": 0.0, "z": 1.0 },
          "fovDeg": 52.5
        }
        """);

        var pose = EncodePose(doc.RootElement, 987_654_321UL, out var fov);
        Assert.Equal(52.5, fov, 4);
        Assert.Equal("987654321", pose["timestampNs"]!.GetValue<string>());
        var again = EncodePose(doc.RootElement, ulong.MaxValue, out _);
        Assert.Equal("18446744073709551615", again["timestampNs"]!.GetValue<string>());

        var eye = ReadArr3(pose["eye"]!);
        var fwd = ReadArr3(pose["forward"]!);
        var right = ReadArr3(pose["right"]!);
        var up = ReadArr3(pose["up"]!);

        AssertVec3Near((1.0, 0.5, -2.0), eye);
        AssertVec3Near((1.0, 0.0, 0.0), fwd);
        AssertVec3Near((0.0, 0.0, 1.0), right);
        AssertVec3Near((0.0, 1.0, 0.0), up);
        Assert.Equal(52.5, pose["fovDeg"]!.GetValue<double>(), 4);

        // Looking along -Y_mj (+Z_render, yaw=0 in render) -> right must be (-1,0,0) matching transforms.cpp:cameraPose
        using var docYaw0 = JsonDocument.Parse("""
        {
          "position": { "x": 0.0, "y": 0.0, "z": 1.0 },
          "target":   { "x": 0.0, "y": -4.0, "z": 1.0 },
          "up":       { "x": 0.0, "y": 0.0, "z": 1.0 },
          "fovDeg": 56.0
        }
        """);
        var pose0 = EncodePose(docYaw0.RootElement, 100UL, out _);
        AssertVec3Near((0.0, 0.0, 1.0), ReadArr3(pose0["forward"]!));
        AssertVec3Near((-1.0, 0.0, 0.0), ReadArr3(pose0["right"]!));
        AssertVec3Near((0.0, 1.0, 0.0), ReadArr3(pose0["up"]!));

        // Reversed video orientation (180° roll: up = (0,0,-1)_mj) must negate both right and up
        using var docRev = JsonDocument.Parse("""
        {
          "position": { "x": 0.0, "y": 0.0, "z": 1.0 },
          "target":   { "x": 0.0, "y": -4.0, "z": 1.0 },
          "up":       { "x": 0.0, "y": 0.0, "z": -1.0 },
          "fovDeg": 56.0
        }
        """);
        var poseRev = EncodePose(docRev.RootElement, 200UL, out _);
        AssertVec3Near((0.0, 0.0, 1.0), ReadArr3(poseRev["forward"]!));
        AssertVec3Near((1.0, 0.0, 0.0), ReadArr3(poseRev["right"]!));
        AssertVec3Near((0.0, -1.0, 0.0), ReadArr3(poseRev["up"]!));
    }

    [Fact]
    public void Protocol_ExtractsLocalRobotOwnerIdAndBuildsConfigureJson()
    {
        using var doc = JsonDocument.Parse("""
        [
          { "robotId": 103, "team": "blue", "isLocalPlayer": false },
          { "robotId": 3, "team": "red", "isLocalPlayer": true }
        ]
        """);
        var writer = new RenderFrameWriter(EngineAssetLocator.DiscoverAssets(Path.Combine(TestPaths.FindRepoRoot(), "assets")));
        string Owner(JsonElement robots)
        {
            using var packet = new JsonPacket();
            writer.Prepare(JsonSerializer.SerializeToElement(new { robots }), packet);
            writer.Commit();
            return Assert.IsType<string>(writer.LocalRobotOwnerId);
        }

        var owner = Owner(doc.RootElement);
        Assert.Equal("r3", owner);

        using var docBlue = JsonDocument.Parse("""
        [
          { "robotId": 107, "team": "blue", "isLocalPlayer": true }
        ]
        """);
        var blueOwner = Owner(docBlue.RootElement);
        Assert.Equal("b107", blueOwner);

        var cfg = RenderIndustrialCameraProtocol.BuildConfigureJson(
            new IndustrialCameraSettings(1440, 1080, 120, 2000, 6.5),
            autoExposure: false,
            fovDeg: 54.0,
            owner: blueOwner,
            arenaId: "rmuc2027_7v7");
        Assert.True(cfg["enabled"]!.GetValue<bool>());
        Assert.Equal(1440, cfg["width"]!.GetValue<int>());
        Assert.Equal(1080, cfg["height"]!.GetValue<int>());
        Assert.Equal(120, cfg["fps"]!.GetValue<int>());
        Assert.Equal(2000.0, cfg["exposureUs"]!.GetValue<double>(), 3);
        Assert.Equal(6.5, cfg["gainDb"]!.GetValue<double>(), 3);
        Assert.False(cfg["autoExposure"]!.GetValue<bool>());
        Assert.Equal(54.0, cfg["fovDeg"]!.GetValue<double>(), 3);
        Assert.Equal("b107", cfg["owner"]!.GetValue<string>());
        Assert.Equal("rmuc2027_7v7", cfg["arenaId"]!.GetValue<string>());
    }

    [Fact]
    public async Task Reader_FullRes1440x1080ShmToU3vBayerRg8AndUvcMjpeg_ZeroCopyEndToEnd()
    {
        const int w = 1440;
        const int h = 1080;
        var shmName = $"simmaster_cam_test_{Environment.ProcessId}_{Guid.NewGuid():N}"[..36];

        using var writer = new SharedFramebufferWriter();
        Assert.True(writer.Create(shmName, w, h));

        var stream = new CameraStream { Settings = new IndustrialCameraSettings(w, h, 120, 2000, 0) };
        stream.SetStreaming(true);
        var bridge = new IndustrialCameraBridge(stream);
        using var reader = new RenderIndustrialCameraReader(bridge);

        Assert.True(reader.Attach(shmName, w, h, writer.SlotBytes, targetFps: 120, startBackgroundPump: false));
        Assert.True(reader.IsAttached);
        Assert.Equal(shmName, reader.AttachedShmName);

        // Paint distinct BGRA8 pattern: pixel (0,0) = (B=10, G=20, R=210, A=255), pixel (1,0) = (B=30, G=180, R=40, A=255),
        // pixel (0,1) = (B=50, G=160, R=60, A=255), pixel (1,1) = (B=230, G=70, R=80, A=255)
        var bgra = new byte[w * h * 4];
        for (int i = 0; i < bgra.Length; i += 4)
        {
            bgra[i] = 15;
            bgra[i + 1] = 25;
            bgra[i + 2] = 35;
            bgra[i + 3] = 255;
        }
        // (0,0)
        bgra[0] = 10; bgra[1] = 20; bgra[2] = 210; bgra[3] = 255;
        // (1,0)
        bgra[4] = 30; bgra[5] = 180; bgra[6] = 40; bgra[7] = 255;
        // (0,1)
        int r1 = w * 4;
        bgra[r1] = 50; bgra[r1 + 1] = 160; bgra[r1 + 2] = 60; bgra[r1 + 3] = 255;
        // (1,1)
        bgra[r1 + 4] = 230; bgra[r1 + 5] = 70; bgra[r1 + 6] = 80; bgra[r1 + 7] = 255;

        const long expectedTsNs = 42_000_000_000L;
        writer.PublishFrame(bgra, expectedTsNs);

        // Single deterministic poll reads SHM -> bridge -> CameraStream with zero JPEG overhead
        Assert.True(reader.PollOnce());
        Assert.False(reader.PollOnce()); // Same frameSeq -> not re-emitted
        Assert.Equal(1, reader.PublishedFrames);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(2));
        var frame = await stream.ReadAsync(cts.Token);
        try
        {
            Assert.Equal(w, frame.Width);
            Assert.Equal(h, frame.Height);
            Assert.Equal(expectedTsNs, frame.TimestampNs);
            Assert.Null(frame.EncodedMjpeg); // Pure zero-copy BGRA!

            // Verify Hikrobot U3V BayerRG8 conversion matches exact 2x2 RGGB Bayer mosaic
            var bayer = CameraPixels.Convert(frame, CameraFormat.BayerRG8);
            Assert.Equal(w * h, bayer.Length);
            Assert.Equal(210, bayer[0]);     // (0,0) R
            Assert.Equal(180, bayer[1]);     // (1,0) G
            Assert.Equal(160, bayer[w]);     // (0,1) G
            Assert.Equal(230, bayer[w + 1]); // (1,1) B

            // Verify Standard UVC MJPEG encoding works from the same BGRA frame
            var mjpeg = CameraPixels.Convert(frame, CameraFormat.Mjpeg);
            Assert.True(mjpeg.Length > 1000);
            Assert.Equal(0xFF, mjpeg[0]);
            Assert.Equal(0xD8, mjpeg[1]);
        }
        finally
        {
            stream.Return(frame);
        }

        // Measure zero-copy SHM -> Bridge -> CameraStream -> BayerRG8 throughput at full 1440x1080
        byte[]? bayerScratch = null;
        var sw = Stopwatch.StartNew();
        const int benchFrames = 20;
        for (int i = 0; i < benchFrames; i++)
        {
            writer.PublishFrame(bgra, expectedTsNs + (i + 1) * 8_000_000L);
            Assert.True(reader.PollOnce());
            var f = await stream.ReadAsync(cts.Token);
            try
            {
                int len = CameraPixels.ConvertInto(f, CameraFormat.BayerRG8, ref bayerScratch);
                Assert.Equal(w * h, len);
            }
            finally
            {
                stream.Return(f);
            }
        }
        sw.Stop();
        double avgMs = sw.Elapsed.TotalMilliseconds / benchFrames;
        // Zero-copy 1440x1080 SHM -> Bridge -> CameraStream -> SIMD BayerRG8 should easily run < 25ms/frame even on slow CI
        Assert.True(avgMs < 25.0, $"Expected fast 1440x1080 SHM->BayerRG8 pipeline, got {avgMs:F2} ms/frame");

        var stats = bridge.GetStats();
        Assert.Equal(benchFrames + 1, stats.TotalFrames);
        Assert.Equal(benchFrames + 1, stats.DecodedFrames);
        Assert.Equal(0, stats.DroppedFrames);
        Assert.Equal(w, stats.LastWidth);
        Assert.Equal(h, stats.LastHeight);
        Assert.True(stats.MeasuredFps > 0);
    }

    [Fact]
    public async Task RenderProcessManager_WiresIndustrialConfigurePoseAndShmPumpOverLoopbackRpc()
    {
        const int w = 160;
        const int h = 120;
        var shmName = $"simmaster_cam_rpc_{Environment.ProcessId}_{Guid.NewGuid():N}"[..36];

        using var shmWriter = new SharedFramebufferWriter();
        Assert.True(shmWriter.Create(shmName, w, h));

        var receivedMethods = new ConcurrentQueue<(string Method, JsonElement Params)>();
        using var serverListener = new TcpListener(IPAddress.Loopback, 0);
        serverListener.Start(1);
        var port = ((IPEndPoint)serverListener.LocalEndpoint).Port;

        using var serverCts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var serverTask = Task.Run(async () =>
        {
            using var srvClient = await serverListener.AcceptTcpClientAsync(serverCts.Token);
            using var srvStream = srvClient.GetStream();
            while (!serverCts.IsCancellationRequested)
            {
                using var doc = await JsonRpcFraming.ReadMessageAsync(srvStream, serverCts.Token);
                if (doc is null) break;
                var root = doc.RootElement;
                var method = root.TryGetProperty("method", out var mEl) ? mEl.GetString() ?? "" : "";
                var prm = root.TryGetProperty("params", out var pEl) ? pEl.Clone() : default;
                receivedMethods.Enqueue((method, prm));

                if (root.TryGetProperty("id", out var idEl) && idEl.TryGetInt64(out var id))
                {
                    JsonObject resultObj;
                    if (method == "industrial.configure")
                    {
                        bool en = prm.TryGetProperty("enabled", out var enEl) && enEl.ValueKind == JsonValueKind.True;
                        resultObj = en
                            ? new JsonObject
                            {
                                ["enabled"] = true,
                                ["sharedMemory"] = new JsonObject
                                {
                                    ["seq"] = 1,
                                    ["name"] = shmName,
                                    ["width"] = w,
                                    ["height"] = h,
                                    ["stride"] = w * 4,
                                    ["format"] = "BGRA8",
                                    ["slotBytes"] = shmWriter.SlotBytes
                                }
                            }
                            : new JsonObject { ["enabled"] = false };
                    }
                    else
                    {
                        resultObj = new JsonObject { ["ok"] = true };
                    }

                    var reply = new JsonObject
                    {
                        ["jsonrpc"] = "2.0",
                        ["id"] = id,
                        ["result"] = resultObj
                    };
                    await JsonRpcFraming.WriteMessageAsync(srvStream, reply.ToJsonString(), serverCts.Token);
                }
                else if (method == "industrial.pose")
                {
                    // Simulate render.exe publishing a freshly rendered BGRA8 frame into simmaster_cam_* SHM
                    var frameBytes = new byte[w * h * 4];
                    for (int i = 0; i < frameBytes.Length; i += 4)
                    {
                        frameBytes[i] = 12;      // B
                        frameBytes[i + 1] = 34;  // G
                        frameBytes[i + 2] = 244; // R (bright red armor LED)
                        frameBytes[i + 3] = 255;
                    }
                    long ts = prm.TryGetProperty("timestampNs", out var tsEl) && long.TryParse(tsEl.GetString(), out var parsedTs)
                        ? parsedTs
                        : 123456L;
                    shmWriter.PublishFrame(frameBytes, ts);
                }
            }
        });

        var repoRoot = TestPaths.FindRepoRoot();
        var paths = UserDataPaths.Resolve(
            cliConfigDir: Path.Combine(_tempRoot, "cfg"),
            cliLogDir: Path.Combine(_tempRoot, "logs"));
        var assets = EngineAssetLocator.DiscoverAssets(Path.Combine(repoRoot, "assets"));
        using var logger = new RollingLogger(paths.LogsDir, LogLevel.Info, componentName: "TestRender", filePrefix: "TestRender");
        var renderLogs = new RollingLogBuffer(200);

        await using var manager = new RenderProcessManager(paths, assets, logger, renderLogs, loopbackOnly: true);
        using var tcpClient = new TcpClient();
        await tcpClient.ConnectAsync(IPAddress.Loopback, port);
        var clientStream = tcpClient.GetStream();
        manager.AttachMockRpcSessionForTest(clientStream, "rmuc2027_7v7");

        var camStream = new CameraStream { Settings = new IndustrialCameraSettings(w, h, 60, 2000, 0) };
        camStream.SetStreaming(true);
        var camBridge = new IndustrialCameraBridge(camStream);
        bool cameraEnabled = true;
        bool nativeActive = false;

        manager.AttachIndustrialCamera(camBridge, camStream, () => cameraEnabled, active => nativeActive = active);
        await manager.SyncIndustrialCameraNowForTestAsync(serverCts.Token);

        Assert.True(manager.IsIndustrialCameraConfigured);
        Assert.Equal(shmName, manager.IndustrialCameraShmName);
        Assert.True(nativeActive);

        // Queue a live RenderFrameState containing robots + industrialCamera pose
        using var frameDoc = JsonDocument.Parse("""
        {
          "arenaId": "rmuc2027_7v7",
          "cameraMode": 1,
          "mainCamera": {
            "position": { "x": 0, "y": 0, "z": 1 },
            "target":   { "x": 4, "y": 0, "z": 1 },
            "up":       { "x": 0, "y": 0, "z": 1 },
            "fovDeg": 68
          },
          "industrialCamera": {
            "position": { "x": 0.2, "y": 0.0, "z": 0.55 },
            "target":   { "x": 4.2, "y": 0.0, "z": 0.55 },
            "up":       { "x": 0.0, "y": 0.0, "z": 1.0 },
            "fovDeg": 56.0
          },
          "robots": [
            {
              "robotId": 3,
              "team": "red",
              "profileId": "wheel_leg",
              "isLocalPlayer": true,
              "isAlive": true,
              "hp": 200,
              "maxHp": 200,
              "position": { "x": 0, "y": 0, "z": 0.2 },
              "orientation": { "x": 0, "y": 0, "z": 0, "w": 1 }
            }
          ]
        }
        """);
        manager.QueueFrameState(frameDoc.RootElement);

        // Wait for the background RenderIndustrialCameraReader thread to read the SHM frame into CameraStream!
        using var readCts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var delivered = await camStream.ReadAsync(readCts.Token);
        try
        {
            Assert.Equal(w, delivered.Width);
            Assert.Equal(h, delivered.Height);
            Assert.Equal(12, delivered.Bgra[0]);  // B
            Assert.Equal(34, delivered.Bgra[1]);  // G
            Assert.Equal(244, delivered.Bgra[2]); // R
        }
        finally
        {
            camStream.Return(delivered);
        }

        // Disable camera -> detaches SHM reader and sends industrial.configure(enabled: false)
        cameraEnabled = false;
        camStream.SetStreaming(false);
        await manager.SyncIndustrialCameraNowForTestAsync(serverCts.Token);
        Assert.False(manager.IsIndustrialCameraConfigured);
        Assert.False(nativeActive);

        var methods = receivedMethods.ToArray();
        Assert.Contains(methods, m => m.Method == "industrial.configure" && m.Params.GetProperty("enabled").GetBoolean());
        Assert.Contains(methods, m => m.Method == "industrial.pose");
        Assert.Contains(methods, m => m.Method == "industrial.configure" && !m.Params.GetProperty("enabled").GetBoolean());

        serverCts.Cancel();
        try { await serverTask; } catch { }
    }

    private static (double X, double Y, double Z) ReadArr3(JsonNode node)
    {
        var arr = node.AsArray();
        return (arr[0]!.GetValue<double>(), arr[1]!.GetValue<double>(), arr[2]!.GetValue<double>());
    }

    private static void AssertVec3Near((double X, double Y, double Z) expected, (double X, double Y, double Z) actual)
    {
        Assert.Equal(expected.X, actual.X, 5);
        Assert.Equal(expected.Y, actual.Y, 5);
        Assert.Equal(expected.Z, actual.Z, 5);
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
}
