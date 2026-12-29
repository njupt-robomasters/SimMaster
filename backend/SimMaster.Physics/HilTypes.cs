using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Physics;

/// <summary>World-frame link motion sampled by MCU IMU sensors in MuJoCo right-handed Z-up coordinates.</summary>
public readonly record struct BodyMotion(Vector3 Velocity, Vector3 AngularVelocity, Quaternion Orientation);

/// <summary>Lightweight remote robot obstacle injected at 10-30 Hz from the frontend world into the single-robot HIL MuJoCo scene.</summary>
public readonly record struct RemoteRobotObstacle(
    int RobotId,
    Vector3 PositionMj,
    Quaternion OrientationMj,
    float RadiusM = 0.28f,
    float HalfHeightM = 0.25f);

/// <summary>Dynamic 7v7 arena prop joint targets injected at 10-30 Hz from the frontend world.</summary>
public sealed record HilPropSyncState(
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

/// <summary>60-120 Hz lightweight state snapshot exported from the single-robot native HIL world to EngineSessionHost.</summary>
public sealed record HilRobotPoseSnapshot(
    RobotSlotId Slot,
    int RobotId,
    string ProfileId,
    string ArenaId,
    double SimTimeSec,
    Vector3 PositionMj,
    Quaternion OrientationMj,
    Vector3 LinearVelocityMj,
    Vector3 AngularVelocityMj,
    float ChassisYawRad,
    float ChassisPitchRad,
    float ChassisRollRad,
    float GimbalWorldYawRad,
    float GimbalPitchRad,
    IReadOnlyDictionary<string, double> Joints,
    IReadOnlyDictionary<string, double> JointVelocities,
    bool IsGrounded,
    int CircuitBreakerTrips,
    double LastStepMs,
    int ActiveContactCount);

public sealed record PhysicsStepMetrics(
    double LastStepMs,
    double MeanStepMs,
    long TotalSubsteps,
    int ActiveContactCount,
    int ActiveRemoteCount,
    int PropJointCount,
    int AntiClipPushCount,
    int CircuitBreakerTrips);
