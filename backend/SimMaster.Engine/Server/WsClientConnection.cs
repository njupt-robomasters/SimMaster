using System.Net.WebSockets;

namespace SimMaster.Engine.Server;

internal sealed class WsClientConnection(string clientId, WebSocket socket, bool isLoopback)
{
    public volatile string ClientId = clientId;
    public volatile string? ClientKind;
    public volatile bool Registered;
    public readonly bool IsLoopback = isLoopback;
    public readonly string ConnectionToken = Guid.NewGuid().ToString("N");
    public readonly WebSocket Socket = socket;
    public readonly SemaphoreSlim SendGate = new(1, 1);

    public async Task SendAsync(ReadOnlyMemory<byte> utf8Json, CancellationToken ct)
    {
        if (ct.IsCancellationRequested || Socket.State != WebSocketState.Open) return;
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var acquired = false;
        try
        {
            if (!SendGate.Wait(0))
            {
                using var queued = CancellationTokenSource.CreateLinkedTokenSource(ct, deadline.Token);
                await SendGate.WaitAsync(queued.Token).ConfigureAwait(false);
            }
            acquired = true;
            if (ct.IsCancellationRequested || Socket.State != WebSocketState.Open) return;
            // Cancelling a ManagedWebSocket send can truncate a frame or abort the connection.
            // A stopped publisher can drop queued frames. Once a write starts,
            // finish it under the connection deadline so the stop reply can follow.
            await Socket.SendAsync(utf8Json, WebSocketMessageType.Text, endOfMessage: true, deadline.Token).ConfigureAwait(false);
        }
        catch (ObjectDisposedException) { }
        catch (OperationCanceledException) { }
        catch (WebSocketException) { }
        catch (InvalidOperationException) { }
        finally
        {
            if (acquired)
            {
                try { SendGate.Release(); }
                catch (ObjectDisposedException) { }
            }
        }
    }
}
