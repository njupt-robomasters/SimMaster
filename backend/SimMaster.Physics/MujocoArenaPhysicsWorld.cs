using System.Diagnostics;
using System.Numerics;
using System.Runtime.InteropServices;
using SimMaster.Core;

namespace SimMaster.Physics;

public readonly record struct PhysicsRaycastHit(
    bool Hit,
    float DistanceM,
    Vector3 PointGltf,
    Vector3 NormalGltf,
    int GeomId,
    RobotSlotId? HitRobotSlot,
    bool HitDynamicProp = false);

public sealed record PhysicsStepMetrics(
    double LastStepMs,
    double MeanStepMs,
    long TotalSubsteps,
    int ActiveRobotCount,
    int ActiveContactCount,
    int AntiClipPushCount,
    int CircuitBreakerTrips);

/// <summary>
/// Unified single-world MuJoCo 3.17.0 C-library physics simulation for all 4 SimMaster arenas (7V7/3V3/1V1/LabFlat).
/// Features:
/// - Zero Python dependency: direct in-process C# [LibraryImport] P/Invoke with .mjb binary cache (cache/physics/*.mjb).
/// - Each robot slot uses the model, joints and drive capabilities of its declared package.
/// - Virtual Roll/Pitch roly-poly upright PD stabilizer ("不倒翁稳立") + passive spring-damper hip/knee suspension.
/// - Crisp FPS direct-drive traction servo + Shift/Ctrl spin-top + E jump + power-limit hook.
/// - The five 7v7 arena props use the joints and body hierarchy from props.xml.
/// - 4-layer anti-clipping smooth push-out defense (overdamped soft contact, depenetration speed clamp,
///   pre-transition overlap scan qpos shift + inward qvel zeroing, per-step velocity/NaN circuit breaker).
/// - Reserved interfaces for future Renode MCU torque control (ApplyExternalJointTorques) and Referee ballistics (CastRay).
/// </summary>
public sealed unsafe partial class MujocoArenaPhysicsWorld : IDisposable
{
    public const float PhysicsSubstepSec = 0.0025f; // 400 Hz fixed MuJoCo substep
    public const float MaxDepenetrationSpeedMps = 1.8f;
    public const float MaxLinearSpeedMps = 12.0f;
    public const float MaxAngularSpeedRadS = 30.0f;

    private readonly record struct WheelDrive(int Actuator, int Dof, double X, double Y, double Rotation);
    private readonly record struct LegJoint(int Dof, int Actuator, bool IsWheel,
        double Armature, double Damping, byte CtrlLimited);
    private static readonly RobotSlotId[] Slots = RobotRoster2027.AllDescriptors
        .Where(slot => slot.ShowInArenaTopBar).Select(slot => slot.Slot).ToArray();

    private sealed class RobotSlotBinding(RobotPackageDescriptor package)
    {
        public RobotPackageDescriptor Package { get; } = package;
        public FoldGeometry? FoldGeometry => Package.Kinematics.Fold;
        public Vector3 SightAxis { get; } = Vector3.Normalize(package.Muzzle.LocalPositionMj);
        public IGimbalDirectDriver Gimbal { get; } = package.Kinematics.Fold is { } fold
            ? new DualYawFoldDriver(fold) : new StandardTwoAxisDriver();
        public int PoolIndex;
        public RobotSlotId? AssignedSlot;
        public int BaseBodyId;
        public int TreeId;
        public int LeftThighBodyId;
        public int LeftCalfBodyId;
        public int RightThighBodyId;
        public int RightCalfBodyId;
        public int[] SyncQpos = [], SyncDof = [], Actuators = [];
        public Dictionary<string, int> RenderBodies = new(StringComparer.Ordinal);
        public int[] WheelBodies = [], FoldDofs = [];
        public double[] FoldArmatures = [];
        public WheelDrive[] Wheels = [];
        public LegJoint[] LegJoints = [];
        public int SmallYawQpos, FoldPitchQpos, FollowerQpos;
        public int YawBodyId, PitchBodyId;
        public GimbalPivots? Pivots;
        public GimbalFoldState Fold;
        public bool WantFold;
        public ChassisEnergy Energy = new();
        public List<(int Id, double Stiffness, double Damping)> Springs = [];
        public List<int> Treads = [];
        public bool HasRollerContacts;
        public HashSet<int> OwnedBodyIds = [];
        public List<int> OwnedGeomIds = [];
        public double LegLength;
        public double LegDriveRateMps;

        public int RootQposAdr;
        public int RootDofAdr;
        public int LeftHipQposAdr, LeftHipDofAdr, LeftHipActId;
        public int LeftKneeQposAdr, LeftKneeDofAdr, LeftKneeActId;
        public int RightHipQposAdr, RightHipDofAdr, RightHipActId;
        public int RightKneeQposAdr, RightKneeDofAdr, RightKneeActId;
        public int GimbalYawQposAdr, GimbalYawDofAdr, GimbalYawActId;
        public int GimbalPitchQposAdr, GimbalPitchDofAdr, GimbalPitchActId;

        public float TotalMassKg;
        public double YawInertiaKgM2;

        // Runtime state synced to C# controllers & SimRender
        public Vector3 FootPositionGltf;
        public Vector3 ChassisBasePosGltf;
        public Vector3 VelocityGltf;
        public float ChassisYawRad;
        public float ChassisPitchRad;
        public float ChassisRollRad;
        public float ChassisYawRateRadS;
        public float GimbalWorldYawRad;
        public float GimbalPitchRad;
        public float LeftHipRad;
        public float LeftKneeRad;
        public float RightHipRad;
        public float RightKneeRad;
        public bool IsGrounded = true;
        public bool HitWallLastStep;
        public readonly List<Vector2> WallNormals = new(4);
        public Vector2 Separation;
        public float WallGraceSeconds;
        public bool IsSpinning;
        public int SpinDirection;
        public float CoyoteTimer;
        public float GroundContactGraceTimer;
        public float JumpBufferTimer;
        public float JumpLockoutTimer;
        public PowerControlProfile PowerControl = new();
        public float? DirectMoveSpeedOverrideMps;
        public float? DirectSpinRateOverrideRadS;

        // Reserved external MCU torque override (null = use built-in direct-drive + passive suspension)
        public double[]? ExternalJointTorquesNm;
        public CancellationToken HardwareOwner;

        // Layer 4 circuit-breaker last safe snapshot
        public double[] SafeQpos = [];
        public bool HasSafeSnapshot;
    }

    private readonly object _sync = new();
    private nint _model;
    private nint _data;
    private bool _disposed;

    private readonly long _nq;
    private readonly long _nu;
    private readonly long _nbody;

    private readonly RobotSlotBinding[] _pool = new RobotSlotBinding[MujocoModelBuilder.MaxRobotSlots];
    private readonly Dictionary<RobotSlotId, RobotSlotBinding> _activeBySlot = new();
    private readonly Dictionary<int, RobotSlotBinding> _bodyIdToBinding = new();
    private readonly HashSet<int> _redBaseGeomIds = [];
    private readonly HashSet<int> _blueBaseGeomIds = [];
    private readonly HashSet<int> _redOutpostGeomIds = [];
    private readonly HashSet<int> _blueOutpostGeomIds = [];
    private readonly HashSet<int> _dynamicPropBodies = [];

    private long _totalSubsteps;
    private double _lastStepMs;
    private double _stepMsAccum;
    private int _antiClipPushCount;
    private int _circuitBreakerTrips;

    public ArenaMapId MapId { get; }
    public string ArenaId { get; }
    public bool LoadedFromCache { get; }
    public double LoadDurationMs { get; }
    public string? MjbCachePath { get; }
    public string SourceSha256 { get; }
    public float PlayableMinX { get; }
    public float PlayableMaxX { get; }
    public float PlayableMinZ { get; }
    public float PlayableMaxZ { get; }
    public float DefaultFloorY { get; }
    public bool IsInfinite { get; }

    public int AntiClipPushCount => _antiClipPushCount;
    public double PeakLegPenetrationM { get; private set; }
    public int CircuitBreakerTrips => _circuitBreakerTrips;

    internal MujocoArenaPhysicsWorld(MujocoLoadedModel loaded, IReadOnlyList<RobotPackageDescriptor> packages)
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
        LoadedFromCache = loaded.LoadedFromCache;
        LoadDurationMs = loaded.LoadDurationMs;
        MjbCachePath = loaded.MjbCachePath;
        SourceSha256 = loaded.SourceSha256;

        (PlayableMinX, PlayableMaxX, PlayableMinZ, PlayableMaxZ, DefaultFloorY, IsInfinite) = MapId switch
        {
            ArenaMapId.Arena1v1 => (-2.46f, 2.46f, -2.46f, 2.46f, 0f, false),
            ArenaMapId.Arena3v3 => (-5.96f, 5.96f, -3.96f, 3.96f, 0f, false),
            ArenaMapId.LabFlat => (-100000f, 100000f, -100000f, 100000f, 0f, true),
            _ => (-13.94f, 13.94f, -7.44f, 7.44f, -0.001f, false)
        };

        _nq = MujocoNative.ReadInt64(_model, MujocoNative.OffModelNq);
        _nu = MujocoNative.ReadInt64(_model, MujocoNative.OffModelNu);
        _nbody = MujocoNative.ReadInt64(_model, MujocoNative.OffModelNBody);

        // Ensure runtime timestep matches our 400 Hz substep
        MujocoNative.WriteDouble(_model, MujocoNative.OffModelOptTimestep, PhysicsSubstepSec);

        try
        {
            BindRobotPool(packages);
            BindPropGeometries();
            MujocoNative.mj_resetData(_model, _data);
            RestorePropJoints(MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQpos),
                MujocoNative.ReadDoublePtr(_data, MujocoNative.OffDataQvel));
            ParkAllSlotsUnlocked();
            MujocoNative.mj_forward(_model, _data);
        }
        catch
        {
            Dispose();
            throw;
        }
    }

    public RobotPackageDescriptor PackageFor(RobotSlotId slot)
    {
        int index = Array.IndexOf(Slots, slot);
        return index >= 0 ? _pool[index].Package : throw new ArgumentOutOfRangeException(nameof(slot));
    }

    public static MujocoArenaPhysicsWorld LoadForRoom(ArenaMapId mapId, AssetSlotPaths? assets,
        string? cacheDir, SimulationConfig config)
    {
        if (assets is null && config.SlotVehicles is null && config.SelectedVehiclePackageId == RobotVehicleCatalog.DefaultPackageId)
            return LoadForArena(mapId, null, cacheDir);
        assets ??= AssetSlotLocator.Discover();
        var catalog = RobotVehicleCatalog.For(assets);
        var packages = Slots.Select(slot => catalog.Get(config.VehicleFor(slot)).Descriptor).ToArray();
        var loaded = MujocoModelBuilder.LoadComposite(mapId, assets.GetArenaPhysicsXmlPath(mapId),
            packages.Select(package => package.PhysicsFile).ToArray(), cacheDir);
        return new MujocoArenaPhysicsWorld(loaded, packages);
    }

    public static MujocoArenaPhysicsWorld LoadForArena(ArenaMapId mapId, AssetSlotPaths? assets,
        string? cacheDir = null, RobotPackageDescriptor? package = null)
    {
        package ??= assets is null ? RobotPackageDescriptor.DefaultWheelLeg : RobotPackageLoader.LoadProfile(assets, null);
        var loaded = MujocoModelBuilder.LoadOrCompileArena(mapId, assets?.GetArenaPhysicsXmlPath(mapId), package.PhysicsFile, cacheDir);
        return new MujocoArenaPhysicsWorld(loaded, Enumerable.Repeat(package, Slots.Length).ToArray());
    }

    public static MujocoArenaPhysicsWorld CreateFlatForTests(string? robotXmlPath = null, string? cacheDir = null,
        RobotPackageDescriptor? package = null)
    {
        var loaded = MujocoModelBuilder.LoadOrCompileArena(ArenaMapId.LabFlat, null, robotXmlPath ?? package?.PhysicsFile, cacheDir);
        return new MujocoArenaPhysicsWorld(loaded, Enumerable.Repeat(package ?? RobotPackageDescriptor.DefaultWheelLeg, Slots.Length).ToArray());
    }

    private void BindRobotPool(IReadOnlyList<RobotPackageDescriptor> packages)
    {
        var jntQpos = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntQposAdr);
        var jntDof = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntDofAdr);
        var bodyMass = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelBodyMass);

        int BodyId(string name) => MujocoNative.mj_name2id(_model, MujocoNative.ObjBody, name);
        int JntId(string name) => MujocoNative.mj_name2id(_model, MujocoNative.ObjJoint, name);
        var bodyRoot = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelBodyRootId);
        var bodyParent = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelBodyParentId);
        var bodyPos = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelBodyPos);
        var jointBody = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelJntBodyId);
        var jointAxis = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelJntAxis);
        var transmissions = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelActuatorTrnId);
        var stiffness = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelTendonStiffness);
        var damping = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelTendonDamping);

        for (var i = 0; i < _pool.Length; i++)
        {
            var package = packages[i];
            var names = package.SyncJoints;
            var wheelNames = package.Kinematics.WheelJoints;
            var p = $"r{i}_";
            var b = new RobotSlotBinding(package)
            {
                PoolIndex = i,
                BaseBodyId = BodyId(p + "base_link"),
                PowerControl = package.DirectDrive.EffectivePowerLimit
            };
            if (b.BaseBodyId < 0) throw new InvalidDataException($"{package.ProfileId}: missing {p}base_link");

            void BindJoint(string name, out int qAdr, out int dAdr)
            {
                var id = JntId(p + name);
                if (id < 0) throw new InvalidOperationException($"Missing MuJoCo joint '{p}{name}' in compiled arena '{ArenaId}'.");
                qAdr = jntQpos[id];
                dAdr = jntDof[id];
            }

            b.TreeId = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelBodyTreeId)[b.BaseBodyId];
            BindJoint("root_free", out b.RootQposAdr, out b.RootDofAdr);
            b.YawInertiaKgM2 = MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelDofM0)[b.RootDofAdr + 5];
            b.RenderBodies.Add("base_link", b.BaseBodyId);
            b.SyncQpos = new int[names.Count];
            b.SyncDof = new int[names.Count];
            b.Actuators = new int[names.Count];
            Array.Fill(b.Actuators, -1);
            for (int k = 0; k < names.Count; k++)
            {
                BindJoint(names[k], out b.SyncQpos[k], out b.SyncDof[k]);
                int joint = JntId(p + names[k]);
                int body = jointBody[joint];
                var link = Marshal.PtrToStringUTF8(MujocoNative.mj_id2name(_model, MujocoNative.ObjBody, body));
                if (link != null && link.StartsWith(p, StringComparison.Ordinal))
                    b.RenderBodies[link[p.Length..]] = body;
                for (int a = 0; a < _nu; a++)
                    if (transmissions[2 * a] == joint) { b.Actuators[k] = a; break; }
            }
            int Act(string name)
            {
                int joint = JntId(p + name);
                var index = joint < 0 ? -1 : Array.IndexOf(b.SyncQpos, jntQpos[joint]);
                if (index < 0 || b.Actuators[index] < 0)
                    throw new InvalidOperationException($"Missing MuJoCo actuator for '{p}{name}' in compiled arena '{ArenaId}'.");
                return b.Actuators[index];
            }
            if (package.Kinematics.HasLegs)
            {
                var left = package.Kinematics.Legs[0].Joints;
                var right = package.Kinematics.Legs[1].Joints;
                BindJoint(left[0], out b.LeftHipQposAdr, out b.LeftHipDofAdr);
                BindJoint(left[1], out b.LeftKneeQposAdr, out b.LeftKneeDofAdr);
                BindJoint(right[0], out b.RightHipQposAdr, out b.RightHipDofAdr);
                BindJoint(right[1], out b.RightKneeQposAdr, out b.RightKneeDofAdr);
                b.LeftHipActId = Act(left[0]);
                b.LeftKneeActId = Act(left[1]);
                b.RightHipActId = Act(right[0]);
                b.RightKneeActId = Act(right[1]);
                b.LeftThighBodyId = jointBody[JntId(p + left[0])];
                b.LeftCalfBodyId = jointBody[JntId(p + left[1])];
                b.RightThighBodyId = jointBody[JntId(p + right[0])];
                b.RightCalfBodyId = jointBody[JntId(p + right[1])];
                foreach (var leg in package.Kinematics.Legs)
                {
                    if (leg.Tendon is null) continue;
                    int id = MujocoNative.mj_name2id(_model, MujocoNative.ObjTendon, p + leg.Tendon);
                    if (id < 0) continue;
                    b.Springs.Add((id, stiffness[id], damping[id]));
                    stiffness[id] = damping[id] = 0; // Direct stance PD already compensates for gravity.
                }
            }
            string yaw = package.YawJoint;
            string pitch = package.PitchJoint;
            BindJoint(yaw, out b.GimbalYawQposAdr, out b.GimbalYawDofAdr);
            BindJoint(pitch, out b.GimbalPitchQposAdr, out b.GimbalPitchDofAdr);
            b.GimbalYawActId = Act(yaw);
            b.GimbalPitchActId = Act(pitch);
            b.PitchBodyId = jointBody[JntId(p + pitch)];
            if (b.FoldGeometry is { } fold)
            {
                b.YawBodyId = jointBody[JntId(p + yaw)];
                BindJoint(fold.SmallYawJoint, out b.SmallYawQpos, out var yaw2);
                BindJoint(fold.PitchJoint, out b.FoldPitchQpos, out var pitch1);
                BindJoint(fold.FollowerJoint, out b.FollowerQpos, out var uwb);
                b.FoldDofs = [yaw2, pitch1, uwb, b.GimbalPitchDofAdr, b.GimbalYawDofAdr];
                b.FoldArmatures = b.FoldDofs.Select(dof =>
                    MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelDofArmature)[dof]).ToArray();
            }
            b.WheelBodies = new int[wheelNames.Length];
            b.Wheels = new WheelDrive[wheelNames.Length];
            for (int k = 0; k < wheelNames.Length; k++)
            {
                int id = JntId(p + wheelNames[k]);
                if (id < 0) throw new InvalidDataException($"{package.ProfileId}: missing wheel {wheelNames[k]}");
                int body = jointBody[id];
                b.WheelBodies[k] = body;
                double x = 0, y = 0;
                for (int ancestor = body; ancestor > b.BaseBodyId; ancestor = bodyParent[ancestor])
                {
                    x += bodyPos[3 * ancestor];
                    y += bodyPos[3 * ancestor + 1];
                }
                double axisX = jointAxis[id * 3], axisY = jointAxis[id * 3 + 1];
                b.Wheels[k] = new(Act(wheelNames[k]), jntDof[id], axisY, -axisX, -y * axisY - x * axisX);
            }
            if (package.Kinematics.HasLegs)
            {
                LegJoint Leg(int dof, int actuator, bool wheel = false) => new(dof, actuator, wheel,
                    MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelDofArmature)[dof],
                    MujocoNative.ReadDoublePtr(_model, MujocoNative.OffModelDofDamping)[dof],
                    MujocoNative.ReadBytePtr(_model, MujocoNative.OffModelActuatorCtrlLimited)[actuator]);
                b.LegJoints =
                [
                    Leg(b.LeftHipDofAdr, b.LeftHipActId), Leg(b.RightHipDofAdr, b.RightHipActId),
                    Leg(b.LeftKneeDofAdr, b.LeftKneeActId), Leg(b.RightKneeDofAdr, b.RightKneeActId),
                    Leg(b.Wheels[0].Dof, b.Wheels[0].Actuator, true), Leg(b.Wheels[1].Dof, b.Wheels[1].Actuator, true)
                ];
            }
            double massSum = 0;
            for (int bid = b.BaseBodyId; bid < _nbody && bodyRoot[bid] == b.BaseBodyId; bid++)
            {
                b.OwnedBodyIds.Add(bid);
                _bodyIdToBinding[bid] = b;
                massSum += bodyMass[bid];
            }
            b.TotalMassKg = (float)Math.Max(10.0, massSum);

            var ngeom = MujocoNative.ReadInt64(_model, MujocoNative.OffModelNGeom);
            var geomBody = MujocoNative.ReadInt32Ptr(_model, MujocoNative.OffModelGeomBodyId);
            var rayProxy = MujocoNative.mj_name2id(_model, MujocoNative.ObjGeom, p + "chassis_ray");
            for (var g = 0; g < ngeom; g++)
            {
                if (g == rayProxy || !b.OwnedBodyIds.Contains(geomBody[g])) continue;
                b.OwnedGeomIds.Add(g);
                if (b.WheelBodies.Contains(geomBody[g]))
                    b.Treads.Add(g);
                else if (b.WheelBodies.Contains(bodyParent[geomBody[g]]))
                {
                    b.HasRollerContacts = true;
                    b.Treads.Add(g);
                }
            }
            _pool[i] = b;
        }
        // Robot subtrees are appended contiguously after all arena joints.
        for (int i = 0; i < _pool.Length; i++)
        {
            int end = i + 1 < _pool.Length ? _pool[i + 1].RootQposAdr : checked((int)_nq);
            _pool[i].SafeQpos = new double[end - _pool[i].RootQposAdr];
        }
    }

    private void BindPropGeometries()
    {
        BindPropJoints();
        void CacheGeom(HashSet<int> set, string geomName)
        {
            var gid = MujocoNative.mj_name2id(_model, MujocoNative.ObjGeom, geomName);
            if (gid >= 0) set.Add(gid);
        }

        foreach (var name in new[] { "prop_base_red_core", "prop_base_red_shaft_ray", "prop_base_red_petal_0_geom", "prop_base_red_petal_1_geom", "prop_base_red_petal_2_geom" })
            CacheGeom(_redBaseGeomIds, name);
        foreach (var name in new[] { "prop_base_blue_core", "prop_base_blue_shaft_ray", "prop_base_blue_petal_0_geom", "prop_base_blue_petal_1_geom", "prop_base_blue_petal_2_geom" })
            CacheGeom(_blueBaseGeomIds, name);
        foreach (var name in new[] { "prop_outpost_red_pillar", "prop_outpost_red_shaft_ray", "prop_outpost_red_arm_0", "prop_outpost_red_arm_1", "prop_outpost_red_arm_2" })
            CacheGeom(_redOutpostGeomIds, name);
        foreach (var name in new[] { "prop_outpost_blue_pillar", "prop_outpost_blue_shaft_ray", "prop_outpost_blue_arm_0", "prop_outpost_blue_arm_1", "prop_outpost_blue_arm_2" })
            CacheGeom(_blueOutpostGeomIds, name);
    }

    public bool IsTargetPropGeom(int geomId, uint targetId) => targetId switch
    {
        10 => _redBaseGeomIds.Contains(geomId),
        110 => _blueBaseGeomIds.Contains(geomId),
        11 => _redOutpostGeomIds.Contains(geomId),
        111 => _blueOutpostGeomIds.Contains(geomId),
        _ => false
    };

    public PhysicsStepMetrics GetMetrics()
    {
        lock (_sync)
        {
            var ncon = _disposed ? 0 : MujocoNative.ReadInt32(_data, MujocoNative.OffDataNCon);
            return new PhysicsStepMetrics(
                LastStepMs: _lastStepMs,
                MeanStepMs: _totalSubsteps > 0 ? _stepMsAccum / _totalSubsteps : 0.0,
                TotalSubsteps: _totalSubsteps,
                ActiveRobotCount: _activeBySlot.Count,
                ActiveContactCount: ncon,
                AntiClipPushCount: _antiClipPushCount,
                CircuitBreakerTrips: _circuitBreakerTrips);
        }
    }

    private static float WrapAngleRad(float rad)
    {
        while (rad > MathF.PI) rad -= 2f * MathF.PI;
        while (rad < -MathF.PI) rad += 2f * MathF.PI;
        return rad;
    }

    public void Dispose()
    {
        lock (_sync)
        {
            if (_disposed) return;
            _disposed = true;
            foreach (var stream in _lidars.ToArray()) stream.Dispose();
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

// All three vectors are in the official Z-up frame. The linkage keeps its measured
// fold angle while the aiming solver samples candidate first-axis yaw angles.
public readonly record struct GimbalPivots(Vector3 YawOrigin, Vector3 YawAxis, Vector3 PitchOrigin, float YawRad)
{
    public Vector3 PitchAt(float yaw) => YawOrigin + Vector3.Transform(PitchOrigin - YawOrigin,
        Quaternion.CreateFromAxisAngle(YawAxis, yaw - YawRad));
}

public readonly record struct MujocoRobotState(
    Vector3 FootPosition,
    Vector3 ChassisBaseLinkPos,
    Vector3 Velocity,
    float ChassisYawRad,
    float ChassisPitchRad,
    float ChassisRollRad,
    float ChassisYawRateRadS,
    float GimbalWorldYawRad,
    float GimbalPitchRad,
    float LeftHipRad,
    float LeftKneeRad,
    float RightHipRad,
    float RightKneeRad,
    bool IsGrounded,
    bool HitWallLastStep,
    bool IsSpinning,
    int SpinDirection,
    PowerControlProfile PowerControl,
    bool LowProfile = false)
{
    public GimbalPivots? Pivots { get; init; }
    public RobotPackageDescriptor? Package { get; init; }
}
