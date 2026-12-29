using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class RenderFramePumpTests
{
    private sealed class DelayedStream(Socket socket, bool failFirst) : NetworkStream(socket, ownsSocket: false)
    {
        public readonly TaskCompletionSource Entered = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public readonly TaskCompletionSource Release = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public int Writes;

        public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
        {
            if (Interlocked.Increment(ref Writes) == 1)
            {
                Entered.SetResult();
                await Release.Task.WaitAsync(cancellationToken);
                if (failFirst) throw new IOException("Injected write failure before first byte");
            }
            await base.WriteAsync(buffer, cancellationToken);
        }
    }

    [Theory]
    [InlineData(false, false)]
    [InlineData(true, false)]
    [InlineData(false, true)]
    public async Task DelayedWriteCoalescesFramesAndOnlyCommitsAfterDelivery(bool failFirst, bool cancel)
    {
        var root = TestPaths.FindRepoRoot();
        var dir = Path.Combine(root, "tmp", "engine-test", $"render-pump-{Guid.NewGuid():N}");
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        try
        {
            using var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            using var client = new TcpClient();
            await client.ConnectAsync((IPEndPoint)listener.LocalEndpoint, cts.Token);
            using var peer = await listener.AcceptTcpClientAsync(cts.Token);
            using var stream = new DelayedStream(client.Client, failFirst);
            var paths = UserDataPaths.Resolve(cliConfigDir: Path.Combine(dir, "cfg"), cliLogDir: Path.Combine(dir, "logs"));
            var assets = EngineAssetLocator.DiscoverAssets(Path.Combine(root, "assets"));
            using var logger = new RollingLogger(paths.LogsDir, LogLevel.Info, componentName: "TestRender", filePrefix: "TestRender");
            await using var manager = new RenderProcessManager(paths, assets, logger, new RollingLogBuffer(20), loopbackOnly: true);
            manager.AttachMockRpcSessionForTest(stream);

            void Send(double speed)
            {
                using var doc = JsonSerializer.SerializeToDocument(new
                {
                    mainCamera = new { position = new { x = 1 }, target = new { x = 0 } },
                    robots = Array.Empty<object>(),
                    projectiles = Array.Empty<object>(),
                    props = new { redOutpostAngleRad = 1.25, redOutpostAngularSpeedRadS = speed }
                });
                manager.QueueFrameState(doc.RootElement);
            }

            async Task ReadFrame(bool full, double speed)
            {
                if (full)
                {
                    foreach (var method in new[] { "camera.set", "robots.setStates", "projectiles.setStates" })
                    {
                        using var rpc = await JsonRpcFraming.ReadMessageAsync(peer.GetStream(), cts.Token);
                        Assert.Equal(method, rpc!.RootElement.GetProperty("method").GetString());
                    }
                }
                using var props = await JsonRpcFraming.ReadMessageAsync(peer.GetStream(), cts.Token);
                Assert.Equal("props.setState", props!.RootElement.GetProperty("method").GetString());
                var data = props.RootElement.GetProperty("params");
                Assert.Equal(1.25, data.GetProperty("redOutpostAngle").GetDouble());
                Assert.Equal(speed, data.GetProperty("redOutpostAngularSpeed").GetDouble());
            }

            Send(4);
            await stream.Entered.Task.WaitAsync(cts.Token);
            for (int i = 1; i <= 32; i++) Send(4 - i / 8.0);
            if (cancel)
            {
                Assert.True(await manager.StopAsync(cts.Token).WaitAsync(cts.Token));
                Assert.Equal(1, stream.Writes);
                return;
            }

            stream.Release.SetResult();
            if (!failFirst) await ReadFrame(full: true, speed: 4);
            await ReadFrame(full: failFirst, speed: 0);
            Assert.Equal(2, stream.Writes);
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }
}
