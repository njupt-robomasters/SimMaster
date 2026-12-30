using System.Diagnostics;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Core.Platform;

namespace SimMaster.Sensors;

/// <summary>
/// Livox MID-360 UDP bridge. One physical UDP source address per mount when available.
/// Physics-decoupled: consumes scans/IMU from any <see cref="IMid360Source"/> (e.g. frontend WS <see cref="Mid360Feed"/>)
/// and emits standards-compliant Livox Ethernet v0 UDP packets with real measured telemetry.
/// </summary>
public sealed class Mid360Bridge : IDisposable
{
    private sealed class Device : IDisposable
    {
        public UdpClient Discovery { get; }
        public UdpClient Command { get; }
        public UdpClient State { get; }
        public UdpClient Points { get; }
        public UdpClient Imu { get; }
        public Mid360Protocol Protocol { get; }
        public int Offset { get; }
        public byte Frame;
        public ushort ImuCount;
        public uint StateSeq;

        public Device(
            RobotMount mount,
            int index,
            IPAddress address,
            IPAddress target,
            int offset,
            bool ephemeral,
            int? targetPointPort,
            int? targetImuPort)
        {
            Offset = offset;
            UdpClient Open(int port, bool sharePort = false)
            {
                var client = new UdpClient(AddressFamily.InterNetwork);
                try
                {
                    if (sharePort)
                    {
                        PlatformServices.EnableUdpPortSharing(client.Client);
                        client.EnableBroadcast = true;
                        TryEnablePacketInfo(client.Client);
                    }
                    client.Client.Bind(new IPEndPoint(address, ephemeral ? 0 : port + offset));
                    return client;
                }
                catch
                {
                    client.Dispose();
                    throw;
                }
            }
            try
            {
                Discovery = Open(56000, sharePort: !ephemeral);
                Command = Open(56100);
                State = Open(56200);
                Points = Open(56300);
                Imu = Open(56400);

                int ResolveHostPort(int standardPort, int? explicitPort)
                {
                    if (explicitPort is > 0 and <= 65535)
                        return Math.Clamp(explicitPort.Value + index, 1, 65535);
                    return ephemeral ? 0 : standardPort + offset + index;
                }

                var pointHost = new IPEndPoint(target, ResolveHostPort(56301, targetPointPort));
                var imuHost = new IPEndPoint(target, ResolveHostPort(56401, targetImuPort));
                var stateHost = new IPEndPoint(target, ephemeral ? 0 : 56201 + offset + index);
                Protocol = new(index, mount, Endpoint(Command), Endpoint(Points).Port, Endpoint(Imu).Port,
                    new(pointHost, imuHost, stateHost), statePort: Endpoint(State).Port);
            }
            catch
            {
                Dispose();
                throw;
            }
        }

        public void Dispose()
        {
            Discovery?.Dispose();
            Command?.Dispose();
            State?.Dispose();
            Points?.Dispose();
            Imu?.Dispose();
        }
    }

    private readonly IMid360Source source;
    private readonly bool ownsSource;
    private readonly List<Device> devices = [];
    private readonly IPAddress? pairedPeer;
    private readonly HashSet<IPAddress> deviceAddresses = [];
    private readonly UdpClient? broadcastDiscovery;
    private readonly CancellationTokenSource stop = new();
    private readonly List<Task> tasks = [];
    private readonly Action<string> log;
    private readonly object rateGate = new();
    private readonly Queue<(long TimestampTicks, int Points)> pointRateWindow = new();
    private readonly Queue<long> scanRateWindow = new();
    private readonly Queue<long> imuRateWindow = new();
    private long pointRateWindowSum;
    private long lastPointSendTicks;
    private long lastScanSendTicks;
    private long lastImuSendTicks;
    private long pointPackets, pointsSent, scansSent, imuPackets;
    private float noiseMm;
    private int disposed;

    public long PointPackets => Interlocked.Read(ref pointPackets);
    public long PointsSent => Interlocked.Read(ref pointsSent);
    public long ScansSent => Interlocked.Read(ref scansSent);
    public long ImuPackets => Interlocked.Read(ref imuPackets);

    /// <summary>Gaussian radial range noise standard deviation in millimeters (0..50 mm).</summary>
    public float NoiseMm
    {
        get => Volatile.Read(ref noiseMm);
        set => Volatile.Write(ref noiseMm, float.IsFinite(value) ? Math.Clamp(value, 0f, SensorSettings.MaxLidarNoiseMm) : 0f);
    }

    /// <summary>Real measured points/sec actually transmitted over UDP in the trailing 1-second window.</summary>
    public double MeasuredPointsPerSec
    {
        get
        {
            var now = Stopwatch.GetTimestamp();
            lock (rateGate)
            {
                PrunePointRateWindowUnlocked(now);
                if (pointRateWindow.Count == 0) return 0;
                if (now - lastPointSendTicks > Stopwatch.Frequency * 1.5) return 0;
                var spanSec = Math.Max(0.1, (now - pointRateWindow.Peek().TimestampTicks) / (double)Stopwatch.Frequency);
                return pointRateWindowSum / spanSec;
            }
        }
    }

    /// <summary>Real measured scan frame rate (Hz) actually transmitted over UDP in the trailing 1-second window.</summary>
    public double MeasuredScanHz
    {
        get
        {
            var now = Stopwatch.GetTimestamp();
            lock (rateGate)
            {
                PruneTimestampWindowUnlocked(scanRateWindow, now);
                if (scanRateWindow.Count == 0) return 0;
                if (now - lastScanSendTicks > Stopwatch.Frequency * 1.5) return 0;
                var spanSec = Math.Max(0.1, (now - scanRateWindow.Peek()) / (double)Stopwatch.Frequency);
                return scanRateWindow.Count / spanSec;
            }
        }
    }

    /// <summary>Real measured IMU packet rate (Hz) actually transmitted over UDP in the trailing 1-second window.</summary>
    public double MeasuredImuHz
    {
        get
        {
            var now = Stopwatch.GetTimestamp();
            lock (rateGate)
            {
                PruneTimestampWindowUnlocked(imuRateWindow, now);
                if (imuRateWindow.Count == 0) return 0;
                if (now - lastImuSendTicks > Stopwatch.Frequency * 1.5) return 0;
                var spanSec = Math.Max(0.1, (now - imuRateWindow.Peek()) / (double)Stopwatch.Frequency);
                return imuRateWindow.Count / spanSec;
            }
        }
    }

    private long _lastClientMs = -10000;
    public bool HasRecentClient => Environment.TickCount64 - Interlocked.Read(ref _lastClientMs) < 5000;
    public string ConfigJson { get; }
    public IReadOnlyList<string> SourceAddresses { get; }
    public string PrimarySourceAddress => SourceAddresses.Count > 0 ? SourceAddresses[0] : "";
    public int DiscoveryPort => devices.Count > 0 ? Endpoint(devices[0].Discovery).Port : 0;
    public int CommandPort => devices.Count > 0 ? Endpoint(devices[0].Command).Port : 0;
    public int StatePort => devices.Count > 0 ? Endpoint(devices[0].State).Port : 0;
    public int PointPort => devices.Count > 0 ? Endpoint(devices[0].Points).Port : 0;
    public int ImuPort => devices.Count > 0 ? Endpoint(devices[0].Imu).Port : 0;
    public bool BroadcastListening => broadcastDiscovery != null;
    internal IPEndPoint? BroadcastDiscoveryEndpoint => broadcastDiscovery is not null ? Endpoint(broadcastDiscovery) : null;
    internal IPEndPoint DiscoveryEndpoint(int index) => Endpoint(devices[index].Discovery);
    internal IPEndPoint CommandEndpoint(int index) => Endpoint(devices[index].Command);
    internal IPEndPoint StateEndpoint(int index) => Endpoint(devices[index].State);
    private static IPEndPoint Endpoint(UdpClient socket) => (IPEndPoint)socket.Client.LocalEndPoint!;

    public Mid360Bridge(
        IMid360Source source,
        int count,
        IPAddress target,
        IPAddress local,
        bool ephemeral = false,
        Action<string>? log = null,
        int basePortOffset = 0,
        int? targetPointPort = null,
        int? targetImuPort = null,
        bool ownsSource = true,
        float noiseMm = 0f,
        bool pairedOnly = false)
    {
        if (pairedOnly && !IPAddress.IsLoopback(target)) pairedPeer = target;
        this.source = source;
        this.ownsSource = ownsSource;
        this.log = log ?? (message => Trace.TraceWarning(message));
        NoiseMm = noiseMm;
        int clampedOffset = Math.Clamp(basePortOffset, SensorSettings.MinLidarPortOffset, SensorSettings.MaxLidarPortOffset);
        try
        {
            if (count < 1 || count != source.Sensors.Count) throw new ArgumentOutOfRangeException(nameof(count));
            if (local.AddressFamily != AddressFamily.InterNetwork || target.AddressFamily != AddressFamily.InterNetwork)
                throw new ArgumentException("MID-360 requires IPv4 addresses.");
            for (int i = 0; i < count; i++)
            {
                var dev = Bind(i, local, target, clampedOffset, ephemeral, targetPointPort, targetImuPort);
                devices.Add(dev);
                deviceAddresses.Add(Endpoint(dev.Discovery).Address);
            }
            SourceAddresses = devices.Select(d => Endpoint(d.Command).Address.ToString()).ToArray();
            ConfigJson = Config(target);
            if (pairedPeer is null && ShouldBindWildcardBroadcastDiscovery(ephemeral, local))
                broadcastDiscovery = TryBindBroadcastDiscovery(Endpoint(devices[0].Discovery).Port);
            foreach (var device in devices)
            {
                tasks.Add(ReceiveAsync(device, device.Discovery, isDiscovery: true, stop.Token));
                tasks.Add(ReceiveAsync(device, device.Command, isDiscovery: false, stop.Token));
            }
            if (broadcastDiscovery != null)
                tasks.Add(ReceiveBroadcastDiscoveryAsync(broadcastDiscovery, stop.Token));
            if (!ephemeral) tasks.Add(AnnounceAsync(local, target, stop.Token));
            tasks.Add(SendStatePushAsync(stop.Token));
            tasks.Add(SendImuAsync(stop.Token));
            tasks.Add(SendPointsAsync(stop.Token));
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    /// <summary>
    /// Determines whether an auxiliary wildcard (<c>0.0.0.0</c>) UDP discovery listener is required.
    /// Never binds <c>0.0.0.0</c> for ephemeral or loopback sessions, or on Windows where wildcard binds
    /// trigger Windows Defender Firewall prompts and Winsock2 already delivers unicast, subnet-broadcast,
    /// and limited-broadcast packets directly to the interface-bound <see cref="Device.Discovery"/> socket.
    /// </summary>
    internal static bool ShouldBindWildcardBroadcastDiscovery(bool ephemeral, IPAddress local) =>
        ShouldBindWildcardBroadcastDiscovery(ephemeral, local, OperatingSystem.IsWindows());

    internal static bool ShouldBindWildcardBroadcastDiscovery(bool ephemeral, IPAddress local, bool isWindows) =>
        !ephemeral && !IPAddress.IsLoopback(local) && !isWindows;

    private UdpClient? TryBindBroadcastDiscovery(int port)
    {
        var client = new UdpClient(AddressFamily.InterNetwork);
        try
        {
            PlatformServices.EnableUdpPortSharing(client.Client);
            client.EnableBroadcast = true;
            TryEnablePacketInfo(client.Client);
            client.Client.Bind(new IPEndPoint(IPAddress.Any, port));
            return client;
        }
        catch (SocketException ex)
        {
            client.Dispose();
            log($"MID-360 broadcast discovery 0.0.0.0:{port} unavailable: {ex.Message}");
            return null;
        }
    }

    private static void TryEnablePacketInfo(Socket socket)
    {
        try { socket.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.PacketInformation, true); }
        catch (SocketException) { }
    }

    private Device Bind(int index, IPAddress local, IPAddress target, int baseOffset, bool ephemeral,
        int? targetPointPort, int? targetImuPort)
    {
        // Ephemeral sessions already distinguish devices by their assigned ports.
        var address = !ephemeral && IPAddress.IsLoopback(local) && index < 154
            ? IPAddress.Parse($"127.0.0.{101 + index}")
            : local;
        for (int offset = baseOffset; ; offset += 10)
        {
            try { return new(source.Sensors[index], index, address, target, offset, ephemeral, targetPointPort, targetImuPort); }
            catch (SocketException ex) when (ex.SocketErrorCode == SocketError.AddressNotAvailable && !address.Equals(local))
            {
                address = local;
            }
            catch (SocketException ex) when (ex.SocketErrorCode == SocketError.AddressAlreadyInUse && 56500 + offset < 65000 && !ephemeral)
            {
                // A NAT interface or another local instance may already own the standard ports.
            }
        }
    }

    private string Config(IPAddress target)
    {
        var first = devices[0];
        var hosts = devices.Select((device, i) => new
        {
            lidar_ip = new[] { Endpoint(device.Command).Address.ToString() },
            host_ip = target.ToString(),
            cmd_data_port = 56101 + device.Offset + i,
            push_msg_port = 56201 + device.Offset + i,
            point_data_port = device.Protocol.Settings.PointHost.Port > 0
                ? device.Protocol.Settings.PointHost.Port
                : 56301 + device.Offset + i,
            imu_data_port = device.Protocol.Settings.ImuHost.Port > 0
                ? device.Protocol.Settings.ImuHost.Port
                : 56401 + device.Offset + i,
            log_data_port = 56501 + device.Offset + i
        });
        var lidars = devices.Select((device, i) =>
        {
            var mount = source.Sensors[i];
            var pos = mount.LocalPositionMj * 1000;
            var rpy = mount.LocalRpyDeg;
            return new
            {
                ip = Endpoint(device.Command).Address.ToString(), pcl_data_type = 1, pattern_mode = 0,
                extrinsic_parameter = new { roll = rpy.X, pitch = rpy.Y, yaw = rpy.Z,
                    x = (int)MathF.Round(pos.X), y = (int)MathF.Round(pos.Y), z = (int)MathF.Round(pos.Z) },
                cmd_data_port = Endpoint(device.Command).Port, point_data_port = Endpoint(device.Points).Port,
                imu_data_port = Endpoint(device.Imu).Port, discovery_port = Endpoint(device.Discovery).Port
            };
        });
        return JsonSerializer.Serialize(new
        {
            lidar_summary_info = new { lidar_type = 8 },
            MID360 = new
            {
                lidar_net_info = new { cmd_data_port = Endpoint(first.Command).Port, push_msg_port = Endpoint(first.State).Port,
                    point_data_port = Endpoint(first.Points).Port, imu_data_port = Endpoint(first.Imu).Port,
                    log_data_port = 56500 + first.Offset },
                host_net_info = hosts
            },
            lidar_configs = lidars
        }, new JsonSerializerOptions { WriteIndented = true });
    }

    private async Task ReceiveAsync(Device device, UdpClient socket, bool isDiscovery, CancellationToken ct)
    {
        var buffer = new byte[4096];
        var remote = new IPEndPoint(IPAddress.Any, 0);
        var ownAddress = Endpoint(socket).Address;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                ReadOnlyMemory<byte> payload;
                EndPoint sender;
                if (isDiscovery && broadcastDiscovery != null)
                {
                    var result = await socket.Client.ReceiveMessageFromAsync(buffer, SocketFlags.None, remote, ct).ConfigureAwait(false);
                    var dest = result.PacketInformation.Address;
                    if (dest != null && !dest.Equals(IPAddress.Any) && !dest.Equals(ownAddress))
                        continue;
                    payload = buffer.AsMemory(0, result.ReceivedBytes);
                    sender = result.RemoteEndPoint;
                }
                else
                {
                    var request = await socket.ReceiveAsync(ct).ConfigureAwait(false);
                    payload = request.Buffer;
                    sender = request.RemoteEndPoint;
                }
                if (pairedPeer != null && sender is IPEndPoint origin && !origin.Address.Equals(pairedPeer)) continue;
                var response = device.Protocol.Respond(payload.Span, isDiscovery);
                if (response != null && !isDiscovery) Interlocked.Exchange(ref _lastClientMs, Environment.TickCount64);
                if (response != null && sender is IPEndPoint replyTo)
                    await socket.SendAsync(response, replyTo, ct).ConfigureAwait(false);
            }
            catch (SocketException ex) when (ex.SocketErrorCode is SocketError.ConnectionReset or SocketError.ConnectionRefused)
            {
                // The receiver may not have started yet, or it has already disconnected.
            }
        }
    }

    private async Task ReceiveBroadcastDiscoveryAsync(UdpClient socket, CancellationToken ct)
    {
        var buffer = new byte[2048];
        var remote = new IPEndPoint(IPAddress.Any, 0);
        int listenPort = Endpoint(socket).Port;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                var result = await socket.Client.ReceiveMessageFromAsync(buffer, SocketFlags.None, remote, ct).ConfigureAwait(false);
                if (result.RemoteEndPoint is not IPEndPoint replyTo) continue;
                var dest = result.PacketInformation.Address;
                if (dest != null && deviceAddresses.Contains(dest)) continue;
                var payload = buffer.AsMemory(0, result.ReceivedBytes);
                foreach (var device in devices)
                {
                    if (Endpoint(device.Discovery).Port != listenPort) continue;
                    var response = device.Protocol.Respond(payload.Span, discoveryOnly: true);
                    if (response != null)
                        await device.Discovery.SendAsync(response, replyTo, ct).ConfigureAwait(false);
                }
            }
            catch (SocketException ex) when (ex.SocketErrorCode is SocketError.ConnectionReset or SocketError.ConnectionRefused)
            {
                // Ignore ICMP unreachable from stopped discovery probes.
            }
        }
    }

    internal static IPAddress? FindSubnetBroadcast(IPAddress local)
    {
        if (IPAddress.IsLoopback(local) || local.AddressFamily != AddressFamily.InterNetwork) return null;
        try
        {
            var localBytes = local.GetAddressBytes();
            foreach (var iface in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (iface.OperationalStatus != OperationalStatus.Up) continue;
                foreach (var unicast in iface.GetIPProperties().UnicastAddresses)
                {
                    if (!unicast.Address.Equals(local) || unicast.IPv4Mask == null) continue;
                    var mask = unicast.IPv4Mask.GetAddressBytes();
                    if (mask.Length != 4) continue;
                    byte[] broadcast = new byte[4];
                    for (int i = 0; i < 4; i++) broadcast[i] = (byte)(localBytes[i] | ~mask[i]);
                    var address = new IPAddress(broadcast);
                    if (!address.Equals(local)) return address;
                }
            }
        }
        catch (NetworkInformationException) { }
        return null;
    }

    private async Task AnnounceAsync(IPAddress local, IPAddress target, CancellationToken ct)
    {
        int port = DiscoveryPort;
        var targets = new List<IPEndPoint> { new(target, port) };
        if (pairedPeer is null && FindSubnetBroadcast(local) is { } subnet && !subnet.Equals(target))
            targets.Add(new(subnet, port));
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        while (await timer.WaitForNextTickAsync(ct).ConfigureAwait(false))
        {
            foreach (var device in devices)
            {
                var announcement = device.Protocol.Announce();
                foreach (var destination in targets)
                    Send(device.Discovery, announcement, destination);
            }
        }
    }

    private async Task SendStatePushAsync(CancellationToken ct)
    {
        void PushAll()
        {
            foreach (var device in devices)
            {
                var dst = device.Protocol.Settings.StateHost;
                if (dst.Port == 0) continue;
                var packet = device.Protocol.BuildStatePush(++device.StateSeq);
                Send(device.State, packet, dst);
            }
        }

        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        while (await timer.WaitForNextTickAsync(ct).ConfigureAwait(false))
            PushAll();
    }

    private async Task SendImuAsync(CancellationToken ct)
    {
        var packet = new byte[Mid360Protocol.DataHeader + 24];
        await foreach (var sample in source.Imu.ReadAllAsync(ct).ConfigureAwait(false))
        {
            if ((uint)sample.Index >= (uint)devices.Count) continue;
            var device = devices[sample.Index];
            var settings = device.Protocol.Settings;
            Interlocked.Exchange(ref device.Protocol.TimeNs, sample.TimestampNs);
            if (!settings.Imu || settings.Mode != 1 || settings.ImuHost.Port == 0) continue;
            Mid360Protocol.Imu(packet, sample, device.ImuCount++);
            if (Send(device.Imu, packet, settings.ImuHost))
            {
                Interlocked.Increment(ref imuPackets);
                RecordSentImu();
            }
        }
    }

    private async Task SendPointsAsync(CancellationToken ct)
    {
        var packet = new byte[Mid360Protocol.DataHeader + Mid360Protocol.PointsPerPacket * 14];
        var rng = new Random(HashCode.Combine(Environment.TickCount64, 0x360));
        Mid360Point[]? noisyBuffer = null;

        await foreach (var scan in source.Scans.ReadAllAsync(ct).ConfigureAwait(false))
        {
            if ((uint)scan.Index >= (uint)devices.Count) continue;
            var device = devices[scan.Index];
            var settings = device.Protocol.Settings;
            Interlocked.Exchange(ref device.Protocol.TimeNs, scan.TimestampNs);
            if (!settings.Points || settings.Mode != 1 || settings.PointHost.Port == 0) continue;

            var effectiveScan = ApplyRangeNoiseIfEnabled(scan, NoiseMm, rng, ref noisyBuffer);
            int sentInScan = 0;
            for (int i = 0; i < effectiveScan.Points.Length; i += Mid360Protocol.PointsPerPacket)
            {
                if (ct.IsCancellationRequested) return;
                int batchCount = Math.Min(Mid360Protocol.PointsPerPacket, effectiveScan.Points.Length - i);
                int length = Mid360Protocol.Points(packet, effectiveScan, i, settings.Format, device.Frame);
                if (Send(device.Points, packet.AsSpan(0, length), settings.PointHost))
                {
                    Interlocked.Increment(ref pointPackets);
                    sentInScan += batchCount;
                }
                if ((i / Mid360Protocol.PointsPerPacket + 1) % 32 == 0) await Task.Yield();
            }
            if (sentInScan > 0)
            {
                // Update trailing rate window before publishing PointsSent/ScansSent so readers
                // observing PointsSent > 0 never race ahead of MeasuredPointsPerSec / MeasuredScanHz.
                RecordSentScan(sentInScan);
                Interlocked.Increment(ref scansSent);
                Interlocked.Add(ref pointsSent, sentInScan);
            }
            device.Frame++;
        }
    }

    private static Mid360Scan ApplyRangeNoiseIfEnabled(
        Mid360Scan scan,
        float currentNoiseMm,
        Random rng,
        ref Mid360Point[]? scratch)
    {
        if (currentNoiseMm <= 0f || scan.Points.Length == 0)
            return scan;

        float sigmaM = Math.Clamp(currentNoiseMm, 0f, SensorSettings.MaxLidarNoiseMm) / 1000f;
        if (scratch is null || scratch.Length != scan.Points.Length)
            scratch = new Mid360Point[scan.Points.Length];

        var src = scan.Points;
        for (int i = 0; i < src.Length; i++)
        {
            var pt = src[i];
            if (pt.IsEmpty)
            {
                scratch[i] = pt;
                continue;
            }
            float r = MathF.Sqrt(pt.X * pt.X + pt.Y * pt.Y + pt.Z * pt.Z);
            if (r <= 1e-6f)
            {
                scratch[i] = pt;
                continue;
            }
            float u1 = MathF.Max(1e-7f, rng.NextSingle());
            float u2 = rng.NextSingle();
            float z = MathF.Sqrt(-2f * MathF.Log(u1)) * MathF.Cos(2f * MathF.PI * u2);
            float noisyR = MathF.Max(0.01f, r + z * sigmaM);
            float scale = noisyR / r;
            scratch[i] = new Mid360Point(pt.X * scale, pt.Y * scale, pt.Z * scale, pt.Reflectivity, pt.Tag);
        }

        return new Mid360Scan(scan.Index, scan.TimestampNs, scratch);
    }

    private void RecordSentScan(int count)
    {
        var now = Stopwatch.GetTimestamp();
        lock (rateGate)
        {
            pointRateWindow.Enqueue((now, count));
            pointRateWindowSum += count;
            lastPointSendTicks = now;
            PrunePointRateWindowUnlocked(now);

            scanRateWindow.Enqueue(now);
            lastScanSendTicks = now;
            PruneTimestampWindowUnlocked(scanRateWindow, now);
        }
    }

    private void RecordSentImu()
    {
        var now = Stopwatch.GetTimestamp();
        lock (rateGate)
        {
            imuRateWindow.Enqueue(now);
            lastImuSendTicks = now;
            PruneTimestampWindowUnlocked(imuRateWindow, now);
        }
    }

    private void PrunePointRateWindowUnlocked(long nowTicks)
    {
        var windowTicks = Stopwatch.Frequency;
        while (pointRateWindow.Count > 0 && nowTicks - pointRateWindow.Peek().TimestampTicks > windowTicks)
        {
            var expired = pointRateWindow.Dequeue();
            pointRateWindowSum -= expired.Points;
        }
    }

    private static void PruneTimestampWindowUnlocked(Queue<long> window, long nowTicks)
    {
        var windowTicks = Stopwatch.Frequency;
        while (window.Count > 0 && nowTicks - window.Peek() > windowTicks)
            window.Dequeue();
    }

    private bool Send(UdpClient socket, ReadOnlySpan<byte> packet, IPEndPoint target)
    {
        try { return socket.Send(packet, target) == packet.Length; }
        catch (SocketException ex)
        {
            if (ex.SocketErrorCode is not (SocketError.ConnectionReset or SocketError.ConnectionRefused))
                log($"MID-360 UDP {target}: {ex.Message}");
            return false;
        }
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref disposed, 1) != 0) return;
        stop.Cancel();
        try { Task.WhenAll(tasks).GetAwaiter().GetResult(); }
        catch (OperationCanceledException) when (stop.IsCancellationRequested) { }
        catch (Exception ex) { log($"MID-360 worker stopped: {ex.Message}"); }
        finally
        {
            broadcastDiscovery?.Dispose();
            foreach (var device in devices) device.Dispose();
            if (ownsSource) source.Dispose();
            stop.Dispose();
        }
    }
}
