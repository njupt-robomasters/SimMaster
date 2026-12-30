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
        Assert.Equal("未检测到可用硬件 Vulkan 驱动 (exitCode=7)", RenderChild.PublicError(error));
    }

    [Theory]
    [InlineData("光追渲染器已退出 (exitCode=-8)\n[stderr] /home/test/私密", "光追渲染器已退出 (exitCode=-8)")]
    [InlineData("Vulkan ICD /private/settings (exitCode=1)/leak", "未检测到可用硬件 Vulkan 驱动")]
    [InlineData("Arena asset not found: /Users/test/私密\n(exitCode=2)", "场地资源未就绪")]
    [InlineData("Invalid render dimensions (exitCode=token)", "渲染尺寸无效")]
    [InlineData("No Metal device in /private/tmp", "光追渲染器不可用")]
    [InlineData("C:\\Users\\admin\\settings.json", "光追渲染器已退出")]
    public void RemoteErrorsOnlyCarryACategoryAndNumericExitCode(string raw, string expected)
    {
        Assert.Equal(expected, RenderChild.PublicError(raw));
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

    private static ControllerGrant Grant(ControlLeaseManager leases, string clientId, string token)
    {
        Assert.True(leases.TryRegisterClient(clientId, "browser", clientId, token, out _));
        return Assert.IsType<ControllerGrant>(leases.CaptureController(clientId, token));
    }

    [PosixFact]
    public async Task StartupFailureBeforeHandshakeRetainsBothPipesOnDiskAndInReply()
    {
        if (OperatingSystem.IsWindows()) return;
        var executable = Path.Combine(_tmp, "render");
        await File.WriteAllTextAsync(executable, """
            #!/bin/sh
            i=1
            while [ "$i" -le 40 ]; do
                echo "adapter $i"
                echo "driver $i" >&2
                i=$((i+1))
            done
            echo 'raw startup detail' >&2
            echo 'SIMMASTER_GRAPHICS {"gpu":3,"driver":"invalid"}' >&2
            echo 'libvulkan.so.1: cannot open shared object file' >&2
            printf '驱动探测中止' >&2
            printf 'device discovery failed'
            exit 1
            """);
        File.SetUnixFileMode(executable, UnixFileMode.UserExecute | UnixFileMode.UserRead | UnixFileMode.UserWrite);
        var paths = UserDataPaths.Resolve(_tmp, _tmp);
        var root = Path.Combine(TestPaths.FindRepoRoot(), "assets");
        await using var manager = new RenderProcessManager(paths, AssetSlotLocator.FromRoot(root), _logger, _logs, executable);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var status = await manager.ConfigureAsync(Grant(new(), "browser", "conn"), new(true, 640, 480), timeout.Token);
        Assert.False(status.Running);
        Assert.Null(status.Ticket);
        Assert.NotNull(status.Error);
        Assert.StartsWith("未检测到可用硬件 Vulkan 驱动", status.Error);
        Assert.Equal(status.Error, manager.GetStatus().Error);
        Assert.Equal(32, status.Error.Split('\n').Count(line => line.StartsWith("[stderr] ")));
        Assert.Equal(32, status.Error.Split('\n').Count(line => line.StartsWith("[stdout] ")));
        var disk = RollingLogBuffer.ReadLatestLogFilesTail(_tmp, "SimMasterEngine_*.log");
        foreach (var line in new[]
        {
            "[stderr] driver 13", "[stderr] driver 40", "[stdout] adapter 10", "[stdout] adapter 40",
            "[stderr] raw startup detail", "[stderr] libvulkan.so.1: cannot open shared object file",
            "[stderr] 驱动探测中止", "[stdout] device discovery failed",
        })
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
        var owner = Grant(new(), "owner", "first");
        var req = new EngineRenderConfigurePayload(true, 320, 180, "auto", "rmuc2027_7v7");
        var unavailable = await manager.ConfigureAsync(owner, req, ct);
        Assert.False(unavailable.Running);
        Assert.Null(unavailable.Ticket);
        manager.UpdateAssets(AssetSlotLocator.FromRoot(Path.Combine(TestPaths.FindRepoRoot(), "assets")));

        var devices = await GpuEnumerator.ProbeAsync(executable, _logger, _logs, ct);
        var gpu = Assert.IsType<RenderAdapterDetailDto>(devices.First());
        Assert.Matches("^(vulkan|metal|dxgi):[0-9a-f]+$", gpu.Id);
        var stale = await manager.ConfigureAsync(owner, req, ct);
        Assert.True(stale.Running, stale.Error);
        var ready = await manager.ConfigureAsync(owner, req, ct);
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
                    mainImaging = new { }, aimbotImaging = new { ispProfile = "hikvision-low-exp" },
                    industrial = new { enabled = true, width = 1440, height = 1080, targetFps = 60 } }
            }
        });
        await pair.Client.SendAsync(init.AsMemory(), WebSocketMessageType.Text, true, ct);
        await pair.Client.SendAsync(CameraFrame().AsMemory(), WebSocketMessageType.Binary, true, ct);
        bool configured = false, surface = false, loading = false;
        bool viewport = false, industrial = false;
        var buffer = new byte[1440 * 1080 * 4 + 32];
        while (!viewport || !industrial)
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
                if (BinaryPrimitives.ReadUInt32LittleEndian(buffer) == EngineProtocolConstants.SmicMagic)
                {
                    Assert.False(industrial);
                    Assert.Equal(buffer.Length, received);
                    CheckIndustrialFrame(buffer);
                    industrial = true;
                }
                else
                {
                    Assert.False(viewport);
                    Assert.Equal(320 * 180 * 4 + 32, received);
                    Assert.Equal(0x534d4642u, BinaryPrimitives.ReadUInt32LittleEndian(buffer));
                    Assert.Equal((13UL << 32) | 17, BinaryPrimitives.ReadUInt64LittleEndian(buffer.AsSpan(16)));
                    Assert.Contains(buffer.AsSpan(32, received - 32).ToArray(), value => value > 0 && value < 255);
                    viewport = true;
                }
                continue;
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

        var next = await manager.ConfigureAsync(owner, req, ct);
        Assert.True(next.Running, next.Error);
        var second = Assert.IsType<RenderTunnel>(manager.AcceptTicket(next.Ticket));
        using var warmup = await RenderTunnelTests.SocketPair.Open(ct);
        var nextPump = second.TunnelAsync(warmup.Server, ct);
        var excess = await manager.ConfigureAsync(owner, req, ct);
        Assert.False(excess.Running);
        Assert.Null(excess.Ticket);
        Assert.True(manager.GetStatus().Running);
        Assert.Null(manager.GetStatus().Error);
        await warmup.Client.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "cancel", ct);
        var replacement = await manager.ConfigureAsync(owner, req, ct);
        Assert.True(replacement.Running, replacement.Error);
        Assert.NotNull(manager.AcceptTicket(replacement.Ticket));
        await nextPump;
        Assert.False(pump.IsCompleted);
        Assert.Null(manager.AcceptTicket(next.Ticket));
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

    [Fact]
    public void GrantTracksControllerConnectionAndEpochWithoutRevokingOnFollowerChanges()
    {
        var leases = new ControlLeaseManager();
        var owner = Grant(leases, "a", "one");
        Assert.Null(leases.CaptureController("a", "other"));
        Assert.True(leases.TryRegisterClient("b", "browser", "B", "two", out _));
        Assert.Null(leases.CaptureController("b", "two"));
        Assert.True(leases.TryRegisterClient("a", "browser", "A", "one", out _));
        Assert.False(owner.Revoked.IsCancellationRequested);
        Assert.False(leases.Takeover("b", ownerToken: "wrong").Succeeded);
        Assert.True(leases.Takeover("b", ownerToken: "two").Succeeded);
        Assert.True(owner.Revoked.IsCancellationRequested);
        var replacement = Assert.IsType<ControllerGrant>(leases.CaptureController("b", "two"));
        Assert.True(replacement.Epoch > owner.Epoch);
        leases.UnregisterClient("a", "one");
        Assert.False(replacement.Revoked.IsCancellationRequested);
        Assert.True(leases.TryRegisterClient("b", "browser", "B", "new", out _, replaceExistingOwner: true));
        Assert.True(replacement.Revoked.IsCancellationRequested);
        Assert.False(leases.Takeover("b", ownerToken: "two").Succeeded);
        var current = Assert.IsType<ControllerGrant>(leases.CaptureController("b", "new"));
        Assert.True(current.Epoch > replacement.Epoch);
        leases.UnregisterClient("b", "two");
        Assert.False(current.Revoked.IsCancellationRequested);
        leases.UnregisterClient("b", "new");
        Assert.True(current.Revoked.IsCancellationRequested);
    }

    [NativeFact]
    public async Task TakeoverDisconnectAndSocketReplacementStopTheLiveChannelAndRevokeItsPendingTicket()
    {
        var executable = Environment.GetEnvironmentVariable("SIMMASTER_TEST_RENDER")!;
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(45));
        var ct = timeout.Token;
        var paths = UserDataPaths.Resolve(_tmp, _tmp);
        var assets = AssetSlotLocator.FromRoot(Path.Combine(TestPaths.FindRepoRoot(), "assets"));
        await using var manager = new RenderProcessManager(paths, assets, _logger, _logs, executable);
        var leases = new ControlLeaseManager();
        var owner = Grant(leases, "A", "first");
        var request = new EngineRenderConfigurePayload(true, 320, 180);
        var first = await manager.ConfigureAsync(owner, request, ct);
        var live = Assert.IsType<RenderTunnel>(manager.AcceptTicket(first.Ticket));
        using var pair = await RenderTunnelTests.SocketPair.Open(ct);
        var pump = live.TunnelAsync(pair.Server, ct);
        await pair.Client.SendAsync("""{"jsonrpc":"2.0","method":"adapters.list","id":4}"""u8.ToArray().AsMemory(),
            WebSocketMessageType.Text, true, ct);
        var adapters = await pair.Read(WebSocketMessageType.Text, ct);
        using var response = JsonDocument.Parse(adapters);
        Assert.Equal(4, response.RootElement.GetProperty("id").GetInt32());
        var warm = await manager.ConfigureAsync(owner, request, ct);
        Assert.NotNull(warm.Ticket);
        Assert.True(leases.TryRegisterClient("B", "browser", "B", "other", out _));
        Assert.True(leases.Takeover("B", ownerToken: "other").Succeeded);
        Assert.True(live.Revoked);
        Assert.Null(manager.AcceptTicket(warm.Ticket));
        Assert.False(manager.GetStatus().Running);
        await pump.WaitAsync(ct);

        var next = Assert.IsType<ControllerGrant>(leases.CaptureController("B", "other"));
        var pending = await manager.ConfigureAsync(next, request, ct);
        Assert.NotNull(pending.Ticket);
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() => manager.ConfigureAsync(owner, request with { Enabled = false }, ct));
        Assert.True(manager.GetStatus().Running);
        leases.UnregisterClient("B", "other");
        Assert.Null(manager.AcceptTicket(pending.Ticket));
        var restored = Assert.IsType<ControllerGrant>(leases.CaptureController("A", "first"));
        Assert.True(restored.Epoch > owner.Epoch);
        var reloaded = await manager.ConfigureAsync(restored, request, ct);
        Assert.NotNull(reloaded.Ticket);
        Assert.True(leases.TryRegisterClient("A", "browser", "A", "new", out _, replaceExistingOwner: true));
        Assert.Null(manager.AcceptTicket(reloaded.Ticket));
        Assert.False(manager.GetStatus().Running);
        Assert.DoesNotContain("SIMMASTER_RENDER_NONCE", _logs.SnapshotText());
    }

    private static void CheckIndustrialFrame(ReadOnlySpan<byte> packet)
    {
        Assert.True(SmicFrameParser.TryParse(packet, out var header, out var pixels, out var error), error);
        Assert.Equal((SmicCodec.Rgba8, 1440u, 1080u, 4_200_000_000UL),
            (header.Codec, header.Width, header.Height, header.TimestampNs));
        Assert.NotEqual(-1, pixels.IndexOfAnyInRange((byte)1, (byte)254));
    }

    private static byte[] CameraFrame()
    {
        using var frame = new MemoryStream();
        using var writer = new BinaryWriter(frame);
        writer.Write(0x32465253u);
        writer.Write(13u);
        writer.Write(17u);
        writer.Write(0x103u); // camera mode, sensor flag and zero robot count
        writer.Write(4200d);
        foreach (float fov in new[] { 51f, 42f })
            foreach (var f in new[] { -8.2f, 0, .949f, -7, 0, .499f, 0, 0, 1, fov, .02f, 300 }) writer.Write(f);
        writer.Write(0u); // no projectiles
        writer.Write((ushort)0); // no props
        return frame.ToArray();
    }
}
