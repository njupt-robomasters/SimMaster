using System.Collections.Concurrent;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;

namespace SimMaster.Engine.Services;

/// <summary>
/// Manages the optional native SimRender C++17 child process using the 4-byte LE length-prefixed
/// JSON-RPC 2.0 protocol (SimRenderProtocol.cs) and publishes its shared memory surface metadata.
/// </summary>
public sealed class SimRenderProcessManager : IAsyncDisposable
{
    private readonly UserDataPaths _paths;
    private readonly AssetSlotPaths _assets;
    private readonly RollingLogger _logger;
    private readonly RollingLogBuffer _simRenderLogs;
    private readonly string? _executablePath;
    private readonly bool _loopbackOnly;
    private readonly SemaphoreSlim _lifecycleGate = new(1, 1);
    private readonly SemaphoreSlim _writeGate = new(1, 1);
    private readonly ConcurrentDictionary<long, TaskCompletionSource<JsonElement>> _pending = new();
    private readonly object _stateGate = new();

    private CancellationTokenSource? _sessionCts;
    private TcpListener? _listener;
    private TcpClient? _client;
    private NetworkStream? _stream;
    private Process? _process;
    private Task? _readLoopTask;
    private long _nextRpcId;

    private bool _running;
    private string _shmName = string.Empty;
    private int _width = 1280;
    private int _height = 720;
    private string _backendName = OperatingSystem.IsWindows() ? "SimRender · D3D12" : "SimRender · Vulkan";
    private string _activeGpu = string.Empty;
    private int _activeAdapterIndex;
    private List<GpuAdapterDetail> _adapterDetails = [];

    public event Action<SimRenderStatusDto>? StatusChanged;

    public SimRenderProcessManager(
        UserDataPaths paths,
        AssetSlotPaths assets,
        RollingLogger logger,
        RollingLogBuffer simRenderLogs,
        string? explicitExecutablePath = null,
        bool loopbackOnly = false)
    {
        _paths = paths;
        _assets = assets;
        _logger = logger;
        _simRenderLogs = simRenderLogs;
        _loopbackOnly = loopbackOnly;
        _executablePath = !string.IsNullOrWhiteSpace(explicitExecutablePath) && File.Exists(explicitExecutablePath)
            ? Path.GetFullPath(explicitExecutablePath)
            : paths.SimRenderExecutablePath;
    }

    public bool IsAvailable => !string.IsNullOrWhiteSpace(_executablePath) && File.Exists(_executablePath);

    public IReadOnlyList<GpuAdapterDetail> AdapterDetails
    {
        get { lock (_stateGate) return _adapterDetails.ToArray(); }
    }

    public int ActiveAdapterIndex
    {
        get { lock (_stateGate) return _activeAdapterIndex; }
    }

    public SimRenderStatusDto GetStatus()
    {
        lock (_stateGate)
        {
            return new SimRenderStatusDto(
                Available: IsAvailable,
                Running: _running && _process is { HasExited: false },
                ShmName: _shmName,
                Width: _width,
                Height: _height,
                BackendName: _backendName,
                ActiveGpu: _activeGpu);
        }
    }

    public async Task<SimRenderStatusDto> ConfigureAsync(
        EngineSimRenderConfigurePayload request,
        string arenaId,
        CancellationToken ct = default)
    {
        await _lifecycleGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            int width = Math.Clamp(request.Width <= 0 ? 1280 : request.Width, 64, 7680);
            int height = Math.Clamp(request.Height <= 0 ? 720 : request.Height, 64, 4320);

            if (!request.Enabled)
            {
                await StopUnlockedAsync().ConfigureAwait(false);
                var stopped = GetStatus();
                StatusChanged?.Invoke(stopped);
                return stopped;
            }

            if (!IsAvailable)
            {
                _logger.Warn("SIMRENDER", "SimRender executable not found; native SimRender hot-switch unavailable.");
                _simRenderLogs.AppendFormatted("WARN", "SimRender", "SimRender executable not found.");
                var unavailable = GetStatus();
                StatusChanged?.Invoke(unavailable);
                return unavailable;
            }

            if (_running && _process is { HasExited: false } && _stream is not null)
            {
                await SendResizeAndQualityUnlockedAsync(width, height, request.Quality, ct).ConfigureAwait(false);
                var updated = GetStatus();
                StatusChanged?.Invoke(updated);
                return updated;
            }

            await StopUnlockedAsync().ConfigureAwait(false);
            await StartAndHandshakeUnlockedAsync(width, height, arenaId, request.AdapterId, request.Quality, ct).ConfigureAwait(false);
            var started = GetStatus();
            StatusChanged?.Invoke(started);
            return started;
        }
        catch (Exception ex)
        {
            _logger.Error("SIMRENDER", $"Failed to configure SimRender: {ex.Message}", ex);
            _simRenderLogs.AppendFormatted("ERROR", "SimRender", ex.Message);
            await StopUnlockedAsync().ConfigureAwait(false);
            var failed = GetStatus();
            StatusChanged?.Invoke(failed);
            return failed;
        }
        finally
        {
            _lifecycleGate.Release();
        }
    }

    private async Task StartAndHandshakeUnlockedAsync(
        int width,
        int height,
        string arenaId,
        string? adapterId,
        RenderQualityConfigDto? quality,
        CancellationToken ct)
    {
        _sessionCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        var sessionToken = Convert.ToHexString(RandomNumberGenerator.GetBytes(16));

        _listener = new TcpListener(IPAddress.Loopback, 0);
        _listener.Start(1);
        var port = ((IPEndPoint)_listener.LocalEndpoint).Port;

        var workingDir = !string.IsNullOrWhiteSpace(_assets.AssetsRootDir)
            && Directory.GetParent(_assets.AssetsRootDir) is { Exists: true } assetsParent
            ? assetsParent.FullName
            : _paths.AppRootDir;

        var psi = new ProcessStartInfo
        {
            FileName = _executablePath!,
            WorkingDirectory = workingDir,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardError = true,
            RedirectStandardOutput = false
        };

        if (_loopbackOnly) psi.ArgumentList.Add("--loopback-only");
        psi.ArgumentList.Add("--host-port");
        psi.ArgumentList.Add(port.ToString());
        psi.ArgumentList.Add("--session-token");
        psi.ArgumentList.Add(sessionToken);
        psi.ArgumentList.Add("--config-dir");
        psi.ArgumentList.Add(_paths.ConfigDir);
        psi.ArgumentList.Add("--log-dir");
        psi.ArgumentList.Add(_paths.LogsDir);
        if (!string.IsNullOrWhiteSpace(_paths.CacheDir))
        {
            psi.ArgumentList.Add("--cache-dir");
            psi.ArgumentList.Add(_paths.CacheDir);
        }
        psi.ArgumentList.Add("--size");
        psi.ArgumentList.Add($"{width}x{height}");
        psi.ArgumentList.Add("--arena");
        psi.ArgumentList.Add(arenaId);

        if (ArenaMapMetadata.TryParseArenaId(arenaId, out var mapId))
        {
            var fieldGlb = _assets.GetArenaFieldGlbPath(mapId);
            if (!string.IsNullOrWhiteSpace(fieldGlb) && File.Exists(fieldGlb))
            {
                psi.ArgumentList.Add("--asset");
                psi.ArgumentList.Add(fieldGlb);
            }
        }

        _logger.Info("SIMRENDER", $"Launching SimRender: {psi.FileName} --host-port {port} --size {width}x{height} --arena {arenaId}");
        var proc = ChildProcessGuard.Start(psi);
        proc.EnableRaisingEvents = true;
        proc.Exited += (_, _) =>
        {
            lock (_stateGate)
            {
                _running = false;
                _shmName = string.Empty;
            }
            _simRenderLogs.AppendFormatted("WARN", "SimRender", "SimRender process exited.");
            StatusChanged?.Invoke(GetStatus());
        };
        _process = proc;

        _ = Task.Run(() => PumpStderrAsync(proc), CancellationToken.None);

        using var acceptCts = CancellationTokenSource.CreateLinkedTokenSource(_sessionCts.Token);
        acceptCts.CancelAfter(TimeSpan.FromSeconds(15));
        _client = await _listener.AcceptTcpClientAsync(acceptCts.Token).ConfigureAwait(false);
        _client.NoDelay = true;
        _stream = _client.GetStream();
        _listener.Stop();
        _listener = null;

        var stream = _stream;
        var loopToken = _sessionCts.Token;
        _readLoopTask = Task.Run(() => ReadLoopAsync(stream, loopToken), CancellationToken.None);

        var renderSettings = BuildRenderSettings(adapterId, quality);
        var helloParams = new JsonObject
        {
            ["protocolVersion"] = JsonRpcFraming.ProtocolVersion,
            ["sessionToken"] = sessionToken,
            ["width"] = width,
            ["height"] = height,
            ["arenaId"] = arenaId,
            ["renderSettings"] = renderSettings.ToRpcJson(renderSettings.FovDeg, renderSettings.TargetFps)
        };

        var res = await SendRequestUnlockedAsync("session.hello", helloParams, TimeSpan.FromSeconds(20), ct).ConfigureAwait(false);

        lock (_stateGate)
        {
            _width = width;
            _height = height;
            _running = true;

            if (res.TryGetProperty("renderer", out var rn) && rn.ValueKind == JsonValueKind.String)
                _activeGpu = rn.GetString() ?? _activeGpu;
            if (res.TryGetProperty("backend", out var bn) && bn.ValueKind == JsonValueKind.String)
            {
                var raw = bn.GetString() ?? "Diligent";
                _backendName = raw.StartsWith("SimRender", StringComparison.OrdinalIgnoreCase)
                    ? raw
                    : $"SimRender · {raw}";
            }
            if (res.TryGetProperty("activeAdapterIndex", out var ai) && ai.TryGetInt32(out var aIdx))
                _activeAdapterIndex = aIdx;

            _adapterDetails = ParseAdapterDetails(res);

            if (res.TryGetProperty("sharedMemory", out var shmObj) && shmObj.ValueKind == JsonValueKind.Object)
            {
                ApplyShmMetadataUnlocked(shmObj);
            }
        }

        _logger.Info("SIMRENDER", $"SimRender ready: {_backendName} | GPU={_activeGpu} | SHM={_shmName} ({_width}x{_height})");
    }

    private async Task SendResizeAndQualityUnlockedAsync(
        int width,
        int height,
        RenderQualityConfigDto? quality,
        CancellationToken ct)
    {
        var resizeParams = new JsonObject
        {
            ["width"] = width,
            ["height"] = height
        };
        var resizeResp = await SendRequestUnlockedAsync("viewport.resize", resizeParams, TimeSpan.FromSeconds(10), ct).ConfigureAwait(false);

        lock (_stateGate)
        {
            _width = width;
            _height = height;
            if (resizeResp.ValueKind == JsonValueKind.Object && resizeResp.TryGetProperty("sharedMemory", out var shmObj))
            {
                ApplyShmMetadataUnlocked(shmObj);
            }
        }

        if (quality is not null)
        {
            var settings = BuildRenderSettings(quality.SelectedAdapterId, quality);
            var applyParams = settings.ToRpcJson(settings.FovDeg, settings.TargetFps);
            await SendRequestUnlockedAsync("render.applySettings", applyParams, TimeSpan.FromSeconds(10), ct).ConfigureAwait(false);
        }
    }

    private async Task<JsonElement> SendRequestUnlockedAsync(string method, JsonObject parameters, TimeSpan timeout, CancellationToken ct)
    {
        if (_stream is null)
            throw new InvalidOperationException("SimRender RPC stream is not connected.");

        var id = Interlocked.Increment(ref _nextRpcId);
        var tcs = new TaskCompletionSource<JsonElement>(TaskCreationOptions.RunContinuationsAsynchronously);
        _pending[id] = tcs;

        var payload = new JsonObject
        {
            ["jsonrpc"] = "2.0",
            ["id"] = id,
            ["method"] = method,
            ["params"] = parameters
        };

        await _writeGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            await JsonRpcFraming.WriteMessageAsync(_stream, payload.ToJsonString(), ct).ConfigureAwait(false);
        }
        finally
        {
            _writeGate.Release();
        }

        using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeoutCts.CancelAfter(timeout);
        using var reg = timeoutCts.Token.Register(() => tcs.TrySetCanceled(timeoutCts.Token));
        try
        {
            return await tcs.Task.ConfigureAwait(false);
        }
        finally
        {
            _pending.TryRemove(id, out _);
        }
    }

    private async Task ReadLoopAsync(NetworkStream stream, CancellationToken ct)
    {
        try
        {
            while (!ct.IsCancellationRequested)
            {
                using var doc = await JsonRpcFraming.ReadMessageAsync(stream, ct).ConfigureAwait(false);
                if (doc is null) break;

                var root = doc.RootElement;
                if (root.TryGetProperty("id", out var idProp) && idProp.TryGetInt64(out var id))
                {
                    if (_pending.TryRemove(id, out var tcs))
                    {
                        if (root.TryGetProperty("error", out var errProp))
                        {
                            var msg = errProp.TryGetProperty("message", out var mp) ? mp.GetString() : errProp.GetRawText();
                            tcs.TrySetException(new InvalidOperationException($"SimRender RPC error: {msg}"));
                        }
                        else if (root.TryGetProperty("result", out var resProp))
                        {
                            tcs.TrySetResult(resProp.Clone());
                        }
                        else
                        {
                            tcs.TrySetResult(default);
                        }
                    }
                    continue;
                }

                if (root.TryGetProperty("method", out var methodProp) && methodProp.ValueKind == JsonValueKind.String)
                {
                    var method = methodProp.GetString();
                    if (string.Equals(method, "surface.ready", StringComparison.Ordinal)
                        && root.TryGetProperty("params", out var prm)
                        && prm.ValueKind == JsonValueKind.Object)
                    {
                        lock (_stateGate)
                        {
                            ApplyShmMetadataUnlocked(prm);
                        }
                        StatusChanged?.Invoke(GetStatus());
                    }
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            _simRenderLogs.AppendFormatted("WARN", "SimRender", $"RPC read loop ended: {ex.Message}");
        }
        finally
        {
            foreach (var kv in _pending)
                kv.Value.TrySetCanceled();
            _pending.Clear();
        }
    }

    private void ApplyShmMetadataUnlocked(JsonElement obj)
    {
        if (obj.TryGetProperty("name", out var nameProp) && nameProp.ValueKind == JsonValueKind.String)
            _shmName = nameProp.GetString() ?? _shmName;
        if (obj.TryGetProperty("width", out var wProp) && wProp.TryGetInt32(out var w) && w > 0)
            _width = w;
        if (obj.TryGetProperty("height", out var hProp) && hProp.TryGetInt32(out var h) && h > 0)
            _height = h;
    }

    private static List<GpuAdapterDetail> ParseAdapterDetails(JsonElement res)
    {
        var list = new List<GpuAdapterDetail>();
        if (!res.TryGetProperty("adapterDetails", out var arr) || arr.ValueKind != JsonValueKind.Array)
            return list;

        int i = 0;
        foreach (var item in arr.EnumerateArray())
        {
            if (item.ValueKind != JsonValueKind.Object) continue;
            var idx = item.TryGetProperty("index", out var ip) && ip.TryGetInt32(out var iv) ? iv : i;
            var name = item.TryGetProperty("name", out var np) && np.ValueKind == JsonValueKind.String ? (np.GetString() ?? "") : "";
            var type = item.TryGetProperty("type", out var tp) && tp.ValueKind == JsonValueKind.String ? (tp.GetString() ?? "other") : "other";
            var vram = item.TryGetProperty("vramMb", out var vp) && vp.TryGetInt64(out var vv) ? vv : 0L;
            var hwRt = item.TryGetProperty("hwRtCapable", out var rp) && rp.ValueKind == JsonValueKind.True;
            if (!string.IsNullOrWhiteSpace(name))
                list.Add(new GpuAdapterDetail(idx, name, type, vram, hwRt));
            i++;
        }
        return list;
    }

    private static RenderSettings BuildRenderSettings(string? adapterId, RenderQualityConfigDto? quality)
    {
        var settings = new RenderSettings();
        if (!string.IsNullOrWhiteSpace(adapterId) && adapterId.StartsWith("adapter-", StringComparison.OrdinalIgnoreCase)
            && int.TryParse(adapterId["adapter-".Length..], out var devIdx) && devIdx >= 0)
        {
            settings.Device = devIdx;
        }
        if (quality is not null)
        {
            var mappedPreset = quality.Preset.ToLowerInvariant() switch
            {
                "low" => "basic",
                "medium" => "medium",
                "high" or "ultra" => "high",
                _ => "medium"
            };
            settings.ApplyQualityPreset(mappedPreset);
            settings.ShadowQuality = quality.Shadows ? (mappedPreset == "high" ? "fine" : "standard") : "off";
            settings.Msaa = quality.Msaa ? "2" : "off";
            settings.Bloom = quality.Bloom;
            settings.RayTracing = quality.RayTracing ? "balanced" : "off";
            settings.TargetFps = RenderSettings.NormalizeOfficialTargetFps(quality.MaxFps);
        }
        settings.Normalize();
        return settings;
    }

    private async Task PumpStderrAsync(Process proc)
    {
        try
        {
            while (await proc.StandardError.ReadLineAsync().ConfigureAwait(false) is { } line)
            {
                if (!string.IsNullOrWhiteSpace(line))
                    _simRenderLogs.Append(line);
            }
        }
        catch { }
    }

    private async Task StopUnlockedAsync()
    {
        try { _sessionCts?.Cancel(); } catch { }
        try { _listener?.Stop(); } catch { }
        _listener = null;

        try { _stream?.Dispose(); } catch { }
        _stream = null;
        try { _client?.Dispose(); } catch { }
        _client = null;

        if (_process is { } proc)
        {
            try
            {
                if (!proc.HasExited)
                {
                    try { proc.StandardInput.Close(); } catch { }
                    if (!proc.WaitForExit(1500))
                        proc.Kill(entireProcessTree: true);
                }
            }
            catch { }
            finally
            {
                proc.Dispose();
                _process = null;
            }
        }

        if (_readLoopTask is not null)
        {
            try { await _readLoopTask.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); } catch { }
            _readLoopTask = null;
        }

        _sessionCts?.Dispose();
        _sessionCts = null;

        lock (_stateGate)
        {
            _running = false;
            _shmName = string.Empty;
        }
    }

    public async ValueTask DisposeAsync()
    {
        await _lifecycleGate.WaitAsync().ConfigureAwait(false);
        try
        {
            await StopUnlockedAsync().ConfigureAwait(false);
        }
        finally
        {
            _lifecycleGate.Release();
            _lifecycleGate.Dispose();
            _writeGate.Dispose();
        }
    }
}
