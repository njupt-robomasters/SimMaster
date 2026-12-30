using System.Collections.Concurrent;
using System.Net.WebSockets;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using SimMaster.Engine.Protocol;

namespace SimMaster.Engine.Server;

internal sealed class IdleWindow(TimeSpan grace)
{
    private long? _since;
    public bool Expired(long now, bool active)
    {
        if (active) _since = null;
        else _since ??= now;
        return _since.HasValue && now - _since.Value >= grace.TotalMilliseconds;
    }
}

public sealed partial class EngineServer
{
    private readonly SemaphoreSlim _lanChange = new(1, 1);
    private WebApplication? _lan;
    private string? _pairing;
    private string[] _addresses = [];
    private readonly ConcurrentDictionary<WebSocket, IPAddress> _remotePeers = new();
    private LanPeripheralAccess? _peripherals;

    private void MapLocalManagement(WebApplication app)
    {
        if (_options.Embedded) return;
        app.MapGet("/", (HttpContext ctx) =>
        {
            ctx.Response.Headers["Content-Security-Policy"] = "default-src 'none'; frame-ancestors 'none'; connect-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'";
            return Results.Content($$$"""
                <!doctype html><html lang="zh-CN"><meta charset="utf-8">
                <meta name="viewport" content="width=device-width,initial-scale=1">
                <title>SimMaster Engine</title>
                <style>body{font:16px system-ui;color:#dce8f5;background:#0b121f;max-width:34rem;margin:12vh auto;padding:20px}
                button{font:inherit;color:#7ce6fc;background:#15283c;border:1px solid #3e627e;border-radius:4px;padding:6px 18px}</style>
                <h1>SimMaster Engine</h1><p>v{{{EngineProtocolConstants.EngineVersion}}} · {{{_boundPort}}} · {{{(_lan == null ? "仅本机" : "局域网")}}}</p>
                <p id="state">运行中 · {{{_session.LeaseManager.ConnectedClientsCount}}} 个客户端</p>
                <button id="quit">退出引擎</button>
                <script>
                document.getElementById('quit').onclick=async function(){
                  const res=await fetch('/v1/session',{method:'POST',headers:{'X-SimMaster-Client':'1'}});
                  const {token}=await res.json();
                  const stopped=await fetch('/v1/exit',{method:'POST',headers:{Authorization:'Bearer '+token}});
                  if(stopped.ok){this.disabled=true;document.getElementById('state').textContent='正在退出'}
                }
                </script></html>
                """, "text/html; charset=utf-8");
        });
        app.MapPost("/v1/exit", (HttpContext ctx) =>
        {
            if (!EngineAccess.HasBearer(ctx, _access.LocalToken)) return Results.StatusCode(403);
            ctx.Response.OnCompleted(() => { _shutdown.Cancel(); return Task.CompletedTask; });
            return Results.NoContent();
        });
        app.MapGet("/v1/lan", (HttpContext ctx) =>
            EngineAccess.HasBearer(ctx, _access.LocalToken) ? LanInfo(ctx) : Results.StatusCode(403));
        app.MapPost("/v1/lan", async (HttpContext ctx, LanRequest request) =>
        {
            if (!EngineAccess.HasBearer(ctx, _access.LocalToken) || _options.LoopbackOnly)
                return Results.StatusCode(403);
            // A local operator may always shut down remote access, even after handing over control.
            var grant = CaptureController(ctx, true);
            if (request.Enabled && grant is null) return Results.StatusCode(403);
            try
            {
                await SetLanAsync(request.Enabled, ctx.RequestAborted, owner: grant?.Revoked ?? default);
                return LanInfo(ctx);
            }
            catch (UnauthorizedAccessException) { return Results.StatusCode(403); }
            catch (IOException ex)
            {
                _session.LogWarn("LAN", ex.Message);
                return Results.StatusCode(503);
            }
        });
    }

    internal sealed record LanRequest(bool Enabled);
    private IResult LanInfo(HttpContext ctx) => Results.Json(new
    {
        enabled = _lan != null, addresses = _addresses,
        pairingCode = CaptureController(ctx, true) is null ? null : _pairing
    });

    internal static IPAddress[] LanAddresses() => NetworkInterface.GetAllNetworkInterfaces()
        .Where(n => n.OperationalStatus == OperationalStatus.Up && n.NetworkInterfaceType != NetworkInterfaceType.Loopback)
        .SelectMany(n => n.GetIPProperties().UnicastAddresses)
        .Select(a => a.Address)
        .Where(a => a.AddressFamily == AddressFamily.InterNetwork && !IPAddress.IsLoopback(a))
        .Distinct().ToArray();

    // Keep loopback and its controller intact while adding or removing only the selected network interfaces.
    internal async Task SetLanAsync(bool enabled, CancellationToken ct, IPAddress[]? bindAddresses = null, CancellationToken owner = default)
    {
        await _lanChange.WaitAsync(ct);
        try
        {
            if (enabled == (_lan != null)) return;
            if (enabled)
            {
                if (owner.IsCancellationRequested) throw new UnauthorizedAccessException();
                if (_options.Embedded || _options.LoopbackOnly || _disposed) throw new InvalidOperationException();
                var addresses = bindAddresses ?? LanAddresses();
                if (addresses.Length == 0) throw new IOException("No active LAN interface.");
                var pairing = EngineAccess.NewToken();
                var (host, port) = await TryStartOnPortAsync(bindAddresses == null ? _boundPort : 0, ct, addresses, pairing);
                if (owner.IsCancellationRequested)
                {
                    await host.DisposeAsync();
                    throw new UnauthorizedAccessException();
                }
                _lan = host;
                _pairing = pairing;
                _addresses = addresses.Select(ip => $"{ip}:{port}").ToArray();
                _peripherals = new LanPeripheralAccess(addresses, _session, _remotePeers);
            }
            else if (_lan is { } host)
            {
                _pairing = null;
                _addresses = [];
                foreach (var socket in _remotePeers.Keys) socket.Abort();
                await _session.CloseUnpairedSensorsAsync();
                if (_peripherals != null) await _peripherals.DisposeAsync();
                _peripherals = null;
                await host.StopAsync(TimeSpan.FromSeconds(2));
                await host.DisposeAsync();
                _lan = null;
            }
        }
        finally { _lanChange.Release(); }
    }

    private async Task MonitorIdleAsync(CancellationToken ct)
    {
        var window = new IdleWindow(TimeSpan.FromSeconds(30));
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1));
        try
        {
            while (await timer.WaitForNextTickAsync(ct))
            {
                if (!window.Expired(Environment.TickCount64, _session.LeaseManager.ConnectedClientsCount > 0 || _session.PeripheralsActive)) continue;
                _shutdown.Cancel();
                break;
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
    }
}
