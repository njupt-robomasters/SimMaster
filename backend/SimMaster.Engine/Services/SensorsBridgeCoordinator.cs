using System.Buffers.Binary;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;
using SimMaster.Mcu;
using SimMaster.Sensors;

namespace SimMaster.Engine.Services;

/// <summary>
/// Coordinates headless algorithm peripheral bridges: USB/IP industrial camera + CDC serial
/// (with WSL2 route detection, reverse auto-mount, and guaranteed auto-detach),
/// decoupled MID-360 point-cloud feed (SMLD binary WS -> Livox UDP + WSL2 same-/24 alias),
/// and WSL distro probing.
/// </summary>
public sealed class SensorsBridgeCoordinator : IAsyncDisposable
{
    private sealed class BusMountState
    {
        public bool Mounted;
        public int? RhPort;
        public IReadOnlyList<string> Symlinks = [];
        public string? MountedDistro;
        public SensorRoute? MountedRoute;
        public string? ProtocolName;

        public bool HasActiveMount => Mounted || RhPort.HasValue || Symlinks.Count > 0;
    }

    private readonly EngineCliOptions _options;
    private readonly AssetSlotPaths _assets;
    private readonly string _appRoot;
    private readonly Action<string, string> _logInfo;
    private readonly Action<string, string> _logWarn;
    private readonly ControlLeaseManager? _lease;
    private readonly object _stateGate = new();
    private readonly SemaphoreSlim _sensorGate = new(1, 1);
    private readonly CancellationTokenSource _disposeCts = new();
    private volatile bool _disposed;
    private int _disposeStarted;

    private readonly SensorSettings _sensorSettings = new();
    private readonly CameraStream _cameraStream;
    private readonly IndustrialCameraBridge _cameraBridge;
    private readonly BusMountState _cameraMount = new();
    private readonly BusMountState _serialMount = new();

    private UsbIpServer? _usbIpServer;
    private IPAddress? _usbIpBoundHost;
    private SensorRoute _activeRoute = SensorRoute.Local;
    private string _activeRouteDistro = string.Empty;
    private CameraProtocol? _exportedCameraProtocol;
    private IReadOnlyList<CdcChannel> _cdcChannels = [];
    private IReadOnlyList<CdcChannel> _exportedSerialChannels = [];
    private FirmwareUsbDescriptor? _firmwareSerialDescriptor;

    private Mid360Feed? _mid360Feed;
    private Mid360Bridge? _mid360Bridge;
    private WslSubnetAlias? _activeWslLidarAlias;
    private string _mid360ActiveTargetHost = string.Empty;
    private int _mid360ActiveTargetPort;
    private string _mid360ActiveDistro = string.Empty;
    private bool _mid360HasExplicitTarget;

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
    internal IPAddress? ActiveUsbIpBoundHost { get { lock (_stateGate) return _usbIpBoundHost; } }
    internal SensorRoute ActiveRoute { get { lock (_stateGate) return _activeRoute; } }

    public SensorsBridgeCoordinator(
        EngineCliOptions options,
        AssetSlotPaths assets,
        Action<string, string> logInfo,
        Action<string, string> logWarn,
        ControlLeaseManager? lease = null)
    {
        _options = options;
        _assets = assets;
        _appRoot = UserDataPaths.ResolvePublishRoot(AppContext.BaseDirectory);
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
                CdcSerialAttached: usbIp?.SerialAttached == true,
                Mid360UdpEnabled: _mid360UdpEnabled && _mid360Bridge is not null,
                Mid360TargetHost: _mid360TargetHost,
                Mid360TargetPort: _mid360TargetPort,
                Mid360PointsPerSec: measuredMid360PtsPerSec,
                SelectedWslDistro: _selectedWslDistro,
                AvailableWslDistros: _availableWslDistros,
                LastError: _sensorsLastError);
        }
    }

    /// <summary>
    /// Attaches or detaches live Renode MCU CDC-ACM virtual serial channels to the USB/IP bridge.
    /// Safe to invoke before or after sensors are enabled, and safe after disposal.
    /// </summary>
    public void AttachCdcSerial(IReadOnlyList<CdcChannel>? channels, FirmwareUsbDescriptor? firmwareDescriptor = null)
    {
        if (_disposed) return;

        IReadOnlyList<CdcChannel> next = channels is { Count: > 0 } ? channels.ToArray() : [];
        UsbIpServer? existingServer;
        bool cdcEnabled;
        SerialIdentity serialId;
        lock (_stateGate)
        {
            if (_disposed) return;
            _cdcChannels = next;
            _firmwareSerialDescriptor = firmwareDescriptor;
            existingServer = _usbIpServer;
            cdcEnabled = _cdcSerialEnabled;
            serialId = SerialIdentity.FromSettings(_sensorSettings, _firmwareSerialDescriptor);
        }

        if (_options.LoopbackOnly && existingServer is not null)
        {
            try
            {
                var exported = cdcEnabled ? next : [];
                existingServer.SetSerial(exported, serialId);
                lock (_stateGate) _exportedSerialChannels = exported;
            }
            catch (ObjectDisposedException) { }
            return;
        }

        _ = Task.Run(async () =>
        {
            try { await AttachCdcSerialAsync(next, firmwareDescriptor).ConfigureAwait(false); }
            catch (OperationCanceledException) { }
            catch (ObjectDisposedException) { }
            catch (Exception ex) { _logWarn("SENSORS", $"CDC serial bridge sync failed: {ex.Message}"); }
        });
    }

    public async Task AttachCdcSerialAsync(
        IReadOnlyList<CdcChannel>? channels,
        FirmwareUsbDescriptor? firmwareDescriptor = null,
        CancellationToken ct = default)
    {
        if (_disposed) return;

        CancellationTokenSource? linkedCts = null;
        var acquired = false;
        try
        {
            linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, _disposeCts.Token);
            await _sensorGate.WaitAsync(linkedCts.Token).ConfigureAwait(false);
            acquired = true;
        }
        catch (ObjectDisposedException)
        {
            linkedCts?.Dispose();
            return;
        }
        catch (OperationCanceledException) when (_disposed)
        {
            linkedCts?.Dispose();
            return;
        }

        try
        {
            if (_disposed) return;

            IReadOnlyList<CdcChannel> next = channels is { Count: > 0 } ? channels.ToArray() : [];
            bool sensorsEnabled;
            bool cdcEnabled;
            string selectedDistro;
            int requestedPort;
            lock (_stateGate)
            {
                _cdcChannels = next;
                _firmwareSerialDescriptor = firmwareDescriptor;
                sensorsEnabled = _sensorsEnabled;
                cdcEnabled = _cdcSerialEnabled;
                selectedDistro = _selectedWslDistro;
                requestedPort = _usbIpServer?.Port ?? (_options.LoopbackOnly ? 0 : UsbIpServer.PreferredPort);
            }

            var route = await ResolveSensorRouteUnlockedAsync(selectedDistro, linkedCts.Token).ConfigureAwait(false);
            if (_disposed) return;

            var effectiveCdc = cdcEnabled ? next : [];
            if (!sensorsEnabled && effectiveCdc.Count == 0)
            {
                await DetachBusUnlockedAsync(_serialMount, SensorRoute.SerialBus).ConfigureAwait(false);
                if (_usbIpServer is not null)
                {
                    await DisposeUsbIpServerUnlockedAsync().ConfigureAwait(false);
                }
                return;
            }

            if (effectiveCdc.Count > 0 && _usbIpServer is null)
            {
                await EnsureUsbIpServerUnlockedAsync(route, selectedDistro, requestedPort, forceRecreate: false).ConfigureAwait(false);
            }

            await SyncSerialExportUnlockedAsync(route, selectedDistro, effectiveCdc, linkedCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (_disposed) { }
        finally
        {
            if (acquired)
            {
                try { _sensorGate.Release(); }
                catch (ObjectDisposedException) { }
            }
            linkedCts?.Dispose();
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

        CancellationTokenSource? linkedCts = null;
        var acquired = false;
        try
        {
            linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, _disposeCts.Token);
            await _sensorGate.WaitAsync(linkedCts.Token).ConfigureAwait(false);
            acquired = true;
        }
        catch (ObjectDisposedException)
        {
            linkedCts?.Dispose();
            return;
        }
        catch (OperationCanceledException) when (_disposed)
        {
            linkedCts?.Dispose();
            return;
        }

        try
        {
            if (_disposed) return;

            bool enabled;
            bool cdcEnabled;
            string cameraMode;
            int width;
            int height;
            int fps;
            int requestedUsbipPort;
            bool mid360Enabled;
            string mid360TargetHost;
            bool mid360HasExplicitTarget;
            int mid360TargetPort;
            string selectedDistro;
            string previousDistro;
            IReadOnlyList<CdcChannel> cdcChannels;

            lock (_stateGate)
            {
                previousDistro = _selectedWslDistro;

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
                    _mid360HasExplicitTarget = !string.Equals(normIp, "127.0.0.1", StringComparison.Ordinal);
                }
                if (req.Mid360TargetPort is > 0 and <= 65535) _mid360TargetPort = req.Mid360TargetPort.Value;
                if (req.CdcSerialEnabled.HasValue) _cdcSerialEnabled = req.CdcSerialEnabled.Value;

                _sensorSettings.CameraProtocol = _cameraMode == "hikvision-u3v" ? "Usb3Vision" : "Uvc";
                _sensorSettings.Normalize();

                enabled = _sensorsEnabled;
                cdcEnabled = _cdcSerialEnabled;
                cameraMode = _cameraMode;
                width = _sensorSettings.CameraWidth;
                height = _sensorSettings.CameraHeight;
                fps = _sensorSettings.CameraFps;
                requestedUsbipPort = req.UsbipPort ?? (_options.LoopbackOnly ? 0 : UsbIpServer.PreferredPort);
                mid360Enabled = _mid360UdpEnabled;
                mid360TargetHost = _mid360TargetHost;
                mid360HasExplicitTarget = _mid360HasExplicitTarget;
                mid360TargetPort = _mid360TargetPort;
                selectedDistro = _selectedWslDistro;
                cdcChannels = _cdcChannels;
                _sensorsLastError = null;
            }

            _cameraStream.Update(s => s with { Width = width, Height = height, Fps = fps });
            _cameraStream.SetStreaming(enabled);

            var distroChanged = !string.Equals(previousDistro, selectedDistro, StringComparison.Ordinal);
            var route = (enabled || (cdcEnabled && cdcChannels.Count > 0) || mid360Enabled)
                ? await ResolveSensorRouteUnlockedAsync(selectedDistro, linkedCts.Token).ConfigureAwait(false)
                : SensorRoute.Local;

            if (_disposed) return;

            var effectiveCdc = cdcEnabled ? cdcChannels : [];
            var needUsbIp = enabled || effectiveCdc.Count > 0;

            if (needUsbIp)
            {
                try
                {
                    var explicitPortChanged = req.UsbipPort.HasValue
                        && _usbIpServer is not null
                        && req.UsbipPort.Value > 0
                        && _usbIpServer.Port != req.UsbipPort.Value;
                    var hostChanged = _usbIpBoundHost is not null && !_usbIpBoundHost.Equals(route.Host);
                    var forceRecreate = explicitPortChanged || hostChanged || (distroChanged && _usbIpServer is not null);

                    await EnsureUsbIpServerUnlockedAsync(route, selectedDistro, requestedUsbipPort, forceRecreate).ConfigureAwait(false);
                    if (_disposed) return;

                    var desiredProtocol = cameraMode == "hikvision-u3v" ? CameraProtocol.Usb3Vision : CameraProtocol.Uvc;
                    await SyncCameraExportUnlockedAsync(
                        enabled,
                        desiredProtocol,
                        width,
                        height,
                        fps,
                        route,
                        selectedDistro,
                        linkedCts.Token).ConfigureAwait(false);

                    if (_disposed) return;
                    await SyncSerialExportUnlockedAsync(route, selectedDistro, effectiveCdc, linkedCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (_disposed)
                {
                    return;
                }
                catch (Exception ex)
                {
                    await DetachBusUnlockedAsync(_cameraMount, SensorRoute.CameraBus).ConfigureAwait(false);
                    await DetachBusUnlockedAsync(_serialMount, SensorRoute.SerialBus).ConfigureAwait(false);
                    await DisposeUsbIpServerUnlockedAsync().ConfigureAwait(false);
                    lock (_stateGate)
                    {
                        _sensorsEnabled = false;
                        _sensorsLastError = ex.Message;
                    }
                    _cameraStream.SetStreaming(false);
                    _logWarn("SENSORS", $"USB/IP server start failed: {ex.Message}");
                }
            }
            else if (_usbIpServer is not null || _cameraMount.HasActiveMount || _serialMount.HasActiveMount)
            {
                await DetachBusUnlockedAsync(_cameraMount, SensorRoute.CameraBus).ConfigureAwait(false);
                await DetachBusUnlockedAsync(_serialMount, SensorRoute.SerialBus).ConfigureAwait(false);
                await DisposeUsbIpServerUnlockedAsync().ConfigureAwait(false);
                _logInfo("SENSORS", "Sensor bridge disabled.");
            }

            if (_disposed) return;
            await ConfigureMid360BridgeUnlockedAsync(
                mid360Enabled,
                mid360TargetHost,
                mid360HasExplicitTarget,
                mid360TargetPort,
                activeProfileId,
                selectedDistro,
                route,
                linkedCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (_disposed)
        {
            return;
        }
        finally
        {
            if (acquired)
            {
                try { _sensorGate.Release(); }
                catch (ObjectDisposedException) { }
            }
            linkedCts?.Dispose();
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

    private async Task<SensorRoute> ResolveSensorRouteUnlockedAsync(string selectedDistro, CancellationToken ct)
    {
        if (_options.LoopbackOnly || !SensorRoute.Supported)
        {
            lock (_stateGate)
            {
                _activeRoute = SensorRoute.Local;
                _activeRouteDistro = selectedDistro;
            }
            return SensorRoute.Local;
        }

        if (!PlatformServices.Current.SupportsWsl)
        {
            lock (_stateGate)
            {
                _activeRoute = SensorRoute.Local;
                _activeRouteDistro = string.Empty;
            }
            return SensorRoute.Local;
        }

        if (string.IsNullOrWhiteSpace(selectedDistro))
        {
            lock (_stateGate)
            {
                _activeRoute = SensorRoute.Local;
                _activeRouteDistro = string.Empty;
            }
            return SensorRoute.Local;
        }

        lock (_stateGate)
        {
            if (string.Equals(_activeRouteDistro, selectedDistro, StringComparison.Ordinal) && _activeRoute != SensorRoute.Local)
                return _activeRoute;
        }

        try
        {
            var detected = await SensorRoute.DetectAsync(selectedDistro, ct).ConfigureAwait(false);
            lock (_stateGate)
            {
                _activeRoute = detected;
                _activeRouteDistro = selectedDistro;
            }
            _logInfo("SENSORS", $"Resolved WSL2 sensor route for '{selectedDistro}': host={detected.Host}, client={detected.Client}");
            return detected;
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            _logWarn("SENSORS", $"WSL2 route detection failed for '{selectedDistro}' ({ex.Message}); falling back to loopback.");
            lock (_stateGate)
            {
                _activeRoute = SensorRoute.Local;
                _activeRouteDistro = string.Empty;
            }
            return SensorRoute.Local;
        }
    }

    private async Task EnsureUsbIpServerUnlockedAsync(SensorRoute route, string selectedDistro, int requestedPort, bool forceRecreate)
    {
        if (forceRecreate && _usbIpServer is not null)
        {
            await DetachBusUnlockedAsync(_cameraMount, SensorRoute.CameraBus).ConfigureAwait(false);
            await DetachBusUnlockedAsync(_serialMount, SensorRoute.SerialBus).ConfigureAwait(false);
            await DisposeUsbIpServerUnlockedAsync().ConfigureAwait(false);
        }

        if (_usbIpServer is not null)
            return;

        var bindHost = _options.LoopbackOnly ? IPAddress.Loopback : route.Host;
        UsbIpServer created;
        try
        {
            created = new UsbIpServer(bindHost, requestedPort, msg => _logInfo("USBIP", msg));
        }
        catch (SocketException ex) when (!IPAddress.IsLoopback(bindHost))
        {
            _logWarn("SENSORS", $"Failed to bind USB/IP on {bindHost}:{requestedPort} ({ex.Message}); falling back to 127.0.0.1.");
            bindHost = IPAddress.Loopback;
            created = new UsbIpServer(bindHost, requestedPort, msg => _logInfo("USBIP", msg));
        }

        lock (_stateGate)
        {
            _usbIpServer = created;
            _usbIpBoundHost = bindHost;
            _activeRouteDistro = selectedDistro;
        }
    }

    private async Task DisposeUsbIpServerUnlockedAsync()
    {
        UsbIpServer? stale;
        lock (_stateGate)
        {
            stale = _usbIpServer;
            _usbIpServer = null;
            _usbIpBoundHost = null;
            _exportedCameraProtocol = null;
            _exportedSerialChannels = [];
        }

        if (stale is not null)
        {
            try { await stale.DisposeAsync().ConfigureAwait(false); }
            catch { }
        }
    }

    private async Task SyncCameraExportUnlockedAsync(
        bool enabled,
        CameraProtocol desiredProtocol,
        int width,
        int height,
        int fps,
        SensorRoute route,
        string selectedDistro,
        CancellationToken ct)
    {
        var server = _usbIpServer;
        if (server is null) return;

        if (!enabled)
        {
            if (_exportedCameraProtocol.HasValue || _cameraMount.HasActiveMount)
            {
                await DetachBusUnlockedAsync(_cameraMount, SensorRoute.CameraBus).ConfigureAwait(false);
                server.SetCamera(null, desiredProtocol);
                lock (_stateGate) _exportedCameraProtocol = null;
            }
            return;
        }

        var effectiveDistro = PlatformServices.Current.SupportsWsl ? selectedDistro : null;
        var protocolChanged = _exportedCameraProtocol.HasValue && _exportedCameraProtocol.Value != desiredProtocol;
        var distroChanged = _cameraMount.HasActiveMount
            && !string.Equals(_cameraMount.MountedDistro, effectiveDistro, StringComparison.Ordinal);

        if (protocolChanged || distroChanged)
        {
            await DetachBusUnlockedAsync(_cameraMount, SensorRoute.CameraBus).ConfigureAwait(false);
        }

        if (!_exportedCameraProtocol.HasValue || protocolChanged)
        {
            server.SetCamera(
                _cameraStream,
                desiredProtocol,
                UvcIdentity.FromSettings(_sensorSettings),
                U3vIdentity.FromSettings(_sensorSettings));
            lock (_stateGate) _exportedCameraProtocol = desiredProtocol;
        }
        else if (desiredProtocol == CameraProtocol.Uvc)
        {
            server.SyncUvcDefaultSize(width, height, fps);
        }

        var boundHost = _usbIpBoundHost ?? IPAddress.Loopback;
        var cameraModeLabel = desiredProtocol == CameraProtocol.Usb3Vision ? "hikvision-u3v" : "uvc-mjpeg";
        _logInfo("SENSORS", $"Sensor bridge enabled: usbip={boundHost}:{server.Port}, mode={cameraModeLabel}, size={width}x{height}@{fps}fps");

        if (!_cameraMount.Mounted)
        {
            var protocolName = desiredProtocol == CameraProtocol.Usb3Vision ? "u3v" : "uvc";
            var symlink = desiredProtocol == CameraProtocol.Uvc ? _sensorSettings.UvcSymlink : string.Empty;
            await MountBusUnlockedAsync(
                _cameraMount,
                SensorRoute.CameraBus,
                protocolName,
                symlink,
                route,
                server,
                effectiveDistro,
                ct).ConfigureAwait(false);
        }
    }

    private async Task SyncSerialExportUnlockedAsync(
        SensorRoute route,
        string selectedDistro,
        IReadOnlyList<CdcChannel> effectiveCdc,
        CancellationToken ct)
    {
        var server = _usbIpServer;
        if (server is null) return;

        var effectiveDistro = PlatformServices.Current.SupportsWsl ? selectedDistro : null;

        if (effectiveCdc.Count == 0)
        {
            if (_serialMount.HasActiveMount || _exportedSerialChannels.Count > 0)
            {
                await DetachBusUnlockedAsync(_serialMount, SensorRoute.SerialBus).ConfigureAwait(false);
                server.SetSerial([]);
                lock (_stateGate) _exportedSerialChannels = [];
            }
            return;
        }

        var channelsChanged = !_exportedSerialChannels.SequenceEqual(effectiveCdc);
        var distroChanged = _serialMount.HasActiveMount
            && !string.Equals(_serialMount.MountedDistro, effectiveDistro, StringComparison.Ordinal);

        if (channelsChanged || distroChanged)
        {
            if (_serialMount.HasActiveMount)
                await DetachBusUnlockedAsync(_serialMount, SensorRoute.SerialBus).ConfigureAwait(false);

            SerialIdentity serialId;
            lock (_stateGate)
                serialId = SerialIdentity.FromSettings(_sensorSettings, _firmwareSerialDescriptor);

            server.SetSerial(effectiveCdc, serialId);
            lock (_stateGate) _exportedSerialChannels = effectiveCdc.ToArray();
        }

        if (!_serialMount.Mounted)
        {
            await MountBusUnlockedAsync(
                _serialMount,
                SensorRoute.SerialBus,
                "serial",
                _sensorSettings.SerialSymlink,
                route,
                server,
                effectiveDistro,
                ct).ConfigureAwait(false);
        }
    }

    private async Task MountBusUnlockedAsync(
        BusMountState state,
        string bus,
        string protocolName,
        string symlink,
        SensorRoute route,
        UsbIpServer server,
        string? effectiveDistro,
        CancellationToken ct)
    {
        if (_options.LoopbackOnly || !SensorRoute.Supported)
            return;

        if (PlatformServices.Current.SupportsWsl && string.IsNullOrWhiteSpace(effectiveDistro))
            return;

        var spec = route.BuildAutoMountCommand(
            _appRoot,
            server.Port,
            bus,
            symlink,
            effectiveDistro,
            isPrivileged: Environment.IsPrivilegedProcess,
            hasPkexec: SensorRoute.HasPkexec(),
            hasGraphicalSession: SensorRoute.HasGraphicalAuthSession(),
            currentUser: Environment.UserName,
            protocol: protocolName);

        if (spec is null)
        {
            _logWarn("SENSORS", $"USB/IP auto-mount unavailable for bus {bus}: elevated helper cannot run in current session.");
            return;
        }

        try
        {
            var (exit, stdout, stderr) = spec.IsReverse
                ? await SensorRoute.RunReverseAttachAsync(
                    spec,
                    (listenPort, token) => server.ConnectReverseAsync(route.Client, listenPort, token),
                    25000,
                    ct).ConfigureAwait(false)
                : await SensorRoute.RunCommandAsync(spec, 25000, ct).ConfigureAwait(false);

            if (TryParseAttachJson(stdout, out var ok, out var rhPort, out var symlinks, out var errMsg))
            {
                if (ok)
                {
                    state.Mounted = true;
                    state.RhPort = rhPort;
                    state.Symlinks = symlinks;
                    state.MountedDistro = effectiveDistro;
                    state.MountedRoute = route;
                    state.ProtocolName = protocolName;
                    _logInfo("SENSORS", $"USB/IP auto-mounted bus {bus} ({protocolName}) on rhport={rhPort?.ToString() ?? "?"} (distro={effectiveDistro ?? "linux-local"}).");
                    return;
                }

                var detail = string.IsNullOrWhiteSpace(errMsg) ? "USB/IP attach returned ok=false." : errMsg;
                lock (_stateGate) _sensorsLastError = detail;
                _logWarn("SENSORS", $"USB/IP auto-mount bus {bus} failed: {detail}");
                return;
            }

            if (exit == 0)
            {
                state.Mounted = true;
                state.MountedDistro = effectiveDistro;
                state.MountedRoute = route;
                state.ProtocolName = protocolName;
                _logInfo("SENSORS", $"USB/IP auto-mounted bus {bus} ({protocolName}).");
            }
            else
            {
                var detail = FirstNonWslLine(string.IsNullOrWhiteSpace(stderr) ? stdout : stderr)
                    ?? $"USB/IP auto-mount exited with code {exit}.";
                lock (_stateGate) _sensorsLastError = detail;
                _logWarn("SENSORS", $"USB/IP auto-mount bus {bus} exit={exit}: {detail}");
            }
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            throw;
        }
        catch (Exception ex)
        {
            lock (_stateGate) _sensorsLastError = ex.Message;
            _logWarn("SENSORS", $"USB/IP auto-mount bus {bus} exception: {ex.Message}");
        }
    }

    private async Task DetachBusUnlockedAsync(BusMountState state, string bus)
    {
        var wasActive = state.HasActiveMount;
        var rhPort = state.RhPort;
        var symlinks = state.Symlinks;
        var distro = state.MountedDistro;
        var route = state.MountedRoute;

        state.Mounted = false;
        state.RhPort = null;
        state.Symlinks = [];
        state.MountedDistro = null;
        state.MountedRoute = null;
        state.ProtocolName = null;

        if (!wasActive || _options.LoopbackOnly || !SensorRoute.Supported || route is null)
            return;

        if (PlatformServices.Current.SupportsWsl && string.IsNullOrWhiteSpace(distro))
            return;

        var spec = route.BuildAutoDetachCommand(
            _appRoot,
            rhPort,
            bus,
            symlinks,
            distro,
            isPrivileged: Environment.IsPrivilegedProcess,
            hasPkexec: SensorRoute.HasPkexec(),
            hasGraphicalSession: SensorRoute.HasGraphicalAuthSession());

        if (spec is null)
            return;

        try
        {
            using var detachCts = new CancellationTokenSource(TimeSpan.FromSeconds(8));
            var (exit, stdout, stderr) = await SensorRoute.RunCommandAsync(spec, 7500, detachCts.Token).ConfigureAwait(false);
            if (exit == 0)
            {
                _logInfo("SENSORS", $"USB/IP auto-detached bus {bus} (distro={distro ?? "linux-local"}).");
            }
            else
            {
                var detail = FirstNonWslLine(string.IsNullOrWhiteSpace(stderr) ? stdout : stderr) ?? $"exit={exit}";
                _logWarn("SENSORS", $"USB/IP auto-detach bus {bus} warning: {detail}");
            }
        }
        catch (Exception ex)
        {
            _logWarn("SENSORS", $"USB/IP auto-detach bus {bus} exception: {ex.Message}");
        }
    }

    private async Task ConfigureMid360BridgeUnlockedAsync(
        bool enabled,
        string configuredTargetHost,
        bool hasExplicitTarget,
        int targetPort,
        string profileId,
        string selectedDistro,
        SensorRoute route,
        CancellationToken ct)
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
                _mid360ActiveDistro = string.Empty;
            }
            if (toDispose is not null)
            {
                toDispose.Dispose();
                _logInfo("MID360", "MID-360 UDP bridge stopped.");
            }
            await CleanupWslLidarAliasUnlockedAsync().ConfigureAwait(false);
            return;
        }

        // Remove stale same-/24 alias if WSL distro or /24 host subnet changed.
        var existingAlias = _activeWslLidarAlias;
        if (existingAlias is not null
            && (!string.Equals(existingAlias.Distro, selectedDistro, StringComparison.Ordinal)
                || !SensorRoute.IsSameSlash24(route.Host, existingAlias.Address)))
        {
            await CleanupWslLidarAliasUnlockedAsync().ConfigureAwait(false);
            existingAlias = null;
        }

        IPAddress? effectiveWslTarget = null;
        if (!_options.LoopbackOnly
            && PlatformServices.Current.SupportsWsl
            && !string.IsNullOrWhiteSpace(selectedDistro)
            && !IPAddress.IsLoopback(route.Host))
        {
            if (existingAlias is not null)
            {
                effectiveWslTarget = existingAlias.Address;
            }
            else
            {
                try
                {
                    var (hostIp, createdAlias) = await SensorRoute.EnsureWslSameSlash24AliasAsync(
                        selectedDistro,
                        route.Host,
                        route.Client,
                        ct).ConfigureAwait(false);
                    effectiveWslTarget = hostIp;
                    if (createdAlias is not null)
                    {
                        _activeWslLidarAlias = createdAlias;
                        _logInfo("MID360", $"Added WSL2 same-/24 alias {createdAlias.Address}/{createdAlias.PrefixLength} on {createdAlias.Distro}:{createdAlias.InterfaceName}");
                    }
                }
                catch (OperationCanceledException) when (ct.IsCancellationRequested)
                {
                    throw;
                }
                catch (Exception ex)
                {
                    _logWarn("MID360", $"WSL2 same-/24 alias setup warning: {ex.Message}");
                    effectiveWslTarget = route.Client;
                }
            }
        }
        else
        {
            await CleanupWslLidarAliasUnlockedAsync().ConfigureAwait(false);
        }

        if (_disposed)
        {
            await CleanupWslLidarAliasUnlockedAsync().ConfigureAwait(false);
            return;
        }

        var targetIp = (!hasExplicitTarget && effectiveWslTarget is not null)
            ? effectiveWslTarget
            : (IPAddress.TryParse(configuredTargetHost, out var parsed) && parsed.AddressFamily == AddressFamily.InterNetwork
                ? parsed
                : IPAddress.Loopback);
        if (_options.LoopbackOnly && !IPAddress.IsLoopback(targetIp))
            targetIp = IPAddress.Loopback;

        var resolvedTargetText = targetIp.ToString();
        lock (_stateGate)
        {
            if (_mid360Bridge is not null
                && string.Equals(_mid360ActiveTargetHost, resolvedTargetText, StringComparison.Ordinal)
                && _mid360ActiveTargetPort == targetPort
                && string.Equals(_mid360ActiveDistro, selectedDistro, StringComparison.Ordinal))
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
                _mid360TargetHost = resolvedTargetText;
                _mid360ActiveTargetHost = resolvedTargetText;
                _mid360ActiveTargetPort = targetPort;
                _mid360ActiveDistro = selectedDistro;
            }

            _logInfo("MID360", $"MID-360 UDP bridge started: local={bridge.PrimarySourceAddress}:{bridge.PointPort} -> {targetIp}:{targetPort} (mounts={feed.Sensors.Count})");
        }
        catch (Exception ex)
        {
            lock (_stateGate) _sensorsLastError = ex.Message;
            _logWarn("MID360", $"MID-360 UDP bridge start failed: {ex.Message}");
        }
    }

    private async Task CleanupWslLidarAliasUnlockedAsync()
    {
        var alias = Interlocked.Exchange(ref _activeWslLidarAlias, null);
        if (alias is null) return;

        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            if (await SensorRoute.RemoveWslSubnetAliasAsync(alias, cts.Token).ConfigureAwait(false))
            {
                _logInfo("MID360", $"Removed WSL2 subnet alias {alias.Address}/{alias.PrefixLength} on {alias.Distro}:{alias.InterfaceName}");
            }
            else
            {
                _logWarn("MID360", $"Failed to remove WSL2 subnet alias {alias.Address}/{alias.PrefixLength} on {alias.Distro}:{alias.InterfaceName}");
            }
        }
        catch (Exception ex)
        {
            _logWarn("MID360", $"WSL2 subnet alias cleanup warning: {ex.Message}");
        }
    }

    private static bool TryParseAttachJson(
        string stdout,
        out bool ok,
        out int? rhPort,
        out IReadOnlyList<string> symlinks,
        out string? error)
    {
        ok = false;
        rhPort = null;
        symlinks = [];
        error = null;
        if (string.IsNullOrWhiteSpace(stdout)) return false;

        var jsonLine = stdout.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries)
            .LastOrDefault(l => l.TrimStart().StartsWith('{'));
        if (jsonLine is null) return false;

        try
        {
            using var doc = JsonDocument.Parse(jsonLine);
            var root = doc.RootElement;
            ok = root.TryGetProperty("ok", out var okProp) && okProp.GetBoolean();
            error = root.TryGetProperty("error", out var errProp) ? errProp.GetString() : null;
            if (ok && root.TryGetProperty("attached", out var arr)
                && arr.ValueKind == JsonValueKind.Array
                && arr.GetArrayLength() > 0)
            {
                var item = arr[0];
                if (item.TryGetProperty("rhport", out var p) && p.TryGetInt32(out var portVal) && portVal >= 0)
                    rhPort = portVal;
                if (item.TryGetProperty("symlinks", out var s) && s.ValueKind == JsonValueKind.Array)
                {
                    symlinks = s.EnumerateArray()
                        .Select(x => x.TryGetProperty("link", out var lk) ? lk.GetString() ?? string.Empty : string.Empty)
                        .Where(x => x.Length > 0)
                        .ToArray();
                }
            }
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }

    private static string? FirstNonWslLine(string? text)
    {
        if (string.IsNullOrWhiteSpace(text)) return null;
        var line = text.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries)
            .FirstOrDefault(l => !l.TrimStart().StartsWith("wsl:", StringComparison.OrdinalIgnoreCase));
        return string.IsNullOrWhiteSpace(line) ? null : line.Trim();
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
        try { _disposeCts.Cancel(); } catch { }

        await _sensorGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        try
        {
            _disposed = true;

            await DetachBusUnlockedAsync(_cameraMount, SensorRoute.CameraBus).ConfigureAwait(false);
            await DetachBusUnlockedAsync(_serialMount, SensorRoute.SerialBus).ConfigureAwait(false);
            await DisposeUsbIpServerUnlockedAsync().ConfigureAwait(false);

            Mid360Bridge? mid360;
            lock (_stateGate)
            {
                mid360 = _mid360Bridge;
                _mid360Bridge = null;
                _mid360Feed = null;
                _mid360ActiveTargetHost = string.Empty;
                _mid360ActiveTargetPort = 0;
                _mid360ActiveDistro = string.Empty;
                _sensorsEnabled = false;
                _mid360UdpEnabled = false;
            }
            try { mid360?.Dispose(); }
            catch { }

            await CleanupWslLidarAliasUnlockedAsync().ConfigureAwait(false);
            _cameraStream.SetStreaming(false);
        }
        finally
        {
            _sensorGate.Release();
            _sensorGate.Dispose();
            _disposeCts.Dispose();
        }
    }
}
