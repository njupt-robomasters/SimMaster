using L = SimMaster.Core.LocalizationService;
using System.Numerics;
using System.Text.Json;

namespace SimMaster.Core;

public sealed record PowerControlProfile(
    bool Enabled = false,
    float MaxPowerW = 80.0f,
    float MaxAccelScale = 1.0f,
    float MaxSpeedScale = 1.0f,
    bool SuperCapEnabled = false,
    double WheelFriction = AppSettings.DefaultWheelFriction,
    bool TripEnabled = true,
    bool DrivePowered = true)
{
    public float EffectiveAccelScale => Enabled ? Math.Clamp(MaxAccelScale, 0.10f, 1.0f) : Math.Clamp(MaxAccelScale, 0.10f, 2.0f);
    public float EffectiveSpeedScale => Enabled ? Math.Clamp(MaxSpeedScale, 0.10f, 1.0f) : Math.Clamp(MaxSpeedScale, 0.10f, 2.0f);
}

public sealed record DirectDriveTuning(
    float MaxSpeedMps = AppSettings.DefaultDirectControlMoveSpeedMps,
    float AccelMps2 = AppSettings.DefaultDirectControlMoveAccelMps2,
    float ReverseBrakeMps2 = 34.0f,
    float StopDecelMps2 = 22.0f,
    float AirAccelMps2 = 5.0f,
    float AirDrag = 0.45f,
    float ChassisFollowGain = 9.5f,
    float ChassisFollowMaxRateRadS = 7.2f,
    float SpinTopRateRadS = AppSettings.DefaultDirectControlSpinRateRadS,
    float SpinTopAccelRadS2 = AppSettings.DefaultDirectControlSpinAccelRadS2,
    float JumpVelocityMps = 4.2f,
    float GravityMps2 = 14.0f,
    float MaxStepHeightM = 0.13f,
    float MaxSlopeDeg = 35.0f,
    PowerControlProfile? PowerLimit = null)
{
    public PowerControlProfile EffectivePowerLimit => PowerLimit ?? new PowerControlProfile();
}

public readonly record struct ArmorMount(Vector3 Center, Vector3 Normal);
public sealed record RobotMount(string Id, string Link, Vector3 LocalPositionMj, Vector3 LocalRpyDeg);

public sealed record RobotPackageDescriptor(
    string ProfileId,
    string DisplayNameKey,
    IReadOnlyList<string> Roles,
    IReadOnlyList<string> CapabilitySlots,
    string VisualPath,
    string MaterialsPath,
    string PhysicsPath,
    float StandingBaseHeightM,
    float WheelRadiusM,
    float CollisionRadiusM,
    float CollisionHeightM,
    float GimbalPitchMinDeg,
    float GimbalPitchMaxDeg,
    Vector3 GimbalYawOffsetGltf,
    Vector3 GimbalPitchOffsetGltf,
    Vector3 FpvCameraLocalGltf,
    float FpvFovDeg,
    float TpvDistanceM,
    float TpvHeightOffsetM,
    float TpvLookAheadHeightM,
    float TpvFovDeg,
    DirectDriveTuning DirectDrive)
{
    public string DisplayName => L.Get(DisplayNameKey);
    public string? DirectoryPath { get; init; }
    public string? PhysicsFile => DirectoryPath is null ? null : Path.GetFullPath(PhysicsPath, DirectoryPath);
    public int SortOrder { get; init; }
    public required string ChassisSummaryKey { get; init; }
    public required DirectKinematics Kinematics { get; init; }
    public required string YawJoint { get; init; }
    public required string PitchJoint { get; init; }
    public required IReadOnlyList<string> SyncJoints { get; init; }
    public required RobotMount Muzzle { get; init; }
    public required RobotMount FpvMount { get; init; }
    public required RobotMount TpvMount { get; init; }
    public required IReadOnlyList<RobotMount> IndustrialCameras { get; init; }
    public required IReadOnlyList<RobotMount> Lidars { get; init; }
    public required IReadOnlyList<ArmorMount> ArmorMounts { get; init; }
    public IReadOnlyList<McuBoardSpec> Boards { get; init; } = [];

    // Available when the optional robot assets have not been installed.
    public static RobotPackageDescriptor DefaultWheelLeg => RobotPackageLoader.BuiltIn.Value;
    public float GimbalPitchMinRad => GimbalPitchMinDeg * (MathF.PI / 180f);
    public float GimbalPitchMaxRad => GimbalPitchMaxDeg * (MathF.PI / 180f);
}

public static class RobotPackageLoader
{
    internal static readonly Lazy<RobotPackageDescriptor> BuiltIn = new(() =>
    {
        using var stream = typeof(RobotPackageLoader).Assembly.GetManifestResourceStream("SimMaster.defaultRobot.json")!;
        using var doc = JsonDocument.Parse(stream);
        return RobotPackageValidator.ReadManifest(doc.RootElement);
    });

    public static RobotPackageDescriptor LoadProfile(AssetSlotPaths assets, string? profileId) =>
        RobotVehicleCatalog.For(assets).Get(profileId).Descriptor;

    public static RobotPackageDescriptor LoadOrDefault(string? robotJsonPath) =>
        robotJsonPath is null ? RobotPackageDescriptor.DefaultWheelLeg : RobotPackageValidator.Load(robotJsonPath);
}
