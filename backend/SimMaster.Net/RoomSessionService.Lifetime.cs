using System.Diagnostics;
using SimMaster.Core;

namespace SimMaster.Net;

public sealed partial class RoomSessionService
{
    // _soloLock guards ownership changes as well as solo simulation. Never wait for a
    // socket, an admission or a subscriber while holding it. A superseded admission
    // must finish releasing its provisional port before the next attempt may bind.
    private CancellationTokenSource? _connecting;
    private Task _admissionDone = Task.CompletedTask;
    private Task _retiredNetwork = Task.CompletedTask;
    private Task? _closing;
    private readonly object _broadcastLock = new();

    private async Task<int> EnterNetworkAsync(LanRoomHost? host, LanRoomClient client, bool wan,
        Func<CancellationToken, Task<int>> connect, CancellationToken cancellationToken = default)
    {
        using var attempt = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        var token = attempt.Token;
        var done = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        Task previous;
        lock (_soloLock)
        {
            ObjectDisposedException.ThrowIf(_closing != null, this);
            _connecting?.Cancel();
            previous = Task.WhenAll(_admissionDone, _retiredNetwork);
            _connecting = attempt;
            _admissionDone = Task.WhenAll(previous, done.Task);
        }

        var installed = false;
        var timer = Stopwatch.StartNew();
        try
        {
            try { await previous.WaitAsync(TimeSpan.FromSeconds(5), token).ConfigureAwait(false); }
            catch (TimeoutException ex)
            {
                throw new TimeoutException("Previous room cleanup exceeded 5s. Retry after the UDP port closes.", ex);
            }
            token.ThrowIfCancellationRequested();
            WireClient(client);
            var port = await connect(token).ConfigureAwait(false);
            Task retired;
            lock (_soloLock)
            {
                token.ThrowIfCancellationRequested();
                if (!client.IsConnected || client.LatestSnapshot is not { } accepted)
                    throw new IOException("ROOM_DISCONNECTED");
                StopSoloTimerLoop();
                RetireNetworkLocked();
                retired = _retiredNetwork;
                LocalPeerId = client.PeerId;
                ApplyMemberSnapshot(client, accepted);
                _host = host;
                IsWanSession = wan;
                Mode = host is null ? SessionMode.NetworkClient : SessionMode.LanHost;
                _client = client;
                installed = true;
            }
            await retired.ConfigureAwait(false);
            if (_client != client) throw new OperationCanceledException(token);
            if (host is { AllowNewJoins: true, BroadcastInLobby: true }) SetBroadcasting(client, true);
            _logger.Info("NET", $"Admission ready room={client.LatestSnapshot.RoomId} port={port} elapsedMs={timer.ElapsedMilliseconds}");
            return port;
        }
        catch (OperationCanceledException)
        {
            _logger.Info("NET", $"Admission cancelled elapsedMs={timer.ElapsedMilliseconds}");
            throw;
        }
        catch (Exception ex)
        {
            _logger.Warn("NET", $"Admission failed endpoint={client.EndpointLabel} elapsedMs={timer.ElapsedMilliseconds}: {ex.Message}");
            throw;
        }
        finally
        {
            try
            {
                if (!installed) await ReleaseNetworkAsync(host, client).ConfigureAwait(false);
            }
            finally
            {
                lock (_soloLock)
                {
                    if (_connecting == attempt) _connecting = null;
                    done.TrySetResult();
                }
            }
        }
    }

    private void SetBroadcasting(LanRoomClient client, bool visible)
    {
        lock (_broadcastLock)
        {
            if (_client != client || _host is not { } host || IsWanSession) return;
            try
            {
                if (visible) _discovery.StartBroadcasting(host.CreateBeaconPacket, lanVisible: true);
                else _discovery.StopBroadcasting();
            }
            catch (Exception ex) { _logger.Warn("NET", $"Discovery room={host.RoomId} visible={visible}: {ex.Message}"); }
        }
    }

    private void ApplyMemberSnapshot(LanRoomClient client, RoomSnapshot snapshot)
    {
        Interlocked.Exchange(ref _clockOffset, snapshot.ServerUnixMs + (long)(client.RttMs / 2) - (long)CombatWire.Now);
        var me = snapshot.Members.FirstOrDefault(m => m.PeerId == client.PeerId);
        if (me == null) return;
        LocalRole = me.Role;
        LocalRobotSlot = me.RobotSlot;
    }

    private void RetireNetworkLocked()
    {
        var client = _client;
        var host = _host;
        _client = null;
        _host = null;
        _soloHostPassword = "";
        _lastSeatRejectMessage = null;
        if (client == null && host == null) return;
        var previous = _retiredNetwork;
        _retiredNetwork = Task.Run(async () =>
        {
            try { await previous.ConfigureAwait(false); }
            catch (Exception ex) { _logger.Warn("NET", $"Previous room cleanup failed: {ex.Message}"); }
            if (host != null)
            {
                try { lock (_broadcastLock) _discovery.StopBroadcasting(); }
                catch (Exception ex) { _logger.Warn("NET", $"Withdrawing room={host.RoomId}: {ex.Message}"); }
            }
            await ReleaseNetworkAsync(host, client).ConfigureAwait(false);
        });
    }

    private async Task ReleaseNetworkAsync(LanRoomHost? host, LanRoomClient? client)
    {
        var endpoint = client?.EndpointLabel ?? host?.BoundPort.ToString();
        _logger.Info("NET", $"Retiring endpoint={endpoint} host={host != null}");
        var timer = Stopwatch.StartNew();
        if (host != null)
        {
            try { await host.DisconnectAllRemotePeersAsync().ConfigureAwait(false); }
            catch (Exception ex) { _logger.Warn("NET", $"Notifying peers on {endpoint}: {ex.Message}"); }
        }
        async Task ReleaseAsync(IAsyncDisposable? owner)
        {
            if (owner is null) return;
            try { await owner.DisposeAsync().ConfigureAwait(false); }
            catch (Exception ex) { _logger.Warn("NET", $"Releasing {owner.GetType().Name} endpoint={endpoint}: {ex.Message}"); }
        }
        await Task.WhenAll(ReleaseAsync(client), ReleaseAsync(host)).ConfigureAwait(false);
        _logger.Info("NET", $"Retired endpoint={endpoint} elapsedMs={timer.ElapsedMilliseconds}");
    }

    public ValueTask DisposeAsync()
    {
        lock (_soloLock)
        {
            if (_closing != null) return new(_closing);
            _connecting?.Cancel();
            StopSoloTimerLoop();
            RetireNetworkLocked();
            var pending = Task.WhenAll(_admissionDone, _retiredNetwork);
            _closing = Task.Run(async () =>
            {
                try { await pending.ConfigureAwait(false); }
                finally { _discovery.Dispose(); }
            });
            return new(_closing);
        }
    }

    public void Dispose()
    {
        var closing = DisposeAsync().AsTask();
        if (LanUdpRoomTransport.Dispatching || Monitor.IsEntered(_soloLock)) closing.Observe(_logger, "NET");
        else closing.GetAwaiter().GetResult();
    }
}
