using System.Buffers.Binary;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using SimMaster.Mcu;
using SimMaster.Sensors;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class SensorsBridgeWslLifecycleTests : IDisposable
{
    private readonly string _tempRoot;
    private readonly AssetSlotPaths _assets;

    public SensorsBridgeWslLifecycleTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"wsl-sensors-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
        _assets = EngineAssetLocator.BuildAssetSlotPaths(Path.Combine(repoRoot, "assets"));
    }

    private sealed class FakeKeepaliveHandle(string distro) : IWslKeepaliveHandle
    {
        private int _disposed;
        private int _exited;

        public string Distro { get; } = distro;
        public bool Disposed => Volatile.Read(ref _disposed) != 0;
        public bool HasExited => Volatile.Read(ref _disposed) != 0 || Volatile.Read(ref _exited) != 0;
        public event Action? Exited;

        public void SimulateUnexpectedExit()
        {
            if (Interlocked.Exchange(ref _exited, 1) == 0 && Volatile.Read(ref _disposed) == 0)
                Exited?.Invoke();
        }

        public void Dispose()
        {
            Interlocked.Exchange(ref _disposed, 1);
        }
    }

    /// <summary>
    /// Performs a real USB/IP 1.1.1 OP_REQ_IMPORT (0x8003) handshake against <paramref name="server"/>
    /// over loopback so <see cref="UsbIpServer.CameraAttached"/> / <see cref="UsbIpServer.SerialAttached"/>
    /// truly transitions to true and tracks live TCP socket lifetime.
    /// </summary>
    private static async Task<TcpClient> ImportUsbIpDeviceAsync(UsbIpServer server, string busId, CancellationToken ct)
    {
        var client = new TcpClient(AddressFamily.InterNetwork);
        await client.ConnectAsync(IPAddress.Loopback, server.Port, ct);
        var stream = client.GetStream();

        var req = new byte[40];
        BinaryPrimitives.WriteUInt16BigEndian(req.AsSpan(0, 2), 0x0111);
        BinaryPrimitives.WriteUInt16BigEndian(req.AsSpan(2, 2), 0x8003);
        Encoding.ASCII.GetBytes(busId, req.AsSpan(8, 32));
        await stream.WriteAsync(req, ct);

        var repHeader = new byte[8];
        await stream.ReadExactlyAsync(repHeader, ct);
        var status = BinaryPrimitives.ReadUInt32BigEndian(repHeader.AsSpan(4, 4));
        if (status != 0)
        {
            client.Dispose();
            throw new InvalidOperationException($"USB/IP import of {busId} failed with status={status}");
        }

        var devDesc = new byte[312];
        await stream.ReadExactlyAsync(devDesc, ct);
        return client;
    }

    private static async Task WaitUntilAsync(Func<bool> predicate, TimeSpan timeout)
    {
        var deadline = DateTime.UtcNow + timeout;
        while (!predicate())
        {
            if (DateTime.UtcNow >= deadline)
                throw new TimeoutException("Condition was not met within timeout.");
            await Task.Delay(10);
        }
    }

    private static async Task<bool> IsSocketClosedByPeerAsync(TcpClient client, TimeSpan timeout)
    {
        using var cts = new CancellationTokenSource(timeout);
        try
        {
            var buf = new byte[1];
            int n = await client.GetStream().ReadAsync(buf, cts.Token);
            return n == 0;
        }
        catch (IOException)
        {
            return true;
        }
        catch (ObjectDisposedException)
        {
            return true;
        }
        catch (OperationCanceledException)
        {
            return false;
        }
    }

    [Fact]
    public async Task StaleMount_DetectsDroppedTcpAttachment_ReportsAccurateStatus_AndRemountsWithoutRedundantLogs()
    {
        var infoLogs = new List<string>();
        var warnLogs = new List<string>();
        var openClients = new List<TcpClient>();
        int camMountCalls = 0;
        int serMountCalls = 0;
        var keepalives = new List<FakeKeepaliveHandle>();
        Task importReady = Task.CompletedTask;

        // Capture both real disconnects. A slow test continuation can miss the
        // entire 250 ms retry window if it polls Attached after closing the clients.
        async Task<TaskCompletionSource> DropBothAsync(UsbIpServer server)
        {
            var camera = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var serial = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            var resume = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
            void Disconnected(UsbIpServer _, string bus)
            {
                if (bus == SensorRoute.CameraBus) camera.TrySetResult();
                if (bus == SensorRoute.SerialBus) serial.TrySetResult();
            }
            Assert.Equal(2, openClients.Count);
            Volatile.Write(ref importReady, resume.Task);
            server.ImportDisconnected += Disconnected;
            try
            {
                foreach (var client in openClients) client.Dispose();
                openClients.Clear();
                await Task.WhenAll(camera.Task, serial.Task).WaitAsync(TimeSpan.FromSeconds(3));
                Assert.False(server.CameraAttached);
                Assert.False(server.SerialAttached);
                return resume;
            }
            finally { server.ImportDisconnected -= Disconnected; }
        }

        var hooks = new SensorsBridgeTestHooks(
            ForceAutoMountSupported: true,
            ForceWslSupported: true,
            UseEphemeralMid360: true,
            DetectRouteAsync: (_, _) => Task.FromResult(SensorRoute.Local),
            StartWslKeepalive: distro =>
            {
                var h = new FakeKeepaliveHandle(distro);
                keepalives.Add(h);
                return h;
            },
            RunMountCommandAsync: async (spec, server, _, ct) =>
            {
                var busIdx = spec.Arguments.ToList().IndexOf("--bus");
                var bus = busIdx >= 0 ? spec.Arguments[busIdx + 1] : SensorRoute.CameraBus;
                // The simulated WSL host can reconnect only after its outage ends.
                // The coordinator's real backoff and cancellation still run.
                await Volatile.Read(ref importReady).WaitAsync(TimeSpan.FromSeconds(3), ct);
                var client = await ImportUsbIpDeviceAsync(server, bus, ct);
                openClients.Add(client);
                int rhPort;
                if (bus == SensorRoute.CameraBus)
                {
                    Interlocked.Increment(ref camMountCalls);
                    rhPort = 0;
                }
                else
                {
                    Interlocked.Increment(ref serMountCalls);
                    rhPort = 1;
                }
                return (0, $"{{\"ok\":true,\"attached\":[{{\"rhport\":{rhPort},\"symlinks\":[]}}]}}", string.Empty);
            },
            RunDetachCommandAsync: (_, _, _) => Task.FromResult((0, "{\"ok\":true}", string.Empty)));

        var options = new EngineCliOptions
        {
            Port = 0,
            ConfigDir = Path.Combine(_tempRoot, "cfg"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = false
        };

        await using var coord = new SensorsBridgeCoordinator(
            options,
            _assets,
            (_, msg) => infoLogs.Add(msg),
            (_, msg) => warnLogs.Add(msg),
            lease: null,
            testHooks: hooks);

        try
        {
            // 1. Enable camera + attach CDC serial -> both mount over real loopback USB/IP TCP sockets.
            var cdc = new CdcChannel("up", 1);
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Enabled: true,
                CameraMode: "uvc-mjpeg",
                UsbipPort: 0,
                SelectedWslDistro: "Ubuntu",
                CdcSerialEnabled: true), "wheel_leg", "r1", messenger: null);
            await coord.AttachCdcSerialAsync([cdc]);

            Assert.Equal(1, camMountCalls);
            Assert.Equal(1, serMountCalls);
            Assert.True(coord.ActiveUsbIpServer?.CameraAttached);
            Assert.True(coord.ActiveUsbIpServer?.SerialAttached);

            var attachedStatus = coord.GetStatus();
            Assert.Equal(["/dev/video0"], attachedStatus.CameraNodes);
            Assert.True(attachedStatus.CdcSerialAttached);
            Assert.Single(attachedStatus.SerialNodes!);

            // Unrelated configure (e.g. toggling MID-360 off / changing noise) while mounted & attached
            // must NOT remount AND must NOT log duplicate "Sensor bridge enabled:" lines!
            int enabledLogCountBefore = infoLogs.Count(m => m.StartsWith("Sensor bridge enabled:", StringComparison.Ordinal));
            Assert.Equal(1, enabledLogCountBefore);

            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                LidarNoiseMm: 10.0), "wheel_leg", "r-noop", messenger: null);

            Assert.Equal(1, camMountCalls);
            Assert.Equal(1, serMountCalls);
            Assert.Equal(1, infoLogs.Count(m => m.StartsWith("Sensor bridge enabled:", StringComparison.Ordinal)));

            // 2. Drop both USB/IP TCP connections externally (simulating WSL2 drop / vhci reset).
            var firstOutage = await DropBothAsync(coord.ActiveUsbIpServer!);

            // GetStatus() MUST immediately stop lying about /dev/video0 and /dev/ttyACM0!
            var droppedStatus = coord.GetStatus();
            Assert.Empty(droppedStatus.CameraNodes!);
            Assert.False(droppedStatus.CdcSerialAttached);
            Assert.Empty(droppedStatus.SerialNodes!);

            // No new configure or HIL command is sent after the TCP connection drops.
            firstOutage.SetResult();
            // Claim precedes the import reply. Wait for both clients to read it.
            await WaitUntilAsync(() => Volatile.Read(ref camMountCalls) >= 2 && Volatile.Read(ref serMountCalls) >= 2 &&
                coord.ActiveUsbIpServer is { CameraAttached: true, SerialAttached: true },
                TimeSpan.FromSeconds(3));

            Assert.Equal(2, camMountCalls);
            Assert.Equal(2, serMountCalls);
            Assert.True(coord.ActiveUsbIpServer?.CameraAttached);
            Assert.True(coord.ActiveUsbIpServer?.SerialAttached);

            var remountedStatus = coord.GetStatus();
            Assert.Equal(["/dev/video0"], remountedStatus.CameraNodes);
            Assert.True(remountedStatus.CdcSerialAttached);
            Assert.Single(remountedStatus.SerialNodes!);

            // Disable the camera and replace the MCU before the next retry.
            var secondOutage = await DropBothAsync(coord.ActiveUsbIpServer!);
            await coord.AttachCdcSerialAsync([]);
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(Enabled: false), "tunnel_sentry", "r-off", null);
            secondOutage.SetResult();
            await coord.AttachCdcSerialAsync([new CdcChannel("main", 1)]);
            await Task.Delay(400);
            Assert.Equal(2, camMountCalls);
            Assert.Equal(3, serMountCalls);
            Assert.False(coord.GetStatus().Enabled);
            Assert.Equal("main", Assert.Single(coord.GetStatus().SerialNodes!).BoardName);
        }
        finally
        {
            foreach (var c in openClients) c.Dispose();
        }
    }

    [Fact]
    public async Task LostCdc_CancelsPendingImportOnRobotSwitch_AndRestoresOnlyCurrentChannels()
    {
        int attempts = 0;
        var importing = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var clients = new List<TcpClient>();
        var hooks = new SensorsBridgeTestHooks(
            ForceAutoMountSupported: true,
            ForceWslSupported: true,
            DetectRouteAsync: (_, _) => Task.FromResult(SensorRoute.Local),
            StartWslKeepalive: distro => new FakeKeepaliveHandle(distro),
            RunMountCommandAsync: async (_, server, _, ct) =>
            {
                if (Interlocked.Increment(ref attempts) == 2)
                {
                    importing.SetResult();
                    await Task.Delay(Timeout.Infinite, ct);
                }
                clients.Add(await ImportUsbIpDeviceAsync(server, SensorRoute.SerialBus, ct));
                return (0, "{\"ok\":true}", string.Empty);
            },
            RunDetachCommandAsync: (_, _, _) => Task.FromResult((0, "", "")));
        var options = new EngineCliOptions { Port = 0, ConfigDir = _tempRoot, LoopbackOnly = false };
        await using var coord = new SensorsBridgeCoordinator(options, _assets, (_, _) => { }, (_, _) => { }, null, hooks);
        try
        {
            coord.SetDesiredCdcSerial([new CdcChannel("up", 1)]);
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                CdcSerialEnabled: true, UsbipPort: 0, SelectedWslDistro: "Ubuntu"), "wheel_leg", "r1", null);
            Assert.Single(clients).Dispose();
            await importing.Task.WaitAsync(TimeSpan.FromSeconds(3));
            await coord.AttachCdcSerialAsync([new CdcChannel("main", 1)]).WaitAsync(TimeSpan.FromSeconds(3));
            Assert.Equal(3, attempts);
            Assert.Equal("main", Assert.Single(coord.GetStatus().SerialNodes!).BoardName);
        }
        finally
        {
            foreach (var client in clients) client.Dispose();
        }
    }

    [Fact]
    public async Task LostCamera_StopsAfterThreeBackoffAttempts_AndManualDisableStaysOff()
    {
        int attempts = 0;
        int keepalives = 0;
        TcpClient? client = null;
        var delays = new List<long>();
        var watch = new Stopwatch();
        var hooks = new SensorsBridgeTestHooks(
            ForceAutoMountSupported: true,
            ForceWslSupported: true,
            DetectRouteAsync: (_, _) => Task.FromResult(SensorRoute.Local),
            StartWslKeepalive: distro => { keepalives++; return new FakeKeepaliveHandle(distro); },
            RunMountCommandAsync: async (_, server, _, ct) =>
            {
                if (Interlocked.Increment(ref attempts) == 1)
                {
                    client = await ImportUsbIpDeviceAsync(server, SensorRoute.CameraBus, ct);
                    return (0, "{\"ok\":true}", string.Empty);
                }
                delays.Add(watch.ElapsedMilliseconds);
                watch.Restart();
                return (1, "", "test mount failure");
            },
            RunDetachCommandAsync: (_, _, _) => Task.FromResult((0, "", "")));
        var options = new EngineCliOptions { Port = 0, ConfigDir = _tempRoot, LoopbackOnly = false };
        await using var coord = new SensorsBridgeCoordinator(options, _assets, (_, _) => { }, (_, _) => { }, null, hooks);
        await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
            Enabled: true, UsbipPort: 0, SelectedWslDistro: "Ubuntu"), "wheel_leg", "r1", null);
        watch.Start();
        Assert.NotNull(client);
        client.Dispose();
        await WaitUntilAsync(() => Volatile.Read(ref attempts) == 4, TimeSpan.FromSeconds(9));
        await Task.Delay(400);
        Assert.Equal(4, attempts);
        Assert.Equal(1, keepalives);
        Assert.True(delays[0] >= 200 && delays[1] >= 900 && delays[2] >= 3900);
        Assert.Equal("test mount failure", coord.GetStatus().LastError);
        await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(Enabled: false), "wheel_leg", "r2", null);
        Assert.Null(coord.ActiveUsbIpServer);
        Assert.Null(coord.ActiveWslKeepaliveDistro);
    }

    [Fact]
    public async Task DetachAlwaysRunsAfterServerRemovesDeviceOrClosesSockets_AndDisposeStaysWithinShutdownBudget()
    {
        var timeline = new List<string>();
        TcpClient? camClient = null;
        TcpClient? serClient = null;
        FakeKeepaliveHandle? activeKeepalive = null;
        SensorsBridgeCoordinator? coordRef = null;

        var hooks = new SensorsBridgeTestHooks(
            ForceAutoMountSupported: true,
            ForceWslSupported: true,
            UseEphemeralMid360: true,
            DetectRouteAsync: (_, _) => Task.FromResult(SensorRoute.Local),
            StartWslKeepalive: distro =>
            {
                var h = new FakeKeepaliveHandle(distro);
                activeKeepalive = h;
                timeline.Add($"keepalive.start:{distro}");
                return h;
            },
            RunMountCommandAsync: async (spec, server, _, ct) =>
            {
                var busIdx = spec.Arguments.ToList().IndexOf("--bus");
                var bus = busIdx >= 0 ? spec.Arguments[busIdx + 1] : SensorRoute.CameraBus;
                var client = await ImportUsbIpDeviceAsync(server, bus, ct);
                if (bus == SensorRoute.CameraBus)
                {
                    camClient?.Dispose();
                    camClient = client;
                    return (0, "{\"ok\":true,\"attached\":[{\"rhport\":0,\"symlinks\":[]}]}", string.Empty);
                }
                else
                {
                    serClient?.Dispose();
                    serClient = client;
                    return (0, "{\"ok\":true,\"attached\":[{\"rhport\":1,\"symlinks\":[]}]}", string.Empty);
                }
            },
            RunDetachCommandAsync: async (spec, _, _) =>
            {
                var args = spec.Arguments.ToList();
                var detachIdx = args.IndexOf("--detach");
                var portArg = detachIdx >= 0 && detachIdx + 1 < args.Count ? args[detachIdx + 1] : "?";
                var server = coordRef!.ActiveUsbIpServer;

                if (portArg == "0")
                {
                    // Camera MUST already be detached/closed on server BEFORE --detach runs!
                    Assert.False(server?.CameraAttached == true, "Server camera was still attached when --detach started!");
                    if (camClient is not null)
                    {
                        var closed = await IsSocketClosedByPeerAsync(camClient, TimeSpan.FromSeconds(2));
                        Assert.True(closed, "Camera TCP socket was NOT closed by server before --detach ran!");
                    }
                    timeline.Add($"detach:cam:keepaliveDisposed={activeKeepalive?.Disposed}");
                }
                else if (portArg == "1")
                {
                    Assert.False(server?.SerialAttached == true, "Server serial was still attached when --detach started!");
                    if (serClient is not null)
                    {
                        var closed = await IsSocketClosedByPeerAsync(serClient, TimeSpan.FromSeconds(2));
                        Assert.True(closed, "Serial TCP socket was NOT closed by server before --detach ran!");
                    }
                    timeline.Add($"detach:ser:keepaliveDisposed={activeKeepalive?.Disposed}");
                }
                return (0, "{\"ok\":true}", string.Empty);
            });

        var options = new EngineCliOptions
        {
            Port = 0,
            ConfigDir = Path.Combine(_tempRoot, "cfg2"),
            LogDir = Path.Combine(_tempRoot, "logs2"),
            LoopbackOnly = false
        };

        var coord = new SensorsBridgeCoordinator(
            options,
            _assets,
            (_, _) => { },
            (_, _) => { },
            lease: null,
            testHooks: hooks);
        coordRef = coord;

        try
        {
            // Mount both camera + serial
            var cdc = new CdcChannel("up", 1);
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Enabled: true,
                CameraMode: "uvc-mjpeg",
                UsbipPort: 0,
                SelectedWslDistro: "Ubuntu",
                CdcSerialEnabled: true), "wheel_leg", "d1", messenger: null);
            await coord.AttachCdcSerialAsync([cdc]);
            Assert.True(coord.ActiveUsbIpServer?.CameraAttached);
            Assert.True(coord.ActiveUsbIpServer?.SerialAttached);

            // Case 1: Re-export camera (uvc-mjpeg -> hikvision-u3v) closes old camera socket BEFORE detach!
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Enabled: true,
                CameraMode: "hikvision-u3v"), "wheel_leg", "d2", messenger: null);
            Assert.Contains("detach:cam:keepaliveDisposed=False", timeline);
            Assert.True(coord.ActiveUsbIpServer?.CameraAttached);

            // Case 2: Disable camera while serial remains active closes camera socket BEFORE detach!
            timeline.Clear();
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Enabled: false), "wheel_leg", "d3", messenger: null);
            Assert.Contains("detach:cam:keepaliveDisposed=False", timeline);
            Assert.True(coord.ActiveUsbIpServer?.SerialAttached);
            Assert.False(activeKeepalive!.Disposed); // serial still active -> keepalive remains alive

            // Re-enable camera so BOTH are mounted when testing DisposeAsync!
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Enabled: true,
                CameraMode: "uvc-mjpeg"), "wheel_leg", "d4", messenger: null);
            Assert.True(coord.ActiveUsbIpServer?.CameraAttached);
            Assert.True(coord.ActiveUsbIpServer?.SerialAttached);

            // Case 3: DisposeAsync closes UsbIpServer FIRST, runs detach while keepalive is still warm,
            // stops keepalive LAST, and completes well under the 3.2s shutdown budget!
            timeline.Clear();
            var sw = Stopwatch.StartNew();
            await coord.DisposeAsync();
            sw.Stop();

            Assert.True(sw.ElapsedMilliseconds < 2500, $"DisposeAsync took {sw.ElapsedMilliseconds}ms, exceeding budget!");
            Assert.Contains("detach:cam:keepaliveDisposed=False", timeline);
            Assert.Contains("detach:ser:keepaliveDisposed=False", timeline);
            Assert.True(activeKeepalive.Disposed, "WSL keepalive must be disposed at the end of DisposeAsync.");
        }
        finally
        {
            camClient?.Dispose();
            serClient?.Dispose();
            await coord.DisposeAsync();
        }
    }

    [Fact]
    public async Task WslKeepalive_TransitionsAcrossSensorsDistroSwitchUnexpectedExitAndLoopbackMode()
    {
        var started = new List<FakeKeepaliveHandle>();
        int detectCalls = 0;
        int mountCalls = 0;
        var openClients = new List<TcpClient>();

        var hooks = new SensorsBridgeTestHooks(
            ForceAutoMountSupported: true,
            ForceWslSupported: true,
            UseEphemeralMid360: true,
            DetectRouteAsync: (_, _) =>
            {
                detectCalls++;
                return Task.FromResult(SensorRoute.Local);
            },
            StartWslKeepalive: distro =>
            {
                var h = new FakeKeepaliveHandle(distro);
                started.Add(h);
                return h;
            },
            RunMountCommandAsync: async (spec, server, _, ct) =>
            {
                mountCalls++;
                var busIdx = spec.Arguments.ToList().IndexOf("--bus");
                var bus = busIdx >= 0 ? spec.Arguments[busIdx + 1] : SensorRoute.CameraBus;
                var client = await ImportUsbIpDeviceAsync(server, bus, ct);
                openClients.Add(client);
                return (0, "{\"ok\":true,\"attached\":[{\"rhport\":0,\"symlinks\":[]}]}", string.Empty);
            },
            RunDetachCommandAsync: (_, _, _) => Task.FromResult((0, "{\"ok\":true}", string.Empty)));

        var options = new EngineCliOptions
        {
            Port = 0,
            ConfigDir = Path.Combine(_tempRoot, "cfg3"),
            LogDir = Path.Combine(_tempRoot, "logs3"),
            LoopbackOnly = false
        };

        await using var coord = new SensorsBridgeCoordinator(
            options,
            _assets,
            (_, _) => { },
            (_, _) => { },
            lease: null,
            testHooks: hooks);

        try
        {
            // 0. Initially idle -> no keepalive.
            Assert.Empty(started);
            Assert.Null(coord.ActiveWslKeepaliveDistro);

            // 1. Enable camera on Ubuntu -> starts 1 keepalive for Ubuntu.
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Enabled: true,
                UsbipPort: 0,
                SelectedWslDistro: "Ubuntu"), "wheel_leg", "k1", messenger: null);

            Assert.Single(started);
            Assert.Equal("Ubuntu", coord.ActiveWslKeepaliveDistro);
            Assert.False(started[0].Disposed);
            Assert.Equal(1, detectCalls);
            Assert.Equal(1, mountCalls);

            // 2. Also enable MID-360 on same distro -> reuses existing keepalive without restarting!
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Mid360UdpEnabled: true,
                Mid360TargetHost: "127.0.0.1",
                Mid360TargetPort: 56301), "wheel_leg", "k2", messenger: null);

            Assert.Single(started);
            Assert.Equal("Ubuntu", coord.ActiveWslKeepaliveDistro);
            Assert.False(started[0].Disposed);

            // 3. Disable camera while MID-360 stays enabled -> keepalive MUST stay alive!
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Enabled: false), "wheel_leg", "k3", messenger: null);

            Assert.Single(started);
            Assert.Equal("Ubuntu", coord.ActiveWslKeepaliveDistro);
            Assert.False(started[0].Disposed);

            // 4. Switch distro Ubuntu -> Debian while MID-360 is active -> stops Ubuntu, starts Debian!
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                SelectedWslDistro: "Debian"), "wheel_leg", "k4", messenger: null);

            Assert.Equal(2, started.Count);
            Assert.True(started[0].Disposed);
            Assert.Equal("Debian", coord.ActiveWslKeepaliveDistro);
            Assert.False(started[1].Disposed);
            Assert.Equal(2, detectCalls);

            // 5. Re-enable camera on Debian, then simulate unexpected keepalive exit (e.g. `wsl --shutdown`).
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Enabled: true), "wheel_leg", "k5", messenger: null);
            Assert.Equal(2, mountCalls);

            var previousFeed = coord.Mid360Feed;
            started[1].SimulateUnexpectedExit();
            Assert.Null(coord.ActiveWslKeepaliveDistro);
            Assert.False(coord.GetStatus().Mid360UdpEnabled);

            await WaitUntilAsync(() => coord.GetStatus().Mid360UdpEnabled && coord.ActiveUsbIpServer?.CameraAttached == true,
                TimeSpan.FromSeconds(3));
            Assert.NotSame(previousFeed, coord.Mid360Feed);

            Assert.Equal(3, started.Count);
            Assert.Equal("Debian", coord.ActiveWslKeepaliveDistro);
            Assert.False(started[2].Disposed);
            Assert.Equal(3, detectCalls);
            Assert.Equal(3, mountCalls);

            // 6. Disable ALL sensors -> stops keepalive cleanly!
            await coord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
                Enabled: false,
                Mid360UdpEnabled: false), "wheel_leg", "k7", messenger: null);

            Assert.True(started[2].Disposed);
            Assert.Null(coord.ActiveWslKeepaliveDistro);
        }
        finally
        {
            foreach (var c in openClients) c.Dispose();
        }

        // 7. LoopbackOnly mode NEVER starts any WSL keepalive even with ForceWslSupported=true!
        var loopbackKeepalives = new List<FakeKeepaliveHandle>();
        await using var loopbackCoord = new SensorsBridgeCoordinator(
            options with { LoopbackOnly = true },
            _assets,
            (_, _) => { },
            (_, _) => { },
            lease: null,
            testHooks: hooks with
            {
                StartWslKeepalive = d =>
                {
                    var h = new FakeKeepaliveHandle(d);
                    loopbackKeepalives.Add(h);
                    return h;
                }
            });

        await loopbackCoord.HandleConfigureAsync("c1", new SensorsConfigurePayload(
            Enabled: true,
            UsbipPort: 0,
            SelectedWslDistro: "Ubuntu",
            Mid360UdpEnabled: true), "wheel_leg", "lb1", messenger: null);

        Assert.Empty(loopbackKeepalives);
        Assert.Null(loopbackCoord.ActiveWslKeepaliveDistro);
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
