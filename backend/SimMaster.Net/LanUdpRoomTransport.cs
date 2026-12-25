using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using Google.Protobuf;
using LiteNetLib;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Proto;
using ProtoNetEnvelope = SimMaster.Proto.NetEnvelope;

namespace SimMaster.Net;

/// <summary>
/// Single-host authoritative UDP room transport (LiteNetLib).
/// Every member connects directly to the single host; host departure terminates the room cleanly.
/// </summary>
public sealed class LanUdpRoomTransport : ITransport
{
    internal const int SafeMtu = 1100;
    internal const int ClientTimeoutMs = 8000;
    internal const int HostTimeoutMs = 15000;
    private const byte ReliableChannel = (byte)RoomTransportChannel.ReliableOrdered;
    private const string ConnectionKeyPrefix = "simmaster-game3-";

    private sealed class PendingReliableBatch
    {
        public List<ProtoNetEnvelope> Envelopes { get; } = [];
        public Timer? Timer { get; set; }
    }

    private readonly EventBasedNetListener _listener = new();
    private readonly ConcurrentDictionary<int, NetPeer> _peersById = new();
    private readonly ConcurrentDictionary<int, RoomTransportPeer> _peerInfoById = new();
    private readonly ConcurrentDictionary<int, byte> _announcedPeers = new();
    private readonly object _batchLock = new();
    private readonly Dictionary<int, PendingReliableBatch> _pendingReliableBatches = [];
    private readonly CancellationTokenSource _disposeCts = new();
    private readonly RollingLogger? _logger;
    private long _reliableBatchCount;
    private NetManager? _manager;
    private Task? _pollTask;
    private TaskCompletionSource<string>? _connectionCompletion;
    private string _appVersion = string.Empty;
    private string _roomCode = string.Empty;
    private string _connectionKey = string.Empty;
    private string _displayName = string.Empty;
    private string _platformId = string.Empty;
    private bool _forceLoopback;
    private volatile bool _disposed;
    private readonly object _lifetime = new();
    private Task? _closing;
    [ThreadStatic] private static bool _dispatching;
    internal static bool Dispatching => _dispatching;

    public string LocalPeerId { get; }
    public string RoomCode => _roomCode;
    public int LocalPort => _manager?.LocalPort ?? 0;
    public bool IsHost { get; private set; }
    public IReadOnlyList<RoomTransportPeer> Peers => _peerInfoById.Values.ToArray();
    public long ReliableBatchCount => Interlocked.Read(ref _reliableBatchCount);

    public event Action<int>? LatencyMeasured;

    public event Action<RoomTransportPeer>? PeerConnected;
    public event Action<string>? PeerDisconnected;
    public event Action<MembershipEndCode>? MembershipEnded;
    public event Action<RoomTransportMessage>? MessageReceived;
    public event Action<SocketError>? NetworkError;

    internal const string ProtocolVersion = "0.13.0";
    internal string SessionId { get; init; } = "";
    internal bool UseConnectionRoutes { get; init; }
    internal event Action<string>? PeerLeft;
    private const byte VoluntaryLeave = 0x4C;
    internal const string DuplicateIdentity = "PEER_ALREADY_CONNECTED";

    public LanUdpRoomTransport(string? localPeerId = null, RollingLogger? logger = null)
    {
        _logger = logger;
        LocalPeerId = string.IsNullOrWhiteSpace(localPeerId) ? Guid.NewGuid().ToString("N") : localPeerId;
        _listener.NetworkLatencyUpdateEvent += (peer, _) => LatencyMeasured?.Invoke(peer.RoundTripTime);
        _listener.ConnectionRequestEvent += OnConnectionRequest;
        _listener.PeerConnectedEvent += OnPeerConnected;
        _listener.PeerDisconnectedEvent += OnPeerDisconnected;
        _listener.NetworkReceiveEvent += OnNetworkReceive;
        _listener.NetworkErrorEvent += (endpoint, error) =>
        {
            _logger?.Warn("LAN-NET", $"endpoint={endpoint} SocketErrorCode={error} {ConnectionDiagnostics}");
            NetworkError?.Invoke(error);
        };
    }

    public Task StartAsHostAsync(
        string appVersion,
        string roomCode,
        int port,
        bool loopbackOnly,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        StartAsHost(appVersion, roomCode, port, loopbackOnly);
        return Task.CompletedTask;
    }

    internal void StartAsHost(string appVersion, string roomCode, int port, bool loopbackOnly)
    {
        lock (_lifetime)
        {
            Initialize(appVersion, roomCode, LocalPeerId, Environment.UserName, loopbackOnly);
            StartManager(true, loopbackOnly, port);
        }
    }

    public async Task ConnectToHostAsync(
        IPEndPoint endpoint,
        string appVersion,
        string roomCode,
        string displayName,
        bool loopbackOnly,
        CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(endpoint);
        cancellationToken.ThrowIfCancellationRequested();
        Task connected;
        lock (_lifetime)
        {
            Initialize(appVersion, roomCode, LocalPeerId, displayName, loopbackOnly);
            var manager = StartManager(false, loopbackOnly, 0);
            _connectionCompletion = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
            if (manager.Connect(endpoint, _connectionKey) is null)
                throw new InvalidOperationException($"LiteNetLib could not connect to {endpoint}.");
            if (IPAddress.IsLoopback(endpoint.Address)) manager.TriggerUpdate();
            connected = _connectionCompletion.Task;
        }
        try { await connected.WaitAsync(TimeSpan.FromSeconds(6), cancellationToken).ConfigureAwait(false); }
        catch (TimeoutException)
        {
            _logger?.Warn("LAN-NET", $"Handshake timeout after 6s endpoint={endpoint} {ConnectionDiagnostics}");
            throw;
        }
    }

    private NetManager StartManager(bool host, bool loopbackOnly, int port)
    {
        var manager = CreateManager(host);
        try
        {
            if (!manager.Start(BindIpv4(loopbackOnly), BindIpv6(loopbackOnly), port))
                throw new InvalidOperationException($"LiteNetLib could not bind UDP port {port}.");
        }
        catch
        {
            manager.Stop();
            throw;
        }
        _manager = manager;
        IsHost = host;
        StartPollLoop(manager);
        return manager;
    }

    internal static RoomTransportChannel ChannelFor(ProtoNetEnvelope envelope) => envelope.PayloadCase switch
    {
        ProtoNetEnvelope.PayloadOneofCase.ClientFrame or ProtoNetEnvelope.PayloadOneofCase.WorldFrame
            => RoomTransportChannel.UnreliableSequenced,
        ProtoNetEnvelope.PayloadOneofCase.RoomPing or ProtoNetEnvelope.PayloadOneofCase.RoomPong
            or ProtoNetEnvelope.PayloadOneofCase.MatchTick or ProtoNetEnvelope.PayloadOneofCase.TickPart
            or ProtoNetEnvelope.PayloadOneofCase.RestingShots => RoomTransportChannel.StatusSequenced,
        ProtoNetEnvelope.PayloadOneofCase.FireShot or ProtoNetEnvelope.PayloadOneofCase.HitReport
            => RoomTransportChannel.ReliableUnordered,
        _ => RoomTransportChannel.ReliableOrdered
    };

    public void SendToHostUnreliable(ProtoNetEnvelope envelope) => SendToHost(envelope);
    public void SendToHostReliable(ProtoNetEnvelope envelope) => SendToHost(envelope);

    public void SendToHost(ProtoNetEnvelope envelope)
    {
        foreach (var id in _peerInfoById.Keys)
            if (_peersById.TryGetValue(id, out var peer)) SendPacket(peer, envelope);
    }

    public void SendFrameToPeer(string peerId, ProtoNetEnvelope envelope) => SendToPeer(peerId, envelope);
    public bool SendReliableToPeer(string peerId, ProtoNetEnvelope envelope) => SendToPeer(peerId, envelope);

    public bool SendToPeer(string peerId, ProtoNetEnvelope envelope)
    {
        var pair = _peerInfoById.FirstOrDefault(item => item.Value.PeerId == peerId);
        if (pair.Value is null || !_peersById.TryGetValue(pair.Key, out var peer)) return false;
        SendPacket(peer, envelope);
        return true;
    }

    private void SendPacket(NetPeer peer, ProtoNetEnvelope envelope)
    {
        if (_disposed) return;
        var channel = ChannelFor(envelope);
        if (channel == RoomTransportChannel.ReliableOrdered)
        {
            if (IPAddress.IsLoopback(peer.Address) && envelope.PayloadCase is
                ProtoNetEnvelope.PayloadOneofCase.JoinRoomReq or ProtoNetEnvelope.PayloadOneofCase.RoomMeta)
            {
                lock (_batchLock)
                {
                    SendPendingBatch(peer.Id);
                    peer.Send(envelope.ToByteArray(), ReliableChannel, DeliveryMethod.ReliableOrdered);
                    _manager?.TriggerUpdate();
                }
            }
            else QueueReliableBatch(peer, envelope);
            return;
        }
        var method = channel == RoomTransportChannel.ReliableUnordered ? DeliveryMethod.ReliableUnordered : DeliveryMethod.Sequenced;
        peer.Send(envelope.ToByteArray(), (byte)channel, method);
        if (IPAddress.IsLoopback(peer.Address) && envelope.PayloadCase == ProtoNetEnvelope.PayloadOneofCase.MatchTick)
            _manager?.TriggerUpdate();
    }

    public bool SendImmediate(string peerId, ProtoNetEnvelope envelope)
    {
        if (_disposed) return false;
        var pair = _peerInfoById.FirstOrDefault(item => item.Value.PeerId == peerId);
        if (pair.Value is null || !_peersById.TryGetValue(pair.Key, out var peer)
            || peer.ConnectionState != ConnectionState.Connected) return false;
        peer.Send(envelope.ToByteArray(), ReliableChannel, DeliveryMethod.ReliableOrdered);
        return true;
    }

    public bool DisconnectPeer(string peerId, MembershipEndCode code = MembershipEndCode.MembershipEndHostClosed)
    {
        var match = _peerInfoById.FirstOrDefault(item => string.Equals(item.Value.PeerId, peerId, StringComparison.Ordinal));
        if (match.Value is null || !_peersById.TryGetValue(match.Key, out var peer))
            return false;
        peer.Disconnect([(byte)code]);
        return true;
    }

    public ValueTask DisposeAsync() => CloseAsync(leaving: true);

    internal ValueTask CloseAsync(bool leaving)
    {
        lock (_lifetime)
        {
            if (_closing != null) return new(_closing);
            _disposed = true;
            _disposeCts.Cancel();
            _connectionCompletion?.TrySetCanceled();
            _closing = Task.Run(() => ShutdownAsync(leaving));
            return new(_closing);
        }
    }

    private async Task ShutdownAsync(bool leaving)
    {
        var manager = _manager;
        try
        {
            if (manager is null) return;
            var connected = new List<NetPeer>();
            manager.GetConnectedPeers(connected);
            byte[] disconnectTag = IsHost ? [(byte)MembershipEndCode.MembershipEndHostClosed]
                : leaving ? [VoluntaryLeave] : [];
            foreach (var peer in connected)
            {
                if (disconnectTag.Length > 0) peer.Disconnect(disconnectTag);
                else peer.Disconnect();
            }
            manager.TriggerUpdate();
            if (connected.Count > 0) await Task.Delay(40).ConfigureAwait(false);
            // PollEvents invokes application callbacks synchronously. Stop the socket only after
            // the current callback exits, with a deadline for an unresponsive observer.
            if (_pollTask is not null)
            {
                try { await _pollTask.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); }
                catch (OperationCanceledException) when (_disposeCts.IsCancellationRequested) { }
                catch (TimeoutException) { _logger?.Warn("LAN-NET", $"Poll callback still running after 2s, stopping port={manager.LocalPort}"); }
            }
        }
        finally
        {
            lock (_batchLock)
            {
                foreach (var pending in _pendingReliableBatches.Values) pending.Timer?.Dispose();
                _pendingReliableBatches.Clear();
            }
            _manager = null;
            try { manager?.Stop(); }
            finally
            {
                _peersById.Clear();
                _peerInfoById.Clear();
                _announcedPeers.Clear();
                _disposeCts.Dispose();
            }
        }
    }

    private void Initialize(string appVersion, string roomCode, string accountId, string displayName, bool loopbackOnly)
    {
        if (_disposed)
            throw new ObjectDisposedException(nameof(LanUdpRoomTransport));
        if (roomCode.Length != 0 && !SimMaster.Net.RoomCode.IsValid(roomCode))
            throw new ArgumentException("Room code must contain exactly six digits.", nameof(roomCode));
        _appVersion = string.IsNullOrWhiteSpace(appVersion) ? throw new ArgumentException("Application version is required.", nameof(appVersion)) : appVersion;
        _roomCode = roomCode;
        _displayName = string.IsNullOrWhiteSpace(displayName) ? "Player" : displayName.Trim();
        _platformId = accountId;
        _connectionKey = ConnectionKeyPrefix + (roomCode.Length == 0 ? "lan" : RoomGroupCredential.FromRoomCode(roomCode).NetworkSecret);
        _forceLoopback = loopbackOnly;
    }

    private NetManager CreateManager(bool host)
    {
        if (_manager is not null)
            throw new InvalidOperationException("Room transport is already started.");
        return new NetManager(_listener, null)
        {
            ChannelsCount = 4,
            MtuOverride = SafeMtu,
            MtuDiscovery = false,
            EnableStatistics = true,
            ReuseAddress = false,
            UpdateTime = 5,
            DisconnectTimeout = host ? HostTimeoutMs : ClientTimeoutMs,
            ReconnectDelay = 250,
            MaxConnectAttempts = 12,
            IPv6Enabled = !_forceLoopback
        };
    }

    private void StartPollLoop(NetManager manager)
    {
        var token = _disposeCts.Token;
        // A coarse OS timer can stretch each handshake round trip by several display frames.
        // Keep the manager callbacks serial and the 1 ms poll cadence independent of the UI and worker pool.
        _pollTask = Task.Factory.StartNew(() =>
        {
            using var waiter = PlatformServices.Current.CreateHighResWaiter();
            while (!token.IsCancellationRequested && manager.IsRunning)
            {
                try
                {
                    _dispatching = true;
                    manager.PollEvents();
                }
                catch (Exception) when (token.IsCancellationRequested) { break; }
                catch (Exception ex)
                {
                    LogError($"Polling UDP port {manager.LocalPort} failed", ex);
                }
                finally { _dispatching = false; }
                waiter.WaitMilliseconds(1);
            }
        }, token, TaskCreationOptions.LongRunning, TaskScheduler.Default);
    }

    private void OnConnectionRequest(ConnectionRequest request)
    {
        if (_disposed || !string.Equals(request.Data.GetString(), _connectionKey, StringComparison.Ordinal))
        {
            request.Reject();
            return;
        }
        request.Accept();
        if (IPAddress.IsLoopback(request.RemoteEndPoint.Address)) _manager?.TriggerUpdate();
    }

    private void OnPeerConnected(NetPeer peer)
    {
        _peersById[peer.Id] = peer;
        if (!IsHost) SendHello(peer);
    }

    private static string Diagnostics(NetPeer peer) =>
        $"rttMs={peer.RoundTripTime} lossPct={peer.Statistics.PacketLossPercent} silentMs={peer.TimeSinceLastPacket} " +
        $"pendingCh2={peer.GetPacketsCountInReliableQueue(2, false)} pendingCh3={peer.GetPacketsCountInReliableQueue(3, true)}";

    internal string ConnectionDiagnostics => _peersById.Values.FirstOrDefault() is { } peer
        ? Diagnostics(peer) : "pendingCh2=0 pendingCh3=0";

    private void OnPeerDisconnected(NetPeer peer, DisconnectInfo info)
    {
        _logger?.Info("LAN-NET", $"peer={peer.Address}:{peer.Port} DisconnectReason={info.Reason} SocketErrorCode={info.SocketErrorCode} {Diagnostics(peer)}");
        if (!IsHost && !_disposed && info.AdditionalData is { AvailableBytes: > 0 } data)
        {
            var raw = data.GetRemainingBytes();
            if (raw.Length == 1 && Enum.IsDefined((MembershipEndCode)raw[0]))
            {
                var code = (MembershipEndCode)raw[0];
                if (code != MembershipEndCode.MembershipEndUnknown)
                    MembershipEnded?.Invoke(code);
            }
            else _logger?.Warn("LAN-NET", $"Ignored invalid membership end tag ({raw.Length} bytes).");
        }
        lock (_batchLock)
        {
            if (_pendingReliableBatches.Remove(peer.Id, out var pending)) pending.Timer?.Dispose();
        }
        if (!IsHost && !_disposed && !_announcedPeers.ContainsKey(peer.Id))
            _connectionCompletion?.TrySetException(new InvalidOperationException("ROOM_UNREACHABLE"));
        _peersById.TryRemove(peer.Id, out _);
        if (_peerInfoById.TryRemove(peer.Id, out var peerInfo))
        {
            if (IsHost && info.AdditionalData is { AvailableBytes: 1 } extra && extra.GetByte() == VoluntaryLeave)
                PeerLeft?.Invoke(peerInfo.PeerId);
            PeerDisconnected?.Invoke(peerInfo.PeerId);
        }
        _announcedPeers.TryRemove(peer.Id, out _);
    }

    private void OnNetworkReceive(NetPeer peer, NetPacketReader reader, byte channel, DeliveryMethod deliveryMethod)
    {
        try
        {
            var bytes = reader.GetRemainingBytes();
            if (bytes.Length == 0)
                return;
            var envelope = ProtoNetEnvelope.Parser.ParseFrom(bytes);
            if (envelope.PayloadCase == ProtoNetEnvelope.PayloadOneofCase.HelloReq)
            {
                HandleHelloRequest(peer, envelope.HelloReq);
                return;
            }
            if (envelope.PayloadCase == ProtoNetEnvelope.PayloadOneofCase.HelloResp)
            {
                HandleHelloResponse(peer, envelope.HelloResp);
                return;
            }
            if (envelope.PayloadCase == ProtoNetEnvelope.PayloadOneofCase.ReliableBatch)
            {
                if (!_peerInfoById.TryGetValue(peer.Id, out var batchPeer))
                    return;
                foreach (var batchedEnvelope in envelope.ReliableBatch.Envelopes)
                    DeliverMessage(batchPeer, channel, batchedEnvelope);
                return;
            }
            if (!_peerInfoById.TryGetValue(peer.Id, out var peerInfo))
                return;
            DeliverMessage(peerInfo, channel, envelope);
        }
        catch (Exception ex)
        {
            LogError($"Receive failed for peer {peer.Id}, channel {channel}, delivery {deliveryMethod}", ex);
            if (ex is InvalidProtocolBufferException) peer.Disconnect();
        }
        finally
        {
            reader.Recycle();
        }
    }

    private void HandleHelloRequest(NetPeer peer, HelloReq request)
    {
        if (!IsHost || _announcedPeers.ContainsKey(peer.Id)) return;
        bool duplicate = _peerInfoById.Values.Any(p => p.AccountId == request.AccountId &&
            (!UseConnectionRoutes || request.AuthToken.Length == 0 || p.SessionId != request.AuthToken));
        var versionOk = string.Equals(request.AppVersion, _appVersion, StringComparison.Ordinal);
        var roomOk = string.Equals(request.RoomCode, _roomCode, StringComparison.Ordinal);
        var accepted = !duplicate && versionOk && roomOk;
        var peerId = accepted
            ? (string.IsNullOrWhiteSpace(request.AccountId) ? Guid.NewGuid().ToString("N") : request.AccountId)
            : string.Empty;
        var rejectCode = accepted
            ? HelloRejectCode.HelloRejectNone
            : !versionOk
                ? HelloRejectCode.HelloRejectAppVersionMismatch
                : duplicate
                    ? HelloRejectCode.HelloRejectDuplicateIdentity
                    : HelloRejectCode.HelloRejectRoomCodeMismatch;
        var response = new ProtoNetEnvelope
        {
            HelloResp = new HelloResp
            {
                Accepted = accepted,
                ServerAppVersion = _appVersion,
                RejectCode = rejectCode,
                AssignedPeerId = accepted ? LocalPeerId : string.Empty
            }
        };
        peer.Send(response.ToByteArray(), ReliableChannel, DeliveryMethod.ReliableOrdered);
        if (IPAddress.IsLoopback(peer.Address)) _manager?.TriggerUpdate();
        if (!accepted) return;
        // A route belongs to one socket lifetime. Never dispatch late packets to a replacement.
        var route = UseConnectionRoutes ? Guid.NewGuid().ToString("N") : peerId;
        var info = new RoomTransportPeer(route, request.PlatformKind, request.PlatformId, request.DisplayName,
            new IPEndPoint(peer.Address, peer.Port)) { AccountId = peerId, SessionId = request.AuthToken };
        _peerInfoById[peer.Id] = info;
        if (_announcedPeers.TryAdd(peer.Id, 0))
            PeerConnected?.Invoke(info);
    }

    private void HandleHelloResponse(NetPeer peer, HelloResp response)
    {
        if (!response.Accepted || !string.Equals(response.ServerAppVersion, _appVersion, StringComparison.Ordinal))
        {
            var reason = response.RejectCode switch
            {
                HelloRejectCode.HelloRejectAppVersionMismatch => "APP_VERSION_MISMATCH",
                HelloRejectCode.HelloRejectDuplicateIdentity => DuplicateIdentity,
                HelloRejectCode.HelloRejectRoomCodeMismatch => "ROOM_CODE_MISMATCH",
                _ => "APP_VERSION_MISMATCH"
            };
            _connectionCompletion?.TrySetException(new InvalidOperationException(reason));
            peer.Disconnect();
            return;
        }
        var endpoint = new IPEndPoint(peer.Address, peer.Port);
        var hostPeerId = string.IsNullOrWhiteSpace(response.AssignedPeerId) ? endpoint.ToString() : response.AssignedPeerId;
        var info = new RoomTransportPeer(hostPeerId, "local", hostPeerId, string.Empty, endpoint);
        _peerInfoById[peer.Id] = info;
        if (_announcedPeers.TryAdd(peer.Id, 0))
            PeerConnected?.Invoke(info);
        _connectionCompletion?.TrySetResult(response.AssignedPeerId);
    }

    private void SendHello(NetPeer peer)
    {
        var envelope = new ProtoNetEnvelope
        {
            HelloReq = new HelloReq
            {
                AppVersion = _appVersion,
                AccountId = _platformId,
                AuthToken = SessionId,
                DisplayName = _displayName,
                PlatformKind = "local",
                PlatformId = _platformId,
                RoomCode = _roomCode
            }
        };
        peer.Send(envelope.ToByteArray(), ReliableChannel, DeliveryMethod.ReliableOrdered);
        if (IPAddress.IsLoopback(peer.Address)) _manager?.TriggerUpdate();
    }

    private void QueueReliableBatch(NetPeer peer, ProtoNetEnvelope envelope)
    {
        lock (_batchLock)
        {
            if (_disposed || _manager?.IsRunning != true)
                return;
            if (!_pendingReliableBatches.TryGetValue(peer.Id, out var pending))
            {
                pending = new PendingReliableBatch();
                _pendingReliableBatches[peer.Id] = pending;
            }
            pending.Envelopes.Add(envelope.Clone());
            if (pending.Timer is null)
            {
                var peerId = peer.Id;
                pending.Timer = new Timer(_ => FlushReliableBatch(peerId), null, 2, Timeout.Infinite);
            }
        }
    }

    private void FlushReliableBatch(int peerId)
    {
        try { SendPendingBatch(peerId); }
        catch (Exception ex) { LogError($"Reliable batch send failed for peer {peerId}", ex); }
    }

    private void SendPendingBatch(int peerId)
    {
        PendingReliableBatch? pending;
        lock (_batchLock)
        {
            if (!_pendingReliableBatches.Remove(peerId, out pending))
                return;
            pending.Timer?.Dispose();
            if (pending.Envelopes.Count == 0 || !_peersById.TryGetValue(peerId, out var peer) ||
                peer.ConnectionState != ConnectionState.Connected) return;
            var batch = new ProtoNetEnvelope { ReliableBatch = new ReliableEnvelopeBatch() };
            batch.ReliableBatch.Envelopes.Add(pending.Envelopes);
            peer.Send(batch.ToByteArray(), ReliableChannel, DeliveryMethod.ReliableOrdered);
            Interlocked.Increment(ref _reliableBatchCount);
        }
    }

    private void DeliverMessage(RoomTransportPeer peer, byte channel, ProtoNetEnvelope envelope)
    {
        if (_disposed) return;
        var mappedChannel = (RoomTransportChannel)channel;
        if (mappedChannel != ChannelFor(envelope)) return;
        try { MessageReceived?.Invoke(new RoomTransportMessage(peer.PeerId, mappedChannel, envelope)); }
        catch (Exception ex)
        {
            LogError($"Dispatch failed for {envelope.PayloadCase}, channel {mappedChannel}, peer {peer.EndPoint}", ex);
        }
    }

    private void LogError(string message, Exception ex)
    {
        if (_logger != null) _logger.Error("LAN-NET", message, ex);
        else Console.Error.WriteLine($"[ERROR][LAN-NET] {message} {ex}");
    }

    private static IPAddress BindIpv4(bool loopbackOnly) => loopbackOnly ? IPAddress.Loopback : IPAddress.Any;
    private static IPAddress BindIpv6(bool loopbackOnly) => loopbackOnly ? IPAddress.IPv6Loopback : IPAddress.IPv6Any;
}
