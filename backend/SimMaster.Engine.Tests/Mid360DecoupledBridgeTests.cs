using System.Buffers.Binary;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Engine.Services;
using SimMaster.Mcu;
using SimMaster.Sensors;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class Mid360DecoupledBridgeTests : IDisposable
{
    private readonly string _tempRoot;

    public Mid360DecoupledBridgeTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"mid360-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Fact]
    public void AssemblyGraph_SensorsDecoupledFromPhysics_AndEnginePrunedOfDeadProjects()
    {
        var sensorRefs = typeof(Mid360Bridge).Assembly
            .GetReferencedAssemblies()
            .Select(a => a.Name)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

        Assert.DoesNotContain("SimMaster.Physics", sensorRefs);
        Assert.Contains("SimMaster.Core", sensorRefs);
        Assert.Contains("SimMaster.Mcu", sensorRefs);

        var engineRefs = typeof(EngineSessionHost).Assembly
            .GetReferencedAssemblies()
            .Select(a => a.Name)
            .ToHashSet(StringComparer.OrdinalIgnoreCase);

        Assert.DoesNotContain("SimMaster.GameSim", engineRefs);
        Assert.DoesNotContain("SimMaster.Referee", engineRefs);
        Assert.DoesNotContain("SimMaster.Net", engineRefs);
    }

    [Fact]
    public void SmldBinaryParser_RoundtripsReflectivityAndXyzOnly_AndRejectsMalformedFrames()
    {
        var input = new[]
        {
            new Mid360Point(1.25f, -2.5f, 0.75f, Reflectivity: 180, Tag: 3),
            new Mid360Point(4.0f, 0.5f, -0.25f, Reflectivity: 95, Tag: 1),
            new Mid360Point(0f, 0f, 0f, Reflectivity: 0, Tag: 0)
        };

        var pktWithRefl = Mid360BinaryFrameParser.Encode(0, 987_654_321UL, 7, input, includeReflectivity: true);
        Assert.Equal(32 + input.Length * 16, pktWithRefl.Length);
        Assert.True(Mid360BinaryFrameParser.TryParse(pktWithRefl, out var hdr1, out var parsed1, out var err1), err1);
        Assert.Null(err1);
        Assert.Equal(Mid360BinaryFrameParser.Magic, hdr1.Magic);
        Assert.Equal(Mid360BinaryFrameParser.FlagsXyzReflectivityTag, hdr1.Flags);
        Assert.Equal(0u, hdr1.SensorIndex);
        Assert.Equal(3u, hdr1.PointCount);
        Assert.Equal(987_654_321UL, hdr1.TimestampNs);
        Assert.Equal(7u, hdr1.Seq);
        Assert.Equal(input, parsed1);

        var pktXyzOnly = Mid360BinaryFrameParser.Encode(0, 123_456UL, 8, input, includeReflectivity: false);
        Assert.Equal(32 + input.Length * 12, pktXyzOnly.Length);
        Assert.True(Mid360BinaryFrameParser.TryParse(pktXyzOnly, out var hdr2, out var parsed2, out var err2), err2);
        Assert.Equal(Mid360BinaryFrameParser.FlagsXyzFloat32, hdr2.Flags);
        Assert.Equal(1.25f, parsed2[0].X);
        Assert.Equal((byte)100, parsed2[0].Reflectivity);
        Assert.Equal((byte)0, parsed2[2].Reflectivity);

        var badMagic = new byte[40];
        BinaryPrimitives.WriteUInt32LittleEndian(badMagic.AsSpan(0, 4), 0xBAD0F00Du);
        Assert.False(Mid360BinaryFrameParser.TryParse(badMagic, out _, out _, out var errBad));
        Assert.Contains("magic", errBad, StringComparison.OrdinalIgnoreCase);

        var truncated = pktWithRefl[..(pktWithRefl.Length - 8)];
        Assert.False(Mid360BinaryFrameParser.TryParse(truncated, out _, out _, out var errTrunc));
        Assert.Contains("truncated", errTrunc, StringComparison.OrdinalIgnoreCase);
    }

    [Fact]
    public async Task Mid360Bridge_EmitsValidLivoxUdpPackets_AndMeasuresRealPointRate()
    {
        using var receiver = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        int receiverPort = ((IPEndPoint)receiver.Client.LocalEndPoint!).Port;

        var feed = new Mid360Feed();
        using var bridge = new Mid360Bridge(
            feed,
            count: 1,
            target: IPAddress.Loopback,
            local: IPAddress.Loopback,
            ephemeral: true,
            targetPointPort: receiverPort,
            ownsSource: true);

        // Before any points arrive, measured rate must be strictly 0 (never hardcoded placeholder).
        Assert.Equal(0, bridge.PointPackets);
        Assert.Equal(0, bridge.PointsSent);
        Assert.Equal(0.0, bridge.MeasuredPointsPerSec);

        var scanPoints = new Mid360Point[120];
        for (int i = 0; i < scanPoints.Length; i++)
            scanPoints[i] = new Mid360Point(1.5f + i * 0.01f, -0.5f, 0.25f, Reflectivity: 140, Tag: 2);

        Assert.True(feed.TryPublishScan(0, 5_000_000_000L, scanPoints));

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        var udp1 = await receiver.ReceiveAsync(cts.Token);
        var udp2 = await receiver.ReceiveAsync(cts.Token);
        Assert.Equal(IPAddress.Loopback, bridge.DiscoveryEndpoint(0).Address);
        Assert.Equal(IPAddress.Loopback, bridge.CommandEndpoint(0).Address);
        Assert.Equal(IPAddress.Loopback, udp1.RemoteEndPoint.Address);

        // 120 points split across 96 + 24 points in Livox format 1 (36B header + N * 14B)
        Assert.Equal(Mid360Protocol.DataHeader + 96 * 14, udp1.Buffer.Length);
        Assert.Equal(Mid360Protocol.DataHeader + 24 * 14, udp2.Buffer.Length);

        // Verify Livox CRC32 and first point coordinates (1.5m = 1500mm, -0.5m = -500mm, 0.25m = 250mm)
        var crc1 = BinaryPrimitives.ReadUInt32LittleEndian(udp1.Buffer.AsSpan(24, 4));
        Assert.Equal(Mid360Protocol.Crc32(udp1.Buffer.AsSpan(28)), crc1);
        Assert.Equal(96, BinaryPrimitives.ReadUInt16LittleEndian(udp1.Buffer.AsSpan(5, 2)));
        Assert.Equal(1500, BinaryPrimitives.ReadInt32LittleEndian(udp1.Buffer.AsSpan(36, 4)));
        Assert.Equal(-500, BinaryPrimitives.ReadInt32LittleEndian(udp1.Buffer.AsSpan(40, 4)));
        Assert.Equal(250, BinaryPrimitives.ReadInt32LittleEndian(udp1.Buffer.AsSpan(44, 4)));
        Assert.Equal((byte)140, udp1.Buffer[36 + 12]);
        Assert.Equal((byte)2, udp1.Buffer[36 + 13]);

        // Wait briefly for telemetry accounting
        var deadline = DateTime.UtcNow.AddSeconds(2);
        while ((bridge.PointsSent < 120 || bridge.ScansSent < 1 || bridge.MeasuredPointsPerSec <= 0) && DateTime.UtcNow < deadline)
            await Task.Delay(10);

        Assert.Equal(2, bridge.PointPackets);
        Assert.Equal(120, bridge.PointsSent);
        Assert.True(bridge.MeasuredPointsPerSec > 0);
    }

    [Fact]
    public async Task Mid360Bridge_NeverBindsWildcardBroadcastOnLoopbackOrWindows_AndRespondsToUnicastDiscovery()
    {
        // Policy matrix: never bind 0.0.0.0 when ephemeral, loopback, or on Windows (avoids Defender Firewall prompt).
        Assert.False(Mid360Bridge.ShouldBindWildcardBroadcastDiscovery(ephemeral: true, IPAddress.Parse("192.168.1.10"), isWindows: false));
        Assert.False(Mid360Bridge.ShouldBindWildcardBroadcastDiscovery(ephemeral: false, IPAddress.Loopback, isWindows: false));
        Assert.False(Mid360Bridge.ShouldBindWildcardBroadcastDiscovery(ephemeral: false, IPAddress.Loopback, isWindows: true));
        Assert.False(Mid360Bridge.ShouldBindWildcardBroadcastDiscovery(ephemeral: false, IPAddress.Parse("172.22.16.1"), isWindows: true));
        Assert.True(Mid360Bridge.ShouldBindWildcardBroadcastDiscovery(ephemeral: false, IPAddress.Parse("192.168.1.10"), isWindows: false));

        // The policy matrix covers fixed ports. Use kernel-assigned loopback
        // ports for the real exchange so a reserved UDP range cannot break it.
        var feed = new Mid360Feed();
        using var bridge = new Mid360Bridge(
            feed,
            count: 1,
            target: IPAddress.Loopback,
            local: IPAddress.Loopback,
            ephemeral: true,
            ownsSource: true);

        Assert.False(bridge.BroadcastListening);
        Assert.Null(bridge.BroadcastDiscoveryEndpoint);
        Assert.Equal(IPAddress.Loopback, bridge.DiscoveryEndpoint(0).Address);
        Assert.Equal(IPAddress.Loopback, bridge.CommandEndpoint(0).Address);
        int[] ports = [bridge.DiscoveryPort, bridge.CommandPort, bridge.StatePort, bridge.PointPort, bridge.ImuPort];
        Assert.All(ports, p => Assert.InRange(p, 1, 65535));
        Assert.Equal(ports.Length, ports.Distinct().Count());

        // Send a standards-compliant Livox Ethernet v0 0x0000 discovery request directly to the loopback discovery socket.
        var req = new byte[24];
        req[0] = 0xAA;
        BinaryPrimitives.WriteUInt16LittleEndian(req.AsSpan(2, 2), (ushort)req.Length);
        BinaryPrimitives.WriteUInt32LittleEndian(req.AsSpan(4, 4), 1u);
        BinaryPrimitives.WriteUInt16LittleEndian(req.AsSpan(8, 2), 0x0000);
        BinaryPrimitives.WriteUInt16LittleEndian(req.AsSpan(18, 2), Mid360Protocol.Crc16(req.AsSpan(0, 18)));
        BinaryPrimitives.WriteUInt32LittleEndian(req.AsSpan(20, 4), Mid360Protocol.Crc32(ReadOnlySpan<byte>.Empty));

        using var probe = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        await probe.SendAsync(req, bridge.DiscoveryEndpoint(0));

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        var ack = await probe.ReceiveAsync(cts.Token);
        Assert.True(ack.Buffer.Length >= 48);
        Assert.Equal((byte)0xAA, ack.Buffer[0]);
        Assert.Equal(0x0000, BinaryPrimitives.ReadUInt16LittleEndian(ack.Buffer.AsSpan(8, 2)));
        Assert.Equal((byte)1, ack.Buffer[10]); // ACK
        Assert.Equal((byte)0, ack.Buffer[24]); // ret_code == 0
        Assert.Equal((byte)9, ack.Buffer[25]); // MID-360 dev_type
        Assert.Equal(bridge.CommandPort, BinaryPrimitives.ReadUInt16LittleEndian(ack.Buffer.AsSpan(46, 2)));
    }

    [Fact]
    public async Task EngineWs_SmldBinaryFeed_StreamsRealMid360UdpAndMeasuresRealRate_AndRefereeSyncRelays()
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

        using var ws1 = new ClientWebSocket();
        await ws1.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(ws1, "h1", "engine.hello", new EngineHelloPayload(1, "0.13.0", "ctrl-1", "browser", "Main"));
        _ = await ReceiveTypeAsync(ws1, "engine.welcome");

        using var ws2 = new ClientWebSocket();
        await ws2.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(ws2, "h2", "engine.hello", new EngineHelloPayload(1, "0.13.0", "follow-2", "browser", "Follower"));
        _ = await ReceiveTypeAsync(ws2, "engine.welcome");

        // Enable MID-360 UDP bridge aimed at our ephemeral UDP receiver
        await SendEnvelopeAsync(ws1, "cfg-mid360", "sensors.configure", new SensorsConfigurePayload(
            Mid360UdpEnabled: true,
            Mid360TargetHost: "127.0.0.1",
            Mid360TargetPort: udpPort));

        var statusEnv = await ReceiveTypeAsync(ws1, "sensors.status", e => e.Id == "cfg-mid360");
        var status = statusEnv.Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.True(status.Mid360UdpEnabled);
        Assert.Equal(udpPort, status.Mid360TargetPort);
        // Must NOT return fake 200_000 before any real points are streamed!
        Assert.Equal(0, status.Mid360PointsPerSec);

        // Push a real SMLD binary point-cloud frame over WebSocket
        var pts = new Mid360Point[64];
        for (int i = 0; i < pts.Length; i++)
            pts[i] = new Mid360Point(2.0f, 1.0f, 0.5f, Reflectivity: 120, Tag: 0);
        var smldBytes = Mid360BinaryFrameParser.Encode(0, 10_000_000_000UL, 1, pts, includeReflectivity: true);
        await ws1.SendAsync(smldBytes, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        var received = await udpReceiver.ReceiveAsync(cts.Token);
        Assert.Equal(Mid360Protocol.DataHeader + 64 * 14, received.Buffer.Length);
        var expectedCrc = Mid360Protocol.Crc32(received.Buffer.AsSpan(28));
        Assert.Equal(expectedCrc, BinaryPrimitives.ReadUInt32LittleEndian(received.Buffer.AsSpan(24, 4)));

        var deadline = DateTime.UtcNow.AddSeconds(2);
        while (server.Session.GetSensorsStatus().Mid360PointsPerSec <= 0 && DateTime.UtcNow < deadline)
            await Task.Delay(15);
        Assert.True(server.Session.GetSensorsStatus().Mid360PointsPerSec > 0);

        // Verify frontend-authoritative sim.refereeSync relays cleanly to follower
        var frontendMatch = new MatchSnapshotDto(
            Sequence: 42,
            ResetSequence: 1,
            ArenaId: "rmuc2027_7v7",
            Stage: 4,
            PhaseRemainingSeconds: 315.5,
            ElapsedSeconds: 104.5,
            RedGold: 450,
            BlueGold: 300,
            RedBaseHp: 9800,
            BlueBaseHp: 10000,
            RedOutpostHp: 1000,
            BlueOutpostHp: 500,
            RedScore: 1,
            BlueScore: 0,
            RedControl: 120,
            BlueControl: 90,
            WinnerTeam: 0,
            WinReasonCode: 0,
            CurrentRound: 1,
            TotalRounds: 1,
            Robots: [],
            Territories: [],
            Rune: new MatchRuneSnapshotDto(0.5, 1, 0, 0, 0, 0, 0, 0, false, false),
            CustomUiGraphics: [],
            MuzzleSpeedMps: 25.0);

        await SendEnvelopeAsync(ws1, null, "sim.refereeSync", frontendMatch);
        var relayedPush = (await ReceiveTypeAsync(ws2, "engine.statePush", e =>
            e.Payload.TryGetProperty("match", out var m) && m.GetProperty("sequence").GetInt64() == 42))
            .Payload.Deserialize<EngineStatePushPayload>(EngineJson.Options)!;
        Assert.NotNull(relayedPush.Match);
        Assert.Equal(450, relayedPush.Match!.RedGold);
        Assert.Equal(9800, relayedPush.Match.RedBaseHp);

        await ws1.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
        await ws2.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public void McuRefereeLink_EncodesValidUartFramesWithoutBackendRefereeEngine()
    {
        var link = new RefereeLink("uart", "board0", "usart6");
        var serial = new List<SerialPacket>();
        var can = new List<BusFrame>();

        link.Update(new RefereeState { RobotId = 3, Hp = 200, PowerLimitW = 60, HeatLimit = 100 }, 1_000_000, serial, can);
        link.TriggerHit(armorId: 2, reason: 0, nowUs: 1_050_000);
        link.Update(new RefereeState { RobotId = 3, Hp = 190, PowerLimitW = 60, HeatLimit = 100 }, 1_100_000, serial, can);

        Assert.NotEmpty(serial);
        var allBytes = serial.SelectMany(p => p.Data).ToArray();
        Assert.True(allBytes.Length >= 9);
        Assert.Equal((byte)0xA5, allBytes[0]);
        Assert.Equal(ComputeRmCrc8(allBytes.AsSpan(0, 4)), allBytes[4]);
        int dataLen = BinaryPrimitives.ReadUInt16LittleEndian(allBytes.AsSpan(1, 2));
        int frameLen = 9 + dataLen;
        Assert.True(allBytes.Length >= frameLen);
        ushort expectedCrc16 = ComputeRmCrc16(allBytes.AsSpan(0, frameLen - 2));
        ushort actualCrc16 = BinaryPrimitives.ReadUInt16LittleEndian(allBytes.AsSpan(frameLen - 2, 2));
        Assert.Equal(expectedCrc16, actualCrc16);
    }

    private static byte ComputeRmCrc8(ReadOnlySpan<byte> bytes)
    {
        int crc = 0xff;
        foreach (byte value in bytes)
        {
            crc ^= value;
            for (int bit = 0; bit < 8; bit++) crc = (crc >> 1) ^ ((crc & 1) * 0x8c);
        }
        return (byte)crc;
    }

    private static ushort ComputeRmCrc16(ReadOnlySpan<byte> bytes)
    {
        int crc = 0xffff;
        foreach (byte value in bytes)
        {
            crc ^= value;
            for (int bit = 0; bit < 8; bit++) crc = (crc >> 1) ^ ((crc & 1) * 0x8408);
        }
        return (ushort)crc;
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
