using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Physics;

public sealed record ProjectileArmorPlate(
    uint TargetId,
    uint ArmorId,
    ProjectileSurfaceKind Kind,
    Vector3 Center,
    Vector3 Normal,
    Vector3 Right,
    Vector3 Up,
    float WidthMeters = 0.14f,
    float HeightMeters = 0.125f,
    RuneMotion? Motion = null,
    Vector3 Pivot = default);

/// <summary>
/// Connects the Z-up projectile solver to the shared MuJoCo world, whose public query uses glTF Y-up coordinates.
/// </summary>
public sealed class MujocoProjectileCollisionWorld : IProjectileCollisionWorld
{
    private readonly MujocoArenaPhysicsWorld _world;
    private readonly Func<IReadOnlyList<ProjectileArmorPlate>> _getArmorPlates;

    public MujocoProjectileCollisionWorld(
        MujocoArenaPhysicsWorld world,
        Func<IReadOnlyList<ProjectileArmorPlate>> getArmorPlates)
    {
        _world = world ?? throw new ArgumentNullException(nameof(world));
        _getArmorPlates = getArmorPlates ?? throw new ArgumentNullException(nameof(getArmorPlates));
    }

    public bool TrySweep(Vector3 start, Vector3 end, float radiusMeters, uint shooterId, out ProjectileSurfaceHit hit) =>
        TrySweep(start, end, radiusMeters, shooterId, 0, 0, out hit);

    public bool TrySweep(Vector3 start, Vector3 end, float radiusMeters, uint shooterId, double offset, double duration,
        out ProjectileSurfaceHit hit)
    {
        var segment = end - start;
        var length = segment.Length();
        if (length < 1e-7f)
        {
            hit = default;
            return false;
        }

        var direction = segment / length;
        var nearestFraction = float.PositiveInfinity;
        var nearest = default(ProjectileSurfaceHit);
        RobotSlotId? excludeSlot = Enum.IsDefined(typeof(RobotSlotId), (int)shooterId) ? (RobotSlotId)shooterId : null;
        var physicsHit = _world.CastRay(OfficialToGltf(start), OfficialToGltf(direction), arenaAndPropsOnly: false, excludeSlot, projectileQuery: true);
        var surfaceNormal = GltfToOfficial(physicsHit.NormalGltf);
        float approach = -Vector3.Dot(direction, surfaceNormal);
        float distanceToContact = approach > 1e-4f ? physicsHit.DistanceM - radiusMeters / approach : physicsHit.DistanceM;
        if (physicsHit.Hit && approach > 0 && distanceToContact <= length)
        {
            nearestFraction = Math.Max(0, distanceToContact) / length;
            var kind = physicsHit.HitRobotSlot.HasValue ? ProjectileSurfaceKind.RobotHull
                : physicsHit.HitDynamicProp ? ProjectileSurfaceKind.DynamicProp : ProjectileSurfaceKind.Arena;
            var material = kind switch
            {
                ProjectileSurfaceKind.RobotHull => ProjectileMaterial.RobotHull,
                ProjectileSurfaceKind.Arena when surfaceNormal.Z >= 0.7f => ProjectileMaterial.Ground,
                _ => ProjectileMaterial.Wall
            };
            nearest = new ProjectileSurfaceHit(nearestFraction, GltfToOfficial(physicsHit.PointGltf), surfaceNormal, material, kind,
                physicsHit.HitRobotSlot.HasValue ? (uint)physicsHit.HitRobotSlot.Value : 0);
        }

        var segMid = (start + end) * 0.5f;
        var segHalfRadius = length * 0.5f + Math.Max(0.0f, radiusMeters);
        var plates = _getArmorPlates();
        for (var i = 0; i < plates.Count; i++)
        {
            var plate = plates[i];
            if (plate.TargetId == shooterId) continue;
            var plateBound = (plate.WidthMeters + plate.HeightMeters) * 0.5f + segHalfRadius;
            if (Vector3.DistanceSquared(segMid, plate.Center) > plateBound * plateBound)
                continue;
            if (plate.Motion is { } motion)
            {
                // The shaft is normal to both planes, so crossing time is independent of rotor phase.
                float approachSpeed = Vector3.Dot(segment, plate.Normal);
                if (approachSpeed >= -1e-8f) continue;
                float crossing = Vector3.Dot(plate.Pivot - start, plate.Normal) / approachSpeed;
                if (crossing is < 0 or > 1) continue;
                var angle = motion.AngleAt(offset + crossing * duration) - motion.Angle;
                var axis = plate.TargetId == 12 ? plate.Normal : -plate.Normal;
                var turn = Quaternion.CreateFromAxisAngle(axis, (float)angle);
                plate = plate with
                {
                    Center = plate.Pivot + Vector3.Transform(plate.Center - plate.Pivot, turn),
                    Right = Vector3.Transform(plate.Right, turn), Up = Vector3.Transform(plate.Up, turn)
                };
            }
            if (!TryIntersectPlate(start, end, radiusMeters, plate, out var fraction, out var point, out var normal, out var frontFace))
                continue;
            if (fraction >= nearestFraction)
                continue;

            var alongRight = Vector3.Dot(point - plate.Center, Vector3.Normalize(plate.Right));
            var alongUp = Vector3.Dot(point - plate.Center, Vector3.Normalize(plate.Up));
            var localX = Math.Clamp((int)MathF.Round((alongRight + plate.WidthMeters * 0.5f) * 1000.0f), 0, (int)MathF.Round(plate.WidthMeters * 1000.0f));
            var localY = Math.Clamp((int)MathF.Round((alongUp + plate.HeightMeters * 0.5f) * 1000.0f), 0, (int)MathF.Round(plate.HeightMeters * 1000.0f));
            if (plate.Kind == ProjectileSurfaceKind.PowerRuneBlade)
            {
                localX = (int)MathF.Round(alongRight * 1000);
                localY = (int)MathF.Round(alongUp * 1000);
            }
            nearestFraction = fraction;
            nearest = new ProjectileSurfaceHit(
                fraction,
                point,
                normal,
                frontFace ? ProjectileMaterial.Armor : ProjectileMaterial.RobotHull,
                frontFace ? plate.Kind : ProjectileSurfaceKind.RobotHull,
                plate.TargetId,
                plate.ArmorId,
                localX,
                localY);
        }

        hit = nearest;
        return float.IsFinite(nearestFraction);
    }

    public static Quaternion ChassisOrientation(MujocoRobotState state) =>
        Quaternion.CreateFromAxisAngle(Vector3.UnitZ, state.ChassisYawRad)
        * Quaternion.CreateFromAxisAngle(Vector3.UnitY, -state.ChassisPitchRad)
        * Quaternion.CreateFromAxisAngle(Vector3.UnitX, state.ChassisRollRad);

    public static IReadOnlyList<ProjectileArmorPlate> CreateRobotArmorPlates(
        RobotSlotId slot, MujocoRobotState state, float? armorCenterHeightMeters = null)
    {
        var target = CreateRobotAimTarget(slot, state);
        if (armorCenterHeightMeters is { } height)
            target = target with { ArmorPlates = target.ArmorPlates.Select(p => p with
                { LocalCenterMeters = p.LocalCenterMeters with { Z = height } }).ToArray() };
        return TargetGeometry.Plates(target).ToArray();
    }

    public static AimTarget CreateRobotAimTarget(RobotSlotId slot, MujocoRobotState state, RobotPackageDescriptor? package = null)
    {
        package ??= state.Package ?? RobotPackageDescriptor.DefaultWheelLeg;
        var mounts = package.ArmorMounts;
        var orientation = ChassisOrientation(state);
        var plates = mounts.Select((m, index) => new AimArmorPlate((uint)index, m.Center, m.Normal)).ToArray();
        return new((uint)slot, AimTargetKind.RobotArmor, GltfToOfficial(state.ChassisBaseLinkPos),
            orientation, GltfToOfficial(state.Velocity), Vector3.UnitZ * state.ChassisYawRateRadS, plates);
    }

    public static bool TryIntersectPlate(
        Vector3 start,
        Vector3 end,
        float radiusMeters,
        ProjectileArmorPlate plate,
        out float fraction,
        out Vector3 point,
        out Vector3 contactNormal,
        out bool frontFace)
    {
        fraction = 0.0f;
        point = default;
        contactNormal = default;
        frontFace = false;

        var normal = Vector3.Normalize(plate.Normal);
        var segment = end - start;
        var denominator = Vector3.Dot(segment, normal);
        if (MathF.Abs(denominator) < 1e-8f)
            return false;

        fraction = Vector3.Dot(plate.Center - start, normal) / denominator;
        if (fraction < 0.0f || fraction > 1.0f)
            return false;

        point = Vector3.Lerp(start, end, fraction);
        var relative = point - plate.Center;
        if (plate.Kind == ProjectileSurfaceKind.PowerRuneBlade && relative.LengthSquared() > .155f * .155f)
            return false;
        var halfWidth = plate.WidthMeters * 0.5f + Math.Max(0.0f, radiusMeters);
        var halfHeight = plate.HeightMeters * 0.5f + Math.Max(0.0f, radiusMeters);
        if (MathF.Abs(Vector3.Dot(relative, Vector3.Normalize(plate.Right))) > halfWidth
            || MathF.Abs(Vector3.Dot(relative, Vector3.Normalize(plate.Up))) > halfHeight)
            return false;

        frontFace = denominator < 0.0f;
        contactNormal = frontFace ? normal : -normal;
        return true;
    }

    public static Vector3 OfficialToGltf(Vector3 value) => new(value.X, value.Z, -value.Y);

    public static Vector3 GltfToOfficial(Vector3 value) => new(value.X, -value.Z, value.Y);
}

public sealed class MujocoAimVisibilityQuery : IAimVisibilityQuery
{
    private readonly MujocoArenaPhysicsWorld _world;
    private readonly RobotSlotId? _shooterSlot;

    public MujocoAimVisibilityQuery(MujocoArenaPhysicsWorld world, RobotSlotId? shooterSlot)
    {
        _world = world ?? throw new ArgumentNullException(nameof(world));
        _shooterSlot = shooterSlot;
    }

    public bool HasClearLineOfSight(Vector3 origin, Vector3 target, uint targetId, uint armorId)
    {
        var offset = target - origin;
        var distance = offset.Length();
        if (distance < 1e-5f)
            return false;
        var hit = _world.CastRay(
            MujocoProjectileCollisionWorld.OfficialToGltf(origin),
            MujocoProjectileCollisionWorld.OfficialToGltf(offset / distance),
            arenaAndPropsOnly: false,
            excludeSlot: _shooterSlot, projectileQuery: true);
        if (!hit.Hit || hit.DistanceM >= distance - 0.005f)
            return true;
        if (hit.HitRobotSlot.HasValue)
            return (uint)hit.HitRobotSlot.Value == targetId;
        if (targetId is 10 or 110 or 11 or 111)
        {
            // Base and outpost decals sit 1.2 mm outside prop geometry; allow near-surface self-hits
            // on the target prop while still rejecting real walls, highlands, or cover in between.
            if (hit.DistanceM >= distance - 0.06f)
                return true;
            if (_world.IsTargetPropGeom(hit.GeomId, targetId) && hit.DistanceM >= distance - 0.16f)
                return true;
        }
        return false;
    }
}
