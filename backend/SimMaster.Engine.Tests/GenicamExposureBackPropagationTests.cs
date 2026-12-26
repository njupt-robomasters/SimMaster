using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Engine.Services;
using SimMaster.Sensors;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class GenicamExposureBackPropagationTests : IDisposable
{
    private readonly string _tempRoot;

    public GenicamExposureBackPropagationTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"genicam-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    private sealed class RecordingMessenger : IClientMessenger
    {
        public ConcurrentQueue<(string Type, object Payload)> Broadcasts { get; } = new();

        public Task SendToClientAsync<T>(string clientId, string type, T payload, string? requestId = null, CancellationToken ct = default)
            => Task.CompletedTask;

        public Task BroadcastAsync<T>(string type, T payload, string? excludeClientId = null, CancellationToken ct = default)
        {
            Broadcasts.Enqueue((type, payload!));
            return Task.CompletedTask;
        }

        public Task BroadcastPersonalizedAsync<T>(string type, Func<string, T> payloadFactory, CancellationToken ct = default)
            => Task.CompletedTask;
    }

    private static byte[] BuildU3vWriteInt(ushort reqId, ulong address, int value)
    {
        var cmd = new byte[24];
        "U3VC"u8.CopyTo(cmd);
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(6), 0x0802); // WRITE_MEM
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(8), 12);     // 8B addr + 4B val
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(10), reqId);
        BinaryPrimitives.WriteUInt64LittleEndian(cmd.AsSpan(12), address);
        BinaryPrimitives.WriteInt32LittleEndian(cmd.AsSpan(20), value);
        return cmd;
    }

    private static byte[] BuildU3vWriteFloat(ushort reqId, ulong address, float value)
    {
        var cmd = new byte[24];
        "U3VC"u8.CopyTo(cmd);
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(6), 0x0802);
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(8), 12);
        BinaryPrimitives.WriteUInt16LittleEndian(cmd.AsSpan(10), reqId);
        BinaryPrimitives.WriteUInt64LittleEndian(cmd.AsSpan(12), address);
        BinaryPrimitives.WriteSingleLittleEndian(cmd.AsSpan(20), value);
        return cmd;
    }

    [Fact]
    public async Task U3vRegisters_WriteExposureGainWidthHeightAutoExposure_BroadcastsCameraLiveSettingsOverWs()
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
        await SendEnvelopeAsync(ws, "hello-g1", "engine.hello", new EngineHelloPayload(1, "0.13.0", "gen-cli", "electron", "GenICam Test"));
        var welcome = (await ReceiveTypeAsync(ws, "engine.welcome", e => e.Id == "hello-g1"))
            .Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;

        Assert.NotNull(welcome.Sensors.CameraLiveSettings);
        Assert.Equal(0, welcome.Sensors.CameraLiveSettings!.Revision);

        // UI sensors.configure must NOT bump device-driven CameraLiveSettings.Revision
        await SendEnvelopeAsync(ws, "cfg-init", "sensors.configure", new SensorsConfigurePayload(
            Enabled: true,
            CameraMode: "hikvision-u3v",
            CameraWidth: 640,
            CameraHeight: 480,
            CameraFps: 30,
            CameraExposureMs: 2.0,
            CameraGainDb: 0.0,
            UsbipPort: 0));
        var initStatus = (await ReceiveTypeAsync(ws, "sensors.status", e => e.Id == "cfg-init"))
            .Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.NotNull(initStatus.CameraLiveSettings);
        Assert.Equal(0, initStatus.CameraLiveSettings!.Revision);
        Assert.Equal(640, initStatus.CameraLiveSettings.Width);
        Assert.Equal(480, initStatus.CameraLiveSettings.Height);

        // Simulate external Hikvision MVS SDK client (e.g. pvision) writing GenICam registers
        var regs = new U3vRegisters(server.Session.CameraStream);
        var buf = new byte[4];

        BinaryPrimitives.WriteInt32LittleEndian(buf, 0);
        Assert.Equal((ushort)0, regs.Write((ulong)U3vFeatures.BalanceWhiteAuto, buf)); // OFF -> MV_OK
        Assert.Equal((ushort)0, regs.Write((ulong)U3vFeatures.ExposureAuto, buf));     // OFF

        BinaryPrimitives.WriteInt32LittleEndian(buf, 1280);
        Assert.Equal((ushort)0, regs.Write((ulong)U3vFeatures.Width, buf));
        BinaryPrimitives.WriteInt32LittleEndian(buf, 720);
        Assert.Equal((ushort)0, regs.Write((ulong)U3vFeatures.Height, buf));

        BinaryPrimitives.WriteSingleLittleEndian(buf, 60f);
        Assert.Equal((ushort)0, regs.Write((ulong)U3vFeatures.FrameRate, buf));
        BinaryPrimitives.WriteSingleLittleEndian(buf, 4000f); // 4.0 ms
        Assert.Equal((ushort)0, regs.Write((ulong)U3vFeatures.Exposure, buf));
        BinaryPrimitives.WriteSingleLittleEndian(buf, 12f); // 12 dB
        Assert.Equal((ushort)0, regs.Write((ulong)U3vFeatures.Gain, buf));

        // Receive coalesced WS sensors.status push with updated cameraLiveSettings
        var pushEnv = await ReceiveTypeAsync(ws, "sensors.status", e =>
        {
            var dto = e.Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options);
            return dto?.CameraLiveSettings is { Revision: > 0, Width: 1280, Height: 720, ExposureUs: 4000, GainDb: 12 };
        });
        var pushed = pushEnv.Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.Equal(1280, pushed.CameraWidth);
        Assert.Equal(720, pushed.CameraHeight);
        Assert.Equal(4.0, pushed.CameraExposureMs);
        Assert.Equal(12.0, pushed.CameraGainDb);
        Assert.NotNull(pushed.CameraLiveSettings);
        Assert.Equal(1280, pushed.CameraLiveSettings!.Width);
        Assert.Equal(720, pushed.CameraLiveSettings.Height);
        Assert.Equal(60, pushed.CameraLiveSettings.FrameRate);
        Assert.Equal(4000, pushed.CameraLiveSettings.ExposureUs);
        Assert.Equal(12, pushed.CameraLiveSettings.GainDb);
        Assert.False(pushed.CameraLiveSettings.AutoExposure);
        long revAfterManual = pushed.CameraLiveSettings.Revision;
        Assert.True(revAfterManual > 0);

        // Toggle ExposureAuto = Continuous (2) -> pushes autoExposure=true with newer revision
        BinaryPrimitives.WriteInt32LittleEndian(buf, 2);
        Assert.Equal((ushort)0, regs.Write((ulong)U3vFeatures.ExposureAuto, buf));

        var autoOnEnv = await ReceiveTypeAsync(ws, "sensors.status", e =>
        {
            var dto = e.Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options);
            return dto?.CameraLiveSettings is { AutoExposure: true } live && live.Revision > revAfterManual;
        });
        var autoOn = autoOnEnv.Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.True(autoOn.CameraLiveSettings!.AutoExposure);
        long revAfterAutoOn = autoOn.CameraLiveSettings.Revision;

        // Toggle ExposureAuto = Off (0) -> pushes autoExposure=false with newer revision
        BinaryPrimitives.WriteInt32LittleEndian(buf, 0);
        Assert.Equal((ushort)0, regs.Write((ulong)U3vFeatures.ExposureAuto, buf));

        var autoOffEnv = await ReceiveTypeAsync(ws, "sensors.status", e =>
        {
            var dto = e.Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options);
            return dto?.CameraLiveSettings is { AutoExposure: false } live && live.Revision > revAfterAutoOn;
        });
        var autoOff = autoOffEnv.Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.False(autoOff.CameraLiveSettings!.AutoExposure);

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public async Task SensorsBridgeCoordinator_U3vDeviceGenicamResizeAndExposureUpdate_BroadcastsAndStreamsWithZeroDrops()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            ConfigDir = Path.Combine(_tempRoot, "cfg-u3v"),
            LogDir = Path.Combine(_tempRoot, "logs-u3v"),
            LoopbackOnly = true
        };
        var assets = EngineAssetLocator.DiscoverAssets(options.AssetsDir);
        var defaultProfile = EngineAssetLocator.ResolveDefaultProfileId(assets);
        var messenger = new RecordingMessenger();
        var statusEvents = new ConcurrentQueue<SensorsBridgeStatusDto>();

        await using var coordinator = new SensorsBridgeCoordinator(
            options, assets, (_, _) => { }, (_, _) => { }, lease: null, getMessenger: () => messenger);
        coordinator.StatusChanged += s => statusEvents.Enqueue(s);

        await coordinator.HandleConfigureAsync(
            "ctrl-1",
            new SensorsConfigurePayload(
                Enabled: true,
                CameraMode: "hikvision-u3v",
                CameraWidth: 640,
                CameraHeight: 480,
                CameraFps: 30,
                UsbipPort: 0),
            defaultProfile,
            reqId: "c1",
            messenger: null);

        // UI configure should NOT have emitted device-driven broadcasts or incremented revision
        await Task.Delay(60);
        Assert.Empty(messenger.Broadcasts);
        Assert.Equal(0, coordinator.GetStatus().CameraLiveSettings!.Revision);

        var u3v = new U3vDevice(coordinator.CameraStream);
        Assert.NotNull(u3v.Control(new UsbSetup(0x00, 9, 1, 0, 0), []));

        // Write Width=128, Height=96, ExposureTime=4000us, Gain=12dB, SIRM+4=1, Acquisition=1 via U3V GenCP
        var writes = new[]
        {
            BuildU3vWriteInt(1, (ulong)U3vFeatures.Width, 128),
            BuildU3vWriteInt(2, (ulong)U3vFeatures.Height, 96),
            BuildU3vWriteFloat(3, (ulong)U3vFeatures.Exposure, 4000f),
            BuildU3vWriteFloat(4, (ulong)U3vFeatures.Gain, 12f),
            BuildU3vWriteInt(5, (ulong)U3vFeatures.BalanceWhiteAuto, 0),
            BuildU3vWriteInt(6, 0x2004, 1),
            BuildU3vWriteInt(7, (ulong)U3vFeatures.Acquisition, 1),
        };
        foreach (var cmd in writes)
        {
            Assert.NotNull(await u3v.TransferAsync(0x01, cmd.Length, cmd, CancellationToken.None));
            var ack = await u3v.TransferAsync(0x81, 64, [], CancellationToken.None);
            Assert.NotNull(ack);
            Assert.Equal((ushort)0, BinaryPrimitives.ReadUInt16LittleEndian(ack!.Value.Span[4..6]));
        }

        // Wait for coalesced SensorsBridgeCoordinator broadcast
        var deadline = DateTime.UtcNow.AddSeconds(2);
        SensorsBridgeStatusDto? latest = null;
        while (DateTime.UtcNow < deadline)
        {
            while (messenger.Broadcasts.TryDequeue(out var item))
            {
                Assert.Equal("sensors.status", item.Type);
                latest = Assert.IsType<SensorsBridgeStatusDto>(item.Payload);
            }
            if (latest?.CameraLiveSettings is { Width: 128, Height: 96, ExposureUs: 4000, GainDb: 12, Streaming: true })
                break;
            await Task.Delay(15);
        }

        Assert.NotNull(latest);
        Assert.NotNull(latest!.CameraLiveSettings);
        Assert.Equal(128, latest.CameraLiveSettings!.Width);
        Assert.Equal(96, latest.CameraLiveSettings.Height);
        Assert.Equal(4000, latest.CameraLiveSettings.ExposureUs);
        Assert.Equal(12, latest.CameraLiveSettings.GainDb);
        Assert.True(latest.CameraLiveSettings.Streaming);
        Assert.True(latest.CameraLiveSettings.Revision > 0);
        Assert.NotEmpty(statusEvents);

        // Now Three.js switches to 128x96 and sends consecutive SMIC RGBA8 frames into IndustrialCameraBridge
        var rgba = new byte[128 * 96 * 4];
        for (int i = 0; i < rgba.Length; i += 4)
        {
            rgba[i] = 200;     // R
            rgba[i + 1] = 100; // G
            rgba[i + 2] = 50;  // B
            rgba[i + 3] = 255; // A
        }

        var pkt1 = SmicFrameParser.Encode(SmicCodec.Rgba8, 128, 96, 1_000_000UL, 1, rgba);
        Assert.True(coordinator.CameraBridge.IngestFrame(pkt1, out _, out var err1), err1);

        // Adjust ExposureTime mid-stream via CameraStream.Update -> must NOT drop pending frame!
        coordinator.CameraStream.Update(s => s with { ExposureUs = 8000 });

        // Read leader, payload, trailer of Frame 1 from U3vDevice EP 0x83
        var leader1 = await u3v.TransferAsync(0x83, 65536, [], CancellationToken.None);
        var payload1 = await u3v.TransferAsync(0x83, 65536, [], CancellationToken.None);
        var trailer1 = await u3v.TransferAsync(0x83, 65536, [], CancellationToken.None);
        Assert.NotNull(leader1);
        Assert.NotNull(payload1);
        Assert.NotNull(trailer1);
        Assert.Equal(128 * 96, payload1!.Value.Length); // BayerRG8 = 1 byte/pixel

        var pkt2 = SmicFrameParser.Encode(SmicCodec.Rgba8, 128, 96, 2_000_000UL, 2, rgba);
        Assert.True(coordinator.CameraBridge.IngestFrame(pkt2, out _, out var err2), err2);

        var leader2 = await u3v.TransferAsync(0x83, 65536, [], CancellationToken.None);
        var payload2 = await u3v.TransferAsync(0x83, 65536, [], CancellationToken.None);
        var trailer2 = await u3v.TransferAsync(0x83, 65536, [], CancellationToken.None);
        Assert.NotNull(leader2);
        Assert.NotNull(payload2);
        Assert.NotNull(trailer2);
        Assert.Equal(128 * 96, payload2!.Value.Length);

        var stats = coordinator.CameraBridge.GetStats();
        Assert.Equal(2, stats.TotalFrames);
        Assert.Equal(2, stats.DecodedFrames);
        Assert.Equal(0, stats.DroppedFrames);
        Assert.Equal(8000, coordinator.GetStatus().CameraLiveSettings!.ExposureUs);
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
