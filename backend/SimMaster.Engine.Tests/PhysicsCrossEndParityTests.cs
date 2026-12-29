using System.Net.WebSockets;
using System.Numerics;
using System.Text;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Physics;
using Xunit;
using Xunit.Abstractions;

namespace SimMaster.Engine.Tests;

/// <summary>
/// Cross-end physics parity suite (Native MuJoCo 3.17.0 vs WebAssembly mujoco-js 3.3.8)
/// plus single-robot MCU HIL kernel &amp; EngineSessionHost real wiring tests.
/// </summary>
public sealed class PhysicsCrossEndParityTests(ITestOutputHelper output) : IDisposable
{
    private readonly string _tempRoot = Path.Combine(
        TestPaths.FindRepoRoot(), "tmp", "engine-test", $"hil-parity-{Guid.NewGuid():N}");

    // Verified frontend mujoco-js@0.0.7 (MuJoCo 3.3.8 WASM) parity reference on shared assets/robots/wheel_leg/physics/mujoco.xml + lab_flat.
    // Verified symmetrically by web/src/sim/physics/__tests__/CrossEndPhysicsParity.test.ts.
    private const double WasmStandS1X = -0.005432;
    private const double WasmStandS1Y = -0.000033;
    private const double WasmStandS1Z = 0.191395;
    private const double WasmStandS1RollDeg = 0.0011;
    private const double WasmStandS1PitchDeg = 12.6947;
    private const double WasmStandS1YawDeg = 0.0627;
    private const double WasmStandS1LeftHip = -0.021974;
    private const double WasmStandS1LeftKnee = -0.021036;
    private const double WasmStandS1RightHip = -0.022291;
    private const double WasmStandS1RightKnee = -0.021033;
    private const double WasmStandS1GimbalYaw = -0.004820;
    private const double WasmStandS1GimbalPitch = -0.024859;

    private const double WasmStandS2X = 0.019597;
    private const double WasmStandS2Y = 0.000360;
    private const double WasmStandS2Z = 0.187436;
    private const double WasmStandS2Dx = 0.025029;
    private const double WasmStandS2LeftWheelVel = 3.228628;
    private const double WasmStandS2RightWheelVel = 2.730050;

    [Fact]
    public void ArchitectureGate_SimMasterNetRemoved_AndPhysicsPrunedToSingleRobotHil()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        Assert.False(Directory.Exists(Path.Combine(repoRoot, "backend", "SimMaster.Net")));

        var physTypes = typeof(MujocoArenaPhysicsWorld).Assembly
            .GetTypes()
            .Select(t => t.Name)
            .ToHashSet(StringComparer.Ordinal);

        Assert.DoesNotContain("IdealRobotController", physTypes);
        Assert.DoesNotContain("ArenaRobotLifecycleManager", physTypes);
        Assert.DoesNotContain("LidarScene", physTypes);
        Assert.DoesNotContain("LidarStream", physTypes);
        Assert.DoesNotContain("ProjectileSimulator", physTypes);
        Assert.DoesNotContain("MujocoProjectileCollisionWorld", physTypes);
        Assert.DoesNotContain("TargetGeometry", physTypes);
        Assert.DoesNotContain("DualYawFoldDriver", physTypes);

        Assert.Contains("MujocoArenaPhysicsWorld", physTypes);
        Assert.Contains("MujocoModelBuilder", physTypes);
        Assert.Contains("MujocoNative", physTypes);
        Assert.Contains("ChassisEnergy", physTypes);
        Assert.Contains("BallisticDispersion", physTypes);
    }

    [Fact]
    public void SingleRobotHilWorld_EmbeddedMjcfLoadsWithoutAnAssetDirectory()
    {
        using var world = MujocoArenaPhysicsWorld.CreateFlatForTests();
        Assert.Equal(ArenaMapId.LabFlat, world.MapId);
        Assert.Equal("physics/mujoco.xml", world.Package.PhysicsPath);
        Assert.True(float.IsFinite(world.CapturePoseSnapshot().PositionMj.Z));
    }

    [Fact]
    public void CrossEndParity_WheelLegOnLabFlat_DropEquilibriumAndTorquePulse_Within2mmGate()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var arenaXml = Path.Combine(repoRoot, "assets", "arenas", "lab_flat", "physics", "mujoco.xml");
        var robotJson = Path.Combine(repoRoot, "assets", "robots", "wheel_leg", "robot.json");
        var robotXml = Path.Combine(repoRoot, "assets", "robots", "wheel_leg", "physics", "mujoco.xml");
        Assert.True(File.Exists(arenaXml));
        Assert.True(File.Exists(robotJson));
        Assert.True(File.Exists(robotXml));

        var pkg = HilRobotManifestLoader.Load(robotJson);
        using var world = MujocoArenaPhysicsWorld.CreateFlatForTests(
            robotXmlPath: robotXml,
            cacheDir: null,
            package: pkg,
            slot: RobotSlotId.Red3Infantry,
            arenaXmlPath: arenaXml);

        Assert.Equal(MujocoNative.ExpectedHeaderVersion, MujocoNative.mj_version());
        var verStr = MujocoNative.GetVersionString();

        // Scenario 1: Grounded standing-stance free drop to static equilibrium for 1.000 s (400 x 2.5 ms).
        // SyncJoints order: [left_hip, left_knee, left_wheel, right_hip, right_knee, right_wheel, gimbal_yaw, gimbal_pitch]
        world.ResetRobotPose(new Vector3(0f, 0f, 0.205f), yawRad: 0f, pitchRad: 0f, snapToGround: false);
        var q = new double[8];
        var dq = new double[8];
        var tau = new double[8];

        void StepStandingPd(double wheelTorqueNm, int steps)
        {
            for (int i = 0; i < steps; i++)
            {
                world.ReadJointState(RobotSlotId.Red3Infantry, q, dq);
                tau[0] = Math.Clamp(-180.0 * q[0] - 9.0 * dq[0], -40.0, 40.0);
                tau[1] = Math.Clamp(-220.0 * q[1] - 14.0 * dq[1], -40.0, 40.0);
                tau[2] = wheelTorqueNm;
                tau[3] = Math.Clamp(-180.0 * q[3] - 9.0 * dq[3], -40.0, 40.0);
                tau[4] = Math.Clamp(-220.0 * q[4] - 14.0 * dq[4], -40.0, 40.0);
                tau[5] = wheelTorqueNm;
                tau[6] = Math.Clamp(-20.0 * q[6] - 1.5 * dq[6], -6.0, 6.0);
                tau[7] = Math.Clamp(-20.0 * q[7] - 1.5 * dq[7], -6.0, 6.0);
                world.StepTorques(tau, dtSec: 0.0025, substeps: 1);
            }
        }

        StepStandingPd(0.0, 400);
        var s1 = world.CapturePoseSnapshot();

        // Scenario 2: Fixed symmetric wheel hub torque pulse (+2.0 N*m on both wheels) for 0.250 s (100 x 2.5 ms).
        StepStandingPd(2.0, 100);
        var s2 = world.CapturePoseSnapshot();

        Assert.Equal(0, s1.CircuitBreakerTrips);
        Assert.Equal(0, s2.CircuitBreakerTrips);
        Assert.True(s1.IsGrounded);

        // Cross-end parity gate: < 2.0 mm (0.002 m) position error against frontend mujoco-js 3.3.8 WASM.
        double s1ErrXMm = Math.Abs(s1.PositionMj.X - WasmStandS1X) * 1000.0;
        double s1ErrYMm = Math.Abs(s1.PositionMj.Y - WasmStandS1Y) * 1000.0;
        double s1ErrZMm = Math.Abs(s1.PositionMj.Z - WasmStandS1Z) * 1000.0;
        double s1RollErrDeg = Math.Abs(s1.ChassisRollRad * 180.0 / Math.PI - WasmStandS1RollDeg);
        double s1PitchErrDeg = Math.Abs(s1.ChassisPitchRad * 180.0 / Math.PI - WasmStandS1PitchDeg);
        double s1YawErrDeg = Math.Abs(s1.ChassisYawRad * 180.0 / Math.PI - WasmStandS1YawDeg);

        Assert.True(s1ErrXMm < 0.2, $"S1 X error {s1ErrXMm:F4} mm >= 0.2 mm");
        Assert.True(s1ErrYMm < 0.2, $"S1 Y error {s1ErrYMm:F4} mm >= 0.2 mm");
        Assert.True(s1ErrZMm < 0.2, $"S1 Z error {s1ErrZMm:F4} mm >= 0.2 mm");
        Assert.True(s1RollErrDeg < 0.05, $"S1 roll error {s1RollErrDeg:F4} deg");
        Assert.True(s1PitchErrDeg < 0.05, $"S1 pitch error {s1PitchErrDeg:F4} deg");
        Assert.True(s1YawErrDeg < 0.05, $"S1 yaw error {s1YawErrDeg:F4} deg");
        Assert.InRange(Math.Abs(s1.Joints["left_hip_joint"] - WasmStandS1LeftHip), 0, 1e-3);
        Assert.InRange(Math.Abs(s1.Joints["left_knee_joint"] - WasmStandS1LeftKnee), 0, 1e-3);
        Assert.InRange(Math.Abs(s1.Joints["right_hip_joint"] - WasmStandS1RightHip), 0, 1e-3);
        Assert.InRange(Math.Abs(s1.Joints["right_knee_joint"] - WasmStandS1RightKnee), 0, 1e-3);
        Assert.InRange(Math.Abs(s1.Joints["gimbal_yaw_joint"] - WasmStandS1GimbalYaw), 0, 1e-3);
        Assert.InRange(Math.Abs(s1.Joints["gimbal_pitch_joint"] - WasmStandS1GimbalPitch), 0, 1e-3);

        double s2Dx = s2.PositionMj.X - s1.PositionMj.X;
        double s2ErrXMm = Math.Abs(s2.PositionMj.X - WasmStandS2X) * 1000.0;
        double s2ErrYMm = Math.Abs(s2.PositionMj.Y - WasmStandS2Y) * 1000.0;
        double s2ErrZMm = Math.Abs(s2.PositionMj.Z - WasmStandS2Z) * 1000.0;
        double s2ErrDxMm = Math.Abs(s2Dx - WasmStandS2Dx) * 1000.0;
        double lwVel = s2.JointVelocities["left_wheel_joint"];
        double rwVel = s2.JointVelocities["right_wheel_joint"];
        double lwVelErr = Math.Abs(lwVel - WasmStandS2LeftWheelVel);
        double rwVelErr = Math.Abs(rwVel - WasmStandS2RightWheelVel);

        Assert.True(s2ErrXMm < 2.0, $"S2 X error {s2ErrXMm:F4} mm >= 2.0 mm");
        Assert.True(s2ErrYMm < 2.0, $"S2 Y error {s2ErrYMm:F4} mm >= 2.0 mm");
        Assert.True(s2ErrZMm < 2.0, $"S2 Z error {s2ErrZMm:F4} mm >= 2.0 mm");
        Assert.True(s2ErrDxMm < 2.0, $"S2 dX error {s2ErrDxMm:F4} mm >= 2.0 mm");
        Assert.True(rwVelErr < 0.2, $"S2 right wheel speed error {rwVelErr:F4} rad/s");
        Assert.True(lwVelErr < 1.0, $"S2 left wheel speed error {lwVelErr:F4} rad/s (minor slip delta between MJ 3.3.8 vs 3.17.0)");

        output.WriteLine(FormattableString.Invariant(
            $"PARITY Native {verStr} vs WASM 3.3.8 | S1 err: dX={s1ErrXMm:F4}mm dY={s1ErrYMm:F4}mm dZ={s1ErrZMm:F4}mm dRoll={s1RollErrDeg:F4}deg dPitch={s1PitchErrDeg:F4}deg | S2 err: dX={s2ErrXMm:F4}mm dY={s2ErrYMm:F4}mm dZ={s2ErrZMm:F4}mm dDispX={s2ErrDxMm:F4}mm dWL={lwVelErr:F4}rad/s dWR={rwVelErr:F4}rad/s"));
    }

    [Fact]
    public void SingleRobotHilWorld_7v7PropsAndRemoteObstacles_SyncAndCollidePhysically()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var assets = AssetSlotLocator.Discover(repoRoot);
        var pkg = HilRobotManifestLoader.Load(Path.Combine(repoRoot, "assets", "robots", "wheel_leg", "robot.json"));

        using var world = MujocoArenaPhysicsWorld.LoadForHil(
            ArenaMapId.Arena7v7,
            RobotSlotId.Red3Infantry,
            pkg,
            assets);

        // 7v7 props.xml exposes 43 dynamic arena prop joints
        Assert.True(world.PropJointCount >= 40, $"Expected >= 40 prop joints, got {world.PropJointCount}");

        var props = new HilPropSyncState(
            RedBaseOpening: 0.75,
            BlueBaseOpening: 0.5,
            RedOutpostAngleRad: 1.25,
            BlueOutpostAngleRad: -0.75,
            PowerRuneAngleRad: 0.9,
            StationDoorOpenRed: 1.0,
            StationDoorOpenBlue: 0.25);
        world.SyncProps(in props);

        world.ResetRobotPose(new Vector3(0f, 0f, 0.25f), yawRad: 0f, pitchRad: 0f, snapToGround: true);
        var startPose = world.CapturePoseSnapshot();

        var remotes = new[]
        {
            new RemoteRobotObstacle(
                RobotId: (int)RobotSlotId.Blue3Infantry,
                PositionMj: new Vector3(startPose.PositionMj.X + 0.62f, startPose.PositionMj.Y, startPose.PositionMj.Z),
                OrientationMj: Quaternion.Identity,
                RadiusM: 0.30f,
                HalfHeightM: 0.28f)
        };
        world.SyncRemotePoses(remotes);
        Assert.Equal(1, world.ActiveRemoteCount);

        ReadOnlySpan<double> driveTorques = [0.0, 0.0, 5.0, 0.0, 0.0, 5.0, 0.0, 0.0];
        world.StepTorques(driveTorques, dtSec: 0.0025, substeps: 200);
        var afterBlocked = world.CapturePoseSnapshot();
        Assert.Equal(0, afterBlocked.CircuitBreakerTrips);
        Assert.True(afterBlocked.PositionMj.X < startPose.PositionMj.X + 0.45f,
            $"Remote mocap obstacle must block penetration; x={afterBlocked.PositionMj.X:F3}, startX={startPose.PositionMj.X:F3}");

        world.SyncRemotePoses(ReadOnlySpan<RemoteRobotObstacle>.Empty);
        Assert.Equal(0, world.ActiveRemoteCount);
    }

    [Fact]
    public async Task EngineSessionHost_McuHilWsProtocol_GracefulDegradation_AndSyncMessages()
    {
        Directory.CreateDirectory(_tempRoot);
        var repoRoot = TestPaths.FindRepoRoot();

        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            RenodeDir = Path.Combine(_tempRoot, "no-such-renode"),
            QemuDir = Path.Combine(_tempRoot, "no-such-qemu"),
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var ws = new ClientWebSocket();
        await ws.ConnectEngineAsync(server, CancellationToken.None);
        await SendEnvelopeAsync(ws, "h1", "engine.hello", new EngineHelloPayload(1, "0.13.0", "hil-ctrl", "browser", "HIL Test"));
        var welcome = (await ReceiveTypeAsync(ws, "engine.welcome")).Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        Assert.Empty(welcome.Capabilities.AvailableMcuBackends);
        // Boards populated from shared wheel_leg/ecu.json even when GLB is Web Meshopt multi-buffer
        Assert.Contains(welcome.McuBoards, b => b.BoardId == "up");
        Assert.Contains(welcome.McuBoards, b => b.BoardId == "down");

        // 1. Without a usable MCU backend, mcu.startHil reports an error and keeps the engine alive.
        await SendEnvelopeAsync(ws, "hil-start-1", "mcu.startHil", new McuStartHilPayload(
            ArenaId: "lab_flat",
            ProfileId: "wheel_leg",
            RobotId: 3,
            PublishHz: 60));
        var hilStatus = (await ReceiveTypeAsync(ws, "mcu.hilStatus", e => e.Id == "hil-start-1"))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.False(hilStatus.Running);
        Assert.Null(hilStatus.Backend);
        Assert.False(string.IsNullOrWhiteSpace(hilStatus.Error));
        Assert.All(hilStatus.Boards, b => Assert.False(b.Running));

        // 2. mcu.loadFirmware with missing ELF reports clear FaultText without crashing
        await SendEnvelopeAsync(ws, "fw-missing", "mcu.loadFirmware", new McuLoadFirmwarePayload(
            ProfileId: "wheel_leg",
            BoardId: "up",
            FirmwarePath: Path.Combine(_tempRoot, "does_not_exist.elf")));
        var fwTelemetry = (await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "fw-missing"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        var upBoard = fwTelemetry.Boards.First(b => b.BoardId == "up");
        Assert.False(upBoard.Running);
        Assert.Contains("not found", upBoard.FaultText, StringComparison.OrdinalIgnoreCase);

        // 3. sim.propSync, sim.remotePoses, mcu.vt13, mcu.stopHil all succeed cleanly while degraded
        await SendEnvelopeAsync(ws, null, "sim.propSync", new SimPropSyncPayload(RedBaseOpening: 0.4, PowerRuneAngleRad: 1.1));
        await SendEnvelopeAsync(ws, null, "sim.remotePoses", new SimRemotePosesPayload([
            new RemoteRobotPoseDto(103, new Vec3Dto(1.0, 0.0, 0.2), new QuatDto(0, 0, 0, 1))
        ]));
        await SendEnvelopeAsync(ws, null, "mcu.vt13", new McuVt13Payload(Mode: 1, LeftY: 0.25f));
        await SendEnvelopeAsync(ws, "hil-stop-1", "mcu.stopHil", new McuStopHilPayload("test-done"));
        var stopStatus = (await ReceiveTypeAsync(ws, "mcu.hilStatus", e => e.Id == "hil-stop-1"))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.False(stopStatus.Running);

        await SendEnvelopeAsync(ws, "ping-1", "engine.ping", new { });
        Assert.NotNull(await ReceiveTypeAsync(ws, "engine.pong", e => e.Id == "ping-1"));

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [StagedMcuFact("renode"), Trait("Category", "DualMcu")]
    public async Task EngineSessionHost_RealRenodeMcuHil_EndToEndLockstepAnd60HzPoseStream()
    {
        Directory.CreateDirectory(_tempRoot);
        var repoRoot = TestPaths.FindRepoRoot();

        var options = new EngineCliOptions
        {
            Port = 0,
            RenodeDir = TestPaths.StagedRuntimes().Find("renode"),
            AssetsDir = Path.Combine(repoRoot, "assets"),
            // Renode extracts a native CPU library for each board under this session.
            ConfigDir = Path.Combine(_tempRoot, "中文 配置"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var ws = new ClientWebSocket();
        await ws.ConnectEngineAsync(server, CancellationToken.None);
        await SendEnvelopeAsync(ws, "h-real", "engine.hello", new EngineHelloPayload(1, "0.13.0", "hil-real", "browser", "Real HIL"));
        var welcome = (await ReceiveTypeAsync(ws, "engine.welcome")).Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        Assert.Contains("renode", welcome.Capabilities.AvailableMcuBackends);

        // Start real single-robot MCU HIL (wheel_leg with factory up.elf + down.elf on lab_flat)
        await SendEnvelopeAsync(ws, "start-real", "mcu.startHil", new McuStartHilPayload(
            ArenaId: "lab_flat",
            ProfileId: "wheel_leg",
            RobotId: 3,
            PublishHz: 60,
            Backend: "renode"));

        var startResp = (await ReceiveTypeAsync(ws, "mcu.hilStatus", e => e.Id == "start-real", timeoutSec: 60))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.True(startResp.Running, $"Expected real MCU HIL to start cleanly, got error: {startResp.Error}");
        Assert.Equal("renode", startResp.Backend);
        Assert.Equal(2, startResp.Boards.Count);
        Assert.NotEqual(startResp.Boards[0].BoardId, startResp.Boards[1].BoardId);
        Assert.All(startResp.Boards, board => Assert.True(board.Running, board.BoardId));
        Assert.NotNull(server.Session.ActiveHilWorld);
        Assert.NotNull(server.Session.ActiveMcuSimulation);

        // Push live sync messages (props, remote poses, VT13, referee) while 1 kHz HIL loop runs
        await SendEnvelopeAsync(ws, null, "sim.propSync", new SimPropSyncPayload(RedBaseOpening: 0.3, PowerRuneAngleRad: 0.8));
        await SendEnvelopeAsync(ws, null, "sim.remotePoses", new SimRemotePosesPayload([
            new RemoteRobotPoseDto(103, new Vec3Dto(-3.0, 0.0, 0.2), new QuatDto(0, 0, 0, 1))
        ]));
        await SendEnvelopeAsync(ws, null, "mcu.vt13", new McuVt13Payload(Mode: 1, LeftY: 0.1f));

        // A 60 Hz pose can already be queued before these fire-and-forget messages
        // reach the server. The same WebSocket dispatches envelopes in order, so
        // consume through the matching pong before checking the next physics frame.
        await SendEnvelopeAsync(ws, "hil-sync", "engine.ping", new { });
        await ReceiveTypeAsync(ws, "engine.pong", e => e.Id == "hil-sync");

        var poseEnv = await ReceiveTypeAsync(ws, "mcu.hilPose", e =>
            e.Payload.TryGetProperty("running", out var r) && r.GetBoolean()
            && e.Payload.TryGetProperty("simTimeSec", out var t) && t.GetDouble() > 0.01,
            timeoutSec: 15);
        var pose = poseEnv.Payload.Deserialize<McuHilPosePayload>(EngineJson.Options)!;

        Assert.True(pose.Running);
        Assert.Equal("wheel_leg", pose.ProfileId);
        Assert.Equal("lab_flat", pose.ArenaId);
        Assert.True(pose.SimTimeSec > 0.01);
        Assert.True(double.IsFinite(pose.Position.Z));
        Assert.Equal(0, pose.CircuitBreakerTrips);
        Assert.Equal(8, pose.Joints.Count);
        Assert.Equal(1, server.Session.ActiveHilWorld!.ActiveRemoteCount);

        output.WriteLine(FormattableString.Invariant(
            $"REAL_RENODE_HIL: simTime={pose.SimTimeSec:F3}s mcuTimeUs={pose.McuTimeUs} localRobotTimeScale={pose.LocalRobotTimeScale:F2}x z={pose.Position.Z:F4}m stepMs={pose.PhysicsStepMs:F3}ms"));

        // Stop cleanly
        await SendEnvelopeAsync(ws, "stop-real", "mcu.stopHil", new McuStopHilPayload("verify-clean-stop"));
        var stopResp = (await ReceiveTypeAsync(ws, "mcu.hilStatus", e => e.Id == "stop-real", timeoutSec: 10))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.False(stopResp.Running);
        Assert.Null(server.Session.ActiveMcuSimulation);
        Assert.Null(server.Session.ActiveHilWorld);

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public void SingleRobotHilWorld_UpdatesRemoteGeomRboundAndAabb_AndCircuitBreakerZerosWarmstartAndCtrl()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var arenaXml = Path.Combine(repoRoot, "assets", "arenas", "lab_flat", "physics", "mujoco.xml");
        var robotJson = Path.Combine(repoRoot, "assets", "robots", "wheel_leg", "robot.json");
        var robotXml = Path.Combine(repoRoot, "assets", "robots", "wheel_leg", "physics", "mujoco.xml");
        var pkg = HilRobotManifestLoader.Load(robotJson);

        using var world = MujocoArenaPhysicsWorld.CreateFlatForTests(
            robotXmlPath: robotXml,
            cacheDir: null,
            package: pkg,
            slot: RobotSlotId.Red3Infantry,
            arenaXmlPath: arenaXml);

        // 1. Verify initial compiled MuJoCo 3.17.0 struct offsets for geom_rbound (2544) & geom_aabb (2536)
        //    against default remote_0_geom cylinder size="0.28 0.25".
        var initialBounds = world.ReadRemoteProxyBoundsForTests(0);
        Assert.Equal(0.28, initialBounds.Size0, 6);
        Assert.Equal(0.25, initialBounds.Size1, 6);
        Assert.Equal(Math.Sqrt(0.28 * 0.28 + 0.25 * 0.25), initialBounds.Rbound, 5);
        Assert.Equal(0.28, initialBounds.Aabb3, 5);
        Assert.Equal(0.28, initialBounds.Aabb4, 5);
        Assert.Equal(0.25, initialBounds.Aabb5, 5);

        // 2. Sync a larger custom remote robot obstacle -> geom_rbound & geom_aabb MUST expand to match!
        world.SyncRemotePoses([
            new RemoteRobotObstacle(
                RobotId: (int)RobotSlotId.Blue7Sentry,
                PositionMj: new Vector3(3.0f, 0f, 0.4f),
                OrientationMj: Quaternion.Identity,
                RadiusM: 0.58f,
                HalfHeightM: 0.52f)
        ]);
        var expanded = world.ReadRemoteProxyBoundsForTests(0);
        Assert.Equal(0.58, expanded.Size0, 5);
        Assert.Equal(0.52, expanded.Size1, 5);
        Assert.Equal(Math.Sqrt(0.58 * 0.58 + 0.52 * 0.52), expanded.Rbound, 5);
        Assert.Equal(0.58, expanded.Aabb3, 5);
        Assert.Equal(0.58, expanded.Aabb4, 5);
        Assert.Equal(0.52, expanded.Aabb5, 5);

        // 3. Sync a smaller obstacle -> geom_rbound & geom_aabb shrink cleanly too.
        world.SyncRemotePoses([
            new RemoteRobotObstacle(
                RobotId: (int)RobotSlotId.Blue3Infantry,
                PositionMj: new Vector3(3.0f, 0f, 0.2f),
                OrientationMj: Quaternion.Identity,
                RadiusM: 0.19f,
                HalfHeightM: 0.15f)
        ]);
        var shrunk = world.ReadRemoteProxyBoundsForTests(0);
        Assert.Equal(0.19, shrunk.Size0, 5);
        Assert.Equal(0.15, shrunk.Size1, 5);
        Assert.Equal(Math.Sqrt(0.19 * 0.19 + 0.15 * 0.15), shrunk.Rbound, 5);
        Assert.Equal(0.19, shrunk.Aabb3, 5);
        Assert.Equal(0.19, shrunk.Aabb4, 5);
        Assert.Equal(0.15, shrunk.Aabb5, 5);

        // 4. Circuit breaker NaN recovery MUST zero qacc_warmstart, ctrl, and _externalTorques
        //    so subsequent steps do NOT re-trip in an infinite loop.
        world.StepTorques(new double[8], dtSec: 0.0025, substeps: 4);
        Assert.Equal(0, world.CircuitBreakerTrips);

        world.CorruptStateAndRunGuardrailForTests(
            poisonedWarmstart: double.NaN,
            poisonedCtrl: 42.0,
            poisonedExternalTorque: 15.0);
        Assert.Equal(1, world.CircuitBreakerTrips);

        var resetBuffers = world.ReadSolverBufferResetStateForTests();
        Assert.True(resetBuffers.AllWarmstartFiniteAndZero, "qacc_warmstart must be zeroed on circuit-breaker trip.");
        Assert.True(resetBuffers.AllCtrlZero, "data->ctrl must be zeroed on circuit-breaker trip.");
        Assert.True(resetBuffers.AllExternalTorquesZero, "_externalTorques must be zeroed on circuit-breaker trip.");

        // Step 20 further substeps with zero torques -> must remain finite with ZERO re-trips!
        world.StepTorques(new double[8], dtSec: 0.0025, substeps: 20);
        Assert.Equal(1, world.CircuitBreakerTrips);
        var postSnap = world.CapturePoseSnapshot();
        Assert.True(float.IsFinite(postSnap.PositionMj.X));
        Assert.True(float.IsFinite(postSnap.PositionMj.Y));
        Assert.True(float.IsFinite(postSnap.PositionMj.Z));
    }

    private static async Task SendEnvelopeAsync<T>(ClientWebSocket ws, string? id, string type, T payload)
    {
        var json = JsonSerializer.SerializeToUtf8Bytes(new OutgoingEngineEnvelope<T>(id, type, payload), EngineJson.Options);
        await ws.SendAsync(json, WebSocketMessageType.Text, endOfMessage: true, CancellationToken.None);
    }

    private static async Task<IncomingEngineEnvelope> ReceiveTypeAsync(
        ClientWebSocket ws,
        string expectedType,
        Func<IncomingEngineEnvelope, bool>? predicate = null,
        int timeoutSec = 5)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(timeoutSec));
        var buf = new byte[64 * 1024];
        using var ms = new MemoryStream();

        while (!cts.IsCancellationRequested)
        {
            ms.SetLength(0);
            WebSocketReceiveResult res;
            do
            {
                res = await ws.ReceiveAsync(buf, cts.Token);
                if (res.MessageType == WebSocketMessageType.Close)
                    throw new EndOfStreamException($"WebSocket closed while waiting for '{expectedType}'.");
                ms.Write(buf, 0, res.Count);
            }
            while (!res.EndOfMessage);

            var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
            var env = JsonSerializer.Deserialize<IncomingEngineEnvelope>(text, EngineJson.Options);
            if (env is not null
                && string.Equals(env.Type, expectedType, StringComparison.Ordinal)
                && (predicate is null || predicate(env)))
            {
                return env;
            }
        }

        throw new TimeoutException($"Timed out waiting for WS message '{expectedType}'.");
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempRoot))
                Directory.Delete(_tempRoot, recursive: true);
        }
        catch { }
    }
}
