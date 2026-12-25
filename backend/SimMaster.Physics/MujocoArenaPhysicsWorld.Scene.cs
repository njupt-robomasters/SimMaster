using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Physics;

public sealed unsafe partial class MujocoArenaPhysicsWorld
{
    // The same channels drive the MJCF joints and the renderer. MuJoCo handles
    // the hierarchy, hinge anchors and axes, including the parallel base links.
    private enum PropChannel { Energy, Base, Crown, Door, Outpost, Turn, Shoulder, Elbow, Wrist, Yaw, Spin, Roll, Lift, Pitch }
    private sealed class PropJoint(int position, int velocity, PropChannel channel, int side, double scale, double offset)
    {
        public readonly int Position = position;
        public readonly int Velocity = velocity;
        public readonly PropChannel Channel = channel;
        public readonly int Side = side;
        public readonly double Scale = scale;
        public readonly double Offset = offset;
        public double Target = offset;
    }

    private readonly List<PropJoint> _propJoints = [];

    private void BindPropJoints()
    {
        if (MapId != ArenaMapId.Arena7v7 || MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, "energy_rotor") < 0)
            return;
        var positions = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntQposAdr);
        var velocities = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntDofAdr);
        var bodies = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntBodyId);
        var limits = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelJntRange);
        void Bind(string name, PropChannel channel, int team = 0)
        {
            var id = MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, name);
            if (id < 0) throw new InvalidDataException($"Missing arena MJCF joint {name}");
            _dynamicPropBodies.Add(bodies[id]);
            var normalized = channel is PropChannel.Base or PropChannel.Door;
            var offset = normalized ? limits[2 * id] : 0;
            var scale = normalized ? limits[2 * id + 1] - offset : 1;
            _propJoints.Add(new(positions[id], velocities[id], channel, team, scale, offset));
        }

        Bind("energy_rotor", PropChannel.Energy);
        for (var side = 0; side < 2; side++)
        {
            var team = side == 0 ? "red" : "blue";
            Bind($"outpost_{team}_rotor", PropChannel.Outpost, side);
            Bind($"station_{team}_door", PropChannel.Door, side);
            Bind($"base_{team}_crown", PropChannel.Crown, side);
            for (var i = 0; i < 3; i++)
            {
                Bind($"base_{team}_petal_{i}", PropChannel.Base, side);
                for (var j = 0; j < 2; j++)
                    Bind($"base_{team}_link_{i}_{j}", PropChannel.Base, side);
            }
            foreach (var channel in Enum.GetValues<PropChannel>().Where(c => c >= PropChannel.Turn))
                Bind($"core_{team}_{channel.ToString().ToLowerInvariant()}", channel, side);
        }
        // A fixed socket on the end of an articulated arm moves with its parent.
        var parents = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelBodyParentId);
        for (var body = 1; body < _nbody; body++)
            if (_dynamicPropBodies.Contains(parents[body])) _dynamicPropBodies.Add(body);
    }

    // A collision must not advance a referee-controlled hinge during the next 400 Hz substep.
    private void RestorePropJoints(double* qpos, double* qvel)
    {
        foreach (var joint in _propJoints)
        {
            qpos[joint.Position] = joint.Target;
            qvel[joint.Velocity] = 0;
        }
    }

    /// <summary>
    /// Reserved native MuJoCo raycast (mj_ray) for projectile ballistics, hit detection, and terrain queries.
    /// Coordinates are in SimMaster glTF Y-up space (automatically converted to/from MuJoCo Z-up).
    /// </summary>
    public PhysicsRaycastHit CastRay(
        Vector3 originGltf,
        Vector3 directionGltf,
        bool arenaAndPropsOnly = false,
        RobotSlotId? excludeSlot = null,
        bool projectileQuery = false)
    {
        lock (_sync)
        {
            if (_disposed) return default;
            return CastRayUnlocked(originGltf, directionGltf, arenaAndPropsOnly, excludeSlot, projectileQuery);
        }
    }

    private PhysicsRaycastHit CastRayUnlocked(
        Vector3 originGltf,
        Vector3 directionGltf,
        bool arenaAndPropsOnly,
        RobotSlotId? excludeSlot, bool projectileQuery = false)
    {
        var len = directionGltf.Length();
        if (len < 1e-6f) return default;
        var dir = directionGltf / len;

        var pnt = stackalloc double[3];
        var vec = stackalloc double[3];
        var nrm = stackalloc double[3];
        var geomGroup = stackalloc byte[6];
        int geomId = -1;

        pnt[0] = originGltf.X;
        pnt[1] = -originGltf.Z;
        pnt[2] = originGltf.Y;

        vec[0] = dir.X;
        vec[1] = -dir.Z;
        vec[2] = dir.Y;

        byte* groupPtr = null;
        if (arenaAndPropsOnly)
        {
            geomGroup[0] = 1; // arena & dynamic props live in group 0; robot collision hulls live in group 3
            geomGroup[1] = 0;
            geomGroup[2] = 0;
            geomGroup[3] = 0;
            geomGroup[4] = 0;
            geomGroup[5] = 1;
            groupPtr = geomGroup;
        }

        if (projectileQuery)
        {
            // Groups 2 and 5 are driving hulls. Group 4 contains the narrower ballistic solids.
            for (int i = 0; i < 5; i++) geomGroup[i] = 1;
            geomGroup[2] = 0;
            geomGroup[5] = 0;
            groupPtr = geomGroup;
        }
        var excludeBody = -1;
        RobotSlotBinding? excludeBinding = null;
        if (excludeSlot.HasValue && _activeBySlot.TryGetValue(excludeSlot.Value, out var exBind))
        {
            excludeBinding = exBind;
            excludeBody = exBind.BaseBodyId;
        }

        var geomBody = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomBodyId);
        double origX = pnt[0], origY = pnt[1], origZ = pnt[2];
        double totalDist = 0.0;
        RobotSlotId? hitRobot = null;

        for (var attempt = 0; attempt < 8; attempt++)
        {
            geomId = -1;
            var dist = MujocoNative.mj_ray(_model, _data, pnt, vec, groupPtr, 1, excludeBody, &geomId, nrm);
            if (dist < 0.0 || !double.IsFinite(dist))
                return default;

            totalDist += dist;
            hitRobot = null;
            if (geomId >= 0)
            {
                var bid = geomBody[geomId];
                if (excludeBinding is not null && excludeBinding.OwnedBodyIds.Contains(bid))
                {
                    // mj_ray only excludes a single body id (base_link), not child links (gimbal/legs/wheels).
                    // Advance past any self-hit on the shooter's child links so muzzle/sight rays never self-occlude.
                    const double selfSkipEps = 0.002;
                    totalDist += selfSkipEps;
                    pnt[0] = origX + totalDist * vec[0];
                    pnt[1] = origY + totalDist * vec[1];
                    pnt[2] = origZ + totalDist * vec[2];
                    continue;
                }
                if (_bodyIdToBinding.TryGetValue(bid, out var hitBind))
                    hitRobot = hitBind.AssignedSlot;
            }

            var hitPosMjX = origX + totalDist * vec[0];
            var hitPosMjY = origY + totalDist * vec[1];
            var hitPosMjZ = origZ + totalDist * vec[2];
            var hitPosGltf = new Vector3((float)hitPosMjX, (float)hitPosMjZ, (float)(-hitPosMjY));
            var hitNormGltf = new Vector3((float)nrm[0], (float)nrm[2], (float)(-nrm[1]));

            return new PhysicsRaycastHit(true, (float)totalDist, hitPosGltf, hitNormGltf, geomId, hitRobot,
                geomId >= 0 && _dynamicPropBodies.Contains(geomBody[geomId]));
        }

        return default;
    }

    public float QueryGroundHeightGltf(float x, float z, float searchFromY, out bool hit)
    {
        lock (_sync)
        {
            if (_disposed) { hit = false; return DefaultFloorY; }
            return QueryGroundHeightUnlocked(x, z, searchFromY, out hit);
        }
    }

    private float QueryGroundHeightUnlocked(float x, float z, float searchFromY, out bool hit)
    {
        var origin = new Vector3(x, searchFromY, z);
        var ray = CastRayUnlocked(origin, -Vector3.UnitY, arenaAndPropsOnly: true, excludeSlot: null);
        if (ray.Hit)
        {
            hit = true;
            return ray.PointGltf.Y;
        }
        hit = false;
        return DefaultFloorY;
    }

    internal Matrix4x4 GetPropPose(string name)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            int id = MujocoNative.mj_name2id(_model, MujocoNative.ObjBody, name);
            if (id < 1) throw new ArgumentException($"Unknown prop body {name}", nameof(name));
            var p = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXpos) + 3 * id;
            var r = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXmat) + 9 * id;
            // Z-up MuJoCo matrix to the Y-up row-vector convention in System.Numerics.
            return new((float)r[0], (float)r[6], -(float)r[3], 0,
                       (float)r[2], (float)r[8], -(float)r[5], 0,
                       -(float)r[1], -(float)r[7], (float)r[4], 0,
                       (float)p[0], (float)p[2], -(float)p[1], 1);
        }
    }

    public void SyncProps(FieldPropsStateSnapshot props, double runeAngle = 0)
    {
        lock (_sync)
        {
            if (_disposed || _propJoints.Count == 0) return;
            var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
            var changed = false;
            var snapped = false;
            const double radians = Math.PI / 180;
            foreach (var joint in _propJoints)
            {
                var team = joint.Side;
                var core = props.Core.ElementAtOrDefault(team);
                var angles = core?.JointDegrees;
                var tracks = core?.Tracks;
                var value = joint.Channel switch
                {
                    PropChannel.Energy => runeAngle,
                    PropChannel.Base => Math.Clamp(props.Base.ElementAtOrDefault(team)?.Opening ?? 0, 0, 1),
                    PropChannel.Crown => (props.Base.ElementAtOrDefault(team)?.OffsetMm ?? 0) * .001,
                    PropChannel.Door => Math.Clamp(props.Station.ElementAtOrDefault(team)?.Door ?? 0, 0, 1),
                    PropChannel.Outpost => props.Outpost.ElementAtOrDefault(team)?.Angle ?? 0,
                    PropChannel.Lift => (tracks?.ElementAtOrDefault(0) ?? 0) * .001,
                    PropChannel.Pitch => -(tracks?.ElementAtOrDefault(1) ?? 0) * radians,
                    PropChannel.Roll => (tracks?.ElementAtOrDefault(2) ?? 0) * radians,
                    _ => (angles?.ElementAtOrDefault(joint.Channel - PropChannel.Turn) ?? 0) * radians
                };
                if (!double.IsFinite(value)) continue;
                joint.Target = joint.Offset + joint.Scale * value;
                var delta = Math.Abs(joint.Target - qpos[joint.Position]);
                if (delta <= 1e-9) continue;
                qpos[joint.Position] = joint.Target;
                changed = true;
                var slide = joint.Channel is PropChannel.Lift or PropChannel.Crown or PropChannel.Door;
                snapped |= delta > (slide ? .025 : .08);
            }

            // Layer 3 pre-transition overlap separation for abrupt slider or match resets.
            if (snapped && _activeBySlot.Count > 0)
                ResolveOverlapsSmoothlyUnlocked(targetOnly: null);
            else if (changed)
                MujocoNative.mj_fwdPosition(_model, _data);
        }
    }
}
