using SimMaster.Core.Platform;
using SimMaster.Sensors;

namespace SimMaster.Engine.Services;

public sealed partial class SensorsBridgeCoordinator
{
    [Flags]
    private enum LostDevice { None = 0, Camera = 1, Serial = 2, Lidar = 4 }

    private LostDevice _pendingReconnect;
    private CancellationTokenSource? _reconnectAttempt;

    private void OnImportDisconnected(UsbIpServer server, string bus)
    {
        lock (_stateGate)
        {
            if (_disposed || server != _usbIpServer) return;
            // A manually imported device has no engine-owned mount to restore.
            if (bus == SensorRoute.CameraBus && _cameraMount.Mounted && _sensorsEnabled)
                ScheduleReconnectLocked(LostDevice.Camera);
            if (bus == SensorRoute.SerialBus && _serialMount.Mounted && _cdcSerialEnabled && _cdcChannels.Count > 0)
                ScheduleReconnectLocked(LostDevice.Serial);
        }
    }

    private void ScheduleReconnectLocked(LostDevice lost)
    {
        if (_disposed || _options.LoopbackOnly || !SupportsAutoMount || lost == LostDevice.None) return;
        _pendingReconnect |= lost;
        ScheduleCameraLiveStatusBroadcast();
        if (_reconnectAttempt is not null) return;
        _reconnectAttempt = CancellationTokenSource.CreateLinkedTokenSource(_disposeCts.Token);
        _ = ReconnectAsync(_reconnectAttempt);
    }

    private void CancelReconnectLocked(LostDevice devices)
    {
        if ((_pendingReconnect & devices) == 0) return;
        _pendingReconnect &= ~devices;
        _ = _reconnectAttempt?.CancelAsync();
        _reconnectAttempt = null;
        ScheduleReconnectLocked(_pendingReconnect);
    }

    private async Task ReconnectAsync(CancellationTokenSource retry)
    {
        var ct = retry.Token;
        try
        {
            foreach (int delay in new[] { 250, 1000, 4000 })
            {
                await Task.Delay(delay, ct).ConfigureAwait(false);
                await _sensorGate.WaitAsync(ct).ConfigureAwait(false);
                try
                {
                    ct.ThrowIfCancellationRequested();
                    await RestoreMountsUnlockedAsync(ct).ConfigureAwait(false);
                }
                catch (Exception ex) when (!ct.IsCancellationRequested)
                {
                    lock (_stateGate) _sensorsLastError = ex.Message;
                    _logWarn("SENSORS", $"Peripheral reconnection failed: {ex.Message}");
                }
                finally { _sensorGate.Release(); }

                ct.ThrowIfCancellationRequested();
                ScheduleCameraLiveStatusBroadcast();
                lock (_stateGate)
                {
                    if (retry != _reconnectAttempt) return;
                    if (_pendingReconnect != LostDevice.None) continue;
                    _reconnectAttempt = null;
                    return;
                }
            }
            lock (_stateGate)
            {
                if (retry == _reconnectAttempt && _pendingReconnect != LostDevice.None)
                {
                    _sensorsLastError ??= $"Reconnection failed for {_pendingReconnect}.";
                    _logWarn("SENSORS", _sensorsLastError);
                    _pendingReconnect = LostDevice.None;
                    _reconnectAttempt = null;
                }
            }
            ScheduleCameraLiveStatusBroadcast();
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested) { }
        catch (ObjectDisposedException) when (_disposed) { }
        finally
        {
            lock (_stateGate)
            {
                if (retry == _reconnectAttempt) _reconnectAttempt = null;
            }
            retry.Dispose();
        }
    }

    private async Task RestoreMountsUnlockedAsync(CancellationToken ct)
    {
        LostDevice lost;
        string distro;
        lock (_stateGate)
        {
            if (!_sensorsEnabled) _pendingReconnect &= ~LostDevice.Camera;
            if (!_cdcSerialEnabled || _cdcChannels.Count == 0) _pendingReconnect &= ~LostDevice.Serial;
            if (!_mid360UdpEnabled) _pendingReconnect &= ~LostDevice.Lidar;
            lost = _pendingReconnect;
            distro = _selectedWslDistro;
            _sensorsLastError = null;
        }
        if (lost == LostDevice.None) return;

        var (route, selected, error) = await ResolveSensorRouteUnlockedAsync(distro, ct).ConfigureAwait(false);
        if (error is not null) return;
        ct.ThrowIfCancellationRequested();
        EnsureWslKeepaliveStartedUnlocked(selected);
        if (ShouldUseWslKeepalive(selected) && ActiveWslKeepaliveDistro != selected) return;
        var reset = ConsumeWslKeepaliveLossUnlocked();
        if (lost.HasFlag(LostDevice.Camera))
        {
            var protocol = _cameraMode == "hikvision-u3v" ? CameraProtocol.Usb3Vision : CameraProtocol.Uvc;
            var settings = _cameraStream.Settings;
            await SyncCameraExportUnlockedAsync(true, protocol, settings.Width, settings.Height, settings.Fps,
                route, selected, null, reset, ct).ConfigureAwait(false);
        }
        if (lost.HasFlag(LostDevice.Serial))
        {
            IReadOnlyList<SimMaster.Mcu.CdcChannel> channels;
            lock (_stateGate)
            {
                ct.ThrowIfCancellationRequested();
                channels = _cdcChannels;
            }
            await SyncSerialExportUnlockedAsync(route, selected, null, channels, reset, ct).ConfigureAwait(false);
        }
        if (lost.HasFlag(LostDevice.Lidar))
        {
            ct.ThrowIfCancellationRequested();
            await ConfigureMid360BridgeUnlockedAsync(true, _mid360TargetHost, _mid360HasExplicitTarget, _mid360TargetPort,
                _getProfileId?.Invoke() ?? _mid360ProfileId, selected, route, ct).ConfigureAwait(false);
        }
        lock (_stateGate)
        {
            ct.ThrowIfCancellationRequested();
            if (_cameraMount.Mounted && _usbIpServer?.CameraAttached == true) _pendingReconnect &= ~LostDevice.Camera;
            if (_serialMount.Mounted && _usbIpServer?.SerialAttached == true) _pendingReconnect &= ~LostDevice.Serial;
            if (_mid360Bridge is not null && _mid360ActiveDistro == selected) _pendingReconnect &= ~LostDevice.Lidar;
        }
    }
}
