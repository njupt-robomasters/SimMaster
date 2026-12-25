using System.Buffers.Binary;
using System.Net;
using System.Net.Sockets;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;
using SimMaster.Sensors;

namespace SimMaster.Engine.Services;

/// <summary>
/// Coordinates headless algorithm peripheral bridges: USB/IP industrial camera + CDC serial,
/// decoupled MID-360 point-cloud feed (SMLD binary WS -> Livox UDP), and WSL distro probing.
/// </summary>
public sealed class SensorsBridgeCoordinator : IAsyncDisposable
{
    private readonly EngineCliOptions _options;
    private readonly AssetSlotPaths _assets;
    private readonly Action<string, string> _logInfo;
    private readonly Action<string, string> _logWarn;
    private readonly ControlLeaseManager? _lease;
    private readonly object _stateGate = new();
    private readonly SemaphoreSlim _sensorGate = new(1, 1);
    private volatile bool _disposed;
    private int _disposeStarted;

    private readonly SensorSettings _sensorSettings = new();
    private readonly CameraStream _cameraStream;
    private readonly IndustrialCameraBridge _cameraBridge;

    private UsbIpServer? _usbIpServer;
    private Mid360Feed? _mid360Feed;
    private Mid360Bridge? _mid360Bridge;
    private string _mid360ActiveTargetHost = string.Empty;
    private int _mid360ActiveTargetPort;
    private bool _sensorsEnabled;
    private string _cameraMode = "uvc-mjpeg";
    private string _cameraSource = "threejs-stream";
    private bool _cdcSerialEnabled;
    private bool _mid360UdpEnabled;
    private string _mid360TargetHost = "127.0.0.1";
    private int _mid360TargetPort = 56301;
    private string _selectedWslDistro = string.Empty;
    private IReadOnlyList<string> _availableWslDistros = [];
    private string? _sensorsLastError;

    public IndustrialCameraBridge CameraBridge => _cameraBridge;
    public CameraStream CameraStream => _cameraStream;
    public Mid360Feed? Mid360Feed { get { lock (_stateGate) return _mid360Feed; } }
    public Mid360Bridge? Mid360Bridge { get { lock (_stateGate) return _mid360Bridge; } }

    public SensorsBridgeCoordinator(
        EngineCliOptions options,
        AssetSlotPaths assets,
        Action<string, string> logInfo,
        Action<string, string> logWarn,
        ControlLeaseManager? lease = null)
    {
        _options = options;
        _assets = assets;
        _logInfo = logInfo;
        _logWarn = logWarn;
        _lease = lease;
        _sensorSettings.Normalize();
        _cameraStream = new CameraStream { Settings = _sensorSettings.ToCameraSettings() };
        _cameraBridge = new IndustrialCameraBridge(_cameraStream);
    }

    public static string ClassifyBinaryFrameRequestType(ReadOnlySpan<byte> span)
    {
        if (span.Length >= 4)
        {
            var magic = BinaryPrimitives.ReadUInt32LittleEndian(span[..4]);
            if (magic == EngineProtocolConstants.SmldMagic) return "binary.smld";
            if (magic == EngineProtocolConstants.SmicMagic) return "binary.smic";
        }
        return "binary.frame";
    }

    public SensorsBridgeStatusDto GetStatus()
    {
        var camStats = _cameraBridge.GetStats();
        var streamSettings = _cameraStream.Settings;
        Mid360Bridge? mid360Bridge;
        lock (_stateGate) mid360Bridge = _mid360Bridge;
        long measuredMid360PtsPerSec = mid360Bridge is not null
            ? (long)Math.Round(mid360Bridge.MeasuredPointsPerSec)
            : 0;

        lock (_stateGate)
        {
            var effectiveFps = camStats.MeasuredFps > 0
                ? camStats.MeasuredFps
                : (_cameraStream.MeasuredFps > 0 ? _cameraStream.MeasuredFps : streamSettings.Fps);
            var effectiveWidth = camStats.LastWidth > 0 ? camStats.LastWidth : streamSettings.Width;
            var effectiveHeight = camStats.LastHeight > 0 ? camStats.LastHeight : streamSettings.Height;

            var usbIp = _usbIpServer;
            return new SensorsBridgeStatusDto(
                Enabled: _sensorsEnabled,
                UsbipPort: usbIp?.Port ?? 0,
                UsbipListening: usbIp is not null,
                CameraMode: _cameraMode,
                CameraWidth: effectiveWidth,
                CameraHeight: effectiveHeight,
                CameraFps: Math.Round(effectiveFps, 2),
                CameraSource: _cameraSource,
                CameraBandwidthMbps: camStats.BandwidthMbps,
                CdcSerialAttached: usbIp?.SerialAttached == true || _cdcSerialEnabled,
                Mid360UdpEnabled: _mid360UdpEnabled && _mid360Bridge is not null,
                Mid360TargetHost: _mid360TargetHost,
                Mid360TargetPort: _mid360TargetPort,
                Mid360PointsPerSec: measuredMid360PtsPerSec,
                SelectedWslDistro: _selectedWslDistro,
                AvailableWslDistros: _availableWslDistros,
                LastError: _sensorsLastError);
        }
    }

    public async Task HandleBinaryFrameAsync(
        string clientId,
        ReadOnlyMemory<byte> payload,
        IClientMessenger? messenger,
        CancellationToken ct = default)
    {
        if (_disposed) return;

        if (_lease is not null && !_lease.IsActiveController(clientId))
        {
            if (messenger is not null)
            {
                var lease = _lease.GetStateForClient(clientId);
                await messenger.SendToClientAsync(
                    clientId,
                    "control.rejected",
                    new ControlRejectedPayload(
                        RequestType: ClassifyBinaryFrameRequestType(payload.Span),
                        Reason: "Client is in read-only follower mode. Send control.takeover to acquire control.",
                        ActiveControllerClientId: lease.ActiveControllerClientId,
                        LeaseEpoch: lease.LeaseEpoch),
                    ct: ct).ConfigureAwait(false);
            }
            return;
        }

        if (TryHandleMid360BinaryFrame(payload.Span, out var isSmldMagic, out var smldErr))
            return;

        if (isSmldMagic)
        {
            if (!_disposed && messenger is not null && !string.IsNullOrWhiteSpace(smldErr))
            {
                await messenger.SendToClientAsync(
                    clientId,
                    "engine.error",
                    new EngineErrorPayload("SMLD_FRAME_ERROR", smldErr, "binary.smld"),
                    ct: ct).ConfigureAwait(false);
            }
            return;
        }

        if (!_cameraBridge.IngestFrame(payload.Span, out _, out var err)
            && !_disposed
            && messenger is not null
            && !string.IsNullOrWhiteSpace(err))
        {
            await messenger.SendToClientAsync(
                clientId,
                "engine.error",
                new EngineErrorPayload("SMIC_FRAME_ERROR", err, "binary.smic"),
                ct: ct).ConfigureAwait(false);
        }
    }

    private bool TryHandleMid360BinaryFrame(ReadOnlySpan<byte> span, out bool isSmldMagic, out string? error)
    {
        error = null;
        isSmldMagic = span.Length >= 4 && BinaryPrimitives.ReadUInt32LittleEndian(span[..4]) == EngineProtocolConstants.SmldMagic;
        if (!isSmldMagic) return false;
        if (_disposed) return true;

        Mid360Feed? feed;
        lock (_stateGate)
        {
            if (_disposed) return true;
            feed = _mid360Feed;
        }
        if (feed is null) return true;
        try
        {
            return feed.TryPublishBinaryFrame(span, out _, out error);
        }
        catch (ObjectDisposedException)
        {
            return true;
        }
    }

    public async Task HandleConfigureAsync(
        string clientId,
        SensorsConfigurePayload? req,
        string activeProfileId,
        string? reqId,
        IClientMessenger? messenger,
        CancellationToken ct = default)
    {
        if (req is null || _disposed) return;

        var acquired = false;
        try
        {
            await _sensorGate.WaitAsync(ct).ConfigureAwait(false);
            acquired = true;
        }
        catch (ObjectDisposedException)
        {
            return;
        }

        try
        {
            if (_disposed) return;

            bool enabled;
            string cameraMode;
            int width;
            int height;
            int fps;
            int requestedUsbipPort;
            bool mid360Enabled;
            string mid360TargetHost;
            int mid360TargetPort;

            lock (_stateGate)
            {
                if (req.Enabled.HasValue) _sensorsEnabled = req.Enabled.Value;
                if (!string.IsNullOrWhiteSpace(req.CameraMode))
                {
                    _cameraMode = string.Equals(req.CameraMode, "hikvision-u3v", StringComparison.OrdinalIgnoreCase)
                        ? "hikvision-u3v"
                        : "uvc-mjpeg";
                }
                if (req.CameraWidth is >= 64 and <= 1440) _sensorSettings.CameraWidth = req.CameraWidth.Value & ~1;
                if (req.CameraHeight is >= 64 and <= 1080) _sensorSettings.CameraHeight = req.CameraHeight.Value & ~1;
                if (req.CameraFps is >= 10 and <= 240) _sensorSettings.CameraFps = req.CameraFps.Value;
                if (!string.IsNullOrWhiteSpace(req.CameraSource))
                {
                    _cameraSource = string.Equals(req.CameraSource, "simrender-shm", StringComparison.OrdinalIgnoreCase)
                        ? "simrender-shm"
                        : "threejs-stream";
                }
                if (req.SelectedWslDistro is not null)
                {
                    _selectedWslDistro = req.SelectedWslDistro.Trim();
                    _sensorSettings.WslDistro = _selectedWslDistro;
                }
                if (req.Mid360UdpEnabled.HasValue)
                    _mid360UdpEnabled = req.Mid360UdpEnabled.Value;
                if (!string.IsNullOrWhiteSpace(req.Mid360TargetHost) && SensorSettings.TryNormalizeIpv4(req.Mid360TargetHost, out var normIp))
                {
                    _mid360TargetHost = normIp;
                    _sensorSettings.LidarTarget = normIp;
                }
                if (req.Mid360TargetPort is > 0 and <= 65535) _mid360TargetPort = req.Mid360TargetPort.Value;
                if (req.CdcSerialEnabled.HasValue) _cdcSerialEnabled = req.CdcSerialEnabled.Value;

                _sensorSettings.CameraProtocol = _cameraMode == "hikvision-u3v" ? "Usb3Vision" : "Uvc";
                _sensorSettings.Normalize();

                enabled = _sensorsEnabled;
                cameraMode = _cameraMode;
                width = _sensorSettings.CameraWidth;
                height = _sensorSettings.CameraHeight;
                fps = _sensorSettings.CameraFps;
                requestedUsbipPort = req.UsbipPort ?? (_options.LoopbackOnly ? 0 : UsbIpServer.PreferredPort);
                mid360Enabled = _mid360UdpEnabled;
                mid360TargetHost = _mid360TargetHost;
                mid360TargetPort = _mid360TargetPort;
                _sensorsLastError = null;
            }

            _cameraStream.Update(s => s with { Width = width, Height = height, Fps = fps });
            _cameraStream.SetStreaming(enabled);

            if (enabled)
            {
                try
                {
                    if (req.UsbipPort.HasValue && _usbIpServer is not null && req.UsbipPort.Value > 0 && _usbIpServer.Port != req.UsbipPort.Value)
                    {
                        var stale = _usbIpServer;
                        lock (_stateGate) _usbIpServer = null;
                        await stale.DisposeAsync().ConfigureAwait(false);
                    }

                    if (_usbIpServer is null)
                    {
                        var created = new UsbIpServer(
                            IPAddress.Loopback,
                            requestedUsbipPort,
                            msg => _logInfo("USBIP", msg));
                        lock (_stateGate) _usbIpServer = created;
                    }

                    var protocol = cameraMode == "hikvision-u3v" ? CameraProtocol.Usb3Vision : CameraProtocol.Uvc;
                    _usbIpServer.SetCamera(
                        _cameraStream,
                        protocol,
                        UvcIdentity.FromSettings(_sensorSettings),
                        U3vIdentity.FromSettings(_sensorSettings));

                    _logInfo("SENSORS", $"Sensor bridge enabled: usbip=127.0.0.1:{_usbIpServer.Port}, mode={cameraMode}, size={width}x{height}@{fps}fps");
                }
                catch (Exception ex)
                {
                    lock (_stateGate)
                    {
                        _sensorsEnabled = false;
                        _sensorsLastError = ex.Message;
                    }
                    _cameraStream.SetStreaming(false);
                    _logWarn("SENSORS", $"USB/IP server start failed: {ex.Message}");
                }
            }
            else if (_usbIpServer is not null)
            {
                var stopping = _usbIpServer;
                lock (_stateGate) _usbIpServer = null;
                await stopping.DisposeAsync().ConfigureAwait(false);
                _logInfo("SENSORS", "Sensor bridge disabled.");
            }

            if (_disposed) return;
            ConfigureMid360BridgeUnlocked(mid360Enabled, mid360TargetHost, mid360TargetPort, activeProfileId);
        }
        finally
        {
            if (acquired)
            {
                try { _sensorGate.Release(); }
                catch (ObjectDisposedException) { }
            }
        }

        if (_disposed) return;
        var status = GetStatus();
        if (messenger is not null)
        {
            await messenger.SendToClientAsync(clientId, "sensors.status", status, reqId, ct).ConfigureAwait(false);
            await messenger.BroadcastAsync("sensors.status", status, excludeClientId: clientId, ct).ConfigureAwait(false);
        }
    }

    public async Task HandleWslListAsync(
        string clientId,
        string? reqId,
        IClientMessenger? messenger,
        CancellationToken ct = default)
    {
        if (_disposed) return;
        IReadOnlyList<string> distros = [];
        try
        {
            distros = await SensorRoute.ListDistrosAsync(ct).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logWarn("WSL", $"WSL distro enumeration failed: {ex.Message}");
        }

        if (_disposed) return;
        string selected;
        lock (_stateGate)
        {
            _availableWslDistros = distros;
            if (string.IsNullOrWhiteSpace(_selectedWslDistro) && distros.Count > 0)
                _selectedWslDistro = distros[0];
            selected = _selectedWslDistro;
        }

        if (messenger is not null && !_disposed)
        {
            await messenger.SendToClientAsync(clientId, "sensors.wslList", new SensorsWslListResponseDto(distros, selected), reqId, ct).ConfigureAwait(false);
            await messenger.BroadcastAsync("sensors.status", GetStatus(), ct: ct).ConfigureAwait(false);
        }
    }

    private void ConfigureMid360BridgeUnlocked(bool enabled, string targetHost, int targetPort, string profileId)
    {
        if (!enabled)
        {
            Mid360Bridge? toDispose;
            lock (_stateGate)
            {
                toDispose = _mid360Bridge;
                _mid360Bridge = null;
                _mid360Feed = null;
                _mid360ActiveTargetHost = string.Empty;
                _mid360ActiveTargetPort = 0;
            }
            if (toDispose is not null)
            {
                toDispose.Dispose();
                _logInfo("MID360", "MID-360 UDP bridge stopped.");
            }
            return;
        }

        lock (_stateGate)
        {
            if (_mid360Bridge is not null
                && string.Equals(_mid360ActiveTargetHost, targetHost, StringComparison.Ordinal)
                && _mid360ActiveTargetPort == targetPort)
            {
                return;
            }
        }

        Mid360Bridge? previous;
        lock (_stateGate)
        {
            previous = _mid360Bridge;
            _mid360Bridge = null;
            _mid360Feed = null;
        }
        previous?.Dispose();

        try
        {
            var targetIp = IPAddress.TryParse(targetHost, out var parsed) && parsed.AddressFamily == AddressFamily.InterNetwork
                ? parsed
                : IPAddress.Loopback;
            if (_options.LoopbackOnly && !IPAddress.IsLoopback(targetIp))
                targetIp = IPAddress.Loopback;

            var localIp = ResolveLocalIpv4ForTarget(targetIp, _options.LoopbackOnly);
            IReadOnlyList<RobotMount>? mounts = null;
            try
            {
                var desc = EngineAssetLocator.ResolveRobotDescriptor(_assets, profileId);
                if (desc.Lidars.Count > 0) mounts = desc.Lidars;
            }
            catch { }

            var feed = new Mid360Feed(mounts);
            var bridge = new Mid360Bridge(
                feed,
                feed.Sensors.Count,
                targetIp,
                localIp,
                ephemeral: _options.LoopbackOnly,
                log: msg => _logWarn("MID360", msg),
                basePortOffset: _sensorSettings.LidarPortOffset,
                targetPointPort: targetPort,
                ownsSource: true);

            lock (_stateGate)
            {
                _mid360Feed = feed;
                _mid360Bridge = bridge;
                _mid360ActiveTargetHost = targetHost;
                _mid360ActiveTargetPort = targetPort;
            }

            _logInfo("MID360", $"MID-360 UDP bridge started: local={bridge.PrimarySourceAddress}:{bridge.PointPort} -> {targetIp}:{targetPort} (mounts={feed.Sensors.Count})");
        }
        catch (Exception ex)
        {
            lock (_stateGate) _sensorsLastError = ex.Message;
            _logWarn("MID360", $"MID-360 UDP bridge start failed: {ex.Message}");
        }
    }

    private static IPAddress ResolveLocalIpv4ForTarget(IPAddress target, bool loopbackOnly)
    {
        if (loopbackOnly || IPAddress.IsLoopback(target))
            return IPAddress.Loopback;
        try
        {
            using var probe = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
            probe.Connect(target, 56301);
            if (probe.LocalEndPoint is IPEndPoint ep && ep.Address.AddressFamily == AddressFamily.InterNetwork && !ep.Address.Equals(IPAddress.Any))
                return ep.Address;
        }
        catch { }
        return IPAddress.Loopback;
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposeStarted, 1) != 0)
            return;

        _disposed = true;
        await _sensorGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        try
        {
            _disposed = true;
            UsbIpServer? usbIp;
            lock (_stateGate)
            {
                usbIp = _usbIpServer;
                _usbIpServer = null;
            }
            if (usbIp is not null)
            {
                try { await usbIp.DisposeAsync().ConfigureAwait(false); }
                catch { }
            }

            Mid360Bridge? mid360;
            lock (_stateGate)
            {
                mid360 = _mid360Bridge;
                _mid360Bridge = null;
                _mid360Feed = null;
                _mid360ActiveTargetHost = string.Empty;
                _mid360ActiveTargetPort = 0;
                _sensorsEnabled = false;
                _mid360UdpEnabled = false;
            }
            try { mid360?.Dispose(); }
            catch { }
            _cameraStream.SetStreaming(false);
        }
        finally
        {
            _sensorGate.Release();
            _sensorGate.Dispose();
        }
    }
}
