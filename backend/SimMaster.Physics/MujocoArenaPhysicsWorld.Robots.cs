using System.Diagnostics;
using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Physics;

public sealed unsafe partial class MujocoArenaPhysicsWorld
{
    private void ParkAllSlotsUnlocked()
    {
        for (var i = 0; i < _pool.Length; i++)
            ParkBindingUnlocked(_pool[i]);
    }

    private void SetBindingCollisionEnabledUnlocked(RobotSlotBinding b, bool enabled)
    {
        var contype = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomContype);
        var conaff = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomConaffinity);
        var geomBody = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomBodyId);
        var group = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomGroup);
        foreach (var gid in b.OwnedGeomIds)
        {
            var body = geomBody[gid];
            // Bit zero belongs to the arena. Each slot accepts every other slot,
            // including combinations of single-body wheels and independent rollers.
            var own = 1 << (b.PoolIndex + 1);
            const int all = (1 << (MujocoModelBuilder.MaxRobotSlots + 1)) - 1;
            contype[gid] = enabled ? own : 0;
            conaff[gid] = !enabled ? 0 : b.Package.Kinematics.SelfCollision ? all : all ^ own;
            group[gid] = !enabled || body == b.BaseBodyId ? 2 : 3;
        }
    }

    private void ParkBindingUnlocked(RobotSlotBinding b)
    {
        MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelTreeSleepPolicy)[b.TreeId] = MujocoNative.SleepAllowed;
        var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
        var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
        var ctrl = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataCtrl);
        var xfrc = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXfrcApplied);

        SetBindingCollisionEnabledUnlocked(b, false);
        var parkZ = 40.0 + b.PoolIndex * 3.0;
        qpos[b.RootQposAdr + 0] = 0.0;
        qpos[b.RootQposAdr + 1] = 0.0;
        qpos[b.RootQposAdr + 2] = parkZ;
        qpos[b.RootQposAdr + 3] = 1.0;
        qpos[b.RootQposAdr + 4] = 0.0;
        qpos[b.RootQposAdr + 5] = 0.0;
        qpos[b.RootQposAdr + 6] = 0.0;

        ResetJoints(b, qpos, qvel, 0);
        SetHardwareMode(b, false, 0);
        b.Energy = new();
        ZeroRobotControlsUnlocked(b, ctrl, xfrc);
        b.HasSafeSnapshot = false;
    }

    private void ResetJoints(RobotSlotBinding b, double* qpos, double* qvel, float pitch)
    {
        new Span<double>(qpos + b.RootQposAdr + 7, b.SafeQpos.Length - 7).Clear();
        new Span<double>(qvel + b.RootDofAdr, b.SafeQpos.Length - 1).Clear();
        b.LegLength = b.Package.Kinematics.LowLengthM;
        b.LegDriveRateMps = 0;
        b.WantFold = false;
        if (b.FoldGeometry is { } geometry)
        {
            b.Fold = new(geometry.YawStandingRad, geometry.PitchStandingRad, false);
            qpos[b.SmallYawQpos] = b.Fold.YawRad;
            qpos[b.FoldPitchQpos] = b.Fold.PitchRad;
            qpos[b.FollowerQpos] = -b.Fold.PitchRad;
        }
        qpos[b.GimbalPitchQposAdr] = -Math.Clamp(pitch, b.Package.GimbalPitchMinRad, b.Package.GimbalPitchMaxRad) - b.Fold.PitchRad;
    }

    private static void ZeroRobotControlsUnlocked(RobotSlotBinding b, double* ctrl, double* xfrc)
    {
        foreach (int actuator in b.Actuators)
            if (actuator >= 0) ctrl[actuator] = 0;
        var baseOff = b.BaseBodyId * 6;
        for (var k = 0; k < 6; k++) xfrc[baseOff + k] = 0.0;
    }

    public void ClearAllRobots()
    {
        lock (_sync)
        {
            if (_disposed) return;
            foreach (var b in _pool)
            {
                b.AssignedSlot = null;
                ParkBindingUnlocked(b);
            }
            _activeBySlot.Clear();
            MujocoNative.mj_forward(_model, _data);
        }
    }

    public bool EnsureRobotAllocated(RobotSlotId slot, Vector3 spawnPosGltf, float yawRad, float pitchRad = 0f)
    {
        lock (_sync)
        {
            if (_disposed) return false;
            if (_activeBySlot.ContainsKey(slot)) return true;

            var index = Array.IndexOf(Slots, slot);
            if (index < 0) return false;
            var free = _pool[index];
            free.AssignedSlot = slot;
            // Actuator commands alone don't wake a sleeping tree. Keep each live
            // robot awake, including an upright chassis waiting for its first CAN frame.
            MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelTreeSleepPolicy)[free.TreeId] = MujocoNative.SleepNever;
            _activeBySlot[slot] = free;
            ResetBindingPoseUnlocked(free, spawnPosGltf, yawRad, pitchRad);
            return true;
        }
    }

    public void ReleaseRobot(RobotSlotId slot)
    {
        lock (_sync)
        {
            if (_disposed) return;
            if (_activeBySlot.Remove(slot, out var b))
            {
                b.AssignedSlot = null;
                ParkBindingUnlocked(b);
                MujocoNative.mj_forward(_model, _data);
            }
        }
    }

    public void ResetRobotPose(RobotSlotId slot, Vector3 posGltf, float yawRad, float pitchRad = 0f)
    {
        lock (_sync)
        {
            if (_disposed) return;
            if (!_activeBySlot.TryGetValue(slot, out var b))
            {
                if (!EnsureRobotAllocated(slot, posGltf, yawRad, pitchRad)) return;
                b = _activeBySlot[slot];
                return;
            }
            ResetBindingPoseUnlocked(b, posGltf, yawRad, pitchRad);
        }
    }

    // A different seat changed its package. Carry every joint and its velocity
    // across the model rebuild, including passive rollers omitted from network frames.
    internal void TransferRobotTo(MujocoArenaPhysicsWorld target, RobotSlotId slot)
    {
        lock (_sync)
        lock (target._sync)
        {
            var from = _activeBySlot[slot];
            var to = target._activeBySlot[slot];
            var count = from.SafeQpos.Length;
            if (count != to.SafeQpos.Length || from.Package.ProfileId != to.Package.ProfileId)
                throw new InvalidOperationException("Cannot transfer different joint layouts.");
            var qpos = MujocoNative.ReadDoublePtr(target._data, MujocoNative.OffDataQpos) + to.RootQposAdr;
            var qvel = MujocoNative.ReadDoublePtr(target._data, MujocoNative.OffDataQvel) + to.RootDofAdr;
            new ReadOnlySpan<double>(MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos) + from.RootQposAdr, count)
                .CopyTo(new Span<double>(qpos, count));
            new ReadOnlySpan<double>(MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel) + from.RootDofAdr, count - 1)
                .CopyTo(new Span<double>(qvel, count - 1));
            to.Energy = from.Energy;
            to.GimbalWorldYawRad = from.GimbalWorldYawRad;
            to.GimbalPitchRad = from.GimbalPitchRad;
            to.Fold = from.Fold;
            to.WantFold = from.WantFold;
            to.LegLength = from.LegLength;
            to.LegDriveRateMps = from.LegDriveRateMps;
            to.IsSpinning = from.IsSpinning;
            to.SpinDirection = from.SpinDirection;
            to.IsGrounded = from.IsGrounded;
            to.CoyoteTimer = from.CoyoteTimer;
            to.GroundContactGraceTimer = from.GroundContactGraceTimer;
            to.JumpBufferTimer = from.JumpBufferTimer;
            to.JumpLockoutTimer = from.JumpLockoutTimer;
            to.DirectMoveSpeedOverrideMps = from.DirectMoveSpeedOverrideMps;
            to.DirectSpinRateOverrideRadS = from.DirectSpinRateOverrideRadS;
            target.SetBindingCollisionEnabledUnlocked(to, true);
            MujocoNative.mj_forward(target._model, target._data);
            target.SyncBindingOutputsFromDataUnlocked(to);
            target.CaptureSafeSnapshotUnlocked(to);
        }
    }

    internal void RestoreVehiclePose(RobotSlotId slot, MujocoRobotState pose)
    {
        lock (_sync)
        {
            var binding = _activeBySlot[slot];
            ResetBindingPoseUnlocked(binding, pose.FootPosition, pose.ChassisYawRad, pose.GimbalPitchRad, pose.GimbalWorldYawRad);
            var root = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos) + binding.RootQposAdr;
            var orientation = MujocoProjectileCollisionWorld.ChassisOrientation(pose);
            root[0] = pose.FootPosition.X;
            root[1] = -pose.FootPosition.Z;
            root[3] = orientation.W;
            root[4] = orientation.X;
            root[5] = orientation.Y;
            root[6] = orientation.Z;
            // Wheel radii, suspension and contact heights can differ between packages.
            MujocoNative.mj_forward(_model, _data);
            SyncBindingOutputsFromDataUnlocked(binding);
            root[2] += pose.FootPosition.Y - binding.FootPositionGltf.Y;
            MujocoNative.mj_forward(_model, _data);
            SyncBindingOutputsFromDataUnlocked(binding);
            CaptureSafeSnapshotUnlocked(binding);
        }
    }

    public void ReturnLocalRobotToSpawn(RobotSlotId slot, int teamOrder)
    {
        var spawn = IdealRobotController.GetOfficialSpawn(MapId, slot, teamOrder);
        ResetRobotPose(slot, spawn.PosXZ, spawn.YawRad);
    }

    public void UprightRobotInPlace(RobotSlotId slot)
    {
        lock (_sync)
        {
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var b)) return;
            ResetBindingPoseUnlocked(b, b.FootPositionGltf, b.ChassisYawRad, b.GimbalPitchRad, b.GimbalWorldYawRad);
        }
    }

    private bool NeedsFoldClearance(RobotSlotBinding b) => b.FoldGeometry != null && (b.Fold.Folded || b.WantFold) &&
        ArenaTunnel.NeedsLowProfile(MapId, b.ChassisBasePosGltf.X, -b.ChassisBasePosGltf.Z, b.ChassisBasePosGltf.Y);

    public float SetRobotGimbalAim(RobotSlotId slot, float gimbalWorldYawRad, float gimbalPitchRad)
    {
        lock (_sync)
        {
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var b)) return gimbalPitchRad;
            b.GimbalWorldYawRad = WrapAngleRad(gimbalWorldYawRad);
            // Auto-aim and mouse events can update the camera between two solver steps.
            b.GimbalPitchRad = b.ExternalJointTorquesNm is null && NeedsFoldClearance(b) ? 0 :
                Math.Clamp(gimbalPitchRad, b.Package.GimbalPitchMinRad, b.Package.GimbalPitchMaxRad);
            return b.GimbalPitchRad;
        }
    }

    private RobotParameters? _globalDrive;

    public void SetRobotPowerControl(RobotSlotId slot, PowerControlProfile power)
    {
        lock (_sync)
        {
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var b)) return;
            b.PowerControl = power;
        }
    }

    public void SetGlobalDirectDrive(RobotParameters parameters)
    {
        lock (_sync) _globalDrive = parameters.Normalize();
    }

    public void SetRobotDirectDriveSpeeds(RobotSlotId slot, float? moveSpeedMps, float? spinRateRadS)
    {
        lock (_sync)
        {
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var b)) return;
            b.DirectMoveSpeedOverrideMps = moveSpeedMps.HasValue ? AppSettings.NormalizeDirectControlMoveSpeedMps(moveSpeedMps.Value) : null;
            b.DirectSpinRateOverrideRadS = spinRateRadS.HasValue ? AppSettings.NormalizeDirectControlSpinRateRadS(spinRateRadS.Value) : null;
        }
    }

    /// <summary>
    /// Joint torques in the order of the package syncJoints list, in N·m.
    /// Pass empty span to return to built-in direct-drive + passive suspension control.
    /// </summary>
    public void ApplyExternalJointTorques(RobotSlotId slot, ReadOnlySpan<double> jointTorquesNm)
    {
        lock (_sync)
        {
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var b)) return;
            if (jointTorquesNm.IsEmpty)
            {
                b.ExternalJointTorquesNm = null;
                return;
            }
            b.ExternalJointTorquesNm ??= new double[b.Actuators.Length];
            Array.Clear(b.ExternalJointTorquesNm);
            var n = Math.Min(b.Actuators.Length, jointTorquesNm.Length);
            for (var i = 0; i < n; i++)
                b.ExternalJointTorquesNm[i] = double.IsFinite(jointTorquesNm[i]) ? jointTorquesNm[i] : 0.0;
        }
    }

    private void ResetBindingPoseUnlocked(RobotSlotBinding b, Vector3 posGltf, float yawRad, float pitchRad,
        float? gimbalWorldYawRad = null)
    {
        var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
        var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
        var ctrl = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataCtrl);
        var xfrc = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXfrcApplied);

        SetBindingCollisionEnabledUnlocked(b, true);

        var clampedX = IsInfinite ? posGltf.X : Math.Clamp(posGltf.X, PlayableMinX + 0.30f, PlayableMaxX - 0.30f);
        var clampedZ = IsInfinite ? posGltf.Z : Math.Clamp(posGltf.Z, PlayableMinZ + 0.30f, PlayableMaxZ - 0.30f);
        var groundY = QueryGroundHeightUnlocked(clampedX, clampedZ, Math.Max(posGltf.Y + 0.75f, 0.90f), out var hit);
        var footY = hit ? groundY : DefaultFloorY;

        var yaw = WrapAngleRad(yawRad);
        var halfYaw = 0.5 * yaw;
        var baseHeight = b.Package.StandingBaseHeightM;

        qpos[b.RootQposAdr + 0] = clampedX;
        qpos[b.RootQposAdr + 1] = -clampedZ; // Y_mj = -Z_gltf
        qpos[b.RootQposAdr + 2] = footY + baseHeight + 0.002;
        qpos[b.RootQposAdr + 3] = Math.Cos(halfYaw);
        qpos[b.RootQposAdr + 4] = 0.0;
        qpos[b.RootQposAdr + 5] = 0.0;
        qpos[b.RootQposAdr + 6] = Math.Sin(halfYaw);

        ResetJoints(b, qpos, qvel, pitchRad);
        // Righting retains the independent sight heading. A respawn aligns it with the chassis.
        qpos[b.GimbalYawQposAdr] = WrapAngleRad((gimbalWorldYawRad ?? yaw) - yaw);
        ZeroRobotControlsUnlocked(b, ctrl, xfrc);

        b.ChassisYawRad = yaw;
        b.ChassisPitchRad = 0f;
        b.ChassisRollRad = 0f;
        b.ChassisYawRateRadS = 0f;
        b.GimbalWorldYawRad = gimbalWorldYawRad ?? yaw;
        b.GimbalPitchRad = Math.Clamp(pitchRad, b.Package.GimbalPitchMinRad, b.Package.GimbalPitchMaxRad);
        b.IsGrounded = true;
        b.HitWallLastStep = false;
        b.WallGraceSeconds = 0;
        b.IsSpinning = false;
        b.SpinDirection = 0;
        b.CoyoteTimer = 0.08f;
        b.GroundContactGraceTimer = 0.04f;
        b.JumpBufferTimer = 0f;
        b.JumpLockoutTimer = 0f;

        // Layer 3 anti-clipping: scan overlap on spawn/respawn/upright and smoothly separate BEFORE stepping!
        ResolveOverlapsSmoothlyUnlocked(b);
        MujocoNative.mj_forward(_model, _data);
        SyncBindingOutputsFromDataUnlocked(b);
        CaptureSafeSnapshotUnlocked(b);
    }

    public void ApplyRemotePose(RobotSlotId slot, Vector3 position, Quaternion q, Vector3 velocity, float spin, float[] joints)
    {
        lock (_sync)
        {
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var b)) return;
            var root = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
            var pos = root + b.RootQposAdr;
            var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
            var vel = qvel + b.RootDofAdr;
            pos[0] = position.X;
            pos[1] = position.Y;
            pos[2] = position.Z;
            pos[3] = q.W;
            pos[4] = q.X;
            pos[5] = q.Y;
            pos[6] = q.Z;
            vel[0] = velocity.X;
            vel[1] = velocity.Y;
            vel[2] = velocity.Z;
            vel[5] = spin;
            if (joints.Length == b.SyncQpos.Length + 2)
            {
                b.GimbalWorldYawRad = joints[0];
                b.GimbalPitchRad = joints[1];
                for (int i = 0; i < b.SyncQpos.Length; i++) root[b.SyncQpos[i]] = joints[i + 2];
                if (b.FoldGeometry is { } geometry)
                {
                    b.WantFold = root[b.FoldPitchQpos] < (geometry.PitchStandingRad + geometry.PitchFoldRad) / 2;
                    b.Fold = new((float)root[b.SmallYawQpos], (float)root[b.FoldPitchQpos], b.WantFold);
                    root[b.FollowerQpos] = -b.Fold.PitchRad;
                }
            }
            MujocoNative.mj_forward(_model, _data);
            SyncBindingOutputsFromDataUnlocked(b);
        }
    }

    public bool TryGetRobotState(RobotSlotId slot, out MujocoRobotState state)
    {
        lock (_sync)
        {
            if (!_disposed && _activeBySlot.TryGetValue(slot, out var b))
            {
                state = new MujocoRobotState(
                    FootPosition: b.FootPositionGltf,
                    ChassisBaseLinkPos: b.ChassisBasePosGltf,
                    Velocity: b.VelocityGltf,
                    ChassisYawRad: b.ChassisYawRad,
                    ChassisPitchRad: b.ChassisPitchRad,
                    ChassisRollRad: b.ChassisRollRad,
                    ChassisYawRateRadS: b.ChassisYawRateRadS,
                    GimbalWorldYawRad: b.GimbalWorldYawRad,
                    GimbalPitchRad: b.GimbalPitchRad,
                    LeftHipRad: b.LeftHipRad,
                    LeftKneeRad: b.LeftKneeRad,
                    RightHipRad: b.RightHipRad,
                    RightKneeRad: b.RightKneeRad,
                    IsGrounded: b.IsGrounded,
                    HitWallLastStep: b.HitWallLastStep,
                    IsSpinning: b.IsSpinning,
                    SpinDirection: b.SpinDirection,
                    PowerControl: b.PowerControl,
                    LowProfile: b.Fold.Folded) { Pivots = b.Pivots, Package = b.Package };
                return true;
            }
            state = default;
            return false;
        }
    }
}
