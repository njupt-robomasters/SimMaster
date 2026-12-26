using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Engine.Services;
using SimMaster.Sensors;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class SecurityHardeningTests : IDisposable
{
    private readonly string _tempRoot;

    public SecurityHardeningTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"sec-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Fact]
    public void Sec3_ControlLeaseManager_RejectsActiveOwnerTokenCollision_AndIgnoresWrongTokenUnregister()
    {
        var lease = new ControlLeaseManager();

        Assert.True(lease.TryRegisterClient("browser-1", "browser", "Victim", "tok-victim", out var reg1));
        Assert.Equal("browser-1", reg1.ActiveControllerClientId);
        Assert.Equal(1, reg1.LeaseEpoch);

        // Different connection token claiming the same active clientId MUST be rejected cleanly!
        Assert.False(lease.TryRegisterClient("browser-1", "browser", "Attacker", "tok-attacker", out var regConflict));
        Assert.False(regConflict.LeaseChanged);
        Assert.Equal("browser-1", lease.ActiveControllerClientId);
        Assert.Equal(1, lease.LeaseEpoch);
        Assert.Equal(1, lease.ConnectedClientsCount);

        // Wrong connection token attempting to unregister MUST NOT revoke the active controller!
        var ignoredUnreg = lease.UnregisterClient("browser-1", ownerToken: "tok-attacker");
        Assert.False(ignoredUnreg.LeaseChanged);
        Assert.True(lease.IsActiveController("browser-1"));
        Assert.Equal(1, lease.ConnectedClientsCount);

        // Same connection refreshing its own hello succeeds
        Assert.True(lease.TryRegisterClient("browser-1", "browser", "Victim Refreshed", "tok-victim", out var regSame));
        Assert.False(regSame.LeaseChanged);
        Assert.Equal("Victim Refreshed", lease.GetStateForClient("browser-1").ActiveControllerLabel);

        // Explicit replaceExistingOwner (only used when prior WS socket was confirmed closed/aborted) succeeds
        Assert.True(lease.TryRegisterClient("browser-1", "browser", "Reconnected", "tok-reconnect", out _, replaceExistingOwner: true));
        Assert.True(lease.IsActiveController("browser-1"));
    }

    [Fact]
    public async Task Sec3_WsClientIdCollision_RejectedWithoutHijackingOrRevokingVictim_AndAllowsLegitimateReconnectAndTakeover()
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

        // 1. Victim connects and acquires active controller lease as "browser-1"
        using var victimWs = new ClientWebSocket();
        await victimWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(victimWs, "v-hello", "engine.hello", new EngineHelloPayload(1, "0.13.0", "browser-1", "browser", "Victim Tab"));
        var victimWelcome = (await ReceiveTypeAsync(victimWs, "engine.welcome", e => e.Id == "v-hello"))
            .Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        Assert.True(victimWelcome.Lease.IsSelfActiveController);
        Assert.Equal("browser-1", victimWelcome.Lease.ActiveControllerClientId);
        Assert.Equal(1, victimWelcome.Lease.LeaseEpoch);

        // 2. Attacker opens a second WS and sends engine.hello with colliding clientId "browser-1"
        using (var attackerWs = new ClientWebSocket())
        {
            await attackerWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
            await SendEnvelopeAsync(attackerWs, "a-hello", "engine.hello", new EngineHelloPayload(1, "0.13.0", "browser-1", "browser", "Attacker"));

            var errEnv = await ReceiveTypeAsync(attackerWs, "engine.error", e => e.Id == "a-hello");
            var err = errEnv.Payload.Deserialize<EngineErrorPayload>(EngineJson.Options)!;
            Assert.Equal("CLIENT_ID_CONFLICT", err.Code);

            // Attacker MUST NOT be active controller -> privileged command rejected!
            await SendEnvelopeAsync(attackerWs, "a-priv", "render.simRenderConfigure", new EngineSimRenderConfigurePayload(false, 1280, 720));
            var rejected = await ReceiveTypeAsync(attackerWs, "control.rejected", e => e.Id == "a-priv");
            Assert.Equal("a-priv", rejected.Id);

            // Victim's connection mapping MUST still be intact (victim still receives replies!)
            await SendEnvelopeAsync(victimWs, "v-ping", "engine.ping", new { });
            var pong = await ReceiveTypeAsync(victimWs, "engine.pong", e => e.Id == "v-ping");
            Assert.Equal("v-ping", pong.Id);

            await attackerWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
        }

        // Brief settle so attacker finally block completes
        await Task.Delay(50);

        // 3. Disconnecting the colliding attacker MUST NOT revoke victim's lease!
        Assert.True(server.Session.LeaseManager.IsActiveController("browser-1"));
        Assert.Equal(1, server.Session.LeaseManager.ConnectedClientsCount);
        Assert.Equal(1, server.Session.LeaseManager.LeaseEpoch);

        // 4. Legitimate follower with unique clientId joins and performs explicit control.takeover
        using var followerWs = new ClientWebSocket();
        await followerWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(followerWs, "f-hello", "engine.hello", new EngineHelloPayload(1, "0.13.0", "electron-2", "electron", "Desktop"));
        var fWelcome = (await ReceiveTypeAsync(followerWs, "engine.welcome", e => e.Id == "f-hello"))
            .Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        Assert.False(fWelcome.Lease.IsSelfActiveController);
        Assert.Equal("browser-1", fWelcome.Lease.ActiveControllerClientId);

        await SendEnvelopeAsync(followerWs, "f-take", "control.takeover", new EngineControlTakeoverReq("electron-2", "explicit-takeover"));
        var fLease = (await ReceiveTypeAsync(followerWs, "control.leaseChanged", e => e.Payload.GetProperty("leaseEpoch").GetInt64() >= 2))
            .Payload.Deserialize<ControlLeaseStateDto>(EngineJson.Options)!;
        Assert.True(fLease.IsSelfActiveController);
        Assert.Equal("electron-2", fLease.ActiveControllerClientId);

        // 5. Legitimate reconnect: close victimWs, then reconnect a new socket with "browser-1" -> MUST succeed cleanly!
        await victimWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "refresh", CancellationToken.None);
        await Task.Delay(60);

        using var reconnectedWs = new ClientWebSocket();
        await reconnectedWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(reconnectedWs, "r-hello", "engine.hello", new EngineHelloPayload(1, "0.13.0", "browser-1", "browser", "Reconnected Tab"));
        var rWelcome = (await ReceiveTypeAsync(reconnectedWs, "engine.welcome", e => e.Id == "r-hello"))
            .Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        Assert.False(rWelcome.Lease.IsSelfActiveController);
        Assert.Equal("electron-2", rWelcome.Lease.ActiveControllerClientId);

        await reconnectedWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
        await followerWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public async Task Sec3_LoopbackElectronClientIdReconnect_SupersedesStaleConnectionWithoutDeadlock_WhileBlockingBrowserSpoof()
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

        // 1. First loopback Electron connection connects and acquires controller lease
        using var staleDesktopWs = new ClientWebSocket();
        await staleDesktopWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(
            staleDesktopWs,
            "e1-hello",
            "engine.hello",
            new EngineHelloPayload(1, "0.13.0", "cli_desktop_race", "electron", "SimMaster Desktop"));
        var w1 = (await ReceiveTypeAsync(staleDesktopWs, "engine.welcome", e => e.Id == "e1-hello"))
            .Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        Assert.True(w1.Lease.IsSelfActiveController);

        // 2. While staleDesktopWs is still open, a second loopback Electron socket reconnects with the SAME clientId -> cleanly supersedes!
        using var freshDesktopWs = new ClientWebSocket();
        await freshDesktopWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(
            freshDesktopWs,
            "e2-hello",
            "engine.hello",
            new EngineHelloPayload(1, "0.13.0", "cli_desktop_race", "electron", "SimMaster Desktop"));
        var w2 = (await ReceiveTypeAsync(freshDesktopWs, "engine.welcome", e => e.Id == "e2-hello"))
            .Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        Assert.True(w2.Lease.IsSelfActiveController);
        Assert.Equal("cli_desktop_race", w2.Lease.ActiveControllerClientId);

        // 3. Verify freshDesktopWs stays healthy even after staleDesktopWs finishes closing
        await Task.Delay(80);
        await SendEnvelopeAsync(freshDesktopWs, "e2-ping", "engine.ping", new { });
        var pong = await ReceiveTypeAsync(freshDesktopWs, "engine.pong", e => e.Id == "e2-ping");
        Assert.Equal("e2-ping", pong.Id);
        Assert.True(server.Session.LeaseManager.IsActiveController("cli_desktop_race"));

        // 4. A browser client claiming the same Electron clientId MUST STILL be rejected with CLIENT_ID_CONFLICT!
        using (var browserSpoofWs = new ClientWebSocket())
        {
            await browserSpoofWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
            await SendEnvelopeAsync(
                browserSpoofWs,
                "b-hello",
                "engine.hello",
                new EngineHelloPayload(1, "0.13.0", "cli_desktop_race", "browser", "Browser Spoof"));
            var errEnv = await ReceiveTypeAsync(browserSpoofWs, "engine.error", e => e.Id == "b-hello");
            var err = errEnv.Payload.Deserialize<EngineErrorPayload>(EngineJson.Options)!;
            Assert.Equal("CLIENT_ID_CONFLICT", err.Code);
            await browserSpoofWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
        }

        await freshDesktopWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public async Task Sec4_ReadOnlyFollowerAndUnauthenticatedSocket_RejectedOnBinarySmicSmldAndNetRelayFrame()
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

        // Active controller ws1 enables camera + MID-360 UDP bridge
        using var controllerWs = new ClientWebSocket();
        await controllerWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(controllerWs, "c-hello", "engine.hello", new EngineHelloPayload(1, "0.13.0", "ctrl-1", "browser", "Controller"));
        _ = await ReceiveTypeAsync(controllerWs, "engine.welcome", e => e.Id == "c-hello");

        await SendEnvelopeAsync(controllerWs, "c-cfg", "sensors.configure", new SensorsConfigurePayload(
            Enabled: true,
            CameraMode: "uvc-mjpeg",
            CameraWidth: 64,
            CameraHeight: 64,
            CameraFps: 30,
            UsbipPort: 0,
            Mid360UdpEnabled: true,
            Mid360TargetHost: "127.0.0.1",
            Mid360TargetPort: udpPort));
        _ = await ReceiveTypeAsync(controllerWs, "sensors.status", e => e.Id == "c-cfg");

        // Follower ws2
        using var followerWs = new ClientWebSocket();
        await followerWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(followerWs, "f-hello", "engine.hello", new EngineHelloPayload(1, "0.13.0", "follower-2", "browser", "Follower"));
        _ = await ReceiveTypeAsync(followerWs, "engine.welcome", e => e.Id == "f-hello");

        // Unauthenticated socket wsAnon (never sent engine.hello)
        using var anonWs = new ClientWebSocket();
        await anonWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);

        var rgba = new byte[64 * 64 * 4];
        var smicPkt = SmicFrameParser.Encode(SmicCodec.Rgba8, 64, 64, 1_000_000UL, 1, rgba);
        var smldPkt = Mid360BinaryFrameParser.Encode(0, 2_000_000UL, 1, [new Mid360Point(1f, 1f, 0.5f, 120, 0)], includeReflectivity: true);
        var relayPayload = new EngineNetRelayPayload("*", 3, Convert.ToBase64String(Encoding.UTF8.GetBytes("spoofed")));

        // Follower attempts SMIC, SMLD, and net.relayFrame -> ALL rejected with control.rejected!
        await followerWs.SendAsync(smicPkt, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);
        var fSmicRej = (await ReceiveTypeAsync(followerWs, "control.rejected")).Payload.Deserialize<ControlRejectedPayload>(EngineJson.Options)!;
        Assert.Equal("binary.smic", fSmicRej.RequestType);

        await followerWs.SendAsync(smldPkt, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);
        var fSmldRej = (await ReceiveTypeAsync(followerWs, "control.rejected")).Payload.Deserialize<ControlRejectedPayload>(EngineJson.Options)!;
        Assert.Equal("binary.smld", fSmldRej.RequestType);

        await SendEnvelopeAsync(followerWs, "f-relay", "net.relayFrame", relayPayload);
        var fRelayRejEnv = await ReceiveTypeAsync(followerWs, "control.rejected", e => e.Id == "f-relay");
        var fRelayRej = fRelayRejEnv.Payload.Deserialize<ControlRejectedPayload>(EngineJson.Options)!;
        Assert.Equal("net.relayFrame", fRelayRej.RequestType);

        // Unauthenticated socket attempts SMIC, SMLD, and net.relayFrame -> ALL rejected!
        await anonWs.SendAsync(smicPkt, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);
        _ = await ReceiveTypeAsync(anonWs, "control.rejected");
        await anonWs.SendAsync(smldPkt, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);
        _ = await ReceiveTypeAsync(anonWs, "control.rejected");
        await SendEnvelopeAsync(anonWs, "anon-relay", "net.relayFrame", relayPayload);
        _ = await ReceiveTypeAsync(anonWs, "control.rejected", e => e.Id == "anon-relay");

        await Task.Delay(50);
        Assert.Equal(0, server.Session.CameraBridge.GetStats().TotalFrames);
        Assert.Equal(0, server.Session.RelayedFrames);
        Assert.Equal(0, udpReceiver.Available);

        // Active controller CAN still send SMIC, SMLD, and net.relayFrame cleanly!
        await controllerWs.SendAsync(smicPkt, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);
        await controllerWs.SendAsync(smldPkt, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);
        await SendEnvelopeAsync(controllerWs, null, "net.relayFrame", new EngineNetRelayPayload("follower-2", 3, Convert.ToBase64String(Encoding.UTF8.GetBytes("legit"))));

        var relayed = (await ReceiveTypeAsync(followerWs, "net.relayFrame")).Payload.Deserialize<EngineNetRelayPayload>(EngineJson.Options)!;
        Assert.Equal("ctrl-1", relayed.PeerId);

        using var udpCts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        var udpPkt = await udpReceiver.ReceiveAsync(udpCts.Token);
        Assert.True(udpPkt.Buffer.Length > 0);

        var deadline = DateTime.UtcNow.AddSeconds(2);
        while (server.Session.CameraBridge.GetStats().DecodedFrames < 1 && DateTime.UtcNow < deadline)
            await Task.Delay(15);
        Assert.Equal(1, server.Session.CameraBridge.GetStats().DecodedFrames);
        Assert.Equal(1, server.Session.RelayedFrames);

        await anonWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
        await followerWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
        await controllerWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public async Task Conc1_SensorsBridgeCoordinator_ConcurrentConfigureAndDisposeAsync_NeverThrowsOrLeaks()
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
        var assets = EngineAssetLocator.DiscoverAssets(options.AssetsDir);
        var defaultProfile = EngineAssetLocator.ResolveDefaultProfileId(assets);

        for (int round = 0; round < 5; round++)
        {
            var coordinator = new SensorsBridgeCoordinator(options, assets, (_, _) => { }, (_, _) => { });
            var cfgTask1 = coordinator.HandleConfigureAsync(
                "ctrl-1",
                new SensorsConfigurePayload(
                    Enabled: true,
                    CameraMode: "uvc-mjpeg",
                    CameraWidth: 128,
                    CameraHeight: 96,
                    CameraFps: 30,
                    UsbipPort: 0,
                    Mid360UdpEnabled: true,
                    Mid360TargetHost: "127.0.0.1",
                    Mid360TargetPort: 56301),
                defaultProfile,
                reqId: $"r-{round}-1",
                messenger: null);

            var cfgTask2 = coordinator.HandleConfigureAsync(
                "ctrl-1",
                new SensorsConfigurePayload(Enabled: true, UsbipPort: 0, Mid360UdpEnabled: true),
                defaultProfile,
                reqId: $"r-{round}-2",
                messenger: null);

            var disposeTask = coordinator.DisposeAsync().AsTask();

            await Task.WhenAll(cfgTask1, cfgTask2, disposeTask);

            // Idempotent second DisposeAsync + post-dispose handler calls must never throw or allocate resources!
            await coordinator.DisposeAsync();
            await coordinator.HandleConfigureAsync(
                "ctrl-1",
                new SensorsConfigurePayload(Enabled: true, UsbipPort: 0, Mid360UdpEnabled: true),
                defaultProfile,
                reqId: $"r-{round}-post",
                messenger: null);

            var rgba = new byte[64 * 64 * 4];
            var smic = SmicFrameParser.Encode(SmicCodec.Rgba8, 64, 64, 1_000UL, 1, rgba);
            await coordinator.HandleBinaryFrameAsync("ctrl-1", smic, messenger: null);

            var finalStatus = coordinator.GetStatus();
            Assert.False(finalStatus.UsbipListening);
            Assert.False(finalStatus.Mid360UdpEnabled);
            Assert.Null(coordinator.Mid360Bridge);
            Assert.Null(coordinator.Mid360Feed);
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
