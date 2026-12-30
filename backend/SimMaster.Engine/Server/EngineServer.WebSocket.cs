using System.Buffers;
using System.Net;
using System.Net.WebSockets;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;

namespace SimMaster.Engine.Server;

public sealed partial class EngineServer
{
    private async Task HandleWebSocketConnectionAsync(WebSocket ws, HttpContext ctx, string credential, bool nativeBearer, CancellationToken ct)
    {
        var tempId = $"anon-{Guid.NewGuid():N}";
        var isLoopback = credential == _access.LocalToken && ctx.Connection.RemoteIpAddress is { } peer && IPAddress.IsLoopback(peer);
        var conn = new WsClientConnection(tempId, ws, isLoopback);
        _connections[tempId] = conn;

        ClientIdBindResult TryRebindClientId(string requestedClientId, string requestedClientKind, string? token)
        {
            if (!(nativeBearer && token is null) && !EngineAccess.Matches(credential, token))
                return new ClientIdBindResult(false, AuthFailed: true);
            if (conn.Registered || (credential != _access.LocalToken && credential != _pairing))
                return new ClientIdBindResult(false, AuthFailed: true);
            var normalizedKind = ControlLeaseManager.NormalizeClientKind(requestedClientKind);
            if (string.IsNullOrWhiteSpace(requestedClientId))
            {
                conn.ClientKind = normalizedKind;
                return new ClientIdBindResult(Accepted: true);
            }

            var normalized = requestedClientId.Trim();
            if (string.Equals(conn.ClientId, normalized, StringComparison.Ordinal))
            {
                conn.ClientKind = normalizedKind;
                return new ClientIdBindResult(Accepted: true);
            }

            WebSocket? supersededSocket = null;
            ClientIdBindResult result;

            lock (_rebindGate)
            {
                var replacedClosed = false;
                var supersededActive = false;
                if (_connections.TryGetValue(normalized, out var existing) && !ReferenceEquals(existing, conn))
                {
                    if (existing.Socket.State is WebSocketState.Open or WebSocketState.Connecting)
                    {
                        var canSupersedeDesktop =
                            string.Equals(normalizedKind, "electron", StringComparison.Ordinal)
                            && string.Equals(existing.ClientKind, "electron", StringComparison.Ordinal)
                            && conn.IsLoopback
                            && existing.IsLoopback;
                        if (!canSupersedeDesktop)
                        {
                            return new ClientIdBindResult(Accepted: false);
                        }
                        // Fast loopback Electron reconnect/reload: gracefully supersede stale socket
                        // instead of deadlocking the desktop shell in a CLIENT_ID_CONFLICT retry loop.
                        supersededActive = true;
                        supersededSocket = existing.Socket;
                    }
                    else
                    {
                        // Previous socket is already closed/aborted (legitimate reconnect): allow safe takeover.
                        replacedClosed = true;
                    }
                }

                var oldId = conn.ClientId;
                _connections.TryRemove(KeyValuePair.Create(oldId, conn));
                conn.ClientId = normalized;
                conn.ClientKind = normalizedKind;
                _connections[normalized] = conn;
                result = new ClientIdBindResult(
                    Accepted: true,
                    ReplacedClosedConnection: replacedClosed,
                    SupersededPreviousConnection: supersededActive);
            }

            if (supersededSocket is not null)
            {
                _ = Task.Run(async () =>
                {
                    try
                    {
                        if (supersededSocket.State == WebSocketState.Open)
                        {
                            await supersededSocket.CloseAsync(
                                WebSocketCloseStatus.NormalClosure,
                                "Superseded by newer desktop connection",
                                CancellationToken.None).WaitAsync(TimeSpan.FromMilliseconds(500)).ConfigureAwait(false);
                        }
                    }
                    catch
                    {
                        try { supersededSocket.Abort(); } catch { }
                    }
                });
            }

            return result;
        }

        using var handshake = CancellationTokenSource.CreateLinkedTokenSource(ct);
        handshake.CancelAfter(TimeSpan.FromSeconds(5));
        var message = new ArrayBufferWriter<byte>(32 * 1024);
        var limitProbe = new byte[1];

        try
        {
            while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
            {
                var maxMessageBytes = conn.Registered ? 32 * 1024 * 1024 : 128 * 1024;
                message.ResetWrittenCount();
                ValueWebSocketReceiveResult result;
                do
                {
                    // A final empty fragment is legal at the size limit. Probe one
                    // byte there, instead of growing the receive buffer to 64 MiB.
                    var target = message.WrittenCount == maxMessageBytes ? limitProbe.AsMemory() : message.GetMemory(1);
                    result = await ws.ReceiveAsync(target, conn.Registered ? ct : handshake.Token).ConfigureAwait(false);
                    if (result.MessageType == WebSocketMessageType.Close)
                    {
                        if (ws.State == WebSocketState.CloseReceived)
                        {
                            await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "Bye", CancellationToken.None).ConfigureAwait(false);
                        }
                        return;
                    }

                    if (result.Count > 0)
                    {
                        if (message.WrittenCount + result.Count > maxMessageBytes)
                        {
                            await ws.CloseAsync(WebSocketCloseStatus.MessageTooBig, "Engine message too large", CancellationToken.None).ConfigureAwait(false);
                            return;
                        }
                        message.Advance(result.Count);
                    }
                }
                while (!result.EndOfMessage);

                if (conn.Registered && !_session.LeaseManager.OwnsConnection(conn.ClientId, conn.ConnectionToken)) break;
                if (result.MessageType == WebSocketMessageType.Text)
                {
                    await _session.HandleTextEnvelopeAsync(conn.ClientId, conn.ConnectionToken, TryRebindClientId, message.WrittenMemory, ct).ConfigureAwait(false);
                    if (!conn.Registered && _session.LeaseManager.OwnsConnection(conn.ClientId, conn.ConnectionToken))
                    {
                        handshake.CancelAfter(Timeout.Infinite);
                        conn.Registered = true;
                        if (credential != _access.LocalToken && ctx.Connection.RemoteIpAddress is { } remote)
                        {
                            if (_pairing != credential) break;
                            _remotePeers.TryAdd(ws, remote);
                        }
                    }
                }
                else if (result.MessageType == WebSocketMessageType.Binary)
                {
                    await _session.HandleBinaryFrameAsync(conn.ClientId, conn.ConnectionToken, message.WrittenMemory, ct).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (WebSocketException) { }
        finally
        {
            var removedOwn = _connections.TryRemove(KeyValuePair.Create(conn.ClientId, conn));
            if (removedOwn && _session.LeaseManager.OwnsConnection(conn.ClientId, conn.ConnectionToken))
            {
                await _session.OnClientDisconnectedAsync(conn.ClientId, conn.ConnectionToken, CancellationToken.None).ConfigureAwait(false);
            }
            conn.SendGate.Dispose();
        }
    }
}
