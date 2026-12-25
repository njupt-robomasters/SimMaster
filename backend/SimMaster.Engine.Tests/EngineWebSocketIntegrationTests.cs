using System.Net;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class EngineWebSocketIntegrationTests : IDisposable
{
    private readonly string _tempRoot;

    public EngineWebSocketIntegrationTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"ws-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Fact]
    public async Task HealthAndWsLifecycle_HelloWelcome_TakeoverSeamless_SmicBinary_LanToggle_LogsBundle()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var webDist = Path.Combine(_tempRoot, "dist-web");
        Directory.CreateDirectory(webDist);
        await File.WriteAllTextAsync(Path.Combine(webDist, "index.html"), "<html>SimMaster</html>");

        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            WebDistDir = webDist,
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();
        Assert.True(server.BoundPort > 0);

        // 1. Verify GET /health and OPTIONS PNA preflight headers
        using var http = new HttpClient { BaseAddress = new Uri(server.BaseHttpUrl) };
        var healthResp = await http.GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, healthResp.StatusCode);
        Assert.Equal("true", healthResp.Headers.GetValues("Access-Control-Allow-Private-Network").First());
        Assert.Equal("*", healthResp.Headers.GetValues("Access-Control-Allow-Origin").First());

        var health = JsonSerializer.Deserialize<HealthResponseDto>(
            await healthResp.Content.ReadAsStringAsync(), EngineJson.Options);
        Assert.NotNull(health);
        Assert.True(health!.Ok);
        Assert.Equal("0.13.0", health.EngineVersion);
        Assert.Equal(Environment.ProcessId, health.Pid);
        Assert.Equal(1, health.ProtocolVersion);
        Assert.Equal(server.BoundPort, health.Port);

        using var preflightReq = new HttpRequestMessage(HttpMethod.Options, "/health");
        var preflightResp = await http.SendAsync(preflightReq);
        Assert.Equal(HttpStatusCode.NoContent, preflightResp.StatusCode);
        Assert.Equal("true", preflightResp.Headers.GetValues("Access-Control-Allow-Private-Network").First());

        // 2. Client 1 connects -> hello -> welcome (automatically ActiveController, LAN web server OFF)
        using var ws1 = new ClientWebSocket();
        await ws1.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);

        await SendEnvelopeAsync(ws1, "req-1", "engine.hello", new EngineHelloPayload(
            ProtocolVersion: 1,
            AppVersion: "0.13.0",
            ClientId: "browser-1",
            ClientKind: "browser",
            ClientLabel: "Chrome Main"));

        var welcome1Env = await ReceiveTypeAsync(ws1, "engine.welcome");
        Assert.Equal("req-1", welcome1Env.Id);
        var welcome1 = welcome1Env.Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        Assert.Equal(1, welcome1.ProtocolVersion);
        Assert.Equal("0.13.0", welcome1.EngineVersion);
        Assert.True(welcome1.Capabilities.LocalEngineConnected);
        Assert.True(welcome1.Lease.IsSelfActiveController);
        Assert.Equal("browser-1", welcome1.Lease.ActiveControllerClientId);
        Assert.Equal(1, welcome1.Lease.LeaseEpoch);
        Assert.False(welcome1.LanWebServer.Enabled);
        Assert.NotEmpty(welcome1.Gpus);

        // Client 1 enables sensors (USB/IP on ephemeral port 0) so we verify takeover does NOT interrupt it!
        await SendEnvelopeAsync(ws1, "req-sens", "sensors.configure", new SensorsConfigurePayload(
            Enabled: true,
            CameraMode: "uvc-mjpeg",
            CameraWidth: 128,
            CameraHeight: 96,
            CameraFps: 60,
            UsbipPort: 0));

        var sensStatusEnv = await ReceiveTypeAsync(ws1, "sensors.status");
        var sensStatus = sensStatusEnv.Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.True(sensStatus.Enabled);
        Assert.True(sensStatus.UsbipListening);
        var originalUsbipPort = sensStatus.UsbipPort;
        Assert.True(originalUsbipPort > 0);

        // 3. Client 2 connects -> joins in read-only follower mode
        using var ws2 = new ClientWebSocket();
        await ws2.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);

        await SendEnvelopeAsync(ws2, "req-2", "engine.hello", new EngineHelloPayload(
            ProtocolVersion: 1,
            AppVersion: "0.13.0",
            ClientId: "electron-2",
            ClientKind: "electron",
            ClientLabel: "Desktop Shell"));

        var welcome2Env = await ReceiveTypeAsync(ws2, "engine.welcome");
        var welcome2 = welcome2Env.Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        Assert.False(welcome2.Lease.IsSelfActiveController);
        Assert.Equal("browser-1", welcome2.Lease.ActiveControllerClientId);
        Assert.Equal(2, welcome2.Lease.ConnectedClientsCount);
        Assert.True(welcome2.Capabilities.IsElectronShell);

        // Follower attempting write gets control.rejected
        await SendEnvelopeAsync(ws2, "req-deny", "lan.webServerToggle", new LanWebServerTogglePayload(true, 0));
        var rejectedEnv = await ReceiveTypeAsync(ws2, "control.rejected");
        Assert.Equal("req-deny", rejectedEnv.Id);

        // 4. Client 2 sends control.takeover -> atomic seamless transfer without interrupting USB/IP sensor bridge!
        await SendEnvelopeAsync(ws2, "req-takeover", "control.takeover", new EngineControlTakeoverReq("electron-2", "user-click"));

        var lease1After = (await ReceiveTypeAsync(ws1, "control.leaseChanged", predicate: e =>
            e.Payload.GetProperty("leaseEpoch").GetInt64() >= 2)).Payload.Deserialize<ControlLeaseStateDto>(EngineJson.Options)!;
        var lease2After = (await ReceiveTypeAsync(ws2, "control.leaseChanged", predicate: e =>
            e.Payload.GetProperty("leaseEpoch").GetInt64() >= 2)).Payload.Deserialize<ControlLeaseStateDto>(EngineJson.Options)!;

        Assert.False(lease1After.IsSelfActiveController);
        Assert.True(lease2After.IsSelfActiveController);
        Assert.Equal("electron-2", lease1After.ActiveControllerClientId);
        Assert.Equal("electron-2", lease2After.ActiveControllerClientId);
        Assert.Equal(lease1After.LeaseEpoch, lease2After.LeaseEpoch);

        // Client 2 receives full live state snapshot showing sensor USB/IP bridge is STILL running on the exact same port!
        var takeoverPush = (await ReceiveTypeAsync(ws2, "engine.statePush", predicate: e => e.Id == "req-takeover"))
            .Payload.Deserialize<EngineStatePushPayload>(EngineJson.Options)!;
        Assert.NotNull(takeoverPush.Sensors);
        Assert.True(takeoverPush.Sensors!.Enabled);
        Assert.Equal(originalUsbipPort, takeoverPush.Sensors.UsbipPort);
        Assert.NotNull(takeoverPush.Match);

        // 5. Send SMIC RGBA8 binary frame over WS and verify IndustrialCameraBridge decodes & meters it
        var rgba = new byte[128 * 96 * 4];
        rgba[0] = 200; rgba[1] = 100; rgba[2] = 50; rgba[3] = 255;
        var smicPkt = SmicFrameParser.Encode(SmicCodec.Rgba8, 128, 96, 555_000_000UL, 1, rgba);
        await ws2.SendAsync(smicPkt, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);

        // Wait briefly for server to ingest binary frame
        var deadline = DateTime.UtcNow.AddSeconds(2);
        while (server.Session.CameraBridge.GetStats().DecodedFrames < 1 && DateTime.UtcNow < deadline)
            await Task.Delay(15);
        Assert.Equal(1, server.Session.CameraBridge.GetStats().DecodedFrames);

        // 6. Client 2 (now active controller) toggles LAN Web Server ON (port 0) and OFF
        await SendEnvelopeAsync(ws2, "req-lan-on", "lan.webServerToggle", new LanWebServerTogglePayload(true, 0));
        var lanOn = (await ReceiveTypeAsync(ws2, "lan.webServerStatus", e => e.Id == "req-lan-on"))
            .Payload.Deserialize<LanWebServerStatusDto>(EngineJson.Options)!;
        Assert.True(lanOn.Enabled);
        Assert.True(lanOn.Port > 0);
        Assert.NotEmpty(lanOn.Urls);

        await SendEnvelopeAsync(ws2, "req-lan-off", "lan.webServerToggle", new LanWebServerTogglePayload(false));
        var lanOff = (await ReceiveTypeAsync(ws2, "lan.webServerStatus", e => e.Id == "req-lan-off"))
            .Payload.Deserialize<LanWebServerStatusDto>(EngineJson.Options)!;
        Assert.False(lanOff.Enabled);

        // 7. Verify logs.bundleRequest + lan.discover + sensors.wslList + mcu.vt13/openOcdToggle + render.simRenderConfigure + net.relayFrame
        await SendEnvelopeAsync(ws2, "req-logs", "logs.bundleRequest", new { });
        var logsResp = (await ReceiveTypeAsync(ws2, "logs.bundleResponse", e => e.Id == "req-logs"))
            .Payload.Deserialize<EngineLogsBundleResp>(EngineJson.Options)!;
        Assert.Contains("SimMaster.Engine", logsResp.EngineLogText);
        Assert.False(string.IsNullOrWhiteSpace(logsResp.GeneratedAtIso));

        await SendEnvelopeAsync(ws2, "req-disc", "lan.discover", new LanDiscoverRequestPayload(LanVisible: false));
        var roomsResp = (await ReceiveTypeAsync(ws2, "lan.rooms", e => e.Id == "req-disc"))
            .Payload.Deserialize<EngineLanDiscoverPayload>(EngineJson.Options)!;
        Assert.NotNull(roomsResp.Rooms);

        await SendEnvelopeAsync(ws2, "req-wsl", "sensors.wslList", new { });
        var wslResp = (await ReceiveTypeAsync(ws2, "sensors.wslList", e => e.Id == "req-wsl"))
            .Payload.Deserialize<SensorsWslListResponseDto>(EngineJson.Options)!;
        Assert.NotNull(wslResp.Distros);

        await SendEnvelopeAsync(ws2, null, "mcu.vt13", new McuVt13Payload(Mode: 1, LeftY: 0.5f, Trigger: true));
        await SendEnvelopeAsync(ws2, "req-ocd", "mcu.openOcdToggle", new McuOpenOcdTogglePayload(Enabled: true, GdbPort: 3333));
        var ocdResp = (await ReceiveTypeAsync(ws2, "mcu.telemetry", e => e.Id == "req-ocd"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        Assert.NotNull(ocdResp.Boards);

        await SendEnvelopeAsync(ws2, "req-sr-off", "render.simRenderConfigure", new EngineSimRenderConfigurePayload(false, 1280, 720));
        var srResp = (await ReceiveTypeAsync(ws2, "render.simRenderStatus", e => e.Id == "req-sr-off"))
            .Payload.Deserialize<SimRenderStatusDto>(EngineJson.Options)!;
        Assert.False(srResp.Running);

        var relayData = Convert.ToBase64String(Encoding.UTF8.GetBytes("hello-peer"));
        await SendEnvelopeAsync(ws2, null, "net.relayFrame", new EngineNetRelayPayload("browser-1", 3, relayData));
        var relayed = (await ReceiveTypeAsync(ws1, "net.relayFrame"))
            .Payload.Deserialize<EngineNetRelayPayload>(EngineJson.Options)!;
        Assert.Equal("electron-2", relayed.PeerId);
        Assert.Equal(3, relayed.Channel);
        Assert.Equal(relayData, relayed.DataBase64);

        await ws1.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
        await ws2.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public void PackagedElectronLayout_WithSpacesAndUnicode_ResolvesRootRenodeWebAssetsAndCliFlag()
    {
        var resourcesRoot = Path.Combine(_tempRoot, "测试 路径", "SimMaster Desktop", "resources");
        var engineDir = Path.Combine(resourcesRoot, "runtime", "engine");
        var renodeDir = Path.Combine(resourcesRoot, "runtime", "renode");
        var webDir = Path.Combine(resourcesRoot, "app", "web");
        var assetsDir = Path.Combine(webDir, "assets");
        var sensorsDir = Path.Combine(resourcesRoot, "runtime", "sensors");

        Directory.CreateDirectory(engineDir);
        Directory.CreateDirectory(renodeDir);
        Directory.CreateDirectory(assetsDir);
        Directory.CreateDirectory(sensorsDir);

        File.WriteAllText(Path.Combine(renodeDir, SimMaster.Core.Platform.PlatformServices.Executable("renode")), "");
        File.WriteAllText(Path.Combine(renodeDir, "f407.repl"), "");
        File.WriteAllText(Path.Combine(webDir, "index.html"), "<html></html>");
        File.WriteAllText(Path.Combine(assetsDir, "manifest.json"), "{}");
        File.WriteAllText(Path.Combine(sensorsDir, "usbip_attach.py"), "#!/usr/bin/env python3");

        var resolvedPaths = SimMaster.Core.UserDataPaths.Resolve(appBaseDir: engineDir);
        Assert.Equal(Path.GetFullPath(resourcesRoot), resolvedPaths.AppRootDir);
        Assert.Equal(Path.GetFullPath(renodeDir), EngineAssetLocator.DiscoverRenodeDir(null, resolvedPaths.AppRootDir, null));
        Assert.Equal(Path.GetFullPath(webDir), EngineAssetLocator.DiscoverWebDistDir(null, resolvedPaths.AppRootDir, null));

        var discoveredAssets = SimMaster.Core.AssetSlotLocator.Discover(engineDir);
        Assert.Equal(Path.GetFullPath(assetsDir), discoveredAssets.AssetsRootDir);
        Assert.Equal(Path.Combine(sensorsDir, "usbip_attach.py"), SimMaster.Core.Platform.SensorRoute.ResolveAttachScriptPath(resolvedPaths.AppRootDir));

        var cli = EngineCliOptions.Parse(["--exit-on-stdin-eof"]);
        Assert.True(cli.ExitOnStdinEof);
        Assert.True(cli.UseFallbackPortRange);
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
