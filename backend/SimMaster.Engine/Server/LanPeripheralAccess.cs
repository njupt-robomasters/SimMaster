using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using SimMaster.Engine.Services;

namespace SimMaster.Engine.Server;

/// <summary>Expose only live Engine-owned debug endpoints to a paired peer, never a generic port forward.</summary>
internal sealed class LanPeripheralAccess : IAsyncDisposable
{
    private readonly CancellationTokenSource _stop = new();
    private readonly Task _loop;
    private readonly ConcurrentDictionary<TcpClient, IPAddress> _clients = new();

    internal void Revoke(IPAddress address)
    {
        foreach (var (client, peer) in _clients)
            if (peer.Equals(address)) client.Dispose();
    }

    public LanPeripheralAccess(IPAddress[] addresses, EngineSessionHost host, ConcurrentDictionary<WebSocket, IPAddress> peers)
    {
        _loop = RunAsync(addresses, host, peers, _stop.Token);
    }

    private async Task RunAsync(IPAddress[] addresses, EngineSessionHost host,
        ConcurrentDictionary<WebSocket, IPAddress> peers, CancellationToken ct)
    {
        var listeners = new Dictionary<IPEndPoint, TcpListener>();
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        try
        {
            while (await timer.WaitForNextTickAsync(ct))
            {
                var wanted = (from ip in addresses from port in host.LiveDebugPorts()
                              where port > 0 select new IPEndPoint(ip, port)).ToHashSet();
                foreach (var key in listeners.Keys.Except(wanted).ToArray())
                {
                    listeners[key].Stop();
                    listeners.Remove(key);
                }
                foreach (var key in wanted.Except(listeners.Keys))
                {
                    var listener = new TcpListener(key);
                    try { listener.Start(4); }
                    catch (SocketException ex)
                    {
                        listener.Stop();
                        host.LogWarn("LAN", $"Cannot bind {key}: {ex.SocketErrorCode}");
                        continue;
                    }
                    listeners.Add(key, listener);
                    _ = AcceptAsync(listener, key.Port, peers, ct);
                }
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        finally { foreach (var listener in listeners.Values) listener.Stop(); }
    }

    private async Task AcceptAsync(TcpListener listener, int port,
        ConcurrentDictionary<WebSocket, IPAddress> peers, CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                var client = await listener.AcceptTcpClientAsync(ct);
                if (client.Client.RemoteEndPoint is IPEndPoint peer && peers.Values.Contains(peer.Address))
                {
                    _clients.TryAdd(client, peer.Address);
                    if (peers.Values.Contains(peer.Address)) _ = ServeAsync(client, port, ct);
                    else
                    {
                        _clients.TryRemove(client, out _);
                        client.Dispose();
                    }
                }
                else client.Dispose();
            }
        }
        catch (Exception ex) when (ex is SocketException or OperationCanceledException or ObjectDisposedException) { }
    }

    private async Task ServeAsync(TcpClient client, int port, CancellationToken ct)
    {
        using (client)
        using (var local = new TcpClient(AddressFamily.InterNetwork))
        using (var lifetime = CancellationTokenSource.CreateLinkedTokenSource(ct))
        {
            try
            {
                await local.ConnectAsync(IPAddress.Loopback, port, ct);
                var inbound = client.GetStream().CopyToAsync(local.GetStream(), lifetime.Token);
                var outbound = local.GetStream().CopyToAsync(client.GetStream(), lifetime.Token);
                await Task.WhenAny(inbound, outbound);
                lifetime.Cancel();
                await Task.WhenAll(inbound, outbound);
            }
            catch (Exception ex) when (ex is SocketException or IOException or OperationCanceledException or ObjectDisposedException) { }
            finally { _clients.TryRemove(client, out _); }
        }
    }

    public async ValueTask DisposeAsync()
    {
        _stop.Cancel();
        await _loop;
        foreach (var client in _clients.Keys) client.Dispose();
        _stop.Dispose();
    }
}
