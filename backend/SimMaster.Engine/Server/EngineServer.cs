using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;

namespace SimMaster.Engine.Server;

/// <summary>
/// Headless ASP.NET Core Kestrel HTTP + WebSocket host for SimMaster.Engine.
/// Binds loopback 127.0.0.1:18740 (with automatic fallback 18740..18744 when default port is busy,
/// or explicit --port including 0 for ephemeral test ports).
/// </summary>
public sealed class EngineServer : IClientMessenger, IAsyncDisposable
{
    private sealed class WsClientConnection
    {
        public volatile string ClientId;
        public volatile string? ClientKind;
        public readonly bool IsLoopback;
        public readonly string ConnectionToken = Guid.NewGuid().ToString("N");
        public readonly WebSocket Socket;
        public readonly SemaphoreSlim SendGate = new(1, 1);

        public WsClientConnection(string clientId, WebSocket socket, bool isLoopback)
        {
            ClientId = clientId;
            Socket = socket;
            IsLoopback = isLoopback;
        }
    }

    private readonly EngineCliOptions _options;
    private readonly EngineSessionHost _session;
    private readonly ConcurrentDictionary<string, WsClientConnection> _connections = new(StringComparer.Ordinal);
    private readonly object _rebindGate = new();
    private WebApplication? _app;
    private int _boundPort;
    private bool _disposed;

    public int BoundPort => _boundPort;
    public string BaseHttpUrl => $"http://127.0.0.1:{_boundPort}";
    public string WebSocketUrl => $"ws://127.0.0.1:{_boundPort}/ws";
    public EngineSessionHost Session => _session;

    public EngineServer(EngineCliOptions options)
    {
        _options = options;
        _session = new EngineSessionHost(options);
        _session.AttachTransport(this);
    }

    public async Task StartAsync(CancellationToken ct = default)
    {
        if (_app is not null) return;

        int[] candidates = _options.UseFallbackPortRange
            ? EngineCliOptions.FallbackPorts
            : [_options.Port!.Value];

        Exception? lastBindError = null;
        foreach (var candidatePort in candidates)
        {
            try
            {
                var (app, actualPort) = await TryStartOnPortAsync(candidatePort, ct).ConfigureAwait(false);
                _app = app;
                _boundPort = actualPort;
                _session.LogInfo("SERVER", $"SimMaster.Engine listening on http://127.0.0.1:{_boundPort} (ws://127.0.0.1:{_boundPort}/ws)");
                return;
            }
            catch (Exception ex) when (IsAddressInUse(ex) && _options.UseFallbackPortRange)
            {
                lastBindError = ex;
                _session.LogWarn("SERVER", $"Port {candidatePort} is busy, trying next fallback port.");
            }
        }

        throw new IOException($"Failed to bind SimMaster.Engine on candidate ports [{string.Join(", ", candidates)}].", lastBindError);
    }

    public async Task WaitForShutdownAsync(CancellationToken ct = default)
    {
        if (_app is null) return;
        try
        {
            await Task.Delay(Timeout.Infinite, ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException) { }
    }

    public async Task StopAsync(CancellationToken ct = default)
    {
        var app = _app;
        _app = null;
        if (app is null) return;

        var snapshot = _connections.Values.ToArray();
        _connections.Clear();

        var closeTasks = snapshot.Select(async conn =>
        {
            var gateAcquired = false;
            try
            {
                if (conn.Socket.State != WebSocketState.Open) return;
                gateAcquired = await conn.SendGate.WaitAsync(TimeSpan.FromMilliseconds(250)).ConfigureAwait(false);
                if (conn.Socket.State == WebSocketState.Open)
                {
                    if (gateAcquired)
                    {
                        await conn.Socket.CloseAsync(WebSocketCloseStatus.NormalClosure, "Engine shutting down", CancellationToken.None)
                            .WaitAsync(TimeSpan.FromSeconds(1)).ConfigureAwait(false);
                    }
                    else
                    {
                        conn.Socket.Abort();
                    }
                }
            }
            catch
            {
                try { conn.Socket.Abort(); } catch { }
            }
            finally
            {
                if (gateAcquired)
                {
                    try { conn.SendGate.Release(); }
                    catch (ObjectDisposedException) { }
                }
            }
        });
        await Task.WhenAll(closeTasks).ConfigureAwait(false);

        try
        {
            await app.StopAsync(ct).ConfigureAwait(false);
        }
        catch { }

        try
        {
            await app.DisposeAsync().ConfigureAwait(false);
        }
        catch { }
    }

    private async Task<(WebApplication App, int BoundPort)> TryStartOnPortAsync(int port, CancellationToken ct)
    {
        // A launcher can run from a large mounted workspace. Keep ASP.NET's
        // configuration and file watchers local to the engine installation.
        var builder = WebApplication.CreateSlimBuilder(new WebApplicationOptions
        {
            ContentRootPath = AppContext.BaseDirectory
        });
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(kestrel =>
        {
            kestrel.Listen(IPAddress.Loopback, port);
        });

        var app = builder.Build();
        app.UseWebSockets(new WebSocketOptions
        {
            KeepAliveInterval = TimeSpan.FromSeconds(20)
        });

        app.Use(async (context, next) =>
        {
            ApplyCorsAndPnaHeaders(context.Response);
            if (HttpMethods.IsOptions(context.Request.Method))
            {
                context.Response.StatusCode = StatusCodes.Status204NoContent;
                return;
            }
            await next().ConfigureAwait(false);
        });

        app.MapGet("/health", (HttpContext ctx) =>
        {
            ctx.Response.Headers.CacheControl = "no-cache, no-store, must-revalidate";
            return Results.Json(new HealthResponseDto(
                Ok: true,
                EngineVersion: EngineProtocolConstants.EngineVersion,
                Pid: Environment.ProcessId,
                ProtocolVersion: EngineProtocolConstants.ProtocolVersion,
                Port: _boundPort), EngineJson.Options);
        });

        app.MapPost("/api/cache/clear", async (HttpContext ctx) =>
        {
            if (ctx.Connection.RemoteIpAddress is not null && !IPAddress.IsLoopback(ctx.Connection.RemoteIpAddress))
            {
                ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
                return Results.Json(new EngineErrorPayload("FORBIDDEN", "Loopback requests only."), EngineJson.Options, statusCode: StatusCodes.Status403Forbidden);
            }

            ctx.Response.Headers.CacheControl = "no-cache, no-store, must-revalidate";
            var result = await _session.ClearCacheAsync(ctx.RequestAborted).ConfigureAwait(false);
            return Results.Json(result, EngineJson.Options);
        });

        app.Map("/ws", async (HttpContext ctx) =>
        {
            if (!ctx.WebSockets.IsWebSocketRequest)
            {
                ctx.Response.StatusCode = StatusCodes.Status400BadRequest;
                await ctx.Response.WriteAsync("WebSocket upgrade required.").ConfigureAwait(false);
                return;
            }

            using var ws = await ctx.WebSockets.AcceptWebSocketAsync().ConfigureAwait(false);
            await HandleWebSocketConnectionAsync(ws, ctx, ctx.RequestAborted).ConfigureAwait(false);
        });

        try
        {
            await app.StartAsync(ct).ConfigureAwait(false);
        }
        catch
        {
            await app.DisposeAsync().ConfigureAwait(false);
            throw;
        }

        var addresses = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>()?.Addresses;
        int actualPort = port;
        if (addresses is not null)
        {
            foreach (var addr in addresses)
            {
                if (Uri.TryCreate(addr, UriKind.Absolute, out var uri) && uri.Port > 0)
                {
                    actualPort = uri.Port;
                    break;
                }
            }
        }

        return (app, actualPort);
    }

    private async Task HandleWebSocketConnectionAsync(WebSocket ws, HttpContext ctx, CancellationToken ct)
    {
        var tempId = $"anon-{Guid.NewGuid():N}";
        var isLoopback = ctx.Connection.RemoteIpAddress is null || IPAddress.IsLoopback(ctx.Connection.RemoteIpAddress);
        var conn = new WsClientConnection(tempId, ws, isLoopback);
        _connections[tempId] = conn;

        ClientIdBindResult TryRebindClientId(string requestedClientId, string requestedClientKind)
        {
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

        var recvBuffer = new byte[1024 * 1024];
        using var messageStream = new MemoryStream(2 * 1024 * 1024);

        try
        {
            while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
            {
                messageStream.SetLength(0);
                WebSocketReceiveResult result;
                do
                {
                    result = await ws.ReceiveAsync(recvBuffer, ct).ConfigureAwait(false);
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
                        if (messageStream.Length + result.Count > 32 * 1024 * 1024)
                        {
                            await ws.CloseAsync(WebSocketCloseStatus.MessageTooBig, "Frame exceeds 32 MiB limit", CancellationToken.None).ConfigureAwait(false);
                            return;
                        }
                        messageStream.Write(recvBuffer, 0, result.Count);
                    }
                }
                while (!result.EndOfMessage);

                if (result.MessageType == WebSocketMessageType.Text)
                {
                    var text = Encoding.UTF8.GetString(messageStream.GetBuffer(), 0, (int)messageStream.Length);
                    await _session.HandleTextEnvelopeAsync(conn.ClientId, conn.ConnectionToken, TryRebindClientId, text, ct).ConfigureAwait(false);
                }
                else if (result.MessageType == WebSocketMessageType.Binary)
                {
                    var segment = new ReadOnlyMemory<byte>(messageStream.GetBuffer(), 0, (int)messageStream.Length);
                    await _session.HandleBinaryFrameAsync(conn.ClientId, segment, ct).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (WebSocketException) { }
        finally
        {
            var removedOwn = _connections.TryRemove(KeyValuePair.Create(conn.ClientId, conn));
            if (removedOwn)
            {
                await _session.OnClientDisconnectedAsync(conn.ClientId, conn.ConnectionToken, CancellationToken.None).ConfigureAwait(false);
            }
            conn.SendGate.Dispose();
        }
    }

    public async Task SendToClientAsync<T>(string clientId, string type, T payload, string? requestId = null, CancellationToken ct = default)
    {
        if (!_connections.TryGetValue(clientId, out var conn))
            return;

        var bytes = JsonSerializer.SerializeToUtf8Bytes(new OutgoingEngineEnvelope<T>(requestId, type, payload), EngineJson.Options);
        await SendBytesAsync(conn, bytes, ct).ConfigureAwait(false);
    }

    public async Task BroadcastAsync<T>(string type, T payload, string? excludeClientId = null, CancellationToken ct = default)
    {
        var bytes = JsonSerializer.SerializeToUtf8Bytes(new OutgoingEngineEnvelope<T>(null, type, payload), EngineJson.Options);
        var targets = _connections.Values
            .Where(c => excludeClientId is null || !string.Equals(c.ClientId, excludeClientId, StringComparison.Ordinal))
            .ToArray();

        if (targets.Length == 0) return;
        if (targets.Length == 1)
        {
            await SendBytesAsync(targets[0], bytes, ct).ConfigureAwait(false);
            return;
        }

        var tasks = new Task[targets.Length];
        for (int i = 0; i < targets.Length; i++)
            tasks[i] = SendBytesAsync(targets[i], bytes, ct);
        await Task.WhenAll(tasks).ConfigureAwait(false);
    }

    public async Task BroadcastPersonalizedAsync<T>(string type, Func<string, T> payloadFactory, CancellationToken ct = default)
    {
        var targets = _connections.Values.ToArray();
        if (targets.Length == 0) return;
        if (targets.Length == 1)
        {
            var payload = payloadFactory(targets[0].ClientId);
            var bytes = JsonSerializer.SerializeToUtf8Bytes(new OutgoingEngineEnvelope<T>(null, type, payload), EngineJson.Options);
            await SendBytesAsync(targets[0], bytes, ct).ConfigureAwait(false);
            return;
        }

        var tasks = new Task[targets.Length];
        for (int i = 0; i < targets.Length; i++)
        {
            var conn = targets[i];
            var payload = payloadFactory(conn.ClientId);
            var bytes = JsonSerializer.SerializeToUtf8Bytes(new OutgoingEngineEnvelope<T>(null, type, payload), EngineJson.Options);
            tasks[i] = SendBytesAsync(conn, bytes, ct);
        }
        await Task.WhenAll(tasks).ConfigureAwait(false);
    }

    private static async Task SendBytesAsync(WsClientConnection conn, byte[] utf8Json, CancellationToken ct)
    {
        if (conn.Socket.State != WebSocketState.Open) return;
        using var sendTimeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        sendTimeoutCts.CancelAfter(TimeSpan.FromSeconds(5));
        var token = sendTimeoutCts.Token;
        var acquired = false;
        try
        {
            await conn.SendGate.WaitAsync(token).ConfigureAwait(false);
            acquired = true;
            if (conn.Socket.State != WebSocketState.Open) return;
            await conn.Socket.SendAsync(utf8Json, WebSocketMessageType.Text, endOfMessage: true, token).ConfigureAwait(false);
        }
        catch (ObjectDisposedException) { }
        catch (OperationCanceledException) { }
        catch (WebSocketException) { }
        catch (InvalidOperationException) { }
        finally
        {
            if (acquired)
            {
                try { conn.SendGate.Release(); }
                catch (ObjectDisposedException) { }
            }
        }
    }

    private static void ApplyCorsAndPnaHeaders(HttpResponse response)
    {
        response.Headers["Access-Control-Allow-Origin"] = "*";
        response.Headers["Access-Control-Allow-Methods"] = "GET, POST, HEAD, OPTIONS";
        response.Headers["Access-Control-Allow-Headers"] = "*";
        response.Headers["Access-Control-Allow-Private-Network"] = "true";
        response.Headers["Access-Control-Max-Age"] = "86400";
    }

    private static bool IsAddressInUse(Exception ex)
    {
        for (Exception? cur = ex; cur is not null; cur = cur.InnerException)
        {
            if (cur is SocketException se && se.SocketErrorCode is SocketError.AddressAlreadyInUse or SocketError.AccessDenied)
                return true;
            if (cur is IOException && cur.Message.Contains("address already in use", StringComparison.OrdinalIgnoreCase))
                return true;
        }
        return false;
    }

    public async ValueTask DisposeAsync()
    {
        if (_disposed) return;
        _disposed = true;
        await StopAsync(CancellationToken.None).ConfigureAwait(false);
        await _session.DisposeAsync().ConfigureAwait(false);
    }
}
