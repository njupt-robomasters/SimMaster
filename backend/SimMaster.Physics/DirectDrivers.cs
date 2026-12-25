using SimMaster.Core;

namespace SimMaster.Physics;

public readonly record struct GimbalFoldState(float YawRad, float PitchRad, bool Folded);

public interface IGimbalDirectDriver
{
    GimbalFoldState Step(in GimbalFoldState state, bool fold, float yawTargetRad, float dt);
}

internal sealed class StandardTwoAxisDriver : IGimbalDirectDriver
{
    public GimbalFoldState Step(in GimbalFoldState state, bool fold, float yawTargetRad, float dt) =>
        new(yawTargetRad, 0, false);
}

public sealed class DualYawFoldDriver(FoldGeometry geometry) : IGimbalDirectDriver
{
    public GimbalFoldState Step(in GimbalFoldState state, bool fold, float yawTargetRad, float dt)
    {
        float yaw = state.YawRad, pitch = state.PitchRad;
        float Move(float value, float target, float rate) => value + Math.Clamp(target - value, -rate * dt, rate * dt);
        if (fold)
        {
            yaw = Move(yaw, geometry.YawSafeRad, geometry.YawRateRadS);
            if (Math.Abs(yaw - geometry.YawSafeRad) < .001f)
                pitch = Move(pitch, geometry.PitchFoldRad, geometry.PitchRateRadS);
        }
        else
        {
            pitch = Move(pitch, geometry.PitchStandingRad, geometry.PitchRateRadS);
            if (Math.Abs(pitch - geometry.PitchStandingRad) < .001f)
                yaw = Move(yaw, geometry.YawStandingRad, geometry.YawRateRadS);
        }
        return new(yaw, pitch, Math.Abs(pitch - geometry.PitchFoldRad) < .001f && Math.Abs(yaw - geometry.YawSafeRad) < .001f);
    }
}
