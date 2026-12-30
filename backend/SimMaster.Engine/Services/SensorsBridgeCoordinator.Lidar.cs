using System.Net;
using System.Net.Sockets;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Sensors;

namespace SimMaster.Engine.Services;

public sealed partial class SensorsBridgeCoordinator
{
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
                _mid360Mounts = [];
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

        profileId = _getProfileId?.Invoke() ?? profileId;
        ApplyMid360RouteUnlocked(targetIp, autoWslHost, targetPort, selectedDistro, profileId, ResolveLidarMounts(profileId) ?? []);
    }

    private IReadOnlyList<RobotMount>? ResolveLidarMounts(string profileId) =>
        RobotVehicleCatalog.For(_assets).Vehicles
            .FirstOrDefault(v => string.Equals(v.Id, profileId, StringComparison.OrdinalIgnoreCase))?.Descriptor.Lidars;

    // Publication can replace a package without changing its ID. Reuse the active
    // route and leave camera, serial and WSL mounts untouched while refreshing it.
    internal async Task RefreshActiveLidarAsync()
    {
        lock (_stateGate)
            if (_disposed || !_mid360UdpEnabled) return;
        try
        {
            await _sensorGate.WaitAsync(_disposeCts.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (_disposed) { return; }
        catch (ObjectDisposedException) when (_disposed) { return; }
        try
        {
            if (_disposed || _mid360Bridge is null || !IPAddress.TryParse(_mid360ActiveTargetHost, out var target)
                || !AllowsLidarTarget(target, _mid360AutoWslHost, _options.PairedPeer)) return;
            var profileId = _getProfileId?.Invoke() ?? _mid360ProfileId;
            // A render-only view can arrive before the driver selects a new seat.
            if (ResolveLidarMounts(profileId) is not { } mounts) return;
            if (ApplyMid360RouteUnlocked(target, _mid360AutoWslHost, _mid360ActiveTargetPort, _mid360ActiveDistro, profileId, mounts))
                ScheduleCameraLiveStatusBroadcast();
        }
        finally { _sensorGate.Release(); }
    }

    private bool ApplyMid360RouteUnlocked(IPAddress targetIp, string autoWslHost, int targetPort,
        string selectedDistro, string profileId, IReadOnlyList<RobotMount> mounts)
    {
        var resolvedTargetText = targetIp.ToString();
        float noiseMm;
        lock (_stateGate)
        {
            noiseMm = _sensorSettings.LidarNoiseMm;
            if (_mid360Bridge is not null
                && _mid360Mounts.SequenceEqual(mounts)
                && string.Equals(_mid360ActiveTargetHost, resolvedTargetText, StringComparison.Ordinal)
                && _mid360ActiveTargetPort == targetPort
                && _mid360AutoWslHost == autoWslHost
                && string.Equals(_mid360ActiveDistro, selectedDistro, StringComparison.Ordinal))
            {
                _mid360ProfileId = profileId;
                _mid360Bridge.NoiseMm = noiseMm;
                return false;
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
                _mid360Mounts = mounts;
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
        return true;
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
}
