using SimMaster.Core.Platform;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using SimMaster.Core;

namespace SimMaster.Net;

/// <summary>
/// Standards-compliant mDNS / DNS-SD (RFC 6762 / RFC 6763) LAN service discovery for "_simmaster._udp.local."
/// on multicast 224.0.0.251:5353 (Strategy B: entering JoinMatch auto-queries & listens; hosting LAN auto-announces
/// and emits RFC 6762 TTL=0 goodbye on shutdown; loopback-safe for automated tests).
/// </summary>
public sealed class LanDiscoveryService : IDisposable
{
    public const int DefaultDiscoveryPort = MdnsCodec.StandardMdnsPort;

    internal const int QueryMs = 5000;
    internal const int AnnounceMs = 2500;
    internal const int ReplyMs = 200;
    internal const int ExpiryMs = 10000;
    private int _replyPending;
    private readonly int _discoveryPort;
    private readonly RollingLogger _logger;
    private readonly ConcurrentDictionary<string, DiscoveredLanRoom> _rooms = new();
    private CancellationTokenSource? _listenerCts;
    private Task? _listenerTask;
    private Socket? _listenerSocket;
    private bool _listeningLanVisible;

    private CancellationTokenSource? _beaconCts;
    private Task? _beaconTask;
    private volatile Func<LanBeaconPacket?>? _activePacketProvider;
    private LanBeaconPacket? _lastAnnouncedPacket;
    private bool _broadcastingLanVisible;

    public event Action<IReadOnlyList<DiscoveredLanRoom>>? RoomsUpdated;

    public int ListeningPort => (_listenerSocket?.LocalEndPoint as IPEndPoint)?.Port ?? 0;

    public LanDiscoveryService(RollingLogger logger, int discoveryPort = DefaultDiscoveryPort)
    {
        _logger = logger;
        _discoveryPort = discoveryPort;
    }

    public IReadOnlyList<DiscoveredLanRoom> GetDiscoveredRooms()
    {
        PruneExpired();
        return _rooms.Values
            .OrderByDescending(r => r.LastSeenUtc)
            .ToList();
    }

    public void StartListening(bool lanVisible = false)
    {
        if (_listenerTask is not null && _listeningLanVisible == lanVisible)
        {
            // Strategy B refresh: send an immediate PTR query when user hits Refresh or re-enters JoinMatch
            if (_listenerSocket is { } listener)
                Task.Run(() => SendDiscovery(listener, lanVisible && !LanRoomHost.ForceLoopbackForTests)).Observe(_logger, "LAN");
            return;
        }

        StopListening();
        _listeningLanVisible = lanVisible;
        _listenerCts = new CancellationTokenSource();
        var ct = _listenerCts.Token;

        try
        {
            var effectiveLanVisible = lanVisible && !LanRoomHost.ForceLoopbackForTests;
            var socket = CreateMdnsSocket(effectiveLanVisible, _discoveryPort);
            _listenerSocket = socket;
            _listenerTask = Task.Run(async () =>
            {
                if (effectiveLanVisible)
                {
                    await MdnsCodec.ListeningEndpointsAsync(true).ConfigureAwait(false);
                    if (ct.IsCancellationRequested) return;
                    JoinGroups(socket);
                }
                await ListenLoopAsync(socket, effectiveLanVisible, ct).ConfigureAwait(false);
            }, ct);
            _listenerTask.Observe(_logger, "LAN");
            Task.Run(() => QueryLoopAsync(socket, effectiveLanVisible, ct), ct).Observe(_logger, "LAN");
            _logger.Info("LAN", $"mDNS/DNS-SD listener started for {MdnsCodec.ServiceType} on {(effectiveLanVisible ? MdnsCodec.MulticastGroupString : "127.0.0.1")}:{ListeningPort}.");
        }
        catch (Exception ex)
        {
            _logger.Warn("LAN", $"mDNS listener could not bind port {_discoveryPort}: {ex.Message}");
        }
    }

    public void StopListening()
    {
        _listenerCts?.Cancel();
        _listenerSocket?.Dispose();
        _listenerCts?.Dispose();
        _listenerSocket = null;
        _listenerCts = null;
        _listenerTask = null;
    }

    public void StartBroadcasting(Func<LanBeaconPacket?> packetProvider, bool lanVisible = false)
    {
        StopBroadcasting();
        _activePacketProvider = packetProvider;
        _broadcastingLanVisible = lanVisible;
        _beaconCts = new CancellationTokenSource();
        var ct = _beaconCts.Token;
        _beaconTask = Task.Run(() => AnnounceAndRespondLoopAsync(packetProvider, lanVisible, ct), ct);
        _beaconTask.Observe(_logger, "LAN");
    }

    public void StopBroadcasting()
    {
        var lastPacket = Interlocked.Exchange(ref _lastAnnouncedPacket, null);
        var wasLanVisible = _broadcastingLanVisible;
        _activePacketProvider = null;

        _beaconCts?.Cancel();
        _beaconCts?.Dispose();
        _beaconCts = null;
        _beaconTask = null;

        if (lastPacket is not null)
        {
            SendGoodbyeBestEffort(lastPacket, wasLanVisible && !LanRoomHost.ForceLoopbackForTests);
        }
    }

    private Socket CreateMdnsSocket(bool multicastLan, int bindPort)
    {
        var socket = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
        try
        {
            PlatformServices.EnableUdpPortSharing(socket);
            var bindIp = multicastLan ? IPAddress.Any : IPAddress.Loopback;
            socket.Bind(new IPEndPoint(bindIp, bindPort));
        }
        catch
        {
            socket.Dispose();
            throw;
        }

        if (multicastLan)
        {
            try
            {
                socket.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastLoopback, true);
                socket.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastTimeToLive, 255);
            }
            catch (SocketException ex) { _logger.Warn("LAN", $"mDNS multicast setup: {ex.Message}"); }
        }
        return socket;
    }

    private void JoinGroups(Socket socket)
    {
        foreach (var address in MdnsCodec.MulticastInterfaces())
        {
            try
            {
                socket.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.AddMembership,
                    new MulticastOption(MdnsCodec.MulticastAddress, address));
            }
            catch (ObjectDisposedException) { return; }
            catch (SocketException ex) { _logger.Warn("LAN", $"mDNS join {address}: {ex.Message}"); }
        }
    }

    private void SendDiscovery(Socket socket, bool multicastLan, LanBeaconPacket? packet = null, uint ttl = 120)
    {
        var query = packet is null ? MdnsCodec.BuildPtrQuery() : null;
        void Send(IPAddress local, IPAddress destination)
        {
            var bytes = query ?? MdnsCodec.BuildServiceResponse(packet!, local, ttl);
            try
            {
                // IP_MULTICAST_IF belongs to the socket. A PTR response must not change it mid-announcement.
                lock (socket)
                {
                    if (!IPAddress.IsLoopback(local))
                        socket.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastInterface, local.GetAddressBytes());
                    var port = _discoveryPort == 0 ? ListeningPort : _discoveryPort;
                    if (port > 0) socket.SendTo(bytes, new IPEndPoint(destination, port));
                }
            }
            catch (SocketException ex) { _logger.Warn("LAN", $"mDNS send {local} -> {destination}: {ex.Message}"); }
            catch (ObjectDisposedException) { return; }
        }

        Send(IPAddress.Loopback, IPAddress.Loopback);
        if (multicastLan)
            foreach (var local in MdnsCodec.MulticastInterfaces())
                Send(local, MdnsCodec.MulticastAddress);
    }

    private async Task QueryLoopAsync(Socket socket, bool multicastLan, CancellationToken ct)
    {
        while (!ct.IsCancellationRequested)
        {
            try
            {
                if (multicastLan) await MdnsCodec.ListeningEndpointsAsync(true).ConfigureAwait(false);
                SendDiscovery(socket, multicastLan);
                for (var elapsed = 0; elapsed < QueryMs; elapsed += 250)
                {
                    await Task.Delay(250, ct).ConfigureAwait(false);
                    if (PruneExpired()) NotifyUpdated();
                }
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (ObjectDisposedException)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.Warn("LAN", $"mDNS request: {ex.Message}");
                try { await Task.Delay(1000, ct).ConfigureAwait(false); } catch (OperationCanceledException) { break; }
            }
        }
    }

    private async Task ListenLoopAsync(Socket socket, bool multicastLan, CancellationToken ct)
    {
        var buffer = new byte[4096];
        EndPoint remote = new IPEndPoint(IPAddress.Any, 0);

        while (!ct.IsCancellationRequested)
        {
            try
            {
                var result = await socket.ReceiveFromAsync(buffer, SocketFlags.None, remote, ct).ConfigureAwait(false);
                if (result.ReceivedBytes < 12) continue;

                var senderIp = result.RemoteEndPoint is IPEndPoint ep
                    ? ep.Address.ToString()
                    : "127.0.0.1";

                if (!MdnsCodec.TryParsePacket(buffer.AsSpan(0, result.ReceivedBytes), senderIp, out var isQuery, out var ann))
                    continue;

                if (isQuery)
                {
                    _ = ReplyToQueryAsync(socket, multicastLan && _broadcastingLanVisible, ct);
                    continue;
                }

                if (ann is null) continue;

                if (ann.IsGoodbye)
                {
                    if (_rooms.TryRemove(ann.RoomId, out _))
                        NotifyUpdated();
                    continue;
                }

                var discovered = new DiscoveredLanRoom(
                    RoomId: ann.RoomId,
                    RoomName: ann.RoomName,
                    HostIp: ann.HostIp,
                    Port: ann.Port,
                    MapId: ann.MapId,
                    Format: ann.Format,
                    MemberCount: ann.MemberCount,
                    HostPid: ann.HostPid,
                    LastSeenUtc: DateTimeOffset.UtcNow,
                    HasPassword: ann.HasPassword,
                    RoomCode: ann.RoomCode,
                    AllowNewJoins: ann.AllowNewJoins,
                    BroadcastInLobby: ann.BroadcastInLobby,
                    Tags: ann.Tags);

                _rooms[ann.RoomId] = discovered;
                PruneExpired();
                NotifyUpdated();
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (ObjectDisposedException)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.Warn("LAN", $"mDNS receive warning: {ex.Message}");
                try { await Task.Delay(200, ct).ConfigureAwait(false); } catch (OperationCanceledException) { break; }
            }
        }
    }

    private async Task AnnounceAndRespondLoopAsync(Func<LanBeaconPacket?> packetProvider, bool lanVisible, CancellationToken ct)
    {
        var effectiveLanVisible = lanVisible && !LanRoomHost.ForceLoopbackForTests;
        using var sender = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
        if (effectiveLanVisible)
        {
            sender.Bind(new IPEndPoint(IPAddress.Any, 0));
            try
            {
                sender.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastLoopback, true);
                sender.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastTimeToLive, 255);
            }
            catch (SocketException ex) { _logger.Warn("LAN", $"mDNS multicast options: {ex.Message}"); }
        }
        else
        {
            sender.Bind(new IPEndPoint(IPAddress.Loopback, 0));
        }

        // Open a dedicated responder socket in multicast LAN mode so hosts answer incoming PTR queries
        // even when not on JoinMatch page. In pure loopback unicast mode, skip the second bind so we
        // never steal 127.0.0.1 unicast datagrams from the listener socket on Linux!
        Socket? responder = null;
        Task? responderTask = null;
        if (effectiveLanVisible)
        {
            try
            {
                await MdnsCodec.ListeningEndpointsAsync(true).ConfigureAwait(false);
                responder = CreateMdnsSocket(true, _discoveryPort);
                JoinGroups(responder);
                responderTask = Task.Run(() => RespondOnlyLoopAsync(responder, sender, true, ct), ct);
            }
            catch (SocketException ex)
            {
                _logger.Warn("LAN", $"mDNS responder: {ex.Message}");
                responder?.Dispose();
                responder = null;
            }
        }


        try
        {
            while (!ct.IsCancellationRequested)
            {
                try
                {
                    var packet = packetProvider();
                    if (packet is not null)
                    {
                        _lastAnnouncedPacket = packet;
                        if (effectiveLanVisible) await MdnsCodec.ListeningEndpointsAsync(true).ConfigureAwait(false);
                        if (ct.IsCancellationRequested) break;
                        SendDiscovery(sender, effectiveLanVisible, packet);
                    }

                    if (PruneExpired())
                        NotifyUpdated();

                    await Task.Delay(AnnounceMs, ct).ConfigureAwait(false);
                }
                catch (OperationCanceledException)
                {
                    break;
                }
                catch (Exception ex)
                {
                    _logger.Warn("LAN", $"mDNS announce warning: {ex.Message}");
                    try { await Task.Delay(1000, ct).ConfigureAwait(false); } catch (OperationCanceledException) { break; }
                }
            }
        }
        finally
        {
            responder?.Dispose();
            responderTask?.Observe(_logger, "LAN");
        }
    }

    private async Task RespondOnlyLoopAsync(Socket responder, Socket sender, bool multicastLan, CancellationToken ct)
    {
        var buf = new byte[2048];
        EndPoint remote = new IPEndPoint(IPAddress.Any, 0);

        while (!ct.IsCancellationRequested)
        {
            try
            {
                var res = await responder.ReceiveFromAsync(buf, SocketFlags.None, remote, ct).ConfigureAwait(false);
                if (res.ReceivedBytes < 12) continue;
                if (MdnsCodec.TryParsePacket(buf.AsSpan(0, res.ReceivedBytes), "127.0.0.1", out var isQuery, out _) && isQuery)
                {
                    _ = ReplyToQueryAsync(sender, multicastLan, ct);
                }
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch (ObjectDisposedException)
            {
                break;
            }
            catch (Exception ex)
            {
                _logger.Warn("LAN", $"mDNS request: {ex.Message}");
                try { await Task.Delay(200, ct).ConfigureAwait(false); } catch (OperationCanceledException) { break; }
            }
        }
    }

    private async Task ReplyToQueryAsync(Socket socket, bool multicastLan, CancellationToken ct)
    {
        if (_activePacketProvider == null || Interlocked.Exchange(ref _replyPending, 1) != 0) return;
        try
        {
            await Task.Delay(ReplyMs, ct).ConfigureAwait(false);
            if (_activePacketProvider?.Invoke() is { } room) SendDiscovery(socket, multicastLan, room);
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { _logger.Warn("LAN", $"mDNS reply failed: {ex.Message}"); }
        finally { Volatile.Write(ref _replyPending, 0); }
    }

    private void SendGoodbyeBestEffort(LanBeaconPacket packet, bool multicastLan)
    {
        try
        {
            using var sender = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
            sender.Bind(new IPEndPoint(multicastLan ? IPAddress.Any : IPAddress.Loopback, 0));
            if (multicastLan) sender.SetSocketOption(SocketOptionLevel.IP, SocketOptionName.MulticastTimeToLive, 255);
            SendDiscovery(sender, multicastLan, packet, ttl: 0);
        }
        catch (Exception ex) { _logger.Warn("LAN", $"mDNS goodbye: {ex.Message}"); }
    }

    private bool PruneExpired()
    {
        var cutoff = DateTimeOffset.UtcNow.AddMilliseconds(-ExpiryMs);
        var removed = false;
        foreach (var (id, room) in _rooms)
        {
            if (room.LastSeenUtc < cutoff)
            {
                if (_rooms.TryRemove(id, out _))
                    removed = true;
            }
        }
        return removed;
    }

    private void NotifyUpdated() => RoomsUpdated?.Invoke(GetDiscoveredRooms());

    public void Dispose()
    {
        StopBroadcasting();
        StopListening();
    }
}
