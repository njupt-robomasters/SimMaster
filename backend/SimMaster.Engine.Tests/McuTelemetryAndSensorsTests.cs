using System.Buffers.Binary;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Numerics;
using System.Text;
using System.Text.Json;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Engine.Services;
using SimMaster.Mcu;
using SimMaster.Sensors;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class McuTelemetryAndSensorsTests : IDisposable
{
    private readonly string _tempRoot;

    public McuTelemetryAndSensorsTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"telem-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Fact]
    public async Task McuStartHil_EmitsStartingPhaseWithZeroedMetrics_AndGdbSwitchControlsOpenOcd()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            RenodeDir = Path.Combine(_tempRoot, "no-renode"),
            QemuDir = Path.Combine(_tempRoot, "no-qemu"),
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var ws = new ClientWebSocket();
        await ws.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(ws, "h1", "engine.hello", new EngineHelloPayload(1, "0.13.0", "t-ctrl", "electron", "Telemetry Test"));
        var welcome = (await ReceiveTypeAsync(ws, "engine.welcome", e => e.Id == "h1"))
            .Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;

        // All 3 algorithm peripherals default to OFF for new users (USB serial, industrial camera, MID-360 LiDAR).
        Assert.False(welcome.Sensors.CdcSerialEnabled);
        Assert.False(welcome.Sensors.Enabled);
        Assert.False(welcome.Sensors.Mid360UdpEnabled);
        Assert.All(welcome.McuBoards, b => Assert.False(b.GdbEnabled));

        // mcu.setGdb live switch works cleanly and updates both mcu.telemetry and mcu.hilStatus.
        await SendEnvelopeAsync(ws, "gdb-on", "mcu.setGdb", new { enabled = true, boardId = "up", gdbPort = 3345 });
        var gdbOnTel = (await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "gdb-on"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        Assert.True(gdbOnTel.Boards.First(b => b.BoardId == "up").GdbEnabled);
        Assert.Equal(3345, gdbOnTel.Boards.First(b => b.BoardId == "up").GdbPort);

        var gdbOnStatus = (await ReceiveTypeAsync(ws, "mcu.hilStatus", e =>
            e.Payload.TryGetProperty("gdbEnabled", out var ge) && ge.GetBoolean()))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.True(gdbOnStatus.GdbEnabled);
        Assert.Equal("up", gdbOnStatus.GdbBoardId);
        Assert.Equal(3345, gdbOnStatus.GdbPort);
        Assert.Equal("idle", gdbOnStatus.Phase);
        Assert.Equal(0.0, gdbOnStatus.Rtf);
        Assert.Equal(0.0, gdbOnStatus.LoadPct);
        Assert.Equal(0.0, gdbOnStatus.SystemCpuPct);

        // mcu.startHil with explicit gdbEnabled=false disarms GDB and immediately emits phase="starting" with zeroed metrics.
        await SendEnvelopeAsync(ws, "start-fail", "mcu.startHil", new McuStartHilPayload(
            ArenaId: "lab_flat",
            ProfileId: "wheel_leg",
            RobotId: 3,
            GdbEnabled: false));

        var startingStatus = (await ReceiveTypeAsync(ws, "mcu.hilStatus", e =>
            e.Payload.TryGetProperty("phase", out var ph) && ph.GetString() == "starting"))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.False(startingStatus.Running);
        Assert.Equal("starting", startingStatus.Phase);
        Assert.Equal(0.0, startingStatus.Rtf);
        Assert.Equal(0.0, startingStatus.LocalRobotTimeScale);
        Assert.Equal(0.0, startingStatus.LoadPct);
        Assert.Equal(0.0, startingStatus.CpuLoadPct);
        Assert.Equal(0.0, startingStatus.SystemCpuPct);
        Assert.Equal(0.0, startingStatus.HostCpuPct);
        Assert.False(startingStatus.GdbEnabled);

        // Final reply for start-fail transitions to phase="error" with zeroed metrics (no Renode in temp dir).
        var errStatus = (await ReceiveTypeAsync(ws, "mcu.hilStatus", e => e.Id == "start-fail"))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.False(errStatus.Running);
        Assert.Equal("error", errStatus.Phase);
        Assert.Equal(0.0, errStatus.Rtf);
        Assert.Equal(0.0, errStatus.LoadPct);
        Assert.False(string.IsNullOrWhiteSpace(errStatus.Error));

        // mcu.stopHil resets phase to "idle" with zeroed metrics.
        await SendEnvelopeAsync(ws, "stop-1", "mcu.stopHil", new McuStopHilPayload("test-stop"));
        var idleStatus = (await ReceiveTypeAsync(ws, "mcu.hilStatus", e => e.Id == "stop-1"))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.False(idleStatus.Running);
        Assert.Equal("idle", idleStatus.Phase);
        Assert.Equal(0.0, idleStatus.Rtf);
        Assert.Equal(0.0, idleStatus.LoadPct);
        Assert.Equal(0.0, idleStatus.SystemCpuPct);

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public async Task SensorsConfigure_UpdatesCameraExposureGainAndResolutionSync_AndCdcToggle()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var ws = new ClientWebSocket();
        await ws.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(ws, "h2", "engine.hello", new EngineHelloPayload(1, "0.13.0", "s-ctrl", "electron", "Sensors Test"));
        _ = await ReceiveTypeAsync(ws, "engine.welcome", e => e.Id == "h2");

        // Enable UVC camera with custom exposure, gain, and standard resolution
        await SendEnvelopeAsync(ws, "cam-1", "sensors.configure", new SensorsConfigurePayload(
            Enabled: true,
            CameraMode: "uvc-mjpeg",
            CameraWidth: 640,
            CameraHeight: 480,
            CameraFps: 60,
            UsbipPort: 0,
            CdcSerialEnabled: false,
            CameraExposureMs: 5.5,
            CameraGainDb: 6.0));

        var st1 = (await ReceiveTypeAsync(ws, "sensors.status", e => e.Id == "cam-1"))
            .Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.True(st1.Enabled);
        Assert.False(st1.CdcSerialEnabled);
        Assert.Equal(640, st1.CameraWidth);
        Assert.Equal(480, st1.CameraHeight);
        Assert.Equal(5.5, st1.CameraExposureMs);
        Assert.Equal(6.0, st1.CameraGainDb);
        Assert.False(string.IsNullOrWhiteSpace(st1.CameraVendorProduct));

        // Resize while running -> SyncUvcDefaultSize runs cleanly without stalling streaming
        await SendEnvelopeAsync(ws, "cam-2", "sensors.configure", new SensorsConfigurePayload(
            Enabled: true,
            CameraWidth: 1280,
            CameraHeight: 720,
            CameraFps: 30));

        var st2 = (await ReceiveTypeAsync(ws, "sensors.status", e => e.Id == "cam-2"))
            .Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.Equal(1280, st2.CameraWidth);
        Assert.Equal(720, st2.CameraHeight);
        Assert.True(server.Session.CameraStream.Streaming);

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public async Task SensorsConfigure_WiresUsbIdentities_LidarNoiseAndLiveRates_AndSerialByteRates()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        using var udpReceiver = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        int udpPort = ((IPEndPoint)udpReceiver.Client.LocalEndPoint!).Port;

        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var ws = new ClientWebSocket();
        await ws.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(ws, "h3", "engine.hello", new EngineHelloPayload(1, "0.13.0", "id-ctrl", "electron", "Parity Sensors Test"));
        var welcome = (await ReceiveTypeAsync(ws, "engine.welcome", e => e.Id == "h3"))
            .Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;

        // Idle lidar rates must be 0 (never hardcoded 200_000 or 200), default noise is 0 mm,
        // and default industrial camera protocol is Hikvision USB3 Vision unless changed by user.
        Assert.Equal(0, welcome.Sensors.LidarPointHz);
        Assert.Equal(0, welcome.Sensors.LidarImuHz);
        Assert.Equal(0.0, welcome.Sensors.LidarNoiseMm);
        Assert.Equal("hikvision-u3v", welcome.Sensors.CameraMode);
        Assert.Equal("Hikrobot", welcome.Sensors.CameraDeviceName);

        // 1. Configure UVC USB identity fields + symlink and verify both DTO echo AND live UvcDevice descriptor!
        await SendEnvelopeAsync(ws, "uvc-id", "sensors.configure", new SensorsConfigurePayload(
            Enabled: true,
            CameraMode: "uvc-mjpeg",
            UsbipPort: 0,
            CameraVendorProduct: "1234:abcd",
            CameraDeviceName: "RM Vision Cam",
            CameraSerialNumber: "UVC-SN-9001",
            CameraSymlink: "/dev/video_rm"));

        var stUvc = (await ReceiveTypeAsync(ws, "sensors.status", e => e.Id == "uvc-id"))
            .Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.Equal("1234:abcd", stUvc.CameraVendorProduct);
        Assert.Equal("RM Vision Cam", stUvc.CameraDeviceName);
        Assert.Equal("RM Vision Cam", stUvc.CameraModelName);
        Assert.Equal("UVC-SN-9001", stUvc.CameraSerialNumber);
        Assert.Equal("/dev/video_rm", stUvc.CameraSymlink);

        var liveUvc = server.Session.Sensors.ActiveUsbIpServer?.ActiveUvcIdentity;
        Assert.NotNull(liveUvc);
        Assert.Equal((ushort)0x1234, liveUvc!.VendorId);
        Assert.Equal((ushort)0xabcd, liveUvc.ProductId);
        Assert.Equal("RM Vision Cam", liveUvc.Product);
        Assert.Equal("UVC-SN-9001", liveUvc.Serial);

        // 2. Switch to Hikvision USB3 Vision identity fields and verify DTO echo AND live U3vDevice descriptor!
        await SendEnvelopeAsync(ws, "u3v-id", "sensors.configure", new SensorsConfigurePayload(
            Enabled: true,
            CameraMode: "hikvision-u3v",
            CameraModelName: "MV-CA016-10UC",
            CameraSerialNumber: "DA9988776",
            CameraCustomName: "SentryFrontCam"));

        var stU3v = (await ReceiveTypeAsync(ws, "sensors.status", e => e.Id == "u3v-id"))
            .Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.Equal("2bdf:0001", stU3v.CameraVendorProduct);
        Assert.Equal("MV-CA016-10UC", stU3v.CameraModelName);
        Assert.Equal("DA9988776", stU3v.CameraSerialNumber);
        Assert.Equal("SentryFrontCam", stU3v.CameraCustomName);

        var liveU3v = server.Session.Sensors.ActiveUsbIpServer?.ActiveU3vIdentity;
        Assert.NotNull(liveU3v);
        Assert.Equal("MV-CA016-10UC", liveU3v!.Model);
        Assert.Equal("DA9988776", liveU3v.Serial);
        Assert.Equal("SentryFrontCam", liveU3v.DeviceUserId);

        // 3. Attach a live CDC serial channel, configure ALL serial USB identity fields, and verify real Tx/Rx byte rates!
        var cdc = new CdcChannel("up", 1);
        await server.Session.Sensors.AttachCdcSerialAsync([cdc]);

        await SendEnvelopeAsync(ws, "ser-id", "sensors.configure", new SensorsConfigurePayload(
            CdcSerialEnabled: true,
            SerialVendorProduct: "1a86:7523",
            SerialDeviceName: "RM Gimbal CDC",
            SerialSerialNumber: "CDC-SN-42",
            SerialSymlink: "/dev/ttyRM0"));

        var stSer = (await ReceiveTypeAsync(ws, "sensors.status", e => e.Id == "ser-id"))
            .Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.Equal("1a86:7523", stSer.SerialVendorProduct);
        Assert.Equal("RM Gimbal CDC", stSer.SerialDeviceName);
        Assert.Equal("CDC-SN-42", stSer.SerialSerialNumber);
        Assert.Equal("/dev/ttyRM0", stSer.SerialSymlink);

        var liveSer = server.Session.Sensors.ActiveUsbIpServer?.ActiveSerialIdentity;
        Assert.NotNull(liveSer);
        Assert.Equal((ushort)0x1a86, liveSer!.VendorId);
        Assert.Equal((ushort)0x7523, liveSer.ProductId);
        Assert.Equal("RM Gimbal CDC", liveSer.Product);
        Assert.Equal("CDC-SN-42", liveSer.Serial);

        // Drive real bulk OUT (host -> board = RxBytesPerSec) and bulk IN (board -> host = TxBytesPerSec) on live SerialDevice.
        var serialDevice = server.Session.Sensors.ActiveUsbIpServer?.ActiveSerialDevice;
        Assert.NotNull(serialDevice);
        cdc.Connected = true;

        // Baseline traffic sample, then transfer bytes across >60ms so the sliding 1s meter computes real rates.
        _ = server.Session.GetSensorsStatus();
        await Task.Delay(70);

        // Host -> Board (OUT endpoint 0x02): 256 bytes
        var outPayload = new byte[256];
        Array.Fill(outPayload, (byte)0x5A);
        var outRes = await serialDevice!.TransferAsync(0x02, outPayload.Length, outPayload, CancellationToken.None);
        Assert.NotNull(outRes);

        // Board -> Host (IN endpoint 0x82): push 512 bytes from board via CdcChannel wire protocol
        using (var reqMs = new MemoryStream())
        using (var reqW = new BinaryWriter(reqMs))
            cdc.WriteRequest(reqW); // syncs generation & consumed state
        var inPayload = new byte[512];
        Array.Fill(inPayload, (byte)0xA5);
        using (var repMs = new MemoryStream())
        using (var repW = new BinaryWriter(repMs))
        {
            repW.Write((ushort)0);              // consumed
            repW.Write((ushort)inPayload.Length);
            repW.Write(1_000_000L);             // deltaNs
            repW.Write(inPayload);
            repMs.Position = 0;
            var repR = new WireInput(repMs);
            repR.BeginFixed((int)repMs.Length);
            cdc.ReadReply(repR, 0);
            repR.Finish();
        }
        var inRes = await serialDevice.TransferAsync(0x82, 512, [], CancellationToken.None);
        Assert.NotNull(inRes);
        Assert.Equal(512, inRes!.Value.Length);

        var stRates = server.Session.GetSensorsStatus();
        Assert.NotNull(stRates.SerialNodes);
        var node0 = Assert.Single(stRates.SerialNodes!);
        Assert.Equal("up", node0.BoardName);
        Assert.True(node0.Opened);
        Assert.True(node0.TxBytesPerSec > 0, $"Expected live TxBytesPerSec > 0 (FromBoard), got {node0.TxBytesPerSec}");
        Assert.True(node0.RxBytesPerSec > 0, $"Expected live RxBytesPerSec > 0 (ToBoard), got {node0.RxBytesPerSec}");

        // 4. Enable MID-360 with lidarNoiseMm = 25 mm -> verify live noise on Mid360Bridge, UDP jitter, and live scan/IMU Hz!
        await SendEnvelopeAsync(ws, "lidar-cfg", "sensors.configure", new SensorsConfigurePayload(
            Mid360UdpEnabled: true,
            Mid360TargetHost: "127.0.0.1",
            Mid360TargetPort: udpPort,
            LidarNoiseMm: 25.0));

        var stLidar0 = (await ReceiveTypeAsync(ws, "sensors.status", e => e.Id == "lidar-cfg"))
            .Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.True(stLidar0.Mid360UdpEnabled);
        Assert.Equal(25.0, stLidar0.LidarNoiseMm);
        Assert.Equal(0, stLidar0.LidarPointHz);
        Assert.Equal(0, stLidar0.LidarImuHz);
        Assert.NotNull(server.Session.Mid360Bridge);
        Assert.Equal(25.0f, server.Session.Mid360Bridge!.NoiseMm);

        // Stream 48 identical points at (5.0, 0, 0) m -> with 25mm radial Gaussian noise, UDP returns MUST exhibit non-zero range variance!
        var pts = new Mid360Point[48];
        for (int i = 0; i < pts.Length; i++)
            pts[i] = new Mid360Point(5.0f, 0f, 0f, Reflectivity: 120, Tag: 0);
        var smld = Mid360BinaryFrameParser.Encode(0, 1_000_000_000UL, 1, pts, includeReflectivity: true);
        await ws.SendAsync(smld, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        var udpPkt = await udpReceiver.ReceiveAsync(cts.Token);
        int noisyDifferentCount = 0;
        for (int i = 0; i < pts.Length; i++)
        {
            int xMm = BinaryPrimitives.ReadInt32LittleEndian(udpPkt.Buffer.AsSpan(Mid360Protocol.DataHeader + i * 14, 4));
            if (xMm != 5000) noisyDifferentCount++;
        }
        Assert.True(noisyDifferentCount > 10, $"Expected radial Gaussian range noise on UDP points, only {noisyDifferentCount}/48 differed from 5000mm.");

        // Verify live LidarPointHz (> 0 and NOT hardcoded 200_000!) via WS status.
        var deadline = DateTime.UtcNow.AddSeconds(2);
        SensorsBridgeStatusDto stLidarLive;
        do
        {
            stLidarLive = server.Session.GetSensorsStatus();
            if (stLidarLive.LidarPointHz > 0) break;
            await Task.Delay(15);
        } while (DateTime.UtcNow < deadline);

        Assert.InRange(stLidarLive.LidarPointHz ?? 0, 1, 100);
        Assert.Equal(0, stLidarLive.LidarImuHz);

        // Verify live MeasuredImuHz (> 0) when IMU packets are transmitted to an ephemeral IMU UDP target.
        using var imuReceiver = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        int imuPort = ((IPEndPoint)imuReceiver.Client.LocalEndPoint!).Port;
        var imuFeed = new Mid360Feed();
        using var imuBridge = new Mid360Bridge(
            imuFeed,
            count: 1,
            target: IPAddress.Loopback,
            local: IPAddress.Loopback,
            ephemeral: true,
            targetPointPort: udpPort,
            targetImuPort: imuPort,
            ownsSource: true);
        Assert.Equal(0.0, imuBridge.MeasuredImuHz);
        Assert.True(imuFeed.TryPublishImu(0, 1_000_000_000L, new Vector3(0.1f, -0.2f, 0.3f), new Vector3(0f, 0f, 9.81f)));
        var imuUdp = await imuReceiver.ReceiveAsync(cts.Token);
        Assert.Equal(Mid360Protocol.DataHeader + 24, imuUdp.Buffer.Length);
        var imuDeadline = DateTime.UtcNow.AddSeconds(2);
        while (imuBridge.MeasuredImuHz <= 0 && DateTime.UtcNow < imuDeadline)
            await Task.Delay(10);
        Assert.True(imuBridge.MeasuredImuHz > 0);

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public async Task SensorsBridgeCoordinator_CdcSerialStatusReportsRealUsbIpAttachment_AndSwitchesProtocolCleanly()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            ConfigDir = Path.Combine(_tempRoot, "sens-cfg"),
            LogDir = Path.Combine(_tempRoot, "sens-logs"),
            LoopbackOnly = true
        };
        var assets = EngineAssetLocator.DiscoverAssets(options.AssetsDir);
        var defaultProfile = EngineAssetLocator.ResolveDefaultProfileId(assets);

        await using var coordinator = new SensorsBridgeCoordinator(options, assets, (_, _) => { }, (_, _) => { });

        await coordinator.HandleConfigureAsync(
            "ctrl-1",
            new SensorsConfigurePayload(
                Enabled: true,
                CameraMode: "uvc-mjpeg",
                CameraWidth: 128,
                CameraHeight: 96,
                CameraFps: 30,
                CdcSerialEnabled: true,
                UsbipPort: 0),
            defaultProfile,
            reqId: "cfg-1",
            messenger: null);

        var status1 = coordinator.GetStatus();
        Assert.True(status1.Enabled);
        Assert.True(status1.UsbipListening);
        Assert.True(status1.UsbipPort > 0);
        Assert.Equal("uvc-mjpeg", status1.CameraMode);
        Assert.False(status1.CdcSerialAttached);

        coordinator.AttachCdcSerial(null);
        await coordinator.HandleConfigureAsync(
            "ctrl-1",
            new SensorsConfigurePayload(Enabled: true, CameraMode: "hikvision-u3v", UsbipPort: 0),
            defaultProfile,
            reqId: "cfg-2",
            messenger: null);

        var status2 = coordinator.GetStatus();
        Assert.True(status2.Enabled);
        Assert.Equal("hikvision-u3v", status2.CameraMode);
        Assert.False(status2.CdcSerialAttached);

        await coordinator.HandleConfigureAsync(
            "ctrl-1",
            new SensorsConfigurePayload(Enabled: false, CdcSerialEnabled: false),
            defaultProfile,
            reqId: "cfg-3",
            messenger: null);

        var status3 = coordinator.GetStatus();
        Assert.False(status3.Enabled);
        Assert.False(status3.UsbipListening);
        Assert.False(status3.CdcSerialAttached);
    }

    [Fact]
    public async Task SensorsBridgeCoordinator_MeasuredCaptureFpsNeverOverwritesConfiguredTargetFps()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            ConfigDir = Path.Combine(_tempRoot, "sens-fps-cfg"),
            LogDir = Path.Combine(_tempRoot, "sens-fps-logs"),
            LoopbackOnly = true
        };
        var assets = EngineAssetLocator.DiscoverAssets(options.AssetsDir);
        var defaultProfile = EngineAssetLocator.ResolveDefaultProfileId(assets);

        await using var coordinator = new SensorsBridgeCoordinator(options, assets, (_, _) => { }, (_, _) => { });

        // Defaults: all 3 switches OFF, target FPS integer, measured FPS = 0.
        var initial = coordinator.GetStatus();
        Assert.False(initial.CdcSerialEnabled);
        Assert.False(initial.Enabled);
        Assert.False(initial.Mid360UdpEnabled);
        Assert.Equal(0.0, initial.CameraMeasuredFps);
        Assert.Equal(Math.Truncate(initial.CameraFps), initial.CameraFps);

        await coordinator.HandleConfigureAsync(
            "ctrl-1",
            new SensorsConfigurePayload(
                Enabled: true,
                CameraMode: "uvc-mjpeg",
                CameraWidth: 128,
                CameraHeight: 96,
                CameraFps: 30,
                UsbipPort: 0),
            defaultProfile,
            reqId: "fps-1",
            messenger: null);

        // Ingest 3 frames spaced ~165ms apart (~6.06 FPS measured) so IndustrialCameraBridge reports fractional MeasuredFps.
        var rgba = new byte[128 * 96 * 4];
        for (uint seq = 1; seq <= 3; seq++)
        {
            var pkt = SmicFrameParser.Encode(SmicCodec.Rgba8, 128, 96, seq * 165_000_000UL, seq, rgba);
            Assert.True(coordinator.CameraBridge.IngestFrame(pkt, out _, out var err), err);
            if (seq < 3) await Task.Delay(165);
        }

        var live = coordinator.GetStatus();
        Assert.Equal(30, live.CameraFps);
        Assert.NotNull(live.CameraLiveSettings);
        Assert.Equal(30, live.CameraLiveSettings!.FrameRate);
        Assert.NotNull(live.CameraMeasuredFps);
        Assert.True(live.CameraMeasuredFps > 0 && live.CameraMeasuredFps < 20,
            $"Expected fractional measured FPS > 0 and < 20, got {live.CameraMeasuredFps}");
    }

    [Fact]
    public async Task SensorsBridgeCoordinator_PersistsLastUserSettingsInSettingsJson_PreservingOtherKeys()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var cfgDir = Path.Combine(_tempRoot, "sens-persist-cfg");
        Directory.CreateDirectory(cfgDir);
        var settingsPath = Path.Combine(cfgDir, "settings.json");
        await File.WriteAllTextAsync(settingsPath, "{\"Language\":\"ZhCn\",\"Audio\":{\"Muted\":true}}");

        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            ConfigDir = cfgDir,
            LogDir = Path.Combine(_tempRoot, "sens-persist-logs"),
            LoopbackOnly = true
        };
        var assets = EngineAssetLocator.DiscoverAssets(options.AssetsDir);
        var defaultProfile = EngineAssetLocator.ResolveDefaultProfileId(assets);

        await using (var coord1 = new SensorsBridgeCoordinator(options, assets, (_, _) => { }, (_, _) => { }))
        {
            var fresh = coord1.GetStatus();
            Assert.False(fresh.CdcSerialEnabled);
            Assert.False(fresh.Enabled);
            Assert.False(fresh.Mid360UdpEnabled);
            Assert.False(fresh.SavedCdcSerialEnabled ?? true);
            Assert.False(fresh.SavedCameraEnabled ?? true);
            Assert.False(fresh.SavedMid360UdpEnabled ?? true);

            await coord1.HandleConfigureAsync(
                "ctrl-1",
                new SensorsConfigurePayload(
                    Enabled: true,
                    CameraMode: "hikvision-u3v",
                    CameraWidth: 1280,
                    CameraHeight: 720,
                    CameraFps: 45,
                    CdcSerialEnabled: true,
                    Mid360UdpEnabled: false,
                    SelectedWslDistro: "Ubuntu-24.04",
                    UsbipPort: 0),
                defaultProfile,
                reqId: "persist-1",
                messenger: null);
        }

        // Existing unrelated keys in settings.json MUST be preserved intact.
        var savedJson = await File.ReadAllTextAsync(settingsPath);
        using var doc = JsonDocument.Parse(savedJson);
        Assert.Equal("ZhCn", doc.RootElement.GetProperty("Language").GetString());
        Assert.True(doc.RootElement.GetProperty("Audio").GetProperty("Muted").GetBoolean());

        // New coordinator instance reloads saved preferences while keeping fresh runtime bridges idle until available.
        await using (var coord2 = new SensorsBridgeCoordinator(options, assets, (_, _) => { }, (_, _) => { }))
        {
            var reloaded = coord2.GetStatus();
            Assert.False(reloaded.Enabled);
            Assert.False(reloaded.CdcSerialEnabled);
            Assert.False(reloaded.Mid360UdpEnabled);
            Assert.True(reloaded.SavedCdcSerialEnabled);
            Assert.True(reloaded.SavedCameraEnabled);
            Assert.False(reloaded.SavedMid360UdpEnabled);
            Assert.Equal("hikvision-u3v", reloaded.CameraMode);
            Assert.Equal(1280, reloaded.CameraWidth);
            Assert.Equal(720, reloaded.CameraHeight);
            Assert.Equal(45, reloaded.CameraFps);
            Assert.Equal("Ubuntu-24.04", reloaded.SelectedWslDistro);
        }
    }

    private static async Task SendEnvelopeAsync<T>(ClientWebSocket ws, string? id, string type, T payload)
    {
        var json = JsonSerializer.SerializeToUtf8Bytes(new OutgoingEngineEnvelope<T>(id, type, payload), EngineJson.Options);
        await ws.SendAsync(json, WebSocketMessageType.Text, endOfMessage: true, CancellationToken.None);
    }

    private static async Task<IncomingEngineEnvelope> ReceiveTypeAsync(
        ClientWebSocket ws,
        string expectedType,
        Func<IncomingEngineEnvelope, bool>? predicate = null)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var buf = new byte[64 * 1024];
        using var ms = new MemoryStream();

        while (!cts.IsCancellationRequested)
        {
            ms.SetLength(0);
            WebSocketReceiveResult res;
            do
            {
                res = await ws.ReceiveAsync(buf, cts.Token);
                if (res.MessageType == WebSocketMessageType.Close)
                    throw new EndOfStreamException($"WebSocket closed while waiting for '{expectedType}'.");
                ms.Write(buf, 0, res.Count);
            }
            while (!res.EndOfMessage);

            var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
            var env = JsonSerializer.Deserialize<IncomingEngineEnvelope>(text, EngineJson.Options);
            if (env is not null
                && string.Equals(env.Type, expectedType, StringComparison.Ordinal)
                && (predicate is null || predicate(env)))
            {
                return env;
            }
        }

        throw new TimeoutException($"Timed out waiting for WS message '{expectedType}'.");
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
