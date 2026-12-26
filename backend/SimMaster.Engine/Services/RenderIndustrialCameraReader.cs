using System.Diagnostics;
using System.Globalization;
using System.Text.Json;
using System.Text.Json.Nodes;
using SimMaster.Core;
using SimMaster.Core.Platform;

namespace SimMaster.Engine.Services;

/// <summary>
/// Pure protocol/coordinate helpers for native Diligent RT (<c>render.exe</c>) industrial camera RPCs
/// (<c>industrial.configure</c> and <c>industrial.pose</c>) and shared-memory descriptors.
/// </summary>
public static class RenderIndustrialCameraProtocol
{
    public const double DefaultFovDeg = 56.0;

    /// <summary>
    /// Builds an <c>industrial.configure</c> JSON-RPC parameter payload matching
    /// <c>backend/render/ipc/industrial.cpp</c>.
    /// </summary>
    public static JsonObject BuildConfigureJson(
        IndustrialCameraSettings settings,
        bool autoExposure,
        double fovDeg,
        string owner,
        string arenaId)
    {
        int width = Math.Clamp(settings.Width & ~1, 64, 1440);
        int height = Math.Clamp(settings.Height & ~1, 64, 1080);
        int fps = Math.Clamp(settings.Fps, 10, 240);
        double exposureUs = double.IsFinite(settings.ExposureUs) ? Math.Clamp(settings.ExposureUs, 10.0, 1_000_000.0) : 2000.0;
        double gainDb = double.IsFinite(settings.GainDb) ? Math.Clamp(settings.GainDb, 0.0, 48.0) : 0.0;
        double clampedFov = double.IsFinite(fovDeg) ? Math.Clamp(fovDeg, 20.0, 120.0) : DefaultFovDeg;
        var safeOwner = string.IsNullOrWhiteSpace(owner) ? "none" : owner.Trim();
        var safeArena = string.IsNullOrWhiteSpace(arenaId) ? "rmuc2027_7v7" : arenaId.Trim();

        return new JsonObject
        {
            ["enabled"] = true,
            ["width"] = width,
            ["height"] = height,
            ["fps"] = fps,
            ["exposureUs"] = exposureUs,
            ["gainDb"] = gainDb,
            ["autoExposure"] = autoExposure,
            ["fovDeg"] = clampedFov,
            ["owner"] = safeOwner,
            ["arenaId"] = safeArena
        };
    }

    public static JsonObject BuildDisableJson() => new() { ["enabled"] = false };

    /// <summary>
    /// Converts a Web <c>RenderCameraPose</c> (MuJoCo right-handed Z-up) into a native
    /// <c>industrial.pose</c> payload (glTF/render Y-up orthonormal basis matching
    /// <c>backend/render/pipeline/transforms.cpp</c>: <c>right = forward × up</c>, <c>up = right × forward</c>).
    /// </summary>
    public static bool TryBuildPoseJson(
        JsonElement industrialCamera,
        ulong timestampNs,
        out JsonObject poseParams,
        out double fovDeg)
    {
        poseParams = new JsonObject();
        fovDeg = DefaultFovDeg;

        if (industrialCamera.ValueKind != JsonValueKind.Object)
            return false;

        if (!TryReadVec3(industrialCamera, "position", out var posMj) ||
            !TryReadVec3(industrialCamera, "target", out var tgtMj))
        {
            return false;
        }

        if (!TryReadVec3(industrialCamera, "up", out var upMj))
            upMj = (0.0, 0.0, 1.0);

        // MuJoCo right-handed Z-up -> glTF/render Y-up: (x, y, z)_mj -> (x, z, -y)_r
        double ex = posMj.X, ey = posMj.Z, ez = -posMj.Y;
        double tx = tgtMj.X, ty = tgtMj.Z, tz = -tgtMj.Y;
        double uxRaw = upMj.X, uyRaw = upMj.Z, uzRaw = -upMj.Y;

        double fx = tx - ex, fy = ty - ey, fz = tz - ez;
        double fLen = Math.Sqrt(fx * fx + fy * fy + fz * fz);
        if (!double.IsFinite(fLen) || fLen < 1e-7)
            return false;
        fx /= fLen;
        fy /= fLen;
        fz /= fLen;

        double uLen = Math.Sqrt(uxRaw * uxRaw + uyRaw * uyRaw + uzRaw * uzRaw);
        if (!double.IsFinite(uLen) || uLen < 1e-7)
        {
            uxRaw = 0.0;
            uyRaw = 1.0;
            uzRaw = 0.0;
        }
        else
        {
            uxRaw /= uLen;
            uyRaw /= uLen;
            uzRaw /= uLen;
        }

        // right = normalize(forward x up)
        double rx = fy * uzRaw - fz * uyRaw;
        double ry = fz * uxRaw - fx * uzRaw;
        double rz = fx * uyRaw - fy * uxRaw;
        double rLen = Math.Sqrt(rx * rx + ry * ry + rz * rz);
        if (!double.IsFinite(rLen) || rLen < 1e-6)
        {
            // Degenerate look-along-up fallback
            double ax = Math.Abs(fy) < 0.9 ? 0.0 : 1.0;
            double ay = Math.Abs(fy) < 0.9 ? 1.0 : 0.0;
            double az = 0.0;
            rx = fy * az - fz * ay;
            ry = fz * ax - fx * az;
            rz = fx * ay - fy * ax;
            rLen = Math.Sqrt(rx * rx + ry * ry + rz * rz);
            if (!double.IsFinite(rLen) || rLen < 1e-6)
                return false;
        }
        rx /= rLen;
        ry /= rLen;
        rz /= rLen;

        // orthoUp = normalize(right x forward)
        double ux = ry * fz - rz * fy;
        double uy = rz * fx - rx * fz;
        double uz = rx * fy - ry * fx;
        double oLen = Math.Sqrt(ux * ux + uy * uy + uz * uz);
        if (!double.IsFinite(oLen) || oLen < 1e-6)
            return false;
        ux /= oLen;
        uy /= oLen;
        uz /= oLen;

        if (industrialCamera.TryGetProperty("fovDeg", out var fovEl) &&
            fovEl.TryGetDouble(out var fv) &&
            double.IsFinite(fv))
        {
            fovDeg = Math.Clamp(fv, 20.0, 120.0);
        }

        poseParams["timestampNs"] = timestampNs.ToString(CultureInfo.InvariantCulture);
        poseParams["eye"] = new JsonArray(ex, ey, ez);
        poseParams["forward"] = new JsonArray(fx, fy, fz);
        poseParams["right"] = new JsonArray(rx, ry, rz);
        poseParams["up"] = new JsonArray(ux, uy, uz);
        poseParams["fovDeg"] = fovDeg;
        return true;
    }

    /// <summary>
    /// Extracts the local player's native render robot ID (matching <c>BuildRobotsSetStatesJson</c>:
    /// <c>"r3"</c> / <c>"b103"</c>) so <c>render.exe</c> hides the self-robot from its own camera.
    /// </summary>
    public static bool TryExtractLocalRobotOwnerId(JsonElement robotsArray, out string ownerId)
    {
        ownerId = "none";
        if (robotsArray.ValueKind != JsonValueKind.Array)
            return false;

        foreach (var r in robotsArray.EnumerateArray())
        {
            if (r.ValueKind != JsonValueKind.Object) continue;
            if (!r.TryGetProperty("isLocalPlayer", out var lpEl) || lpEl.ValueKind != JsonValueKind.True)
                continue;

            int robotId = r.TryGetProperty("robotId", out var idEl) && idEl.TryGetInt32(out var rid) ? rid : 3;
            var teamStr = r.TryGetProperty("team", out var tEl) && tEl.ValueKind == JsonValueKind.String
                ? tEl.GetString()
                : (robotId >= 100 ? "blue" : "red");
            bool isBlue = string.Equals(teamStr, "blue", StringComparison.OrdinalIgnoreCase);
            ownerId = $"{(isBlue ? "b" : "r")}{robotId}";
            return true;
        }
        return false;
    }

    /// <summary>
    /// Parses the <c>sharedMemory</c> object returned by <c>industrial.configure</c>.
    /// </summary>
    public static bool TryParseSharedMemoryDescriptor(
        JsonElement response,
        out string name,
        out int width,
        out int height,
        out uint slotBytes)
    {
        name = string.Empty;
        width = 0;
        height = 0;
        slotBytes = 0;
        if (response.ValueKind != JsonValueKind.Object)
            return false;

        JsonElement shmObj = response;
        if (response.TryGetProperty("sharedMemory", out var nested) && nested.ValueKind == JsonValueKind.Object)
            shmObj = nested;

        if (!shmObj.TryGetProperty("name", out var nameEl) || nameEl.ValueKind != JsonValueKind.String)
            return false;
        var parsedName = nameEl.GetString();
        if (string.IsNullOrWhiteSpace(parsedName))
            return false;

        if (!shmObj.TryGetProperty("width", out var wEl) || !wEl.TryGetInt32(out width) || width <= 0)
            return false;
        if (!shmObj.TryGetProperty("height", out var hEl) || !hEl.TryGetInt32(out height) || height <= 0)
            return false;
        if (!shmObj.TryGetProperty("slotBytes", out var sbEl) || !sbEl.TryGetUInt32(out slotBytes) || slotBytes == 0)
            return false;

        name = parsedName;
        return true;
    }

    private static bool TryReadVec3(JsonElement parent, string propName, out (double X, double Y, double Z) vec)
    {
        vec = (0.0, 0.0, 0.0);
        if (!parent.TryGetProperty(propName, out var el) || el.ValueKind != JsonValueKind.Object)
            return false;
        if (!el.TryGetProperty("x", out var xe) || !xe.TryGetDouble(out var xv) || !double.IsFinite(xv)) return false;
        if (!el.TryGetProperty("y", out var ye) || !ye.TryGetDouble(out var yv) || !double.IsFinite(yv)) return false;
        if (!el.TryGetProperty("z", out var ze) || !ze.TryGetDouble(out var zv) || !double.IsFinite(zv)) return false;
        vec = (xv, yv, zv);
        return true;
    }
}

/// <summary>
/// Zero-copy native shared-memory reader for Diligent RT (<c>render.exe</c>) industrial camera
/// surfaces (<c>simmaster_cam_*</c>). Reads BGRA8 frames directly via <see cref="SharedFramebufferReader"/>
/// (Windows named file mapping / Linux <c>/dev/shm</c>) on a dedicated high-resolution background
/// thread and publishes straight into <see cref="IndustrialCameraBridge"/> / <see cref="SimMaster.Sensors.CameraStream"/>
/// with zero browser round-trip and zero JPEG encode/decode overhead.
/// </summary>
public sealed class RenderIndustrialCameraReader : IDisposable
{
    private readonly IndustrialCameraBridge _bridge;
    private readonly Action<string, string>? _logInfo;
    private readonly Action<string, string>? _logWarn;
    private readonly object _gate = new();

    private SharedFramebufferReader? _reader;
    private byte[]? _frameBuffer;
    private string _shmName = string.Empty;
    private int _width;
    private int _height;
    private uint _slotBytes;
    private int _targetFps = 60;
    private long _lastMonotonicTimestampNs;
    private CancellationTokenSource? _pumpCts;
    private Thread? _pumpThread;
    private long _publishedFrames;
    private bool _disposed;

    public RenderIndustrialCameraReader(
        IndustrialCameraBridge bridge,
        Action<string, string>? logInfo = null,
        Action<string, string>? logWarn = null)
    {
        _bridge = bridge ?? throw new ArgumentNullException(nameof(bridge));
        _logInfo = logInfo;
        _logWarn = logWarn;
    }

    public bool IsAttached
    {
        get { lock (_gate) return _reader is { IsOpen: true } && !_disposed; }
    }

    public string AttachedShmName
    {
        get { lock (_gate) return _shmName; }
    }

    public long PublishedFrames => Interlocked.Read(ref _publishedFrames);

    /// <summary>
    /// Generates a strictly monotonic nanosecond timestamp suitable for <c>industrial.pose</c>.
    /// </summary>
    public ulong NextPoseTimestampNs()
    {
        long nowNs = (long)(Stopwatch.GetTimestamp() * (1_000_000_000.0 / Stopwatch.Frequency));
        while (true)
        {
            long prev = Volatile.Read(ref _lastMonotonicTimestampNs);
            long next = nowNs > prev ? nowNs : prev + 1;
            if (Interlocked.CompareExchange(ref _lastMonotonicTimestampNs, next, prev) == prev)
                return (ulong)next;
        }
    }

    /// <summary>
    /// Attaches to a <c>simmaster_cam_*</c> shared memory framebuffer.
    /// If already attached to the same surface descriptor, updates the polling target FPS in place.
    /// Set <paramref name="startBackgroundPump"/> to <c>false</c> for deterministic <see cref="PollOnce"/> testing.
    /// </summary>
    public bool Attach(
        string shmName,
        int width,
        int height,
        uint slotBytes,
        int targetFps,
        bool startBackgroundPump = true)
    {
        if (string.IsNullOrWhiteSpace(shmName) || width <= 0 || height <= 0 || slotBytes == 0)
            return false;

        int clampedFps = Math.Clamp(targetFps, 10, 240);
        CancellationTokenSource? oldCts = null;
        Thread? oldThread = null;
        SharedFramebufferReader? oldReader = null;

        lock (_gate)
        {
            if (_disposed) return false;
            if (_reader is { IsOpen: true }
                && string.Equals(_shmName, shmName, StringComparison.Ordinal)
                && _width == width
                && _height == height
                && _slotBytes == slotBytes)
            {
                _targetFps = clampedFps;
                return true;
            }

            oldCts = _pumpCts;
            oldThread = _pumpThread;
            oldReader = _reader;
            _pumpCts = null;
            _pumpThread = null;
            _reader = null;
            _shmName = string.Empty;
            _width = 0;
            _height = 0;
            _slotBytes = 0;
        }

        StopOldPump(oldCts, oldThread, oldReader);

        var nextReader = new SharedFramebufferReader();
        if (!nextReader.TryOpen(shmName, width, height, slotBytes))
        {
            _logWarn?.Invoke("RENDER", $"Failed to open industrial camera SHM '{shmName}' ({width}x{height}): {nextReader.OpenError}");
            nextReader.Dispose();
            return false;
        }

        int requiredBytes = checked(width * height * 4);
        lock (_gate)
        {
            if (_disposed)
            {
                nextReader.Dispose();
                return false;
            }

            _reader = nextReader;
            _shmName = shmName;
            _width = width;
            _height = height;
            _slotBytes = slotBytes;
            _targetFps = clampedFps;
            if (_frameBuffer is null || _frameBuffer.Length < requiredBytes)
                _frameBuffer = GC.AllocateUninitializedArray<byte>(requiredBytes);

            if (startBackgroundPump)
            {
                var cts = new CancellationTokenSource();
                _pumpCts = cts;
                var thread = new Thread(() => PumpLoop(cts.Token))
                {
                    IsBackground = true,
                    Name = "RenderIndustrialCamShm",
                    Priority = ThreadPriority.AboveNormal
                };
                _pumpThread = thread;
                thread.Start();
            }
        }

        _logInfo?.Invoke("RENDER", $"Attached zero-copy industrial camera SHM '{shmName}' ({width}x{height} @ {clampedFps} FPS)");
        return true;
    }

    public void Detach()
    {
        CancellationTokenSource? oldCts;
        Thread? oldThread;
        SharedFramebufferReader? oldReader;

        lock (_gate)
        {
            oldCts = _pumpCts;
            oldThread = _pumpThread;
            oldReader = _reader;
            _pumpCts = null;
            _pumpThread = null;
            _reader = null;
            _shmName = string.Empty;
            _width = 0;
            _height = 0;
            _slotBytes = 0;
        }

        StopOldPump(oldCts, oldThread, oldReader);
    }

    /// <summary>
    /// Reads at most one newly published BGRA8 frame from shared memory and feeds it straight
    /// into <see cref="IndustrialCameraBridge.IngestNativeBgraFrame"/>.
    /// </summary>
    public bool PollOnce()
    {
        SharedFramebufferReader? reader;
        byte[]? buf;
        int w;
        int h;

        lock (_gate)
        {
            if (_disposed || _reader is not { IsOpen: true } || _frameBuffer is null)
                return false;
            reader = _reader;
            buf = _frameBuffer;
            w = _width;
            h = _height;
        }

        if (!reader.TryReadLatestFrame(buf, out var frameSeq, out var timestampNs))
            return false;

        if (timestampNs <= 0)
            timestampNs = (long)NextPoseTimestampNs();

        if (_bridge.IngestNativeBgraFrame(w, h, timestampNs, frameSeq, buf))
        {
            Interlocked.Increment(ref _publishedFrames);
            return true;
        }
        return false;
    }

    private void PumpLoop(CancellationToken ct)
    {
        using var waiter = PlatformServices.Current.CreateHighResWaiter();
        int idlePolls = 0;

        while (!ct.IsCancellationRequested)
        {
            try
            {
                if (PollOnce())
                {
                    idlePolls = 0;
                    continue;
                }
            }
            catch (ObjectDisposedException)
            {
                return;
            }
            catch (Exception ex)
            {
                _logWarn?.Invoke("RENDER", $"Industrial camera SHM poll error: {ex.Message}");
                if (ct.WaitHandle.WaitOne(10))
                    return;
                continue;
            }

            int fps;
            lock (_gate) fps = _targetFps;
            idlePolls++;
            // Sub-millisecond wait when frames are flowing; relax to 4ms when idle to stay near 0% CPU.
            double waitMs = idlePolls < 4
                ? Math.Clamp(1000.0 / Math.Max(60, fps * 2.5), 0.75, 2.5)
                : 4.0;
            waiter.WaitMilliseconds(waitMs);
        }
    }

    private static void StopOldPump(CancellationTokenSource? cts, Thread? thread, SharedFramebufferReader? reader)
    {
        if (cts is not null)
        {
            try { cts.Cancel(); } catch (ObjectDisposedException) { }
        }
        if (thread is not null && thread.IsAlive && thread != Thread.CurrentThread)
        {
            try { thread.Join(millisecondsTimeout: 1000); } catch { }
        }
        try { reader?.Dispose(); } catch { }
        try { cts?.Dispose(); } catch { }
    }

    public void Dispose()
    {
        lock (_gate)
        {
            if (_disposed) return;
            _disposed = true;
        }
        Detach();
        lock (_gate)
        {
            _frameBuffer = null;
        }
    }
}
