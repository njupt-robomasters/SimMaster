using System.Numerics;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using SimMaster.Mcu;
using SimMaster.Physics;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class McuPublicationTests
{
    private static SessionContextSnapshot Context(RobotSlotId slot)
    {
        const ArenaMapId map = ArenaMapId.Arena7v7;
        var dto = McuHilBridgeSupport.CreateDefaultMatchSnapshot(map, "wheel_leg", (int)slot, 5, 7);
        return new(map, "wheel_leg", (int)slot, dto);
    }

    [Fact]
    public void PoseReadersAgreeAtOneMillisecondBoundariesAndAfterReset()
    {
        using var world = MujocoArenaPhysicsWorld.CreateFlatForTests();
        void Check()
        {
            var published = world.CapturePublishedPose();
            var scope = world.CaptureScopePose();
            var referee = world.CaptureRefereePose();
            var full = world.CapturePoseSnapshot();
            Assert.Equal(full.PositionMj, referee.PositionMj);
            Assert.Equal(full.GimbalWorldYawRad, referee.GimbalWorldYawRad);
            Assert.Equal(full.Joints, published.Joints);
            Assert.NotSame(full.Joints, published.Joints);
            Assert.NotEmpty(full.JointVelocities);
            Assert.Empty(published.JointVelocities);
            Assert.Equal(full with { Joints = published.Joints, JointVelocities = published.JointVelocities }, published);
            Assert.Empty(scope.Joints);
            Assert.Empty(scope.JointVelocities);
            Assert.Equal(full with { Joints = scope.Joints, JointVelocities = scope.JointVelocities }, scope);
        }

        var previous = world.CapturePublishedPose();
        var initialJoints = previous.Joints.ToArray();
        var torque = new double[initialJoints.Length];
        torque[^1] = 0.4;
        for (int i = 1; i <= 16; i++)
        {
            world.StepHardware(world.ActiveSlot, torque, previous.SimTimeSec, i * 1000);
            Check();
        }
        world.ResetRobotPose(new Vector3(1, 2, 0.5f), 1.5f, 0.2f, snapToGround: false);
        Check();
        Assert.Equal(initialJoints, previous.Joints.ToArray());
        Assert.NotEqual(previous.PositionMj, world.CaptureRefereePose().PositionMj);
        world.Dispose();
        Assert.Throws<ObjectDisposedException>(() => world.CapturePublishedPose());
        Assert.Throws<ObjectDisposedException>(() => world.CaptureRefereePose());
    }

    [Fact]
    public void CachedRefereeMappingRefreshesSentryPoseAndInputs()
    {
        var ctx = Context(RobotSlotId.Red7Sentry);
        var cache = new RefereeInputCache();
        using var world = MujocoArenaPhysicsWorld.CreateFlatForTests(slot: RobotSlotId.Red7Sentry);
        var prior = McuHilBridgeSupport.BuildMcuInputs(ctx, world, 24, 1, cache: cache);

        world.ResetRobotPose(new Vector3(1, 2, 0.5f), 1.5f, snapToGround: false);
        var pose = world.CapturePublishedPose();
        var remote = new RemoteRobotObstacle((int)RobotSlotId.Red3Infantry, new(3, -4, 5), Quaternion.Identity);
        var now = McuHilBridgeSupport.BuildMcuInputs(ctx, world, 22, 0.75,
            remoteObstacles: [remote], preCapturedPose: pose, scopeEnabled: true, cache: cache);
        Assert.Same(prior.Referee.Match, now.Referee.Match);
        Assert.NotEqual(prior.Referee.PositionGltf, now.Referee.PositionGltf);
        Assert.Equal(new Vector3(pose.PositionMj.X, pose.PositionMj.Z, -pose.PositionMj.Y), now.Referee.PositionGltf);
        Assert.Equal(pose.GimbalWorldYawRad, now.Referee.YawRad);
        Assert.Equal(new Vector3(3, 5, 4), now.Referee.PositionsGltf![RobotSlotId.Red3Infantry]);
        Assert.Equal(now.Referee.PositionGltf, now.Referee.PositionsGltf[RobotSlotId.Red7Sentry]);
        Assert.Single(prior.Referee.PositionsGltf!);
        Assert.True(now.ScopeEnabled);
        Assert.False(prior.ScopeEnabled);
        Assert.Equal(22, now.Voltage);
        Assert.Equal(0.75, now.Friction);
    }

    [Fact]
    public void SameSequenceDoesNotMaskChangesToMatchSlotOrMap()
    {
        var ctx = Context(RobotSlotId.Red3Infantry);
        var cache = new RefereeInputCache();
        RefereeState Read(SessionContextSnapshot context) =>
            McuHilBridgeSupport.BuildMcuInputs(context, null, 24, 1, cache: cache).Referee;
        var original = Read(ctx);
        var updated = ctx with
        {
            MatchSnapshot = ctx.MatchSnapshot with
            {
                Robots = [ctx.MatchSnapshot.Robots[0] with { Hp = 17, ChassisPowerOn = false }],
                BlueDartInfo = 313,
            }
        };
        var changed = Read(updated);
        Assert.NotSame(original.Match, changed.Match);
        Assert.Equal(17, changed.Hp);
        Assert.False(changed.Ports.Chassis);
        var blue = updated with { RobotId = (int)RobotSlotId.Blue3Infantry };
        var switched = Read(blue);
        Assert.Equal(blue.RobotId, switched.RobotId);
        Assert.Equal(313, switched.DartInfo);
        var lab = Read(blue with { ArenaMapId = ArenaMapId.LabFlat });
        Assert.Equal(ArenaMapMetadata.GetLockedFormat(ArenaMapId.LabFlat), lab.Match.Format);
        Assert.NotSame(switched.Match, lab.Match);
    }

    [Fact]
    public void PropArraysCompareByContentsAndRemoteClearStillParksProxies()
    {
        static HilPropSyncState Props() => new(
            RedCoreJointDegrees: [1, 2], BlueCoreJointDegrees: [2, 3], RedCoreTracks: [4], BlueCoreTracks: [5]);
        var props = Props();
        Assert.True(McuHilBridgeSupport.SamePropTargets(props, Props()));
        Assert.False(McuHilBridgeSupport.SamePropTargets(props, props with { BlueCoreTracks = [] }));
        Assert.False(McuHilBridgeSupport.SamePropTargets(props, props with { RedCoreTracks = null }));
        Assert.False(McuHilBridgeSupport.SamePropTargets(props, props with { BlueCoreJointDegrees = [2, 4] }));
        Assert.False(McuHilBridgeSupport.SamePropTargets(props, props with { RedCoreJointDegrees = [2, 1] }));
        Assert.False(McuHilBridgeSupport.SamePropTargets(props, props with { RedOutpostAngleRad = 1e-12 }));

        using var world = MujocoArenaPhysicsWorld.CreateFlatForTests();
        var remote = new RemoteRobotObstacle(103, new(3, -4, 5), Quaternion.Identity);
        Assert.Equal(0, world.ActiveRemoteCount);
        world.SyncRemotePoses([remote]);
        Assert.Equal(1, world.ActiveRemoteCount);
        world.SyncRemotePoses([]);
        Assert.Equal(0, world.ActiveRemoteCount);
        world.SyncRemotePoses([]);
        world.SyncRemotePoses([remote]);
        Assert.Equal(1, world.ActiveRemoteCount);
    }

    [Fact]
    public void BoardRatesGroupAllMotorsByBoardAndRetainDebugStatus()
    {
        var boards = new[] { "up", "down" }.ToDictionary(
            id => id, id => new McuBoardTelemetryDto(id, id, "", "factory.elf", false, 1, 168, 0, false, 0, 0, 0, 0, null));
        static MotorDiagnostic Motor(string board, double commandHz, double feedbackHz) =>
            new(new MotorBinding("motor", "joint", board, "bus", "type", 1, 2, "chassis"),
                default, true, true, 0, 0, commandHz, feedbackHz);
        var snap = new McuSnapshot(10000,
            [new("up", 12, 2, false, 0, false), new("down", 14, 1, false, 0, false)],
            [Motor("up", 120.2, 300), Motor("down", 140, 500), Motor("UP", 300, 700)],
            [], [], default, 0, 0, 0, 0);
        McuHilBridgeSupport.ApplySnapshotToBoardsLocked(boards, new Dictionary<string, BoardFirmwarePaths>(),
            snap, true, 0.95, "up", 1234, true, null);
        Assert.Equal(420.2, boards["up"].CanTxRateHz);
        Assert.Equal(1000, boards["up"].CanRxRateHz);
        Assert.Equal(1234, boards["up"].GdbPort);
        Assert.True(boards["up"].GdbConnected);
        Assert.Equal(140, boards["down"].CanTxRateHz);
        Assert.Equal(500, boards["down"].CanRxRateHz);
        Assert.False(boards["down"].GdbEnabled);
    }

    [Fact]
    public async Task PublisherSharesImmutableGraphicsAndDoesNotRetainClearedUi()
    {
        using var world = MujocoArenaPhysicsWorld.CreateFlatForTests();
        var ctx = Context(world.ActiveSlot);
        var inputs = McuHilBridgeSupport.BuildMcuInputs(ctx, world, 24, 1);
        var root = Path.Combine(TestPaths.FindRepoRoot(), "tmp", "engine-test", $"deferred-{Guid.NewGuid():N}");
        var paths = UserDataPaths.Resolve(cliConfigDir: root, cliLogDir: root);
        // Keep the launch behind a pending shutdown, so the test cannot start an emulator.
        var previous = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        using var sim = new McuSimulation(paths, root, world.Package, world, world.ActiveSlot, inputs,
            null, "renode", previousShutdown: previous.Task);
        try
        {
            var publisher = new McuPosePublisher();
            var pose = world.CapturePublishedPose();
            McuHilPosePayload Map(McuSnapshot? snap) =>
                publisher.BuildPosePayload(pose, sim, snap, 1, 50, "running", "", 0, [], null);
            var graphic = new RefereeGraphic(17, 1, 1, 4, 3, 256, 432, 512, 864, 2, 0, 90, 16, "测试");
            var snap = new McuSnapshot(10000, [], [], [], [graphic], default, 1, 5, 0, 0);
            var first = Map(snap);
            var second = Map(snap);
            Assert.Same(first.Energy, second.Energy);
            Assert.Equal("测试", Assert.Single(first.CustomUiGraphics!).Text);
            var expected = JsonSerializer.SerializeToUtf8Bytes(
                first with { CustomUiGraphics = first.CustomUiGraphics!.ToArray() }, EngineJson.Options);
            for (int i = 0; i < 3; i++)
                Assert.Equal(expected, JsonSerializer.SerializeToUtf8Bytes(first, EngineJson.Options));
            var roundTrip = JsonSerializer.Deserialize<McuHilPosePayload>(expected, EngineJson.Options)!;
            Assert.Equal("测试", Assert.Single(roundTrip.CustomUiGraphics!).Text);
            var next = Map(snap with { TimeUs = 20000, Energy = snap.Energy with { PowerW = 55 } });
            Assert.Same(first.CustomUiGraphics, next.CustomUiGraphics);
            Assert.Equal(55, next.Energy!.PowerW);
            Assert.Equal(0, first.Energy!.PowerW);

            var changed = Map(snap with { Graphics = [graphic with { Text = "<重绘>&\n", X = 120 }] })
                with { GimbalYawRad = double.NaN };
            Assert.NotSame(first.CustomUiGraphics, changed.CustomUiGraphics);
            var changedJson = JsonSerializer.SerializeToUtf8Bytes(changed, EngineJson.Options);
            Assert.Equal(changedJson, JsonSerializer.SerializeToUtf8Bytes(changed, EngineJson.Options));
            var decoded = JsonSerializer.Deserialize<McuHilPosePayload>(changedJson, EngineJson.Options)!;
            Assert.True(double.IsNaN(decoded.GimbalYawRad));
            Assert.Equal("<重绘>&\n", Assert.Single(decoded.CustomUiGraphics!).Text);
            Assert.Empty(Map(snap with { Graphics = [] }).CustomUiGraphics!);
            Assert.Null(Map(null).CustomUiGraphics);
            Assert.Equal("测试", Assert.Single(first.CustomUiGraphics!).Text);
        }
        finally
        {
            var stopped = sim.StopAsync();
            previous.SetResult();
            await stopped;
        }
    }
}
