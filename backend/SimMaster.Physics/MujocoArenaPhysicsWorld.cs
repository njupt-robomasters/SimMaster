using System.Diagnostics;
using System.Numerics;
using System.Runtime.InteropServices;
using SimMaster.Core;

namespace SimMaster.Physics;

/// <summary>
/// Ultra-thin single-robot native MuJoCo 3.17.0 HIL physics kernel for 1 kHz in-process Renode lockstep.
/// Non-HIL responsibilities (direct-drive control, referee, ballistics, target geometry, lidar raycasting)
/// live exclusively in the web frontend.
/// </summary>
public sealed unsafe class MujocoArenaPhysicsWorld : IDisposable
{
    public const double DefaultSubstepSec = 0.0025;
    public const double HardwareStepSec = 0.001;
    public const float MaxDepenetrationSpeedMps = 1.8f;
    public const float MaxLinearSpeedMps = 12.0f;
    public const float MaxAngularSpeedRadS = 30.0f;

    private const string Prefix = "r0_";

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

    private readonly record struct RemoteProxyBinding(int BodyId, int MocapId, int GeomId);
    private readonly record struct LegCtrlLimit(int Actuator, byte OriginalCtrlLimited);

    private readonly object _sync = new();
    private nint _model;
    private nint _data;
    private bool _disposed;

    private readonly long _nq;
    private readonly long _nv;
    private readonly long _nu;
    private readonly long _nbody;
    private readonly long _ngeom;

    private readonly int _baseBodyId;
    private readonly int _pitchBodyId;
    private readonly int _rootQposAdr;
    private readonly int _rootDofAdr;
    private readonly int _robotQposLen;
    private readonly int _robotDofLen;
    private readonly Vector3 _sightAxis;

    private readonly string[] _syncJointNames;
    private readonly int[] _syncQpos;
    private readonly int[] _syncDof;
    private readonly int[] _actuators;
    private readonly Dictionary<string, int> _renderBodies = new(StringComparer.Ordinal);
    private readonly HashSet<int> _ownedBodyIds = [];
    private readonly List<int> _treadGeoms = [];
    private readonly List<LegCtrlLimit> _legCtrlLimits = [];
    private readonly double[] _externalTorques;
    private readonly double[] _safeQpos;
    private bool _hasSafeSnapshot;
    private CancellationToken _hardwareOwner;

    private readonly int _gimbalYawQposAdr;
    private readonly int _gimbalPitchQposAdr;
    private readonly int _smallYawQposAdr;
    private readonly int _foldPitchQposAdr;
    private readonly int _followerQposAdr;

    private readonly List<PropJoint> _propJoints = [];
    private readonly RemoteProxyBinding[] _remoteProxies;
    private int _activeRemoteCount;

    private long _totalSubsteps;
    private double _lastStepMs;
    private double _stepMsAccum;
    private int _antiClipPushCount;
    private int _circuitBreakerTrips;
    private bool _isGrounded;

    public ArenaMapId MapId { get; }
    public string ArenaId { get; }
    public RobotSlotId ActiveSlot { get; }
    public RobotPackageDescriptor Package { get; }
    public bool LoadedFromCache { get; }
    public double LoadDurationMs { get; }
    public string? MjbCachePath { get; }
    public string SourceSha256 { get; }
    public float PlayableMinX { get; }
    public float PlayableMaxX { get; }
    public float PlayableMinY { get; }
    public float PlayableMaxY { get; }
    public bool IsInfinite { get; }

    public int PropJointCount => _propJoints.Count;
    public int ActiveRemoteCount { get { lock (_sync) return _activeRemoteCount; } }
    public int CircuitBreakerTrips => _circuitBreakerTrips;
    public int AntiClipPushCount => _antiClipPushCount;

    public double SimulationSeconds
    {
        get
        {
            lock (_sync)
            {
                ObjectDisposedException.ThrowIf(_disposed, this);
                return MujocoNative.ReadDouble(_data, MujocoNative.OffDataTime);
            }
        }
    }

    internal MujocoArenaPhysicsWorld(MujocoLoadedModel loaded, RobotSlotId slot, RobotPackageDescriptor package)
    {
        _model = loaded.ModelPtr;
        _data = MujocoNative.mj_makeData(_model);
        if (_data == nint.Zero)
        {
            MujocoNative.mj_deleteModel(_model);
            _model = nint.Zero;
            throw new InvalidOperationException("MuJoCo mj_makeData returned null.");
        }

        MapId = loaded.MapId;
        ArenaId = loaded.ArenaId;
        ActiveSlot = slot;
        Package = package;
        LoadedFromCache = loaded.LoadedFromCache;
        LoadDurationMs = loaded.LoadDurationMs;
        MjbCachePath = loaded.MjbCachePath;
        SourceSha256 = loaded.SourceSha256;

        (PlayableMinX, PlayableMaxX, PlayableMinY, PlayableMaxY, IsInfinite) = MapId switch
        {
            ArenaMapId.Arena1v1 => (-2.46f, 2.46f, -2.46f, 2.46f, false),
            ArenaMapId.Arena3v3 => (-5.96f, 5.96f, -3.96f, 3.96f, false),
            ArenaMapId.LabFlat => (-100000f, 100000f, -100000f, 100000f, true),
            _ => (-13.94f, 13.94f, -7.44f, 7.44f, false)
        };

        _nq = MujocoNative.ReadInt64(_model, MujocoNative.OffModelNq);
        _nv = MujocoNative.ReadInt64(_model, MujocoNative.OffModelNv);
        _nu = MujocoNative.ReadInt64(_model, MujocoNative.OffModelNu);
        _nbody = MujocoNative.ReadInt64(_model, MujocoNative.OffModelNBody);
        _ngeom = MujocoNative.ReadInt64(_model, MujocoNative.OffModelNGeom);

        MujocoNative.WriteDouble(_model, MujocoNative.OffModelOptTimestep, DefaultSubstepSec);

        try
        {
            _sightAxis = package.Muzzle.LocalPositionMj.LengthSquared() > 1e-8f
                ? Vector3.Normalize(package.Muzzle.LocalPositionMj)
                : Vector3.UnitX;

            var jntQpos = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntQposAdr);
            var jntDof = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntDofAdr);
            var jntBody = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntBodyId);
            var bodyRoot = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelBodyRootId);
            var bodyParent = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelBodyParentId);
            var geomBody = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomBodyId);
            var contype = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomContype);
            var conaff = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomConaffinity);
            var transmissions = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelActuatorTrnId);
            var ctrlLimited = MujocoNative.ReadBytePtr(_model, MujocoNative.OffModelActuatorCtrlLimited);

            _baseBodyId = MujocoNative.mj_name2id(_model, MujocoNative.ObjBody, Prefix + "base_link");
            if (_baseBodyId < 0)
                throw new InvalidDataException($"{package.ProfileId}: missing {Prefix}base_link.");

            int rootJnt = MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, Prefix + "root_free");
            if (rootJnt < 0)
                throw new InvalidDataException($"{package.ProfileId}: missing {Prefix}root_free.");
            _rootQposAdr = jntQpos[rootJnt];
            _rootDofAdr = jntDof[rootJnt];
            _robotQposLen = checked((int)_nq - _rootQposAdr);
            _robotDofLen = checked((int)_nv - _rootDofAdr);
            _safeQpos = new double[_robotQposLen];

            for (int bid = _baseBodyId; bid < _nbody && bodyRoot[bid] == _baseBodyId; bid++)
                _ownedBodyIds.Add(bid);
            _renderBodies["base_link"] = _baseBodyId;

            _syncJointNames = package.SyncJoints.ToArray();
            _syncQpos = new int[_syncJointNames.Length];
            _syncDof = new int[_syncJointNames.Length];
            _actuators = new int[_syncJointNames.Length];
            _externalTorques = new double[_syncJointNames.Length];
            Array.Fill(_actuators, -1);

            for (int i = 0; i < _syncJointNames.Length; i++)
            {
                int jid = MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, Prefix + _syncJointNames[i]);
                if (jid < 0)
                    throw new InvalidDataException($"{package.ProfileId}: missing joint {Prefix}{_syncJointNames[i]}.");
                _syncQpos[i] = jntQpos[jid];
                _syncDof[i] = jntDof[jid];
                int bid = jntBody[jid];
                var linkName = Marshal.PtrToStringUTF8(MujocoNative.mj_id2name(_model, MujocoNative.ObjBody, bid));
                if (linkName is not null && linkName.StartsWith(Prefix, StringComparison.Ordinal))
                    _renderBodies[linkName[Prefix.Length..]] = bid;
                for (int a = 0; a < _nu; a++)
                {
                    if (transmissions[2 * a] == jid) { _actuators[i] = a; break; }
                }
            }

            int yawJnt = MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, Prefix + package.YawJoint);
            int pitchJnt = MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, Prefix + package.PitchJoint);
            _gimbalYawQposAdr = yawJnt >= 0 ? jntQpos[yawJnt] : -1;
            _gimbalPitchQposAdr = pitchJnt >= 0 ? jntQpos[pitchJnt] : -1;
            _pitchBodyId = pitchJnt >= 0 ? jntBody[pitchJnt] : _baseBodyId;

            if (package.Kinematics.Fold is { } fold)
            {
                int sy = MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, Prefix + fold.SmallYawJoint);
                int fp = MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, Prefix + fold.PitchJoint);
                int fl = MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, Prefix + fold.FollowerJoint);
                _smallYawQposAdr = sy >= 0 ? jntQpos[sy] : -1;
                _foldPitchQposAdr = fp >= 0 ? jntQpos[fp] : -1;
                _followerQposAdr = fl >= 0 ? jntQpos[fl] : -1;
            }
            else
            {
                _smallYawQposAdr = _foldPitchQposAdr = _followerQposAdr = -1;
            }

            var wheelBodies = new HashSet<int>();
            foreach (var wheelName in package.Kinematics.WheelJoints)
            {
                int jid = MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, Prefix + wheelName);
                if (jid >= 0) wheelBodies.Add(jntBody[jid]);
            }

            if (package.Kinematics.HasLegs)
            {
                foreach (var leg in package.Kinematics.Legs)
                foreach (var jointName in leg.Joints)
                {
                    int idx = Array.IndexOf(_syncJointNames, jointName);
                    if (idx >= 0 && _actuators[idx] >= 0)
                    {
                        int act = _actuators[idx];
                        _legCtrlLimits.Add(new(act, ctrlLimited[act]));
                    }
                }
            }

            // Respect robot MJCF conaffinity="1" (no spurious self-collision) while enabling bit 2 (remote mocap obstacles).
            const int robotAffinity = 5;
            for (int g = 0; g < _ngeom; g++)
            {
                int bid = geomBody[g];
                if (!_ownedBodyIds.Contains(bid)) continue;
                contype[g] = 2;
                conaff[g] = robotAffinity;
                if (wheelBodies.Contains(bid) || wheelBodies.Contains(bodyParent[bid]))
                    _treadGeoms.Add(g);
            }

            BindPropJoints();
            _remoteProxies = BindRemoteProxies();

            MujocoNative.mj_resetData(_model, _data);
            SyncRemotePoses(ReadOnlySpan<RemoteRobotObstacle>.Empty);
            RestorePropJoints(
                MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos),
                MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel));

            var (spawnPos, spawnYaw) = GetOfficialSpawnMj(MapId, ActiveSlot);
            ResetRobotPoseUnlocked(spawnPos, spawnYaw, 0f, snapToGround: true, separateOverlaps: true);
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    public static MujocoArenaPhysicsWorld LoadForHil(
        ArenaMapId mapId,
        RobotSlotId slot,
        RobotPackageDescriptor package,
        AssetSlotPaths? assets = null,
        string? cacheDir = null)
    {
        var loaded = MujocoModelBuilder.LoadSingleHil(mapId, assets?.GetArenaPhysicsXmlPath(mapId), package.PhysicsFile, cacheDir);
        return new MujocoArenaPhysicsWorld(loaded, slot, package);
    }

    public static MujocoArenaPhysicsWorld CreateFlatForTests(
        string? robotXmlPath = null,
        string? cacheDir = null,
        RobotPackageDescriptor? package = null,
        RobotSlotId slot = RobotSlotId.Red3Infantry,
        string? arenaXmlPath = null)
    {
        var pkg = package ?? RobotPackageDescriptor.DefaultWheelLeg;
        var loaded = MujocoModelBuilder.LoadSingleHil(ArenaMapId.LabFlat, arenaXmlPath, robotXmlPath ?? pkg.PhysicsFile, cacheDir);
        return new MujocoArenaPhysicsWorld(loaded, slot, pkg);
    }

    public static (Vector3 PositionMj, float YawRad) GetOfficialSpawnMj(ArenaMapId mapId, RobotSlotId slot)
    {
        bool isRed = (int)slot < 100;
        int num = (int)slot % 100;
        float sign = isRed ? 1f : -1f;
        float yaw = isRed ? MathF.PI : 0f;

        return mapId switch
        {
            ArenaMapId.Arena7v7 => num switch
            {
                // Official 2x2 starting formation inside Base/Start Zone:
                // frontLeft=7 (10.34, -0.52), frontRight=3 (10.34, +0.52),
                // rearLeft=1 (11.92, -1.31), rearRight=4 (11.92, +1.31), aerial=6 (12.68, -0.76).
                7 => (new Vector3(10.34f * sign, -0.52f * sign, 0f), yaw),
                3 => (new Vector3(10.34f * sign, 0.52f * sign, 0f), yaw),
                1 => (new Vector3(11.92f * sign, -1.31f * sign, 0f), yaw),
                4 => (new Vector3(11.92f * sign, 1.31f * sign, 0f), yaw),
                6 => (new Vector3(12.68f * sign, -0.76f * sign, 0f), yaw),
                _ => (new Vector3(10.34f * sign, -0.52f * sign, 0f), yaw)
            },
            ArenaMapId.Arena3v3 => num switch
            {
                // Official 3V3 1x3 horizontal row along start-zone long edge (Y = -1.50 Red / +1.50 Blue),
                // facing arena short edge (+Y Red / -Y Blue): left=7, center=3, right=1.
                7 => (new Vector3(3.97f * sign, -1.50f * sign, 0f), isRed ? MathF.PI * 0.5f : -MathF.PI * 0.5f),
                3 => (new Vector3(4.75f * sign, -1.50f * sign, 0f), isRed ? MathF.PI * 0.5f : -MathF.PI * 0.5f),
                1 => (new Vector3(5.53f * sign, -1.50f * sign, 0f), isRed ? MathF.PI * 0.5f : -MathF.PI * 0.5f),
                _ => (new Vector3(4.75f * sign, -1.50f * sign, 0f), isRed ? MathF.PI * 0.5f : -MathF.PI * 0.5f)
            },
            ArenaMapId.Arena1v1 => (new Vector3(1.55f * sign, -1.55f * sign, 0f), yaw),
            _ => num switch
            {
                7 => (new Vector3(2.0f * sign, -0.9f * sign, 0f), yaw),
                3 => (new Vector3(2.0f * sign, 0.9f * sign, 0f), yaw),
                1 => (new Vector3(3.4f * sign, -0.9f * sign, 0f), yaw),
                4 => (new Vector3(3.4f * sign, 0.9f * sign, 0f), yaw),
                _ => (new Vector3(2.0f * sign, 0f, 0f), yaw)
            }
        };
    }

    /// <summary>Configures hardware mode parameters (tire friction and five-bar actuator limits) for Renode HIL.</summary>
    public void ConfigureHardware(RobotSlotId slot, bool active, double friction = AppSettings.DefaultWheelFriction,
        CancellationToken ownership = default)
    {
        lock (_sync)
        {
            if (active) ownership.ThrowIfCancellationRequested();
            if (_disposed || slot != ActiveSlot) return;
            if (!active && ownership.CanBeCanceled && _hardwareOwner != ownership) return;
            _hardwareOwner = active ? ownership : default;

            var coefficients = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelGeomFriction);
            var contactFriction = AppSettings.NormalizeWheelFriction(friction);
            foreach (var tread in _treadGeoms)
                coefficients[tread * 3] = contactFriction;

            var limited = MujocoNative.ReadBytePtr(_model, MujocoNative.OffModelActuatorCtrlLimited);
            foreach (var leg in _legCtrlLimits)
                limited[leg.Actuator] = active ? (byte)0 : leg.OriginalCtrlLimited;

            if (!active)
                Array.Clear(_externalTorques);
        }
    }

    /// <summary>Advances the single-robot HIL world by exactly 1 ms in strict lockstep with Renode.</summary>
    public void StepHardware(RobotSlotId slot, ReadOnlySpan<double> torques, double epoch, long timeUs,
        CancellationToken ownership = default)
    {
        lock (_sync)
        {
            ownership.ThrowIfCancellationRequested();
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (slot != ActiveSlot)
                throw new InvalidOperationException($"HIL world owns slot {ActiveSlot}, not {slot}.");

            double target = epoch + timeUs / 1_000_000.0;
            double before = MujocoNative.ReadDouble(_data, MujocoNative.OffDataTime);
            if (Math.Abs(target - before - HardwareStepSec) > 1e-9)
                throw new InvalidOperationException("MuJoCo and board clocks are out of step.");

            ApplyTorquesUnlocked(torques);
            AdvanceSubstepsUnlocked(HardwareStepSec, 1);
            MujocoNative.WriteDouble(_data, MujocoNative.OffDataTime, target);
        }
    }

    /// <summary>Advances the single-robot HIL world with explicit joint torques (syncJoints order) at dtSec.</summary>
    public void StepTorques(ReadOnlySpan<double> torques, double dtSec, int substeps = 1)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (dtSec <= 0 || substeps <= 0) return;
            ApplyTorquesUnlocked(torques);
            AdvanceSubstepsUnlocked(dtSec, substeps);
        }
    }

    public void ReadJointState(RobotSlotId slot, Span<double> angles, Span<double> speeds)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (slot != ActiveSlot)
                throw new InvalidOperationException($"HIL world owns slot {ActiveSlot}, not {slot}.");
            var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
            var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
            for (int i = 0; i < _syncQpos.Length; i++)
            {
                angles[i] = qpos[_syncQpos[i]];
                speeds[i] = qvel[_syncDof[i]];
            }
        }
    }

    public BodyMotion ReadLinkMotion(RobotSlotId slot, string link)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (slot != ActiveSlot)
                throw new InvalidOperationException($"HIL world owns slot {ActiveSlot}, not {slot}.");
            int id = ResolveBodyIdUnlocked(link);
            double* v = stackalloc double[6];
            MujocoNative.mj_objectVelocity(_model, _data, MujocoNative.ObjXBody, id, v, 0);
            double* q = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXquat) + 4 * id;
            return new(
                new((float)v[3], (float)v[4], (float)v[5]),
                new((float)v[0], (float)v[1], (float)v[2]),
                new((float)q[1], (float)q[2], (float)q[3], (float)q[0]));
        }
    }

    public (Vector3 Position, Vector3 Forward) ReadMuzzle(RobotSlotId slot)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            if (slot != ActiveSlot)
                throw new InvalidOperationException($"HIL world owns slot {ActiveSlot}, not {slot}.");
            var mount = Package.Muzzle;
            int id = ResolveBodyIdUnlocked(mount.Link);
            double* p = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXpos) + id * 3;
            double* q = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXquat) + id * 4;
            var orientation = new Quaternion((float)q[1], (float)q[2], (float)q[3], (float)q[0]);
            var origin = new Vector3((float)p[0], (float)p[1], (float)p[2]);
            var offset = Vector3.Transform(mount.LocalPositionMj, orientation);
            var forward = offset.LengthSquared() > 1e-8f
                ? Vector3.Normalize(offset)
                : Vector3.Transform(Vector3.UnitX, orientation);
            return (origin + offset, forward);
        }
    }

    /// <summary>Resets the single HIL robot pose in MuJoCo right-handed Z-up meters.</summary>
    public void ResetRobotPose(Vector3 posMj, float yawRad, float pitchRad = 0f, bool snapToGround = true)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            ResetRobotPoseUnlocked(posMj, yawRad, pitchRad, snapToGround, separateOverlaps: snapToGround);
        }
    }

    public void UprightInPlace()
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
            var xmat = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXmat) + _baseBodyId * 9;
            float yaw = (float)Math.Atan2(xmat[3], xmat[0]);
            var pos = new Vector3((float)qpos[_rootQposAdr], (float)qpos[_rootQposAdr + 1], (float)qpos[_rootQposAdr + 2]);
            ResetRobotPoseUnlocked(pos, yaw, 0f, snapToGround: true, separateOverlaps: true);
        }
    }

    /// <summary>Injects 10-30 Hz frontend dynamic arena prop joint positions into the single-robot HIL world.</summary>
    public void SyncProps(in HilPropSyncState props)
    {
        lock (_sync)
        {
            if (_disposed || _propJoints.Count == 0) return;
            var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
            var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
            bool changed = false;
            bool snapped = false;
            const double rad = Math.PI / 180.0;

            foreach (var joint in _propJoints)
            {
                bool isRed = joint.Side == 0;
                var angles = isRed ? props.RedCoreJointDegrees : props.BlueCoreJointDegrees;
                var tracks = isRed ? props.RedCoreTracks : props.BlueCoreTracks;

                double value = joint.Channel switch
                {
                    PropChannel.Energy => props.PowerRuneAngleRad,
                    PropChannel.Base => Math.Clamp(isRed ? props.RedBaseOpening : props.BlueBaseOpening, 0, 1),
                    PropChannel.Crown => (isRed ? props.RedBaseCrownOffsetMm : props.BlueBaseCrownOffsetMm) * 0.001,
                    PropChannel.Door => Math.Clamp(isRed ? props.StationDoorOpenRed : props.StationDoorOpenBlue, 0, 1),
                    PropChannel.Outpost => isRed ? props.RedOutpostAngleRad : props.BlueOutpostAngleRad,
                    PropChannel.Lift => (tracks is { Length: > 0 } ? tracks[0] : 0) * 0.001,
                    PropChannel.Pitch => -(tracks is { Length: > 1 } ? tracks[1] : 0) * rad,
                    PropChannel.Roll => (tracks is { Length: > 2 } ? tracks[2] : 0) * rad,
                    _ => (angles is not null && (int)(joint.Channel - PropChannel.Turn) < angles.Length
                        ? angles[joint.Channel - PropChannel.Turn]
                        : 0) * rad
                };
                if (!double.IsFinite(value)) continue;
                joint.Target = joint.Offset + joint.Scale * value;
                double delta = Math.Abs(joint.Target - qpos[joint.Position]);
                if (delta <= 1e-9) continue;
                qpos[joint.Position] = joint.Target;
                qvel[joint.Velocity] = 0;
                changed = true;
                bool isSlide = joint.Channel is PropChannel.Lift or PropChannel.Crown or PropChannel.Door;
                snapped |= delta > (isSlide ? 0.025 : 0.08);
            }

            if (snapped)
                ResolveOverlapsSmoothlyUnlocked();
            else if (changed)
                MujocoNative.mj_fwdPosition(_model, _data);
        }
    }

    /// <summary>Injects 10-30 Hz frontend remote robot poses as zero-DOF mocap collision obstacles.</summary>
    public void SyncRemotePoses(ReadOnlySpan<RemoteRobotObstacle> remotes)
    {
        lock (_sync)
        {
            if (_disposed) return;
            var mocapPos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataMocapPos);
            var mocapQuat = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataMocapQuat);
            var contype = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomContype);
            var conaff = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomConaffinity);
            var geomSize = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelGeomSize);
            var geomAabb = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelGeomAabb);
            var geomRbound = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelGeomRbound);

            int count = 0;
            for (int i = 0; i < remotes.Length && count < _remoteProxies.Length; i++)
            {
                var r = remotes[i];
                if (r.RobotId == (int)ActiveSlot) continue;
                if (!float.IsFinite(r.PositionMj.X) || !float.IsFinite(r.PositionMj.Y) || !float.IsFinite(r.PositionMj.Z))
                    continue;

                var proxy = _remoteProxies[count];
                var q = r.OrientationMj;
                float qLen = MathF.Sqrt(q.X * q.X + q.Y * q.Y + q.Z * q.Z + q.W * q.W);
                q = qLen > 1e-6f ? new Quaternion(q.X / qLen, q.Y / qLen, q.Z / qLen, q.W / qLen) : Quaternion.Identity;

                mocapPos[proxy.MocapId * 3 + 0] = r.PositionMj.X;
                mocapPos[proxy.MocapId * 3 + 1] = r.PositionMj.Y;
                mocapPos[proxy.MocapId * 3 + 2] = r.PositionMj.Z;
                mocapQuat[proxy.MocapId * 4 + 0] = q.W;
                mocapQuat[proxy.MocapId * 4 + 1] = q.X;
                mocapQuat[proxy.MocapId * 4 + 2] = q.Y;
                mocapQuat[proxy.MocapId * 4 + 3] = q.Z;

                double radiusM = Math.Clamp(r.RadiusM, 0.12f, 0.65f);
                double halfHeightM = Math.Clamp(r.HalfHeightM, 0.08f, 0.60f);
                geomSize[proxy.GeomId * 3 + 0] = radiusM;
                geomSize[proxy.GeomId * 3 + 1] = halfHeightM;
                geomSize[proxy.GeomId * 3 + 2] = 0.0;
                if (geomRbound != null)
                    geomRbound[proxy.GeomId] = Math.Sqrt(radiusM * radiusM + halfHeightM * halfHeightM);
                if (geomAabb != null)
                {
                    int aOff = proxy.GeomId * 6;
                    geomAabb[aOff + 0] = 0.0;
                    geomAabb[aOff + 1] = 0.0;
                    geomAabb[aOff + 2] = 0.0;
                    geomAabb[aOff + 3] = radiusM;
                    geomAabb[aOff + 4] = radiusM;
                    geomAabb[aOff + 5] = halfHeightM;
                }
                contype[proxy.GeomId] = 4;     // Bit 2: remote obstacle
                conaff[proxy.GeomId] = 2;      // Collide only with local HIL robot (Bit 1)
                count++;
            }

            for (int i = count; i < _remoteProxies.Length; i++)
            {
                var proxy = _remoteProxies[i];
                mocapPos[proxy.MocapId * 3 + 0] = 0;
                mocapPos[proxy.MocapId * 3 + 1] = 0;
                mocapPos[proxy.MocapId * 3 + 2] = 60.0 + i * 2.0;
                mocapQuat[proxy.MocapId * 4 + 0] = 1;
                mocapQuat[proxy.MocapId * 4 + 1] = 0;
                mocapQuat[proxy.MocapId * 4 + 2] = 0;
                mocapQuat[proxy.MocapId * 4 + 3] = 0;
                contype[proxy.GeomId] = 0;
                conaff[proxy.GeomId] = 0;
            }

            _activeRemoteCount = count;
            MujocoNative.mj_fwdPosition(_model, _data);
        }
    }

    public HilRobotPoseSnapshot CapturePoseSnapshot()
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
            var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
            var xpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXpos) + _baseBodyId * 3;
            var xquat = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXquat) + _baseBodyId * 4;
            var xmat = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXmat) + _baseBodyId * 9;

            var pos = new Vector3((float)xpos[0], (float)xpos[1], (float)xpos[2]);
            var quat = new Quaternion((float)xquat[1], (float)xquat[2], (float)xquat[3], (float)xquat[0]);
            var linVel = new Vector3((float)qvel[_rootDofAdr], (float)qvel[_rootDofAdr + 1], (float)qvel[_rootDofAdr + 2]);
            var angVel = new Vector3((float)qvel[_rootDofAdr + 3], (float)qvel[_rootDofAdr + 4], (float)qvel[_rootDofAdr + 5]);

            float chassisYaw = (float)Math.Atan2(xmat[3], xmat[0]);
            float chassisPitch = (float)Math.Asin(Math.Clamp(xmat[6], -1.0, 1.0));
            float chassisRoll = (float)Math.Atan2(xmat[7], xmat[8]);

            var sightMat = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataXmat) + _pitchBodyId * 9;
            var fwd = new Vector3(
                (float)(sightMat[0] * _sightAxis.X + sightMat[1] * _sightAxis.Y + sightMat[2] * _sightAxis.Z),
                (float)(sightMat[3] * _sightAxis.X + sightMat[4] * _sightAxis.Y + sightMat[5] * _sightAxis.Z),
                (float)(sightMat[6] * _sightAxis.X + sightMat[7] * _sightAxis.Y + sightMat[8] * _sightAxis.Z));
            float gimbalYaw = MathF.Atan2(fwd.Y, fwd.X);
            float gimbalPitch = MathF.Asin(Math.Clamp(fwd.Z, -1f, 1f));

            var joints = new Dictionary<string, double>(_syncJointNames.Length, StringComparer.Ordinal);
            var jointVels = new Dictionary<string, double>(_syncJointNames.Length, StringComparer.Ordinal);
            for (int i = 0; i < _syncJointNames.Length; i++)
            {
                joints[_syncJointNames[i]] = qpos[_syncQpos[i]];
                jointVels[_syncJointNames[i]] = qvel[_syncDof[i]];
            }

            return new HilRobotPoseSnapshot(
                Slot: ActiveSlot,
                RobotId: (int)ActiveSlot,
                ProfileId: Package.ProfileId,
                ArenaId: ArenaId,
                SimTimeSec: MujocoNative.ReadDouble(_data, MujocoNative.OffDataTime),
                PositionMj: pos,
                OrientationMj: quat,
                LinearVelocityMj: linVel,
                AngularVelocityMj: angVel,
                ChassisYawRad: chassisYaw,
                ChassisPitchRad: chassisPitch,
                ChassisRollRad: chassisRoll,
                GimbalWorldYawRad: gimbalYaw,
                GimbalPitchRad: gimbalPitch,
                Joints: joints,
                JointVelocities: jointVels,
                IsGrounded: _isGrounded,
                CircuitBreakerTrips: _circuitBreakerTrips,
                LastStepMs: _lastStepMs,
                ActiveContactCount: MujocoNative.ReadInt32(_data, MujocoNative.OffDataNCon));
        }
    }

    public PhysicsStepMetrics GetMetrics()
    {
        lock (_sync)
        {
            int ncon = _disposed ? 0 : MujocoNative.ReadInt32(_data, MujocoNative.OffDataNCon);
            return new PhysicsStepMetrics(
                LastStepMs: _lastStepMs,
                MeanStepMs: _totalSubsteps > 0 ? _stepMsAccum / _totalSubsteps : 0.0,
                TotalSubsteps: _totalSubsteps,
                ActiveContactCount: ncon,
                ActiveRemoteCount: _activeRemoteCount,
                PropJointCount: _propJoints.Count,
                AntiClipPushCount: _antiClipPushCount,
                CircuitBreakerTrips: _circuitBreakerTrips);
        }
    }

    public float QueryGroundZ(float x, float y, float searchFromZ, out bool hit)
    {
        lock (_sync)
        {
            if (_disposed) { hit = false; return 0f; }
            return QueryGroundZUnlocked(x, y, searchFromZ, out hit);
        }
    }

    private void ApplyTorquesUnlocked(ReadOnlySpan<double> torques)
    {
        Array.Clear(_externalTorques);
        int n = Math.Min(_externalTorques.Length, torques.Length);
        for (int i = 0; i < n; i++)
            _externalTorques[i] = double.IsFinite(torques[i]) ? torques[i] : 0.0;
    }

    private void AdvanceSubstepsUnlocked(double dt, int substeps)
    {
        MujocoNative.WriteDouble(_model, MujocoNative.OffModelOptTimestep, dt);
        long start = Stopwatch.GetTimestamp();

        var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
        var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
        var ctrl = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataCtrl);

        for (int s = 0; s < substeps; s++)
        {
            CaptureSafeSnapshotUnlocked(qpos);
            for (int i = 0; i < _actuators.Length; i++)
            {
                if (_actuators[i] >= 0)
                    ctrl[_actuators[i]] = _externalTorques[i];
            }

            MujocoNative.mj_step(_model, _data);
            RestorePropJoints(qpos, qvel);
            CheckContactsAndGuardrailsUnlocked(qpos, qvel);
        }

        double elapsed = Stopwatch.GetElapsedTime(start).TotalMilliseconds;
        _lastStepMs = elapsed / substeps;
        _stepMsAccum += elapsed;
        _totalSubsteps += substeps;
    }

    private void CheckContactsAndGuardrailsUnlocked(double* qpos, double* qvel)
    {
        bool bad = false;
        for (int k = 0; k < _robotQposLen; k++)
            if (!double.IsFinite(qpos[_rootQposAdr + k])) { bad = true; break; }
        for (int k = 0; k < _robotDofLen && !bad; k++)
            if (!double.IsFinite(qvel[_rootDofAdr + k])) { bad = true; break; }
        if (!bad && (qpos[_rootQposAdr + 2] < -5.0 || qpos[_rootQposAdr + 2] > 15.0))
            bad = true;

        if (bad)
        {
            _circuitBreakerTrips++;
            if (_hasSafeSnapshot)
            {
                _safeQpos.CopyTo(new Span<double>(qpos + _rootQposAdr, _robotQposLen));
                new Span<double>(qvel + _rootDofAdr, _robotDofLen).Clear();
            }
            else
            {
                var (pos, yaw) = GetOfficialSpawnMj(MapId, ActiveSlot);
                ResetRobotPoseUnlocked(pos, yaw, 0f, snapToGround: true, separateOverlaps: false);
            }
            var warmstart = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQaccWarmstart);
            if (warmstart != null && _nv > 0)
                new Span<double>(warmstart, checked((int)_nv)).Clear();
            var ctrl = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataCtrl);
            if (ctrl != null && _nu > 0)
                new Span<double>(ctrl, checked((int)_nu)).Clear();
            Array.Clear(_externalTorques);
            MujocoNative.mj_forward(_model, _data);
            return;
        }

        // Clamp deep-penetration depenetration impulse & inspect ground contact
        int ncon = MujocoNative.ReadInt32(_data, MujocoNative.OffDataNCon);
        var contacts = ncon > 0 ? MujocoNative.ReadBytePtr(_data, MujocoNative.OffDataContact) : null;
        var geomBody = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomBodyId);
        bool grounded = false;

        for (int c = 0; c < ncon; c++)
        {
            var cp = contacts + c * MujocoNative.SizeOfContact;
            double dist = *(double*)(cp + MujocoNative.OffContactDist);
            int g1 = *(int*)(cp + MujocoNative.OffContactGeom1);
            int g2 = *(int*)(cp + MujocoNative.OffContactGeom2);
            int b1 = g1 >= 0 ? geomBody[g1] : 0;
            int b2 = g2 >= 0 ? geomBody[g2] : 0;
            bool own1 = _ownedBodyIds.Contains(b1);
            bool own2 = _ownedBodyIds.Contains(b2);
            if (own1 == own2) continue;

            var frame = (double*)(cp + MujocoNative.OffContactFrame);
            double nx = own2 ? frame[0] : -frame[0];
            double ny = own2 ? frame[1] : -frame[1];
            double nz = own2 ? frame[2] : -frame[2];
            if (nz > 0.52) grounded = true;

            if (dist < -0.005)
            {
                double vn = qvel[_rootDofAdr] * nx + qvel[_rootDofAdr + 1] * ny + qvel[_rootDofAdr + 2] * nz;
                if (vn > MaxDepenetrationSpeedMps)
                {
                    double excess = vn - MaxDepenetrationSpeedMps;
                    qvel[_rootDofAdr + 0] -= excess * nx;
                    qvel[_rootDofAdr + 1] -= excess * ny;
                    qvel[_rootDofAdr + 2] -= excess * nz;
                }
            }
        }
        _isGrounded = grounded;

        // Velocity guardrails
        double vx = qvel[_rootDofAdr], vy = qvel[_rootDofAdr + 1], vz = qvel[_rootDofAdr + 2];
        double vMag = Math.Sqrt(vx * vx + vy * vy + vz * vz);
        if (vMag > MaxLinearSpeedMps)
        {
            double s = MaxLinearSpeedMps / vMag;
            qvel[_rootDofAdr + 0] = vx * s;
            qvel[_rootDofAdr + 1] = vy * s;
            qvel[_rootDofAdr + 2] = vz * s;
        }
        double wx = qvel[_rootDofAdr + 3], wy = qvel[_rootDofAdr + 4], wz = qvel[_rootDofAdr + 5];
        double wMag = Math.Sqrt(wx * wx + wy * wy + wz * wz);
        if (wMag > MaxAngularSpeedRadS)
        {
            double s = MaxAngularSpeedRadS / wMag;
            qvel[_rootDofAdr + 3] = wx * s;
            qvel[_rootDofAdr + 4] = wy * s;
            qvel[_rootDofAdr + 5] = wz * s;
        }

        if (!IsInfinite)
        {
            double pad = Package.CollisionRadiusM * 0.5;
            double minX = PlayableMinX + pad, maxX = PlayableMaxX - pad;
            double minY = PlayableMinY + pad, maxY = PlayableMaxY - pad;
            if (qpos[_rootQposAdr + 0] < minX) { qpos[_rootQposAdr + 0] = minX; qvel[_rootDofAdr + 0] = Math.Max(0, qvel[_rootDofAdr + 0]); }
            if (qpos[_rootQposAdr + 0] > maxX) { qpos[_rootQposAdr + 0] = maxX; qvel[_rootDofAdr + 0] = Math.Min(0, qvel[_rootDofAdr + 0]); }
            if (qpos[_rootQposAdr + 1] < minY) { qpos[_rootQposAdr + 1] = minY; qvel[_rootDofAdr + 1] = Math.Max(0, qvel[_rootDofAdr + 1]); }
            if (qpos[_rootQposAdr + 1] > maxY) { qpos[_rootQposAdr + 1] = maxY; qvel[_rootDofAdr + 1] = Math.Min(0, qvel[_rootDofAdr + 1]); }
        }

        // Refresh body transforms and COM velocities for 1 kHz IMU readout.
        MujocoNative.mj_kinematics(_model, _data);
        MujocoNative.mj_comPos(_model, _data);
        MujocoNative.mj_comVel(_model, _data);
    }

    private void ResetRobotPoseUnlocked(Vector3 posMj, float yawRad, float pitchRad, bool snapToGround, bool separateOverlaps)
    {
        var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
        var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
        var ctrl = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataCtrl);

        double x = IsInfinite ? posMj.X : Math.Clamp(posMj.X, PlayableMinX + 0.30, PlayableMaxX - 0.30);
        double y = IsInfinite ? posMj.Y : Math.Clamp(posMj.Y, PlayableMinY + 0.30, PlayableMaxY - 0.30);
        double z = posMj.Z;
        if (snapToGround)
        {
            float groundZ = QueryGroundZUnlocked((float)x, (float)y, MathF.Max(posMj.Z + 0.75f, 1.2f), out bool hit);
            z = (hit ? groundZ : 0.0) + Package.StandingBaseHeightM + 0.002;
        }

        double halfYaw = 0.5 * yawRad;
        qpos[_rootQposAdr + 0] = x;
        qpos[_rootQposAdr + 1] = y;
        qpos[_rootQposAdr + 2] = z;
        qpos[_rootQposAdr + 3] = Math.Cos(halfYaw);
        qpos[_rootQposAdr + 4] = 0.0;
        qpos[_rootQposAdr + 5] = 0.0;
        qpos[_rootQposAdr + 6] = Math.Sin(halfYaw);

        new Span<double>(qpos + _rootQposAdr + 7, _robotQposLen - 7).Clear();
        new Span<double>(qvel + _rootDofAdr, _robotDofLen).Clear();

        double foldPitch = 0;
        if (Package.Kinematics.Fold is { } fold)
        {
            foldPitch = fold.PitchStandingRad;
            if (_smallYawQposAdr >= 0) qpos[_smallYawQposAdr] = fold.YawStandingRad;
            if (_foldPitchQposAdr >= 0) qpos[_foldPitchQposAdr] = fold.PitchStandingRad;
            if (_followerQposAdr >= 0) qpos[_followerQposAdr] = -fold.PitchStandingRad;
        }
        if (_gimbalYawQposAdr >= 0) qpos[_gimbalYawQposAdr] = 0;
        if (_gimbalPitchQposAdr >= 0)
            qpos[_gimbalPitchQposAdr] = -Math.Clamp(pitchRad, Package.GimbalPitchMinRad, Package.GimbalPitchMaxRad) - foldPitch;

        foreach (int act in _actuators)
            if (act >= 0) ctrl[act] = 0;
        var warmstart = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQaccWarmstart);
        if (warmstart != null && _nv > 0)
            new Span<double>(warmstart, checked((int)_nv)).Clear();
        Array.Clear(_externalTorques);

        if (separateOverlaps)
            ResolveOverlapsSmoothlyUnlocked();

        MujocoNative.mj_forward(_model, _data);
        CaptureSafeSnapshotUnlocked(qpos);
    }

    private void ResolveOverlapsSmoothlyUnlocked()
    {
        var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
        var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
        var geomBody = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomBodyId);

        for (int iter = 0; iter < 16; iter++)
        {
            MujocoNative.mj_fwdPosition(_model, _data);
            MujocoNative.mj_collision(_model, _data);
            int ncon = MujocoNative.ReadInt32(_data, MujocoNative.OffDataNCon);
            if (ncon <= 0) break;

            var contacts = MujocoNative.ReadBytePtr(_data, MujocoNative.OffDataContact);
            double sumDx = 0, sumDy = 0, sumDz = 0, maxPen = 0;

            for (int c = 0; c < ncon; c++)
            {
                var cp = contacts + c * MujocoNative.SizeOfContact;
                double dist = *(double*)(cp + MujocoNative.OffContactDist);
                if (dist >= -0.003) continue;
                int g1 = *(int*)(cp + MujocoNative.OffContactGeom1);
                int g2 = *(int*)(cp + MujocoNative.OffContactGeom2);
                bool own1 = g1 >= 0 && _ownedBodyIds.Contains(geomBody[g1]);
                bool own2 = g2 >= 0 && _ownedBodyIds.Contains(geomBody[g2]);
                if (own1 == own2) continue;

                var frame = (double*)(cp + MujocoNative.OffContactFrame);
                double nx = own2 ? frame[0] : -frame[0];
                double ny = own2 ? frame[1] : -frame[1];
                double nz = own2 ? frame[2] : -frame[2];
                if (nz > 0.70 && dist > -0.018) continue;

                double pen = -dist;
                if (pen > maxPen) maxPen = pen;
                sumDx += nx * pen;
                sumDy += ny * pen;
                sumDz += nz > 0.25 ? nz * pen : 0.0;
            }

            if (maxPen <= 0.003) break;
            double len = Math.Sqrt(sumDx * sumDx + sumDy * sumDy + sumDz * sumDz);
            if (len < 1e-6) break;

            double step = Math.Clamp(maxPen + 0.006, 0.005, 0.09);
            qpos[_rootQposAdr + 0] += (sumDx / len) * step;
            qpos[_rootQposAdr + 1] += (sumDy / len) * step;
            qpos[_rootQposAdr + 2] += Math.Max(0.0, (sumDz / len) * step);
            qvel[_rootDofAdr + 0] = 0;
            qvel[_rootDofAdr + 1] = 0;
            _antiClipPushCount++;
        }
    }

    private float QueryGroundZUnlocked(float x, float y, float searchFromZ, out bool hit)
    {
        var pnt = stackalloc double[3];
        var vec = stackalloc double[3];
        var nrm = stackalloc double[3];
        var geomGroup = stackalloc byte[6];
        pnt[0] = x; pnt[1] = y; pnt[2] = searchFromZ;
        vec[0] = 0; vec[1] = 0; vec[2] = -1;
        geomGroup[0] = 1; geomGroup[1] = 0; geomGroup[2] = 0;
        geomGroup[3] = 0; geomGroup[4] = 0; geomGroup[5] = 1;
        int geomId = -1;

        double dist = MujocoNative.mj_ray(_model, _data, pnt, vec, geomGroup, 1, _baseBodyId, &geomId, nrm);
        if (dist >= 0 && double.IsFinite(dist))
        {
            hit = true;
            return (float)(searchFromZ - dist);
        }
        hit = false;
        return 0f;
    }

    private void BindPropJoints()
    {
        if (MapId != ArenaMapId.Arena7v7 || MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, "energy_rotor") < 0)
            return;

        var positions = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntQposAdr);
        var velocities = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntDofAdr);
        var limits = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelJntRange);

        void Bind(string name, PropChannel channel, int side = 0)
        {
            int id = MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, name);
            if (id < 0) return;
            bool normalized = channel is PropChannel.Base or PropChannel.Door;
            double offset = normalized ? limits[2 * id] : 0;
            double scale = normalized ? limits[2 * id + 1] - offset : 1;
            _propJoints.Add(new(positions[id], velocities[id], channel, side, scale, offset));
        }

        Bind("energy_rotor", PropChannel.Energy);
        for (int side = 0; side < 2; side++)
        {
            string team = side == 0 ? "red" : "blue";
            Bind($"outpost_{team}_rotor", PropChannel.Outpost, side);
            Bind($"station_{team}_door", PropChannel.Door, side);
            Bind($"base_{team}_crown", PropChannel.Crown, side);
            for (int i = 0; i < 3; i++)
            {
                Bind($"base_{team}_petal_{i}", PropChannel.Base, side);
                for (int j = 0; j < 2; j++)
                    Bind($"base_{team}_link_{i}_{j}", PropChannel.Base, side);
            }
            foreach (var channel in Enum.GetValues<PropChannel>().Where(c => c >= PropChannel.Turn))
                Bind($"core_{team}_{channel.ToString().ToLowerInvariant()}", channel, side);
        }
    }

    private RemoteProxyBinding[] BindRemoteProxies()
    {
        var bodyMocap = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelBodyMocapId);
        var list = new List<RemoteProxyBinding>(MujocoModelBuilder.MaxRemoteProxies);
        for (int i = 0; i < MujocoModelBuilder.MaxRemoteProxies; i++)
        {
            int bid = MujocoNative.mj_name2id(_model, MujocoNative.ObjBody, $"remote_{i}");
            int gid = MujocoNative.mj_name2id(_model, MujocoNative.ObjGeom, $"remote_{i}_geom");
            if (bid >= 0 && gid >= 0 && bodyMocap[bid] >= 0)
                list.Add(new(bid, bodyMocap[bid], gid));
        }
        return list.ToArray();
    }

    private void RestorePropJoints(double* qpos, double* qvel)
    {
        foreach (var joint in _propJoints)
        {
            qpos[joint.Position] = joint.Target;
            qvel[joint.Velocity] = 0;
        }
    }

    private void CaptureSafeSnapshotUnlocked(double* qpos)
    {
        new ReadOnlySpan<double>(qpos + _rootQposAdr, _robotQposLen).CopyTo(_safeQpos);
        _hasSafeSnapshot = true;
    }

    private int ResolveBodyIdUnlocked(string link)
    {
        if (_renderBodies.TryGetValue(link, out int id)) return id;
        id = MujocoNative.mj_name2id(_model, MujocoNative.ObjBody, Prefix + link);
        if (!_ownedBodyIds.Contains(id))
            throw new InvalidDataException($"Unknown HIL sensor mount link '{link}'.");
        _renderBodies[link] = id;
        return id;
    }

    internal (double Size0, double Size1, double Rbound, double Aabb3, double Aabb4, double Aabb5) ReadRemoteProxyBoundsForTests(int proxyIndex)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            int gid = _remoteProxies[proxyIndex].GeomId;
            var geomSize = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelGeomSize);
            var geomRbound = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelGeomRbound);
            var geomAabb = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelGeomAabb);
            return (
                geomSize[gid * 3 + 0],
                geomSize[gid * 3 + 1],
                geomRbound[gid],
                geomAabb[gid * 6 + 3],
                geomAabb[gid * 6 + 4],
                geomAabb[gid * 6 + 5]);
        }
    }

    internal void CorruptStateAndRunGuardrailForTests(double poisonedWarmstart, double poisonedCtrl, double poisonedExternalTorque)
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var qpos = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos);
            var qvel = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel);
            var warmstart = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQaccWarmstart);
            var ctrl = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataCtrl);
            qpos[_rootQposAdr + 2] = double.NaN;
            if (warmstart != null && _nv > 0)
                new Span<double>(warmstart, checked((int)_nv)).Fill(poisonedWarmstart);
            if (ctrl != null && _nu > 0)
                new Span<double>(ctrl, checked((int)_nu)).Fill(poisonedCtrl);
            Array.Fill(_externalTorques, poisonedExternalTorque);
            CheckContactsAndGuardrailsUnlocked(qpos, qvel);
        }
    }

    internal (bool AllWarmstartFiniteAndZero, bool AllCtrlZero, bool AllExternalTorquesZero) ReadSolverBufferResetStateForTests()
    {
        lock (_sync)
        {
            ObjectDisposedException.ThrowIf(_disposed, this);
            var warmstart = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQaccWarmstart);
            var ctrl = MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataCtrl);
            bool warmOk = true;
            for (int i = 0; i < _nv; i++)
            {
                if (!double.IsFinite(warmstart[i]) || warmstart[i] != 0.0) { warmOk = false; break; }
            }
            bool ctrlOk = true;
            for (int i = 0; i < _nu; i++)
            {
                if (ctrl[i] != 0.0) { ctrlOk = false; break; }
            }
            bool extOk = true;
            for (int i = 0; i < _externalTorques.Length; i++)
            {
                if (_externalTorques[i] != 0.0) { extOk = false; break; }
            }
            return (warmOk, ctrlOk, extOk);
        }
    }

    public void Dispose()
    {
        lock (_sync)
        {
            if (_disposed) return;
            _disposed = true;
            if (_data != nint.Zero)
            {
                MujocoNative.mj_deleteData(_data);
                _data = nint.Zero;
            }
            if (_model != nint.Zero)
            {
                MujocoNative.mj_deleteModel(_model);
                _model = nint.Zero;
            }
        }
    }
}
