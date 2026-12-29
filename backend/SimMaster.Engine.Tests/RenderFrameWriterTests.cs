using System.Buffers.Binary;
using System.Diagnostics;
using System.Text.Json;
using System.Text.Json.Nodes;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using Xunit;
using Xunit.Abstractions;

namespace SimMaster.Engine.Tests;

public sealed class RenderFrameWriterTests(ITestOutputHelper output)
{
    private readonly RenderFrameWriter _writer = new(
        EngineAssetLocator.DiscoverAssets(Path.Combine(TestPaths.FindRepoRoot(), "assets")));

    private static JsonObject Scene() => JsonNode.Parse("""
        {
          "cameraMode": 1, "quality": {"showOverheadHealthBars":true},
          "mainCamera":{"position":{"x":1,"y":2,"z":3},"target":{"x":1,"y":1,"z":3},"fovDeg":125},
          "industrialCamera":{"position":{"x":4,"y":5,"z":6},"target":{"x":5,"y":5,"z":6},"fovDeg":40},
          "robots":[
            {"robotId":3,"profileId":"wheel_leg","team":"red","isLocalPlayer":true,
             "isAlive":true,"hp":116,"maxHp":200,"respawnProgress":0.24,"ledState":3,
             "position":{"x":10,"y":2,"z":0.2},"orientation":{"x":0,"y":0,"z":1,"w":1},
             "joints":{"gimbal_pitch_joint":0.6,"left_knee_joint":0.3},"gimbalYawRad":-0.4},
            {"robotId":107,"profileId":"tunnel_sentry","team":"blue","stickerNumber":11,
             "isAlive":false,"hp":0,"maxHp":0,"hpRatio":-1,"respawnProgress":1.5,
             "position":{"x":5,"y":-6,"z":0.5},"orientation":{"x":0,"y":0,"z":0,"w":0},
             "joints":{"pitch2_joint":1.4,"wheel_fl_joint":0.5},"gimbalPitchRad":1}
          ],
          "projectiles":[
            {"position":{"x":2,"y":3,"z":4},"velocity":{"x":5,"y":6,"z":7}},
            {"position":{"x":3,"y":4,"z":5},"isResting":true}
          ],
          "props":{"powerRuneAngleRad":0.25,"blueOutpostAngularSpeedRadS":-3.5,"redCoreLevel":2}
        }
        """)!.AsObject();

    private Dictionary<string, JsonElement> Send(JsonNode frame, bool commit = true)
    {
        using var packet = new JsonPacket();
        _writer.Prepare(JsonSerializer.SerializeToElement(frame), packet);
        var decoded = new Dictionary<string, JsonElement>();
        var bytes = packet.Bytes;
        while (!bytes.IsEmpty)
        {
            int length = BinaryPrimitives.ReadInt32LittleEndian(bytes.Span);
            Assert.InRange(length, 1, bytes.Length - 4);
            using var doc = JsonDocument.Parse(bytes.Slice(4, length));
            var rpc = doc.RootElement;
            Assert.Equal("2.0", rpc.GetProperty("jsonrpc").GetString());
            Assert.False(rpc.TryGetProperty("id", out _));
            decoded.Add(rpc.GetProperty("method").GetString()!, rpc.GetProperty("params").Clone());
            bytes = bytes[(length + 4)..];
        }
        if (commit) _writer.Commit();
        return decoded;
    }

    [Fact]
    public void CompleteBatchMatchesNativeCameraAxesRobotJointOrderLightsAndPackedProjectiles()
    {
        var frame = Scene();
        var rpc = Send(frame);
        Assert.Equal(new[] { "camera.set", "robots.setStates", "projectiles.setStates", "props.setState" }, rpc.Keys);
        var camera = rpc["camera.set"];
        Assert.Equal("[1,3,-2]", camera.GetProperty("eye").GetRawText());
        Assert.Equal(0, camera.GetProperty("yaw").GetDouble());
        Assert.Equal(0, camera.GetProperty("pitch").GetDouble());
        Assert.Equal(105, camera.GetProperty("fovDeg").GetDouble());
        var robots = rpc["robots.setStates"].GetProperty("robots");
        var local = robots[0];
        Assert.Equal("r3", local.GetProperty("id").GetString());
        Assert.Equal("wheel_leg", local.GetProperty("profileId").GetString());
        Assert.True(local.GetProperty("lightsOn").GetBoolean());
        Assert.True(local.GetProperty("hidePitchInFpv").GetBoolean());
        Assert.False(local.GetProperty("showHealthBar").GetBoolean());
        Assert.Equal(0.58, local.GetProperty("hpRatio").GetDouble());
        Assert.Equal(0.24, local.GetProperty("respawnProgress").GetDouble());
        Assert.Equal(3, local.GetProperty("ledState").GetInt32());
        Assert.Equal("[10,0.2,-2]", local.GetProperty("chassisPos").GetRawText());
        Assert.Equal(Math.PI / 2, local.GetProperty("chassisYaw").GetDouble(), 9);
        Assert.Equal("[0,0.3,0,0,0,0,-0.4,0.6]", local.GetProperty("jointPositions").GetRawText());
        var blue = robots[1];
        Assert.Equal("b107", blue.GetProperty("id").GetString());
        Assert.Equal(1, blue.GetProperty("team").GetInt32());
        Assert.Equal(9, blue.GetProperty("unitNumber").GetInt32());
        Assert.False(blue.GetProperty("lightsOn").GetBoolean());
        Assert.True(blue.GetProperty("showHealthBar").GetBoolean());
        Assert.Equal(1, blue.GetProperty("maxHp").GetDouble());
        Assert.Equal(0, blue.GetProperty("hpRatio").GetDouble());
        Assert.Equal(1, blue.GetProperty("respawnProgress").GetDouble());
        Assert.Equal(0, blue.GetProperty("chassisRoll").GetDouble());
        Assert.Equal("[0.5,0,0,0,0,1,0,1.4,0,0,0,0]", blue.GetProperty("jointPositions").GetRawText());
        var projectiles = rpc["projectiles.setStates"];
        Assert.Equal("[2,4,-3,5,7,-6,0.05,-1]", projectiles.GetProperty("active").GetRawText());
        Assert.Equal("[0,3,5,-4,0.5]", projectiles.GetProperty("resting").GetRawText());
        Assert.True(projectiles.GetProperty("reset").GetBoolean());
        Assert.Equal(1, rpc["props.setState"].GetProperty("blueOutpostSpin").GetInt32());
        Assert.Empty(Send(frame));
    }

    [Fact]
    public void OnlyChangedNativeValuesAreSentAndFailedBatchesAreRetried()
    {
        var frame = Scene();
        var failed = Send(frame, commit: false);
        var retried = Send(frame);
        Assert.Equal(failed.Keys, retried.Keys);
        foreach (var (key, value) in retried) Assert.Equal(failed[key].GetRawText(), value.GetRawText());
        frame["mainCamera"]!["fovDeg"] = 120; // Still clamped to the same 105 degrees.
        frame["robots"]![1]!["stickerNumber"] = 10;
        frame["extra"] = 1;
        Assert.Empty(Send(frame));

        frame["quality"]!["previewAimbotCamera"] = true;
        var preview = Assert.Single(Send(frame));
        Assert.Equal("camera.set", preview.Key);
        Assert.Equal("[4,6,-5]", preview.Value.GetProperty("eye").GetRawText());
        Assert.Equal(Math.PI / 2, preview.Value.GetProperty("yaw").GetDouble(), 9);
        Assert.Equal(45, preview.Value.GetProperty("fovDeg").GetDouble());

        frame["quality"]!["showOverheadHealthBars"] = false;
        var hidden = Assert.Single(Send(frame)).Value.GetProperty("robots");
        Assert.False(hidden[1].GetProperty("showHealthBar").GetBoolean());
        frame["cameraMode"] = 3;
        var tpv = Assert.Single(Send(frame)).Value.GetProperty("robots");
        Assert.False(tpv[0].GetProperty("hidePitchInFpv").GetBoolean());
        frame["robots"]![0]!["joints"]!["left_knee_joint"] = 0.3000000001;
        Assert.Equal("robots.setStates", Assert.Single(Send(frame)).Key);

        frame["props"]!["blueOutpostAngularSpeedRadS"] = 0;
        frame["robots"] = new JsonArray();
        frame["projectiles"] = new JsonArray();
        Assert.Equal(3, Send(frame, commit: false).Count);
        var reset = Send(frame);
        Assert.Equal("[]", reset["robots.setStates"].GetProperty("robots").GetRawText());
        Assert.Equal(0, reset["props.setState"].GetProperty("blueOutpostSpin").GetInt32());
        Assert.Equal("[]", reset["projectiles.setStates"].GetProperty("resting").GetRawText());
        Assert.Empty(Send(frame));
    }

    [Fact]
    public void ActiveUpdatesLeaveRestingSlotsIntactAndOnlyTruncationRequiresRebuildingThem()
    {
        var frame = Scene();
        Send(frame);
        var shots = frame["projectiles"]!.AsArray();
        shots[0]!["velocity"]!["y"] = 12;
        var active = Assert.Single(Send(frame)).Value;
        Assert.Equal("[2,4,-3,5,7,-12,0.05,-1]", active.GetProperty("active").GetRawText());
        Assert.False(active.TryGetProperty("reset", out _));
        Assert.False(active.TryGetProperty("resting", out _));
        Assert.False(active.TryGetProperty("restingAdded", out _));

        shots.Add(JsonNode.Parse("""{"position":{"x":7,"y":8,"z":9},"isResting":true}"""));
        var append = Assert.Single(Send(frame)).Value;
        Assert.Equal("[1,7,9,-8,0.5]", append.GetProperty("restingAdded").GetRawText());
        shots[1]!["position"]!["x"] = 9;
        var replace = Assert.Single(Send(frame)).Value;
        Assert.Equal("[0,9,5,-4,0.5]", replace.GetProperty("restingAdded").GetRawText());
        shots.RemoveAt(1);
        var shrink = Assert.Single(Send(frame)).Value;
        Assert.True(shrink.GetProperty("reset").GetBoolean());
        Assert.Equal("[0,7,9,-8,0.5]", shrink.GetProperty("resting").GetRawText());

        // Missing sections leave previously delivered values in effect.
        Assert.Empty(Send(new JsonObject()));
        Assert.Empty(Send(frame));
    }

    [Fact]
    public void LargeRestingArraySurvivesBufferGrowthAndIsNotResentDuringFlight()
    {
        var frame = Scene();
        var shots = frame["projectiles"]!.AsArray();
        for (int i = 1; i < 1500; i++)
            shots.Add(JsonSerializer.SerializeToNode(new { isResting = true, position = new { x = i, y = 2, z = 3 } }));
        var rpc = Send(frame);
        var slots = rpc["projectiles.setStates"].GetProperty("resting");
        Assert.Equal(7500, slots.GetArrayLength());
        Assert.Equal(1499, slots[7495].GetInt32());
        Assert.Equal(1499, slots[7496].GetDouble());
        Assert.Equal(2, rpc["props.setState"].GetProperty("redCoreLevel").GetInt32());
        shots[0]!["position"]!["x"] = 6;
        var only = Assert.Single(Send(frame));
        Assert.Equal("projectiles.setStates", only.Key);
        Assert.True(only.Value.GetRawText().Length < 128);
    }

    [Fact]
    public void MovingFramesStayWithinSteadyStateAllocationBudget()
    {
        var frame = Scene();
        var a = JsonSerializer.SerializeToElement(frame);
        frame["robots"]![0]!["position"]!["x"] = 11;
        frame["mainCamera"]!["position"]!["x"] = 2;
        frame["props"]!["powerRuneAngleRad"] = 1.45;
        frame["projectiles"]![0]!["position"]!["x"] = 9;
        var b = JsonSerializer.SerializeToElement(frame);

        int Write(int i)
        {
            using var packet = new JsonPacket();
            _writer.Prepare((i & 1) == 0 ? a : b, packet);
            _writer.Commit();
            return packet.Bytes.Length;
        }

        for (int i = 0; i < 32; i++) Write(i);
        const int count = 256;
        long before = GC.GetAllocatedBytesForCurrentThread();
        long start = Stopwatch.GetTimestamp();
        int bytes = 0;
        for (int i = 0; i < count; i++) bytes += Write(i);
        var us = Stopwatch.GetElapsedTime(start).TotalMicroseconds / count;
        long allocation = (GC.GetAllocatedBytesForCurrentThread() - before) / count;
        output.WriteLine($"Moving camera / two robots / shots / props: {us:F2} us, {allocation} B allocated, {bytes / count} B sent per frame");
        Assert.True(bytes / count > 1000);
        Assert.InRange(allocation, 0, 1024);
    }
}
