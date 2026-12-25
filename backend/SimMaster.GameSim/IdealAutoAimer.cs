using SimMaster.Core;
using SimMaster.Physics;
using System.Numerics;

namespace SimMaster.GameSim;

public sealed record AimRequest(
    Vector3 MuzzlePosition,
    Vector3 CameraForward,
    IReadOnlyList<AimTarget> Targets,
    float ProjectileSpeedMetersPerSecond = 24.0f,
    float HalfFovRadians = AppSettings.DefaultAutoAimFovDeg * MathF.PI / 360,
    Vector3? GimbalPivot = null,
    float BarrelLengthMeters = 0.0f,
    float? MinPitchRadians = null,
    float? MaxPitchRadians = null,
    Vector3? CameraPosition = null,
    Vector3? CameraUp = null,
    AutoAimProjection? Projection = null)
{
    public GimbalPivots? Pivots { get; init; }
}

public sealed record AimSolution(
    uint TargetId,
    uint ArmorId,
    AimTargetKind Kind,
    float YawRadians,
    float PitchRadians,
    float FlightTimeSeconds,
    float MissDistanceMillimeters,
    float ScreenCenterAngleRadians);

public readonly record struct AimBallisticHit(
    uint TargetId,
    uint ArmorId,
    AimTargetKind Kind,
    Vector3 WorldPosition,
    float FlightTimeSeconds,
    float LocalXMeters,
    float LocalYMeters);

public readonly record struct GimbalAxisState(float AngleRadians, float VelocityRadiansPerSecond);

public sealed record GimbalTrackResult(
    GimbalAxisState Yaw,
    GimbalAxisState Pitch,
    bool FirePermitted);

/// <summary>
/// Chooses visible armor closest to the screen center and solves an intercept with the same
/// fixed-step gravity and drag model used by ProjectileSimulator.
/// </summary>
public sealed class IdealAutoAimer
{
    private const int InterceptIterations = 8;
    private const float InterceptConvergenceMeters = 0.015f;
    private const float MaximumFlightTimeSeconds = 4.0f;
    private const float PitchSearchMinimumRadians = -0.60f;
    private const float PitchSearchMaximumRadians = 1.42f;

    private readonly IAimVisibilityQuery _visibility;
    private readonly ProjectileSettings _settings;
    private uint? _lockedTargetId;

    private readonly AutoAimMode _mode;
    private readonly uint? _shooterId;

    public IdealAutoAimer(IAimVisibilityQuery visibility, ProjectileSettings? settings = null,
        AutoAimMode mode = AutoAimMode.Enemy, uint? shooterId = null)
    {
        _mode = mode;
        _shooterId = shooterId;
        _visibility = visibility ?? throw new ArgumentNullException(nameof(visibility));
        _settings = settings ?? ProjectileSettings.Default;
    }

    public uint? LockedTargetId => _lockedTargetId;

    private bool CanTarget(AimTarget target) => target.IsAlive && target.ArmorPlates.Count > 0
        && target.TargetId != _shooterId
        && (target.Kind == AimTargetKind.PowerRuneBlade
            ? _mode != AutoAimMode.Off && target.LitMask != 0 && target.TargetId == 12 + _shooterId / 100 * 100
            : _mode == AutoAimMode.Both || (_mode == AutoAimMode.Enemy && target.IsEnemy));

    private static bool CanAimAt(AimTarget target, AimArmorPlate plate) =>
        target.Kind != AimTargetKind.PowerRuneBlade || (target.LitMask & (1 << (int)plate.ArmorId)) != 0;

    public AimSolution? Acquire(AimRequest request)
    {
        ArgumentNullException.ThrowIfNull(request);
        if (request.ProjectileSpeedMetersPerSecond <= 0.0f
            || !float.IsFinite(request.ProjectileSpeedMetersPerSecond)
            || request.CameraForward.LengthSquared() < 1e-8f)
        {
            _lockedTargetId = null;
            return null;
        }

        // A cleared pair stays dark until its second-arm window closes, then the 150 ms gap follows.
        if (_lockedTargetId is 12 or 112 && request.Targets.Any(t => t.TargetId == _lockedTargetId && t.RuneBlanking))
            return null;

        var cameraForward = Vector3.Normalize(request.CameraForward);
        var cameraRight = Vector3.Cross(cameraForward, request.CameraUp ?? Vector3.UnitZ);
        if (cameraRight.LengthSquared() < 1e-8f)
            cameraRight = Vector3.Cross(cameraForward, MathF.Abs(cameraForward.Z) > .9f ? Vector3.UnitY : Vector3.UnitZ);
        cameraRight = Vector3.Normalize(cameraRight);
        var cameraUp = Vector3.Cross(cameraRight, cameraForward);
        var originForFov = request.CameraPosition ?? request.GimbalPivot ?? request.MuzzlePosition;
        var halfHorizontalTan = request.Projection?.HalfHorizontalTan ?? MathF.Tan(request.HalfFovRadians);
        var halfVerticalTan = request.Projection?.HalfVerticalTan ?? .75f * halfHorizontalTan;
        var candidates = new List<AimSolution>();
        foreach (var target in request.Targets)
        {
            if (!CanTarget(target))
                continue;

            foreach (var plate in target.ArmorPlates)
            {
                if (!CanAimAt(target, plate)) continue;
                // The rotor pivot can be more than a metre below the visible sticker.
                var sightLine = PredictPlatePosition(target, plate, 0) - originForFov;
                var depth = Vector3.Dot(cameraForward, sightLine);
                if (depth <= 0 || MathF.Abs(Vector3.Dot(cameraRight, sightLine)) > depth * halfHorizontalTan
                    || MathF.Abs(Vector3.Dot(cameraUp, sightLine)) > depth * halfVerticalTan) continue;
                if (!TrySolveIntercept(request, target, plate, out var solution))
                    continue;
                var aimDirection = Vector3.Normalize(PredictPlatePosition(target, plate, solution.FlightTimeSeconds) - originForFov);
                var screenAngle = MathF.Acos(Math.Clamp(Vector3.Dot(cameraForward, aimDirection), -1.0f, 1.0f));
                candidates.Add(solution with { ScreenCenterAngleRadians = screenAngle });
            }
        }

        var locked = _lockedTargetId is null
            ? null
            : candidates.Where(candidate => candidate.TargetId == _lockedTargetId.Value)
                .OrderBy(candidate => candidate.ScreenCenterAngleRadians)
                .ThenBy(candidate => candidate.ArmorId)
                .FirstOrDefault();
        var selected = locked ?? candidates
            .OrderBy(candidate => candidate.ScreenCenterAngleRadians)
            .ThenBy(candidate => candidate.TargetId)
            .ThenBy(candidate => candidate.ArmorId)
            .FirstOrDefault();

        _lockedTargetId = selected?.TargetId;
        return selected;
    }

    public void Release() => _lockedTargetId = null;

    public static (GimbalAxisState Yaw, GimbalAxisState Pitch) AdvanceGimbal(
        GimbalAxisState yaw,
        GimbalAxisState pitch,
        float targetYawRadians,
        float targetPitchRadians,
        float elapsedSeconds,
        float maximumSpeedRadiansPerSecond,
        float maximumAccelerationRadiansPerSecondSquared)
    {
        if (elapsedSeconds <= 0.0f || maximumSpeedRadiansPerSecond <= 0.0f || maximumAccelerationRadiansPerSecondSquared <= 0.0f)
            return (yaw, pitch);

        var nextYaw = AdvanceAxis(yaw, targetYawRadians, elapsedSeconds, maximumSpeedRadiansPerSecond, maximumAccelerationRadiansPerSecondSquared, true);
        var nextPitch = AdvanceAxis(pitch, targetPitchRadians, elapsedSeconds, maximumSpeedRadiansPerSecond, maximumAccelerationRadiansPerSecondSquared, false);
        return (nextYaw, nextPitch);
    }

    public static Vector3 DirectionFromAngles(float yawRadians, float pitchRadians)
    {
        var cosPitch = MathF.Cos(pitchRadians);
        return new Vector3(cosPitch * MathF.Cos(yawRadians), cosPitch * MathF.Sin(yawRadians), MathF.Sin(pitchRadians));
    }

    /// <summary>
    /// Simulates the exact fixed-step gravity + drag trajectory from the actual muzzle pose
    /// and approves firing whenever the predicted impact crosses inside any eligible enemy
    /// armor plate's finite (width x height) front rectangle with unobstructed line of sight.
    /// </summary>
    public bool WillBallisticShotHit(
        Vector3 muzzlePosition,
        Vector3 muzzleForward,
        float projectileSpeedMetersPerSecond,
        IReadOnlyList<AimTarget> targets,
        out AimBallisticHit hit,
        uint? preferredTargetId = null)
    {
        hit = default;
        if (projectileSpeedMetersPerSecond <= 0.0f
            || !float.IsFinite(projectileSpeedMetersPerSecond)
            || muzzleForward.LengthSquared() < 1e-8f
            || targets.Count == 0)
            return false;

        var eligible = new List<(AimTarget Target, float BoundingRadius)>(targets.Count);
        var maxRange = 0.0f;
        foreach (var target in targets)
        {
            if (!CanTarget(target))
                continue;
            var maxPlateOffset = 0.0f;
            foreach (var plate in target.ArmorPlates)
            {
                var r = plate.LocalCenterMeters.Length() + MathF.Max(plate.WidthMeters, plate.HeightMeters) * 0.75f;
                if (r > maxPlateOffset) maxPlateOffset = r;
            }
            var bound = maxPlateOffset + 0.35f;
            eligible.Add((target, bound));
            var dist = Vector3.Distance(muzzlePosition, target.Position) + bound + target.LinearVelocity.Length() * MaximumFlightTimeSeconds;
            if (dist > maxRange) maxRange = dist;
        }

        if (eligible.Count == 0)
            return false;

        if (preferredTargetId.HasValue)
        {
            eligible.Sort((a, b) =>
            {
                var ap = a.Target.TargetId == preferredTargetId.Value ? 0 : 1;
                var bp = b.Target.TargetId == preferredTargetId.Value ? 0 : 1;
                return ap.CompareTo(bp);
            });
        }

        var maxRangeSq = maxRange * maxRange;
        var fixedStep = (float)ProjectileSimulator.FixedStepSeconds;
        var maxSteps = (int)(MaximumFlightTimeSeconds / fixedStep);
        var prevPos = muzzlePosition;
        var initialVelocity = Vector3.Normalize(muzzleForward) * projectileSpeedMetersPerSecond;
        var velocity = initialVelocity;
        var elapsed = 0.0f;

        for (var step = 0; step < maxSteps; step++)
        {
            var (nextPos, nextVel) = BallisticKinematics.Step(prevPos, velocity, fixedStep, _settings);
            var nextTime = elapsed + fixedStep;
            var stepLen = Vector3.Distance(prevPos, nextPos);
            var midPos = (prevPos + nextPos) * 0.5f;

            for (var ti = 0; ti < eligible.Count; ti++)
            {
                var (target, bound) = eligible[ti];
                var targetMid = target.Position + target.LinearVelocity * (elapsed + fixedStep * 0.5f);
                var cullRadius = bound + stepLen;
                if (Vector3.DistanceSquared(midPos, targetMid) > cullRadius * cullRadius)
                    continue;

                foreach (var plate in target.ArmorPlates)
                {
                    if (!CanAimAt(target, plate)) continue;
                    var (c0, n0, _, _) = PredictPlateFrame(target, plate, elapsed);
                    var (c1, n1, _, _) = PredictPlateFrame(target, plate, nextTime);
                    var d0 = Vector3.Dot(prevPos - c0, n0);
                    var d1 = Vector3.Dot(nextPos - c1, n1);
                    var delta = d0 - d1;
                    if (d0 < -1e-4f || d1 > 1e-4f || delta <= 1e-7f)
                        continue;

                    var frac = Math.Clamp(d0 / delta, 0.0f, 1.0f);
                    var tHit = elapsed + frac * fixedStep;
                    var hitPos = Vector3.Lerp(prevPos, nextPos, frac);
                    var (cHit, nHit, rHit, uHit) = PredictPlateFrame(target, plate, tHit);

                    if (Vector3.Dot(nextVel, nHit) >= -1e-3f)
                        continue;

                    var rel = hitPos - cHit;
                    var localX = Vector3.Dot(rel, rHit);
                    var localY = Vector3.Dot(rel, uHit);
                    if (MathF.Abs(localX) > plate.WidthMeters * 0.5f || MathF.Abs(localY) > plate.HeightMeters * 0.5f)
                        continue;

                    // Hold fire until the predicted strike is inside the ten ring.
                    if (target.Kind == AimTargetKind.PowerRuneBlade && (tHit >= target.HitDeadline ||
                        Vector3.Dot(nextVel, nHit) >= -12 || localX * localX + localY * localY > .015f * .015f))
                        continue;
                    if (!HasClearBallisticPath(muzzlePosition, initialVelocity, tHit, hitPos, target.TargetId, plate.ArmorId))
                        continue;

                    hit = new AimBallisticHit(target.TargetId, plate.ArmorId, target.Kind, hitPos, tHit, localX, localY);
                    return true;
                }
            }

            if (nextPos.Z < -10.0f || nextVel.LengthSquared() < 1e-6f || Vector3.DistanceSquared(muzzlePosition, nextPos) > maxRangeSq)
                break;

            prevPos = nextPos;
            velocity = nextVel;
            elapsed = nextTime;
        }

        return false;
    }

    public bool WillBallisticShotHit(
        Vector3 muzzlePosition,
        Vector3 muzzleForward,
        float projectileSpeedMetersPerSecond,
        AimTarget target,
        out AimBallisticHit hit) =>
        WillBallisticShotHit(muzzlePosition, muzzleForward, projectileSpeedMetersPerSecond, [target], out hit, target.TargetId);

    private bool HasClearBallisticPath(
        Vector3 muzzlePosition,
        Vector3 initialVelocity,
        float flightTimeSeconds,
        Vector3 hitPosition,
        uint targetId,
        uint armorId)
    {
        if (flightTimeSeconds <= 0.05f || Vector3.DistanceSquared(muzzlePosition, hitPosition) < 1.0f)
            return _visibility.HasClearLineOfSight(muzzlePosition, hitPosition, targetId, armorId);

        var segmentCount = flightTimeSeconds >= 0.20f ? 3 : 2;
        var fixedStep = (float)ProjectileSimulator.FixedStepSeconds;
        var pos = muzzlePosition;
        var vel = initialVelocity;
        var elapsed = 0.0f;
        var segmentStart = muzzlePosition;

        for (var seg = 1; seg < segmentCount; seg++)
        {
            var sampleTime = flightTimeSeconds * seg / segmentCount;
            while (elapsed + fixedStep <= sampleTime)
            {
                (pos, vel) = BallisticKinematics.Step(pos, vel, fixedStep, _settings);
                elapsed += fixedStep;
            }
            var rem = sampleTime - elapsed;
            var waypoint = rem > 1e-5f
                ? BallisticKinematics.Step(pos, vel, rem, _settings).Position
                : pos;

            if (!_visibility.HasClearLineOfSight(segmentStart, waypoint, targetId: 0, armorId: 0))
                return false;
            segmentStart = waypoint;
        }

        return _visibility.HasClearLineOfSight(segmentStart, hitPosition, targetId, armorId);
    }

    private bool TrySolveIntercept(AimRequest request, AimTarget target, AimArmorPlate plate, out AimSolution solution)
    {
        var muzzle = request.MuzzlePosition;
        var flightTime = Vector3.Distance(muzzle, target.Position) / request.ProjectileSpeedMetersPerSecond;
        var position = target.Position;
        var yaw = 0.0f;
        var pitch = 0.0f;
        var missDistance = float.PositiveInfinity;
        var impactVelocity = Vector3.Zero;
        var hasCandidate = false;

        for (var iteration = 0; iteration < InterceptIterations; iteration++)
        {
            hasCandidate = false;
            position = PredictPlatePosition(target, plate, flightTime);
            var relative = position - muzzle;
            var horizontalDistance = MathF.Sqrt(relative.X * relative.X + relative.Y * relative.Y);
            if (horizontalDistance < 1e-4f)
                break;

            var normal = PredictPlateNormal(target, plate, flightTime);
            var toShooter = Vector3.Normalize(muzzle - position);
            var minimumFacing = target.Kind switch
            {
                AimTargetKind.BaseArmor => -0.25f,
                AimTargetKind.OutpostArmor => 0.25f,
                _ => 0.20f
            };
            if (Vector3.Dot(normal, toShooter) < minimumFacing)
                break;

            var nextYaw = MathF.Atan2(relative.Y, relative.X);
            if (!TrySolvePitch(horizontalDistance, relative.Z, request.ProjectileSpeedMetersPerSecond, nextYaw,
                    out var nextPitch, out var nextFlightTime, out var impactPosition, out var nextImpactVelocity))
                break;

            if (request.MinPitchRadians.HasValue && nextPitch < request.MinPitchRadians.Value
                || request.MaxPitchRadians.HasValue && nextPitch > request.MaxPitchRadians.Value)
                break;

            var pivot = request.Pivots?.PitchAt(nextYaw) ?? request.GimbalPivot;
            var nextMuzzle = pivot.HasValue && request.BarrelLengthMeters > 0.0f
                ? pivot.Value + DirectionFromAngles(nextYaw, nextPitch) * request.BarrelLengthMeters
                : request.MuzzlePosition;
            var muzzleShift = Vector3.Distance(nextMuzzle, muzzle);
            var nextPosition = PredictPlatePosition(target, plate, nextFlightTime);

            yaw = nextYaw;
            pitch = nextPitch;
            impactVelocity = nextImpactVelocity;
            missDistance = Vector3.Distance(impactPosition + muzzle, nextPosition);
            hasCandidate = true;

            if (MathF.Abs(nextFlightTime - flightTime) < 0.0005f && muzzleShift < 0.001f)
            {
                flightTime = nextFlightTime;
                muzzle = nextMuzzle;
                position = nextPosition;
                break;
            }
            flightTime = nextFlightTime;
            muzzle = nextMuzzle;
            position = nextPosition;
        }

        if (hasCandidate && flightTime < target.HitDeadline && missDistance < InterceptConvergenceMeters && float.IsFinite(flightTime))
        {
            var finalNormal = PredictPlateNormal(target, plate, flightTime);
            var launchVelocity = DirectionFromAngles(yaw, pitch) * request.ProjectileSpeedMetersPerSecond;
            if (Vector3.Dot(impactVelocity, finalNormal) < (target.Kind == AimTargetKind.PowerRuneBlade ? -12 : -1e-3f)
                && HasClearBallisticPath(muzzle, launchVelocity, flightTime, position, target.TargetId, plate.ArmorId))
            {
                solution = new AimSolution(target.TargetId, plate.ArmorId, target.Kind, yaw, pitch, flightTime, missDistance * 1000.0f, 0.0f);
                return true;
            }
        }

        solution = null!;
        return false;
    }

    private bool TrySolvePitch(
        float horizontalDistance,
        float verticalDistance,
        float launchSpeed,
        float yaw,
        out float pitch,
        out float flightTime,
        out Vector3 impactPosition,
        out Vector3 impactVelocity)
    {
        pitch = 0.0f;
        flightTime = 0.0f;
        impactPosition = default;
        impactVelocity = default;
        const int samples = 32;
        var hasPrevious = false;
        var previousPitch = PitchSearchMinimumRadians;
        var previousError = 0.0f;
        var previousTime = 0.0f;
        var previousPosition = Vector3.Zero;
        var previousVelocity = Vector3.Zero;

        for (var sample = 0; sample <= samples; sample++)
        {
            var currentPitch = PitchSearchMinimumRadians
                + (PitchSearchMaximumRadians - PitchSearchMinimumRadians) * sample / samples;
            if (!TryHeightAtRange(currentPitch, horizontalDistance, launchSpeed, yaw, out var currentHeight, out var currentTime, out var currentPosition, out var currentVelocity))
                continue;

            var currentError = currentHeight - verticalDistance;
            if (!hasPrevious)
            {
                hasPrevious = true;
                previousPitch = currentPitch;
                previousError = currentError;
                previousTime = currentTime;
                previousPosition = currentPosition;
                previousVelocity = currentVelocity;
                if (MathF.Abs(currentError) < 0.00025f)
                {
                    pitch = currentPitch;
                    flightTime = currentTime;
                    impactPosition = currentPosition;
                    impactVelocity = currentVelocity;
                    return true;
                }
                continue;
            }

            if (MathF.Sign(previousError) == MathF.Sign(currentError))
            {
                previousPitch = currentPitch;
                previousError = currentError;
                previousTime = currentTime;
                previousPosition = currentPosition;
                previousVelocity = currentVelocity;
                continue;
            }

            var low = previousPitch;
            var high = currentPitch;
            var lowError = previousError;
            var bestTime = currentTime;
            var bestPosition = currentPosition;
            var bestVelocity = currentVelocity;
            for (var iteration = 0; iteration < 20; iteration++)
            {
                var middle = (low + high) * 0.5f;
                if (!TryHeightAtRange(middle, horizontalDistance, launchSpeed, yaw, out var middleHeight, out var middleTime, out var middlePosition, out var middleVelocity))
                {
                    high = middle;
                    continue;
                }

                var middleError = middleHeight - verticalDistance;
                bestTime = middleTime;
                bestPosition = middlePosition;
                bestVelocity = middleVelocity;
                if (MathF.Abs(middleError) < 0.00025f)
                {
                    low = high = middle;
                    break;
                }
                if (MathF.Sign(lowError) == MathF.Sign(middleError))
                {
                    low = middle;
                    lowError = middleError;
                }
                else
                {
                    high = middle;
                }
            }

            pitch = (low + high) * 0.5f;
            flightTime = bestTime;
            impactPosition = bestPosition;
            impactVelocity = bestVelocity;
            return true;
        }

        _ = previousTime;
        _ = previousPosition;
        _ = previousVelocity;
        return false;
    }

    private bool TryHeightAtRange(
        float pitch,
        float horizontalDistance,
        float launchSpeed,
        float yaw,
        out float height,
        out float time,
        out Vector3 position,
        out Vector3 velocityAtRange)
    {
        height = 0.0f;
        time = 0.0f;
        position = Vector3.Zero;
        velocityAtRange = Vector3.Zero;
        var horizontalSpeed = launchSpeed * MathF.Cos(pitch);
        var velocity = new Vector3(horizontalSpeed * MathF.Cos(yaw), horizontalSpeed * MathF.Sin(yaw), launchSpeed * MathF.Sin(pitch));
        var previous = Vector3.Zero;
        var elapsed = 0.0f;
        var fixedStep = (float)ProjectileSimulator.FixedStepSeconds;
        var steps = (int)(MaximumFlightTimeSeconds / fixedStep);
        for (var step = 0; step < steps; step++)
        {
            var (next, nextVelocity) = BallisticKinematics.Step(previous, velocity, fixedStep, _settings);
            elapsed += fixedStep;
            var horizontal = MathF.Sqrt(next.X * next.X + next.Y * next.Y);
            if (horizontal >= horizontalDistance)
            {
                var previousHorizontal = MathF.Sqrt(previous.X * previous.X + previous.Y * previous.Y);
                var fraction = Math.Clamp((horizontalDistance - previousHorizontal) / Math.Max(1e-8f, horizontal - previousHorizontal), 0.0f, 1.0f);
                position = Vector3.Lerp(previous, next, fraction);
                velocityAtRange = Vector3.Lerp(velocity, nextVelocity, fraction);
                height = position.Z;
                time = elapsed - fixedStep + fraction * fixedStep;
                return true;
            }
            if (next.Z < -10.0f || nextVelocity.LengthSquared() < 1e-6f)
                return false;
            previous = next;
            velocity = nextVelocity;
        }
        return false;
    }

    private static (Vector3 Center, Vector3 Normal, Vector3 Right, Vector3 Up) PredictPlateFrame(
        AimTarget target,
        AimArmorPlate plate,
        float time)
    {
        var rotation = PredictRotation(target, time);
        var center = target.Position + target.LinearVelocity * time
            + Vector3.Transform(Vector3.Transform(plate.LocalCenterMeters, target.Orientation), rotation);
        var normal = Vector3.Normalize(Vector3.Transform(Vector3.Transform(plate.LocalNormal, target.Orientation), rotation));
        var localRight = Vector3.Cross(Vector3.UnitZ, plate.LocalNormal);
        if (localRight.LengthSquared() < 1e-8f)
            localRight = Vector3.UnitX;
        var right = Vector3.Normalize(Vector3.Transform(Vector3.Transform(Vector3.Normalize(localRight), target.Orientation), rotation));
        var up = Vector3.Normalize(Vector3.Cross(normal, right));
        return (center, normal, right, up);
    }

    private static Quaternion PredictRotation(AimTarget target, float time)
    {
        if (target.Motion is { } motion)
            return Quaternion.CreateFromAxisAngle(CombatTargets.RuneAxis, (float)(motion.AngleAt(time) - motion.Angle));
        var speed = target.AngularVelocity.Length();
        return speed > 1e-4f ? Quaternion.CreateFromAxisAngle(target.AngularVelocity / speed, speed * time) : Quaternion.Identity;
    }

    private static Vector3 PredictPlatePosition(AimTarget target, AimArmorPlate plate, float time)
    {
        var rotation = PredictRotation(target, time);
        var localOffset = Vector3.Transform(Vector3.Transform(plate.LocalCenterMeters, target.Orientation), rotation);
        return target.Position + target.LinearVelocity * time + localOffset;
    }

    private static Vector3 PredictPlateNormal(AimTarget target, AimArmorPlate plate, float time)
    {
        var rotation = PredictRotation(target, time);
        return Vector3.Normalize(Vector3.Transform(Vector3.Transform(plate.LocalNormal, target.Orientation), rotation));
    }

    private static GimbalAxisState AdvanceAxis(
        GimbalAxisState current,
        float target,
        float delta,
        float maximumSpeed,
        float maximumAcceleration,
        bool wrap)
    {
        var error = wrap ? WrapRadians(target - current.AngleRadians) : target - current.AngleRadians;
        var brakingSpeed = MathF.Sqrt(2 * maximumAcceleration * MathF.Abs(error));
        var limit = MathF.Min(brakingSpeed, maximumSpeed);
        var desiredVelocity = Math.Clamp(error / delta, -limit, limit);
        var maximumVelocityChange = maximumAcceleration * delta;
        var velocity = current.VelocityRadiansPerSecond
            + Math.Clamp(desiredVelocity - current.VelocityRadiansPerSecond, -maximumVelocityChange, maximumVelocityChange);
        if (MathF.Abs(error) <= MathF.Abs(velocity * delta) && error * velocity >= 0)
        {
            var trackingVelocity = Math.Clamp(error / delta, -maximumSpeed, maximumSpeed);
            return new GimbalAxisState(target, trackingVelocity);
        }
        var angle = current.AngleRadians + velocity * delta;
        return new GimbalAxisState(wrap ? WrapRadians(angle) : angle, velocity);
    }

    private static float WrapRadians(float radians) => MathF.IEEERemainder(radians, 2.0f * MathF.PI);
}
