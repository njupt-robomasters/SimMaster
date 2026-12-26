using System.Buffers.Binary;
using System.Collections.Concurrent;
using System.Net;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text.Json;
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
/// Room metadata payload returned in response to LAN WebSocket <c>lan.probe</c> / <c>lan.join</c>.
/// Matches <c>RoomDirectoryEntry</c> plus <c>hostPeerId</c>, <c>playerCount</c>, and <c>appVersion</c>.
/// </summary>
public sealed record LanRoomInfoPayload(
    string RoomId,
    string RoomCode,
    string RoomName,
    string HostName,
    string HostPeerId,
    string ArenaId,
    string VenueId,
    string Format,
    int MemberCount,
    int PlayerCount,
    int MaxMembers,
    bool HasPassword,
    bool AllowDirectControl,
    string Source,
    int LanPort,
    string AppVersion,
    long LastSeenMs);

/// <summary>
/// Manual-toggle LAN Web Server serving the built dist-web static frontend, a /ws gateway,
/// and a dedicated /lan-room multiplayer WebSocket relay independent of ControlLeaseManager.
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

    private const int MaxWebSocketMessageBytes = 32 * 1024 * 1024;

    private readonly string? _webDistDir;
    private readonly string? _assetsDir;
    private readonly Func<WebSocket, HttpContext, CancellationToken, Task> _wsHandler;
    private readonly RollingLogger _logger;
    private readonly RollingLogBuffer _engineLogs;
    private readonly Func<LanRoomInfoPayload?>? _roomInfoProvider;
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly ConcurrentDictionary<string, WebSocket> _lanRoomPeers = new(StringComparer.Ordinal);
    private readonly ConcurrentDictionary<string, SemaphoreSlim> _lanPeerSendGates = new(StringComparer.Ordinal);
    private readonly object _roomInfoGate = new();

    private LanRoomInfoPayload? _hostedRoomInfoOverride;
    private WebApplication? _app;
    private CancellationTokenSource? _serverStopCts;
    private int _boundPort;
    private IReadOnlyList<string> _urls = [];
    private int _connectedClients;
    private bool _disposed;

    public event Action<LanWebServerStatusDto>? StatusChanged;

    public int ConnectedLanRoomPeers => _lanRoomPeers.Count;

    public LanWebServerHost(
        string? webDistDir,
        string? assetsDir,
        Func<WebSocket, HttpContext, CancellationToken, Task> wsHandler,
        RollingLogger logger,
        RollingLogBuffer engineLogs,
        Func<LanRoomInfoPayload?>? roomInfoProvider = null)
    {
        _webDistDir = string.IsNullOrWhiteSpace(webDistDir) ? null : Path.GetFullPath(webDistDir);
        _assetsDir = string.IsNullOrWhiteSpace(assetsDir) ? null : Path.GetFullPath(assetsDir);
        _wsHandler = wsHandler;
        _logger = logger;
        _engineLogs = engineLogs;
        _roomInfoProvider = roomInfoProvider;
    }

    public void SetHostedRoomInfo(LanRoomInfoPayload? roomInfo)
    {
        lock (_roomInfoGate)
            _hostedRoomInfoOverride = roomInfo;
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

        app.Map("/lan-room", async (HttpContext ctx) =>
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
                await HandleLanRoomWebSocketAsync(ws, initialMessage: null, linkedCts.Token).ConfigureAwait(false);
            }
            finally
            {
                Interlocked.Decrement(ref _connectedClients);
                StatusChanged?.Invoke(GetStatus());
            }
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
                if (string.Equals(ctx.Request.Query["mode"], "lan-room", StringComparison.OrdinalIgnoreCase))
                {
                    await HandleLanRoomWebSocketAsync(ws, initialMessage: null, linkedCts.Token).ConfigureAwait(false);
                    return;
                }

                // Transparently demuxes LAN room peers (lan.probe / lan.join / lan.ping / binary Proto3)
                // onto the lock-free LAN room relay while keeping LocalEngineClient RPC & SMIC/SMLD on _wsHandler.
                var demuxWs = new LanDemuxWebSocket(
                    ws,
                    (firstMsg, token) => HandleLanRoomWebSocketAsync(ws, firstMsg, token));
                await _wsHandler(demuxWs, ctx, linkedCts.Token).ConfigureAwait(false);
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

        await CloseAllLanRoomPeersAsync().ConfigureAwait(false);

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

    private sealed record LanControlEnvelope<T>(string Type, T Payload);

    private readonly record struct InitialWsMessage(WebSocketMessageType MessageType, byte[] Payload);

    private async Task HandleLanRoomWebSocketAsync(WebSocket ws, InitialWsMessage? initialMessage, CancellationToken ct)
    {
        var peerId = $"lan-peer-{Guid.NewGuid():N}";
        var sendGate = new SemaphoreSlim(1, 1);
        _lanRoomPeers[peerId] = ws;
        _lanPeerSendGates[peerId] = sendGate;

        var recvBuffer = new byte[64 * 1024];
        using var messageStream = new MemoryStream();

        try
        {
            if (initialMessage is { } first)
            {
                await ProcessLanRoomMessageAsync(peerId, ws, first.MessageType, first.Payload, ct).ConfigureAwait(false);
            }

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
                            try
                            {
                                await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "Bye", CancellationToken.None)
                                    .ConfigureAwait(false);
                            }
                            catch { }
                        }
                        return;
                    }

                    if (result.Count > 0)
                    {
                        if (messageStream.Length + result.Count > MaxWebSocketMessageBytes)
                        {
                            try
                            {
                                await ws.CloseAsync(WebSocketCloseStatus.MessageTooBig, "Frame exceeds 32 MiB limit", CancellationToken.None)
                                    .ConfigureAwait(false);
                            }
                            catch { }
                            return;
                        }
                        messageStream.Write(recvBuffer, 0, result.Count);
                    }
                }
                while (!result.EndOfMessage);

                var payload = messageStream.ToArray();
                await ProcessLanRoomMessageAsync(peerId, ws, result.MessageType, payload, ct).ConfigureAwait(false);
            }
        }
        catch (OperationCanceledException) { }
        catch (WebSocketException) { }
        catch (ObjectDisposedException) { }
        finally
        {
            _lanRoomPeers.TryRemove(KeyValuePair.Create(peerId, ws));
            _lanPeerSendGates.TryRemove(KeyValuePair.Create(peerId, sendGate));
        }
    }

    private async Task ProcessLanRoomMessageAsync(
        string senderPeerId,
        WebSocket senderSocket,
        WebSocketMessageType messageType,
        byte[] payload,
        CancellationToken ct)
    {
        if (messageType == WebSocketMessageType.Binary)
        {
            if (payload.Length == 0) return;
            await RelayLanRoomBinaryAsync(senderPeerId, payload, ct).ConfigureAwait(false);
            return;
        }

        if (messageType != WebSocketMessageType.Text || payload.Length == 0)
            return;

        string? msgType = null;
        long? pingTimestampMs = null;
        try
        {
            using var doc = JsonDocument.Parse(payload);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
                return;

            if (doc.RootElement.TryGetProperty("type", out var typeProp) && typeProp.ValueKind == JsonValueKind.String)
                msgType = typeProp.GetString()?.Trim();

            if (string.Equals(msgType, "lan.ping", StringComparison.OrdinalIgnoreCase)
                && doc.RootElement.TryGetProperty("payload", out var pingPayload)
                && pingPayload.ValueKind == JsonValueKind.Object
                && pingPayload.TryGetProperty("timestampMs", out var tsProp)
                && tsProp.TryGetInt64(out var parsedTs))
            {
                pingTimestampMs = parsedTs;
            }
            else if (string.Equals(msgType, "lan.roomInfo", StringComparison.OrdinalIgnoreCase)
                && doc.RootElement.TryGetProperty("payload", out var infoPayload)
                && infoPayload.ValueKind == JsonValueKind.Object)
            {
                TryApplyRoomInfoUpdate(infoPayload);
                return;
            }
        }
        catch (JsonException)
        {
            return;
        }

        if (string.Equals(msgType, "lan.probe", StringComparison.OrdinalIgnoreCase)
            || string.Equals(msgType, "lan.join", StringComparison.OrdinalIgnoreCase))
        {
            var info = BuildLanRoomInfo();
            var jsonBytes = JsonSerializer.SerializeToUtf8Bytes(
                new LanControlEnvelope<LanRoomInfoPayload>("lan.roomInfo", info),
                EngineJson.Options);
            await SendLanRoomFrameAsync(senderPeerId, senderSocket, jsonBytes, WebSocketMessageType.Text, ct).ConfigureAwait(false);
            return;
        }

        if (string.Equals(msgType, "lan.ping", StringComparison.OrdinalIgnoreCase))
        {
            var ts = pingTimestampMs ?? DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
            var jsonBytes = JsonSerializer.SerializeToUtf8Bytes(
                new LanControlEnvelope<object>("lan.pong", new { timestampMs = ts }),
                EngineJson.Options);
            await SendLanRoomFrameAsync(senderPeerId, senderSocket, jsonBytes, WebSocketMessageType.Text, ct).ConfigureAwait(false);
        }
    }

    private void TryApplyRoomInfoUpdate(JsonElement payload)
    {
        var current = BuildLanRoomInfo();
        string ReadStr(string prop, string fallback) =>
            payload.TryGetProperty(prop, out var el) && el.ValueKind == JsonValueKind.String && !string.IsNullOrWhiteSpace(el.GetString())
                ? el.GetString()!.Trim()
                : fallback;
        int ReadInt(string prop, int fallback) =>
            payload.TryGetProperty(prop, out var el) && el.TryGetInt32(out var v) && v > 0
                ? v
                : fallback;
        bool ReadBool(string prop, bool fallback) =>
            payload.TryGetProperty(prop, out var el) && el.ValueKind is JsonValueKind.True or JsonValueKind.False
                ? el.GetBoolean()
                : fallback;

        var updated = current with
        {
            RoomId = ReadStr("roomId", current.RoomId),
            RoomCode = ReadStr("roomCode", current.RoomCode),
            RoomName = ReadStr("roomName", current.RoomName),
            HostName = ReadStr("hostName", current.HostName),
            HostPeerId = ReadStr("hostPeerId", current.HostPeerId),
            ArenaId = ReadStr("arenaId", current.ArenaId),
            VenueId = ReadStr("venueId", current.VenueId),
            Format = ReadStr("format", current.Format),
            MaxMembers = ReadInt("maxMembers", current.MaxMembers),
            HasPassword = ReadBool("hasPassword", current.HasPassword),
            AllowDirectControl = ReadBool("allowDirectControl", current.AllowDirectControl),
            LastSeenMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds()
        };

        lock (_roomInfoGate)
            _hostedRoomInfoOverride = updated;
    }

    private LanRoomInfoPayload BuildLanRoomInfo()
    {
        var nowMs = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        LanRoomInfoPayload? provided = null;
        try { provided = _roomInfoProvider?.Invoke(); }
        catch { }

        if (provided is null)
        {
            lock (_roomInfoGate)
                provided = _hostedRoomInfoOverride;
        }

        var connectedPeers = _lanRoomPeers.Count;
        var effectiveCount = Math.Max(1, Math.Max(provided?.MemberCount ?? 0, connectedPeers));

        if (provided is not null)
        {
            return provided with
            {
                MemberCount = effectiveCount,
                PlayerCount = effectiveCount,
                Source = "lan-ws",
                LanPort = _boundPort > 0 ? _boundPort : provided.LanPort,
                AppVersion = string.IsNullOrWhiteSpace(provided.AppVersion)
                    ? EngineProtocolConstants.EngineVersion
                    : provided.AppVersion,
                LastSeenMs = nowMs
            };
        }

        var hostName = string.IsNullOrWhiteSpace(Environment.UserName) ? "SimMaster Host" : Environment.UserName.Trim();
        var machine = string.IsNullOrWhiteSpace(Environment.MachineName) ? "SimMaster" : Environment.MachineName.Trim();
        return new LanRoomInfoPayload(
            RoomId: $"lan-{(_boundPort > 0 ? _boundPort : EngineProtocolConstants.DefaultLanWebServerPort)}",
            RoomCode: "000000",
            RoomName: $"{machine} LAN Room",
            HostName: hostName,
            HostPeerId: "lan-host",
            ArenaId: "rmuc2027_7v7",
            VenueId: "default_studio",
            Format: "7V7",
            MemberCount: effectiveCount,
            PlayerCount: effectiveCount,
            MaxMembers: 14,
            HasPassword: false,
            AllowDirectControl: true,
            Source: "lan-ws",
            LanPort: _boundPort,
            AppVersion: EngineProtocolConstants.EngineVersion,
            LastSeenMs: nowMs);
    }

    private async Task RelayLanRoomBinaryAsync(string senderPeerId, ReadOnlyMemory<byte> payload, CancellationToken ct)
    {
        var targets = _lanRoomPeers
            .Where(kv => !string.Equals(kv.Key, senderPeerId, StringComparison.Ordinal))
            .ToArray();

        foreach (var (targetPeerId, targetSocket) in targets)
        {
            await SendLanRoomFrameAsync(targetPeerId, targetSocket, payload, WebSocketMessageType.Binary, ct).ConfigureAwait(false);
        }
    }

    private async Task SendLanRoomFrameAsync(
        string targetPeerId,
        WebSocket socket,
        ReadOnlyMemory<byte> payload,
        WebSocketMessageType messageType,
        CancellationToken ct)
    {
        if (socket.State != WebSocketState.Open) return;
        if (!_lanPeerSendGates.TryGetValue(targetPeerId, out var sendGate)) return;

        try
        {
            await sendGate.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                if (socket.State != WebSocketState.Open) return;
                await socket.SendAsync(payload, messageType, endOfMessage: true, ct).ConfigureAwait(false);
            }
            finally
            {
                sendGate.Release();
            }
        }
        catch (OperationCanceledException) { }
        catch (WebSocketException) { }
        catch (ObjectDisposedException) { }
    }

    private async Task CloseAllLanRoomPeersAsync()
    {
        var peers = _lanRoomPeers.ToArray();
        _lanRoomPeers.Clear();
        _lanPeerSendGates.Clear();

        foreach (var (_, socket) in peers)
        {
            try
            {
                if (socket.State == WebSocketState.Open)
                {
                    await socket.CloseAsync(WebSocketCloseStatus.NormalClosure, "LAN server stopping", CancellationToken.None)
                        .WaitAsync(TimeSpan.FromMilliseconds(500)).ConfigureAwait(false);
                }
            }
            catch { }
        }
    }

    internal static bool IsLanRoomFirstMessage(WebSocketMessageType messageType, ReadOnlySpan<byte> payload)
    {
        if (messageType == WebSocketMessageType.Binary)
        {
            if (payload.Length < 2) return false;
            if (payload.Length >= 4)
            {
                var magic = BinaryPrimitives.ReadUInt32LittleEndian(payload[..4]);
                if (magic == EngineProtocolConstants.SmicMagic || magic == EngineProtocolConstants.SmldMagic)
                    return false;
            }
            return true;
        }

        if (messageType != WebSocketMessageType.Text || payload.IsEmpty)
            return false;

        try
        {
            using var doc = JsonDocument.Parse(payload.ToArray());
            if (doc.RootElement.ValueKind != JsonValueKind.Object) return false;
            if (!doc.RootElement.TryGetProperty("type", out var typeProp) || typeProp.ValueKind != JsonValueKind.String)
                return false;

            var msgType = typeProp.GetString()?.Trim();
            return string.Equals(msgType, "lan.probe", StringComparison.OrdinalIgnoreCase)
                || string.Equals(msgType, "lan.join", StringComparison.OrdinalIgnoreCase)
                || string.Equals(msgType, "lan.ping", StringComparison.OrdinalIgnoreCase)
                || string.Equals(msgType, "lan.roomInfo", StringComparison.OrdinalIgnoreCase);
        }
        catch (JsonException)
        {
            return false;
        }
    }

    /// <summary>
    /// Inspects only the first incoming message on <c>/ws</c> so LAN multiplayer peers
    /// (<c>lan.probe</c> / <c>lan.join</c> / <c>lan.ping</c> / binary Proto3 frames) seamlessly enter
    /// the lock-free LAN room relay without breaking LocalEngineClient RPC or SMIC/SMLD streams.
    /// </summary>
    private sealed class LanDemuxWebSocket(
        WebSocket inner,
        Func<InitialWsMessage, CancellationToken, Task> lanRoomHandler) : WebSocket
    {
        private bool _firstMessageHandled;
        private bool _delegatedToLanRoom;
        private byte[]? _bufferedFirstPayload;
        private int _bufferedOffset;
        private WebSocketMessageType _bufferedType;

        public override WebSocketCloseStatus? CloseStatus =>
            _delegatedToLanRoom ? WebSocketCloseStatus.NormalClosure : inner.CloseStatus;

        public override string? CloseStatusDescription =>
            _delegatedToLanRoom ? "LAN room session completed" : inner.CloseStatusDescription;

        public override WebSocketState State =>
            _delegatedToLanRoom ? WebSocketState.Closed : inner.State;

        public override string? SubProtocol => inner.SubProtocol;

        public override void Abort() => inner.Abort();

        public override Task CloseAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken) =>
            _delegatedToLanRoom ? Task.CompletedTask : inner.CloseAsync(closeStatus, statusDescription, cancellationToken);

        public override Task CloseOutputAsync(WebSocketCloseStatus closeStatus, string? statusDescription, CancellationToken cancellationToken) =>
            _delegatedToLanRoom ? Task.CompletedTask : inner.CloseOutputAsync(closeStatus, statusDescription, cancellationToken);

        public override void Dispose()
        {
            // Underlying WebSocket lifecycle is owned by the /ws endpoint using-block.
        }

        public override Task SendAsync(ArraySegment<byte> buffer, WebSocketMessageType messageType, bool endOfMessage, CancellationToken cancellationToken) =>
            inner.SendAsync(buffer, messageType, endOfMessage, cancellationToken);

        public override ValueTask SendAsync(ReadOnlyMemory<byte> buffer, WebSocketMessageType messageType, bool endOfMessage, CancellationToken cancellationToken) =>
            inner.SendAsync(buffer, messageType, endOfMessage, cancellationToken);

        public override async Task<WebSocketReceiveResult> ReceiveAsync(ArraySegment<byte> buffer, CancellationToken cancellationToken)
        {
            if (_delegatedToLanRoom)
                return new WebSocketReceiveResult(0, WebSocketMessageType.Close, endOfMessage: true, WebSocketCloseStatus.NormalClosure, "LAN room session completed");

            if (_bufferedFirstPayload is not null)
                return DrainBuffered(buffer);

            if (_firstMessageHandled)
                return await inner.ReceiveAsync(buffer, cancellationToken).ConfigureAwait(false);

            _firstMessageHandled = true;
            var first = await ReadFirstCompleteMessageAsync(cancellationToken).ConfigureAwait(false);
            if (first.Closed)
                return new WebSocketReceiveResult(0, WebSocketMessageType.Close, endOfMessage: true, first.CloseStatus, first.CloseStatusDescription);

            if (IsLanRoomFirstMessage(first.MessageType, first.Payload))
            {
                _delegatedToLanRoom = true;
                await lanRoomHandler(new InitialWsMessage(first.MessageType, first.Payload), cancellationToken).ConfigureAwait(false);
                return new WebSocketReceiveResult(0, WebSocketMessageType.Close, endOfMessage: true, WebSocketCloseStatus.NormalClosure, "LAN room session completed");
            }

            _bufferedFirstPayload = first.Payload;
            _bufferedOffset = 0;
            _bufferedType = first.MessageType;
            return DrainBuffered(buffer);
        }

        public override async ValueTask<ValueWebSocketReceiveResult> ReceiveAsync(Memory<byte> buffer, CancellationToken cancellationToken)
        {
            if (!_firstMessageHandled || _bufferedFirstPayload is not null || _delegatedToLanRoom)
            {
                var temp = new byte[Math.Max(1, buffer.Length)];
                var res = await ReceiveAsync(new ArraySegment<byte>(temp, 0, buffer.Length), cancellationToken).ConfigureAwait(false);
                if (res.Count > 0)
                    temp.AsSpan(0, res.Count).CopyTo(buffer.Span);
                return new ValueWebSocketReceiveResult(res.Count, res.MessageType, res.EndOfMessage);
            }

            return await inner.ReceiveAsync(buffer, cancellationToken).ConfigureAwait(false);
        }

        private WebSocketReceiveResult DrainBuffered(ArraySegment<byte> destination)
        {
            var payload = _bufferedFirstPayload!;
            var remaining = payload.Length - _bufferedOffset;
            var toCopy = Math.Min(remaining, destination.Count);
            if (toCopy > 0)
            {
                Buffer.BlockCopy(payload, _bufferedOffset, destination.Array!, destination.Offset, toCopy);
                _bufferedOffset += toCopy;
            }

            var endOfMessage = _bufferedOffset >= payload.Length;
            var type = _bufferedType;
            if (endOfMessage)
            {
                _bufferedFirstPayload = null;
                _bufferedOffset = 0;
            }

            return new WebSocketReceiveResult(toCopy, type, endOfMessage);
        }

        private async Task<(bool Closed, WebSocketCloseStatus? CloseStatus, string? CloseStatusDescription, WebSocketMessageType MessageType, byte[] Payload)>
            ReadFirstCompleteMessageAsync(CancellationToken ct)
        {
            var chunk = new byte[16 * 1024];
            using var ms = new MemoryStream();
            WebSocketReceiveResult res;
            do
            {
                res = await inner.ReceiveAsync(chunk, ct).ConfigureAwait(false);
                if (res.MessageType == WebSocketMessageType.Close)
                    return (true, res.CloseStatus, res.CloseStatusDescription, WebSocketMessageType.Close, []);

                if (res.Count > 0)
                {
                    if (ms.Length + res.Count > MaxWebSocketMessageBytes)
                    {
                        try
                        {
                            await inner.CloseAsync(WebSocketCloseStatus.MessageTooBig, "Frame exceeds 32 MiB limit", CancellationToken.None)
                                .ConfigureAwait(false);
                        }
                        catch { }
                        return (true, WebSocketCloseStatus.MessageTooBig, "Frame exceeds 32 MiB limit", WebSocketMessageType.Close, []);
                    }
                    ms.Write(chunk, 0, res.Count);
                }
            }
            while (!res.EndOfMessage);

            return (false, null, null, res.MessageType, ms.ToArray());
        }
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
