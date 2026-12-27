using System.Net.WebSockets;
using System.Text.Json;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed partial class EngineWebSocketIntegrationTests
{
    private static McuRuntimeCatalog StagedRuntimes() =>
        new(new EngineCliOptions(), AppContext.BaseDirectory, TestPaths.FindRepoRoot());

    private sealed class DualMcuFactAttribute : FactAttribute
    {
        public DualMcuFactAttribute()
        {
            var staged = StagedRuntimes();
            if (staged.Find("renode") is null || staged.Find("qemu") is null)
                Skip = "Real backend switch requires both the staged Renode runtime and QEMU.";
        }
    }

    private EngineServer ScopeServer(McuRuntimeCatalog? staged = null) => new(new EngineCliOptions
    {
        Port = 0,
        LoopbackOnly = true,
        AssetsDir = Path.Combine(TestPaths.FindRepoRoot(), "assets"),
        ConfigDir = Path.Combine(_tempRoot, "config"),
        CacheDir = Path.Combine(_tempRoot, "cache"),
        LogDir = Path.Combine(_tempRoot, "logs"),
        RenodeDir = staged?.Find("renode"),
        QemuDir = staged?.Find("qemu")
    });

    private static async Task<EngineWelcomePayload> ScopeHelloAsync(ClientWebSocket socket, string id, string kind)
    {
        await SendEnvelopeAsync(socket, "hello", "engine.hello", new EngineHelloPayload(1, "0.13.0", id, kind, id));
        return (await ReceiveTypeAsync(socket, "engine.welcome", e => e.Id == "hello"))
            .Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
    }

    private static async Task SubscribeScopeAsync(ClientWebSocket socket, bool enabled)
    {
        // Ping orders the assertions after the fire-and-forget command. A reply
        // to the subscription (including control.rejected) would arrive first.
        await SendEnvelopeAsync(socket, "scope", "mcu.scopeSubscribe", new McuScopeSubscribePayload(enabled));
        await SendEnvelopeAsync(socket, "barrier", "engine.ping", new { });
        var next = await ReceiveTypeAsync(socket, null, e => e.Id is "scope" or "barrier");
        Assert.Equal("barrier", next.Id);
        Assert.Equal("engine.pong", next.Type);
    }

    [Fact]
    public async Task ScopeSubscription_RequiresHelloAndFollowsSocketOwnershipNotControllerLease()
    {
        await using var server = ScopeServer();
        await server.StartAsync();
        var uri = new Uri(server.WebSocketUrl);
        var lease = server.Session.LeaseManager;

        using var controller = new ClientWebSocket();
        await controller.ConnectAsync(uri, CancellationToken.None);
        Assert.True((await ScopeHelloAsync(controller, "primary", "browser")).Lease.IsSelfActiveController);

        using var observer = new ClientWebSocket();
        await observer.ConnectAsync(uri, CancellationToken.None);
        await SubscribeScopeAsync(observer, true);
        Assert.False(lease.HasMcuScopeSubscribers);
        Assert.False((await ScopeHelloAsync(observer, "viewer", "electron")).Lease.IsSelfActiveController);

        await SubscribeScopeAsync(observer, true);
        await SubscribeScopeAsync(observer, true);
        Assert.True(lease.HasMcuScopeSubscribers);
        await SendEnvelopeAsync(observer, "config", "mcu.updateConfig", new McuUpdateConfigPayload(SupplyVoltage: 12));
        var rejection = await ReceiveTypeAsync(observer, "control.rejected", e => e.Id == "config");
        Assert.Equal("mcu.updateConfig", rejection.Payload.GetProperty("requestType").GetString());
        Assert.Equal("primary", lease.ActiveControllerClientId);

        await SubscribeScopeAsync(controller, true);
        await SubscribeScopeAsync(observer, false);
        Assert.True(lease.HasMcuScopeSubscribers);
        await SubscribeScopeAsync(controller, false);
        Assert.False(lease.HasMcuScopeSubscribers);
        await SubscribeScopeAsync(observer, true);

        // Reusing the same desktop client ID replaces the connection token.
        using var replacement = new ClientWebSocket();
        await replacement.ConnectAsync(uri, CancellationToken.None);
        var hello = await ScopeHelloAsync(replacement, "viewer", "electron");
        Assert.False(hello.Lease.IsSelfActiveController);
        Assert.False(lease.HasMcuScopeSubscribers);
        await SubscribeScopeAsync(replacement, true);
        await SendEnvelopeAsync(replacement, "claim", "control.takeover", new { });
        await ReceiveTypeAsync(replacement, "engine.statePush", e => e.Id == "claim");
        Assert.True(lease.HasMcuScopeSubscribers);
        Assert.Equal("viewer", lease.ActiveControllerClientId);
        await SubscribeScopeAsync(controller, false);
        Assert.True(lease.HasMcuScopeSubscribers);
        await replacement.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
        await ReceiveTypeAsync(controller, "control.leaseChanged", e =>
            e.Payload.GetProperty("connectedClientsCount").GetInt32() == 1);
        Assert.False(lease.HasMcuScopeSubscribers);
        Assert.Equal("primary", lease.ActiveControllerClientId);
    }

    [DualMcuFact]
    public async Task ScopeSubscription_FollowerKeeps100HzAcrossRenodeToQemuAndReleasesOnDisconnect()
    {
        var staged = StagedRuntimes();
        await using var server = ScopeServer(staged);
        await server.StartAsync();
        var uri = new Uri(server.WebSocketUrl);
        using var controller = new ClientWebSocket();
        await controller.ConnectAsync(uri, CancellationToken.None);
        var hello = await ScopeHelloAsync(controller, "driver", "browser");
        Assert.Equal(staged.Available, hello.Capabilities.AvailableMcuBackends);
        Assert.Contains("renode", hello.Capabilities.AvailableMcuBackends);
        Assert.Contains("qemu", hello.Capabilities.AvailableMcuBackends);

        using var follower = new ClientWebSocket();
        await follower.ConnectAsync(uri, CancellationToken.None);
        Assert.False((await ScopeHelloAsync(follower, "scope", "browser")).Lease.IsSelfActiveController);
        await SubscribeScopeAsync(follower, true);

        foreach (var backend in new[] { "renode", "qemu" })
        {
            var request = new McuStartHilPayload(ArenaId: "lab_flat", ProfileId: "tunnel_sentry", RobotId: 7,
                PublishHz: 60, GdbEnabled: false, Backend: backend);
            await SendEnvelopeAsync(controller, backend, "mcu.startHil", request);
            var started = (await ReceiveTypeAsync(controller, "mcu.hilStatus", e => e.Id == backend, timeoutSec: 60))
                .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
            Assert.True(started.Running, started.Error);
            Assert.Equal(backend, started.Backend);
            Assert.Equal(backend, server.Session.ActiveMcuSimulation?.Backend);
            await AssertScopeStreamingAsync(follower, backend);
        }

        var simulation = server.Session.ActiveMcuSimulation;
        Assert.NotNull(simulation);
        await SubscribeScopeAsync(follower, false);
        await AssertScopeIdleAsync(follower);
        await SubscribeScopeAsync(follower, true);
        await AssertScopeStreamingAsync(follower, "qemu");

        await follower.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
        await ReceiveTypeAsync(controller, "control.leaseChanged", e =>
            e.Payload.GetProperty("connectedClientsCount").GetInt32() == 1);
        await AssertScopeIdleAsync(controller);
        Assert.Same(simulation, server.Session.ActiveMcuSimulation);
        Assert.True(simulation.IsRunning);
        Assert.True(server.Session.LeaseManager.IsActiveController("driver"));
        Assert.False(server.Session.LeaseManager.HasMcuScopeSubscribers);
    }

    private static async Task AssertScopeStreamingAsync(ClientWebSocket socket, string backend)
    {
        long? previous = null;
        for (int count = 0; count < 5;)
        {
            var frame = await ReceiveTypeAsync(socket, "mcu.hilPose", e =>
                e.Payload.GetProperty("backend").GetString() == backend &&
                e.Payload.TryGetProperty("scopeSamples", out var samples) &&
                samples.ValueKind == JsonValueKind.Array && samples.GetArrayLength() > 0);
            var pose = frame.Payload.Deserialize<McuHilPosePayload>(EngineJson.Options)!;
            foreach (var sample in pose.ScopeSamples!)
            {
                Assert.InRange(sample.McuTimeUs, 10_000L, pose.McuTimeUs);
                Assert.Equal(0L, sample.McuTimeUs % 10_000);
                if (previous is { } last) Assert.Equal(10_000L, sample.McuTimeUs - last);
                Assert.NotEmpty(sample.Motors);
                previous = sample.McuTimeUs;
                count++;
            }
        }
    }

    private static async Task AssertScopeIdleAsync(ClientWebSocket socket)
    {
        // BuildInputs refreshes every third publish. Drain two periods, then
        // check live advancing time with no queued samples for two more.
        long first = 0, last = 0;
        for (int i = 0; i < 12; i++)
        {
            var frame = await ReceiveTypeAsync(socket, "mcu.hilPose");
            var pose = frame.Payload.Deserialize<McuHilPosePayload>(EngineJson.Options)!;
            if (i == 0) first = pose.McuTimeUs;
            if (i >= 6) Assert.Null(pose.ScopeSamples);
            last = pose.McuTimeUs;
        }
        Assert.True(last > first);
    }
}
