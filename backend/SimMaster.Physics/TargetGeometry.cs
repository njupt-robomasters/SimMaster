using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Physics;

public enum AimTargetKind
{
    RobotArmor,
    OutpostArmor,
    BaseArmor,
    PowerRuneBlade
}

public sealed record AimArmorPlate(
    uint ArmorId,
    Vector3 LocalCenterMeters,
    Vector3 LocalNormal,
    float WidthMeters = 0.14f,
    float HeightMeters = 0.125f);

public sealed record AimTarget(
    uint TargetId,
    AimTargetKind Kind,
    Vector3 Position,
    Quaternion Orientation,
    Vector3 LinearVelocity,
    Vector3 AngularVelocity,
    IReadOnlyList<AimArmorPlate> ArmorPlates,
    bool IsEnemy = true,
    bool IsAlive = true,
    bool IsShielded = false,
    RuneMotion? Motion = null,
    int LitMask = 0,
    double HitDeadline = double.PositiveInfinity,
    bool RuneBlanking = false);

public interface IAimVisibilityQuery
{
    bool HasClearLineOfSight(Vector3 origin, Vector3 target, uint targetId, uint armorId);
}

public static class TargetGeometry
{
    public static IEnumerable<ProjectileArmorPlate> Plates(AimTarget target)
    {
        var kind = target.Kind switch
        {
            AimTargetKind.PowerRuneBlade => ProjectileSurfaceKind.PowerRuneBlade,
            AimTargetKind.BaseArmor => ProjectileSurfaceKind.BaseArmor,
            AimTargetKind.OutpostArmor => ProjectileSurfaceKind.OutpostArmor,
            _ => ProjectileSurfaceKind.ArmorFront
        };
        foreach (var plate in target.ArmorPlates)
        {
            var normal = Vector3.Transform(plate.LocalNormal, target.Orientation);
            var localRight = Vector3.Cross(Vector3.UnitZ, plate.LocalNormal);
            if (localRight.LengthSquared() < 1e-8f) localRight = Vector3.UnitX;
            var right = Vector3.Transform(Vector3.Normalize(localRight), target.Orientation);
            yield return new(target.TargetId, plate.ArmorId, kind,
                target.Position + Vector3.Transform(plate.LocalCenterMeters, target.Orientation),
                normal, right, Vector3.Cross(normal, right), plate.WidthMeters, plate.HeightMeters,
                target.Motion, target.Position);
        }
    }
}
