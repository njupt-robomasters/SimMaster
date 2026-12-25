using System.Numerics;

namespace SimMaster.Physics;

public enum ProjectileMaterial
{
    Ground,
    Wall,
    RobotHull,
    Armor
}

public enum ProjectileSurfaceKind
{
    Arena,
    RobotHull,
    ArmorFront,
    OutpostArmor,
    BaseArmor,
    DynamicProp,
    PowerRuneBlade
}

public readonly record struct ProjectileSurfaceHit(
    float SegmentFraction,
    Vector3 Position,
    Vector3 Normal,
    ProjectileMaterial Material,
    ProjectileSurfaceKind Kind,
    uint TargetId = 0,
    uint ArmorId = 0,
    int LocalXMillimeters = 0,
    int LocalYMillimeters = 0);

public interface IProjectileCollisionWorld
{
    bool TrySweep(Vector3 start, Vector3 end, float radiusMeters, uint shooterId, out ProjectileSurfaceHit hit);

    bool TrySweep(Vector3 start, Vector3 end, float radiusMeters, uint shooterId, double offset, double duration,
        out ProjectileSurfaceHit hit) => TrySweep(start, end, radiusMeters, shooterId, out hit);
}

public sealed record ProjectileSettings(
    float GravityMetersPerSecondSquared = 9.7833f,
    float DragCoefficient = 0.0204f,
    float CollisionRadiusMeters = 0.0084f,
    float MinimumDamageSpeedMetersPerSecond = 12.0f,
    float MinimumArmorIntervalSeconds = 0.05f,
    float RestSpeedMetersPerSecond = 0.18f,
    int MaximumBounces = 8,
    float GroundRestitution = 0.46f,
    float WallRestitution = 0.32f,
    float HullRestitution = 0.20f,
    float ArmorRestitution = 0.38f,
    float TangentialFriction = 0.16f)
{
    public static ProjectileSettings Default { get; } = new();
}

public sealed record ProjectileState(
    uint ShooterId,
    uint ShotId,
    Vector3 Position,
    Vector3 Velocity,
    double AgeSeconds = 0.0,
    int BounceCount = 0,
    bool HasImpacted = false,
    bool IsSleeping = false,
    double SubstepRemainderSeconds = 0.0,
    double SpawnTimeSeconds = 0.0,
    double RestingAgeSeconds = 0.0,
    double FirstImpactTimeSeconds = -1,
    bool IsExpired = false);

public sealed record ProjectileDamageEvent(
    uint ShooterId,
    uint ShotId,
    uint TargetId,
    uint ArmorId,
    float ImpactNormalSpeedMetersPerSecond,
    Vector3 WorldPosition,
    int LocalXMillimeters,
    int LocalYMillimeters,
    double FlightTimeSeconds);

public sealed record ProjectileStepResult(ProjectileState State, ProjectileDamageEvent? Damage);

public static class BallisticKinematics
{
    public static (Vector3 Position, Vector3 Velocity) Step(
        Vector3 position,
        Vector3 velocity,
        float elapsedSeconds,
        ProjectileSettings settings)
    {
        var speed = velocity.Length();
        var dragAcceleration = speed > 0.0f
            ? -settings.DragCoefficient * speed * velocity
            : Vector3.Zero;
        var acceleration = new Vector3(0.0f, 0.0f, -settings.GravityMetersPerSecondSquared) + dragAcceleration;
        var nextVelocity = velocity + acceleration * elapsedSeconds;
        return (position + nextVelocity * elapsedSeconds, nextVelocity);
    }
}

/// <summary>
/// Deterministic 1 ms projectile integration. World coordinates use Z-up and meters.
/// A projectile may report damage at most once, on its first impact.
/// </summary>
public sealed class ProjectileSimulator
{
    public const double FixedStepSeconds = 0.001;
    private const float PositionEpsilonMeters = 0.0001f;
    private const int MaxSweepBatchSteps = 8;
    private const double MaxPostImpactSeconds = 3.5;
    private const double MaxFlightSeconds = 6.0;
    private const float MaxBatchChordMeters = 0.24f;
    private const float BatchCoarseRadiusPadMeters = 0.001f;

    private readonly IProjectileCollisionWorld _collisionWorld;
    private readonly ProjectileSettings _settings;
    private readonly Dictionary<(uint Shooter, uint Target, uint Armor), double> _lastArmorHits = new();

    public ProjectileSimulator(IProjectileCollisionWorld collisionWorld, ProjectileSettings? settings = null)
    {
        _collisionWorld = collisionWorld ?? throw new ArgumentNullException(nameof(collisionWorld));
        _settings = settings ?? ProjectileSettings.Default;
    }

    public event Action<ProjectileSurfaceHit>? Impact;

    public ProjectileStepResult Advance(ProjectileState state, double elapsedSeconds)
    {
        ArgumentNullException.ThrowIfNull(state);
        if (elapsedSeconds < 0.0 || !double.IsFinite(elapsedSeconds))
            throw new ArgumentOutOfRangeException(nameof(elapsedSeconds));
        if (state.IsExpired || elapsedSeconds == 0.0)
            return new ProjectileStepResult(state, null);
        if (state.IsSleeping)
            return new ProjectileStepResult(state with
            {
                Velocity = Vector3.Zero,
                AgeSeconds = state.AgeSeconds + elapsedSeconds,
                RestingAgeSeconds = state.RestingAgeSeconds + elapsedSeconds
            }, null);

        var accumulated = state.SubstepRemainderSeconds + elapsedSeconds;
        var stepCount = (int)Math.Floor(accumulated / FixedStepSeconds);
        var remainder = accumulated - stepCount * FixedStepSeconds;
        if (stepCount == 0)
            return new ProjectileStepResult(state with { SubstepRemainderSeconds = remainder }, null);

        var current = state with { SubstepRemainderSeconds = remainder };
        ProjectileDamageEvent? damage = null;
        var step = 0;
        var stepSeconds = (float)FixedStepSeconds;
        while (!current.IsSleeping)
        {
            var deadline = current.HasImpacted && current.FirstImpactTimeSeconds >= 0
                ? Math.Min(MaxFlightSeconds, current.FirstImpactTimeSeconds + MaxPostImpactSeconds)
                : MaxFlightSeconds;
            var timeLeft = deadline - current.AgeSeconds;
            if (timeLeft <= 1e-9 || current.Position.Z < -0.5f)
            {
                current = current with { IsExpired = true };
                break;
            }
            if (step == stepCount) break;
            var batch = Math.Min(stepCount - step, MaxSweepBatchSteps);
            if (timeLeft < batch * FixedStepSeconds)
                batch = (int)Math.Ceiling(timeLeft / FixedStepSeconds);
            if (batch == 1)
            {
                var result = AdvanceFixedStep(current, (step - stepCount) * FixedStepSeconds - remainder);
                current = result.State;
                damage ??= result.Damage;
                step++;
                continue;
            }

            // Integrate deterministic 1 ms ballistic substeps, then run one coarse chord sweep.
            // Only fall back to 1 ms substep sweeps inside this batch when the coarse sweep detects a contact.
            var batchStart = current.Position;
            var pos = batchStart;
            var vel = current.Velocity;
            var executed = 0;
            for (var s = 0; s < batch; s++)
            {
                (pos, vel) = BallisticKinematics.Step(pos, vel, stepSeconds, _settings);
                executed++;
                if (pos.Z < -0.5f || Vector3.DistanceSquared(batchStart, pos) >= MaxBatchChordMeters * MaxBatchChordMeters)
                    break;
            }

            if (!_collisionWorld.TrySweep(batchStart, pos, _settings.CollisionRadiusMeters + BatchCoarseRadiusPadMeters, current.ShooterId,
                (step - stepCount) * FixedStepSeconds - remainder, executed * FixedStepSeconds, out _))
            {
                current = current with
                {
                    Position = pos,
                    Velocity = vel,
                    AgeSeconds = current.AgeSeconds + executed * FixedStepSeconds
                };
                step += executed;
                continue;
            }

            for (var sub = 0; sub < executed && !current.IsSleeping; sub++)
            {
                var priorBounces = current.BounceCount;
                var result = AdvanceFixedStep(current, (step - stepCount) * FixedStepSeconds - remainder);
                current = result.State;
                damage ??= result.Damage;
                step++;
                if (current.BounceCount != priorBounces)
                    break;
            }
        }
        return new ProjectileStepResult(current, damage);
    }

    private ProjectileStepResult AdvanceFixedStep(ProjectileState state, double offset)
    {
        var start = state.Position;
        var stepSeconds = (float)FixedStepSeconds;
        var (end, velocity) = BallisticKinematics.Step(start, state.Velocity, stepSeconds, _settings);
        var age = state.AgeSeconds + FixedStepSeconds;

        if (!_collisionWorld.TrySweep(start, end, _settings.CollisionRadiusMeters, state.ShooterId, offset, FixedStepSeconds, out var hit))
        {
            var moved = state with { Position = end, Velocity = velocity, AgeSeconds = age };
            return new ProjectileStepResult(moved, null);
        }

        var normal = hit.Normal.LengthSquared() > 1e-8f ? Vector3.Normalize(hit.Normal) : Vector3.UnitZ;
        var position = Vector3.Lerp(start, end, Math.Clamp(hit.SegmentFraction, 0.0f, 1.0f)) + normal * PositionEpsilonMeters;
        var normalSpeed = Math.Max(0.0f, -Vector3.Dot(velocity, normal));
        var impactSpeed = velocity.Length();
        if (!state.HasImpacted) Impact?.Invoke(hit);
        var damage = TryBuildDamage(state, hit, normalSpeed, impactSpeed, age);
        var outgoing = Reflect(velocity, normal, Restitution(hit.Material));
        var outgoingSpeed = outgoing.Length();
        var bounceCount = state.BounceCount + 1;
        var staticGround = hit.Kind == ProjectileSurfaceKind.Arena && hit.Material == ProjectileMaterial.Ground
            && normal.Z >= 0.7f && position.Z >= -0.5f;
        var restingOnGround = staticGround
            && (outgoingSpeed <= _settings.RestSpeedMetersPerSecond || MathF.Abs(Vector3.Dot(outgoing, normal)) < 0.45f);
        var settledAfterBounces = staticGround
            && ((bounceCount >= Math.Min(4, _settings.MaximumBounces) && outgoingSpeed <= 1.25f)
                || bounceCount >= _settings.MaximumBounces * 2);
        var sleeping = restingOnGround || settledAfterBounces;
        if (hit.Kind != ProjectileSurfaceKind.Arena && normal.Z >= 0.7f && outgoingSpeed < 0.6f)
        {
            // Keep rolling along the surface, downhill on slopes, or along X on a level roof.
            var rebound = Vector3.Dot(outgoing, normal) * normal;
            var tangent = outgoing - rebound;
            if (tangent.LengthSquared() < 1e-6f)
                tangent = normal.Z * normal - Vector3.UnitZ;
            if (tangent.LengthSquared() < 1e-6f)
                tangent = Vector3.Cross(Vector3.UnitY, normal);
            outgoing = rebound + 0.8f * Vector3.Normalize(tangent);
        }

        var next = state with
        {
            Position = position,
            Velocity = sleeping ? Vector3.Zero : outgoing,
            AgeSeconds = age,
            BounceCount = bounceCount,
            HasImpacted = true,
            FirstImpactTimeSeconds = state.HasImpacted ? state.FirstImpactTimeSeconds : age,
            IsSleeping = sleeping,
            RestingAgeSeconds = sleeping ? 0.0 : state.RestingAgeSeconds
        };
        return new ProjectileStepResult(next, damage);
    }

    private ProjectileDamageEvent? TryBuildDamage(
        ProjectileState state,
        ProjectileSurfaceHit hit,
        float normalSpeed,
        float totalSpeed,
        double ageSeconds)
    {
        if (state.HasImpacted
            || hit.Kind is not (ProjectileSurfaceKind.ArmorFront or ProjectileSurfaceKind.OutpostArmor or ProjectileSurfaceKind.BaseArmor or ProjectileSurfaceKind.PowerRuneBlade))
            return null;

        // Base armor plates are inclined 62.5 deg upward (sin 27.5 deg = 0.462), so ground-level 24 m/s shots
        // strike the front face cleanly with ~6-11 m/s normal speed and ~23 m/s total speed.
        var qualifies = hit.Kind == ProjectileSurfaceKind.BaseArmor
            ? normalSpeed > 3.0f && totalSpeed > _settings.MinimumDamageSpeedMetersPerSecond
            : normalSpeed > _settings.MinimumDamageSpeedMetersPerSecond;
        if (!qualifies)
            return null;

        var reportedSpeed = hit.Kind == ProjectileSurfaceKind.BaseArmor ? MathF.Max(normalSpeed, totalSpeed) : normalSpeed;
        var key = (state.ShooterId, hit.TargetId, hit.ArmorId);
        var absoluteTime = state.SpawnTimeSeconds + ageSeconds;
        // Float intervals (50 ms at 20 Hz) can round up relative to the double simulation clock.
        if (_lastArmorHits.TryGetValue(key, out var previous) && absoluteTime - previous + 1e-8 < _settings.MinimumArmorIntervalSeconds)
            return null;

        _lastArmorHits[key] = absoluteTime;
        return new ProjectileDamageEvent(
            state.ShooterId,
            state.ShotId,
            hit.TargetId,
            hit.ArmorId,
            reportedSpeed,
            hit.Position,
            hit.LocalXMillimeters,
            hit.LocalYMillimeters,
            ageSeconds);
    }

    private float Restitution(ProjectileMaterial material) => material switch
    {
        ProjectileMaterial.Ground => _settings.GroundRestitution,
        ProjectileMaterial.Wall => _settings.WallRestitution,
        ProjectileMaterial.RobotHull => _settings.HullRestitution,
        ProjectileMaterial.Armor => _settings.ArmorRestitution,
        _ => _settings.WallRestitution
    };

    private Vector3 Reflect(Vector3 velocity, Vector3 normal, float restitution)
    {
        var normalVelocity = Vector3.Dot(velocity, normal);
        if (normalVelocity >= 0.0f)
            return velocity;
        var tangent = velocity - normalVelocity * normal;
        var reflectedNormal = -normalVelocity * restitution * normal;
        return tangent * (1.0f - _settings.TangentialFriction) + reflectedNormal;
    }
}
