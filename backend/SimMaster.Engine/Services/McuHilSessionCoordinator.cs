using System.Diagnostics;
using System.Numerics;
using SimMaster.Core;
using SimMaster.Core.Platform;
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
    internal const int DefaultBootTimeoutMs = 45_000;
    private const int DefaultOpenOcdGdbPort = 3333;
    private const int DefaultOpenOcdTclPort = 6666;

    private readonly record struct BoardMipsKey(string ProfileId, string BoardId);

    private sealed class BoardMipsKeyComparer : IEqualityComparer<BoardMipsKey>
    {
        public static readonly BoardMipsKeyComparer Instance = new();
        public bool Equals(BoardMipsKey x, BoardMipsKey y) =>
            string.Equals(x.ProfileId, y.ProfileId, StringComparison.OrdinalIgnoreCase)
            && string.Equals(x.BoardId, y.BoardId, StringComparison.OrdinalIgnoreCase);
        public int GetHashCode(BoardMipsKey obj) =>
            HashCode.Combine(
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.ProfileId),
                StringComparer.OrdinalIgnoreCase.GetHashCode(obj.BoardId));
    }

    private readonly record struct PendingFirmwareImport(string ProfileId, RenodeBoard Board, string SourceElfPath);

    private readonly object _stateGate = new();
    private readonly SemaphoreSlim _mcuGate = new(1, 1);
    private readonly Dictionary<string, McuBoardTelemetryDto> _mcuBoards = new(StringComparer.OrdinalIgnoreCase);
    private readonly Dictionary<BoardMipsKey, int> _boardMipsOverrides = new(BoardMipsKeyComparer.Instance);
    private readonly Dictionary<string, string> _boardFaultOverrides = new(StringComparer.OrdinalIgnoreCase);
    private readonly ISystemCpuSampler _systemCpuSampler = PlatformServices.Current.CreateSystemCpuSampler();

    private MujocoArenaPhysicsWorld? _hilWorld;
    private McuSimulation? _mcuSimulation;
    private CancellationTokenSource? _hilPublishCts;
    private Task? _hilPublishTask;
    private double _hilPublishHz = 60.0;
    private double _hilWheelFriction = AppSettings.DefaultWheelFriction;
    private double _hilSupplyVoltage = AppSettings.DefaultSupplyVoltage;
    private double _hilBatteryResistanceMilliOhm = AppSettings.DefaultBatteryResistanceMilliOhm;
    private bool _hilChassisUnlimitedPower;
    private bool _hilSuperCapEnabled = true;
    private double _hilMuzzleSpeedRangeMps;
    private int _hilBallisticDispersionDistM;
    private string _phase = "idle";
    private double _cachedSystemCpuPct;
    private long _lastCpuSampleTicks;
    private string _debugBoard = string.Empty;
    private int _openOcdGdbPort = DefaultOpenOcdGdbPort;
    private int _openOcdTclPort = DefaultOpenOcdTclPort;
    private string? _openOcdLastError;
    private string? _hilLastError;
    private HilPropSyncState _lastPropSync = new();
    private RemoteRobotObstacle[] _lastRemoteObstacles = [];
    private Process? _openOcdProcess;
    private Vt13State _lastVt13;
    private Vector3? _customSpawnPos;
    private float? _customSpawnYaw;
    private volatile bool _disposed;
    private int _disposeStarted;

    internal int BootTimeoutMs { get; set; } = DefaultBootTimeoutMs;
    internal int OpenOcdStartupVerifyMs { get; set; } = 150;

    public MujocoArenaPhysicsWorld? ActiveHilWorld { get { lock (_stateGate) return _hilWorld; } }
    public McuSimulation? ActiveMcuSimulation { get { lock (_stateGate) return _mcuSimulation; } }
    public bool IsRunning { get { lock (_stateGate) return _mcuSimulation is { IsCompleted: false, Failure: null }; } }
    public double LocalRobotTimeScale { get { lock (_stateGate) return _mcuSimulation is { } sim ? Math.Max(0.0, sim.Rate) : 0.0; } }
    public Vt13State LastVt13 { get { lock (_stateGate) return _lastVt13; } }

    public IReadOnlyList<CdcChannel> ActiveCdcChannels
    {
        get
        {
            lock (_stateGate)
                return _mcuSimulation is { IsCompleted: false, Failure: null } sim ? sim.Cdc : [];
        }
    }

    public event Action<IReadOnlyList<CdcChannel>>? CdcChannelsChanged;

    public IReadOnlyList<McuBoardTelemetryDto> GetBoardsSnapshot()
    {
        lock (_stateGate)
            return GetBoardsSnapshotLocked();
    }

    public void InitializeBoardsFromCatalog(string profileId)
    {
        lock (_stateGate)
            InitializeBoardsLocked(profileId);
    }

    public async Task StopHilAsync(string reason, CancellationToken ct = default)
    {
        if (!await TryAcquireGateAsync(ct).ConfigureAwait(false)) return;
        try
        {
            bool wasActive;
            lock (_stateGate)
                wasActive = _mcuSimulation is not null || _hilWorld is not null || _openOcdProcess is not null;
            if (!wasActive) return;

            await TransitionToStoppingAndBroadcastAsync(ct).ConfigureAwait(false);
            await StopUnlockedAsync().ConfigureAwait(false);
            logInfo("MCU", $"MCU HIL session stopped ({reason}).");
            if (!_disposed && getMessenger() is { } messenger)
            {
                var status = BuildStatus();
                await messenger.BroadcastAsync("mcu.hilStatus", status, ct: ct).ConfigureAwait(false);
                await messenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(status.Boards), ct: ct).ConfigureAwait(false);
            }
        }
        finally { ReleaseGateSafe(); }
    }

    public async Task ResetForArenaChangeAsync(string profileId, string reason, CancellationToken ct = default)
    {
        if (!await TryAcquireGateAsync(ct).ConfigureAwait(false)) return;
        try
        {
            bool wasActive;
            lock (_stateGate)
                wasActive = _mcuSimulation is not null || _hilWorld is not null || _openOcdProcess is not null;

            if (wasActive)
            {
                await StopUnlockedAsync().ConfigureAwait(false);
                logInfo("MCU", $"MCU HIL session stopped ({reason}).");
            }

            InitializeBoardsFromCatalog(profileId);

            if (wasActive && !_disposed && getMessenger() is { } messenger)
            {
                var status = BuildStatus();
                await messenger.BroadcastAsync("mcu.hilStatus", status, ct: ct).ConfigureAwait(false);
            }
        }
        finally { ReleaseGateSafe(); }
    }

    public void ApplyPlayerAction(
        string action,
        ArenaMapId arenaMap,
        RobotSlotId slot,
        Vec3Dto? spawnPosition = null,
        double? spawnYawRad = null)
    {
        if (_disposed) return;
        MujocoArenaPhysicsWorld? world;
        Vector3? customPos;
        float? customYaw;
        lock (_stateGate)
        {
            world = _hilWorld;
            if (TryExtractSpawnPose(spawnPosition, spawnYawRad, out var nextPos, out var nextYaw))
            {
                _customSpawnPos = nextPos;
                _customSpawnYaw = nextYaw;
            }
            customPos = _customSpawnPos;
            customYaw = _customSpawnYaw;
        }
        if (world is null) return;

        var normalized = action.Trim().ToLowerInvariant();
        try
        {
            if (normalized == "upright-robot") world.UprightInPlace();
            else if (normalized == "return-to-spawn")
            {
                var (pos, yaw) = ResolveEffectiveSpawnPose(arenaMap, slot, customPos, customYaw);
                world.ResetRobotPose(pos, yaw, 0f, snapToGround: true);
            }
        }
        catch (ObjectDisposedException) { }
    }

    public void ApplyRefereeResetPose(
        string action,
        int? targetId,
        ArenaMapId arenaMap,
        RobotSlotId activeSlot,
        Vec3Dto? spawnPosition = null,
        double? spawnYawRad = null)
    {
        if (_disposed) return;
        var normalized = action.Trim().ToLowerInvariant();
        bool isGlobalReset = normalized is "reset" or "reset_match" or "reset-match";
        bool isRobotReset = normalized is "reset_robot" or "reset-robot" or "teleport_spawn" or "teleport-spawn";
        if (!isGlobalReset && !isRobotReset) return;
        if (isRobotReset && targetId is > 0 && targetId.Value != (int)activeSlot) return;

        MujocoArenaPhysicsWorld? world;
        McuSimulation? sim;
        Vector3? customPos;
        float? customYaw;
        lock (_stateGate)
        {
            world = _hilWorld;
            sim = _mcuSimulation;
            if (TryExtractSpawnPose(spawnPosition, spawnYawRad, out var nextPos, out var nextYaw))
            {
                _customSpawnPos = nextPos;
                _customSpawnYaw = nextYaw;
            }
            customPos = _customSpawnPos;
            customYaw = _customSpawnYaw;
        }
        if (sim is not null && !sim.IsCompleted)
            sim.ResetEnergy();
        if (world is null) return;

        try
        {
            var (pos, yaw) = ResolveEffectiveSpawnPose(arenaMap, activeSlot, customPos, customYaw);
            world.ResetRobotPose(pos, yaw, 0f, snapToGround: true);
        }
        catch (ObjectDisposedException) { }
    }

    private static bool TryExtractSpawnPose(
        Vec3Dto? spawnPosition,
        double? spawnYawRad,
        out Vector3 pos,
        out float yaw)
    {
        if (spawnPosition is not null
            && double.IsFinite(spawnPosition.X)
            && double.IsFinite(spawnPosition.Y)
            && double.IsFinite(spawnPosition.Z)
            && spawnYawRad.HasValue
            && double.IsFinite(spawnYawRad.Value))
        {
            pos = new Vector3((float)spawnPosition.X, (float)spawnPosition.Y, (float)spawnPosition.Z);
            yaw = (float)spawnYawRad.Value;
            return true;
        }
        pos = default;
        yaw = 0f;
        return false;
    }

    private static (Vector3 PositionMj, float YawRad) ResolveEffectiveSpawnPose(
        ArenaMapId arenaMap,
        RobotSlotId slot,
        Vector3? customPos,
        float? customYaw)
    {
        if (customPos.HasValue && customYaw.HasValue)
            return (customPos.Value, customYaw.Value);
        return MujocoArenaPhysicsWorld.GetOfficialSpawnMj(arenaMap, slot);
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
        var remoteOnly = new Vt13State(
            Mode: req.Mode, LeftX: req.LeftX, LeftY: req.LeftY, RightX: req.RightX, RightY: req.RightY,
            Wheel: req.Wheel, Pause: req.Pause, Fn1: req.Fn1, Fn2: req.Fn2, Trigger: req.Trigger,
            Disconnected: req.Disconnected);
        var viewportOnly = new Vt13State(
            MouseX: req.MouseX, MouseY: req.MouseY, MouseZ: req.MouseZ,
            MouseLeft: req.MouseLeft, MouseRight: req.MouseRight, MouseMiddle: req.MouseMiddle,
            Keys: req.Keys);
        McuSimulation? sim;
        lock (_stateGate) { _lastVt13 = vt13; sim = _mcuSimulation; }
        if (sim is not null)
        {
            sim.SetRemote(remoteOnly);
            sim.SetViewportInput(req.Disconnected ? null : viewportOnly);
        }
    }

    public void HandleTriggerHit(McuTriggerHitPayload? req)
    {
        if (req is null || _disposed) return;
        McuSimulation? sim;
        lock (_stateGate) sim = _mcuSimulation;
        if (sim is not null && !sim.IsCompleted)
            sim.TriggerHit(req.ArmorId, req.HitPosXMm, req.HitPosYMm, req.Reason);
    }

    public void HandleClearCustomUi()
    {
        if (_disposed) return;
        McuSimulation? sim;
        lock (_stateGate) sim = _mcuSimulation;
        if (sim is not null && !sim.IsCompleted)
            sim.ClearGraphics();
    }

    public void PushInputsSnapshot()
    {
        if (_disposed) return;
        McuSimulation? sim;
        lock (_stateGate) sim = _mcuSimulation;
        if (sim is not null && !sim.IsCompleted) sim.Update(BuildInputs());
    }

    public McuHilStatusDto GetStatusSnapshot() => BuildStatus();

    public void HandleUpdateConfig(McuUpdateConfigPayload? req)
    {
        if (req is null || _disposed) return;
        McuSimulation? sim;
        lock (_stateGate)
        {
            if (req.WheelFriction is > 0 && double.IsFinite(req.WheelFriction.Value))
                _hilWheelFriction = AppSettings.NormalizeWheelFriction(req.WheelFriction.Value);
            if (req.SupplyVoltage is > 0 && double.IsFinite(req.SupplyVoltage.Value))
                _hilSupplyVoltage = Math.Clamp(req.SupplyVoltage.Value, 18.0, 26.0);
            if (req.BatteryResistanceMilliOhm is >= 0 and <= 500 && double.IsFinite(req.BatteryResistanceMilliOhm.Value))
                _hilBatteryResistanceMilliOhm = req.BatteryResistanceMilliOhm.Value;
            if (req.ChassisUnlimitedPower.HasValue)
                _hilChassisUnlimitedPower = req.ChassisUnlimitedPower.Value;
            if (req.SuperCapEnabled.HasValue)
                _hilSuperCapEnabled = req.SuperCapEnabled.Value;
            if (req.MuzzleSpeedRangeMps.HasValue && double.IsFinite(req.MuzzleSpeedRangeMps.Value))
                _hilMuzzleSpeedRangeMps = AppSettings.NormalizeProjectileSpeedRangeMps((float)req.MuzzleSpeedRangeMps.Value);
            if (req.BallisticDispersionDistM.HasValue)
                _hilBallisticDispersionDistM = Math.Clamp(req.BallisticDispersionDistM.Value, 0, 20);
            sim = _mcuSimulation;
        }
        if (sim is not null && !sim.IsCompleted)
            sim.Update(BuildInputs());
    }

    public async Task HandleStartHilAsync(string clientId, McuStartHilPayload? req, string? reqId, CancellationToken ct)
    {
        req ??= new McuStartHilPayload();
        if (!await TryAcquireGateAsync(ct).ConfigureAwait(false)) return;
        try
        {
            var requestedProfile = string.IsNullOrWhiteSpace(req.ProfileId) ? getContext().ProfileId : req.ProfileId.Trim();
            PendingFirmwareImport? pendingImport = null;
            string? canonicalBoardId = null;
            string? resolvedProfileId = requestedProfile;

            if (!string.IsNullOrWhiteSpace(req.BoardId) && (!string.IsNullOrWhiteSpace(req.FirmwarePath) || req.Mips is > 0))
            {
                if (!TryResolveBoard(requestedProfile, req.BoardId.Trim(), out var desc, out var board, out var resolveFault))
                {
                    if (!string.IsNullOrWhiteSpace(req.FirmwarePath))
                    {
                        var fault = resolveFault ?? $"Unknown board '{req.BoardId.Trim()}'.";
                        RecordBoardValidationFault(req.BoardId.Trim(), fault);
                        await BroadcastStatusAndTelemetryAsync(clientId, BuildStatus(), reqId, ct).ConfigureAwait(false);
                        return;
                    }
                }
                else if (desc is not null && board is not null)
                {
                    resolvedProfileId = desc.ProfileId;
                    canonicalBoardId = board.BoardId;
                    if (!string.IsNullOrWhiteSpace(req.FirmwarePath))
                    {
                        var fwPath = req.FirmwarePath.Trim();
                        try
                        {
                            McuSimulation.ValidateBoardFirmware(board.Profile, fwPath);
                            pendingImport = new PendingFirmwareImport(desc.ProfileId, board, fwPath);
                        }
                        catch (Exception ex)
                        {
                            RecordBoardValidationFault(board.BoardId, ex.Message);
                            await BroadcastStatusAndTelemetryAsync(clientId, BuildStatus(), reqId, ct).ConfigureAwait(false);
                            return;
                        }
                    }
                }
            }

            ArenaMapId? parsedMap = !string.IsNullOrWhiteSpace(req.ArenaId) && ArenaMapMetadata.TryParseArenaId(req.ArenaId, out var m) ? m : null;
            updateContext(parsedMap, string.IsNullOrWhiteSpace(req.ProfileId) ? null : resolvedProfileId, req.RobotId is > 0 ? req.RobotId.Value : null);

            lock (_stateGate)
            {
                if (req.WheelFriction is > 0) _hilWheelFriction = AppSettings.NormalizeWheelFriction(req.WheelFriction.Value);
                if (req.SupplyVoltage is > 0) _hilSupplyVoltage = req.SupplyVoltage.Value;
                if (req.BatteryResistanceMilliOhm is >= 0 and <= 500 && double.IsFinite(req.BatteryResistanceMilliOhm.Value))
                    _hilBatteryResistanceMilliOhm = req.BatteryResistanceMilliOhm.Value;
                if (req.ChassisUnlimitedPower.HasValue) _hilChassisUnlimitedPower = req.ChassisUnlimitedPower.Value;
                if (req.SuperCapEnabled.HasValue) _hilSuperCapEnabled = req.SuperCapEnabled.Value;
                if (req.MuzzleSpeedRangeMps.HasValue && double.IsFinite(req.MuzzleSpeedRangeMps.Value))
                    _hilMuzzleSpeedRangeMps = AppSettings.NormalizeProjectileSpeedRangeMps((float)req.MuzzleSpeedRangeMps.Value);
                if (req.BallisticDispersionDistM.HasValue)
                    _hilBallisticDispersionDistM = Math.Clamp(req.BallisticDispersionDistM.Value, 0, 20);
                if (req.PublishHz is > 0) _hilPublishHz = Math.Clamp(req.PublishHz.Value, 60.0, 120.0);
                if (TryExtractSpawnPose(req.SpawnPosition, req.SpawnYawRad, out var customPos, out var customYaw))
                {
                    _customSpawnPos = customPos;
                    _customSpawnYaw = customYaw;
                }
                else
                {
                    _customSpawnPos = null;
                    _customSpawnYaw = null;
                }
                if (!string.IsNullOrWhiteSpace(canonicalBoardId) && req.Mips is > 0)
                    _boardMipsOverrides[new BoardMipsKey(resolvedProfileId, canonicalBoardId)] = req.Mips.Value;

                // Explicit gdbEnabled in mcu.startHil controls OpenOCD/GDB deterministically (default OFF unless explicitly enabled or pre-armed).
                if (req.GdbEnabled.HasValue)
                {
                    if (req.GdbEnabled.Value)
                    {
                        var requestedBoard = !string.IsNullOrWhiteSpace(canonicalBoardId)
                            ? canonicalBoardId
                            : (!string.IsNullOrWhiteSpace(req.BoardId)
                                ? req.BoardId.Trim()
                                : _mcuBoards.Values.OrderBy(b => b.BoardId, StringComparer.Ordinal).FirstOrDefault()?.BoardId ?? string.Empty);
                        _debugBoard = requestedBoard;
                        if (req.GdbPort is > 0 and <= 65535) _openOcdGdbPort = req.GdbPort.Value;
                        if (req.TclPort is > 0 and <= 65535) _openOcdTclPort = req.TclPort.Value;
                    }
                    else
                    {
                        _debugBoard = string.Empty;
                        _openOcdLastError = null;
                    }
                }
            }

            if (req.GdbEnabled == false)
                StopOpenOcdSafe();

            var status = await StartOrRestartUnlockedAsync(canonicalBoardId ?? req.BoardId, pendingImport, req.GdbEnabled == true, ct).ConfigureAwait(false);
            await BroadcastStatusAndTelemetryAsync(clientId, status, reqId, ct).ConfigureAwait(false);
        }
        finally { ReleaseGateSafe(); }
    }

    public async Task HandleStopHilAsync(string clientId, McuStopHilPayload? req, string? reqId, CancellationToken ct)
    {
        if (!await TryAcquireGateAsync(ct).ConfigureAwait(false)) return;
        try
        {
            await TransitionToStoppingAndBroadcastAsync(ct).ConfigureAwait(false);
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
            var requestedBoardId = req.BoardId.Trim();
            var firmwarePath = (req.FirmwarePath ?? string.Empty).Trim();
            var currentProfile = getContext().ProfileId;
            var targetProfile = !string.IsNullOrWhiteSpace(req.ProfileId) ? req.ProfileId.Trim() : currentProfile;

            // Validate board and ELF32 firmware upfront WITHOUT stopping a healthy running HIL session.
            string? fault = null;
            RobotPackageDescriptor? descriptor = null;
            RenodeBoard? board = null;
            if (!TryResolveBoard(targetProfile, requestedBoardId, out descriptor, out board, out var resolveFault))
            {
                fault = resolveFault ?? $"Unknown board '{requestedBoardId}' for profile '{targetProfile}'.";
            }
            else if (board is not null)
            {
                try
                {
                    McuSimulation.ValidateBoardFirmware(board.Profile, firmwarePath);
                }
                catch (Exception ex)
                {
                    fault = ex.Message;
                }
            }

            if (fault is not null || descriptor is null || board is null)
            {
                var errMsg = fault ?? "Invalid firmware request.";
                logWarn("MCU", $"Firmware validation rejected for board '{requestedBoardId}': {errMsg}");
                var snapshot = RecordBoardValidationFault(board?.BoardId ?? requestedBoardId, errMsg);
                await BroadcastTelemetrySnapshotAsync(clientId, snapshot, reqId, ct).ConfigureAwait(false);
                return;
            }

            if (!string.IsNullOrWhiteSpace(req.ProfileId))
                updateContext(null, descriptor.ProfileId, null);

            lock (_stateGate)
            {
                _hilLastError = null;
                _boardFaultOverrides.Remove(board.BoardId);
                if (req.Mips is > 0)
                    _boardMipsOverrides[new BoardMipsKey(descriptor.ProfileId, board.BoardId)] = req.Mips.Value;
            }

            bool wasRunning = IsRunning;
            if (wasRunning)
            {
                // Release BoardStorage .lock held by active RenodeSession before importing firmware.
                await StopUnlockedAsync().ConfigureAwait(false);
                var storedPath = McuSimulation.ImportBoardFirmware(paths.ConfigDir, descriptor.ProfileId, board, firmwarePath);
                logInfo("MCU", $"Imported firmware for '{descriptor.ProfileId}/{board.BoardId}' into BoardStorage ({storedPath}); restarting HIL.");
                var status = await StartOrRestartUnlockedAsync(board.BoardId, pendingImport: null, armFirstBoardIfEmpty: false, ct).ConfigureAwait(false);
                if (getMessenger() is { } messenger)
                    await messenger.BroadcastAsync("mcu.hilStatus", status, ct: ct).ConfigureAwait(false);
                await BroadcastTelemetryAsync(clientId, reqId, ct).ConfigureAwait(false);
            }
            else
            {
                var storedPath = McuSimulation.ImportBoardFirmware(paths.ConfigDir, descriptor.ProfileId, board, firmwarePath);
                logInfo("MCU", $"Imported firmware for '{descriptor.ProfileId}/{board.BoardId}' into BoardStorage ({storedPath}).");
                lock (_stateGate)
                {
                    if (!string.Equals(currentProfile, descriptor.ProfileId, StringComparison.OrdinalIgnoreCase)
                        || !_mcuBoards.ContainsKey(board.BoardId))
                    {
                        InitializeBoardsLocked(descriptor.ProfileId);
                    }
                    else
                    {
                        var cur = _mcuBoards[board.BoardId];
                        var mips = _boardMipsOverrides.TryGetValue(new BoardMipsKey(descriptor.ProfileId, board.BoardId), out var ovMips) && ovMips > 0
                            ? ovMips
                            : cur.Mips;
                        _mcuBoards[board.BoardId] = cur with
                        {
                            FirmwarePath = storedPath,
                            Mips = mips,
                            FaultText = null
                        };
                    }
                }
                await BroadcastTelemetryAsync(clientId, reqId, ct).ConfigureAwait(false);
            }
        }
        finally { ReleaseGateSafe(); }
    }

    public async Task HandleResetBoardAsync(string clientId, McuResetBoardPayload? req, string? reqId, CancellationToken ct)
    {
        if (req is null || string.IsNullOrWhiteSpace(req.BoardId)) return;

        if (!await TryAcquireGateAsync(ct).ConfigureAwait(false)) return;
        try
        {
            var requestedBoardId = req.BoardId.Trim();
            var action = Enum.TryParse<BoardAction>(req.Action, ignoreCase: true, out var parsed) ? parsed : BoardAction.Restart;
            var ctx = getContext();
            TryResolveBoard(ctx.ProfileId, requestedBoardId, out var descriptor, out var board, out var resolveFault);
            var canonicalBoardId = board?.BoardId ?? requestedBoardId;

            McuSimulation? sim;
            lock (_stateGate) sim = _mcuSimulation;

            if (sim is not null && !sim.IsCompleted)
            {
                try
                {
                    await sim.ResetBoardAsync(canonicalBoardId, action).ConfigureAwait(false);
                    logInfo("MCU", $"Board '{canonicalBoardId}' reset ({action}).");
                    var refreshedPath = descriptor is not null && board is not null
                        ? McuSimulation.ResolveBoardFirmwarePath(paths.ConfigDir, descriptor.ProfileId, board)
                        : null;
                    lock (_stateGate)
                    {
                        _boardFaultOverrides.Remove(canonicalBoardId);
                        if (_mcuBoards.TryGetValue(canonicalBoardId, out var cur))
                        {
                            _mcuBoards[canonicalBoardId] = cur with
                            {
                                FirmwarePath = refreshedPath ?? cur.FirmwarePath,
                                FaultText = null
                            };
                        }
                    }
                }
                catch (Exception ex)
                {
                    logWarn("MCU", $"Board '{canonicalBoardId}' reset failed: {ex.Message}");
                    RecordBoardValidationFault(canonicalBoardId, ex.Message);
                }
            }
            else if (action is BoardAction.Restore or BoardAction.Clear)
            {
                if (descriptor is null || board is null)
                {
                    var err = resolveFault ?? $"Unknown board '{requestedBoardId}' for profile '{ctx.ProfileId}'.";
                    logWarn("MCU", $"Offline board {action} failed for '{requestedBoardId}': {err}");
                    RecordBoardValidationFault(requestedBoardId, err);
                }
                else
                {
                    try
                    {
                        var refreshedPath = action == BoardAction.Restore
                            ? McuSimulation.RestoreDefaultBoardFirmware(paths.ConfigDir, descriptor.ProfileId, board)
                            : McuSimulation.ClearBoardStorage(paths.ConfigDir, descriptor.ProfileId, board);
                        logInfo("MCU", $"Board '{board.BoardId}' {action} completed offline (firmware={refreshedPath}).");
                        lock (_stateGate)
                        {
                            _boardFaultOverrides.Remove(board.BoardId);
                            if (_mcuBoards.TryGetValue(board.BoardId, out var cur))
                            {
                                _mcuBoards[board.BoardId] = cur with
                                {
                                    FirmwarePath = refreshedPath,
                                    FaultText = null
                                };
                            }
                        }
                    }
                    catch (Exception ex)
                    {
                        logWarn("MCU", $"Offline board {action} failed for '{board.BoardId}': {ex.Message}");
                        RecordBoardValidationFault(board.BoardId, ex.Message);
                    }
                }
            }
            else if (descriptor is not null && board is not null)
            {
                var refreshedPath = McuSimulation.ResolveBoardFirmwarePath(paths.ConfigDir, descriptor.ProfileId, board);
                lock (_stateGate)
                {
                    _boardFaultOverrides.Remove(board.BoardId);
                    if (_mcuBoards.TryGetValue(board.BoardId, out var cur))
                        _mcuBoards[board.BoardId] = cur with { FirmwarePath = refreshedPath, FaultText = null };
                }
            }

            await BroadcastTelemetryAsync(clientId, reqId, ct).ConfigureAwait(false);
        }
        finally { ReleaseGateSafe(); }
    }

    public async Task HandleOpenOcdToggleAsync(string clientId, McuOpenOcdTogglePayload? req, string? reqId, CancellationToken ct)
    {
        if (req is null) return;

        if (!await TryAcquireGateAsync(ct).ConfigureAwait(false)) return;
        try
        {
            StopOpenOcdSafe();

            string targetBoard;
            bool unknownTarget = false;
            lock (_stateGate)
            {
                if (!string.IsNullOrWhiteSpace(req.BoardId))
                {
                    var requested = req.BoardId.Trim();
                    if (_mcuBoards.TryGetValue(requested, out var matched))
                    {
                        targetBoard = matched.BoardId;
                    }
                    else
                    {
                        targetBoard = requested;
                        unknownTarget = _mcuBoards.Count > 0;
                    }
                }
                else
                {
                    targetBoard = _mcuBoards.Values.OrderBy(b => b.BoardId, StringComparer.Ordinal).FirstOrDefault()?.BoardId ?? "board0";
                }
            }

            if (req.Enabled && unknownTarget)
            {
                if (getMessenger() is { } messenger)
                {
                    await messenger.SendToClientAsync(clientId, "engine.error",
                        new EngineErrorPayload("INVALID_MCU_REQUEST", $"Unknown MCU board '{targetBoard}'.", "mcu.openOcdToggle"),
                        reqId, ct).ConfigureAwait(false);
                }
                return;
            }

            int gdbPort = req.Enabled
                ? (req.GdbPort is > 0 and <= 65535 ? req.GdbPort.Value : DefaultOpenOcdGdbPort)
                : 0;
            int tclPort = req.TclPort is > 0 and <= 65535 ? req.TclPort.Value : DefaultOpenOcdTclPort;
            bool gdbConnected = false;
            string? fault = null;
            McuSimulation? sim;

            lock (_stateGate)
            {
                if (req.Enabled)
                {
                    _debugBoard = targetBoard;
                    _openOcdGdbPort = gdbPort;
                    _openOcdTclPort = tclPort;
                }
                else
                {
                    _debugBoard = string.Empty;
                }
                _openOcdLastError = null;
                sim = _mcuSimulation;
            }

            if (req.Enabled)
            {
                if (sim is not null && !sim.IsCompleted)
                {
                    try
                    {
                        sim.Update(BuildInputs());
                        (gdbConnected, fault) = await LaunchOpenOcdForRunningSimUnlockedAsync(sim, targetBoard, gdbPort, tclPort, ct).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        fault = ex.Message;
                        logWarn("OPENOCD", $"OpenOCD debug toggle failed for {targetBoard}: {ex.Message}");
                    }
                }
                else
                {
                    logInfo("OPENOCD", $"OpenOCD armed on GDB port {gdbPort} for board '{targetBoard}' (awaiting active Renode MCU session).");
                }
            }
            else
            {
                if (sim is not null && !sim.IsCompleted) sim.Update(BuildInputs());
                logInfo("OPENOCD", $"OpenOCD disabled for board '{targetBoard}'.");
            }

            lock (_stateGate)
            {
                _openOcdLastError = fault;
                foreach (var key in _mcuBoards.Keys.ToArray())
                {
                    var cur = _mcuBoards[key];
                    if (req.Enabled && string.Equals(key, targetBoard, StringComparison.OrdinalIgnoreCase))
                    {
                        if (fault is null) _boardFaultOverrides.Remove(key);
                        _mcuBoards[key] = cur with
                        {
                            GdbPort = gdbPort,
                            GdbConnected = gdbConnected,
                            GdbEnabled = true,
                            FaultText = fault
                        };
                    }
                    else
                    {
                        _mcuBoards[key] = cur with
                        {
                            GdbPort = 0,
                            GdbConnected = false,
                            GdbEnabled = false,
                            FaultText = !req.Enabled && string.Equals(key, targetBoard, StringComparison.OrdinalIgnoreCase)
                                ? (_boardFaultOverrides.TryGetValue(key, out var boardErr) ? boardErr : null)
                                : cur.FaultText
                        };
                    }
                }
            }

            await BroadcastTelemetryAsync(clientId, reqId, ct).ConfigureAwait(false);
            if (!_disposed && getMessenger() is { } statusMessenger)
                await statusMessenger.BroadcastAsync("mcu.hilStatus", BuildStatus(), ct: ct).ConfigureAwait(false);
        }
        finally { ReleaseGateSafe(); }
    }

    private async Task<(bool Connected, string? Fault)> LaunchOpenOcdForRunningSimUnlockedAsync(
        McuSimulation sim,
        string targetBoard,
        int gdbPort,
        int tclPort,
        CancellationToken ct)
    {
        // Wait for RenodeSession.SetDebugBoard(targetBoard) to finish binding the SWD LiveMemServer
        // and updating user_data/swd. Never overwrite gdbPort with sim.DebugPort (that is the SWD TCP port!).
        var sw = Stopwatch.StartNew();
        while ((!string.Equals(sim.ActiveDebugBoard, targetBoard, StringComparison.OrdinalIgnoreCase) || sim.DebugPort <= 0)
               && sw.ElapsedMilliseconds < 2000
               && !sim.IsCompleted
               && !ct.IsCancellationRequested)
        {
            await Task.Delay(25, ct).ConfigureAwait(false);
        }

        ct.ThrowIfCancellationRequested();

        if (!string.Equals(sim.ActiveDebugBoard, targetBoard, StringComparison.OrdinalIgnoreCase) || sim.DebugPort <= 0)
        {
            return (false, $"Timed out waiting for SWD debug endpoint on board '{targetBoard}'.");
        }

        var proc = McuHilBridgeSupport.TryStartOpenOcd(paths, gdbPort, tclPort, logWarn);
        if (proc is null)
        {
            return (false, "SimMaster.OpenOcd helper binary was not found or failed to start.");
        }

        lock (_stateGate)
            _openOcdProcess = proc;

        if (OpenOcdStartupVerifyMs > 0)
            await Task.Delay(OpenOcdStartupVerifyMs, ct).ConfigureAwait(false);

        bool alive;
        int exitCode = 0;
        try
        {
            alive = !proc.HasExited;
            if (!alive) exitCode = proc.ExitCode;
        }
        catch
        {
            alive = false;
        }

        if (!alive)
        {
            StopOpenOcdSafe();
            var err = $"SimMaster.OpenOcd exited prematurely (code {exitCode}) on GDB port {gdbPort}.";
            logWarn("OPENOCD", err);
            return (false, err);
        }

        logInfo("OPENOCD", $"OpenOCD active for board '{targetBoard}' on GDB port {gdbPort} (TCL {tclPort}, SWD 127.0.0.1:{sim.DebugPort}).");
        return (true, null);
    }

    private async Task<McuHilStatusDto> StartOrRestartUnlockedAsync(
        string? targetBoardId,
        PendingFirmwareImport? pendingImport,
        bool armFirstBoardIfEmpty,
        CancellationToken ct)
    {
        await StopUnlockedAsync().ConfigureAwait(false);
        var ctx = getContext();

        if (pendingImport is { } import)
        {
            try
            {
                McuSimulation.ImportBoardFirmware(paths.ConfigDir, import.ProfileId, import.Board, import.SourceElfPath);
            }
            catch (Exception ex)
            {
                InitializeBoardsFromCatalog(ctx.ProfileId);
                ApplyBoardFault(import.Board.BoardId, ex.Message);
                return BuildStatus();
            }
        }

        double publishHz;
        Dictionary<string, McuBoardOverride> mipsOverridesCopy;
        HilPropSyncState propSync;
        RemoteRobotObstacle[] remoteObstacles;
        Vt13State lastVt13;
        lock (_stateGate)
        {
            publishHz = _hilPublishHz;
            mipsOverridesCopy = BuildProfileMipsOverridesLocked(ctx.ProfileId);
            propSync = _lastPropSync;
            remoteObstacles = _lastRemoteObstacles;
            lastVt13 = _lastVt13;
            _hilLastError = null;
            _openOcdLastError = null;
            _boardFaultOverrides.Clear();
            _phase = "starting";
        }

        InitializeBoardsFromCatalog(ctx.ProfileId);
        if (armFirstBoardIfEmpty)
        {
            lock (_stateGate)
            {
                if (string.IsNullOrEmpty(_debugBoard))
                    _debugBoard = _mcuBoards.Values.OrderBy(b => b.BoardId, StringComparer.Ordinal).FirstOrDefault()?.BoardId ?? string.Empty;
            }
        }
        lock (_stateGate) ResetBoardsToStoppedLocked();

        // Immediately emit explicit starting phase with zeroed RTF/Load/CPU so UI shows "启动中…" and never displays stale metrics.
        if (!_disposed && getMessenger() is { } startingMessenger)
        {
            var startingStatus = BuildStatus();
            await startingMessenger.BroadcastAsync("mcu.hilStatus", startingStatus, ct: ct).ConfigureAwait(false);
            await startingMessenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(startingStatus.Boards), ct: ct).ConfigureAwait(false);
        }

        string? fault = null;
        if (string.IsNullOrWhiteSpace(renodeDir))
        {
            fault = "Portable Renode runtime directory was not found.";
        }
        else
        {
            try
            {
                var descriptor = EngineAssetLocator.ResolveRobotDescriptor(assets, ctx.ProfileId);
                lock (_stateGate)
                    mipsOverridesCopy = BuildProfileMipsOverridesLocked(descriptor.ProfileId);
                fault = McuHilBridgeSupport.ValidateEcuPackage(descriptor, ctx.ProfileId, paths.ConfigDir, renodeDir, out var packageDir, out var ecu);
                if (fault is null && packageDir is not null && ecu is not null)
                    fault = await BootSimulationUnlockedAsync(ctx, packageDir, descriptor, ecu, mipsOverridesCopy, propSync, remoteObstacles, lastVt13, publishHz, ct).ConfigureAwait(false);
            }
            catch (Exception ex)
            {
                fault = ex.Message;
                renodeLogs.AppendFormatted("ERROR", "MCU-HIL", ex.Message);
                logWarn("MCU", $"MCU HIL startup failed for {ctx.ProfileId}: {ex.Message}");
            }
        }
        if (fault is not null) ApplyBoardFault(targetBoardId, fault);
        return BuildStatus();
    }

    private async Task<string?> BootSimulationUnlockedAsync(
        SessionContextSnapshot ctx, string packageDir, RobotPackageDescriptor descriptor, EcuPackage ecu,
        Dictionary<string, McuBoardOverride> mipsOverridesCopy, HilPropSyncState propSync,
        RemoteRobotObstacle[] remoteObstacles, Vt13State lastVt13, double publishHz, CancellationToken ct)
    {
        string armedDebugBoard;
        int gdbPort;
        int tclPort;
        lock (_stateGate)
        {
            // Normalize armed debug board against this profile's ECU boards so switching robots never crashes SetDebugBoard.
            var matchedBoard = string.IsNullOrEmpty(_debugBoard)
                ? null
                : ecu.Boards.FirstOrDefault(b => string.Equals(b.BoardId, _debugBoard, StringComparison.OrdinalIgnoreCase));
            _debugBoard = matchedBoard?.BoardId ?? string.Empty;
            armedDebugBoard = _debugBoard;
            gdbPort = _openOcdGdbPort;
            tclPort = _openOcdTclPort;
        }

        var slot = Enum.IsDefined(typeof(RobotSlotId), ctx.RobotId) && ctx.RobotId > 0 ? (RobotSlotId)ctx.RobotId : RobotSlotId.Red3Infantry;
        var hilCacheDir = string.IsNullOrWhiteSpace(paths.CacheDir) ? Path.Combine(paths.ConfigDir, "cache") : paths.CacheDir;
        var world = MujocoArenaPhysicsWorld.LoadForHil(ctx.ArenaMapId, slot, descriptor, assets, hilCacheDir);
        McuSimulation? sim = null;
        bool transferred = false;
        try
        {
            Vector3? customSpawnPos;
            float? customSpawnYaw;
            lock (_stateGate)
            {
                customSpawnPos = _customSpawnPos;
                customSpawnYaw = _customSpawnYaw;
            }
            if (customSpawnPos.HasValue && customSpawnYaw.HasValue)
            {
                world.ResetRobotPose(customSpawnPos.Value, customSpawnYaw.Value, 0f, snapToGround: true);
            }
            world.SyncProps(in propSync);
            if (remoteObstacles.Length > 0) world.SyncRemotePoses(remoteObstacles);

            sim = new McuSimulation(
                paths, packageDir, descriptor, world, slot, BuildInputs(world),
                line => { renodeLogs.Append(line); logger.Debug("RENODE", line); },
                previousShutdown: null, renodeDir: renodeDir, boardOverrides: mipsOverridesCopy);

            if (!lastVt13.Equals(default))
            {
                sim.SetRemote(new Vt13State(
                    Mode: lastVt13.Mode, LeftX: lastVt13.LeftX, LeftY: lastVt13.LeftY,
                    RightX: lastVt13.RightX, RightY: lastVt13.RightY, Wheel: lastVt13.Wheel,
                    Pause: lastVt13.Pause, Fn1: lastVt13.Fn1, Fn2: lastVt13.Fn2,
                    Trigger: lastVt13.Trigger, Disconnected: lastVt13.Disconnected));
                if (!lastVt13.Disconnected)
                {
                    sim.SetViewportInput(new Vt13State(
                        MouseLeft: lastVt13.MouseLeft, MouseRight: lastVt13.MouseRight,
                        MouseMiddle: lastVt13.MouseMiddle, Keys: lastVt13.Keys));
                }
            }
            var bootDeadline = Stopwatch.StartNew();
            while (!sim.IsRunning && !sim.IsCompleted && sim.Failure is null
                   && bootDeadline.ElapsedMilliseconds < BootTimeoutMs && !ct.IsCancellationRequested)
            {
                await Task.Delay(25, ct).ConfigureAwait(false);
            }

            ct.ThrowIfCancellationRequested();

            if (sim.Failure is { } startupError)
            {
                await StopSimulationSafeAsync(sim).ConfigureAwait(false);
                sim = null;
                world.Dispose();
                return startupError.Message;
            }

            if (!sim.IsRunning)
            {
                bool completedEarly = sim.IsCompleted;
                await StopSimulationSafeAsync(sim).ConfigureAwait(false);
                sim = null;
                world.Dispose();
                return completedEarly
                    ? "MCU HIL simulation exited before completing boot."
                    : $"MCU HIL simulation did not finish booting within {BootTimeoutMs / 1000.0:F0}s.";
            }

            bool openOcdConnected = false;
            string? openOcdFault = null;
            if (!string.IsNullOrEmpty(armedDebugBoard))
            {
                (openOcdConnected, openOcdFault) = await LaunchOpenOcdForRunningSimUnlockedAsync(sim, armedDebugBoard, gdbPort, tclPort, ct).ConfigureAwait(false);
            }

            var startedSim = sim;
            var pubCts = new CancellationTokenSource();
            try
            {
                lock (_stateGate)
                {
                    _openOcdLastError = openOcdFault;
                    _phase = "running";
                    McuHilBridgeSupport.ApplyStartedBoardsLocked(
                        _mcuBoards, paths.ConfigDir, descriptor.ProfileId, ecu, mipsOverridesCopy,
                        startedSim, armedDebugBoard, gdbPort, openOcdConnected, openOcdFault);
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

            NotifyCdcChannelsChanged(startedSim.Cdc);
            logInfo("MCU", $"Single-robot MCU HIL started: arena={world.ArenaId}, profile={ctx.ProfileId}, slot={slot}, publishHz={publishHz:F0}, props={world.PropJointCount}");
            return null;
        }
        catch
        {
            if (!transferred)
            {
                StopOpenOcdSafe();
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
                CanRxRateHz = 0.0,
                UptimeUs = 0
            };
        }
    }

    private void ApplyBoardFault(string? targetBoardId, string fault)
    {
        lock (_stateGate)
        {
            _hilLastError = fault;
            _phase = "error";
            McuHilBridgeSupport.ApplyBoardFaultLocked(_mcuBoards, targetBoardId, fault);
        }
    }

    private async Task TransitionToStoppingAndBroadcastAsync(CancellationToken ct)
    {
        bool hadSim;
        lock (_stateGate)
        {
            hadSim = _mcuSimulation is not null || _hilWorld is not null || string.Equals(_phase, "starting", StringComparison.Ordinal);
            if (!hadSim) return;
            _phase = "stopping";
            ResetBoardsToStoppedLocked();
        }
        if (!_disposed && getMessenger() is { } messenger)
        {
            var stoppingStatus = BuildStatus();
            await messenger.BroadcastAsync("mcu.hilStatus", stoppingStatus, ct: ct).ConfigureAwait(false);
        }
    }

    private IReadOnlyList<McuBoardTelemetryDto> RecordBoardValidationFault(string boardId, string fault)
    {
        lock (_stateGate)
        {
            _hilLastError = fault;
            _boardFaultOverrides[boardId] = fault;
            if (_mcuBoards.TryGetValue(boardId, out var existing))
            {
                _mcuBoards[boardId] = existing with { FaultText = fault };
            }
            else if (_mcuSimulation is null || _mcuSimulation.IsCompleted)
            {
                _mcuBoards[boardId] = new McuBoardTelemetryDto(boardId, boardId, "mcu", "", false, 0, 45, 0, false, 0, 0, 0, 0, fault);
            }
            return GetBoardsSnapshotLocked();
        }
    }

    private async Task StopUnlockedAsync()
    {
        StopOpenOcdSafe();
        CancellationTokenSource? pubCts;
        Task? pubTask;
        McuSimulation? sim;
        MujocoArenaPhysicsWorld? world;
        bool hadSim;
        lock (_stateGate)
        {
            pubCts = _hilPublishCts;
            pubTask = _hilPublishTask;
            sim = _mcuSimulation;
            world = _hilWorld;
            hadSim = sim is not null;
            _hilPublishCts = null;
            _hilPublishTask = null;
            _mcuSimulation = null;
            _hilWorld = null;
            _hilLastError = null;
            _phase = "idle";
            _boardFaultOverrides.Clear();
            ResetBoardsToStoppedLocked();
        }
        try { pubCts?.Cancel(); } catch { }
        if (pubTask is not null) { try { await pubTask.WaitAsync(TimeSpan.FromSeconds(2)).ConfigureAwait(false); } catch { } }
        pubCts?.Dispose();
        if (sim is not null) await StopSimulationSafeAsync(sim).ConfigureAwait(false);
        world?.Dispose();
        // Re-zero after the publish loop has exited so a final racing tick cannot leave stale CAN rates.
        lock (_stateGate)
        {
            _phase = "idle";
            ResetBoardsToStoppedLocked();
        }
        if (hadSim) NotifyCdcChannelsChanged([]);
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
                    StopOpenOcdSafe();
                    ApplyBoardFault(null, failure.Message);
                    NotifyCdcChannelsChanged([]);
                    if (getMessenger() is { } errMessenger)
                    {
                        var status = BuildStatus();
                        await errMessenger.BroadcastAsync("mcu.hilStatus", status, ct: ct).ConfigureAwait(false);
                        await errMessenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(status.Boards), ct: ct).ConfigureAwait(false);
                    }
                    ScheduleEndedSessionCleanup(world, sim);
                    break;
                }

                if (sim.IsCompleted)
                {
                    if (!ct.IsCancellationRequested)
                    {
                        logInfo("MCU", "MCU HIL simulation completed; broadcasting stopped status.");
                        StopOpenOcdSafe();
                        lock (_stateGate)
                        {
                            _phase = "idle";
                            ResetBoardsToStoppedLocked();
                        }
                        NotifyCdcChannelsChanged([]);
                        if (getMessenger() is { } doneMessenger)
                        {
                            var status = BuildStatus();
                            await doneMessenger.BroadcastAsync("mcu.hilStatus", status, ct: ct).ConfigureAwait(false);
                            await doneMessenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(status.Boards), ct: ct).ConfigureAwait(false);
                        }
                        ScheduleEndedSessionCleanup(world, sim);
                    }
                    break;
                }

                HilRobotPoseSnapshot pose;
                try { pose = world.CapturePoseSnapshot(); } catch (ObjectDisposedException) { break; }

                // Refresh RefereeState pose (0x0203 robot_pos, 0x020B ground_robot_position) and UnixTimeUs (~20 Hz)
                // even in FreeRoam / idle stages when no MatchSnapshot changes arrive via sim.refereeSync.
                if (tick % 3 == 0)
                    sim.Update(BuildInputs(world, pose));

                var snap = sim.Snapshot;
                var localScale = Math.Max(0.0, sim.Rate);
                var sysCpu = SampleSystemCpuPct();
                List<HilShotEventDto>? shots = null;
                while (sim.TryReadShot(out var shot))
                {
                    shots ??= [];
                    shots.Add(new HilShotEventDto(new Vec3Dto(shot.Origin.X, shot.Origin.Y, shot.Origin.Z), new Vec3Dto(shot.Velocity.X, shot.Velocity.Y, shot.Velocity.Z)));
                }

                IReadOnlyList<McuBoardTelemetryDto> boardsSnapshot;
                IReadOnlyList<McuMotorTelemetryDto>? motorsDto;
                string phase;
                string debugBoard;
                int gdbPort;
                lock (_stateGate)
                {
                    motorsDto = McuHilBridgeSupport.ApplySnapshotToBoardsLocked(
                        _mcuBoards, snap, sim.IsRunning, localScale,
                        _debugBoard, _openOcdGdbPort, IsOpenOcdAliveLocked(), _openOcdLastError,
                        _boardFaultOverrides);
                    boardsSnapshot = GetBoardsSnapshotLocked();
                    phase = _phase;
                    debugBoard = _debugBoard;
                    gdbPort = _openOcdGdbPort;
                }

                if (getMessenger() is { } messenger)
                {
                    var posePayload = McuHilBridgeSupport.BuildPosePayload(pose, sim, snap, localScale, sysCpu, phase, debugBoard, gdbPort, boardsSnapshot, motorsDto, shots);
                    await messenger.BroadcastAsync("mcu.hilPose", posePayload, ct: ct).ConfigureAwait(false);
                    if (++tick % 6 == 0)
                        await messenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(boardsSnapshot), ct: ct).ConfigureAwait(false);
                }
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex) { logWarn("MCU", $"MCU HIL publish loop terminated unexpectedly: {ex.Message}"); }
    }

    private void ScheduleEndedSessionCleanup(MujocoArenaPhysicsWorld endedWorld, McuSimulation endedSim)
    {
        _ = Task.Run(async () =>
        {
            if (!await TryAcquireGateAsync(CancellationToken.None).ConfigureAwait(false))
                return;
            try
            {
                CancellationTokenSource? pubCts = null;
                Task? pubTask = null;
                McuSimulation? simToStop = null;
                MujocoArenaPhysicsWorld? worldToDispose = null;
                lock (_stateGate)
                {
                    if (!ReferenceEquals(_mcuSimulation, endedSim) && !ReferenceEquals(_hilWorld, endedWorld))
                        return;

                    if (ReferenceEquals(_mcuSimulation, endedSim))
                    {
                        simToStop = _mcuSimulation;
                        _mcuSimulation = null;
                    }
                    if (ReferenceEquals(_hilWorld, endedWorld))
                    {
                        worldToDispose = _hilWorld;
                        _hilWorld = null;
                    }
                    pubCts = _hilPublishCts;
                    pubTask = _hilPublishTask;
                    _hilPublishCts = null;
                    _hilPublishTask = null;
                }

                if (pubTask is not null)
                {
                    try { await pubTask.WaitAsync(TimeSpan.FromSeconds(1)).ConfigureAwait(false); } catch { }
                }
                try { pubCts?.Dispose(); } catch { }
                if (simToStop is not null)
                    await StopSimulationSafeAsync(simToStop).ConfigureAwait(false);
                if (worldToDispose is not null)
                {
                    try { worldToDispose.Dispose(); } catch { }
                }
            }
            finally
            {
                ReleaseGateSafe();
            }
        });
    }

    private void InitializeBoardsLocked(string profileId)
    {
        var profileMips = BuildProfileMipsMapLocked(profileId);
        _boardFaultOverrides.Clear();
        McuHilBridgeSupport.InitializeBoardsLocked(_mcuBoards, assets, paths.ConfigDir, profileId, profileMips, logWarn);

        if (!string.IsNullOrEmpty(_debugBoard))
        {
            if (_mcuBoards.TryGetValue(_debugBoard, out var dbgBoard))
            {
                _debugBoard = dbgBoard.BoardId;
                _mcuBoards[_debugBoard] = dbgBoard with
                {
                    GdbPort = _openOcdGdbPort,
                    GdbConnected = IsOpenOcdAliveLocked(),
                    GdbEnabled = true
                };
            }
            else
            {
                _debugBoard = string.Empty;
                _openOcdLastError = null;
            }
        }
    }

    private Dictionary<string, int> BuildProfileMipsMapLocked(string profileId)
    {
        var map = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
        foreach (var (key, mips) in _boardMipsOverrides)
        {
            if (string.Equals(key.ProfileId, profileId, StringComparison.OrdinalIgnoreCase) && mips > 0)
                map[key.BoardId] = mips;
        }
        return map;
    }

    private Dictionary<string, McuBoardOverride> BuildProfileMipsOverridesLocked(string profileId)
    {
        var map = new Dictionary<string, McuBoardOverride>(StringComparer.OrdinalIgnoreCase);
        foreach (var (key, mips) in _boardMipsOverrides)
        {
            if (string.Equals(key.ProfileId, profileId, StringComparison.OrdinalIgnoreCase) && mips > 0)
                map[key.BoardId] = new McuBoardOverride(FirmwarePath: null, Mips: mips);
        }
        return map;
    }

    private bool TryResolveBoard(
        string profileId,
        string boardId,
        out RobotPackageDescriptor? descriptor,
        out RenodeBoard? board,
        out string? error)
    {
        descriptor = null;
        board = null;
        error = null;
        try
        {
            descriptor = EngineAssetLocator.ResolveRobotDescriptor(assets, profileId);
            var packageDir = descriptor.DirectoryPath;
            if (string.IsNullOrWhiteSpace(packageDir) || !Directory.Exists(packageDir))
            {
                error = $"Robot package directory missing for '{profileId}'.";
                return false;
            }
            if (!File.Exists(Path.Combine(packageDir, "ecu.json")))
            {
                error = $"ECU manifest (ecu.json) missing for '{profileId}'.";
                return false;
            }
            var ecu = new EcuPackage(packageDir);
            board = ecu.Boards.FirstOrDefault(b => string.Equals(b.BoardId, boardId, StringComparison.OrdinalIgnoreCase));
            if (board is null)
            {
                error = $"Unknown board '{boardId}' in robot profile '{descriptor.ProfileId}'.";
                return false;
            }
            return true;
        }
        catch (Exception ex)
        {
            error = ex.Message;
            return false;
        }
    }

    private IReadOnlyList<McuBoardTelemetryDto> GetBoardsSnapshotLocked() =>
        _mcuBoards.Values.OrderBy(b => b.BoardId, StringComparer.Ordinal).ToArray();

    private bool IsOpenOcdAliveLocked()
    {
        if (_openOcdProcess is null) return false;
        try { return !_openOcdProcess.HasExited; }
        catch { return false; }
    }

    private void StopOpenOcdSafe()
    {
        Process? proc;
        lock (_stateGate)
        {
            proc = _openOcdProcess;
            _openOcdProcess = null;
            _openOcdLastError = null;
        }
        McuHilBridgeSupport.StopOpenOcd(ref proc);
    }

    private void NotifyCdcChannelsChanged(IReadOnlyList<CdcChannel> channels)
    {
        var handler = CdcChannelsChanged;
        if (handler is null) return;
        try
        {
            handler(channels);
        }
        catch (Exception ex)
        {
            logWarn("MCU", $"CdcChannelsChanged subscriber error: {ex.Message}");
        }
    }

    private double SampleSystemCpuPct()
    {
        var now = Stopwatch.GetTimestamp();
        var minInterval = (long)(Stopwatch.Frequency * 0.75);
        lock (_stateGate)
        {
            if (_lastCpuSampleTicks != 0 && now - _lastCpuSampleTicks < minInterval)
                return _cachedSystemCpuPct;
            _lastCpuSampleTicks = now;
        }
        try
        {
            if (_systemCpuSampler.TrySampleSystemCpuPercent(out var sysCpu, out _) && double.IsFinite(sysCpu))
            {
                var clamped = Math.Clamp(Math.Round(sysCpu, 1), 0.0, 100.0);
                lock (_stateGate) _cachedSystemCpuPct = clamped;
                return clamped;
            }
        }
        catch { }
        lock (_stateGate) return _cachedSystemCpuPct;
    }

    private McuHilStatusDto BuildStatus()
    {
        var ctx = getContext();
        bool runningNow;
        string phase;
        lock (_stateGate)
        {
            runningNow = _mcuSimulation is { IsCompleted: false, Failure: null };
            phase = _phase;
        }

        double sampledHostCpu = runningNow && string.Equals(phase, "running", StringComparison.Ordinal)
            ? SampleSystemCpuPct()
            : 0.0;

        lock (_stateGate)
        {
            bool running = _mcuSimulation is { IsCompleted: false, Failure: null };
            string effectivePhase = running ? "running" : _phase;
            double rtf = running && string.Equals(effectivePhase, "running", StringComparison.Ordinal)
                ? Math.Max(0.0, _mcuSimulation!.Rate)
                : 0.0;
            double loadPct = running && string.Equals(effectivePhase, "running", StringComparison.Ordinal)
                && double.IsFinite(_mcuSimulation!.CpuLoadPct) && _mcuSimulation.CpuLoadPct >= 0
                ? _mcuSimulation.CpuLoadPct
                : 0.0;
            double hostCpu = running && string.Equals(effectivePhase, "running", StringComparison.Ordinal)
                ? sampledHostCpu
                : 0.0;
            bool gdbEnabled = !string.IsNullOrEmpty(_debugBoard);
            return new McuHilStatusDto(
                Running: running,
                ArenaId: ArenaMapMetadata.GetArenaIdString(ctx.ArenaMapId),
                ProfileId: ctx.ProfileId,
                RobotId: ctx.RobotId,
                LocalRobotTimeScale: rtf,
                PublishHz: _hilPublishHz,
                RenodeAvailable: !string.IsNullOrEmpty(renodeDir),
                PropJointCount: _hilWorld?.PropJointCount ?? 0,
                ActiveRemoteCount: _hilWorld?.ActiveRemoteCount ?? 0,
                Boards: GetBoardsSnapshotLocked(),
                Error: _hilLastError,
                SystemCpuPct: hostCpu,
                Phase: effectivePhase,
                Rtf: rtf,
                LoadPct: loadPct,
                CpuLoadPct: loadPct,
                HostCpuPct: hostCpu,
                CpuUsagePct: hostCpu,
                GdbEnabled: gdbEnabled,
                GdbBoardId: gdbEnabled ? _debugBoard : null,
                GdbPort: gdbEnabled ? _openOcdGdbPort : 0);
        }
    }

    private McuInputs BuildInputs(MujocoArenaPhysicsWorld? worldOverride = null, HilRobotPoseSnapshot? preCapturedPose = null)
    {
        var ctx = getContext();
        double voltage, friction, resistanceMilliOhm, muzzleSpeedRangeMps;
        bool chassisUnlimitedPower, superCapEnabled;
        int ballisticDispersionDistM;
        string debugBoard;
        MujocoArenaPhysicsWorld? world;
        RemoteRobotObstacle[] remoteObstacles;
        lock (_stateGate)
        {
            voltage = _hilSupplyVoltage;
            friction = _hilWheelFriction;
            resistanceMilliOhm = _hilBatteryResistanceMilliOhm;
            chassisUnlimitedPower = _hilChassisUnlimitedPower;
            superCapEnabled = _hilSuperCapEnabled;
            muzzleSpeedRangeMps = _hilMuzzleSpeedRangeMps;
            ballisticDispersionDistM = _hilBallisticDispersionDistM;
            debugBoard = _debugBoard;
            world = worldOverride ?? _hilWorld;
            remoteObstacles = _lastRemoteObstacles;
        }
        return McuHilBridgeSupport.BuildMcuInputs(
            ctx, world, voltage, friction, debugBoard, resistanceMilliOhm, remoteObstacles, preCapturedPose,
            chassisUnlimitedPower, superCapEnabled, muzzleSpeedRangeMps, ballisticDispersionDistM);
    }

    private async Task BroadcastStatusAndTelemetryAsync(string clientId, McuHilStatusDto status, string? reqId, CancellationToken ct)
    {
        if (getMessenger() is not { } messenger) return;
        await messenger.SendToClientAsync(clientId, "mcu.hilStatus", status, reqId, ct).ConfigureAwait(false);
        await messenger.BroadcastAsync("mcu.hilStatus", status, excludeClientId: clientId, ct).ConfigureAwait(false);
        await messenger.BroadcastAsync("mcu.telemetry", new McuTelemetryEventPayload(status.Boards), ct: ct).ConfigureAwait(false);
    }

    private async Task BroadcastTelemetryAsync(string clientId, string? reqId, CancellationToken ct) =>
        await BroadcastTelemetrySnapshotAsync(clientId, GetBoardsSnapshot(), reqId, ct).ConfigureAwait(false);

    private async Task BroadcastTelemetrySnapshotAsync(string clientId, IReadOnlyList<McuBoardTelemetryDto> boards, string? reqId, CancellationToken ct)
    {
        if (getMessenger() is not { } messenger) return;
        var payload = new McuTelemetryEventPayload(boards);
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
            StopOpenOcdSafe();
            await StopUnlockedAsync().ConfigureAwait(false);
        }
        finally
        {
            _systemCpuSampler.Dispose();
            _mcuGate.Release();
            _mcuGate.Dispose();
        }
    }
}
