namespace SimMaster.Core;

public enum PlateMaterial { Carbon3K, BlackGlass, GreenFR4, Yellow3240 }
public enum CncMaterial { BlackAnodized, BrushedAluminum }

public sealed record FoldGeometry(
    string SmallYawJoint, string PitchJoint, string FollowerJoint,
    float FoldedHeightM = .240f, float StandingHeightM = .383f,
    float YawSafeRad = 0, float PitchFoldRad = .106f,
    float YawRateRadS = 5f, float PitchRateRadS = 3f,
    float PitchStandingRad = 1.145f, float YawStandingRad = MathF.PI / 2f);

public sealed record LegTransmission(string WheelJoint, string[] Joints, string? Tendon);

public sealed record DirectKinematics(
    string[] WheelJoints, bool CanStrafe, bool CanJump, FoldGeometry? Fold = null,
    bool SelfCollision = true,
    float LowLengthM = .14f, float MiddleLengthM = .22f, float HighLengthM = .33f,
    double ThighLengthM = .210, double CalfLengthM = .248)
{
    public IReadOnlyList<LegTransmission> Legs { get; init; } = [];
    public bool HasLegs => Legs.Count > 0;
}
