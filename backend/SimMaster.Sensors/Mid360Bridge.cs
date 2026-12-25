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
    private readonly HashSet<IPAddress> deviceAddresses = [];
    private readonly UdpClient? broadcastDiscovery;
    private readonly CancellationTokenSource stop = new();
    private readonly List<Task> tasks = [];
    private readonly Action<string> log;
    private readonly object rateGate = new();
    private readonly Queue<(long TimestampTicks, int Points)> pointRateWindow = new();
    private long pointRateWindowSum;
    private long lastPointSendTicks;
    private long pointPackets, pointsSent, imuPackets;
    private int disposed;

    public long PointPackets => Interlocked.Read(ref pointPackets);
    public long PointsSent => Interlocked.Read(ref pointsSent);
    public long ImuPackets => Interlocked.Read(ref imuPackets);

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

    public string ConfigJson { get; }
    public IReadOnlyList<string> SourceAddresses { get; }
    public string PrimarySourceAddress => SourceAddresses.Count > 0 ? SourceAddresses[0] : "";
    public int DiscoveryPort => devices.Count > 0 ? Endpoint(devices[0].Discovery).Port : 0;
    public int CommandPort => devices.Count > 0 ? Endpoint(devices[0].Command).Port : 0;
    public int StatePort => devices.Count > 0 ? Endpoint(devices[0].State).Port : 0;
    public int PointPort => devices.Count > 0 ? Endpoint(devices[0].Points).Port : 0;
    public int ImuPort => devices.Count > 0 ? Endpoint(devices[0].Imu).Port : 0;
    public bool BroadcastListening => broadcastDiscovery != null;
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
        bool ownsSource = true)
    {
        this.source = source;
        this.ownsSource = ownsSource;
        this.log = log ?? (message => Trace.TraceWarning(message));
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
            if (!ephemeral)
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
        var address = IPAddress.IsLoopback(local) && index < 154 ? IPAddress.Parse($"127.0.0.{101 + index}") : local;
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
                var response = device.Protocol.Respond(payload.Span, isDiscovery);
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
        if (FindSubnetBroadcast(local) is { } subnet && !subnet.Equals(target))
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
            if (Send(device.Imu, packet, settings.ImuHost)) Interlocked.Increment(ref imuPackets);
        }
    }

    private async Task SendPointsAsync(CancellationToken ct)
    {
        var packet = new byte[Mid360Protocol.DataHeader + Mid360Protocol.PointsPerPacket * 14];
        await foreach (var scan in source.Scans.ReadAllAsync(ct).ConfigureAwait(false))
        {
            if ((uint)scan.Index >= (uint)devices.Count) continue;
            var device = devices[scan.Index];
            var settings = device.Protocol.Settings;
            Interlocked.Exchange(ref device.Protocol.TimeNs, scan.TimestampNs);
            if (!settings.Points || settings.Mode != 1 || settings.PointHost.Port == 0) continue;
            int sentInScan = 0;
            for (int i = 0; i < scan.Points.Length; i += Mid360Protocol.PointsPerPacket)
            {
                if (ct.IsCancellationRequested) return;
                int batchCount = Math.Min(Mid360Protocol.PointsPerPacket, scan.Points.Length - i);
                int length = Mid360Protocol.Points(packet, scan, i, settings.Format, device.Frame);
                if (Send(device.Points, packet.AsSpan(0, length), settings.PointHost))
                {
                    Interlocked.Increment(ref pointPackets);
                    Interlocked.Add(ref pointsSent, batchCount);
                    sentInScan += batchCount;
                }
                if ((i / Mid360Protocol.PointsPerPacket + 1) % 32 == 0) await Task.Yield();
            }
            if (sentInScan > 0) RecordSentPoints(sentInScan);
            device.Frame++;
        }
    }

    private void RecordSentPoints(int count)
    {
        var now = Stopwatch.GetTimestamp();
        lock (rateGate)
        {
            pointRateWindow.Enqueue((now, count));
            pointRateWindowSum += count;
            lastPointSendTicks = now;
            PrunePointRateWindowUnlocked(now);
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
