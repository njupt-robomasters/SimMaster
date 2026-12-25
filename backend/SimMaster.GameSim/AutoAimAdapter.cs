using System.Numerics;
using SimMaster.Core;
using SimMaster.Physics;

namespace SimMaster.GameSim;

public readonly record struct WeaponPose(
    Vector3 Muzzle,
    Vector3 Forward,
    float Yaw,
    float Pitch,
    Vector3? Pivot = null,
    float BarrelLengthMeters = 0.0f,
    float? MinPitchRadians = null,
    float? MaxPitchRadians = null)
{
    public const float DefaultBarrelLengthMeters = 0.32f;
    public GimbalPivots? Pivots { get; init; }

    public static WeaponPose From(MujocoRobotState robot, RobotPackageDescriptor package)
    {
        var yaw = robot.GimbalWorldYawRad;
        var pitch = robot.GimbalPitchRad;
        var horizontal = new Vector3(MathF.Cos(yaw), MathF.Sin(yaw), 0);
        var forward = horizontal * MathF.Cos(pitch) + Vector3.UnitZ * MathF.Sin(pitch);
        Vector3 pivot;
        if (robot.Pivots is { } pivots) pivot = pivots.PitchAt(yaw);
        else
        {
            var baseToYaw = Vector3.Transform(MujocoProjectileCollisionWorld.GltfToOfficial(package.GimbalYawOffsetGltf),
                MujocoProjectileCollisionWorld.ChassisOrientation(robot));
            var yawToPitch = Vector3.Transform(MujocoProjectileCollisionWorld.GltfToOfficial(package.GimbalPitchOffsetGltf),
                Quaternion.CreateFromAxisAngle(Vector3.UnitZ, yaw));
            pivot = MujocoProjectileCollisionWorld.GltfToOfficial(robot.ChassisBaseLinkPos) + baseToYaw + yawToPitch;
        }
        var barrelLength = package.Muzzle.LocalPositionMj.Length();
        if (!float.IsFinite(barrelLength) || barrelLength <= 0) barrelLength = DefaultBarrelLengthMeters;
        return new(
            pivot + forward * barrelLength,
            forward,
            yaw,
            pitch,
            pivot,
            barrelLength,
            package.GimbalPitchMinRad,
            package.GimbalPitchMaxRad) { Pivots = robot.Pivots };
    }
}

public interface IAutoAimAdapter
{
    uint? LockedTargetId { get; }
    GimbalTrackResult? Track(WeaponPose pose, IReadOnlyList<AimTarget> targets, float speed, float halfFov, float dt,
        SimRenderCameraPose? camera = null, double aspect = 16.0 / 9);
    bool WillHitTarget(WeaponPose pose, IReadOnlyList<AimTarget> targets, float speed);
    bool WillHitTarget(WeaponPose pose, IReadOnlyList<AimTarget> targets, float speed, out AimBallisticHit hit);
    void Release();
}

public sealed class IdealAimAdapter(IAimVisibilityQuery visibility, AutoAimMode mode = AutoAimMode.Enemy, uint? shooterId = null) : IAutoAimAdapter
{
    private const float MaxGimbalSpeedRadPerSec = 18.0f;
    private const float MaxGimbalAccelRadPerSecSq = 120.0f;

    private readonly IdealAutoAimer _aimer = new(visibility, mode: mode, shooterId: shooterId);
    private GimbalAxisState _yaw;
    private GimbalAxisState _pitch;

    public uint? LockedTargetId => _aimer.LockedTargetId;

    public GimbalTrackResult? Track(WeaponPose pose, IReadOnlyList<AimTarget> targets, float speed, float halfFov, float dt,
        SimRenderCameraPose? camera = null, double aspect = 16.0 / 9)
    {
        var forward = pose.Forward;
        Vector3? eye = null;
        AutoAimProjection? projection = null;
        if (camera is { } view)
        {
            eye = MujocoProjectileCollisionWorld.GltfToOfficial(new(view.EyeX, view.EyeY, view.EyeZ));
            forward = IdealAutoAimer.DirectionFromAngles(view.YawRad - MathF.PI / 2, view.PitchRad);
            projection = AutoAimProjection.Create(halfFov, view.FovDeg, aspect);
        }
        var solution = _aimer.Acquire(new(
            pose.Muzzle,
            forward,
            targets,
            speed,
            halfFov,
            pose.Pivot,
            pose.BarrelLengthMeters,
            pose.MinPitchRadians,
            pose.MaxPitchRadians, eye, Vector3.UnitZ, projection) { Pivots = pose.Pivots });
        if (solution is null)
        {
            _yaw = _pitch = default;
            return null;
        }
        var (nextYaw, nextPitch) = IdealAutoAimer.AdvanceGimbal(
            _yaw with { AngleRadians = pose.Yaw },
            _pitch with { AngleRadians = pose.Pitch },
            solution.YawRadians,
            solution.PitchRadians,
            dt,
            MaxGimbalSpeedRadPerSec,
            MaxGimbalAccelRadPerSecSq);
        _yaw = nextYaw;
        _pitch = nextPitch;
        var trackedForward = IdealAutoAimer.DirectionFromAngles(nextYaw.AngleRadians, nextPitch.AngleRadians);
        var trackedPivot = pose.Pivots?.PitchAt(nextYaw.AngleRadians) ?? pose.Pivot;
        var trackedMuzzle = trackedPivot.HasValue && pose.BarrelLengthMeters > 0.0f
            ? trackedPivot.Value + trackedForward * pose.BarrelLengthMeters
            : pose.Muzzle;
        var permitted = _aimer.WillBallisticShotHit(trackedMuzzle, trackedForward, speed, targets, out _, _aimer.LockedTargetId);
        return new GimbalTrackResult(nextYaw, nextPitch, permitted);
    }

    public bool WillHitTarget(WeaponPose pose, IReadOnlyList<AimTarget> targets, float speed) =>
        WillHitTarget(pose, targets, speed, out _);

    public bool WillHitTarget(WeaponPose pose, IReadOnlyList<AimTarget> targets, float speed, out AimBallisticHit hit) =>
        _aimer.WillBallisticShotHit(pose.Muzzle, pose.Forward, speed, targets, out hit, _aimer.LockedTargetId);

    public void Release()
    {
        _aimer.Release();
        _yaw = _pitch = default;
    }
}
