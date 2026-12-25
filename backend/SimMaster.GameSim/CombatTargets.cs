using SimMaster.Physics;
using System.Numerics;
using SimMaster.Core;
using SimMaster.Referee;

namespace SimMaster.GameSim;

public static class CombatTargets
{
    public static bool CanShoot(bool captured, bool left, bool right, bool permitted, bool protect,
        MatchStateSnapshot? state, uint id)
    {
        if (state?.Phase == MatchPhase.Finished || !captured || !left || (right && !permitted)) return false;
        if (state is null) return true;
        var robot = state.Robots.FirstOrDefault(r => r.RobotId == id);
        if (robot is not { IsAlive: true, IsOnline: true }) return false;
        if (robot.IsFireLocked || robot.IsHeatLocked || robot.IsMatchFireLocked || robot.FireLockRemainingSeconds > 0)
            return false;
        if (state.IsPractice || state.Format == MatchFormat.FreeRoam) return true;
        return robot.HasShooterPower(state)
            && (robot.HeatLimit <= 0 || robot.Heat + (protect ? 10 : 0) <= robot.HeatLimit);
    }

    public static readonly Vector3 RuneAxis = Vector3.Normalize(new(1, -1, 0));

    public static AimTarget PowerRune(int team, RuneMotion motion, RuneSide side)
    {
        // The two LED planes in the field assembly are measured along the common Z-up shaft.
        var normal = team == 0 ? RuneAxis : -RuneAxis;
        var pivot = new Vector3(0, 0, 2.597f) + normal * (team == 0 ? .3206f : .3204f);
        var tangent = Vector3.Cross(Vector3.UnitZ, RuneAxis);
        var plates = new AimArmorPlate[5];
        for (int i = 0; i < plates.Length; i++)
        {
            float phase = MathF.Tau * i / 5;
            var radial = tangent * MathF.Sin(phase) + Vector3.UnitZ * MathF.Cos(phase);
            plates[i] = new((uint)i, .698f * radial, normal, .31f, .31f);
        }
        double deadline = side.NoTimeout && (side.InStepMode || !side.SecondWindow) ? double.PositiveInfinity : side.ArmTime;
        if (!side.NoTimeout) deadline = Math.Min(deadline, side.Remaining);
        return new((uint)(12 + team * 100), AimTargetKind.PowerRuneBlade, pivot,
            Quaternion.CreateFromAxisAngle(RuneAxis, (float)motion.Angle), Vector3.Zero, Vector3.Zero, plates,
            IsEnemy: false, Motion: motion, LitMask: side.Stage == RuneStage.Activating ? side.Lit : 0,
            HitDeadline: deadline, RuneBlanking: side.Stage == RuneStage.Activating && side.Lit == 0 &&
                (side.Blanking > 0 || side.SecondWindow));
    }

    public static AimTarget Outpost(int side, float angle, float speed)
    {
        // Local sticker centres and normals from the arena's outpost assembly, converted to Z-up.
        AimArmorPlate[] plates =
        [
            new(0, new(-0.27431f, 0, 1.00557f), new(-0.96593f, 0, -0.25882f), 0.115f, 0.100f),
            new(1, new(0.13778f, 0.23719f, 1.10725f), new(0.48296f, 0.83652f, -0.25882f), 0.115f, 0.100f),
            new(2, new(0.13781f, -0.23724f, 1.20970f), new(0.48296f, -0.83652f, -0.25882f), 0.115f, 0.100f)
        ];
        var mount = Quaternion.CreateFromAxisAngle(Vector3.UnitZ, side == 0 ? MathF.PI : 0)
            * Quaternion.CreateFromAxisAngle(Vector3.UnitX, 1.5f * MathF.PI / 180);
        return new((uint)(11 + side * 100), AimTargetKind.OutpostArmor,
            side == 0 ? new(3.10003f, 3.86414f, 0.35027f) : new(-3.10002f, -3.86445f, 0.35027f),
            mount * Quaternion.CreateFromAxisAngle(Vector3.UnitZ, angle),
            Vector3.Zero, Vector3.Transform(Vector3.UnitZ * speed, mount), plates);
    }

    public static AimTarget Base(int side, double opening)
    {
        // Field-space centres and facing of the six static decals (asset.cpp, Z-up).
        // The lower row becomes exposed as the three petals open.
        var sign = side == 0 ? 1 : -1;
        var origin = new Vector3(sign * 11.611f, 0, 0);
        var plates = new List<AimArmorPlate>(6);
        void Add(uint id, float x, float y, float z, float nx, float ny)
        {
            var normal = Vector3.Normalize(new(nx, ny, 0.88701f));
            var center = new Vector3(x, y, z) - origin + normal * 0.0012f;
            var exposed = id < 3 ? 1 : (float)Math.Clamp(opening, 0, 1);
            if (exposed <= 0) return;
            var up = Vector3.Normalize(Vector3.UnitZ - normal * normal.Z);
            center += up * (0.053f * (1 - exposed));
            plates.Add(new(id, center, normal, 0.122f, 0.106f * exposed));
        }
        if (side == 0)
        {
            Add(0, 11.45524f, -0.00020f, 1.07729f, -0.46175f, 0);
            Add(1, 11.65067f, 0.11271f, 1.07729f, 0.23087f, 0.39989f);
            Add(2, 11.65074f, -0.11299f, 1.07729f, 0.23087f, -0.39989f);
            Add(3, 11.45372f, -0.00020f, 0.68251f, -0.46175f, 0);
            Add(4, 11.68947f, 0.13631f, 0.68251f, 0.23087f, 0.39989f);
            Add(5, 11.68981f, -0.13611f, 0.68251f, 0.23087f, -0.39989f);
        }
        else
        {
            Add(0, -11.45683f, -0.00012f, 1.07729f, 0.46175f, 0);
            Add(1, -11.65233f, 0.11267f, 1.07729f, -0.23087f, 0.39989f);
            Add(2, -11.65226f, -0.11303f, 1.07729f, -0.23087f, -0.39989f);
            Add(3, -11.45372f, 0.00020f, 0.68251f, 0.46175f, 0);
            Add(4, -11.68981f, 0.13611f, 0.68251f, -0.23087f, 0.39989f);
            Add(5, -11.68947f, -0.13631f, 0.68251f, -0.23087f, -0.39989f);
        }
        return new((uint)(10 + side * 100), AimTargetKind.BaseArmor, origin,
            Quaternion.Identity, Vector3.Zero, Vector3.Zero, plates);
    }
}
