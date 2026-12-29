using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class RenderLifecycleTests : IDisposable
{
    private readonly string _tmp = Path.Combine(TestPaths.FindRepoRoot(), "tmp", "engine-test", $"render 端到端-{Guid.NewGuid():N}");
    private readonly RollingLogger _logger;
    private readonly RollingLogBuffer _logs = new();

    public RenderLifecycleTests()
    {
        Directory.CreateDirectory(_tmp);
        _logger = new RollingLogger(_tmp, filePrefix: "SimMasterEngine");
    }

    public void Dispose()
    {
        _logger.Dispose();
        Directory.Delete(_tmp, recursive: true);
    }

    [Theory]
    [InlineData("Vulkan loader unavailable (libvulkan.so.1)")]
    [InlineData("No compatible Vulkan ICD (Vulkan 1.1 required)")]
    [InlineData("No hardware Vulkan driver detected (software or unsupported devices: llvmpipe)")]
    public void MissingHardwareIsActionableAndPreservesExactLoaderError(string message)
    {
        var error = RenderChild.Failure(7, [message], ["process starting"]);
        Assert.StartsWith("未检测到可用硬件 Vulkan 驱动", error);
        Assert.Contains("exitCode=7", error);
        Assert.Contains("[stderr] " + message, error);
        Assert.Contains("[stdout] process starting", error);
    }

    [Fact]
    public void DeviceIdsDisambiguateSameModelAndCarryRayQuerySupport()
    {
        RenderAdapterDetailDto[] devices = [
            new("vulkan:ab", 0, "Integrated A", "integrated", 32, false, 0x8086, 42, true),
            new("vulkan:cd", 1, "Integrated A", "integrated", 32, true, 0x8086, 42, true)
        ];
        var details = GpuEnumerator.Enumerate(devices);
        Assert.Equal(["vulkan:ab", "vulkan:cd"], details.Select(info => info.Id).ToArray());
        Assert.All(details, device => Assert.Equal("Intel", device.Vendor));
        Assert.False(details[0].HwRtCapable);
        Assert.True(details[1].HwRtCapable);
    }

    private sealed class PosixFactAttribute : FactAttribute
    {
        public PosixFactAttribute()
        {
            if (OperatingSystem.IsWindows()) Skip = "Exercises the POSIX loader failure path";
        }
    }

    [PosixFact]
    public async Task StartupFailureBeforeHandshakeRetainsBothPipesOnDiskAndInReply()
    {
        if (OperatingSystem.IsWindows()) return;
        var executable = Path.Combine(_tmp, "render");
        await File.WriteAllTextAsync(executable, """
            #!/bin/sh
            echo 'raw startup detail' >&2
            echo 'SIMMASTER_GRAPHICS {"gpu":3,"driver":"invalid"}' >&2
            echo 'libvulkan.so.1: cannot open shared object file' >&2
            echo 'device discovery failed'
            exit 1
            """);
        File.SetUnixFileMode(executable, UnixFileMode.UserExecute | UnixFileMode.UserRead | UnixFileMode.UserWrite);
        var paths = UserDataPaths.Resolve(_tmp, _tmp);
        var root = Path.Combine(TestPaths.FindRepoRoot(), "assets");
        await using var manager = new RenderProcessManager(paths, AssetSlotLocator.FromRoot(root), _logger, _logs, executable);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var status = await manager.ConfigureAsync(new(true, 640, 480), timeout.Token);
        Assert.False(status.Running);
        Assert.Null(status.Ticket);
        Assert.NotNull(status.Error);
        Assert.StartsWith("未检测到可用硬件 Vulkan 驱动", status.Error);
        Assert.Equal(status.Error, manager.GetStatus().Error);
        var disk = RollingLogBuffer.ReadLatestLogFilesTail(_tmp, "SimMasterEngine_*.log");
        foreach (var line in new[] { "[stderr] raw startup detail", "[stderr] libvulkan.so.1: cannot open shared object file", "[stdout] device discovery failed" })
        {
            Assert.Contains(line, status.Error);
            Assert.Contains(line, disk);
            Assert.Contains(line, _logs.SnapshotText());
        }
    }

    private sealed class NativeFactAttribute : FactAttribute
    {
        public NativeFactAttribute()
        {
            if (string.IsNullOrEmpty(Environment.GetEnvironmentVariable("SIMMASTER_TEST_RENDER")))
                Skip = "Set SIMMASTER_TEST_RENDER to a native render executable on a GPU host";
        }
    }

    [NativeFact]
    public async Task OneTimeTicketDeliversNativeFirstFrameAndAllowsAnIndependentWarmup()
    {
        var executable = Environment.GetEnvironmentVariable("SIMMASTER_TEST_RENDER")!;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(90));
        var ct = timeout.Token;
        var paths = UserDataPaths.Resolve(_tmp, _tmp);
        var empty = AssetSlotLocator.FromRoot(_tmp);
        await using var manager = new RenderProcessManager(paths, empty, _logger, _logs, executable);
        var snapshots = new ConcurrentQueue<RenderStatusDto>();
        manager.StatusChanged += snapshots.Enqueue;
        Assert.True(manager.IsAvailable);
        var req = new EngineRenderConfigurePayload(true, 320, 180, "auto", "rmuc2027_7v7");
        var unavailable = await manager.ConfigureAsync(req, ct);
        Assert.False(unavailable.Running);
        Assert.Null(unavailable.Ticket);
        manager.UpdateAssets(AssetSlotLocator.FromRoot(Path.Combine(TestPaths.FindRepoRoot(), "assets")));

        var devices = await GpuEnumerator.ProbeAsync(executable, _logger, _logs, ct);
        var gpu = Assert.IsType<RenderAdapterDetailDto>(devices.First());
        Assert.Matches("^(vulkan|metal|dxgi):[0-9a-f]+$", gpu.Id);
        var stale = await manager.ConfigureAsync(req, ct);
        Assert.True(stale.Running, stale.Error);
        var ready = await manager.ConfigureAsync(req, ct);
        Assert.True(ready.Running, ready.Error);
        Assert.NotNull(ready.Ticket);
        Assert.NotEqual(stale.Ticket, ready.Ticket);
        Assert.Null(manager.AcceptTicket(stale.Ticket));
        Assert.Null(manager.AcceptTicket(null));
        Assert.Null(manager.AcceptTicket(new string('0', ready.Ticket.Length)));
        var first = Assert.IsType<RenderTunnel>(manager.AcceptTicket(ready.Ticket));
        Assert.Null(manager.AcceptTicket(ready.Ticket));

        using var pair = await RenderTunnelTests.SocketPair.Open(ct);
        var pump = first.TunnelAsync(pair.Server, ct);
        var init = JsonSerializer.SerializeToUtf8Bytes(new
        {
            jsonrpc = "2.0", method = "session.init",
            @params = new {
                protocolVersion = 2, switchEpoch = 13, cameraSeq = 17, surfaceSeq = 1,
                transport = "ws", width = 320, height = 180, arenaId = req.ArenaId, adapterId = gpu.Id,
                settings = new { quality = new { preset = "low", maxFps = 60 }, appearance = new { },
                    mainImaging = new { }, aimbotImaging = new { } }
            }
        });
        await pair.Client.SendAsync(init.AsMemory(), WebSocketMessageType.Text, true, ct);
        await pair.Client.SendAsync(CameraFrame().AsMemory(), WebSocketMessageType.Binary, true, ct);
        bool configured = false, surface = false, loading = false;
        var buffer = new byte[320 * 180 * 4 + 32];
        while (true)
        {
            ValueWebSocketReceiveResult part;
            int received = 0;
            do
            {
                part = await pair.Client.ReceiveAsync(buffer.AsMemory(received), ct);
                received += part.Count;
            } while (!part.EndOfMessage);
            if (part.MessageType == WebSocketMessageType.Binary)
            {
                Assert.True(configured && surface && loading);
                Assert.Equal(buffer.Length, received);
                Assert.Equal(0x534d4642u, BinaryPrimitives.ReadUInt32LittleEndian(buffer));
                Assert.Equal((13UL << 32) | 17, BinaryPrimitives.ReadUInt64LittleEndian(buffer.AsSpan(16)));
                Assert.Contains(buffer.AsSpan(32).ToArray(), value => value > 0 && value < 255);
                break;
            }
            Assert.Equal(WebSocketMessageType.Text, part.MessageType);
            using var msg = JsonDocument.Parse(buffer.AsMemory(0, received));
            var args = msg.RootElement.GetProperty("params");
            switch (msg.RootElement.GetProperty("method").GetString())
            {
                case "session.ready":
                    configured = true;
                    Assert.False(args.GetProperty("adapterFallback").GetBoolean());
                    Assert.Equal(gpu.Id, args.GetProperty("adapterDetails")[args.GetProperty("activeAdapterIndex").GetInt32()].GetProperty("id").GetString());
                    break;
                case "surface.ready": surface = true; break;
                case "load.progress": loading = true; break;
                case "session.error": Assert.Fail(args.ToString()); break;
            }
        }

        var next = await manager.ConfigureAsync(req, ct);
        Assert.True(next.Running, next.Error);
        Assert.NotNull(manager.AcceptTicket(next.Ticket));
        var excess = await manager.ConfigureAsync(req, ct);
        Assert.False(excess.Running);
        Assert.Null(excess.Ticket);
        Assert.True(manager.GetStatus().Running);
        await pair.Client.SendAsync("""{"jsonrpc":"2.0","method":"session.shutdown"}"""u8.ToArray().AsMemory(),
            WebSocketMessageType.Text, true, ct);
        await pump;
        Assert.True(manager.GetStatus().Running);
        Assert.True(await manager.StopAsync(ct));
        Assert.False(manager.GetStatus().Running);
        Assert.Null(manager.AcceptTicket(next.Ticket));
        Assert.All(snapshots, s => Assert.Null(s.Ticket));
        var disk = RollingLogBuffer.ReadLatestLogFilesTail(_tmp, "SimMasterEngine_*.log");
        Assert.DoesNotContain(ready.Ticket, disk);
        Assert.Contains(gpu.Name, disk);
    }

    private static byte[] CameraFrame()
    {
        using var frame = new MemoryStream();
        using var writer = new BinaryWriter(frame);
        writer.Write(0x32465253u);
        writer.Write(13u);
        writer.Write(17u);
        writer.Write(3u); // camera mode, sensor flag and zero robot count
        writer.Write(4200d);
        foreach (var f in new[] { -8.2f, 0, .949f, -7, 0, .499f, 0, 0, 1, 51, .02f, 300 }) writer.Write(f);
        writer.Write(0u); // no projectiles
        writer.Write((ushort)0); // no props
        return frame.ToArray();
    }
}
