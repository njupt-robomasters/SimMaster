using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class LanWebServerHostTests : IDisposable
{
    private readonly string _tempRoot;

    public LanWebServerHostTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"lanweb-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Fact]
    public async Task DefaultOff_ToggleOnPort0_ServesStaticNoCacheAndWs_ThenToggleOff()
    {
        var webDir = Path.Combine(_tempRoot, "dist-web");
        var assetsDir = Path.Combine(webDir, "assets");
        var logsDir = Path.Combine(_tempRoot, "logs");
        Directory.CreateDirectory(assetsDir);
        Directory.CreateDirectory(logsDir);

        await File.WriteAllTextAsync(Path.Combine(webDir, "index.html"), "<!doctype html><html><body>SimMaster Web</body></html>");
        await File.WriteAllTextAsync(Path.Combine(assetsDir, "manifest.json"), """{"version":"0.13.0","files":[]}""");

        using var logger = new RollingLogger(logsDir, SimMaster.Core.LogLevel.Info, componentName: "Test", filePrefix: "Test");
        var logBuf = new RollingLogBuffer(128);

        var wsReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var host = new LanWebServerHost(
            webDir,
            assetsDir,
            async (ws, _, ct) =>
            {
                wsReady.TrySetResult();
                var buf = new byte[128];
                while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
                {
                    var res = await ws.ReceiveAsync(buf, ct);
                    if (res.MessageType == WebSocketMessageType.Close)
                    {
                        await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "ok", CancellationToken.None);
                        break;
                    }
                }
            },
            logger,
            logBuf);

        // Strictly OFF by default
        var initial = host.GetStatus();
        Assert.False(initial.Enabled);
        Assert.Equal(0, initial.Port);
        Assert.Empty(initial.Urls);
        Assert.Equal(0, initial.ConnectedClients);

        // Toggle ON using random ephemeral port 0
        var onStatus = await host.ToggleAsync(enabled: true, requestedPort: 0);
        Assert.True(onStatus.Enabled);
        Assert.True(onStatus.Port > 0);
        Assert.NotEmpty(onStatus.Urls);
        Assert.All(onStatus.Urls, u => Assert.Contains($":{onStatus.Port}", u));

        using var http = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{onStatus.Port}") };

        // Verify root / and /index.html served with no-cache + CORS + PNA
        var rootResp = await http.GetAsync("/");
        Assert.Equal(HttpStatusCode.OK, rootResp.StatusCode);
        Assert.Contains("SimMaster Web", await rootResp.Content.ReadAsStringAsync());
        Assert.Contains("no-cache", rootResp.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);

        var idxResp = await http.GetAsync("/index.html");
        Assert.Equal(HttpStatusCode.OK, idxResp.StatusCode);
        Assert.Contains("SimMaster Web", await idxResp.Content.ReadAsStringAsync());
        Assert.Contains("no-cache", idxResp.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("true", idxResp.Headers.GetValues("Access-Control-Allow-Private-Network").First());
        Assert.Equal("*", idxResp.Headers.GetValues("Access-Control-Allow-Origin").First());

        // Verify SPA fallback route serves index.html and path traversal is blocked
        var spaResp = await http.GetAsync("/lobby/room/123456");
        Assert.Equal(HttpStatusCode.OK, spaResp.StatusCode);
        Assert.Contains("SimMaster Web", await spaResp.Content.ReadAsStringAsync());

        var traversalResp = await http.GetAsync("/..%2F..%2Fsecret.txt");
        Assert.Equal(HttpStatusCode.NotFound, traversalResp.StatusCode);

        // Verify manifest.json served with strict no-cache, no-store, must-revalidate
        var manifestResp = await http.GetAsync("/assets/manifest.json");
        Assert.Equal(HttpStatusCode.OK, manifestResp.StatusCode);
        var manifestCacheControl = manifestResp.Headers.CacheControl?.ToString() ?? string.Empty;
        Assert.Contains("no-cache", manifestCacheControl, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("no-store", manifestCacheControl, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("must-revalidate", manifestCacheControl, StringComparison.OrdinalIgnoreCase);

        // Verify /ws gateway accepts connection and Toggle OFF cleanly terminates active WS without hanging
        var wsDisconnected = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using (var wsClient = new ClientWebSocket())
        {
            await wsClient.ConnectAsync(new Uri($"ws://127.0.0.1:{onStatus.Port}/ws"), CancellationToken.None);
            await wsReady.Task.WaitAsync(TimeSpan.FromSeconds(3));
            Assert.Equal(1, host.GetStatus().ConnectedClients);

            // Toggle OFF cleanly stops server even while a LAN WS client is still connected
            var offStatus = await host.ToggleAsync(enabled: false);
            Assert.False(offStatus.Enabled);
            Assert.Equal(0, offStatus.Port);
            Assert.Empty(offStatus.Urls);
            wsDisconnected.TrySetResult();
        }
        await wsDisconnected.Task;
    }

    [Fact]
    public void VirtualInterfacesAndFakeLanIps_AreFilteredOutFromLanUrls()
    {
        Assert.True(LanWebServerHost.IsVirtualInterface("vEthernet (WSL (Hyper-V firewall))", "Hyper-V Virtual Ethernet Adapter"));
        Assert.True(LanWebServerHost.IsVirtualInterface("VMware Network Adapter VMnet8", "VMware Virtual Ethernet"));
        Assert.True(LanWebServerHost.IsVirtualInterface("Mihomo", "Clash Tunnel"));
        Assert.True(LanWebServerHost.IsVirtualInterface("Tailscale", "Tailscale Tunnel"));
        Assert.True(LanWebServerHost.IsVirtualInterface("docker0", "Docker Bridge"));
        Assert.False(LanWebServerHost.IsVirtualInterface("WLAN", "Intel(R) Wi-Fi 6E AX211 160MHz"));
        Assert.False(LanWebServerHost.IsVirtualInterface("Ethernet", "Realtek PCIe GbE Family Controller"));

        Assert.True(LanWebServerHost.IsNonLanIpv4(IPAddress.Loopback));
        Assert.True(LanWebServerHost.IsNonLanIpv4(IPAddress.Parse("169.254.12.34")));
        Assert.True(LanWebServerHost.IsNonLanIpv4(IPAddress.Parse("198.18.0.1")));
        Assert.False(LanWebServerHost.IsNonLanIpv4(IPAddress.Parse("192.168.1.50")));
        Assert.False(LanWebServerHost.IsNonLanIpv4(IPAddress.Parse("10.0.0.12")));
    }

    [Fact]
    public async Task LanRoomProtocol_ProbeReturnsRoomInfo_AndBinaryProto3RelaysBetweenPeersWithoutSenderEcho()
    {
        var webDir = Path.Combine(_tempRoot, "dist-web-room");
        var logsDir = Path.Combine(_tempRoot, "logs-room");
        Directory.CreateDirectory(webDir);
        Directory.CreateDirectory(logsDir);

        using var logger = new RollingLogger(logsDir, SimMaster.Core.LogLevel.Info, componentName: "Test", filePrefix: "Test");
        var logBuf = new RollingLogBuffer(128);

        var leakedIntoEngineWsHandler = 0;
        await using var host = new LanWebServerHost(
            webDir,
            null,
            async (ws, _, ct) =>
            {
                var buf = new byte[4096];
                while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
                {
                    var res = await ws.ReceiveAsync(buf, ct);
                    if (res.MessageType == WebSocketMessageType.Close)
                        break;
                    Interlocked.Increment(ref leakedIntoEngineWsHandler);
                }
            },
            logger,
            logBuf);

        var onStatus = await host.ToggleAsync(enabled: true, requestedPort: 0);
        Assert.True(onStatus.Enabled);
        Assert.True(onStatus.Port > 0);

        using var peerA = new ClientWebSocket();
        using var peerB = new ClientWebSocket();

        // Peer A connects on dedicated /lan-room; Peer B connects on /ws (LanWsClient default path).
        await peerA.ConnectAsync(new Uri($"ws://127.0.0.1:{onStatus.Port}/lan-room"), CancellationToken.None);
        await peerB.ConnectAsync(new Uri($"ws://127.0.0.1:{onStatus.Port}/ws"), CancellationToken.None);

        // 1. Peer A sends lan.probe -> receives lan.roomInfo immediately.
        await SendTextAsync(peerA, """{"type":"lan.probe"}""");
        var probeRespA = await ReceiveMessageAsync(peerA);
        Assert.Equal(WebSocketMessageType.Text, probeRespA.Type);
        using (var doc = JsonDocument.Parse(probeRespA.Data))
        {
            Assert.Equal("lan.roomInfo", doc.RootElement.GetProperty("type").GetString());
            var payload = doc.RootElement.GetProperty("payload");
            Assert.Equal("lan-host", payload.GetProperty("hostPeerId").GetString());
            Assert.Equal("rmuc2027_7v7", payload.GetProperty("arenaId").GetString());
            Assert.Equal(EngineProtocolConstants.EngineVersion, payload.GetProperty("appVersion").GetString());
            Assert.Equal("lan-ws", payload.GetProperty("source").GetString());
            Assert.Equal(onStatus.Port, payload.GetProperty("lanPort").GetInt32());
            Assert.True(payload.GetProperty("playerCount").GetInt32() >= 1);
            Assert.True(payload.GetProperty("memberCount").GetInt32() >= 1);
        }

        // 2. Peer B sends lan.probe on /ws -> transparently demuxed to LAN room & receives lan.roomInfo with 2 peers.
        await SendTextAsync(peerB, """{"type":"lan.probe"}""");
        var probeRespB = await ReceiveMessageAsync(peerB);
        Assert.Equal(WebSocketMessageType.Text, probeRespB.Type);
        using (var doc = JsonDocument.Parse(probeRespB.Data))
        {
            Assert.Equal("lan.roomInfo", doc.RootElement.GetProperty("type").GetString());
            var payload = doc.RootElement.GetProperty("payload");
            Assert.Equal(2, payload.GetProperty("playerCount").GetInt32());
            Assert.Equal(2, payload.GetProperty("memberCount").GetInt32());
            Assert.Equal("0.13.0", payload.GetProperty("appVersion").GetString());
        }

        // 3. Peer B sends lan.ping -> receives lan.pong with matching timestampMs.
        await SendTextAsync(peerB, """{"type":"lan.ping","payload":{"timestampMs":987654321}}""");
        var pongRespB = await ReceiveMessageAsync(peerB);
        Assert.Equal(WebSocketMessageType.Text, pongRespB.Type);
        using (var doc = JsonDocument.Parse(pongRespB.Data))
        {
            Assert.Equal("lan.pong", doc.RootElement.GetProperty("type").GetString());
            Assert.Equal(987654321L, doc.RootElement.GetProperty("payload").GetProperty("timestampMs").GetInt64());
        }

        // 4. Peer A sends LanWsClient binary Proto3 frame -> Peer B receives exact bytes (no echo to Peer A).
        byte[] frameFromA = [0x03, 0x00, 0x0A, 0x04, 0xDE, 0xAD, 0xBE, 0xEF];
        await peerA.SendAsync(frameFromA, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);

        var receivedByB = await ReceiveMessageAsync(peerB);
        Assert.Equal(WebSocketMessageType.Binary, receivedByB.Type);
        Assert.Equal(frameFromA, receivedByB.Data);

        // 5. Peer B sends 2-byte big-endian length-prefixed binary Proto3 frame -> Peer A receives it as its VERY NEXT message (proving zero self-echo of frameFromA).
        byte[] frameFromB = [0x00, 0x04, 0x12, 0x34, 0x56, 0x78];
        await peerB.SendAsync(frameFromB, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);

        var receivedByA = await ReceiveMessageAsync(peerA);
        Assert.Equal(WebSocketMessageType.Binary, receivedByA.Type);
        Assert.Equal(frameFromB, receivedByA.Data);

        // 6. Verify Engine RPC handler never received any LAN room probe or binary frame.
        Assert.Equal(0, Volatile.Read(ref leakedIntoEngineWsHandler));
        Assert.Equal(2, host.ConnectedLanRoomPeers);

        // 7. Close peers and verify clean peer cleanup.
        await peerA.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
        await peerB.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);

        var deadline = DateTime.UtcNow.AddSeconds(3);
        while (host.ConnectedLanRoomPeers > 0 && DateTime.UtcNow < deadline)
            await Task.Delay(15);
        Assert.Equal(0, host.ConnectedLanRoomPeers);

        var offStatus = await host.ToggleAsync(enabled: false);
        Assert.False(offStatus.Enabled);
    }

    [Fact]
    public void LanDiscoveryService_FiltersVirtualInterfaces_AndNeverOverwritesPhysicalLanIpWithVirtualOrLoopback()
    {
        var logsDir = Path.Combine(_tempRoot, "logs-mdns");
        Directory.CreateDirectory(logsDir);
        using var logger = new RollingLogger(logsDir, SimMaster.Core.LogLevel.Info, componentName: "Test", filePrefix: "Test");

        // Virtual NIC & fake-IP filter parity with LanWebServerHost
        Assert.True(MdnsCodec.IsVirtualInterface("VMware Network Adapter VMnet8", "VMware Virtual Ethernet Adapter"));
        Assert.True(MdnsCodec.IsVirtualInterface("vEthernet (WSL (Hyper-V firewall))", "Hyper-V Virtual Ethernet Adapter"));
        Assert.True(MdnsCodec.IsVirtualInterface("docker0", "Docker Bridge"));
        Assert.True(MdnsCodec.IsVirtualInterface("Mihomo", "Clash Tunnel"));
        Assert.False(MdnsCodec.IsVirtualInterface("WLAN", "Intel(R) Wi-Fi 6E AX211"));

        Assert.True(MdnsCodec.IsNonLanIpv4(IPAddress.Loopback));
        Assert.True(MdnsCodec.IsNonLanIpv4(IPAddress.Parse("198.18.0.1")));
        Assert.True(MdnsCodec.IsNonLanIpv4(IPAddress.Parse("198.19.12.34")));
        Assert.True(MdnsCodec.IsNonLanIpv4(IPAddress.Parse("169.254.10.20")));
        Assert.False(MdnsCodec.IsNonLanIpv4(IPAddress.Parse("192.168.1.50")));
        Assert.True(MdnsCodec.IsRfc1918Ipv4(IPAddress.Parse("192.168.1.50")));
        Assert.True(MdnsCodec.IsRfc1918Ipv4(IPAddress.Parse("10.10.0.4")));
        Assert.True(MdnsCodec.IsRfc1918Ipv4(IPAddress.Parse("172.16.8.2")));

        using var discovery = new LanDiscoveryService(logger, discoveryPort: 0, loopbackOnly: true);
        var virtualNicIps = new HashSet<string>(StringComparer.Ordinal) { "172.22.16.1", "192.168.184.1" };
        var t0 = DateTimeOffset.UtcNow;

        // First discovered on physical RFC1918 LAN IP
        var physical = new MdnsServiceAnnouncement(
            RoomId: "room-lan-1",
            RoomName: "Lab Scrim",
            HostIp: "192.168.1.50",
            Port: 18088,
            MapId: ArenaMapId.Arena7v7,
            Format: MatchFormat.Rmuc7v7,
            MemberCount: 1,
            HostPid: 1000,
            HasPassword: false,
            TtlSeconds: 120,
            RoomCode: "123456");
        var first = discovery.UpsertDiscoveredRoom(physical, t0, virtualNicIps);
        Assert.Equal("192.168.1.50", first.HostIp);

        // Subsequent packet from loopback MUST NOT overwrite physical HostIp (metadata still refreshes)
        var fromLoopback = physical with { HostIp = "127.0.0.1", MemberCount = 2 };
        var afterLoopback = discovery.UpsertDiscoveredRoom(fromLoopback, t0.AddMilliseconds(100), virtualNicIps);
        Assert.Equal("192.168.1.50", afterLoopback.HostIp);
        Assert.Equal(2, afterLoopback.MemberCount);

        // Subsequent packet from Clash fake-IP 198.18.0.1 MUST NOT overwrite physical HostIp
        var fromFakeIp = physical with { HostIp = "198.18.0.1", MemberCount = 3 };
        var afterFakeIp = discovery.UpsertDiscoveredRoom(fromFakeIp, t0.AddMilliseconds(200), virtualNicIps);
        Assert.Equal("192.168.1.50", afterFakeIp.HostIp);
        Assert.Equal(3, afterFakeIp.MemberCount);

        // Subsequent packet from WSL / VMware virtual NIC IP MUST NOT overwrite physical HostIp
        var fromWslVirtual = physical with { HostIp = "172.22.16.1", MemberCount = 4 };
        var afterWsl = discovery.UpsertDiscoveredRoom(fromWslVirtual, t0.AddMilliseconds(300), virtualNicIps);
        Assert.Equal("192.168.1.50", afterWsl.HostIp);
        Assert.Equal(4, afterWsl.MemberCount);

        var fromVmnet = physical with { HostIp = "192.168.184.1" };
        var afterVmnet = discovery.UpsertDiscoveredRoom(fromVmnet, t0.AddMilliseconds(400), virtualNicIps);
        Assert.Equal("192.168.1.50", afterVmnet.HostIp);

        // Conversely, a room initially heard on loopback MUST upgrade when heard on a physical RFC1918 LAN IP
        var loopFirst = physical with { RoomId = "room-lan-2", HostIp = "127.0.0.1" };
        Assert.Equal("127.0.0.1", discovery.UpsertDiscoveredRoom(loopFirst, t0, virtualNicIps).HostIp);
        var upgraded = discovery.UpsertDiscoveredRoom(loopFirst with { HostIp = "10.0.12.34" }, t0.AddMilliseconds(50), virtualNicIps);
        Assert.Equal("10.0.12.34", upgraded.HostIp);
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
        // Must report actual UsbIpServer.SerialAttached (false when no client imported CDC), NOT fake _cdcSerialEnabled!
        Assert.False(status1.CdcSerialAttached);

        // Clean protocol switch UVC -> Hikvision U3V and CDC attach/detach calls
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

    private static Task SendTextAsync(ClientWebSocket ws, string text) =>
        ws.SendAsync(Encoding.UTF8.GetBytes(text), WebSocketMessageType.Text, endOfMessage: true, CancellationToken.None);

    private static async Task<(WebSocketMessageType Type, byte[] Data)> ReceiveMessageAsync(ClientWebSocket ws)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var buf = new byte[16 * 1024];
        using var ms = new MemoryStream();
        WebSocketReceiveResult res;
        do
        {
            res = await ws.ReceiveAsync(buf, cts.Token);
            if (res.MessageType == WebSocketMessageType.Close)
                return (WebSocketMessageType.Close, []);
            ms.Write(buf, 0, res.Count);
        }
        while (!res.EndOfMessage);

        return (res.MessageType, ms.ToArray());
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

internal static class TestPaths
{
    public static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (Directory.Exists(Path.Combine(dir.FullName, "backend"))
                && Directory.Exists(Path.Combine(dir.FullName, "proto")))
            {
                return dir.FullName;
            }
            dir = dir.Parent;
        }
        return Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
    }
}
