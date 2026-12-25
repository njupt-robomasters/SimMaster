using P = SimMaster.Proto;
using System.Diagnostics;
using System.Net.NetworkInformation;
using SimMaster.Core;

namespace SimMaster.Net;

public sealed partial class LanRoomClient
{
    private readonly object _pingLock = new();
    private readonly Queue<(long Seq, double SentMs, bool Acked)> _pingWindow = new();
    private long _nextPingSeq;

    private readonly SemaphoreSlim _wake = new(0, 1);
    [ThreadStatic] private static bool _inDisconnectCallback;
    private bool _watching;
    private long SilentMs => Environment.TickCount64 - Interlocked.Read(ref _lastHostMessage);

    private void WatchNetwork()
    {
        NetworkChange.NetworkAddressChanged += AddressChanged;
        NetworkChange.NetworkAvailabilityChanged += AvailabilityChanged;
        _watching = true;
    }

    private void UnwatchNetwork()
    {
        if (!_watching) return;
        NetworkChange.NetworkAddressChanged -= AddressChanged;
        NetworkChange.NetworkAvailabilityChanged -= AvailabilityChanged;
    }

    private void AddressChanged(object? sender, EventArgs args) => RequestReconnect("NetworkAddressChanged");
    private void AvailabilityChanged(object? sender, NetworkAvailabilityEventArgs args) => RequestReconnect("NetworkAvailabilityChanged");

    internal void RequestReconnect(string reason)
    {
        if (_disposed || _membershipEnded != 0 || LatestSnapshot == null) return;
        _logger.Info("LAN-CLIENT", $"reconnect={reason} silentMs={SilentMs} {_transport?.ConnectionDiagnostics}");
        _reconnecting = true;
        try { _wake.Release(); }
        catch (SemaphoreFullException) { } // Coalesce address and availability events.
    }

    private void FlushRestingShots()
    {
        if (LatestSnapshot is not { } room) return;
        P.RestingShots batch;
        lock (_outgoing)
        {
            if (_outgoing.Count == 0) return;
            batch = new() { MapId = (uint)room.MapId, ResetSequence = room.MatchState.ResetSequence };
            batch.Contacts.Add(_outgoing);
            _outgoing.Clear();
        }
        Send(new() { RestingShots = batch });
    }

    private async Task MaintainConnectionAsync(Connection connection, CancellationToken ct)
    {
        long lastPing = 0;
        long nextBatch = Environment.TickCount64 + 200;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                if (_reconnecting || SilentMs >= LanUdpRoomTransport.ClientTimeoutMs)
                    await ReconnectAsync(connection, ct).ConfigureAwait(false);
                var now = Environment.TickCount64;
                if (now - lastPing >= (HostUnresponsive ? 500 : 1000))
                {
                    var nowMs = Stopwatch.GetTimestamp() * 1000.0 / Stopwatch.Frequency;
                    var seq = RegisterPingSent(nowMs);
                    Send(new() { RoomPing = new() { TimestampMs = (long)nowMs, PingSeq = seq, LastRttMs = RttMs } });
                    lastPing = now;
                }
                if (now >= nextBatch)
                {
                    FlushRestingShots();
                    nextBatch = now + 200;
                }
                await _wake.WaitAsync(50, ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested) { break; }
            catch (Exception) when (ct.IsCancellationRequested) { break; }
            catch (Exception ex)
            {
                _logger.Warn("LAN-CLIENT", $"Heartbeat failed: {ex.Message}");
                _reconnecting = true;
            }
        }
    }

    private async Task ReconnectAsync(Connection connection, CancellationToken ct)
    {
        _reconnecting = true;
        _wake.Wait(0);
        try
        {
            _inDisconnectCallback = true;
            Disconnected?.Invoke(LocalizationService.Get("lanRoomClient.HostConnectionLost"));
        }
        finally { _inDisconnectCallback = false; }
        for (var attempt = 0; _reconnecting; attempt++)
        {
            var delay = Math.Min(3, attempt) * 1000;
            _logger.Info("LAN-CLIENT", $"endpoint={EndpointLabel} retry={attempt} delayMs={delay} rttMs={RttMs} lossPct={PacketLossPercent} silentMs={SilentMs} {_transport?.ConnectionDiagnostics}");
            if (delay > 0) await _wake.WaitAsync(delay, ct).ConfigureAwait(false);
            if (!_reconnecting) return;
            try
            {
                await JoinAsync(connection, ct).ConfigureAwait(false);
                _logger.Info("LAN-CLIENT", $"Reconnected to {EndpointLabel} after {attempt + 1} attempts.");
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                _logger.Warn("LAN-CLIENT", $"Reconnect to {EndpointLabel} failed: {ex.Message}");
            }
        }
    }

    private long RegisterPingSent(double nowMs)
    {
        lock (_pingLock)
        {
            var seq = ++_nextPingSeq;
            _pingWindow.Enqueue((seq, nowMs, false));
            while (_pingWindow.Count > 20) _pingWindow.Dequeue();
            RecomputePacketLossLocked(nowMs);
            return seq;
        }
    }

    private void MarkPingAcked(long? seq, double nowMs)
    {
        lock (_pingLock)
        {
            if (seq.HasValue && _pingWindow.Count > 0)
            {
                var updated = new List<(long Seq, double SentMs, bool Acked)>(_pingWindow.Count);
                while (_pingWindow.Count > 0)
                {
                    var item = _pingWindow.Dequeue();
                    updated.Add(item.Seq == seq.Value ? (item.Seq, item.SentMs, true) : item);
                }
                foreach (var item in updated) _pingWindow.Enqueue(item);
            }
            RecomputePacketLossLocked(nowMs);
        }
    }

    private void RecomputePacketLossLocked(double nowMs)
    {
        var relevant = _pingWindow.Where(item => nowMs - item.SentMs <= 10_000.0).ToArray();
        PacketLossPercent = relevant.Length == 0 ? 0.0 : relevant.Count(item => item.Acked) == 0 ? 100.0
            : (relevant.Length - relevant.Count(item => item.Acked)) * 100.0 / relevant.Length;
    }
}
