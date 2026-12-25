using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Physics;

public enum LegStance { Low = -1, Middle = 0, High = 1 }

public readonly record struct RobotDriveInput(
    float MoveForward,
    float MoveRight,
    bool SpinCcw,
    bool SpinCw,
    bool JumpHeld,
    bool JumpJustPressed = false,
    LegStance? Stance = null,
    float JumpHeightM = AppSettings.DefaultJumpHeightM,
    bool? Fold = null);

// The rear lights are independent of the armor power rail.
public enum RobotLedState { Normal, Buff, Invulnerable, Offline, Off, Warning, Healing, Respawning, Penalty }
public enum ModuleHealth { Normal, Warning, Offline }

public sealed record RobotRenderPoseSnapshot(
    string Id,
    RobotSlotId Slot,
    int Team,
    bool Visible,
    bool HidePitchInFpv,
    Vector3 ChassisPos,
    float ChassisYawRad,
    float ChassisPitchRad,
    float ChassisRollRad,
    float[] JointPositions,
    bool LightsOn = true,
    int UnitNumber = 3,
    float Hp = 200f,
    float MaxHp = 200f,
    bool ShowHealthBar = false,
    string ProfileId = RobotVehicleCatalog.DefaultPackageId,
    IReadOnlyDictionary<string, float[]>? LinkMatrices = null,
    RobotLedState LedState = RobotLedState.Normal,
    float RespawnProgress = 0)
{
    public float HpRatio => Math.Clamp(Hp / Math.Max(1f, MaxHp), 0f, 1f);
}

public sealed record IdealRobotTelemetry(
    Vector3 FootPosition,
    Vector3 Velocity,
    float HorizontalSpeed,
    bool IsGrounded,
    bool HitWallLastStep,
    float ChassisYawDeg,
    float GimbalWorldYawDeg,
    float GimbalRelYawDeg,
    float GimbalPitchDeg,
    bool IsSpinning,
    int SpinDirection,
    PowerControlProfile PowerControl,
    float ChassisPitchDeg = 0f,
    float ChassisRollDeg = 0f,
    float LeftHipDeg = 0f,
    float LeftKneeDeg = 0f,
    float RightHipDeg = 0f,
    float RightKneeDeg = 0f);

/// <summary>
/// Drives one slot of the shared MuJoCo world. Its joints, cameras and direct-drive limits
/// follow the robot package selected for that slot.
/// </summary>
public sealed class IdealRobotController
{
    public const float FixedStepSec = 1.0f / 120.0f;

    private readonly RobotPackageDescriptor _package;
    private MujocoArenaPhysicsWorld _world;
    private readonly RobotSlotId _slot;
    private readonly Dictionary<RobotSlotId, RobotDriveInput> _singleStepScratch = new(1);
    private bool _prevJumpHeld;
    private PowerControlProfile _powerControl;

    public Vector3 FootPosition { get; private set; }
    public Vector3 ChassisBaseLinkPos { get; private set; }
    public Vector3 Velocity { get; private set; }
    public bool LowProfile { get; private set; }
    public bool IsGrounded { get; private set; } = true;
    public bool HitWallLastStep { get; private set; }

    /// <summary>Chassis heading CCW around +Y (0 = facing +X).</summary>
    public float ChassisYawRad { get; private set; }
    public float ChassisPitchRad { get; private set; }
    public float ChassisRollRad { get; private set; }
    public float ChassisYawRateRadS { get; private set; }

    /// <summary>Turret world-space heading CCW around +Y (0 = facing +X).</summary>
    public float GimbalWorldYawRad { get; private set; }

    /// <summary>Turret pitch in radians (positive = nose UP, strictly clamped to robot.json limits).</summary>
    public float GimbalPitchRad { get; private set; }
    private GimbalPivots? _pivots;

    public float LeftHipRad { get; private set; }
    public float LeftKneeRad { get; private set; }
    public float RightHipRad { get; private set; }
    public float RightKneeRad { get; private set; }
    public bool IsSpinning { get; private set; }
    public int SpinDirection { get; private set; } // +1 = CCW (Shift), -1 = CW (Ctrl), 0 = Follow

    public PowerControlProfile PowerControl
    {
        get => _powerControl;
        set
        {
            _powerControl = value;
            _world.SetRobotPowerControl(_slot, value);
        }
    }

    public void SetDirectDriveSpeeds(float? moveSpeedMps, float? spinRateRadS) =>
        _world.SetRobotDirectDriveSpeeds(_slot, moveSpeedMps, spinRateRadS);

    public RobotPackageDescriptor Package => _package;
    public RobotSlotId Slot => _slot;
    public EnergySnapshot Energy => _world.GetEnergy(_slot);
    public float GimbalRelYawRad => WrapAngleRad(GimbalWorldYawRad - ChassisYawRad);

    public IdealRobotController(
        RobotPackageDescriptor? package,
        MujocoArenaPhysicsWorld world,
        RobotSlotId slot = RobotSlotId.Red3Infantry)
    {
        _world = world ?? throw new ArgumentNullException(nameof(world));
        _package = _world.PackageFor(slot);
        if (package is not null && package.ProfileId != _package.ProfileId)
            throw new ArgumentException($"Slot {slot} expects {_package.ProfileId}, got {package.ProfileId}.", nameof(package));
        _slot = slot;
        _powerControl = _package.DirectDrive.EffectivePowerLimit;
        _world.EnsureRobotAllocated(_slot, Vector3.Zero, 0f);
        _world.SetRobotPowerControl(_slot, _powerControl);
        SyncFromPhysics();
    }

    public void SetWorld(MujocoArenaPhysicsWorld world, Vector3 spawnXZ, float initialYawRad)
    {
        ArgumentNullException.ThrowIfNull(world);
        if (world.PackageFor(_slot).ProfileId != _package.ProfileId)
            throw new ArgumentException($"Slot {_slot} expects {_package.ProfileId}.", nameof(world));
        _world = world;
        _world.EnsureRobotAllocated(_slot, spawnXZ, initialYawRad);
        _world.SetRobotPowerControl(_slot, _powerControl);
        ResetPose(spawnXZ, initialYawRad);
    }

    public void ResetPose(Vector3 position, float yawRad, float pitchRad = 0f)
    {
        _prevJumpHeld = false;
        _world.ResetRobotPose(_slot, position, yawRad, pitchRad);
        _world.SetRobotPowerControl(_slot, _powerControl);
        SyncFromPhysics();
    }

    public void ReturnLocalRobotToSpawn(int teamOrder)
    {
        _prevJumpHeld = false;
        _world.ReturnLocalRobotToSpawn(_slot, teamOrder);
        SyncFromPhysics();
    }

    public void UprightInPlace()
    {
        _prevJumpHeld = false;
        _world.UprightRobotInPlace(_slot);
        SyncFromPhysics();
    }

    /// <summary>
    /// Applies mouse look delta in degrees (positive yawDeltaDeg = turn RIGHT / CW; positive pitchDeltaDeg = look UP).
    /// Gimbal pitch is strictly clamped to robot.json physical limits.
    /// </summary>
    public void ApplyLookDeltaDeg(float yawRightDeg, float pitchUpDeg) =>
        SetGimbalWorldAim(GimbalWorldYawRad - yawRightDeg * (MathF.PI / 180f),
            GimbalPitchRad + pitchUpDeg * (MathF.PI / 180f));

    public void SetGimbalWorldAim(float worldYawRad, float pitchRad)
    {
        GimbalWorldYawRad = WrapAngleRad(worldYawRad);
        GimbalPitchRad = _world.SetRobotGimbalAim(_slot, GimbalWorldYawRad, pitchRad);
    }

    /// <summary>
    /// Advances a standalone robot inside its MuJoCo world (used by focused single-robot tests).
    /// Multi-robot arenas step together via ArenaRobotLifecycleManager.StepAll().
    /// </summary>
    public void Update(float frameDtSeconds, in RobotDriveInput input)
    {
        var dt = Math.Clamp(frameDtSeconds, 0f, 0.1f);
        var jumpEdge = input.JumpJustPressed || (input.JumpHeld && !_prevJumpHeld);
        _prevJumpHeld = input.JumpHeld;
        StepFixed(dt, input with { JumpJustPressed = jumpEdge });
    }

    public void StepFixed(float dt, in RobotDriveInput input)
    {
        _world.SetRobotGimbalAim(_slot, GimbalWorldYawRad, GimbalPitchRad);
        _world.SetRobotPowerControl(_slot, _powerControl);
        _singleStepScratch[_slot] = input;
        _world.StepWorld(dt, _singleStepScratch);
        SyncFromPhysics();
    }

    public void SyncFromPhysics()
    {
        if (!_world.TryGetRobotState(_slot, out var s)) return;
        FootPosition = s.FootPosition;
        ChassisBaseLinkPos = s.ChassisBaseLinkPos;
        Velocity = s.Velocity;
        ChassisYawRad = s.ChassisYawRad;
        ChassisPitchRad = s.ChassisPitchRad;
        ChassisRollRad = s.ChassisRollRad;
        ChassisYawRateRadS = s.ChassisYawRateRadS;
        GimbalWorldYawRad = s.GimbalWorldYawRad;
        GimbalPitchRad = s.GimbalPitchRad;
        _pivots = s.Pivots;
        LeftHipRad = s.LeftHipRad;
        LeftKneeRad = s.LeftKneeRad;
        RightHipRad = s.RightHipRad;
        RightKneeRad = s.RightKneeRad;
        IsGrounded = s.IsGrounded;
        LowProfile = s.LowProfile;
        HitWallLastStep = s.HitWallLastStep;
        IsSpinning = s.IsSpinning;
        SpinDirection = s.SpinDirection;
    }

    /// <summary>
    /// Positions the FPV camera relative to the moving pitch pivot or the fixed two-axis mount.
    /// </summary>
    public SimRenderCameraPose ComputeFpvCameraPose(float? fovOverrideDeg = null)
    {
        var basePos = ChassisBaseLinkPos;
        var cy = MathF.Cos(ChassisYawRad);
        var sy = MathF.Sin(ChassisYawRad);
        static Vector3 RotY(Vector3 v, float c, float s) => new(c * v.X + s * v.Z, v.Y, -s * v.X + c * v.Z);
        static Vector3 RotZ(Vector3 v, float c, float s) => new(c * v.X - s * v.Y, s * v.X + c * v.Y, v.Z);

        var yawPos = basePos + RotY(_package.GimbalYawOffsetGltf, cy, sy);
        var gy = MathF.Cos(GimbalWorldYawRad);
        var gys = MathF.Sin(GimbalWorldYawRad);
        var pitchPivot = _pivots is { } pivots
            ? MujocoProjectileCollisionWorld.OfficialToGltf(pivots.PitchAt(GimbalWorldYawRad))
            : yawPos + RotY(_package.GimbalPitchOffsetGltf, gy, gys);

        var cp = MathF.Cos(GimbalPitchRad);
        var sp = MathF.Sin(GimbalPitchRad);
        var fpvPitchLocal = RotZ(_package.FpvCameraLocalGltf, cp, sp);
        var eye = pitchPivot + RotY(fpvPitchLocal, gy, gys);

        var fwd = new Vector3(gy * cp, sp, -gys * cp);
        var simYaw = MathF.Atan2(fwd.X, fwd.Z);
        var fov = Math.Clamp(fovOverrideDeg ?? _package.FpvFovDeg, 45f, 105f);
        return new SimRenderCameraPose(eye.X, eye.Y, eye.Z, simYaw, GimbalPitchRad, fov);
    }

    /// <summary>
    /// Computes crisp 3rd-person chase camera behind gimbal look vector, keeping full robot & ground contact visible.
    /// </summary>
    public SimRenderCameraPose ComputeTpvCameraPose(float distanceOverrideM = 0f, float? fovOverrideDeg = null)
    {
        var dist = distanceOverrideM > 0.4f ? Math.Clamp(distanceOverrideM, 0.9f, 6.0f) : _package.TpvDistanceM;
        var gy = MathF.Cos(GimbalWorldYawRad);
        var gys = MathF.Sin(GimbalWorldYawRad);
        var viewPitch = Math.Clamp(GimbalPitchRad - 0.16f, -0.78f, 0.42f);
        var cp = MathF.Cos(viewPitch);
        var sp = MathF.Sin(viewPitch);
        var fwd = new Vector3(gy * cp, sp, -gys * cp);

        var focus = FootPosition + new Vector3(0f, _package.TpvLookAheadHeightM, 0f);
        var eye = focus - fwd * dist + new Vector3(0f, 0.16f, 0f);

        if (!_world.IsInfinite)
        {
            var pad = 0.25f;
            eye.X = Math.Clamp(eye.X, _world.PlayableMinX - pad, _world.PlayableMaxX + pad);
            eye.Z = Math.Clamp(eye.Z, _world.PlayableMinZ - pad, _world.PlayableMaxZ + pad);
        }
        var minEyeY = FootPosition.Y + 0.34f;
        if (eye.Y < minEyeY) eye.Y = minEyeY;

        var aimDir = Vector3.Normalize(focus + fwd * 2.5f - eye);
        var simYaw = MathF.Atan2(aimDir.X, aimDir.Z);
        var simPitch = MathF.Asin(Math.Clamp(aimDir.Y, -0.95f, 0.95f));
        var fov = Math.Clamp(fovOverrideDeg ?? _package.TpvFovDeg, 45f, 105f);
        return new SimRenderCameraPose(eye.X, eye.Y, eye.Z, simYaw, simPitch, fov);
    }

    /// <summary>
    /// Computes free 360-degree spectator third-person orbit camera around the robot's body center.
    /// </summary>
    public SimRenderCameraPose ComputeSpectatorOrbitTpvPose(
        float orbitYawRad,
        float orbitPitchRad,
        float distanceM,
        float? fovOverrideDeg = null)
    {
        var dist = Math.Clamp(distanceM, 1.0f, 8.5f);
        var pitch = Math.Clamp(orbitPitchRad, -1.25f, 0.45f);
        var cp = MathF.Cos(pitch);
        var sp = MathF.Sin(pitch);
        var fwd = new Vector3(MathF.Cos(orbitYawRad) * cp, sp, -MathF.Sin(orbitYawRad) * cp);
        var focus = FootPosition + new Vector3(0f, MathF.Max(0.48f, _package.TpvLookAheadHeightM), 0f);
        var eye = focus - fwd * dist;

        if (!_world.IsInfinite)
        {
            var pad = 0.25f;
            eye.X = Math.Clamp(eye.X, _world.PlayableMinX - pad, _world.PlayableMaxX + pad);
            eye.Z = Math.Clamp(eye.Z, _world.PlayableMinZ - pad, _world.PlayableMaxZ + pad);
        }
        var minEyeY = FootPosition.Y + 0.22f;
        if (eye.Y < minEyeY) eye.Y = minEyeY;

        var aimDir = Vector3.Normalize(focus - eye);
        var simYaw = MathF.Atan2(aimDir.X, aimDir.Z);
        var simPitch = MathF.Asin(Math.Clamp(aimDir.Y, -0.98f, 0.98f));
        var fov = Math.Clamp(fovOverrideDeg ?? _package.TpvFovDeg, 45f, 105f);
        return new SimRenderCameraPose(eye.X, eye.Y, eye.Z, simYaw, simPitch, fov);
    }

    public RobotRenderPoseSnapshot ToRenderPose(
        string id,
        RobotSlotId slot,
        int team,
        bool hidePitchInFpv = false,
        bool lightsOn = true,
        int unitNumber = 3,
        float hp = 200f,
        float maxHp = 200f,
        bool showHealthBar = false,
        RobotLedState ledState = RobotLedState.Normal,
        float respawnProgress = 0) => new(
        Id: id,
        Slot: slot,
        Team: team,
        Visible: true,
        HidePitchInFpv: hidePitchInFpv,
        ChassisPos: ChassisBaseLinkPos,
        ChassisYawRad: ChassisYawRad,
        ChassisPitchRad: ChassisPitchRad,
        ChassisRollRad: ChassisRollRad,
        LightsOn: lightsOn,
        UnitNumber: unitNumber,
        Hp: hp,
        MaxHp: maxHp,
        ShowHealthBar: showHealthBar,
        ProfileId: _package.ProfileId,
        JointPositions: _world.GetSyncJoints(_slot),
        LinkMatrices: _world.GetLinkMatrices(_slot),
        LedState: ledState,
        RespawnProgress: respawnProgress);

    public IdealRobotTelemetry GetTelemetry() => new(
        FootPosition: FootPosition,
        Velocity: Velocity,
        HorizontalSpeed: Hypot(Velocity.X, Velocity.Z),
        IsGrounded: IsGrounded,
        HitWallLastStep: HitWallLastStep,
        ChassisYawDeg: ChassisYawRad * (180f / MathF.PI),
        GimbalWorldYawDeg: GimbalWorldYawRad * (180f / MathF.PI),
        GimbalRelYawDeg: GimbalRelYawRad * (180f / MathF.PI),
        GimbalPitchDeg: GimbalPitchRad * (180f / MathF.PI),
        IsSpinning: IsSpinning,
        SpinDirection: SpinDirection,
        PowerControl: _powerControl,
        ChassisPitchDeg: ChassisPitchRad * (180f / MathF.PI),
        ChassisRollDeg: ChassisRollRad * (180f / MathF.PI),
        LeftHipDeg: LeftHipRad * (180f / MathF.PI),
        LeftKneeDeg: LeftKneeRad * (180f / MathF.PI),
        RightHipDeg: RightHipRad * (180f / MathF.PI),
        RightKneeDeg: RightKneeRad * (180f / MathF.PI));

    public static IReadOnlyList<(RobotSlotId Slot, string Id, int Team, Vector3 PosXZ, float YawRad)> GetDefaultSpawns(ArenaMapId mapId) => mapId switch
    {
        ArenaMapId.Arena3v3 =>
        [
            (RobotSlotId.Red1Heavy, "r1", 0, new Vector3(5.15f, 0f, 2.65f), MathF.PI),
            (RobotSlotId.Red3Infantry, "r3", 0, new Vector3(4.25f, 0f, 2.30f), MathF.PI),
            (RobotSlotId.Red7Sentry, "r7", 0, new Vector3(4.80f, 0f, 1.40f), MathF.PI),
            (RobotSlotId.Blue1Heavy, "b1", 1, new Vector3(-5.15f, 0f, -2.65f), 0f),
            (RobotSlotId.Blue3Infantry, "b3", 1, new Vector3(-4.25f, 0f, -2.30f), 0f),
            (RobotSlotId.Blue7Sentry, "b7", 1, new Vector3(-4.80f, 0f, -1.40f), 0f)
        ],
        ArenaMapId.Arena1v1 =>
        [
            (RobotSlotId.Red3Infantry, "r3", 0, new Vector3(1.55f, 0f, 1.55f), MathF.PI),
            (RobotSlotId.Blue3Infantry, "b3", 1, new Vector3(-1.55f, 0f, -1.55f), 0f)
        ],
        ArenaMapId.LabFlat =>
        [
            (RobotSlotId.Red3Infantry, "r3", 0, new Vector3(2.00f, 0f, 0.00f), MathF.PI),
            (RobotSlotId.Blue3Infantry, "b3", 1, new Vector3(-2.00f, 0f, 0.00f), 0f),
            (RobotSlotId.Red1Heavy, "r1", 0, new Vector3(2.00f, 0f, -1.40f), MathF.PI),
            (RobotSlotId.Blue1Heavy, "b1", 1, new Vector3(-2.00f, 0f, 1.40f), 0f),
            (RobotSlotId.Red4Infantry, "r4", 0, new Vector3(2.00f, 0f, 1.40f), MathF.PI),
            (RobotSlotId.Blue4Infantry, "b4", 1, new Vector3(-2.00f, 0f, -1.40f), 0f),
            (RobotSlotId.Red7Sentry, "r7", 0, new Vector3(3.20f, 0f, 0.00f), MathF.PI),
            (RobotSlotId.Blue7Sentry, "b7", 1, new Vector3(-3.20f, 0f, 0.00f), 0f)
        ],
        // Red faces -X. In glTF (+Z = official -Y), +Z is the left side.
        _ =>
        [
            (RobotSlotId.Red1Heavy, "r1", 0, new Vector3(10.34f, 0f, 0.52f), MathF.PI),
            (RobotSlotId.Red3Infantry, "r3", 0, new Vector3(10.34f, 0f, -0.52f), MathF.PI),
            (RobotSlotId.Red4Infantry, "r4", 0, new Vector3(11.92f, 0f, 1.31f), MathF.PI),
            (RobotSlotId.Red7Sentry, "r7", 0, new Vector3(11.92f, 0f, -1.31f), MathF.PI),
            (RobotSlotId.Red6Aerial, "r6", 0, new Vector3(12.68f, 0f, 0.76f), MathF.PI),
            (RobotSlotId.Blue1Heavy, "b1", 1, new Vector3(-10.34f, 0f, -0.52f), 0f),
            (RobotSlotId.Blue3Infantry, "b3", 1, new Vector3(-10.34f, 0f, 0.52f), 0f),
            (RobotSlotId.Blue4Infantry, "b4", 1, new Vector3(-11.92f, 0f, -1.31f), 0f),
            (RobotSlotId.Blue7Sentry, "b7", 1, new Vector3(-11.92f, 0f, 1.31f), 0f),
            (RobotSlotId.Blue6Aerial, "b6", 1, new Vector3(-12.68f, 0f, -0.76f), 0f)
        ]
    };

    public static (string Id, int Team, Vector3 PosXZ, float YawRad) GetOfficialSpawn(ArenaMapId mapId, RobotSlotId slot, int? teamOrder = null)
    {
        var spawns = GetDefaultSpawns(mapId);
        for (var i = 0; i < spawns.Count; i++)
        {
            if (spawns[i].Slot == slot)
            {
                var unit = spawns[i];
                var pose = teamOrder.HasValue
                    ? spawns.Where(s => s.Team == unit.Team).ElementAt(teamOrder.Value)
                    : unit;
                return (unit.Id, unit.Team, pose.PosXZ, pose.YawRad);
            }
        }

        var isBlue = (int)slot >= 100;
        var team = isBlue ? 1 : 0;
        var num = (int)slot % 100;
        var id = $"{(isBlue ? "b" : "r")}{num}";
        var sign = isBlue ? -1f : 1f;
        var yaw = isBlue ? 0f : MathF.PI;
        var offsetZ = ((num % 5) - 2) * 0.85f * sign;
        return mapId switch
        {
            ArenaMapId.Arena3v3 => (id, team, new Vector3(sign * 4.50f, 0f, sign * 2.00f + offsetZ * 0.4f), yaw),
            ArenaMapId.Arena1v1 => (id, team, new Vector3(sign * 1.55f, 0f, sign * 1.55f), yaw),
            ArenaMapId.LabFlat => (id, team, new Vector3(sign * 2.40f, 0f, offsetZ), yaw),
            _ => (id, team, spawns.Where(s => s.Team == team).ElementAt(teamOrder ?? num % 5).PosXZ, yaw)
        };
    }

    public static float WrapAngleRad(float rad)
    {
        const float twoPi = MathF.PI * 2f;
        var r = (rad + MathF.PI) % twoPi;
        if (r < 0f) r += twoPi;
        return r - MathF.PI;
    }

    private static float Hypot(float x, float y) => MathF.Sqrt(x * x + y * y);
}
