using System.Buffers.Binary;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Nodes;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;
using SimMaster.Mcu;
using SimMaster.Sensors;

namespace SimMaster.Engine.Services;

internal interface IWslKeepaliveHandle : IDisposable
{
    string Distro { get; }
    bool HasExited { get; }
    event Action? Exited;
}

internal sealed record SensorsBridgeTestHooks(
    bool? ForceAutoMountSupported = null,
    bool? ForceWslSupported = null,
    bool UseEphemeralMid360 = false,
    Func<string, CancellationToken, Task<SensorRoute>>? DetectRouteAsync = null,
    Func<string, IWslKeepaliveHandle>? StartWslKeepalive = null,
    Func<SensorCommandSpec, UsbIpServer, SensorRoute, CancellationToken, Task<(int ExitCode, string StdOut, string StdErr)>>? RunMountCommandAsync = null,
    Func<SensorCommandSpec, int, CancellationToken, Task<(int ExitCode, string StdOut, string StdErr)>>? RunDetachCommandAsync = null);

/// <summary>
/// Coordinates headless algorithm peripheral bridges: USB/IP industrial camera + CDC serial
/// (with WSL2 route detection, reverse auto-mount, and guaranteed auto-detach),
/// decoupled MID-360 point-cloud feed (SMLD binary WS -> Livox UDP + WSL2 same-/24 alias),
/// and WSL distro probing.
/// </summary>
public sealed partial class SensorsBridgeCoordinator : IAsyncDisposable
{
    private sealed class BusMountState
    {
        public bool Mounted;
        public int? RhPort;
        public IReadOnlyList<string> Nodes = [];
        public IReadOnlyList<string> Symlinks = [];
        public bool DialoutWarning;
        public string? DialoutHint;
        public string? MountedDistro;
        public SensorRoute? MountedRoute;
        public string? ProtocolName;

        public bool HasActiveMount => Mounted || RhPort.HasValue || Symlinks.Count > 0;
    }

    private readonly EngineCliOptions _options;
    private readonly AssetSlotPaths _assets;
    private readonly string _appRoot;
    private readonly string _settingsFilePath;
    private readonly Action<string, string> _logInfo;
    private readonly Action<string, string> _logWarn;
    private static readonly JsonSerializerOptions SettingsReadOptions = new()
    {
        PropertyNameCaseInsensitive = true
    };
    private static readonly JsonSerializerOptions SettingsWriteOptions = new()
    {
        WriteIndented = true
    };
    private readonly ControlLeaseManager? _lease;
    private readonly Func<IClientMessenger?>? _getMessenger;
    private readonly Func<string>? _getProfileId;
    private readonly SensorsBridgeTestHooks? _testHooks;
    private readonly object _stateGate = new();
    private readonly object _cameraNotifyGate = new();
    private readonly SemaphoreSlim _sensorGate = new(1, 1);
    private readonly CancellationTokenSource _disposeCts = new();
    private volatile bool _disposed;
    private int _disposeStarted;
    private int _suppressCameraStreamEvents;
    private long _cameraLiveRevision;
    private Timer? _cameraBroadcastTimer;
    private bool _cameraBroadcastScheduled;
    private const int CameraLiveBroadcastCoalesceMs = 25;

    public event Action<SensorsBridgeStatusDto>? StatusChanged;
    public event Action? CameraConfigChanged;

    private readonly SensorSettings _sensorSettings = new();
    private readonly SensorTrafficMeter _trafficMeter = new();
    private readonly CameraStream _cameraStream;
    private readonly IndustrialCameraBridge _cameraBridge;
    private readonly BusMountState _cameraMount = new();
    private readonly BusMountState _serialMount = new();

    private UsbIpServer? _usbIpServer;
    private IPAddress? _usbIpBoundHost;
    private SensorRoute _activeRoute = SensorRoute.Local;
    private string _activeRouteDistro = string.Empty;
    private bool _hasCachedRoute;
    private IWslKeepaliveHandle? _wslKeepalive;
    private bool _wslKeepaliveLost;
    private CameraProtocol? _exportedCameraProtocol;
    private UvcIdentity? _exportedUvcIdentity;
    private U3vIdentity? _exportedU3vIdentity;
    private string _exportedCameraSymlink = string.Empty;
    private (int Width, int Height) _exportedUvcCustomSize;
    private IReadOnlyList<CdcChannel> _cdcChannels = [];
    private IReadOnlyList<CdcChannel> _exportedSerialChannels = [];
    private SerialIdentity? _exportedSerialIdentity;
    private string _exportedSerialSymlink = string.Empty;
    private FirmwareUsbDescriptor? _firmwareSerialDescriptor;

    private Mid360Feed? _mid360Feed;
    private Mid360Bridge? _mid360Bridge;
    private WslSubnetAlias? _activeWslLidarAlias;
    private string _mid360ActiveTargetHost = string.Empty;
    private int _mid360ActiveTargetPort;
    private string _mid360ActiveDistro = string.Empty;
    private string _mid360ProfileId = string.Empty;
    private string _mid360AutoWslHost = string.Empty;
    private bool _mid360HasExplicitTarget;

    private bool _sensorsEnabled;
    private bool _nativeRenderCameraActive;
    private string _cameraMode = "hikvision-u3v";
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
    public bool IsCameraBridgeEnabled { get { lock (_stateGate) return _sensorsEnabled; } }
    public Mid360Feed? Mid360Feed { get { lock (_stateGate) return _mid360Feed; } }

    public void SetNativeRenderCameraActive(bool active)
    {
        bool changed;
        lock (_stateGate)
        {
            changed = _nativeRenderCameraActive != active;
            _nativeRenderCameraActive = active;
            _cameraSource = active ? "render-shm" : "threejs-stream";
        }
        if (changed && !_disposed)
            ScheduleCameraLiveStatusBroadcast();
    }
    public Mid360Bridge? Mid360Bridge { get { lock (_stateGate) return _mid360Bridge; } }
    internal UsbIpServer? ActiveUsbIpServer { get { lock (_stateGate) return _usbIpServer; } }
    internal IPAddress? ActiveUsbIpBoundHost { get { lock (_stateGate) return _usbIpBoundHost; } }
    internal SensorRoute ActiveRoute { get { lock (_stateGate) return _activeRoute; } }
    internal string? ActiveWslKeepaliveDistro
    {
        get
        {
            lock (_stateGate)
                return _wslKeepalive is { HasExited: false } ka ? ka.Distro : null;
        }
    }

    private bool SupportsWsl => _testHooks?.ForceWslSupported ?? PlatformServices.Current.SupportsWsl;
    private bool SupportsAutoMount => _testHooks?.ForceAutoMountSupported ?? SensorRoute.Supported;
    private bool ShouldUseWslKeepalive(string? distro) =>
        !_options.LoopbackOnly && SupportsWsl && !string.IsNullOrWhiteSpace(distro);

    public SensorsBridgeCoordinator(
        EngineCliOptions options,
        AssetSlotPaths assets,
        Action<string, string> logInfo,
        Action<string, string> logWarn,
        ControlLeaseManager? lease = null,
        Func<IClientMessenger?>? getMessenger = null,
        Func<string>? getProfileId = null)
        : this(options, assets, logInfo, logWarn, lease, testHooks: null, getMessenger: getMessenger, getProfileId: getProfileId)
    {
    }

    internal SensorsBridgeCoordinator(
        EngineCliOptions options,
        AssetSlotPaths assets,
        Action<string, string> logInfo,
        Action<string, string> logWarn,
        ControlLeaseManager? lease,
        SensorsBridgeTestHooks? testHooks,
        Func<IClientMessenger?>? getMessenger = null,
        Func<string>? getProfileId = null)
    {
        _options = options;
        _assets = assets;
        var paths = UserDataPaths.Resolve(cliConfigDir: options.ConfigDir, cliLogDir: options.LogDir);
        _appRoot = paths.AppRootDir;
        _settingsFilePath = paths.SettingsFilePath;
        _logInfo = logInfo;
        _logWarn = logWarn;
        _lease = lease;
        _getMessenger = getMessenger;
        _getProfileId = getProfileId;
        _testHooks = testHooks;
        LoadSensorSettingsFromDisk();
        _sensorSettings.Normalize();
        _cameraStream = new CameraStream { Settings = _sensorSettings.ToCameraSettings() };
        _cameraStream.Changed += OnCameraStreamChanged;
        _cameraBridge = new IndustrialCameraBridge(_cameraStream);
    }

    private void LoadSensorSettingsFromDisk()
    {
        if (string.IsNullOrWhiteSpace(_settingsFilePath) || !File.Exists(_settingsFilePath))
            return;

        try
        {
            var json = File.ReadAllText(_settingsFilePath);
            if (string.IsNullOrWhiteSpace(json)) return;
            var root = JsonNode.Parse(json) as JsonObject;
            var sensorsNode = root?["Sensors"] ?? root?["sensors"];
            if (sensorsNode is null) return;

            var loaded = sensorsNode.Deserialize<SensorSettings>(SettingsReadOptions);
            if (loaded is null) return;
            loaded.Normalize();

            _sensorSettings.SerialEnabled = loaded.SerialEnabled;
            _sensorSettings.CameraEnabled = loaded.CameraEnabled;
            _sensorSettings.LidarEnabled = loaded.LidarEnabled;
            _sensorSettings.WslDistro = loaded.WslDistro;
            _sensorSettings.CameraProtocol = loaded.CameraProtocol;
            _sensorSettings.CameraWidth = loaded.CameraWidth;
            _sensorSettings.CameraHeight = loaded.CameraHeight;
            _sensorSettings.CameraFps = loaded.CameraFps;
            _sensorSettings.CameraExposureUs = loaded.CameraExposureUs;
            _sensorSettings.CameraGainDb = loaded.CameraGainDb;
            _sensorSettings.HikModel = loaded.HikModel;
            _sensorSettings.HikSerial = loaded.HikSerial;
            _sensorSettings.HikDeviceUserId = loaded.HikDeviceUserId;
            _sensorSettings.UvcProduct = loaded.UvcProduct;
            _sensorSettings.UvcVidPid = loaded.UvcVidPid;
            _sensorSettings.UvcSerial = loaded.UvcSerial;
            _sensorSettings.UvcSymlink = loaded.UvcSymlink;
            _sensorSettings.SerialVidPid = loaded.SerialVidPid;
            _sensorSettings.SerialProduct = loaded.SerialProduct;
            _sensorSettings.SerialSerial = loaded.SerialSerial;
            _sensorSettings.SerialSymlink = loaded.SerialSymlink;
            _sensorSettings.LidarTarget = loaded.LidarTarget;
            _sensorSettings.LidarPortOffset = loaded.LidarPortOffset;
            _sensorSettings.LidarNoiseMm = loaded.LidarNoiseMm;

            _cameraMode = string.Equals(_sensorSettings.CameraProtocol, "Usb3Vision", StringComparison.OrdinalIgnoreCase)
                ? "hikvision-u3v"
                : "uvc-mjpeg";
            if (!string.IsNullOrWhiteSpace(_sensorSettings.WslDistro))
                _selectedWslDistro = _sensorSettings.WslDistro;
            if (!string.IsNullOrWhiteSpace(_sensorSettings.LidarTarget))
            {
                _mid360TargetHost = _sensorSettings.LidarTarget;
                _mid360HasExplicitTarget = !string.Equals(_sensorSettings.LidarTarget, "127.0.0.1", StringComparison.Ordinal);
            }
        }
        catch (Exception ex)
        {
            _logWarn("SENSORS", $"Failed to load persisted sensor settings from '{_settingsFilePath}': {ex.Message}");
        }
    }

    private SensorSettings CloneSensorSettingsLocked() => new()
    {
        SerialEnabled = _sensorSettings.SerialEnabled,
        CameraEnabled = _sensorSettings.CameraEnabled,
        LidarEnabled = _sensorSettings.LidarEnabled,
        WslDistro = _sensorSettings.WslDistro,
        CameraProtocol = _sensorSettings.CameraProtocol,
        CameraWidth = _sensorSettings.CameraWidth,
        CameraHeight = _sensorSettings.CameraHeight,
        CameraFps = _sensorSettings.CameraFps,
        CameraExposureUs = _sensorSettings.CameraExposureUs,
        CameraGainDb = _sensorSettings.CameraGainDb,
        HikModel = _sensorSettings.HikModel,
        HikSerial = _sensorSettings.HikSerial,
        HikDeviceUserId = _sensorSettings.HikDeviceUserId,
        UvcProduct = _sensorSettings.UvcProduct,
        UvcVidPid = _sensorSettings.UvcVidPid,
        UvcSerial = _sensorSettings.UvcSerial,
        UvcSymlink = _sensorSettings.UvcSymlink,
        SerialVidPid = _sensorSettings.SerialVidPid,
        SerialProduct = _sensorSettings.SerialProduct,
        SerialSerial = _sensorSettings.SerialSerial,
        SerialSymlink = _sensorSettings.SerialSymlink,
        LidarTarget = _sensorSettings.LidarTarget,
        LidarPortOffset = _sensorSettings.LidarPortOffset,
        LidarNoiseMm = _sensorSettings.LidarNoiseMm,
    };

    private void SaveSensorSettingsToDisk(SensorSettings snapshot)
    {
        if (string.IsNullOrWhiteSpace(_settingsFilePath))
            return;

        try
        {
            var dir = Path.GetDirectoryName(_settingsFilePath);
            if (!string.IsNullOrWhiteSpace(dir))
                Directory.CreateDirectory(dir);

            JsonObject root;
            if (File.Exists(_settingsFilePath))
            {
                var existing = File.ReadAllText(_settingsFilePath);
                if (string.IsNullOrWhiteSpace(existing))
                {
                    root = new JsonObject();
                }
                else if (JsonNode.Parse(existing) is JsonObject parsed)
                {
                    root = parsed;
                }
                else
                {
                    return;
                }
            }
            else
            {
                root = new JsonObject();
            }

            root["Sensors"] = JsonSerializer.SerializeToNode(snapshot, SettingsReadOptions);
            var tmpPath = $"{_settingsFilePath}.{Guid.NewGuid():N}.tmp";
            File.WriteAllText(tmpPath, root.ToJsonString(SettingsWriteOptions));
            File.Move(tmpPath, _settingsFilePath, overwrite: true);
        }
        catch (Exception ex)
        {
            _logWarn("SENSORS", $"Failed to persist sensor settings to '{_settingsFilePath}': {ex.Message}");
        }
    }

    private void WithCameraStreamEventsSuppressed(Action action)
    {
        Interlocked.Increment(ref _suppressCameraStreamEvents);
        try
        {
            action();
        }
        finally
        {
            Interlocked.Decrement(ref _suppressCameraStreamEvents);
        }
    }

    private void OnCameraStreamChanged()
    {
        if (_disposed || Volatile.Read(ref _suppressCameraStreamEvents) > 0)
            return;

        var streamSettings = _cameraStream.Settings;
        lock (_stateGate)
        {
            if (_disposed) return;
            _sensorSettings.UpdateCameraSettings(streamSettings);
        }

        Interlocked.Increment(ref _cameraLiveRevision);
        CameraConfigChanged?.Invoke();
        ScheduleCameraLiveStatusBroadcast();
    }

    private void ScheduleCameraLiveStatusBroadcast()
    {
        lock (_cameraNotifyGate)
        {
            if (_disposed || _cameraBroadcastScheduled) return;
            _cameraBroadcastScheduled = true;
            _cameraBroadcastTimer ??= new Timer(OnCameraBroadcastTimerFired, null, Timeout.Infinite, Timeout.Infinite);
            try
            {
                _cameraBroadcastTimer.Change(CameraLiveBroadcastCoalesceMs, Timeout.Infinite);
            }
            catch (ObjectDisposedException)
            {
                _cameraBroadcastScheduled = false;
            }
        }
    }

    private void OnCameraBroadcastTimerFired(object? state)
    {
        if (_disposed) return;
        _ = Task.Run(FlushCameraLiveStatusBroadcastAsync);
    }

    private async Task FlushCameraLiveStatusBroadcastAsync()
    {
        while (!_disposed)
        {
            var status = GetStatus();
            var sentRevision = status.CameraLiveSettings?.Revision ?? 0;

            try
            {
                StatusChanged?.Invoke(status);
            }
            catch (Exception ex)
            {
                _logWarn("SENSORS", $"Camera live status listener failed: {ex.Message}");
            }

            var messenger = _getMessenger?.Invoke();
            if (messenger is not null && !_disposed)
            {
                try
                {
                    await messenger.BroadcastAsync("sensors.status", status, ct: _disposeCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) { return; }
                catch (ObjectDisposedException) { return; }
                catch (Exception ex)
                {
                    _logWarn("SENSORS", $"Camera live status broadcast failed: {ex.Message}");
                }
            }

            lock (_cameraNotifyGate)
            {
                if (_disposed || Volatile.Read(ref _cameraLiveRevision) <= sentRevision)
                {
                    _cameraBroadcastScheduled = false;
                    return;
                }
            }

            try
            {
                await Task.Delay(CameraLiveBroadcastCoalesceMs, _disposeCts.Token).ConfigureAwait(false);
            }
            catch (OperationCanceledException) { return; }
            catch (ObjectDisposedException) { return; }
        }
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
        int measuredLidarScanHz = mid360Bridge is not null
            ? (int)Math.Round(mid360Bridge.MeasuredScanHz)
            : 0;
        int measuredLidarImuHz = mid360Bridge is not null
            ? (int)Math.Round(mid360Bridge.MeasuredImuHz)
            : 0;

        lock (_stateGate)
        {
            var measuredFps = camStats.MeasuredFps > 0
                ? camStats.MeasuredFps
                : _cameraStream.MeasuredFps;
            var targetFps = streamSettings.Fps;
            var effectiveWidth = streamSettings.Width > 0 ? streamSettings.Width : camStats.LastWidth;
            var effectiveHeight = streamSettings.Height > 0 ? streamSettings.Height : camStats.LastHeight;
            var cameraLiveSettings = new CameraLiveSettingsDto(
                Width: streamSettings.Width,
                Height: streamSettings.Height,
                FrameRate: targetFps,
                ExposureUs: Math.Round(streamSettings.ExposureUs, 2),
                GainDb: Math.Round(streamSettings.GainDb, 2),
                AutoExposure: _cameraStream.AutoExposure,
                Streaming: _cameraStream.Streaming,
                Revision: Volatile.Read(ref _cameraLiveRevision));

            var usbIp = _usbIpServer;
            var uvcId = UvcIdentity.FromSettings(_sensorSettings);
            var u3vId = U3vIdentity.FromSettings(_sensorSettings);
            var serialId = SerialIdentity.FromSettings(_sensorSettings, _firmwareSerialDescriptor);
            var isU3v = string.Equals(_cameraMode, "hikvision-u3v", StringComparison.OrdinalIgnoreCase);
            var serialAttached = usbIp?.SerialAttached == true;
            var serialRates = _trafficMeter.UpdateSerial(usbIp is not null ? usbIp.SerialActivity : []);
            var serialNodesActive = _options.LoopbackOnly || serialAttached;
            var serialNodes = serialNodesActive
                ? serialRates.Select((r, idx) => new SensorSerialNodeInfoDto(
                    BoardName: r.Board,
                    PeripheralName: r.Name,
                    DevicePath: idx < _serialMount.Symlinks.Count && !string.IsNullOrEmpty(_serialMount.Symlinks[idx])
                        ? _serialMount.Symlinks[idx]
                        : (idx < _serialMount.Nodes.Count && !string.IsNullOrEmpty(_serialMount.Nodes[idx])
                            ? _serialMount.Nodes[idx]
                            : $"/dev/ttyACM{idx}"),
                    Opened: r.Open,
                    TxBytesPerSec: Math.Round(r.FromBoardBytesPerSec, 1),
                    RxBytesPerSec: Math.Round(r.ToBoardBytesPerSec, 1))).ToArray()
                : [];
            var cameraActive = _sensorsEnabled && (_options.LoopbackOnly
                ? _cameraMount.Mounted
                : (usbIp?.CameraAttached == true));
            var cameraNodes = cameraActive
                ? (_cameraMount.Symlinks.Count > 0
                    ? _cameraMount.Symlinks
                    : (_cameraMount.Nodes.Count > 0
                        ? _cameraMount.Nodes
                        : (IReadOnlyList<string>)[isU3v ? "usb3-vision" : "/dev/video0"]))
                : [];

            return new SensorsBridgeStatusDto(
                Enabled: _sensorsEnabled,
                UsbipPort: usbIp?.Port ?? 0,
                UsbipListening: usbIp is not null,
                CameraMode: _cameraMode,
                CameraWidth: effectiveWidth,
                CameraHeight: effectiveHeight,
                CameraFps: targetFps,
                CameraSource: _cameraSource,
                CameraBandwidthMbps: camStats.BandwidthMbps,
                CdcSerialAttached: serialAttached,
                Mid360UdpEnabled: _mid360UdpEnabled && _mid360Bridge is not null
                    && (!ShouldUseWslKeepalive(_selectedWslDistro) || _mid360ActiveDistro == _selectedWslDistro),
                Mid360TargetHost: _mid360TargetHost,
                Mid360TargetPort: _mid360TargetPort,
                Mid360PointsPerSec: measuredMid360PtsPerSec,
                SelectedWslDistro: _selectedWslDistro,
                AvailableWslDistros: _availableWslDistros,
                LastError: _sensorsLastError,
                CdcSerialEnabled: _cdcSerialEnabled,
                CameraExposureMs: Math.Round(streamSettings.ExposureUs / 1000.0, 2),
                CameraGainDb: Math.Round(streamSettings.GainDb, 2),
                CameraNodes: cameraNodes,
                CameraVendorProduct: isU3v ? U3vIdentity.VidPidText : $"{uvcId.VendorId:x4}:{uvcId.ProductId:x4}",
                CameraModelName: isU3v ? u3vId.Model : uvcId.Product,
                CameraSerialNumber: isU3v ? u3vId.Serial : uvcId.Serial,
                CameraCustomName: isU3v ? u3vId.DeviceUserId : string.Empty,
                CameraDeviceName: isU3v ? U3vIdentity.Vendor : uvcId.Product,
                CameraSymlink: _sensorSettings.UvcSymlink,
                SerialNodes: serialNodes,
                SerialVendorProduct: $"{serialId.VendorId:x4}:{serialId.ProductId:x4}",
                SerialDeviceName: serialId.Product,
                SerialSerialNumber: serialId.Serial,
                SerialSymlink: _sensorSettings.SerialSymlink,
                LidarSourceIp: _mid360Bridge?.PrimarySourceAddress ?? string.Empty,
                LidarPointHz: measuredLidarScanHz,
                LidarImuHz: measuredLidarImuHz,
                LidarNoiseMm: Math.Round(_sensorSettings.LidarNoiseMm, 2),
                CameraLiveSettings: cameraLiveSettings,
                CameraMeasuredFps: Math.Round(measuredFps, 2),
                SavedCdcSerialEnabled: _sensorSettings.SerialEnabled,
                SavedCameraEnabled: _sensorSettings.CameraEnabled,
                SavedMid360UdpEnabled: _sensorSettings.LidarEnabled);
        }
    }

    /// <summary>
    /// Synchronously records the latest desired CDC serial channels and descriptor under _stateGate
    /// so concurrent async sync tasks always observe the newest Start/Stop intent.
    /// </summary>
    internal void SetDesiredCdcSerial(IReadOnlyList<CdcChannel>? channels, FirmwareUsbDescriptor? firmwareDescriptor = null)
    {
        if (_disposed) return;
        IReadOnlyList<CdcChannel> next = channels is { Count: > 0 } ? channels.ToArray() : [];
        lock (_stateGate)
        {
            if (_disposed) return;
            if (!_cdcChannels.SequenceEqual(next)) CancelReconnectLocked(LostDevice.Serial);
            _cdcChannels = next;
            _firmwareSerialDescriptor = firmwareDescriptor;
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
            if (!_cdcChannels.SequenceEqual(next)) CancelReconnectLocked(LostDevice.Serial);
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
                lock (_stateGate)
                {
                    _exportedSerialChannels = exported;
                    _exportedSerialIdentity = exported.Count > 0 ? serialId : null;
                    _exportedSerialSymlink = exported.Count > 0 ? _sensorSettings.SerialSymlink : string.Empty;
                    _trafficMeter.UpdateSerial(existingServer.SerialActivity);
                }
            }
            catch (ObjectDisposedException) { }
            return;
        }

        _ = Task.Run(async () =>
        {
            try { await SyncLatestCdcSerialAsync().ConfigureAwait(false); }
            catch (OperationCanceledException) { }
            catch (ObjectDisposedException) { }
            catch (Exception ex) { _logWarn("SENSORS", $"CDC serial bridge sync failed: {ex.Message}"); }
        });
    }

    public Task AttachCdcSerialAsync(
        IReadOnlyList<CdcChannel>? channels,
        FirmwareUsbDescriptor? firmwareDescriptor = null,
        CancellationToken ct = default)
    {
        if (_disposed) return Task.CompletedTask;
        SetDesiredCdcSerial(channels, firmwareDescriptor);
        return SyncLatestCdcSerialAsync(ct);
    }

    internal async Task SyncLatestCdcSerialAsync(CancellationToken ct = default)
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

            IReadOnlyList<CdcChannel> latestChannels;
            bool sensorsEnabled;
            bool cdcEnabled;
            string selectedDistro;
            int requestedPort;
            lock (_stateGate)
            {
                latestChannels = _cdcChannels;
                sensorsEnabled = _sensorsEnabled;
                cdcEnabled = _cdcSerialEnabled;
                selectedDistro = _selectedWslDistro;
                requestedPort = _usbIpServer?.Port ?? (_options.LoopbackOnly ? 0 : UsbIpServer.PreferredPort);
            }

            var wslKeepaliveLost = ConsumeWslKeepaliveLossUnlocked();
            var effectiveCdc = cdcEnabled ? latestChannels : [];
            if (!sensorsEnabled && effectiveCdc.Count == 0)
            {
                if (_usbIpServer is not null || HasAnyActiveMount())
                {
                    await DisposeUsbIpServerUnlockedAsync().ConfigureAwait(false);
                    await DetachActiveBusesParallelUnlockedAsync().ConfigureAwait(false);
                }
                SyncWslKeepaliveUnlocked(selectedDistro);
                return;
            }

            var (route, resolvedDistro, routeError) = await ResolveSensorRouteUnlockedAsync(selectedDistro, linkedCts.Token).ConfigureAwait(false);
            if (_disposed) return;

            if (effectiveCdc.Count > 0)
                EnsureWslKeepaliveStartedUnlocked(resolvedDistro);

            if (effectiveCdc.Count > 0 && _usbIpServer is null)
            {
                await EnsureUsbIpServerUnlockedAsync(route, resolvedDistro, requestedPort, forceRecreate: false).ConfigureAwait(false);
            }

            await SyncSerialExportUnlockedAsync(route, resolvedDistro, routeError, effectiveCdc, wslKeepaliveLost, linkedCts.Token).ConfigureAwait(false);
            SyncWslKeepaliveUnlocked(resolvedDistro);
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

        // An explicit configure supersedes any retry: it reconciles all three
        // peripherals using the latest channels and requested settings below.
        lock (_stateGate) CancelReconnectLocked(_pendingReconnect);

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
            SensorSettings settingsSnapshot;

            lock (_stateGate)
            {
                previousDistro = _selectedWslDistro;

                if (req.Enabled.HasValue)
                {
                    _sensorsEnabled = req.Enabled.Value;
                    _sensorSettings.CameraEnabled = req.Enabled.Value;
                }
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
                    _cameraSource = string.Equals(req.CameraSource, "render-shm", StringComparison.OrdinalIgnoreCase)
                        ? "render-shm"
                        : "threejs-stream";
                }
                if (req.SelectedWslDistro is not null)
                {
                    _selectedWslDistro = req.SelectedWslDistro.Trim();
                    _sensorSettings.WslDistro = _selectedWslDistro;
                }
                if (req.Mid360UdpEnabled.HasValue)
                {
                    _mid360UdpEnabled = req.Mid360UdpEnabled.Value;
                    _sensorSettings.LidarEnabled = req.Mid360UdpEnabled.Value;
                }
                if (req.Mid360TargetHost is not null)
                {
                    if (string.IsNullOrWhiteSpace(req.Mid360TargetHost))
                    {
                        _sensorSettings.LidarTarget = string.Empty;
                        _mid360HasExplicitTarget = false;
                        _mid360TargetHost = string.IsNullOrEmpty(_mid360AutoWslHost) ? "127.0.0.1" : _mid360AutoWslHost;
                    }
                    else if (SensorSettings.TryNormalizeIpv4(req.Mid360TargetHost, out var normIp))
                    {
                        _mid360TargetHost = normIp;
                        _sensorSettings.LidarTarget = normIp;
                        bool isAutoOrLoopback = string.Equals(normIp, "127.0.0.1", StringComparison.Ordinal)
                            || (!string.IsNullOrEmpty(_mid360AutoWslHost) && string.Equals(normIp, _mid360AutoWslHost, StringComparison.Ordinal));
                        _mid360HasExplicitTarget = !isAutoOrLoopback;
                    }
                }
                if (req.Mid360TargetPort is > 0 and <= 65535) _mid360TargetPort = req.Mid360TargetPort.Value;
                if (req.CdcSerialEnabled.HasValue)
                {
                    _cdcSerialEnabled = req.CdcSerialEnabled.Value;
                    _sensorSettings.SerialEnabled = req.CdcSerialEnabled.Value;
                }
                if (req.CameraExposureMs is > 0 and <= 1000 && double.IsFinite(req.CameraExposureMs.Value))
                    _sensorSettings.CameraExposureUs = req.CameraExposureMs.Value * 1000.0;
                if (req.CameraGainDb is >= 0 and <= 48 && double.IsFinite(req.CameraGainDb.Value))
                    _sensorSettings.CameraGainDb = req.CameraGainDb.Value;

                var isU3vMode = string.Equals(_cameraMode, "hikvision-u3v", StringComparison.OrdinalIgnoreCase);
                if (isU3vMode)
                {
                    if (req.CameraModelName is not null)
                        _sensorSettings.HikModel = SensorSettings.SanitizeAscii(req.CameraModelName, SensorSettings.DefaultHikModel, 63);
                    if (req.CameraSerialNumber is not null)
                        _sensorSettings.HikSerial = SensorSettings.SanitizeAscii(req.CameraSerialNumber, SensorSettings.DefaultHikSerial, 63);
                    if (req.CameraCustomName is not null)
                        _sensorSettings.HikDeviceUserId = SensorSettings.SanitizeOptionalAscii(req.CameraCustomName, 63);
                }
                else
                {
                    if (req.CameraVendorProduct is not null)
                    {
                        if (string.IsNullOrWhiteSpace(req.CameraVendorProduct))
                            _sensorSettings.UvcVidPid = SensorSettings.DefaultUvcVidPid;
                        else if (SensorSettings.TryParseVidPid(req.CameraVendorProduct, out var uvcVid, out var uvcPid))
                            _sensorSettings.UvcVidPid = SensorSettings.FormatVidPid(uvcVid, uvcPid);
                    }
                    if (req.CameraDeviceName is not null)
                        _sensorSettings.UvcProduct = SensorSettings.SanitizeAscii(req.CameraDeviceName, SensorSettings.DefaultUvcProduct, 63);
                    else if (req.CameraModelName is not null)
                        _sensorSettings.UvcProduct = SensorSettings.SanitizeAscii(req.CameraModelName, SensorSettings.DefaultUvcProduct, 63);
                    if (req.CameraSerialNumber is not null)
                        _sensorSettings.UvcSerial = SensorSettings.SanitizeAscii(req.CameraSerialNumber, SensorSettings.DefaultUvcSerial, 63);
                    if (req.CameraCustomName is not null)
                        _sensorSettings.HikDeviceUserId = SensorSettings.SanitizeOptionalAscii(req.CameraCustomName, 63);
                }
                if (req.CameraSymlink is not null && SensorSettings.TryNormalizeLinuxSymlink(req.CameraSymlink, out var normCamLink))
                    _sensorSettings.UvcSymlink = normCamLink;

                if (req.SerialVendorProduct is not null)
                {
                    if (string.IsNullOrWhiteSpace(req.SerialVendorProduct))
                        _sensorSettings.SerialVidPid = string.Empty;
                    else if (SensorSettings.TryParseVidPid(req.SerialVendorProduct, out var serVid, out var serPid))
                        _sensorSettings.SerialVidPid = SensorSettings.FormatVidPid(serVid, serPid);
                }
                if (req.SerialDeviceName is not null)
                    _sensorSettings.SerialProduct = SensorSettings.SanitizeOptionalAscii(req.SerialDeviceName, 63);
                if (req.SerialSerialNumber is not null)
                    _sensorSettings.SerialSerial = SensorSettings.SanitizeOptionalAscii(req.SerialSerialNumber, 63);
                if (req.SerialSymlink is not null && SensorSettings.TryNormalizeLinuxSymlink(req.SerialSymlink, out var normSerLink))
                    _sensorSettings.SerialSymlink = normSerLink;

                if (req.LidarNoiseMm.HasValue && double.IsFinite(req.LidarNoiseMm.Value) && req.LidarNoiseMm.Value >= 0)
                    _sensorSettings.LidarNoiseMm = (float)Math.Clamp(req.LidarNoiseMm.Value, 0.0, SensorSettings.MaxLidarNoiseMm);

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
                settingsSnapshot = CloneSensorSettingsLocked();
            }

            SaveSensorSettingsToDisk(settingsSnapshot);

            WithCameraStreamEventsSuppressed(() =>
            {
                _cameraStream.Update(s => s with
                {
                    Width = width,
                    Height = height,
                    Fps = fps,
                    ExposureUs = _sensorSettings.CameraExposureUs,
                    GainDb = _sensorSettings.CameraGainDb
                });
                // Sync UVC default size BEFORE enabling streaming (UvcDevice.SyncDefaultSize skips when Streaming == true).
                if (!enabled)
                    _cameraStream.SetStreaming(false);
            });

            var wslKeepaliveLost = ConsumeWslKeepaliveLossUnlocked();
            var distroChanged = !string.Equals(previousDistro, selectedDistro, StringComparison.Ordinal);
            var effectiveCdc = cdcEnabled ? cdcChannels : [];
            var anyWslWanted = enabled || effectiveCdc.Count > 0 || mid360Enabled;
            SensorRoute route;
            string? routeError = null;
            if (anyWslWanted)
            {
                (route, selectedDistro, routeError) = await ResolveSensorRouteUnlockedAsync(selectedDistro, linkedCts.Token).ConfigureAwait(false);
            }
            else
            {
                route = SensorRoute.Local;
            }

            if (_disposed) return;

            if (anyWslWanted)
                EnsureWslKeepaliveStartedUnlocked(selectedDistro);

            var needUsbIp = enabled || effectiveCdc.Count > 0;

            if (needUsbIp)
            {
                try
                {
                    var explicitPortChanged = req.UsbipPort.HasValue
                        && _usbIpServer is not null
                        && req.UsbipPort.Value > 0
                        && _usbIpServer.Port != req.UsbipPort.Value;
                    var expectedBindHost = IPAddress.Loopback;
                    var hostChanged = _usbIpBoundHost is not null && !_usbIpBoundHost.Equals(expectedBindHost);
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
                        routeError,
                        wslKeepaliveLost,
                        linkedCts.Token).ConfigureAwait(false);

                    // In live USB/IP mode, let U3vDevice (AcquisitionStart) or UvcDevice (VS transfer) toggle
                    // CameraStream.Streaming on demand so idle camera bridges do not burn CPU decoding frames.
                    // In loopback-only test mode (no USB/IP consumer), mirror enabled directly.
                    WithCameraStreamEventsSuppressed(() =>
                    {
                        if (!enabled)
                            _cameraStream.SetStreaming(false);
                        else if (_options.LoopbackOnly)
                            _cameraStream.SetStreaming(true);
                    });

                    if (_disposed) return;
                    await SyncSerialExportUnlockedAsync(route, selectedDistro, routeError, effectiveCdc, wslKeepaliveLost, linkedCts.Token).ConfigureAwait(false);
                }
                catch (OperationCanceledException) when (_disposed)
                {
                    return;
                }
                catch (Exception ex)
                {
                    await DisposeUsbIpServerUnlockedAsync().ConfigureAwait(false);
                    await DetachActiveBusesParallelUnlockedAsync().ConfigureAwait(false);
                    lock (_stateGate)
                    {
                        _sensorsEnabled = false;
                        _sensorsLastError = ex.Message;
                    }
                    WithCameraStreamEventsSuppressed(() => _cameraStream.SetStreaming(false));
                    _logWarn("SENSORS", $"USB/IP server start failed: {ex.Message}");
                }
            }
            else if (_usbIpServer is not null || HasAnyActiveMount())
            {
                await DisposeUsbIpServerUnlockedAsync().ConfigureAwait(false);
                await DetachActiveBusesParallelUnlockedAsync().ConfigureAwait(false);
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

            if (_disposed) return;
            SyncWslKeepaliveUnlocked(selectedDistro);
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
        CameraConfigChanged?.Invoke();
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

    private async Task<(SensorRoute Route, string SelectedDistro, string? RouteError)> ResolveSensorRouteUnlockedAsync(string selectedDistro, CancellationToken ct)
    {
        if (_options.LoopbackOnly || !SupportsAutoMount)
        {
            lock (_stateGate)
            {
                _activeRoute = SensorRoute.Local;
                _activeRouteDistro = selectedDistro;
                _hasCachedRoute = false;
            }
            return (SensorRoute.Local, selectedDistro, null);
        }

        if (!SupportsWsl)
        {
            lock (_stateGate)
            {
                _activeRoute = SensorRoute.Local;
                _activeRouteDistro = string.Empty;
                _hasCachedRoute = false;
            }
            return (SensorRoute.Local, string.Empty, null);
        }

        if (string.IsNullOrWhiteSpace(selectedDistro))
        {
            try
            {
                var distros = await SensorRoute.ListDistrosAsync(ct).ConfigureAwait(false);
                if (distros.Count > 0)
                {
                    selectedDistro = distros[0];
                    lock (_stateGate)
                    {
                        _availableWslDistros = distros;
                        if (string.IsNullOrWhiteSpace(_selectedWslDistro))
                        {
                            _selectedWslDistro = selectedDistro;
                            _sensorSettings.WslDistro = selectedDistro;
                        }
                    }
                }
            }
            catch { }
        }

        if (string.IsNullOrWhiteSpace(selectedDistro))
        {
            lock (_stateGate)
            {
                _activeRoute = SensorRoute.Local;
                _activeRouteDistro = string.Empty;
                _hasCachedRoute = false;
            }
            return (SensorRoute.Local, string.Empty, null);
        }

        lock (_stateGate)
        {
            if (_hasCachedRoute
                && string.Equals(_activeRouteDistro, selectedDistro, StringComparison.Ordinal)
                && _wslKeepalive is not { HasExited: true })
                return (_activeRoute, selectedDistro, null);
        }

        Exception? lastErr = null;
        for (int attempt = 0; attempt < 2; attempt++)
        {
            try
            {
                var detected = _testHooks?.DetectRouteAsync is { } detect
                    ? await detect(selectedDistro, ct).ConfigureAwait(false)
                    : await SensorRoute.DetectAsync(selectedDistro, ct).ConfigureAwait(false);
                lock (_stateGate)
                {
                    _activeRoute = detected;
                    _activeRouteDistro = selectedDistro;
                    _hasCachedRoute = true;
                }
                _logInfo("SENSORS", $"Resolved WSL2 sensor route for '{selectedDistro}': host={detected.Host}, client={detected.Client}");
                return (detected, selectedDistro, null);
            }
            catch (OperationCanceledException) when (ct.IsCancellationRequested)
            {
                throw;
            }
            catch (Exception ex)
            {
                lastErr = ex;
                // Cold-booting a stopped WSL2 VM can exceed the first 3.5s probe timeout; retry once.
                if (attempt == 0)
                    await Task.Delay(500, ct).ConfigureAwait(false);
            }
        }

        var routeError = $"WSL2 route detection failed for '{selectedDistro}': {lastErr?.Message ?? "unable to determine WSL2 IPv4 route"}";
        _logWarn("SENSORS", $"{routeError}; skipping reverse auto-mount instead of falling back to 127.0.0.1.");
        lock (_stateGate)
        {
            _activeRoute = SensorRoute.Local;
            _activeRouteDistro = string.Empty;
            _hasCachedRoute = false;
            _sensorsLastError = routeError;
        }
        return (SensorRoute.Local, selectedDistro, routeError);
    }

    private async Task EnsureUsbIpServerUnlockedAsync(SensorRoute route, string selectedDistro, int requestedPort, bool forceRecreate)
    {
        if (forceRecreate && _usbIpServer is not null)
        {
            await DisposeUsbIpServerUnlockedAsync().ConfigureAwait(false);
            await DetachActiveBusesParallelUnlockedAsync().ConfigureAwait(false);
        }

        if (_usbIpServer is not null)
            return;

        var bindHost = IPAddress.Loopback;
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
            created.ImportDisconnected += OnImportDisconnected;
            _usbIpServer = created;
            _usbIpBoundHost = bindHost;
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
            _exportedUvcIdentity = null;
            _exportedU3vIdentity = null;
            _exportedCameraSymlink = string.Empty;
            _exportedUvcCustomSize = default;
            _exportedSerialChannels = [];
            _exportedSerialIdentity = null;
            _exportedSerialSymlink = string.Empty;
            _trafficMeter.UpdateSerial([]);
        }

        if (stale is not null)
        {
            stale.ImportDisconnected -= OnImportDisconnected;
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
        string? routeError,
        bool wslKeepaliveLost,
        CancellationToken ct)
    {
        var server = _usbIpServer;
        if (server is null) return;

        if (!enabled)
        {
            if (_exportedCameraProtocol.HasValue || HasActiveMount(_cameraMount))
            {
                // Close server-side UsbDevice FIRST so vhci_hcd drops the socket immediately before --detach runs.
                server.SetCamera(null, desiredProtocol);
                lock (_stateGate)
                {
                    _exportedCameraProtocol = null;
                    _exportedUvcIdentity = null;
                    _exportedU3vIdentity = null;
                    _exportedCameraSymlink = string.Empty;
                    _exportedUvcCustomSize = default;
                }
                await DetachBusUnlockedAsync(_cameraMount, SensorRoute.CameraBus).ConfigureAwait(false);
            }
            return;
        }

        UvcIdentity uvcId;
        U3vIdentity u3vId;
        string symlink;
        lock (_stateGate)
        {
            uvcId = UvcIdentity.FromSettings(_sensorSettings);
            u3vId = U3vIdentity.FromSettings(_sensorSettings);
            symlink = desiredProtocol == CameraProtocol.Uvc ? _sensorSettings.UvcSymlink : string.Empty;
        }
        var customSize = desiredProtocol == CameraProtocol.Uvc && !UsbIpServer.IsStandardUvcPreset(width, height)
            ? (width, height)
            : (0, 0);

        var effectiveDistro = SupportsWsl ? selectedDistro : null;
        var canAutoMount = !_options.LoopbackOnly
            && SupportsAutoMount
            && (!SupportsWsl || !string.IsNullOrWhiteSpace(effectiveDistro));

        // If TCP attachment was dropped externally (e.g., WSL2 restart), clear stale mount state so we remount.
        bool staleMountDropped = false;
        if (canAutoMount)
        {
            lock (_stateGate)
            {
                if (_cameraMount.Mounted && !server.CameraAttached)
                {
                    ClearMountStateLocked(_cameraMount);
                    staleMountDropped = true;
                }
            }
            if (staleMountDropped)
                _logWarn("SENSORS", $"USB/IP camera mount on bus {SensorRoute.CameraBus} lost TCP attachment; remounting.");
        }

        var protocolChanged = _exportedCameraProtocol.HasValue && _exportedCameraProtocol.Value != desiredProtocol;
        var identityChanged = _exportedCameraProtocol.HasValue && (desiredProtocol == CameraProtocol.Usb3Vision
            ? _exportedU3vIdentity != u3vId
            : _exportedUvcIdentity != uvcId);
        var symlinkChanged = _exportedCameraProtocol.HasValue
            && !string.Equals(_exportedCameraSymlink, symlink, StringComparison.Ordinal);
        var customSizeChanged = _exportedCameraProtocol.HasValue
            && desiredProtocol == CameraProtocol.Uvc
            && _exportedUvcCustomSize != customSize;
        var distroChanged = HasActiveMountOnDifferentDistro(_cameraMount, effectiveDistro);
        var needsReexport = !_exportedCameraProtocol.HasValue
            || protocolChanged
            || identityChanged
            || symlinkChanged
            || customSizeChanged
            || (wslKeepaliveLost && _exportedCameraProtocol.HasValue);

        if (needsReexport || distroChanged)
        {
            if (HasActiveMount(_cameraMount))
            {
                server.SetCamera(null, desiredProtocol);
                lock (_stateGate)
                {
                    _exportedCameraProtocol = null;
                    _exportedUvcIdentity = null;
                    _exportedU3vIdentity = null;
                    _exportedCameraSymlink = string.Empty;
                    _exportedUvcCustomSize = default;
                }
                await DetachBusUnlockedAsync(_cameraMount, SensorRoute.CameraBus).ConfigureAwait(false);
                needsReexport = true;
            }
        }

        if (needsReexport)
        {
            server.SetCamera(_cameraStream, desiredProtocol, uvcId, u3vId);
            lock (_stateGate)
            {
                _exportedCameraProtocol = desiredProtocol;
                _exportedUvcIdentity = desiredProtocol == CameraProtocol.Uvc ? uvcId : null;
                _exportedU3vIdentity = desiredProtocol == CameraProtocol.Usb3Vision ? u3vId : null;
                _exportedCameraSymlink = symlink;
                _exportedUvcCustomSize = customSize;
            }
        }
        else if (desiredProtocol == CameraProtocol.Uvc)
        {
            WithCameraStreamEventsSuppressed(() =>
            {
                bool wasStreaming = _cameraStream.Streaming;
                if (wasStreaming) _cameraStream.SetStreaming(false);
                server.SyncUvcDefaultSize(width, height, fps);
                if (wasStreaming) _cameraStream.SetStreaming(true);
            });
        }

        bool isMounted;
        lock (_stateGate) isMounted = _cameraMount.Mounted;

        if (needsReexport || distroChanged || staleMountDropped || (canAutoMount && !isMounted))
        {
            var boundHost = _usbIpBoundHost ?? IPAddress.Loopback;
            var cameraModeLabel = desiredProtocol == CameraProtocol.Usb3Vision ? "hikvision-u3v" : "uvc-mjpeg";
            _logInfo("SENSORS", $"Sensor bridge enabled: usbip={boundHost}:{server.Port}, mode={cameraModeLabel}, size={width}x{height}@{fps}fps");
        }

        if (!isMounted)
        {
            var protocolName = desiredProtocol == CameraProtocol.Usb3Vision ? "u3v" : "uvc";
            await MountBusUnlockedAsync(
                _cameraMount,
                SensorRoute.CameraBus,
                protocolName,
                symlink,
                route,
                routeError,
                server,
                effectiveDistro,
                ct).ConfigureAwait(false);
        }
    }

    private async Task SyncSerialExportUnlockedAsync(
        SensorRoute route,
        string selectedDistro,
        string? routeError,
        IReadOnlyList<CdcChannel> effectiveCdc,
        bool wslKeepaliveLost,
        CancellationToken ct)
    {
        var server = _usbIpServer;
        if (server is null) return;

        var effectiveDistro = SupportsWsl ? selectedDistro : null;

        if (effectiveCdc.Count == 0)
        {
            if (HasActiveMount(_serialMount) || _exportedSerialChannels.Count > 0)
            {
                // Close server-side SerialDevice FIRST so vhci_hcd drops the socket immediately before --detach runs.
                server.SetSerial([]);
                lock (_stateGate)
                {
                    _exportedSerialChannels = [];
                    _exportedSerialIdentity = null;
                    _exportedSerialSymlink = string.Empty;
                    _trafficMeter.UpdateSerial([]);
                }
                await DetachBusUnlockedAsync(_serialMount, SensorRoute.SerialBus).ConfigureAwait(false);
            }
            return;
        }

        SerialIdentity serialId;
        string serialSymlink;
        lock (_stateGate)
        {
            serialId = SerialIdentity.FromSettings(_sensorSettings, _firmwareSerialDescriptor);
            serialSymlink = _sensorSettings.SerialSymlink;
        }

        var canAutoMount = !_options.LoopbackOnly
            && SupportsAutoMount
            && (!SupportsWsl || !string.IsNullOrWhiteSpace(effectiveDistro));

        // If TCP attachment was dropped externally (e.g., WSL2 restart), clear stale mount state so we remount.
        if (canAutoMount)
        {
            bool staleSerialDropped = false;
            lock (_stateGate)
            {
                if (_serialMount.Mounted && !server.SerialAttached)
                {
                    ClearMountStateLocked(_serialMount);
                    staleSerialDropped = true;
                }
            }
            if (staleSerialDropped)
                _logWarn("SENSORS", $"USB/IP serial mount on bus {SensorRoute.SerialBus} lost TCP attachment; remounting.");
        }

        var channelsChanged = !_exportedSerialChannels.SequenceEqual(effectiveCdc);
        var identityChanged = _exportedSerialChannels.Count > 0 && _exportedSerialIdentity != serialId;
        var symlinkChanged = _exportedSerialChannels.Count > 0
            && !string.Equals(_exportedSerialSymlink, serialSymlink, StringComparison.Ordinal);
        var distroChanged = HasActiveMountOnDifferentDistro(_serialMount, effectiveDistro);
        var needsReexport = channelsChanged
            || identityChanged
            || symlinkChanged
            || distroChanged
            || (wslKeepaliveLost && _exportedSerialChannels.Count > 0);

        if (needsReexport)
        {
            if (HasActiveMount(_serialMount) || wslKeepaliveLost)
            {
                server.SetSerial([]);
                lock (_stateGate)
                {
                    _exportedSerialChannels = [];
                    _exportedSerialIdentity = null;
                    _exportedSerialSymlink = string.Empty;
                    _trafficMeter.UpdateSerial([]);
                }
                if (HasActiveMount(_serialMount))
                    await DetachBusUnlockedAsync(_serialMount, SensorRoute.SerialBus).ConfigureAwait(false);
            }

            server.SetSerial(effectiveCdc, serialId);
            lock (_stateGate)
            {
                _exportedSerialChannels = effectiveCdc.ToArray();
                _exportedSerialIdentity = serialId;
                _exportedSerialSymlink = serialSymlink;
                _trafficMeter.UpdateSerial(server.SerialActivity);
            }
        }

        bool isMounted;
        lock (_stateGate) isMounted = _serialMount.Mounted;

        if (!isMounted)
        {
            await MountBusUnlockedAsync(
                _serialMount,
                SensorRoute.SerialBus,
                "serial",
                serialSymlink,
                route,
                routeError,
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
        string? routeError,
        UsbIpServer server,
        string? effectiveDistro,
        CancellationToken ct)
    {
        if (_options.LoopbackOnly || !SupportsAutoMount)
            return;

        if (SupportsWsl && string.IsNullOrWhiteSpace(effectiveDistro))
            return;

        if (SupportsWsl && !string.IsNullOrWhiteSpace(routeError))
        {
            lock (_stateGate) _sensorsLastError = routeError;
            return;
        }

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
            var (exit, stdout, stderr) = _testHooks?.RunMountCommandAsync is { } runMount
                ? await runMount(spec, server, route, ct).ConfigureAwait(false)
                : (spec.IsReverse
                    ? await SensorRoute.RunReverseAttachAsync(
                        spec,
                        (listenPort, token) => server.ConnectReverseAsync(route.Client, listenPort, token),
                        25000,
                        ct).ConfigureAwait(false)
                    : await SensorRoute.RunCommandAsync(spec, 25000, ct).ConfigureAwait(false));

            if (TryParseAttachJson(stdout, out var ok, out var rhPort, out var nodes, out var symlinks, out var dialoutWarning, out var dialoutHint, out var errMsg))
            {
                if (ok)
                {
                    lock (_stateGate)
                    {
                        state.Mounted = true;
                        state.RhPort = rhPort;
                        state.Nodes = nodes;
                        state.Symlinks = symlinks;
                        state.DialoutWarning = dialoutWarning;
                        state.DialoutHint = dialoutHint;
                        state.MountedDistro = effectiveDistro;
                        state.MountedRoute = route;
                        state.ProtocolName = protocolName;
                    }
                    var nodeInfo = nodes.Count > 0 ? $", nodes=[{string.Join(", ", nodes)}]" : string.Empty;
                    _logInfo("SENSORS", $"USB/IP auto-mounted bus {bus} ({protocolName}) on rhport={rhPort?.ToString() ?? "?"}{nodeInfo} (distro={effectiveDistro ?? "linux-local"}).");
                    if (dialoutWarning && !string.IsNullOrWhiteSpace(dialoutHint))
                        _logWarn("SENSORS", $"USB/IP bus {bus} permission warning: {dialoutHint}");
                    return;
                }

                var detail = string.IsNullOrWhiteSpace(errMsg) ? "USB/IP attach returned ok=false." : errMsg;
                lock (_stateGate) _sensorsLastError = detail;
                _logWarn("SENSORS", $"USB/IP auto-mount bus {bus} failed: {detail}");
                return;
            }

            if (exit == 0)
            {
                lock (_stateGate)
                {
                    state.Mounted = true;
                    state.MountedDistro = effectiveDistro;
                    state.MountedRoute = route;
                    state.ProtocolName = protocolName;
                }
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

    private Task DetachActiveBusesParallelUnlockedAsync(int timeoutMs = 7500) =>
        Task.WhenAll(
            DetachBusUnlockedAsync(_cameraMount, SensorRoute.CameraBus, timeoutMs),
            DetachBusUnlockedAsync(_serialMount, SensorRoute.SerialBus, timeoutMs));

    private async Task DetachBusUnlockedAsync(BusMountState state, string bus, int timeoutMs = 7500)
    {
        bool wasActive;
        int? rhPort;
        IReadOnlyList<string> symlinks;
        string? distro;
        SensorRoute? route;
        lock (_stateGate)
        {
            wasActive = state.HasActiveMount;
            rhPort = state.RhPort;
            symlinks = state.Symlinks;
            distro = state.MountedDistro;
            route = state.MountedRoute;
            ClearMountStateLocked(state);
        }

        if (!wasActive || _options.LoopbackOnly || !SupportsAutoMount || route is null)
            return;

        if (SupportsWsl && string.IsNullOrWhiteSpace(distro))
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
            using var detachCts = new CancellationTokenSource(TimeSpan.FromMilliseconds(timeoutMs + 500));
            var (exit, stdout, stderr) = _testHooks?.RunDetachCommandAsync is { } runDetach
                ? await runDetach(spec, timeoutMs, detachCts.Token).ConfigureAwait(false)
                : await SensorRoute.RunCommandAsync(spec, timeoutMs, detachCts.Token).ConfigureAwait(false);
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

    // Only an engine-resolved address for the selected local WSL distribution is trusted.
    // An explicitly supplied non-loopback address always needs its own paired connection.
    internal static bool AllowsLidarTarget(IPAddress ip, string? localWslTarget, Func<IPAddress, bool> paired) =>
        IPAddress.IsLoopback(ip) || ip.ToString() == localWslTarget || paired(ip);

    internal async Task CloseUnpairedSensorsAsync()
    {
        await _sensorGate.WaitAsync();
        try
        {
            if (_mid360Bridge == null || !IPAddress.TryParse(_mid360ActiveTargetHost, out var ip)
                || AllowsLidarTarget(ip, _mid360AutoWslHost, _options.PairedPeer)) return;
            await ConfigureMid360BridgeUnlockedAsync(false, "", false, 0, "", "", SensorRoute.Local, CancellationToken.None);
        }
        finally { _sensorGate.Release(); }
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
                if (!_mid360HasExplicitTarget)
                    _mid360TargetHost = "127.0.0.1";
                _mid360AutoWslHost = string.Empty;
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
        WslSubnetAlias? existingAlias;
        lock (_stateGate) existingAlias = _activeWslLidarAlias;
        if (existingAlias is not null
            && (!string.Equals(existingAlias.Distro, selectedDistro, StringComparison.Ordinal)
                || !SensorRoute.IsSameSlash24(route.Host, existingAlias.Address)))
        {
            await CleanupWslLidarAliasUnlockedAsync().ConfigureAwait(false);
            existingAlias = null;
        }

        IPAddress? effectiveWslTarget = null;
        if (!_options.LoopbackOnly
            && SupportsWsl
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
                        lock (_stateGate) _activeWslLidarAlias = createdAlias;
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
        var autoWslHost = !hasExplicitTarget ? effectiveWslTarget?.ToString() ?? string.Empty : string.Empty;
        if (!AllowsLidarTarget(targetIp, autoWslHost, _options.PairedPeer))
        {
            await ConfigureMid360BridgeUnlockedAsync(false, "", false, 0, "", "", SensorRoute.Local, ct);
            lock (_stateGate) _sensorsLastError = "MID-360 requires a paired LAN peer.";
            return;
        }

        var resolvedTargetText = targetIp.ToString();
        float noiseMm;
        lock (_stateGate)
        {
            noiseMm = _sensorSettings.LidarNoiseMm;
            if (_mid360Bridge is not null
                && string.Equals(_mid360ProfileId, profileId, StringComparison.Ordinal)
                && string.Equals(_mid360ActiveTargetHost, resolvedTargetText, StringComparison.Ordinal)
                && _mid360ActiveTargetPort == targetPort
                && _mid360AutoWslHost == autoWslHost
                && string.Equals(_mid360ActiveDistro, selectedDistro, StringComparison.Ordinal))
            {
                _mid360Bridge.NoiseMm = noiseMm;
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
                ephemeral: _options.LoopbackOnly || (_testHooks?.UseEphemeralMid360 ?? false),
                log: msg => _logWarn("MID360", msg),
                basePortOffset: _sensorSettings.LidarPortOffset,
                targetPointPort: targetPort,
                ownsSource: true,
                noiseMm: noiseMm, pairedOnly: true);

            lock (_stateGate)
            {
                _mid360Feed = feed;
                _mid360Bridge = bridge;
                _mid360ProfileId = profileId;
                _mid360TargetHost = resolvedTargetText;
                _mid360ActiveTargetHost = resolvedTargetText;
                _mid360ActiveTargetPort = targetPort;
                _mid360ActiveDistro = selectedDistro;
                _mid360AutoWslHost = autoWslHost;
            }

            _logInfo("MID360", $"MID-360 UDP bridge started: local={bridge.PrimarySourceAddress}:{bridge.PointPort} -> {targetIp}:{targetPort} (mounts={feed.Sensors.Count})");
        }
        catch (Exception ex)
        {
            lock (_stateGate) _sensorsLastError = ex.Message;
            _logWarn("MID360", $"MID-360 UDP bridge start failed: {ex.Message}");
        }
    }

    private async Task CleanupWslLidarAliasUnlockedAsync(int timeoutMs = 5000)
    {
        WslSubnetAlias? alias;
        lock (_stateGate)
        {
            alias = _activeWslLidarAlias;
            _activeWslLidarAlias = null;
        }
        if (alias is null) return;

        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromMilliseconds(timeoutMs));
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

    private bool HasActiveMount(BusMountState state)
    {
        lock (_stateGate) return state.HasActiveMount;
    }

    private bool HasAnyActiveMount()
    {
        lock (_stateGate) return _cameraMount.HasActiveMount || _serialMount.HasActiveMount;
    }

    private bool HasActiveMountOnDifferentDistro(BusMountState state, string? effectiveDistro)
    {
        lock (_stateGate)
            return state.HasActiveMount && !string.Equals(state.MountedDistro, effectiveDistro, StringComparison.Ordinal);
    }

    private static void ClearMountStateLocked(BusMountState state)
    {
        state.Mounted = false;
        state.RhPort = null;
        state.Nodes = [];
        state.Symlinks = [];
        state.DialoutWarning = false;
        state.DialoutHint = null;
        state.MountedDistro = null;
        state.MountedRoute = null;
        state.ProtocolName = null;
    }

    private bool ConsumeWslKeepaliveLossUnlocked()
    {
        IWslKeepaliveHandle? deadHandle = null;
        lock (_stateGate)
        {
            if (_wslKeepalive is { HasExited: true } dead)
                deadHandle = dead;
        }
        if (deadHandle is not null)
            OnWslKeepaliveUnexpectedExit(deadHandle);

        lock (_stateGate)
        {
            var lost = _wslKeepaliveLost;
            _wslKeepaliveLost = false;
            return lost;
        }
    }

    private void EnsureWslKeepaliveStartedUnlocked(string distro)
    {
        if (_disposed || !ShouldUseWslKeepalive(distro))
            return;

        IWslKeepaliveHandle? existingDead = null;
        lock (_stateGate)
        {
            if (_wslKeepalive is not null)
            {
                if (!_wslKeepalive.HasExited)
                    return;
                existingDead = _wslKeepalive;
                _wslKeepalive = null;
            }
        }
        DisposeKeepaliveSafe(existingDead);
        StartWslKeepaliveUnlocked(distro);
    }

    private void SyncWslKeepaliveUnlocked(string selectedDistro)
    {
        bool anySensorActive;
        lock (_stateGate)
        {
            anySensorActive = !_disposed && (
                _sensorsEnabled
                || _cameraMount.HasActiveMount
                || _exportedSerialChannels.Count > 0
                || _serialMount.HasActiveMount
                || _mid360Bridge is not null
                || _activeWslLidarAlias is not null);
        }

        if (!anySensorActive || !ShouldUseWslKeepalive(selectedDistro))
        {
            StopWslKeepaliveUnlocked();
            return;
        }

        IWslKeepaliveHandle? toDispose = null;
        lock (_stateGate)
        {
            if (_wslKeepalive is not null)
            {
                if (!_wslKeepalive.HasExited
                    && string.Equals(_wslKeepalive.Distro, selectedDistro, StringComparison.Ordinal))
                {
                    return;
                }
                toDispose = _wslKeepalive;
                _wslKeepalive = null;
            }
        }
        DisposeKeepaliveSafe(toDispose);
        StartWslKeepaliveUnlocked(selectedDistro);
    }

    private void StartWslKeepaliveUnlocked(string distro)
    {
        if (_disposed || !ShouldUseWslKeepalive(distro))
            return;

        try
        {
            var handle = _testHooks?.StartWslKeepalive is { } factory
                ? factory(distro)
                : new WslProcessKeepalive(distro);
            if (handle is null)
                return;

            handle.Exited += () => OnWslKeepaliveUnexpectedExit(handle);

            lock (_stateGate)
            {
                if (_disposed)
                {
                    DisposeKeepaliveSafe(handle);
                    return;
                }
                _wslKeepalive = handle;
            }

            if (handle.HasExited)
            {
                OnWslKeepaliveUnexpectedExit(handle);
                return;
            }

            _logInfo("SENSORS", $"Started WSL2 keepalive for '{distro}'.");
        }
        catch (Exception ex)
        {
            _logWarn("SENSORS", $"Failed to start WSL2 keepalive for '{distro}': {ex.Message}");
        }
    }

    private void StopWslKeepaliveUnlocked()
    {
        IWslKeepaliveHandle? handle;
        lock (_stateGate)
        {
            handle = _wslKeepalive;
            _wslKeepalive = null;
        }
        if (handle is not null)
        {
            DisposeKeepaliveSafe(handle);
            _logInfo("SENSORS", $"Stopped WSL2 keepalive for '{handle.Distro}'.");
        }
    }

    private void OnWslKeepaliveUnexpectedExit(IWslKeepaliveHandle handle)
    {
        bool logWarning;
        lock (_stateGate)
        {
            if (!ReferenceEquals(_wslKeepalive, handle))
                return;

            _wslKeepalive = null;
            logWarning = !_disposed;
            if (logWarning)
            {
                _wslKeepaliveLost = true;
                _activeRoute = SensorRoute.Local;
                _activeRouteDistro = string.Empty;
                _hasCachedRoute = false;

                var lost = LostDevice.None;
                if (string.Equals(_cameraMount.MountedDistro, handle.Distro, StringComparison.Ordinal))
                {
                    if (_cameraMount.Mounted) lost |= LostDevice.Camera;
                    ClearMountStateLocked(_cameraMount);
                }
                if (string.Equals(_serialMount.MountedDistro, handle.Distro, StringComparison.Ordinal))
                {
                    if (_serialMount.Mounted) lost |= LostDevice.Serial;
                    ClearMountStateLocked(_serialMount);
                }
                if (_mid360Bridge is not null && _mid360ActiveDistro == handle.Distro)
                {
                    _mid360ActiveDistro = string.Empty;
                    lost |= LostDevice.Lidar;
                }
                if (_activeWslLidarAlias is { } staleAlias
                    && string.Equals(staleAlias.Distro, handle.Distro, StringComparison.Ordinal))
                {
                    _activeWslLidarAlias = null;
                }
                ScheduleReconnectLocked(lost);
            }
        }

        DisposeKeepaliveSafe(handle);
        if (logWarning)
            _logWarn("SENSORS", $"WSL2 keepalive for '{handle.Distro}' exited unexpectedly; cleared cached WSL route and mount state.");
    }

    private static void DisposeKeepaliveSafe(IWslKeepaliveHandle? handle)
    {
        if (handle is null) return;
        try { handle.Dispose(); } catch { }
    }

    private sealed class WslProcessKeepalive : IWslKeepaliveHandle
    {
        private readonly Process _process;
        private int _stopping;

        public string Distro { get; }
        public event Action? Exited;

        public bool HasExited
        {
            get
            {
                if (Volatile.Read(ref _stopping) != 0) return true;
                try { return _process.HasExited; }
                catch { return true; }
            }
        }

        public WslProcessKeepalive(string distro)
        {
            Distro = distro;
            var psi = new ProcessStartInfo
            {
                FileName = "wsl.exe",
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardInput = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            psi.Environment["WSL_UTF8"] = "1";
            psi.ArgumentList.Add("-d");
            psi.ArgumentList.Add(distro);
            psi.ArgumentList.Add("--exec");
            psi.ArgumentList.Add("sh");
            psi.ArgumentList.Add("-c");
            psi.ArgumentList.Add("exec cat");

            _process = new Process { StartInfo = psi, EnableRaisingEvents = true };
            _process.OutputDataReceived += (_, _) => { };
            _process.ErrorDataReceived += (_, _) => { };
            _process.Exited += OnProcessExited;

            try
            {
                ChildProcessGuard.Start(_process);
                _process.BeginOutputReadLine();
                _process.BeginErrorReadLine();
            }
            catch
            {
                _process.Dispose();
                throw;
            }
        }

        private void OnProcessExited(object? sender, EventArgs e)
        {
            if (Volatile.Read(ref _stopping) != 0)
                return;
            Exited?.Invoke();
        }

        public void Dispose()
        {
            if (Interlocked.Exchange(ref _stopping, 1) != 0)
                return;

            try { _process.Exited -= OnProcessExited; } catch { }
            try { _process.StandardInput.Close(); } catch { }
            try
            {
                if (!_process.HasExited && !_process.WaitForExit(1000))
                {
                    _process.Kill(entireProcessTree: true);
                    _process.WaitForExit(500);
                }
            }
            catch { }
            try { _process.Dispose(); } catch { }
        }
    }

    private static bool TryParseAttachJson(
        string stdout,
        out bool ok,
        out int? rhPort,
        out IReadOnlyList<string> nodes,
        out IReadOnlyList<string> symlinks,
        out bool dialoutWarning,
        out string? dialoutHint,
        out string? error)
    {
        ok = false;
        rhPort = null;
        nodes = [];
        symlinks = [];
        dialoutWarning = false;
        dialoutHint = null;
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
                if (item.TryGetProperty("nodes", out var n) && n.ValueKind == JsonValueKind.Array)
                {
                    nodes = n.EnumerateArray()
                        .Select(x => x.ValueKind == JsonValueKind.String ? (x.GetString() ?? string.Empty).Trim() : string.Empty)
                        .Where(x => x.Length > 0)
                        .ToArray();
                }
                if (item.TryGetProperty("symlinks", out var s) && s.ValueKind == JsonValueKind.Array)
                {
                    symlinks = s.EnumerateArray()
                        .Select(x => x.TryGetProperty("link", out var lk) ? lk.GetString() ?? string.Empty : string.Empty)
                        .Where(x => x.Length > 0)
                        .ToArray();
                }
                if (item.TryGetProperty("dialoutWarning", out var dw) && dw.ValueKind == JsonValueKind.True)
                    dialoutWarning = true;
                if (item.TryGetProperty("dialoutHint", out var dh) && dh.ValueKind == JsonValueKind.String)
                    dialoutHint = dh.GetString();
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
        _cameraStream.Changed -= OnCameraStreamChanged;
        Timer? broadcastTimer;
        lock (_cameraNotifyGate)
        {
            broadcastTimer = _cameraBroadcastTimer;
            _cameraBroadcastTimer = null;
            _cameraBroadcastScheduled = false;
        }
        try { broadcastTimer?.Dispose(); } catch { }
        try { _disposeCts.Cancel(); } catch { }

        await _sensorGate.WaitAsync(CancellationToken.None).ConfigureAwait(false);
        try
        {
            _disposed = true;

            // 1. Close USB/IP server & MID-360 FIRST so active TCP sockets drop immediately
            //    and Linux vhci_hcd transitions ports to idle (004) before --detach runs.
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
            _cameraStream.SetStreaming(false);

            // 2. Run bus detach + WSL2 eth0 alias cleanup in parallel with a tight budget
            //    (inside EngineSessionHost's 3.2s shutdown budget) while WSL keepalive keeps the VM warm.
            const int ShutdownCleanupBudgetMs = 2400;
            var cleanupTask = Task.WhenAll(
                DetachBusUnlockedAsync(_cameraMount, SensorRoute.CameraBus, ShutdownCleanupBudgetMs),
                DetachBusUnlockedAsync(_serialMount, SensorRoute.SerialBus, ShutdownCleanupBudgetMs),
                CleanupWslLidarAliasUnlockedAsync(ShutdownCleanupBudgetMs));
            try
            {
                await cleanupTask.WaitAsync(TimeSpan.FromMilliseconds(ShutdownCleanupBudgetMs + 200)).ConfigureAwait(false);
            }
            catch (TimeoutException)
            {
                _logWarn("SENSORS", "Sensor bridge shutdown cleanup exceeded 2.6s budget.");
            }

            // 3. Stop WSL2 keepalive LAST so stdin EOF terminates `cat` cleanly with zero orphan process.
            StopWslKeepaliveUnlocked();
        }
        finally
        {
            _sensorGate.Release();
            _sensorGate.Dispose();
            _disposeCts.Dispose();
        }
    }
}
