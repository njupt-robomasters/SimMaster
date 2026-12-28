using System.Collections.ObjectModel;
using System.Numerics;

namespace SimMaster.Physics;

public sealed unsafe partial class MujocoArenaPhysicsWorld
{
    /// <summary>Capture only the two fields used by the referee's robot_pos frame.</summary>
    public (Vector3 PositionMj, float GimbalWorldYawRad) CaptureRefereePose()
    {
        Vector3 position, forward;
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            position = ReadPositionUnlocked();
            forward = ReadSightAxisUnlocked();
        }
        return (position, MathF.Atan2(forward.Y, forward.X));
    }

    private enum JointData { None, Positions, PositionsAndVelocities }

    public HilRobotPoseSnapshot CapturePoseSnapshot() => CapturePose(JointData.PositionsAndVelocities);

    /// <summary>The HIL pose wire contract contains joint positions, but no joint velocities.</summary>
    public HilRobotPoseSnapshot CapturePublishedPose() => CapturePose(JointData.Positions);

    /// <summary>Scope channels use body motion, gimbal angles and independent motor diagnostics.</summary>
    public HilRobotPoseSnapshot CaptureScopePose() => CapturePose(JointData.None);

    private HilRobotPoseSnapshot CapturePose(JointData jointData)
    {
        int n = jointData == JointData.None ? 0 : _syncJointNames.Length;
        bool includeJointVelocities = jointData == JointData.PositionsAndVelocities;
        int length = includeJointVelocities ? 2 * n : n;
        Span<double> values = length <= 128 ? stackalloc double[length] : new double[length];

        Vector3 position, linear, angular, forward;
        Quaternion orientation;
        double time, lastStepMs;
        double m00, m10, m20, m21, m22;
        bool grounded;
        int trips, contacts;
        // Copy a single coherent sample while native data is valid. Never keep
        // a pointer or allocate dictionaries under the 1 kHz solver lock.
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
            var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
            var xquat = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXquat) + _baseBodyId * 4;
            var xmat = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXmat) + _baseBodyId * 9;
            position = ReadPositionUnlocked();
            forward = ReadSightAxisUnlocked();
            orientation = new((float)xquat[1], (float)xquat[2], (float)xquat[3], (float)xquat[0]);
            linear = new((float)qvel[_rootDofAdr], (float)qvel[_rootDofAdr + 1], (float)qvel[_rootDofAdr + 2]);
            angular = new((float)qvel[_rootDofAdr + 3], (float)qvel[_rootDofAdr + 4], (float)qvel[_rootDofAdr + 5]);
            (m00, m10, m20, m21, m22) = (xmat[0], xmat[3], xmat[6], xmat[7], xmat[8]);
            for (int i = 0; i < n; i++)
            {
                values[i] = qpos[_syncQpos[i]];
                if (includeJointVelocities) values[n + i] = qvel[_syncDof[i]];
            }

            time = MujocoNative.ReadDouble(_data, MujocoNative.OffDataTime);
            contacts = MujocoNative.ReadInt32(_data, MujocoNative.OffDataNCon);
            grounded = _isGrounded;
            trips = _circuitBreakerTrips;
            lastStepMs = _lastStepMs;
        }

        return new HilRobotPoseSnapshot(
            Slot: ActiveSlot,
            RobotId: (int)ActiveSlot,
            ProfileId: Package.ProfileId,
            ArenaId: ArenaId,
            SimTimeSec: time,
            PositionMj: position,
            OrientationMj: orientation,
            LinearVelocityMj: linear,
            AngularVelocityMj: angular,
            ChassisYawRad: (float)Math.Atan2(m10, m00),
            ChassisPitchRad: (float)Math.Asin(Math.Clamp(m20, -1.0, 1.0)),
            ChassisRollRad: (float)Math.Atan2(m21, m22),
            GimbalWorldYawRad: MathF.Atan2(forward.Y, forward.X),
            GimbalPitchRad: MathF.Asin(Math.Clamp(forward.Z, -1f, 1f)),
            Joints: n == 0 ? ReadOnlyDictionary<string, double>.Empty : MapJoints(values[..n]),
            JointVelocities: includeJointVelocities ? MapJoints(values[n..]) : ReadOnlyDictionary<string, double>.Empty,
            IsGrounded: grounded,
            CircuitBreakerTrips: trips,
            LastStepMs: lastStepMs,
            ActiveContactCount: contacts);
    }

    private Dictionary<string, double> MapJoints(ReadOnlySpan<double> values)
    {
        var joints = new Dictionary<string, double>(values.Length, StringComparer.Ordinal);
        for (int i = 0; i < values.Length; i++) joints[_syncJointNames[i]] = values[i];
        return joints;
    }

    private Vector3 ReadPositionUnlocked()
    {
        var p = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXpos) + _baseBodyId * 3;
        return new((float)p[0], (float)p[1], (float)p[2]);
    }

    private Vector3 ReadSightAxisUnlocked()
    {
        var m = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXmat) + _pitchBodyId * 9;
        return new(
            (float)(m[0] * _sightAxis.X + m[1] * _sightAxis.Y + m[2] * _sightAxis.Z),
            (float)(m[3] * _sightAxis.X + m[4] * _sightAxis.Y + m[5] * _sightAxis.Z),
            (float)(m[6] * _sightAxis.X + m[7] * _sightAxis.Y + m[8] * _sightAxis.Z));
    }
}
