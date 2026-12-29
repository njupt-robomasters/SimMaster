using System.Buffers;
using System.Collections.Concurrent;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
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
public sealed partial class EngineServer : IClientMessenger, IAsyncDisposable
{
    private readonly EngineCliOptions _options;
    private readonly EngineAccess _access;
    private readonly CancellationTokenSource _shutdown = new();
    private readonly EngineSessionHost _session;
    private readonly ConcurrentDictionary<string, WsClientConnection> _connections = new(StringComparer.Ordinal);
    private readonly object _rebindGate = new();
    private WebApplication? _app;
    private int _boundPort;
    private bool _disposed;

    public int BoundPort => _boundPort;
    public bool IsLocalClient(string clientId) => _connections.TryGetValue(clientId, out var conn) && conn.IsLoopback;
    public string BaseHttpUrl => $"http://127.0.0.1:{_boundPort}";
    public string WebSocketUrl => $"ws://127.0.0.1:{_boundPort}/ws";
    public EngineSessionHost Session => _session;

    public EngineServer(EngineCliOptions options)
    {
        _options = options;
        _access = new EngineAccess(options);
        _session = new EngineSessionHost(options with { PairedPeer = ip => _pairing != null && _remotePeers.Values.Contains(ip) });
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
                if (_options.AllowLan)
                {
                    await SetLanAsync(true, ct);
                    Console.WriteLine($"LAN {string.Join(", ", _addresses)} · Pairing code: {_pairing}");
                }
                if (!_options.KeepAlive && !_options.Embedded) _ = MonitorIdleAsync(_shutdown.Token);
                _session.LogInfo("SERVER", $"SimMaster.Engine listening on http://127.0.0.1:{_boundPort} (ws://127.0.0.1:{_boundPort}/ws)");
                return;
            }
            catch (Exception ex) when (IsAddressInUse(ex) && _options.UseFallbackPortRange)
            {
                if (_app != null)
                {
                    await _app.StopAsync(ct);
                    await _app.DisposeAsync();
                    _app = null;
                }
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
            using var lifetime = CancellationTokenSource.CreateLinkedTokenSource(ct, _shutdown.Token);
            await Task.Delay(Timeout.Infinite, lifetime.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) { }
    }

    public async Task StopAsync(CancellationToken ct = default)
    {
        _shutdown.Cancel();
        await SetLanAsync(false, CancellationToken.None);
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

    private async Task<(WebApplication App, int BoundPort)> TryStartOnPortAsync(int port, CancellationToken ct, IPAddress[]? interfaces = null, string? pairing = null)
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
            foreach (var address in interfaces ?? [IPAddress.Loopback]) kestrel.Listen(address, port);
        });

        var app = builder.Build();
        app.UseWebSockets(new WebSocketOptions
        {
            KeepAliveInterval = TimeSpan.FromSeconds(20)
        });

        app.Use(async (context, next) =>
        {
            if (!_access.AllowRequest(context))
            {
                context.Response.StatusCode = StatusCodes.Status403Forbidden;
                return;
            }
            if (HttpMethods.IsOptions(context.Request.Method))
            {
                context.Response.StatusCode = StatusCodes.Status204NoContent;
                return;
            }
            await next().ConfigureAwait(false);
        });

        var credential = pairing ?? _access.LocalToken;
        MapRender(app);
        MapAssets(app, credential, pairing is null);
        if (pairing is null)
        {
            MapLocalManagement(app);
            if (!_options.Embedded)
            {
                app.MapPost("/v1/session", (HttpContext ctx) =>
                    ctx.Request.Headers["X-SimMaster-Client"].ToString() == "1"
                        ? Results.Json(new { token = _access.LocalToken, engineApiVersion = EngineProtocolConstants.EngineApiVersion })
                        : Results.StatusCode(403));
            }
        }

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
            if (pairing is not null || !EngineAccess.HasBearer(ctx, credential)
                || !_options.Embedded && _session.LeaseManager.ActiveControllerClientId != null && CaptureController(ctx, true) == null)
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

            var nativeBearer = EngineAccess.HasBearer(ctx, credential);
            if (!nativeBearer && !EngineAccess.HasProtocolToken(ctx, credential))
            {
                ctx.Response.StatusCode = StatusCodes.Status403Forbidden;
                return;
            }
            using var ws = await ctx.WebSockets.AcceptWebSocketAsync(nativeBearer ? null : "simmaster").ConfigureAwait(false);
            try { await HandleWebSocketConnectionAsync(ws, ctx, credential, nativeBearer, ctx.RequestAborted).ConfigureAwait(false); }
            finally
            {
                if (_remotePeers.TryRemove(ws, out var peer) && !_remotePeers.Values.Contains(peer))
                {
                    _peripherals?.Revoke(peer);
                    await _session.CloseUnpairedSensorsAsync();
                }
            }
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

    private ControllerGrant? CaptureController(HttpContext ctx, bool local)
    {
        var lease = _session.LeaseManager;
        var id = lease.ActiveControllerClientId;
        var token = ctx.Request.Headers["X-SimMaster-Client"].ToString();
        return id != null && _connections.TryGetValue(id, out var conn) &&
            conn.IsLoopback == local && conn.Socket.State == WebSocketState.Open &&
            EngineAccess.Matches(conn.ConnectionToken, token) ? lease.CaptureController(id, token) : null;
    }

    public async Task SendToClientAsync<T>(string clientId, string type, T payload, string? requestId = null, CancellationToken ct = default)
    {
        if (!_connections.TryGetValue(clientId, out var conn))
            return;

        var bytes = JsonSerializer.SerializeToUtf8Bytes(new OutgoingEngineEnvelope<T>(requestId, type, payload), EngineOutboundJson.For(conn.IsLoopback));
        await conn.SendAsync(bytes, ct).ConfigureAwait(false);
    }

    public async Task BroadcastAsync<T>(string type, T payload, string? excludeClientId = null, CancellationToken ct = default)
    {
        // A single controlling desktop is by far the most common case. Never
        // serialize the whole match back to the excluded sender.
        WsClientConnection? first = null;
        List<WsClientConnection>? others = null;
        foreach (var target in _connections.Values)
        {
            if (!target.Registered || target.ClientId == excludeClientId) continue;
            if (first is null) first = target;
            else (others ??= []).Add(target);
        }
        if (first is null) return;
        using var packet = new JsonPacket();
        var message = new OutgoingEngineEnvelope<T>(null, type, payload);
        JsonSerializer.Serialize(packet.Writer, message, EngineOutboundJson.For(first.IsLoopback));
        packet.Writer.Flush();
        if (others is null)
        {
            await first.SendAsync(packet.Bytes, ct).ConfigureAwait(false);
            return;
        }

        var tasks = new Task[others.Count + 1];
        tasks[0] = first.SendAsync(packet.Bytes, ct);
        byte[]? alternate = null;
        for (int i = 0; i < others.Count; i++)
        {
            var target = others[i];
            var bytes = target.IsLoopback == first.IsLoopback ? packet.Bytes
                : alternate ??= JsonSerializer.SerializeToUtf8Bytes(message, EngineOutboundJson.For(target.IsLoopback));
            tasks[i + 1] = target.SendAsync(bytes, ct);
        }
        await Task.WhenAll(tasks).ConfigureAwait(false);
    }

    public async Task BroadcastPersonalizedAsync<T>(string type, Func<string, T> payloadFactory, CancellationToken ct = default)
    {
        var targets = _connections.Values.Where(c => c.Registered).ToArray();
        if (targets.Length == 0) return;
        if (targets.Length == 1)
        {
            var payload = payloadFactory(targets[0].ClientId);
            var bytes = JsonSerializer.SerializeToUtf8Bytes(new OutgoingEngineEnvelope<T>(null, type, payload), EngineOutboundJson.For(targets[0].IsLoopback));
            await targets[0].SendAsync(bytes, ct).ConfigureAwait(false);
            return;
        }

        var tasks = new Task[targets.Length];
        for (int i = 0; i < targets.Length; i++)
        {
            var conn = targets[i];
            var payload = payloadFactory(conn.ClientId);
            var bytes = JsonSerializer.SerializeToUtf8Bytes(new OutgoingEngineEnvelope<T>(null, type, payload), EngineOutboundJson.For(conn.IsLoopback));
            tasks[i] = conn.SendAsync(bytes, ct);
        }
        await Task.WhenAll(tasks).ConfigureAwait(false);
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
        _shutdown.Dispose();
        _lanChange.Dispose();
    }
}
