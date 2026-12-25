using System.Diagnostics;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Mcu;
using SimMaster.Physics;

namespace SimMaster.Engine.Services;

internal readonly record struct SessionContextSnapshot(
    ArenaMapId ArenaMapId,
    string ProfileId,
    int RobotId,
    MatchSnapshotDto MatchSnapshot);

/// <summary>
/// Coordinates single-robot 1 kHz native MuJoCo HIL + Renode lockstep execution,
/// 60-120 Hz mcu.hilPose streaming, firmware loading, OpenOCD GDB bridging, and VT13 remote input.
/// </summary>
internal sealed class McuHilSessionCoordinator(
    UserDataPaths paths,
    AssetSlotPaths assets,
    string? renodeDir,
    RollingLogger logger,
    RollingLogBuffer renodeLogs,
    Action<string, string> logInfo,
    Action<string, string> logWarn,
    Func<SessionContextSnapshot> getContext,
    Action<ArenaMapId?, string?, int?> updateContext,
    Func<IClientMessenger?> getMessenger) : IAsyncDisposable
{
    private readonly object _stateGate = new();
    private readonly SemaphoreSlim _mcuGate = new(1, 1);
    private readonly Dictionary<string, McuBoardTelemetryDto> _mcuBoards = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<string, McuBoardOverride> _boardOverrides = new(StringComparer.OrdinalIgnoreCase);

    private MujocoArenaPhysicsWorld? _hilWorld;
    private McuSimulation? _mcuSimulation;
    private CancellationTokenSource? _hilPublishCts;
    private Task? _hilPublishTask;
    private double _hilPublishHz = 60.0;
    private double _hilWheelFriction = AppSettings.DefaultWheelFriction;
    private double _hilSupplyVoltage = AppSettings.DefaultSupplyVoltage;
    private string _debugBoard = string.Empty;
    private string? _hilLastError;
    private HilPropSyncState _lastPropSync = new();
    private RemoteRobotObstacle[] _lastRemoteObstacles = [];
    private Process? _openOcdProcess;
    private Vt13State _lastVt13;
    private volatile bool _disposed;
    private int _disposeStarted;

    public MujocoArenaPhysicsWorld? ActiveHilWorld { get { lock (_stateGate) return _hilWorld; } }
    public McuSimulation? ActiveMcuSimulation { get { lock (_stateGate) return _mcuSimulation; } }
    public bool IsRunning { get { lock (_stateGate) return _mcuSimulation is { IsCompleted: false }; } }
    public double LocalRobotTimeScale { get { lock (_stateGate) return _mcuSimulation is { } sim ? Math.Max(0.0, sim.Rate) : 0.0; } }
    public Vt13State LastVt13 { get { lock (_stateGate) return _lastVt13; } }

    public IReadOnlyList<McuBoardTelemetryDto> GetBoardsSnapshot()
    {
        lock (_stateGate)
            return _mcuBoards.Values.OrderBy(b => b.BoardId, StringComparer.Ordinal).ToArray();
    }

    public void InitializeBoardsFromCatalog(string profileId)
    {
        lock (_stateGate)
            McuHilBridgeSupport.InitializeBoardsLocked(_mcuBoards, assets, profileId, logWarn);
    }

    public void ApplyPlayerAction(string action, ArenaMapId arenaMap, RobotSlotId slot)
    {
        if (_disposed) return;
        MujocoArenaPhysicsWorld? world;
        lock (_stateGate) world = _hilWorld;
        if (world is null) return;

        var normalized = action.Trim().ToLowerInvariant();
        try
        {
            if (normalized == "upright-robot") world.UprightInPlace();
            else if (normalized == "return-to-spawn")
            {
                var (pos, yaw) = MujocoArenaPhysicsWorld.GetOfficialSpawnMj(arenaMap, slot);
                world.ResetRobotPose(pos, yaw, 0f, snapToGround: true);
            }
        }
        catch (ObjectDisposedException) { }
    }

    public void HandlePropSync(SimPropSyncPayload? req)
    {
        if (req is null || _disposed) return;
        var sync = McuHilBridgeSupport.ToHilPropSync(req);
        MujocoArenaPhysicsWorld? world;
        lock (_stateGate) { _lastPropSync = sync; world = _hilWorld; }
        try { world?.SyncProps(in sync); }
        catch (ObjectDisposedException) { }
    }

    public void HandleRemotePoses(SimRemotePosesPayload? req)
    {
        if (req?.Robots is null || _disposed) return;
        var obstacles = McuHilBridgeSupport.ToRemoteObstacles(req.Robots);
        MujocoArenaPhysicsWorld? world;
        lock (_stateGate) { _lastRemoteObstacles = obstacles; world = _hilWorld; }
        try { world?.SyncRemotePoses(obstacles); }
        catch (ObjectDisposedException) { }
    }

    public void HandleVt13(McuVt13Payload? req)
    {
        if (req is null || _disposed) return;
        var vt13 = new Vt13State(req.Mode, req.LeftX, req.LeftY, req.RightX, req.RightY, req.Wheel,
            req.Pause, req.Fn1, req.Fn2, req.Trigger, req.MouseX, req.MouseY, req.MouseZ,
            req.MouseLeft, req.MouseRight, req.MouseMiddle, req.Keys, req.Disconnected);
        _ = vt13.Encode();
        McuSimulation? sim;
        lock (_stateGate) { _lastVt13 = vt13; sim = _mcuSimulation; }
        sim?.SetRemote(vt13);
    }

    public void PushInputsSnapshot()
    {
        if (_disposed) return;
        McuSimulation? sim;
        lock (_stateGate) sim = _mcuSimulation;
        if (sim is not null && !sim.IsCompleted) sim.Update(BuildInputs());
    }

    public async Task HandleStartHilAsync(string clientId, McuStartHilPayload? req, string? reqId, CancellationToken ct)
    {
        req ??= new McuStartHilPayload();
        if (!await TryAcquireGateAsync(ct).ConfigureAwait(false)) return;
        try
        {
            ArenaMapId? parsedMap = !string.IsNullOrWhiteSpace(req.ArenaId) && ArenaMapMetadata.TryParseArenaId(req.ArenaId, out var m) ? m : null;
            updateContext(parsedMap, string.IsNullOrWhiteSpace(req.ProfileId) ? null : req.ProfileId.Trim(), req.RobotId is > 0 ? req.RobotId.Value : null);

            lock (_stateGate)
            {
                if (req.WheelFriction is > 0) _hilWheelFriction = AppSettings.NormalizeWheelFriction(req.WheelFriction.Value);
                if (req.SupplyVoltage is > 0) _hilSupplyVoltage = req.SupplyVoltage.Value;
                if (req.PublishHz is > 0) _hilPublishHz = Math.Clamp(req.PublishHz.Value, 60.0, 120.0);
                if (!string.IsNullOrWhiteSpace(req.BoardId) && (!string.IsNullOrWhiteSpace(req.FirmwarePath) || req.Mips is > 0))
                    _boardOverrides[req.BoardId.Trim()] = new McuBoardOverride(string.IsNullOrWhiteSpace(req.FirmwarePath) ? null : req.FirmwarePath.Trim(), req.Mips);
            }

            var status = await StartOrRestartUnlockedAsync(req.BoardId, ct).ConfigureAwait(false);
            await BroadcastStatusAndTelemetryAsync(clientId, status, reqId, ct).ConfigureAwait(false);
        }
        finally { ReleaseGateSafe(); }
    }

    public async Task HandleStopHilAsync(string clientId, McuStopHilPayload? req, string? reqId, CancellationToken ct)
    {
        if (!await TryAcquireGateAsync(ct).ConfigureAwait(false)) return;
        try
        {
            await StopUnlockedAsync().ConfigureAwait(false);
            logInfo("MCU", $"MCU HIL session stopped ({req?.Reason ?? "requested"}).");
            await BroadcastStatusAndTelemetryAsync(clientId, BuildStatus(), reqId, ct).ConfigureAwait(false);
        }
        finally { ReleaseGateSafe(); }
    }

    public async Task HandleLoadFirmwareAsync(string clientId, McuLoadFirmwarePayload? req, string? reqId, CancellationToken ct)
    {
        if (_disposed) return;
        if (req is null || string.IsNullOrWhiteSpace(req.BoardId))
        {
            if (getMessenger() is { } messenger)
                await messenger.SendToClientAsync(clientId, "engine.error",
                    new EngineErrorPayload("INVALID_MCU_REQUEST", "boardId and firmwarePath are required.", "mcu.loadFirmware"),
                    reqId, ct).ConfigureAwait(false);
            return;
        }

        if (!await TryAcquireGateAsync(ct).ConfigureAwait(false)) return;
        try
        {
            var boardId = req.BoardId.Trim();
            var firmwarePath = (req.FirmwarePath ?? string.Empty).Trim();
            if (!string.IsNullOrWhiteSpace(req.ProfileId)) updateContext(null, req.ProfileId.Trim(), null);

            string? fault = string.IsNullOrWhiteSpace(firmwarePath) ? "Firmware path is empty."
                : !SimFirmwareFormats.IsSupportedPath(firmwarePath) ? $"Unsupported firmware format. Expected {SimFirmwareFormats.DisplayFilter}."
                : !File.Exists(firmwarePath) ? $"Firmware file not found: {firmwarePath}"
                : null;

            if (fault is not null)
            {
                await StopUnlockedAsync().ConfigureAwait(false);
                lock (_stateGate)
                {
                    _hilLastError = fault;
                    var existing = _mcuBoards.TryGetValue(boardId, out var cur)
                        ? cur
                        : new McuBoardTelemetryDto(boardId, boardId, "mcu", "", false, 0, req.Mips ?? 45, 0, false, 0, 0, 0, 0, null);
                    _mcuBoards[boardId] = existing with
                    {
                        FirmwarePath = firmwarePath,
                        Running = false,
                        SimSpeedRatio = 0.0,
                        CanTxRateHz = 0.0,
                        CanRxRateHz = 0.0,
                        Mips = req.Mips ?? existing.Mips,
                        FaultText = fault
                    };
                }
            }
            else
            {
                lock (_stateGate) _boardOverrides[boardId] = new McuBoardOverride(firmwarePath, req.Mips);
                _ = await StartOrRestartUnlockedAsync(boardId, ct).ConfigureAwait(false);
            }

            await BroadcastTelemetryAsync(clientId, reqId, ct).ConfigureAwait(false);
        }
        finally { ReleaseGateSafe(); }
    }

    public async Task HandleResetBoardAsync(string clientId, McuResetBoardPayload? req, string? reqId, CancellationToken ct)
    {
        if (req is null || string.IsNullOrWhiteSpace(req.BoardId)) return;

        if (!await TryAcquireGateAsync(ct).ConfigureAwait(false)) return;
        try
        {
            McuSimulation? sim;
            lock (_stateGate) sim = _mcuSimulation;
            if (sim is not null && !sim.IsCompleted)
            {
                var action = Enum.TryParse<BoardAction>(req.Action, ignoreCase: true, out var parsed) ? parsed : BoardAction.Restart;
                try { await sim.ResetBoardAsync(req.BoardId, action).ConfigureAwait(false); logInfo("MCU", $"Board '{req.BoardId}' reset ({action})."); }
                catch (Exception ex) { logWarn("MCU", $"Board '{req.BoardId}' reset failed: {ex.Message}"); }
            }
        }
        finally { ReleaseGateSafe(); }

        if (!_disposed && getMessenger() is { } messenger)
            await messenger.SendToClientAsync(clientId, "mcu.telemetry", new McuTelemetryEventPayload(GetBoardsSnapshot()), reqId, ct).ConfigureAwait(false);
    }

    public async Task HandleOpenOcdToggleAsync(string clientId, McuOpenOcdTogglePayload? req, string? reqId, CancellationToken ct)
    {
        if (req is null) return;

        if (!await TryAcquireGateAsync(ct).ConfigureAwait(false)) return;
        try
        {
            McuHilBridgeSupport.StopOpenOcd(ref _openOcdProcess);
            var targetBoard = !string.IsNullOrWhiteSpace(req.BoardId) ? req.BoardId.Trim() : GetBoardsSnapshot().FirstOrDefault()?.BoardId ?? "board0";
            int gdbPort = 0;
            bool gdbConnected = false;
            string? fault = null;
            McuSimulation? sim;
            lock (_stateGate) { _debugBoard = req.Enabled ? targetBoard : string.Empty; sim = _mcuSimulation; }

            if (req.Enabled)
            {
                gdbPort = req.GdbPort is > 0 and <= 65535 ? req.GdbPort.Value : 3333;
                if (sim is not null && !sim.IsCompleted)
                {
                    try
                    {
                        sim.Update(BuildInputs());
                        var sw = Stopwatch.StartNew();
                        while (sim.DebugPort <= 0 && sw.ElapsedMilliseconds < 1500 && !sim.IsCompleted && !ct.IsCancellationRequested)
                            await Task.Delay(25, ct).ConfigureAwait(false);
                        if (sim.DebugPort > 0) gdbPort = sim.DebugPort;
                        _openOcdProcess = McuHilBridgeSupport.TryStartOpenOcd(paths, gdbPort, req.TclPort ?? 6666, logWarn);
                        gdbConnected = _openOcdProcess is { HasExited: false };
                        if (!gdbConnected)
                            fault = "SimMaster.OpenOcd helper binary was not found or failed to start.";
                    }
                    catch (Exception ex) { fault = ex.Message; logWarn("OPENOCD", $"OpenOCD debug toggle failed for {targetBoard}: {ex.Message}"); }
                }
                else logInfo("OPENOCD", $"OpenOCD armed on GDB port {gdbPort} for board '{targetBoard}' (awaiting active Renode MCU session).");
            }
            else
            {
                if (sim is not null && !sim.IsCompleted) sim.Update(BuildInputs());
                logInfo("OPENOCD", $"OpenOCD disabled for board '{targetBoard}'.");
            }

            lock (_stateGate)
            {
                if (_mcuBoards.TryGetValue(targetBoard, out var existing))
                    _mcuBoards[targetBoard] = existing with { GdbPort = req.Enabled ? gdbPort : 0, GdbConnected = gdbConnected, FaultText = fault ?? existing.FaultText };
            }
            await BroadcastTelemetryAsync(clientId, reqId, ct).ConfigureAwait(false);
        }
        finally { ReleaseGateSafe(); }
    }

    private async Task<McuHilStatusDto> StartOrRestartUnlockedAsync(string? targetBoardId, CancellationToken ct)
    {
        await StopUnlockedAsync().ConfigureAwait(false);
        var ctx = getContext();
        double publishHz; Dictionary<string, McuBoardOverride> overridesCopy; HilPropSyncState propSync; RemoteRobotObstacle[] remoteObstacles; Vt13State lastVt13;
        lock (_stateGate)
        {
            publishHz = _hilPublishHz;
            overridesCopy = new Dictionary<string, McuBoardOverride>(_boardOverrides, StringComparer.OrdinalIgnoreCase);
            propSync = _lastPropSync; remoteObstacles = _lastRemoteObstacles; lastVt13 = _lastVt13; _hilLastError = null;
        }

        InitializeBoardsFromCatalog(ctx.ProfileId);
        string? fault = null;
        if (string.IsNullOrWhiteSpace(renodeDir)) fault = "Portable Renode runtime directory was not found.";
        else
        {
            try
            {
                var descriptor = EngineAssetLocator.ResolveRobotDescriptor(assets, ctx.ProfileId);
                fault = McuHilBridgeSupport.ValidateEcuPackage(descriptor, ctx.ProfileId, renodeDir, overridesCopy, out var packageDir, out var ecu);
                if (fault is null && packageDir is not null && ecu is not null)
                    fault = await BootSimulationUnlockedAsync(ctx, packageDir, descriptor, ecu, overridesCopy, propSync, remoteObstacles, lastVt13, publishHz, ct).ConfigureAwait(false);
            }
            catch (Exception ex) { fault = ex.Message; renodeLogs.AppendFormatted("ERROR", "MCU-HIL", ex.Message); logWarn("MCU", $"MCU HIL startup failed for {ctx.ProfileId}: {ex.Message}"); }
        }
        if (fault is not null) ApplyBoardFault(targetBoardId, fault);
        return BuildStatus();
    }

    private async Task<string?> BootSimulationUnlockedAsync(
        SessionContextSnapshot ctx, string packageDir, RobotPackageDescriptor descriptor, EcuPackage ecu,
        Dictionary<string, McuBoardOverride> overridesCopy, HilPropSyncState propSync,
        RemoteRobotObstacle[] remoteObstacles, Vt13State lastVt13, double publishHz, CancellationToken ct)
    {
        var slot = Enum.IsDefined(typeof(RobotSlotId), ctx.RobotId) && ctx.RobotId > 0 ? (RobotSlotId)ctx.RobotId : RobotSlotId.Red3Infantry;
        var world = MujocoArenaPhysicsWorld.LoadForHil(ctx.ArenaMapId, slot, descriptor, assets, Path.Combine(paths.ConfigDir, "cache"));
        McuSimulation? sim = null;
        bool transferred = false;
        try
        {
            world.SyncProps(in propSync);
            if (remoteObstacles.Length > 0) world.SyncRemotePoses(remoteObstacles);

            sim = new McuSimulation(
                paths, packageDir, descriptor, world, slot, BuildInputs(world),
                line => { renodeLogs.Append(line); logger.Debug("RENODE", line); },
                previousShutdown: null, renodeDir: renodeDir, boardOverrides: overridesCopy);

            if (!lastVt13.Equals(default)) sim.SetRemote(lastVt13);
            var bootDeadline = Stopwatch.StartNew();
            while (!sim.IsRunning && !sim.IsCompleted && bootDeadline.ElapsedMilliseconds < 4000 && !ct.IsCancellationRequested)
                await Task.Delay(25, ct).ConfigureAwait(false);

            ct.ThrowIfCancellationRequested();

            if (sim.Failure is { } startupError)
            {
                await StopSimulationSafeAsync(sim).ConfigureAwait(false);
                sim = null;
                world.Dispose();
                return startupError.Message;
            }

            var startedSim = sim;
            var pubCts = new CancellationTokenSource();
            try
            {
                lock (_stateGate)
                {
                    McuHilBridgeSupport.ApplyStartedBoardsLocked(_mcuBoards, ecu, overridesCopy, startedSim, _debugBoard);
                    _hilWorld = world;
                    _mcuSimulation = startedSim;
                    _hilPublishCts = pubCts;
                    _hilPublishTask = Task.Run(() => RunPublishLoopAsync(world, startedSim, publishHz, pubCts.Token));
                }
                transferred = true;
            }
            catch
            {
                pubCts.Dispose();
                throw;
            }

            logInfo("MCU", $"Single-robot MCU HIL started: arena={world.ArenaId}, profile={ctx.ProfileId}, slot={slot}, publishHz={publishHz:F0}, props={world.PropJointCount}");
            return null;
        }
        catch
        {
            if (!transferred)
            {
                if (sim is not null)
                    await StopSimulationSafeAsync(sim).ConfigureAwait(false);
                world.Dispose();
            }
            throw;
        }
    }

    private async Task StopSimulationSafeAsync(McuSimulation sim)
    {
        try { await sim.StopAsync().ConfigureAwait(false); }
        catch (Exception ex) { logWarn("MCU", $"Error stopping McuSimulation: {ex.Message}"); }
    }

    private void ResetBoardsToStoppedLocked()
    {
        foreach (var key in _mcuBoards.Keys.ToArray())
        {
            _mcuBoards[key] = _mcuBoards[key] with
            {
                Running = false,
                SimSpeedRatio = 0.0,
                GdbConnected = false,
                CanTxRateHz = 0.0,
                CanRxRateHz = 0.0
            };
        }
    }

    private void ApplyBoardFault(string? targetBoardId, string fault)
    {
        lock (_stateGate)
        {
            _hilLastError = fault;
            McuHilBridgeSupport.ApplyBoardFaultLocked(_mcuBoards, targetBoardId, fault);
        }
    }

    private async Task StopUnlockedAsync()
    {
        McuHilBridgeSupport.StopOpenOcd(ref _openOcdProcess);
        CancellationTokenSource? pubCts; Task? pubTask; McuSimulation? sim; MujocoArenaPhysicsWorld? world;
        lock (_stateGate)
        {
            pubCts = _hilPublishCts; pubTask = _hilPublishTask; sim = _mcuSimulation; world = _hilWorld;
            _hilPublishCts = null; _hilPublishTask = null; _mcuSimulation = null; _hilWorld = null;
            ResetBoardsToStoppedLocked();
        }
        try { pubCts?.Cancel(); } catch { }
        if (pubTask is not null) { try { await pubTask.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); } catch { } }
        pubCts?.Dispose();
        if (sim is not null) await StopSimulationSafeAsync(sim).ConfigureAwait(false);
        world?.Dispose();
        // Re-zero after the publish loop has exited so a final racing tick cannot leave stale CAN rates.
        lock (_stateGate) ResetBoardsToStoppedLocked();
    }

    private async Task RunPublishLoopAsync(MujocoArenaPhysicsWorld world, McuSimulation sim, double publishHz, CancellationToken ct)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(1.0 / Math.Clamp(publishHz, 60.0, 120.0)));
        int tick = 0;
        try
        {
            while (await timer.WaitForNextTickAsync(ct).ConfigureAwait(false))
            {
                if (sim.Failure is { } failure)
                {
                    logWarn("MCU", $"MCU HIL terminated with fault: {failure.Message}");
                    renodeLogs.AppendFormatted("ERROR", "MCU-HIL", failure.Message);
                    ApplyBoardFault(null, failure.Message);
                    if (getMessenger() is { } errMessenger)
                    {
                        var status = BuildStatus();
                        await errMessenger.BroadcastAsync("mcu.hilStatus", status, ct: ct).ConfigureAwait(false);
                        await errMessenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(status.Boards), ct: ct).ConfigureAwait(false);
                    }
                    break;
                }
                if (sim.IsCompleted) break;

                HilRobotPoseSnapshot pose;
                try { pose = world.CapturePoseSnapshot(); } catch (ObjectDisposedException) { break; }

                var snap = sim.Snapshot;
                var localScale = Math.Max(0.0, sim.Rate);
                List<HilShotEventDto>? shots = null;
                while (sim.TryReadShot(out var shot))
                {
                    shots ??= [];
                    shots.Add(new HilShotEventDto(new Vec3Dto(shot.Origin.X, shot.Origin.Y, shot.Origin.Z), new Vec3Dto(shot.Velocity.X, shot.Velocity.Y, shot.Velocity.Z)));
                }

                IReadOnlyList<McuBoardTelemetryDto> boardsSnapshot;
                IReadOnlyList<McuMotorTelemetryDto>? motorsDto;
                lock (_stateGate)
                {
                    motorsDto = McuHilBridgeSupport.ApplySnapshotToBoardsLocked(_mcuBoards, snap, sim.IsRunning, localScale, _debugBoard, sim.DebugPort);
                    boardsSnapshot = _mcuBoards.Values.OrderBy(b => b.BoardId, StringComparer.Ordinal).ToArray();
                }

                if (getMessenger() is { } messenger)
                {
                    var posePayload = McuHilBridgeSupport.BuildPosePayload(pose, sim, snap, localScale, boardsSnapshot, motorsDto, shots);
                    await messenger.BroadcastAsync("mcu.hilPose", posePayload, ct: ct).ConfigureAwait(false);
                    if (++tick % 6 == 0)
                        await messenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(boardsSnapshot), ct: ct).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { logWarn("MCU", $"MCU HIL publish loop terminated unexpectedly: {ex.Message}"); }
    }

    private McuHilStatusDto BuildStatus()
    {
        var ctx = getContext();
        lock (_stateGate)
            return new McuHilStatusDto(
                _mcuSimulation is { IsCompleted: false }, ArenaMapMetadata.GetArenaIdString(ctx.ArenaMapId),
                ctx.ProfileId, ctx.RobotId, _mcuSimulation is { } sim ? Math.Max(0.0, sim.Rate) : 0.0,
                _hilPublishHz, !string.IsNullOrEmpty(renodeDir), _hilWorld?.PropJointCount ?? 0,
                _hilWorld?.ActiveRemoteCount ?? 0, _mcuBoards.Values.OrderBy(b => b.BoardId, StringComparer.Ordinal).ToArray(), _hilLastError);
    }

    private McuInputs BuildInputs(MujocoArenaPhysicsWorld? worldOverride = null)
    {
        var ctx = getContext();
        double voltage, friction; string debugBoard; MujocoArenaPhysicsWorld? world;
        lock (_stateGate) { voltage = _hilSupplyVoltage; friction = _hilWheelFriction; debugBoard = _debugBoard; world = worldOverride ?? _hilWorld; }
        return McuHilBridgeSupport.BuildMcuInputs(ctx, world, voltage, friction, debugBoard);
    }

    private async Task BroadcastStatusAndTelemetryAsync(string clientId, McuHilStatusDto status, string? reqId, CancellationToken ct)
    {
        if (getMessenger() is not { } messenger) return;
        await messenger.SendToClientAsync(clientId, "mcu.hilStatus", status, reqId, ct).ConfigureAwait(false);
        await messenger.BroadcastAsync("mcu.hilStatus", status, excludeClientId: clientId, ct).ConfigureAwait(false);
        await messenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(status.Boards), ct: ct).ConfigureAwait(false);
    }

    private async Task BroadcastTelemetryAsync(string clientId, string? reqId, CancellationToken ct)
    {
        if (getMessenger() is not { } messenger) return;
        var payload = new McuTelemetryEventPayload(GetBoardsSnapshot());
        await messenger.SendToClientAsync(clientId, "mcu.telemetry", payload, reqId, ct).ConfigureAwait(false);
        await messenger.BroadcastAsync("mcu.telemetry", payload, excludeClientId: clientId, ct).ConfigureAwait(false);
    }

    private async Task<bool> TryAcquireGateAsync(CancellationToken ct)
    {
        if (_disposed) return false;
        try
        {
            await _mcuGate.WaitAsync(ct).ConfigureAwait(false);
        }
        catch (ObjectDisposedException)
        {
            return false;
        }
        if (_disposed)
        {
            ReleaseGateSafe();
            return false;
        }
        return true;
    }

    private void ReleaseGateSafe()
    {
        try { _mcuGate.Release(); }
        catch (ObjectDisposedException) { }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposeStarted, 1) != 0)
            return;

        _disposed = true;
        await _mcuGate.WaitAsync().ConfigureAwait(false);
        try
        {
            McuHilBridgeSupport.StopOpenOcd(ref _openOcdProcess);
            await StopUnlockedAsync().ConfigureAwait(false);
        }
        finally
        {
            _mcuGate.Release();
            _mcuGate.Dispose();
        }
    }
}
