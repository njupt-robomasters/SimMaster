using System.Net;
using System.Net.Http.Json;
using System.Net.WebSockets;
using System.Text.Json;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class EngineAccessTests : IDisposable
{
    private readonly string _work = Path.Combine(TestPaths.FindRepoRoot(), "tmp", "engine-access", Guid.NewGuid().ToString("N"));
    private EngineServer Server(string? token = null) => new(new EngineCliOptions
    {
        Port = 0,
        AssetsDir = Path.Combine(TestPaths.FindRepoRoot(), "assets"),
        ConfigDir = Path.Combine(_work, token is null ? "standalone" : "embedded"),
        LogDir = Path.Combine(_work, token is null ? "logs" : "app-logs"),
        CacheDir = Path.Combine(_work, "cache"),
        SessionToken = token,
        AllowedOrigins = ["https://team.example"]
    });

    internal static async Task<ClientWebSocket> Connect(string address, string token, string origin)
    {
        var socket = new ClientWebSocket();
        socket.Options.SetRequestHeader("Origin", origin);
        socket.Options.AddSubProtocol("simmaster");
        socket.Options.AddSubProtocol("auth." + token);
        try
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(4));
            await socket.ConnectAsync(new Uri(address), timeout.Token);
            return socket;
        }
        catch { socket.Dispose(); throw; }
    }

    private static async Task Forbidden(string address, string token, string origin)
    {
        var error = await Assert.ThrowsAsync<WebSocketException>(() => Connect(address, token, origin));
        Assert.Contains("403", error.Message);
    }

    internal static async Task<JsonElement> Hello(ClientWebSocket socket, string token, string clientId = "access-test")
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var request = JsonSerializer.SerializeToUtf8Bytes(new {
            type = "engine.hello", id = "hi", payload = new {
                token, clientId, clientKind = "browser", appVersion = "test", protocolVersion = 1,
                clientLabel = "test"
            }
        });
        await socket.SendAsync(request, WebSocketMessageType.Text, true, timeout.Token);
        var buffer = new byte[1024 * 1024];
        while (true)
        {
            int used = 0;
            WebSocketReceiveResult received;
            do
            {
                received = await socket.ReceiveAsync(new ArraySegment<byte>(buffer, used, buffer.Length - used), timeout.Token);
                Assert.Equal(WebSocketMessageType.Text, received.MessageType);
                used += received.Count;
            } while (!received.EndOfMessage);
            var message = JsonSerializer.Deserialize<JsonElement>(buffer.AsSpan(0, used));
            if (message.TryGetProperty("id", out var id) && id.GetString() == "hi") return message;
        }
    }

    [Fact]
    public void LanWireViewRemovesHostPathsInEveryEnvelopeWithoutChangingLocalData()
    {
        var board = new McuBoardTelemetryDto("up", "up", "main", @"C:\Users\operator\test.elf",
            false, 0, 100, 0, false, 0, 0, 0, 0, "/Users/operator/cannot-start");
        var render = new RenderStatusDto(true, false, 0, 0,
            Error: "render (exitCode=7)\nstderr: missing /Users/operator/lib.driver");
        var payload = new EngineStatePushPayload(McuBoards: [board], Render: render, SystemUserName: "operator");
        var lan = JsonSerializer.SerializeToElement(payload, EngineOutboundJson.For(false));
        Assert.DoesNotContain("operator", lan.GetRawText());
        Assert.Equal("test.elf", lan.GetProperty("mcuBoards")[0].GetProperty("firmwarePath").GetString());
        Assert.Contains("exitCode=7", lan.GetProperty("render").GetProperty("error").GetString());
        Assert.DoesNotContain("operator", JsonSerializer.Serialize(render, EngineOutboundJson.For(false)));
        var local = JsonSerializer.SerializeToElement(payload, EngineOutboundJson.For(true));
        Assert.Equal(render.Error, local.GetProperty("render").GetProperty("error").GetString());
        Assert.Equal(board.FirmwarePath, local.GetProperty("mcuBoards")[0].GetProperty("firmwarePath").GetString());
    }

    [Theory]
    [InlineData("RENDER_START_FAILED", "光追渲染器已退出 (exitCode=7)")]
    [InlineData("HANDLER_ERROR", "请在引擎主机查看日志")]
    public void PairedFailureReplyKeepsTheCodeButConfinesDriverOutputToTheEngineHost(string code, string expected)
    {
        const string diagnostic = "render (exitCode=7)\nstderr: /Users/operator/build/lib.driver";
        var reply = new OutgoingEngineEnvelope<EngineErrorPayload>("id", "engine.error",
            new EngineErrorPayload(code, diagnostic, "render.configure"));
        var remote = JsonSerializer.SerializeToElement(reply, EngineOutboundJson.For(false)).GetProperty("payload");
        Assert.Equal(code, remote.GetProperty("code").GetString());
        Assert.Equal("render.configure", remote.GetProperty("requestType").GetString());
        Assert.Equal(expected, remote.GetProperty("message").GetString());
        Assert.DoesNotContain("operator", remote.GetRawText());
        var local = JsonSerializer.SerializeToElement(reply, EngineOutboundJson.For(true)).GetProperty("payload");
        Assert.Equal(diagnostic, local.GetProperty("message").GetString());
    }

    [Fact]
    public async Task RenderRouteNeverAcceptsUrlCredentialsOrForeignOrigins()
    {
        await using var engine = Server();
        await engine.StartAsync();
        var address = new Uri(new Uri(engine.WebSocketUrl), "/render");
        var ticket = EngineAccess.NewToken();
        await Forbidden(address + "?ticket=" + ticket, ticket, "https://team.example");
        foreach (var origin in new[] { "https://team.example", "https://other.example" })
        {
            using var socket = new ClientWebSocket();
            socket.Options.SetRequestHeader("Origin", origin);
            socket.Options.AddSubProtocol("simmaster-render-v2");
            socket.Options.AddSubProtocol("ticket." + ticket);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            var error = await Assert.ThrowsAsync<WebSocketException>(() => socket.ConnectAsync(address, timeout.Token));
            Assert.Contains("403", error.Message);
        }
    }

    [Fact]
    public async Task PrivateIpcAndStandaloneEndpointsAreIsolated()
    {
        var secret = EngineAccess.NewToken();
        await using var embedded = Server(secret);
        await using var standalone = Server();
        await embedded.StartAsync();
        await standalone.StartAsync();
        Assert.NotEqual(embedded.BoundPort, standalone.BoundPort);
        Assert.Equal("127.0.0.1", new Uri(standalone.BaseHttpUrl).Host);
        using var http = EngineTestAccess.DirectHttp(standalone.BaseHttpUrl);
        using var app = EngineTestAccess.DirectHttp(embedded.BaseHttpUrl);
        app.DefaultRequestHeaders.Add("X-SimMaster-Client", "1");
        Assert.Equal(HttpStatusCode.NotFound, (await app.PostAsync("/v1/session", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await http.PostAsync("/v1/session", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await http.PostAsync("/api/cache/clear", null)).StatusCode);
        using var spoof = new HttpRequestMessage(HttpMethod.Get, "/health");
        spoof.Headers.Host = "malicious.example";
        Assert.Equal(HttpStatusCode.Forbidden, (await http.SendAsync(spoof)).StatusCode);
        http.DefaultRequestHeaders.Add("Origin", "https://team.example");
        using var preflight = await http.SendAsync(new HttpRequestMessage(HttpMethod.Options, "/v1/session"));
        Assert.Equal("https://team.example", preflight.Headers.GetValues("Access-Control-Allow-Origin").Single());
        var token = await http.AuthorizeEngineAsync();
        await Forbidden(embedded.WebSocketUrl, token, "null");
        await Forbidden(standalone.WebSocketUrl, secret, "http://localhost:8080");
        await Forbidden(standalone.WebSocketUrl, token, "https://simmaster.pages.dev.evil.example");
        await Forbidden(standalone.WebSocketUrl, token, "https://evil-simmaster.pages.dev");
        await Forbidden(standalone.WebSocketUrl, token, "http://simmaster.pages.dev");
        await Forbidden(standalone.WebSocketUrl, token, "http://d67013fa.simmaster.pages.dev");
        await Forbidden(standalone.WebSocketUrl, token, "https://d67013fa.simmaster.pages.dev:8443");
        await Forbidden(standalone.WebSocketUrl, token, "null");
        await Forbidden(standalone.WebSocketUrl, token, "file://");
        await Forbidden(embedded.WebSocketUrl, token, "file://");
        await Forbidden(embedded.WebSocketUrl, secret, "file://untrusted.example");
        using var file = await Connect(embedded.WebSocketUrl, secret, "file://");
        Assert.Equal("desktop-embedded", (await Hello(file, secret)).GetProperty("payload").GetProperty("hostMode").GetString());
        file.Abort();
        using var preview = await Connect(standalone.WebSocketUrl, token, "https://d67013fa.simmaster.pages.dev");
        Assert.Equal("standalone", (await Hello(preview, token)).GetProperty("payload").GetProperty("hostMode").GetString());
        preview.Abort();
        using var nested = await Connect(standalone.WebSocketUrl, token, "https://a.b.simmaster.pages.dev");
        Assert.Equal("standalone", (await Hello(nested, token)).GetProperty("payload").GetProperty("hostMode").GetString());
        nested.Abort();
        using var first = await Connect(standalone.WebSocketUrl, token, "https://simmaster.pages.dev");
        Assert.Equal("simmaster", first.SubProtocol);
        Assert.Equal("FORBIDDEN", (await Hello(first, secret)).GetProperty("payload").GetProperty("code").GetString());
        Assert.Equal(0, standalone.Session.LeaseManager.ConnectedClientsCount);
        Assert.Equal("standalone", (await Hello(first, token)).GetProperty("payload").GetProperty("hostMode").GetString());
        Assert.Equal("FORBIDDEN", (await Hello(first, token)).GetProperty("payload").GetProperty("code").GetString());
        Assert.Equal(1, standalone.Session.LeaseManager.ConnectedClientsCount);
        using var second = await Connect(embedded.WebSocketUrl, secret, "null");
        Assert.Equal("desktop-embedded", (await Hello(second, secret)).GetProperty("payload").GetProperty("hostMode").GetString());
        first.Abort();
        second.Abort();
    }

    [Fact]
    public async Task LanRequiresNewCredentialAndCannotAdministerEngine()
    {
        await using var server = Server();
        await server.StartAsync();
        using var controller = EngineTestAccess.DirectHttp(server.BaseHttpUrl);
        Assert.Equal(HttpStatusCode.Forbidden, (await controller.GetAsync("/v1/lan")).StatusCode);
        var local = await controller.AuthorizeEngineAsync();
        Assert.False((await controller.GetFromJsonAsync<JsonElement>("/v1/lan")).GetProperty("enabled").GetBoolean());
        using var main = await Connect(server.WebSocketUrl, local, "http://localhost");
        var mainHello = (await Hello(main, local, "owner")).GetProperty("payload");
        controller.DefaultRequestHeaders.Add("X-SimMaster-Client", mainHello.GetProperty("assetSession").GetString());
        using var observer = EngineTestAccess.DirectHttp(controller.BaseAddress!);
        await observer.AuthorizeEngineAsync();
        using var follower = await Connect(server.WebSocketUrl, local, "http://localhost");
        var other = (await Hello(follower, local, "observer")).GetProperty("payload");
        observer.DefaultRequestHeaders.Add("X-SimMaster-Client", other.GetProperty("assetSession").GetString());
        await server.SetLanAsync(true, CancellationToken.None, [IPAddress.Loopback]);
        Assert.Equal(HttpStatusCode.Forbidden, (await observer.PostAsJsonAsync("/v1/lan", new { enabled = true })).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await observer.PostAsync("/api/cache/clear", null)).StatusCode);
        var masked = await observer.GetFromJsonAsync<JsonElement>("/v1/lan");
        Assert.True(masked.GetProperty("enabled").GetBoolean());
        Assert.Equal(JsonValueKind.Null, masked.GetProperty("pairingCode").ValueKind);
        var lan = await controller.GetFromJsonAsync<JsonElement>("/v1/lan");
        var endpoint = lan.GetProperty("addresses")[0].GetString();
        var code = lan.GetProperty("pairingCode").GetString()!;
        Assert.NotEqual(local, code);
        var ws = $"ws://{endpoint}/ws";
        await Forbidden(ws, local, "http://localhost");
        using var remote = EngineTestAccess.DirectHttp($"http://{endpoint}");
        remote.DefaultRequestHeaders.Authorization = new("Bearer", code);
        Assert.Equal(HttpStatusCode.NotFound, (await remote.GetAsync("/v1/lan")).StatusCode);
        Assert.Equal(HttpStatusCode.NotFound, (await remote.PostAsync("/v1/session", null)).StatusCode);
        Assert.Equal(HttpStatusCode.Forbidden, (await remote.PostAsync("/api/cache/clear", null)).StatusCode);
        using var paired = await Connect(ws, code, "http://localhost");
        var welcome = await Hello(paired, code);
        Assert.Equal("engine.welcome", welcome.GetProperty("type").GetString());
        foreach (var board in welcome.GetProperty("payload").GetProperty("mcuBoards").EnumerateArray())
        {
            var firmware = board.GetProperty("firmwarePath").GetString();
            Assert.Equal(Path.GetFileName(firmware), firmware);
        }
        Assert.False(welcome.GetProperty("payload").TryGetProperty("systemUserName", out var user)
                     && user.ValueKind == JsonValueKind.String);
        foreach (var type in new[] { "logs.bundleRequest", "logs.setPolicy" })
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            var request = JsonSerializer.SerializeToUtf8Bytes(new { id = "logs", type, payload = new { } });
            await paired.SendAsync(request, WebSocketMessageType.Text, true, timeout.Token);
            var buffer = new byte[1024 * 1024];
            while (true)
            {
                var received = await paired.ReceiveAsync(buffer, timeout.Token);
                var reply = JsonSerializer.Deserialize<JsonElement>(buffer.AsSpan(0, received.Count));
                if (!reply.TryGetProperty("id", out var id) || id.GetString() != "logs") continue;
                Assert.Equal("FORBIDDEN", reply.GetProperty("payload").GetProperty("code").GetString());
                break;
            }
        }
        using var result = await observer.PostAsJsonAsync("/v1/lan", new { enabled = false });
        Assert.True(result.IsSuccessStatusCode);
        Assert.Equal(JsonValueKind.Null, (await controller.GetFromJsonAsync<JsonElement>("/v1/lan")).GetProperty("pairingCode").ValueKind);
        await Assert.ThrowsAsync<HttpRequestException>(() => remote.GetAsync("/health"));
        Assert.Contains("SimMaster Engine", await controller.GetStringAsync("/"));
        Assert.Equal(HttpStatusCode.NoContent, (await controller.PostAsync("/v1/exit", null)).StatusCode);
        await server.WaitForShutdownAsync().WaitAsync(TimeSpan.FromSeconds(3));
    }

    [Fact]
    public void LocalWslNatAliasSurvivesUnrelatedLanDisconnectWithoutAuthorizingOtherTargets()
    {
        var wsl = IPAddress.Parse("172.21.55.3");
        var remote = IPAddress.Parse("10.8.0.11");
        Assert.True(SensorsBridgeCoordinator.AllowsLidarTarget(wsl, wsl.ToString(), _ => false));
        Assert.False(SensorsBridgeCoordinator.AllowsLidarTarget(wsl, null, _ => false));
        Assert.False(SensorsBridgeCoordinator.AllowsLidarTarget(remote, wsl.ToString(), _ => false));
        Assert.True(SensorsBridgeCoordinator.AllowsLidarTarget(remote, null, peer => peer.Equals(remote)));
        Assert.True(SensorsBridgeCoordinator.AllowsLidarTarget(IPAddress.Loopback, null, _ => false));
    }

    [Fact]
    public void DebuggerAndSensorActivityRestartTheFullGracePeriod()
    {
        var window = new IdleWindow(TimeSpan.FromSeconds(30));
        Assert.False(window.Expired(0, false));
        Assert.False(window.Expired(29_999, false));
        Assert.False(window.Expired(30_000, true));
        Assert.False(window.Expired(125_000, true));
        Assert.False(window.Expired(150_000, false));
        Assert.False(window.Expired(179_999, false));
        Assert.True(window.Expired(180_000, false));
        Assert.True(EngineCliOptions.Parse(["--keep-alive"]).KeepAlive);
        Assert.False(EngineCliOptions.Parse([]).AllowLan);
        Assert.Throws<ArgumentException>(() => EngineCliOptions.Parse(["--allow-lan", "--session-token", EngineAccess.NewToken()]));
    }

    public void Dispose()
    {
        if (Directory.Exists(_work)) Directory.Delete(_work, recursive: true);
    }
}
