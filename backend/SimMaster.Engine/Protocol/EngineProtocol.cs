using System.Text.Json;
using System.Text.Json.Serialization;

namespace SimMaster.Engine.Protocol;

/// <summary>
/// Wire constants and DTOs synchronized with web/src/contracts/LocalEngineProtocol.ts,
/// EngineCapabilities.ts, IRenderBackend.ts, ISimulationSession.ts, and NetworkTypes.ts.
/// </summary>
public static class EngineProtocolConstants
{
    public const string EngineVersion = "0.13.0";
    public const int ProtocolVersion = 1;
    public const int DefaultPort = 18740;
    public const uint SmicMagic = 0x534D4943u; // "SMIC"
    public const int SmicHeaderBytes = 32;
    public const uint SmldMagic = 0x534D4C44u; // "SMLD"
    public const int SmldHeaderBytes = 32;
}

public enum SmicCodec : uint
{
    Mjpeg = 1,
    H264 = 2,
    Rgba8 = 3,
    BayerRg8 = 4
}

public static class EngineJson
{
    public static readonly JsonSerializerOptions Options = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        NumberHandling = JsonNumberHandling.AllowNamedFloatingPointLiterals
    };
}

public sealed record HealthResponseDto(
    bool Ok,
    string EngineVersion,
    int Pid,
    int ProtocolVersion,
    int Port);

public sealed record CacheClearResponseDto(
    bool Ok,
    long ClearedBytes,
    int DeletedFiles,
    bool RenderShaderCacheCleared,
    bool PhysicsCacheCleared,
    string CacheDir,
    string ShaderCachePath,
    int LockedFilesCount,
    bool RenderStopped,
    bool RestartRequired,
    string? Error = null);

public sealed record IncomingEngineEnvelope(
    string? Id,
    string Type,
    JsonElement Payload);

public sealed record OutgoingEngineEnvelope<T>(
    string? Id,
    string Type,
    T Payload);

public sealed record EngineHelloPayload(
    int ProtocolVersion,
    string AppVersion,
    string ClientId,
    string ClientKind,
    string ClientLabel,
    string? Token = null);

public sealed record EngineCapabilitiesDto(
    bool LocalEngineConnected,
    bool IsElectronShell,
    IReadOnlyList<string> AvailableMcuBackends,
    bool CanUseOpenOcd,
    bool CanBridgeWslSensors,
    bool CanUseNativeRender,
    bool AllowDirectControlInRoom,
    IReadOnlyList<string> AvailableRenderBackends,
    bool HasWebGpu,
    bool IsSecureContext);

public sealed record ControlLeaseStateDto(
    string? ActiveControllerClientId,
    string? ActiveControllerKind,
    string? ActiveControllerLabel,
    bool IsSelfActiveController,
    int ConnectedClientsCount,
    long LeaseEpoch);

public sealed record GpuAdapterInfoDto(
    string Id,
    string Name,
    string Vendor,
    string Kind,
    bool? IsActive = null,
    bool? HwRtCapable = null);

public sealed record RenderAdapterDetailDto(
    int Index,
    string Name,
    string Type,
    long VramMb,
    bool HwRtCapable);

public sealed record RenderStatusDto(
    bool Available,
    bool Running,
    string ShmName,
    int Width,
    int Height,
    string BackendName,
    string ActiveGpu,
    int ActiveAdapterIndex = 0,
    IReadOnlyList<RenderAdapterDetailDto>? AdapterDetails = null,
    string? StartupStage = null,
    double? StartupProgress = null,
    int? StartupCurrent = null,
    int? StartupTotal = null,
    bool? StartupColdCompile = null,
    string? StartupMessage = null);

public sealed record SensorSerialNodeInfoDto(
    string BoardName,
    string PeripheralName,
    string DevicePath,
    bool Opened,
    double? TxBytesPerSec = null,
    double? RxBytesPerSec = null);

public sealed record CameraLiveSettingsDto(
    int Width,
    int Height,
    double FrameRate,
    double ExposureUs,
    double GainDb,
    bool AutoExposure,
    bool Streaming,
    long Revision);

public sealed record SensorsBridgeStatusDto(
    bool Enabled,
    int UsbipPort,
    bool UsbipListening,
    string CameraMode,
    int CameraWidth,
    int CameraHeight,
    double CameraFps,
    string CameraSource,
    double CameraBandwidthMbps,
    bool CdcSerialAttached,
    bool Mid360UdpEnabled,
    string Mid360TargetHost,
    int Mid360TargetPort,
    long Mid360PointsPerSec,
    string SelectedWslDistro,
    IReadOnlyList<string> AvailableWslDistros,
    string? LastError,
    bool CdcSerialEnabled = false,
    double? CameraExposureMs = null,
    double? CameraGainDb = null,
    IReadOnlyList<string>? CameraNodes = null,
    string? CameraVendorProduct = null,
    string? CameraModelName = null,
    string? CameraSerialNumber = null,
    string? CameraCustomName = null,
    string? CameraDeviceName = null,
    string? CameraSymlink = null,
    IReadOnlyList<SensorSerialNodeInfoDto>? SerialNodes = null,
    string? SerialVendorProduct = null,
    string? SerialDeviceName = null,
    string? SerialSerialNumber = null,
    string? SerialSymlink = null,
    string? LidarSourceIp = null,
    int? LidarPointHz = null,
    int? LidarImuHz = null,
    double? LidarNoiseMm = null,
    CameraLiveSettingsDto? CameraLiveSettings = null,
    double? CameraMeasuredFps = null,
    bool? SavedCdcSerialEnabled = null,
    bool? SavedCameraEnabled = null,
    bool? SavedMid360UdpEnabled = null);

public sealed record McuBoardTelemetryDto(
    string BoardId,
    string BoardName,
    string Role,
    string FirmwarePath,
    bool Running,
    double SimSpeedRatio,
    int Mips,
    int GdbPort,
    bool GdbConnected,
    double CanTxRateHz,
    double CanRxRateHz,
    long UartTxBytes,
    long UartRxBytes,
    string? FaultText,
    bool GdbEnabled = false,
    long UptimeUs = 0,
    bool UserFirmware = false);

public sealed record EngineWelcomePayload(
    int ProtocolVersion,
    string EngineVersion,
    int EnginePid,
    string OsPlatform,
    EngineCapabilitiesDto Capabilities,
    ControlLeaseStateDto Lease,
    IReadOnlyList<GpuAdapterInfoDto> Gpus,
    RenderStatusDto Render,
    SensorsBridgeStatusDto Sensors,
    IReadOnlyList<McuBoardTelemetryDto> McuBoards,
    string? SystemUserName = null);

public sealed record EngineControlTakeoverReq(
    string ClientId,
    string? Reason = null);

public sealed record ControlRejectedPayload(
    string RequestType,
    string Reason,
    string? ActiveControllerClientId,
    long LeaseEpoch);

public sealed record DirectControlInputDto(
    double MoveForward,
    double MoveRight,
    double GimbalYawDeltaRad,
    double GimbalPitchDeltaRad,
    bool FirePrimary,
    bool FireSecondary,
    bool SpinTop,
    bool Jump,
    bool CrouchOrFold,
    bool BoostCap,
    int CameraMode,
    double FreeFlyUp,
    bool FreeFlyFast);

public sealed record EngineSimInputPayload(
    DirectControlInputDto Input,
    long Seq);

public sealed record SimStartArenaPayload(
    string ArenaId,
    string? VenueId,
    string? ProfileId,
    int RobotId);

public sealed record SimPlayerActionPayload(
    string Action,
    int? Amount = null,
    int? RobotId = null,
    Vec3Dto? SpawnPosition = null,
    double? SpawnYawRad = null);

public sealed record SimRefereeCommandPayload(
    string Action,
    int? TargetId = null,
    int? Value = null,
    Vec3Dto? SpawnPosition = null,
    double? SpawnYawRad = null);

public sealed record McuLoadFirmwarePayload(
    string? ProfileId,
    string BoardId,
    string FirmwarePath,
    int? Mips = null);

public sealed record McuResetBoardPayload(
    string BoardId,
    string? Action = null);

public sealed record McuOpenOcdTogglePayload(
    bool Enabled,
    string? BoardId = null,
    int? GdbPort = null,
    int? TclPort = null);

public sealed record McuVt13Payload(
    int Mode = 0,
    float LeftX = 0,
    float LeftY = 0,
    float RightX = 0,
    float RightY = 0,
    float Wheel = 0,
    bool Pause = false,
    bool Fn1 = false,
    bool Fn2 = false,
    bool Trigger = false,
    short MouseX = 0,
    short MouseY = 0,
    short MouseZ = 0,
    bool MouseLeft = false,
    bool MouseRight = false,
    bool MouseMiddle = false,
    ushort Keys = 0,
    bool Disconnected = false);

public sealed record McuTelemetryEventPayload(
    IReadOnlyList<McuBoardTelemetryDto> Boards);

public sealed record SensorsConfigurePayload(
    bool? Enabled = null,
    string? CameraMode = null,
    int? CameraWidth = null,
    int? CameraHeight = null,
    int? CameraFps = null,
    string? CameraSource = null,
    string? SelectedWslDistro = null,
    bool? Mid360UdpEnabled = null,
    string? Mid360TargetHost = null,
    int? Mid360TargetPort = null,
    bool? CdcSerialEnabled = null,
    int? UsbipPort = null,
    double? CameraExposureMs = null,
    double? CameraGainDb = null,
    string? CameraVendorProduct = null,
    string? CameraModelName = null,
    string? CameraSerialNumber = null,
    string? CameraCustomName = null,
    string? CameraDeviceName = null,
    string? CameraSymlink = null,
    string? SerialVendorProduct = null,
    string? SerialDeviceName = null,
    string? SerialSerialNumber = null,
    string? SerialSymlink = null,
    string? LidarSourceIp = null,
    int? LidarPointHz = null,
    int? LidarImuHz = null,
    double? LidarNoiseMm = null);

public sealed record SensorsWslListResponseDto(
    IReadOnlyList<string> Distros,
    string SelectedDistro);

public sealed record EngineNetRelayPayload(
    string PeerId,
    int Channel,
    string DataBase64);

public sealed record CameraImagingPresetDto(
    double ExposureEv,
    double Contrast,
    double Saturation,
    double Gamma,
    double BloomStrength,
    string IspProfile);

public sealed record RenderQualityConfigDto(
    string Preset,
    double RenderScale,
    bool Shadows,
    bool Msaa,
    bool PlanarReflections,
    bool Bloom,
    bool RayTracing,
    int MaxFps,
    string GpuPreference,
    string? SelectedAdapterId,
    CameraImagingPresetDto? MainImaging = null,
    CameraImagingPresetDto? AimbotImaging = null,
    bool PreviewAimbotCamera = false,
    bool ShowOverheadHealthBars = true);

public sealed record EngineRenderConfigurePayload(
    bool Enabled,
    int Width,
    int Height,
    string? AdapterId = null,
    RenderQualityConfigDto? Quality = null);

public sealed record EngineLogsBundleResp(
    string EngineLogText,
    string McuLogText,
    string RenderLogText,
    string GeneratedAtIso,
    string? DesktopLogText = null);

public sealed record EngineLogsSetPolicyPayload(
    string? Level = null,
    long? MaxTotalBytes = null,
    int? RetentionDays = null);

public sealed record MatchBuffDto(
    int Kind,
    double Value,
    double RemainingSeconds,
    double TotalSeconds,
    int SourceCode = 0,
    bool IsSustainedActive = false);

public sealed record MatchRobotSnapshotDto(
    int RobotId,
    string Team,
    string ProfileId,
    int Hp,
    int MaxHp,
    int Level,
    double Experience,
    int AmmoRemaining,
    int AmmoReserve,
    double CurrentHeat,
    int HeatLimit,
    double CoolingRate,
    double ChassisPowerWatts,
    double ChassisPowerLimitWatts,
    double SuperCapEnergyRatio,
    double ChassisCutSeconds,
    double OverpowerRemainingSeconds,
    double RespawnRemainingSeconds,
    double RespawnTotalSeconds,
    double InvulnerableSeconds,
    double WeaknessRemainingSeconds,
    double FireLockRemainingSeconds,
    bool IsAlive,
    bool IsOnline,
    bool IsDisabled,
    bool IsHeatLocked,
    bool IsRedCardEjected,
    int YellowCards,
    bool InSupplyZone,
    long DamageDealt,
    int Kills,
    uint RfidMask1,
    uint RfidMask2,
    IReadOnlyList<MatchBuffDto> Buffs,
    double? BaseCoolingRate = null,
    bool? HasParticipated = null,
    double? OutOfCombatSeconds = null,
    bool? ChassisPowerOn = null,
    bool? GimbalPowerOn = null,
    bool? ShooterPowerOn = null,
    double? YellowWindowSeconds = null,
    double? ScreenBlockSeconds = null,
    bool? IsMatchFireLocked = null);

public sealed record MatchTerritorySnapshotDto(
    string Team,
    int Kind,
    string FullOwner,
    string TemporaryOwner,
    double CaptureProgressSeconds,
    double FullControlProgressSeconds,
    string HighGroundHolder,
    bool RedActive = false,
    bool BlueActive = false);

public sealed record MatchControlZoneSnapshotDto(
    int Id,
    string? Owner,
    bool RedActive,
    bool BlueActive,
    double RedCaptureProgressSeconds = 0,
    double BlueCaptureProgressSeconds = 0);

public sealed record MatchRuneSnapshotDto(
    double AngleRad,
    int Direction,
    int RedStage,
    int BlueStage,
    int RedLitMask,
    int BlueLitMask,
    double RedRemainingSec,
    double BlueRemainingSec,
    bool IsLarge,
    bool IsStopped,
    int RedOpportunities = 0,
    int BlueOpportunities = 0,
    bool RedLarge = false,
    bool BlueLarge = false);

public sealed record SightGraphicPrimitiveDto(
    uint Name,
    int Type,
    int Layer,
    int Color,
    int Width,
    int X,
    int Y,
    int EndX,
    int EndY,
    int Radius,
    int StartAngle,
    int EndAngle,
    int FontSize,
    string Text);

public sealed record MatchSnapshotDto(
    long Sequence,
    long ResetSequence,
    string ArenaId,
    int Stage,
    double PhaseRemainingSeconds,
    double ElapsedSeconds,
    int RedGold,
    int BlueGold,
    int RedBaseHp,
    int BlueBaseHp,
    int RedOutpostHp,
    int BlueOutpostHp,
    int RedScore,
    int BlueScore,
    int RedControl,
    int BlueControl,
    int WinnerTeam,
    int WinReasonCode,
    int CurrentRound,
    int TotalRounds,
    IReadOnlyList<MatchRobotSnapshotDto> Robots,
    IReadOnlyList<MatchTerritorySnapshotDto> Territories,
    MatchRuneSnapshotDto Rune,
    IReadOnlyList<SightGraphicPrimitiveDto> CustomUiGraphics,
    double MuzzleSpeedMps,
    IReadOnlyList<MatchControlZoneSnapshotDto>? ControlZones = null,
    int? PausedFromStage = null,
    long? RedDamageDealt = null,
    long? BlueDamageDealt = null,
    int? RedAmmoPurchased = null,
    int? BlueAmmoPurchased = null,
    double? RedDartWindowSeconds = null,
    double? BlueDartWindowSeconds = null,
    int? RedDartInfo = null,
    int? BlueDartInfo = null);

public sealed record EngineStatePushPayload(
    MatchSnapshotDto? Match = null,
    IReadOnlyList<McuBoardTelemetryDto>? McuBoards = null,
    SensorsBridgeStatusDto? Sensors = null,
    RenderStatusDto? Render = null,
    string? SystemUserName = null);

public sealed record EnginePongPayload(
    long ServerTimeMs,
    long UptimeMs);

public sealed record EngineErrorPayload(
    string Code,
    string Message,
    string? RequestType = null);

public sealed record Vec3Dto(double X, double Y, double Z);

public sealed record QuatDto(double X, double Y, double Z, double W);

public sealed record McuStartHilPayload(
    string? ArenaId = null,
    string? ProfileId = null,
    int? RobotId = null,
    string? BoardId = null,
    string? FirmwarePath = null,
    int? Mips = null,
    double? WheelFriction = null,
    double? SupplyVoltage = null,
    double? PublishHz = null,
    double? BatteryResistanceMilliOhm = null,
    bool? GdbEnabled = null,
    int? GdbPort = null,
    int? TclPort = null,
    Vec3Dto? SpawnPosition = null,
    double? SpawnYawRad = null,
    bool? ChassisUnlimitedPower = null,
    bool? SuperCapEnabled = null,
    double? MuzzleSpeedRangeMps = null,
    int? BallisticDispersionDistM = null,
    string? Backend = null,
    int? PoseShmVersion = null);

public sealed record McuUpdateConfigPayload(
    double? WheelFriction = null,
    double? SupplyVoltage = null,
    double? BatteryResistanceMilliOhm = null,
    bool? ChassisUnlimitedPower = null,
    bool? SuperCapEnabled = null,
    double? MuzzleSpeedRangeMps = null,
    int? BallisticDispersionDistM = null);

public sealed record McuScopeSubscribePayload(bool Enabled);

public sealed record McuStopHilPayload(
    string? Reason = null);

public sealed record SimPropSyncPayload(
    double RedBaseOpening = 0,
    double BlueBaseOpening = 0,
    double RedBaseCrownOffsetMm = 0,
    double BlueBaseCrownOffsetMm = 0,
    double RedOutpostAngleRad = 0,
    double BlueOutpostAngleRad = 0,
    double PowerRuneAngleRad = 0,
    double StationDoorOpenRed = 0,
    double StationDoorOpenBlue = 0,
    double[]? RedCoreJointDegrees = null,
    double[]? BlueCoreJointDegrees = null,
    double[]? RedCoreTracks = null,
    double[]? BlueCoreTracks = null);

public sealed record RemoteRobotPoseDto(
    int RobotId,
    Vec3Dto Position,
    QuatDto? Orientation = null,
    double? RadiusM = null,
    double? HalfHeightM = null);

public sealed record SimRemotePosesPayload(
    IReadOnlyList<RemoteRobotPoseDto> Robots);

public sealed record HilShotEventDto(
    Vec3Dto Origin,
    Vec3Dto Velocity);

public sealed record McuMotorTelemetryDto(
    string Name,
    string BoardId,
    string CanBus,
    bool Online,
    bool Powered,
    double AngleRad,
    double SpeedRadS,
    double TorqueNm,
    double TargetTorqueNm,
    double CommandHz,
    double FeedbackHz);

public sealed record McuTriggerHitPayload(
    int ArmorId = 0,
    int Reason = 0,
    int HitPosXMm = 0,
    int HitPosYMm = 0);

public sealed record McuClearCustomUiPayload();

public sealed record McuEnergyTelemetryDto(
    double PowerW,
    double BufferJ,
    double CapacitorJ,
    double CapacityJ,
    double ThrustScale,
    double CutSeconds,
    bool CapacitorEnabled,
    bool LimitEnabled,
    double LimitW);

public sealed record McuBatteryTelemetryDto(
    double OpenCircuitV,
    double ResistanceMilliOhm,
    double VoltageV,
    double CurrentA,
    double DropV,
    double PowerW);

public sealed record McuCapacitorTelemetryDto(
    bool Connected,
    bool ConverterEnabled,
    double BusVoltageV,
    double BusCurrentA,
    double OutputCurrentA,
    double TerminalV,
    double OpenCircuitV,
    double CurrentA,
    double EnergyJ,
    double CapacityJ,
    double VirtualBufferJ,
    double TargetPowerW);

public sealed record McuHilPosePayload(
    bool Running,
    int RobotId,
    string ProfileId,
    string ArenaId,
    double SimTimeSec,
    long McuTimeUs,
    double LocalRobotTimeScale,
    Vec3Dto Position,
    QuatDto Orientation,
    Vec3Dto LinearVelocity,
    Vec3Dto AngularVelocity,
    double GimbalYawRad,
    double GimbalPitchRad,
    IReadOnlyDictionary<string, double> Joints,
    bool IsGrounded,
    double PhysicsStepMs,
    double CpuLoadPct,
    double MemoryMb,
    int CircuitBreakerTrips,
    IReadOnlyList<McuBoardTelemetryDto> Boards,
    IReadOnlyList<McuMotorTelemetryDto>? Motors = null,
    IReadOnlyList<HilShotEventDto>? Shots = null,
    string? Error = null,
    double SystemCpuPct = -1,
    string Phase = "running",
    double Rtf = 0,
    double LoadPct = 0,
    double HostCpuPct = -1,
    double CpuUsagePct = -1,
    bool GdbEnabled = false,
    string? GdbBoardId = null,
    int GdbPort = 0,
    [property: JsonConverter(typeof(PoseGraphicsConverter))]
    IReadOnlyList<SightGraphicPrimitiveDto>? CustomUiGraphics = null,
    McuEnergyTelemetryDto? Energy = null,
    McuBatteryTelemetryDto? Battery = null,
    McuCapacitorTelemetryDto? Capacitor = null,
    double? LauncherSpeedMps = null,
    double? LauncherRateHz = null,
    double? LastShotSpeedMps = null,
    string? Backend = null,
    IReadOnlyList<McuScopeSampleDto>? ScopeSamples = null);

public sealed record McuScopeSampleDto(
    long McuTimeUs, Vec3Dto Position, QuatDto Orientation, Vec3Dto LinearVelocity, Vec3Dto AngularVelocity,
    double GimbalYawRad, double GimbalPitchRad, IReadOnlyList<McuMotorTelemetryDto> Motors,
    McuEnergyTelemetryDto Energy, McuBatteryTelemetryDto Battery, McuCapacitorTelemetryDto Capacitor,
    double LauncherRateHz, double? LastShotSpeedMps, long ShotCount);

public sealed record McuHilStatusDto(
    bool Running,
    string ArenaId,
    string ProfileId,
    int RobotId,
    double LocalRobotTimeScale,
    double PublishHz,
    string? Backend,
    int PropJointCount,
    int ActiveRemoteCount,
    IReadOnlyList<McuBoardTelemetryDto> Boards,
    string? Error = null,
    double SystemCpuPct = -1,
    string Phase = "idle",
    double Rtf = 0,
    double LoadPct = 0,
    double CpuLoadPct = 0,
    double HostCpuPct = -1,
    double CpuUsagePct = -1,
    bool GdbEnabled = false,
    string? GdbBoardId = null,
    int GdbPort = 0,
    int TclPort = 0,
    SimMaster.Core.McuPoseShmDescriptor? PoseShm = null);
