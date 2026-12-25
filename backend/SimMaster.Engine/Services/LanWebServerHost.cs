using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Hosting.Server;
using Microsoft.AspNetCore.Hosting.Server.Features;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using SimMaster.Core;
using SimMaster.Engine.Protocol;

namespace SimMaster.Engine.Services;

/// <summary>
/// Manual-toggle LAN Web Server serving the built dist-web static frontend and a /ws LAN gateway.
/// Strictly OFF by default until explicitly enabled via lan.webServerToggle.
/// </summary>
public sealed partial class LanWebServerHost : IAsyncDisposable
{
    private static readonly Dictionary<string, string> MimeTypes = new(StringComparer.OrdinalIgnoreCase)
    {
        [".html"] = "text/html; charset=utf-8",
        [".js"] = "application/javascript; charset=utf-8",
        [".mjs"] = "application/javascript; charset=utf-8",
        [".css"] = "text/css; charset=utf-8",
        [".json"] = "application/json; charset=utf-8",
        [".svg"] = "image/svg+xml",
        [".png"] = "image/png",
        [".webp"] = "image/webp",
        [".jpg"] = "image/jpeg",
        [".jpeg"] = "image/jpeg",
        [".glb"] = "model/gltf-binary",
        [".wasm"] = "application/wasm",
        [".xml"] = "application/xml; charset=utf-8",
        [".stl"] = "model/stl",
        [".mp3"] = "audio/mpeg",
        [".wav"] = "audio/wav",
        [".hdr"] = "image/vnd.radiance",
        [".elf"] = "application/octet-stream",
        [".txt"] = "text/plain; charset=utf-8",
        [".ico"] = "image/x-icon"
    };

    [GeneratedRegex(@"\.[a-f0-9]{8,}\.(js|css)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex HashedChunkRegex();

    private static readonly int[] DefaultPortCandidates =
    [
        EngineProtocolConstants.DefaultLanWebServerPort,
        EngineProtocolConstants.DefaultLanWebServerPort + 1,
        EngineProtocolConstants.DefaultLanWebServerPort + 2,
        EngineProtocolConstants.DefaultLanWebServerPort + 3,
        EngineProtocolConstants.DefaultLanWebServerPort + 4
    ];

    private static readonly string[] VirtualAdapterMarkers =
    [
        "vmware", "vmnet", "virtualbox", "vbox", "hyper-v", "vethernet", "wsl", "docker", "br-", "veth",
        "zerotier", "tailscale", "wireguard", "openvpn", "clash", "mihomo", "wintun", "tap", "tun", "npcap",
        "hamachi", "radmin", "bluetooth", "蓝牙", "vpn", "loopback", "pseudo"
    ];

    private readonly string? _webDistDir;
    private readonly string? _assetsDir;
    private readonly Func<WebSocket, HttpContext, CancellationToken, Task> _wsHandler;
    private readonly RollingLogger _logger;
    private readonly RollingLogBuffer _engineLogs;
    private readonly SemaphoreSlim _gate = new(1, 1);

    private WebApplication? _app;
    private CancellationTokenSource? _serverStopCts;
    private int _boundPort;
    private IReadOnlyList<string> _urls = [];
    private int _connectedClients;
    private bool _disposed;

    public event Action<LanWebServerStatusDto>? StatusChanged;

    public LanWebServerHost(
        string? webDistDir,
        string? assetsDir,
        Func<WebSocket, HttpContext, CancellationToken, Task> wsHandler,
        RollingLogger logger,
        RollingLogBuffer engineLogs)
    {
        _webDistDir = string.IsNullOrWhiteSpace(webDistDir) ? null : Path.GetFullPath(webDistDir);
        _assetsDir = string.IsNullOrWhiteSpace(assetsDir) ? null : Path.GetFullPath(assetsDir);
        _wsHandler = wsHandler;
        _logger = logger;
        _engineLogs = engineLogs;
    }

    public LanWebServerStatusDto GetStatus() => new(
        Enabled: _app is not null,
        Port: _boundPort,
        Urls: _urls,
        ConnectedClients: Volatile.Read(ref _connectedClients));

    public async Task<LanWebServerStatusDto> ToggleAsync(bool enabled, int? requestedPort = null, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            ObjectDisposedException.ThrowIf(_disposed, this);

            if (!enabled)
            {
                await StopUnlockedAsync().ConfigureAwait(false);
                var off = GetStatus();
                StatusChanged?.Invoke(off);
                return off;
            }

            if (_app is not null && (!requestedPort.HasValue || requestedPort.Value == _boundPort))
            {
                return GetStatus();
            }

            await StopUnlockedAsync().ConfigureAwait(false);
            int[] candidates = requestedPort.HasValue
                ? [Math.Clamp(requestedPort.Value, 0, 65535)]
                : DefaultPortCandidates;
            await StartWithFallbackUnlockedAsync(candidates, ct).ConfigureAwait(false);
            var on = GetStatus();
            StatusChanged?.Invoke(on);
            return on;
        }
        finally
        {
            _gate.Release();
        }
    }

    private async Task StartWithFallbackUnlockedAsync(int[] candidates, CancellationToken ct)
    {
        Exception? lastBindError = null;
        foreach (var candidate in candidates)
        {
            try
            {
                await StartUnlockedAsync(candidate, ct).ConfigureAwait(false);
                return;
            }
            catch (Exception ex) when (candidates.Length > 1 && IsAddressInUse(ex))
            {
                lastBindError = ex;
                _logger.Warn("LAN-WEB", $"LAN Web Server port {candidate} is busy, trying next fallback port.");
            }
        }

        throw new IOException($"Failed to bind LAN Web Server on candidate ports [{string.Join(", ", candidates)}].", lastBindError);
    }

    private async Task StartUnlockedAsync(int port, CancellationToken ct)
    {
        var stopCts = new CancellationTokenSource();
        var builder = WebApplication.CreateSlimBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.ConfigureKestrel(options =>
        {
            options.Listen(IPAddress.Any, port);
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
            ctx.Response.Headers.CacheControl = "no-cache";
            return Results.Json(new HealthResponseDto(
                Ok: true,
                EngineVersion: EngineProtocolConstants.EngineVersion,
                Pid: Environment.ProcessId,
                ProtocolVersion: EngineProtocolConstants.ProtocolVersion,
                Port: _boundPort), EngineJson.Options);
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
            using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ctx.RequestAborted, stopCts.Token);
            Interlocked.Increment(ref _connectedClients);
            StatusChanged?.Invoke(GetStatus());
            try
            {
                await _wsHandler(ws, ctx, linkedCts.Token).ConfigureAwait(false);
            }
            finally
            {
                Interlocked.Decrement(ref _connectedClients);
                StatusChanged?.Invoke(GetStatus());
            }
        });

        app.MapFallback("{**path}", ServeStaticAsync);

        try
        {
            await app.StartAsync(ct).ConfigureAwait(false);
        }
        catch
        {
            stopCts.Dispose();
            await app.DisposeAsync().ConfigureAwait(false);
            throw;
        }

        var addressesFeature = app.Services.GetRequiredService<IServer>().Features.Get<IServerAddressesFeature>();
        var actualPort = port;
        if (addressesFeature is not null)
        {
            foreach (var addr in addressesFeature.Addresses)
            {
                if (Uri.TryCreate(addr.Replace("[::]", "127.0.0.1").Replace("0.0.0.0", "127.0.0.1"), UriKind.Absolute, out var uri) && uri.Port > 0)
                {
                    actualPort = uri.Port;
                    break;
                }
            }
        }

        _serverStopCts = stopCts;
        _app = app;
        _boundPort = actualPort;
        _urls = EnumerateLanUrls(actualPort);

        var msg = $"LAN Web Server enabled on 0.0.0.0:{actualPort} (root={_webDistDir ?? "<none>"}, urls={string.Join(", ", _urls)})";
        _logger.Info("LAN-WEB", msg);
        _engineLogs.AppendFormatted("INFO", "LAN-WEB", msg);
    }

    private async Task ServeStaticAsync(HttpContext ctx)
    {
        if (!HttpMethods.IsGet(ctx.Request.Method) && !HttpMethods.IsHead(ctx.Request.Method))
        {
            ctx.Response.StatusCode = StatusCodes.Status405MethodNotAllowed;
            return;
        }

        var filePath = ResolveStaticFile(ctx.Request.Path.Value ?? "/");
        if (filePath is null)
        {
            ctx.Response.StatusCode = StatusCodes.Status404NotFound;
            ctx.Response.ContentType = "text/plain; charset=utf-8";
            await ctx.Response.WriteAsync("Not Found").ConfigureAwait(false);
            return;
        }

        var fileName = Path.GetFileName(filePath);
        var ext = Path.GetExtension(filePath);
        var contentType = MimeTypes.TryGetValue(ext, out var mime) ? mime : "application/octet-stream";

        string cacheControl;
        if (string.Equals(fileName, "index.html", StringComparison.OrdinalIgnoreCase)
            || string.Equals(fileName, "manifest.json", StringComparison.OrdinalIgnoreCase))
        {
            cacheControl = "no-cache, no-store, must-revalidate";
        }
        else if (HashedChunkRegex().IsMatch(fileName))
        {
            cacheControl = "public, max-age=31536000, immutable";
        }
        else
        {
            cacheControl = "public, max-age=3600";
        }

        var info = new FileInfo(filePath);
        ctx.Response.StatusCode = StatusCodes.Status200OK;
        ctx.Response.ContentType = contentType;
        ctx.Response.ContentLength = info.Length;
        ctx.Response.Headers.CacheControl = cacheControl;
        ctx.Response.Headers.LastModified = info.LastWriteTimeUtc.ToString("R");

        if (HttpMethods.IsHead(ctx.Request.Method))
            return;

        await ctx.Response.SendFileAsync(filePath, ctx.RequestAborted).ConfigureAwait(false);
    }

    private string? ResolveStaticFile(string requestPath)
    {
        var clean = Uri.UnescapeDataString(requestPath).Replace('\\', '/').TrimStart('/');
        var segments = clean.Split('/', StringSplitOptions.RemoveEmptyEntries);
        if (segments.Any(s => s is "." or ".."))
            return null;

        var relative = Path.Combine(segments);

        if (!string.IsNullOrWhiteSpace(_webDistDir) && Directory.Exists(_webDistDir))
        {
            var candidate = string.IsNullOrEmpty(relative)
                ? Path.Combine(_webDistDir, "index.html")
                : Path.Combine(_webDistDir, relative);

            if (IsPathInsideRoot(candidate, _webDistDir))
            {
                if (File.Exists(candidate)) return candidate;
                if (Directory.Exists(candidate))
                {
                    var dirIndex = Path.Combine(candidate, "index.html");
                    if (File.Exists(dirIndex)) return dirIndex;
                }
            }
        }

        // Fallback: serve /assets/* from shared repo assets directory if not bundled into dist-web/assets.
        if (segments.Length >= 2
            && string.Equals(segments[0], "assets", StringComparison.OrdinalIgnoreCase)
            && !string.IsNullOrWhiteSpace(_assetsDir)
            && Directory.Exists(_assetsDir))
        {
            var assetRel = Path.Combine(segments[1..]);
            var assetCandidate = Path.Combine(_assetsDir, assetRel);
            if (IsPathInsideRoot(assetCandidate, _assetsDir) && File.Exists(assetCandidate))
                return assetCandidate;
        }

        // SPA fallback for extensionless navigation routes.
        if (string.IsNullOrEmpty(Path.GetExtension(relative))
            && !string.IsNullOrWhiteSpace(_webDistDir))
        {
            var spaIndex = Path.Combine(_webDistDir, "index.html");
            if (File.Exists(spaIndex)) return spaIndex;
        }

        return null;
    }

    private static bool IsPathInsideRoot(string candidatePath, string rootDir)
    {
        var fullCandidate = Path.GetFullPath(candidatePath);
        var fullRoot = Path.GetFullPath(rootDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar)
            + Path.DirectorySeparatorChar;
        return fullCandidate.StartsWith(fullRoot, OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);
    }

    private async Task StopUnlockedAsync()
    {
        var stopCts = _serverStopCts;
        _serverStopCts = null;
        var app = _app;
        _app = null;
        _boundPort = 0;
        _urls = [];

        if (stopCts is not null)
        {
            try { stopCts.Cancel(); } catch { }
        }

        if (app is not null)
        {
            try
            {
                await app.StopAsync(TimeSpan.FromSeconds(3)).ConfigureAwait(false);
            }
            catch { }
            try
            {
                await app.DisposeAsync().ConfigureAwait(false);
            }
            catch { }

            _logger.Info("LAN-WEB", "LAN Web Server stopped.");
            _engineLogs.AppendFormatted("INFO", "LAN-WEB", "LAN Web Server stopped.");
        }

        stopCts?.Dispose();
    }

    internal static bool IsVirtualInterface(string? name, string? description)
    {
        foreach (var marker in VirtualAdapterMarkers)
        {
            if ((!string.IsNullOrEmpty(name) && name.Contains(marker, StringComparison.OrdinalIgnoreCase))
                || (!string.IsNullOrEmpty(description) && description.Contains(marker, StringComparison.OrdinalIgnoreCase)))
            {
                return true;
            }
        }
        return false;
    }

    internal static bool IsNonLanIpv4(IPAddress address)
    {
        if (address.AddressFamily != AddressFamily.InterNetwork || IPAddress.IsLoopback(address))
            return true;
        var b = address.GetAddressBytes();
        if (b[0] == 0) return true;
        if (b[0] == 169 && b[1] == 254) return true; // APIPA link-local
        if (b[0] == 198 && (b[1] is 18 or 19)) return true; // RFC 2544 benchmark / Clash fake-IP
        return false;
    }

    public static IReadOnlyList<string> EnumerateLanUrls(int port)
    {
        var physical = new List<(string Url, bool HasGateway)>();
        try
        {
            foreach (var nic in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (nic.OperationalStatus != OperationalStatus.Up) continue;
                if (nic.NetworkInterfaceType is NetworkInterfaceType.Loopback or NetworkInterfaceType.Tunnel) continue;
                if (IsVirtualInterface(nic.Name, nic.Description)) continue;

                var ipProps = nic.GetIPProperties();
                var hasGateway = ipProps.GatewayAddresses.Any(g =>
                    g.Address.AddressFamily == AddressFamily.InterNetwork && !g.Address.Equals(IPAddress.Any));

                foreach (var uni in ipProps.UnicastAddresses)
                {
                    if (IsNonLanIpv4(uni.Address)) continue;
                    var url = $"http://{uni.Address}:{port}";
                    if (!physical.Any(p => string.Equals(p.Url, url, StringComparison.OrdinalIgnoreCase)))
                        physical.Add((url, hasGateway));
                }
            }
        }
        catch { }

        var urls = physical
            .OrderByDescending(p => p.HasGateway)
            .Select(p => p.Url)
            .ToList();

        if (urls.Count == 0 && port > 0)
            urls.Add($"http://127.0.0.1:{port}");

        return urls;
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

    internal static void ApplyCorsAndPnaHeaders(HttpResponse response)
    {
        response.Headers["Access-Control-Allow-Origin"] = "*";
        response.Headers["Access-Control-Allow-Methods"] = "GET, POST, HEAD, OPTIONS";
        response.Headers["Access-Control-Allow-Headers"] = "*";
        response.Headers["Access-Control-Allow-Private-Network"] = "true";
        response.Headers["Access-Control-Max-Age"] = "86400";
    }

    public async ValueTask DisposeAsync()
    {
        await _gate.WaitAsync().ConfigureAwait(false);
        try
        {
            _disposed = true;
            await StopUnlockedAsync().ConfigureAwait(false);
        }
        finally
        {
            _gate.Release();
            _gate.Dispose();
        }
    }
}
