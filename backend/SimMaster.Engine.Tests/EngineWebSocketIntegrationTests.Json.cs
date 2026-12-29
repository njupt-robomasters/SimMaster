using System.Buffers.Binary;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed partial class EngineWebSocketIntegrationTests
{
    private sealed class MustNotSerialize
    {
        public string Value => throw new InvalidOperationException("No WebSocket recipient was eligible.");
    }

    [Fact]
    public async Task EngineJsonPacket_FragmentedUtf8AndPooledFanoutRespectTheControllerLease()
    {
        await using var server = new EngineServer(new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(TestPaths.FindRepoRoot(), "assets"),
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        });
        await server.StartAsync();
        using var controller = new ClientWebSocket();
        using var follower = new ClientWebSocket();
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(20));
        await controller.ConnectAsync(new Uri(server.WebSocketUrl), timeout.Token);
        const string hello = """
            {"id":"入口","type":"engine.hello","payload":{"protocolVersion":1,"appVersion":"0.13.0",
              "clientId":"controller","clientKind":"electron","clientLabel":"测试"}}
            """;
        var bytes = Encoding.UTF8.GetBytes(hello + new string(' ', 65536));
        // Split a 3-byte code point, cross the 32 KiB receive buffer and end with an empty fragment.
        int split = Array.FindIndex(bytes, b => b >= 128) + 1;
        await controller.SendAsync(bytes.AsMemory(0, split), WebSocketMessageType.Text, false, timeout.Token);
        await controller.SendAsync(bytes.AsMemory(split), WebSocketMessageType.Text, false, timeout.Token);
        await controller.SendAsync(ReadOnlyMemory<byte>.Empty, WebSocketMessageType.Text, true, timeout.Token);
        var welcome = await ReceiveTypeAsync(controller, "engine.welcome");
        Assert.Equal("入口", welcome.Id);
        Assert.Equal("测试", welcome.Payload.GetProperty("lease").GetProperty("activeControllerLabel").GetString());
        await server.BroadcastAsync("engine.statePush", new MustNotSerialize(), "controller", timeout.Token);

        await controller.SendAsync("{"u8.ToArray(), WebSocketMessageType.Text, true, timeout.Token);
        var error = await ReceiveTypeAsync(controller, "engine.error");
        Assert.Equal("INVALID_JSON", error.Payload.GetProperty("code").GetString());
        await SendEnvelopeAsync(controller, "ping", "engine.ping", new { });
        Assert.Equal("ping", (await ReceiveTypeAsync(controller, "engine.pong")).Id);

        await follower.ConnectAsync(new Uri(server.WebSocketUrl), timeout.Token);
        await SendEnvelopeAsync(follower, "f", "engine.hello", new EngineHelloPayload(1, "0.13.0", "viewer", "browser", "Viewer"));
        _ = await ReceiveTypeAsync(follower, "engine.welcome");
        foreach (var type in new[] { "mcu.setGdb", "sensors.mid360Frame" })
        {
            await SendEnvelopeAsync(follower, type, type, new { enabled = false });
            Assert.Equal(type, (await ReceiveTypeAsync(follower, "control.rejected")).Id);
        }

        var large = new string('合', 12000) + "尾";
        var fanout = server.BroadcastAsync("engine.statePush", new { data = large }, ct: timeout.Token);
        var recipients = await Task.WhenAll(
            ReceiveTypeAsync(controller, "engine.statePush", e => e.Payload.TryGetProperty("data", out _)),
            ReceiveTypeAsync(follower, "engine.statePush", e => e.Payload.TryGetProperty("data", out _)));
        await fanout;
        Assert.All(recipients, e => Assert.Equal(large, e.Payload.GetProperty("data").GetString()));
    }

    [Fact]
    public void EngineJsonPacket_BatchLengthPrefixesSurviveMultipleGrowths()
    {
        using var packet = new JsonPacket();
        var values = new[] { "短", new string('测', 5000), new string('长', 20000), "end" };
        foreach (var value in values)
        {
            var writer = packet.BeginNotification("test.utf8");
            writer.WriteStringValue(value);
            packet.EndNotification();
        }

        var remaining = packet.Bytes;
        foreach (var value in values)
        {
            int len = BinaryPrimitives.ReadInt32LittleEndian(remaining.Span);
            using var json = JsonDocument.Parse(remaining.Slice(sizeof(int), len));
            Assert.Equal("2.0", json.RootElement.GetProperty("jsonrpc").GetString());
            Assert.Equal("test.utf8", json.RootElement.GetProperty("method").GetString());
            Assert.Equal(value, json.RootElement.GetProperty("params").GetString());
            remaining = remaining[(sizeof(int) + len)..];
        }
        Assert.True(remaining.IsEmpty);
    }
}
