using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Physics;

public readonly record struct BodyMotion(Vector3 Velocity, Vector3 AngularVelocity, Quaternion Orientation);
public readonly record struct SensorPose(Vector3 Position, Quaternion Orientation, long TimestampNs);

public sealed unsafe partial class MujocoArenaPhysicsWorld
{
    public float[] GetSyncJoints(RobotSlotId slot)
    {
        lock (_sync)
        {
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var b)) return [];
            var values = new float[b.SyncQpos.Length];
            var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
            for (int i = 0; i < values.Length; i++) values[i] = (float)qpos[b.SyncQpos[i]];
            return values;
        }
    }

    internal IReadOnlyDictionary<string, float[]>? GetLinkMatrices(RobotSlotId slot)
    {
        lock (_sync)
        {
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var binding)) return null;
            var positions = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXpos);
            var rotations = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXmat);
            var matrices = new Dictionary<string, float[]>(binding.RenderBodies.Count, StringComparer.Ordinal);
            foreach (var (name, body) in binding.RenderBodies)
            {
                var p = positions + body * 3;
                var r = rotations + body * 9;
                // Convert both the body basis and the world basis from MuJoCo to glTF: C R C^-1, C p.
                matrices[name] =
                [
                    (float)r[0], (float)r[2], -(float)r[1], (float)p[0],
                    (float)r[6], (float)r[8], -(float)r[7], (float)p[2],
                    -(float)r[3], -(float)r[5], (float)r[4], -(float)p[1]
                ];
            }
            return matrices;
        }
    }

    public EnergySnapshot GetEnergy(RobotSlotId slot)
    {
        lock (_sync) return _activeBySlot.TryGetValue(slot, out var b) ? b.Energy.State : default;
    }

    public void ConfigureHardware(RobotSlotId slot, bool active, double friction = AppSettings.DefaultWheelFriction,
        CancellationToken ownership = default)
    {
        lock (_sync)
        {
            if (active) ownership.ThrowIfCancellationRequested();
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var b)) return;
            if (!active && ownership.CanBeCanceled && b.HardwareOwner != ownership) return;
            if (active) b.HardwareOwner = ownership;
            SetHardwareMode(b, active, friction);
        }
    }

    private void SetHardwareMode(RobotSlotBinding b, bool active, double friction)
    {
        if (!active)
        {
            b.HardwareOwner = default;
            b.ExternalJointTorquesNm = null;
        }
        var coefficients = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelGeomFriction);
        // Direct drive applies tire forces once at the chassis. Keep normal contacts on
        // the real suspension and rollers, without a second set of tangential forces.
        // With external torques MuJoCo owns both components of the contact instead.
        var contactFriction = active ? AppSettings.NormalizeWheelFriction(friction) : .001;
        foreach (var tread in b.Treads) coefficients[tread * 3] = contactFriction;
        var armature = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelDofArmature);
        // Direct drive holds the fold joints at prescribed angles. Reflect the
        // load of the chassis into those hinges so a lintel impulse arrests the
        // vehicle instead of spinning a free hinge that is reset next substep.
        // Board control uses the actual rotor inertia and motor torques.
        for (int i = 0; i < b.FoldDofs.Length; i++)
            armature[b.FoldDofs[i]] = active ? b.FoldArmatures[i] : b.YawInertiaKgM2;
        var damping = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelDofDamping);
        var limited = MujocoNative.ReadBytePtr(_model, MujocoNative.OffModelActuatorCtrlLimited);
        foreach (var joint in b.LegJoints)
        {
            // The direct suspension uses a heavier virtual damper. The board
            // sees the inertia and damping specified by the physical linkage.
            var direct = joint.IsWheel ? (Armature: .005, Damping: .015) : (Armature: .02, Damping: 1.2);
            armature[joint.Dof] = active ? joint.Armature : direct.Armature;
            damping[joint.Dof] = active ? joint.Damping : direct.Damping;
            // Both DM8009 shafts were already limited before Jᵀ. Clipping the
            // mapped knee torque again changes the five-bar force direction.
            limited[joint.Actuator] = active && !joint.IsWheel ? (byte)0 : joint.CtrlLimited;
        }
        foreach (var spring in b.Springs)
        {
            MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelTendonStiffness)[spring.Id] = active ? spring.Stiffness : 0;
            MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelTendonDamping)[spring.Id] = active ? spring.Damping : 0;
        }
    }

    public void ReadJointState(RobotSlotId slot, Span<double> angles, Span<double> speeds)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var b = _activeBySlot[slot];
            var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
            var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
            for (int i = 0; i < b.SyncQpos.Length; i++)
            {
                angles[i] = qpos[b.SyncQpos[i]];
                speeds[i] = qvel[b.SyncDof[i]];
            }
        }
    }

    public (Vector3 Position, Vector3 Forward) ReadMuzzle(RobotSlotId slot)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var mount = _activeBySlot[slot].Package.Muzzle;
            var orientation = ReadLinkMotion(slot, mount.Link).Orientation;
            int body = BodyId(_activeBySlot[slot], mount.Link);
            var p = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXpos) + body * 3;
            var origin = new Vector3((float)p[0], (float)p[1], (float)p[2]);
            var offset = Vector3.Transform(mount.LocalPositionMj, orientation);
            var forward = offset.LengthSquared() > 1e-8f ? Vector3.Normalize(offset) : Vector3.Transform(Vector3.UnitX, orientation);
            return (origin + offset, forward);
        }
    }

    private int BodyId(RobotSlotBinding b, string link)
    {
        if (b.RenderBodies.TryGetValue(link, out var id)) return id;
        id = MujocoNative.mj_name2id(_model, MujocoNative.ObjBody, $"r{b.PoolIndex}_{link}");
        if (!b.OwnedBodyIds.Contains(id)) throw new InvalidDataException($"Unknown sensor mount {link}.");
        return id;
    }

    public bool TryGetSensorPose(RobotSlotId slot, RobotMount mount, out SensorPose pose)
    {
        lock (_sync)
        {
            pose = default;
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var b)) return false;
            var timeNs = (long)Math.Round(MujocoNative.ReadDouble(_data, MujocoNative.OffDataTime) * 1e9);
            pose = SensorPoseAt(BodyId(b, mount.Link), mount, timeNs);
            return true;
        }
    }

    private SensorPose SensorPoseAt(int body, RobotMount mount, long timeNs)
    {
        var p = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXpos) + 3 * body;
        var q = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXquat) + 4 * body;
        var link = new Quaternion((float)q[1], (float)q[2], (float)q[3], (float)q[0]);
        var origin = new Vector3((float)p[0], (float)p[1], (float)p[2]);
        var angles = mount.LocalRpyDeg * (MathF.PI / 180);
        var orientation = link * Quaternion.CreateFromAxisAngle(Vector3.UnitZ, angles.Z)
            * Quaternion.CreateFromAxisAngle(Vector3.UnitY, angles.Y)
            * Quaternion.CreateFromAxisAngle(Vector3.UnitX, angles.X);
        return new(origin + Vector3.Transform(mount.LocalPositionMj, link), orientation, timeNs);
    }

    public BodyMotion ReadLinkMotion(RobotSlotId slot, string link)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            int id = BodyId(_activeBySlot[slot], link);
            double* v = stackalloc double[6];
            // mjOBJ_XBODY reads the link origin, not the offset inertial centre.
            MujocoNative.mj_objectVelocity(_model, _data, MujocoNative.ObjXBody, id, v, 0);
            double* q = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXquat) + 4 * id;
            return new(new((float)v[3], (float)v[4], (float)v[5]), new((float)v[0], (float)v[1], (float)v[2]),
                new((float)q[1], (float)q[2], (float)q[3], (float)q[0]));
        }
    }

    public bool TryGetJointWorldPose(RobotSlotId slot, string jointName, out Vector3 anchorMj, out Vector3 axisMj, out Vector3 bodyPosMj, out string drivenLinkName)
    {
        lock (_sync)
        {
            anchorMj = axisMj = bodyPosMj = default;
            drivenLinkName = string.Empty;
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var b) || string.IsNullOrWhiteSpace(jointName))
                return false;
            var prefix = $"r{b.PoolIndex}_";
            int jid = MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, prefix + jointName);
            if (jid < 0) return false;
            var jntBodyIds = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntBodyId);
            int bodyId = jntBodyIds[jid];
            if (!b.OwnedBodyIds.Contains(bodyId)) return false;

            var xanchor = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXanchor) + 3 * jid;
            var xaxis = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXaxis) + 3 * jid;
            var xpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXpos) + 3 * bodyId;
            anchorMj = new((float)xanchor[0], (float)xanchor[1], (float)xanchor[2]);
            axisMj = new((float)xaxis[0], (float)xaxis[1], (float)xaxis[2]);
            bodyPosMj = new((float)xpos[0], (float)xpos[1], (float)xpos[2]);
            foreach (var (linkName, id) in b.RenderBodies)
            {
                if (id == bodyId) { drivenLinkName = linkName; break; }
            }
            if (string.IsNullOrEmpty(drivenLinkName)) drivenLinkName = jointName;
            return true;
        }
    }

    public bool TryGetLinkWorldPose(RobotSlotId slot, string link, out Vector3 posMj, out Quaternion orientationMj)
    {
        lock (_sync)
        {
            posMj = default;
            orientationMj = Quaternion.Identity;
            if (_disposed || !_activeBySlot.TryGetValue(slot, out var b) || string.IsNullOrWhiteSpace(link))
                return false;
            try
            {
                int id = BodyId(b, link);
                var p = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXpos) + 3 * id;
                var q = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXquat) + 4 * id;
                posMj = new((float)p[0], (float)p[1], (float)p[2]);
                orientationMj = new((float)q[1], (float)q[2], (float)q[3], (float)q[0]);
                return true;
            }
            catch (InvalidDataException)
            {
                return false;
            }
        }
    }
}
