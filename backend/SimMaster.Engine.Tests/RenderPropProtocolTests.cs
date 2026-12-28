using System.Net;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Nodes;
using SimMaster.Core;
using SimMaster.Engine.Services;
using SimMaster.Engine.Protocol;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class RenderPropProtocolTests
{
    private static JsonNode WriteProps(JsonElement props)
    {
        using var packet = new JsonPacket();
        RenderPropProtocol.Write(packet.Writer, RenderPropProtocol.Read(props));
        packet.Writer.Flush();
        return JsonNode.Parse(packet.Bytes.Span)!;
    }

    [Fact]
    public void MapsBothSidesOfAllFiveDevicesWithoutRecomputingCoreKinematics()
    {
        using var doc = JsonDocument.Parse("""
        {
          "redBaseOpening":0.65, "redBaseCrownOffsetMm":116, "blueBaseHp":4100,
          "stationDoorOpenRed":0.55, "stationDoorOpenBlue":1,
          "redOutpostAngleRad":1.25, "redOutpostHp":640, "redOutpostOwner":"blue",
          "redOutpostSpinning":true, "redOutpostAngularSpeedRadS":-4,
          "blueOutpostSpinning":false, "blueOutpostAngularSpeedRadS":0.54,
          "powerRuneAngleRad":-0.87, "powerRuneDirection":-1, "powerRuneTeam":"red",
          "redPowerRuneStage":1, "redPowerRuneLitMask":3, "redPowerRuneLockedMask":4,
          "bluePowerRuneStage":2, "bluePowerRuneLargeMode":true, "bluePowerRuneProgress":5,
          "redCoreTurnDeg":25, "redCorePose":[-100,180,600,0,90,0],
          "redCoreJoints":{"shoulder":12,"elbow":-34,"wrist":10,"yaw":40,"spin":50,"lift":60,"pitch":70,"roll":80},
          "redCoreStage":6,"redCoreLevel":3,"redCoreTargetDeg":-30,
          "blueCoreStage":7,"blueCoreColor":[0,2,3],"blueCoreJoints":{"lift":97,"roll":45}
        }
        """);
        var rpc = WriteProps(doc.RootElement);
        Assert.True(rpc["authoritative"]!.GetValue<bool>());
        Assert.Equal(0.65, rpc["redBaseOpening"]!.GetValue<double>());
        Assert.Equal(116, rpc["redBaseOffsetMm"]!.GetValue<double>());
        Assert.Equal(4100, rpc["blueBaseHp"]!.GetValue<int>());
        Assert.Equal(0.55, rpc["redStationDoor"]!.GetValue<double>());
        Assert.Equal(1, rpc["blueStationDoor"]!.GetValue<double>());
        Assert.Equal(1.25, rpc["redOutpostAngle"]!.GetValue<double>());
        Assert.Equal(640, rpc["redOutpostHp"]!.GetValue<int>());
        Assert.Equal(1, rpc["redOutpostColor"]!.GetValue<int>());
        Assert.Equal(1, rpc["redOutpostSpin"]!.GetValue<int>());
        Assert.Equal(-4, rpc["redOutpostAngularSpeed"]!.GetValue<double>());
        Assert.Equal(0, rpc["blueOutpostSpin"]!.GetValue<int>());
        Assert.Equal(0.54, rpc["blueOutpostAngularSpeed"]!.GetValue<double>());
        Assert.Equal(-0.87, rpc["runeAngle"]!.GetValue<double>());
        Assert.Equal(-1, rpc["runeDirection"]!.GetValue<int>());
        Assert.Equal(1, rpc["redRuneStage"]!.GetValue<int>());
        Assert.Equal(3, rpc["redRuneMask"]!.GetValue<int>());
        Assert.Equal(4, rpc["redRuneCompleted"]!.GetValue<int>());
        Assert.Equal(2, rpc["blueRuneStage"]!.GetValue<int>());
        Assert.True(rpc["blueRuneLarge"]!.GetValue<bool>());
        Assert.Equal(5, rpc["blueRuneGroups"]!.GetValue<int>());
        Assert.Equal("[-100,180,600,0,90,0]", rpc["redCorePose"]!.ToJsonString());
        Assert.Equal("[25,12,-34,10,40,50]", rpc["redCoreJointDegrees"]!.ToJsonString());
        Assert.Equal("[60,70,80]", rpc["redCoreTracks"]!.ToJsonString());
        Assert.Equal(6, rpc["redCoreStage"]!.GetValue<int>());
        Assert.Equal(3, rpc["redCoreLevel"]!.GetValue<int>());
        Assert.Equal(-30, rpc["redCoreTarget"]!.GetValue<int>());
        Assert.Equal("[0,2,3]", rpc["blueCoreColor"]!.ToJsonString());
        Assert.Equal(7, rpc["blueCoreStage"]!.GetValue<int>());
        Assert.Equal("[97,0,45]", rpc["blueCoreTracks"]!.ToJsonString());
    }

    [Fact]
    public void LegacyFramesUseSingleRuneSideAndClearMissingJointOverrides()
    {
        using var doc = JsonDocument.Parse("""
        {"powerRuneTeam":"blue", "powerRuneLitMask":4, "powerRuneLockedMask":1, "powerRuneAngleRad":1.1}
        """);
        var rpc = WriteProps(doc.RootElement);
        Assert.Equal(0, rpc["redRuneStage"]!.GetValue<int>());
        Assert.Equal(1, rpc["blueRuneStage"]!.GetValue<int>());
        Assert.Equal(4, rpc["blueRuneMask"]!.GetValue<int>());
        Assert.Equal(1, rpc["blueRuneCompleted"]!.GetValue<int>());
        Assert.Equal(0, rpc["redOutpostSpin"]!.GetValue<int>());
        Assert.Equal("[0,0,0,0,0,0]", rpc["redCoreJointDegrees"]!.ToJsonString());
        Assert.Equal("[0,0,0]", rpc["blueCoreTracks"]!.ToJsonString());
    }

    [Fact]
    public async Task StopWithIdenticalAngleIsSentOnceEvenWhenFollowingFramesAreIdentical()
    {
        var root = TestPaths.FindRepoRoot();
        var dir = Path.Combine(root, "tmp", "engine-test", $"render-props-{Guid.NewGuid():N}");
        try
        {
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            using var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            using var client = new TcpClient();
            await client.ConnectAsync((IPEndPoint)listener.LocalEndpoint, cts.Token);
            using var peer = await listener.AcceptTcpClientAsync(cts.Token);
            var paths = UserDataPaths.Resolve(cliConfigDir: Path.Combine(dir, "cfg"), cliLogDir: Path.Combine(dir, "logs"));
            var assets = EngineAssetLocator.DiscoverAssets(Path.Combine(root, "assets"));
            using var logger = new RollingLogger(paths.LogsDir, LogLevel.Info, componentName: "TestRender", filePrefix: "TestRender");
            await using var manager = new RenderProcessManager(paths, assets, logger, new RollingLogBuffer(20), loopbackOnly: true);
            manager.AttachMockRpcSessionForTest(client.GetStream());

            async Task<JsonElement> ReadAsync(string method)
            {
                using var wire = await JsonRpcFraming.ReadMessageAsync(peer.GetStream(), cts.Token);
                Assert.NotNull(wire);
                Assert.Equal(method, wire.RootElement.GetProperty("method").GetString());
                return wire.RootElement.GetProperty("params").Clone();
            }

            var props = new JsonObject { ["redOutpostAngleRad"] = 1.25, ["redOutpostAngularSpeedRadS"] = 3.5 };
            var frame = new JsonObject { ["props"] = props };
            void Send() => manager.QueueFrameState(JsonSerializer.SerializeToElement(frame));
            Send();
            Assert.Equal(2, (await ReadAsync("props.setState")).GetProperty("redOutpostSpin").GetInt32());
            props["redOutpostAngularSpeedRadS"] = 0;
            Send();
            var stop = await ReadAsync("props.setState");
            Assert.Equal(0, stop.GetProperty("redOutpostSpin").GetInt32());
            Assert.Equal(1.25, stop.GetProperty("redOutpostAngle").GetDouble());

            // Camera updates bracket the duplicate frame, avoiding sleeps to verify the RPC stream.
            frame["mainCamera"] = JsonNode.Parse("""{"position":{"x":1},"target":{"x":0},"fovDeg":60}""");
            Send();
            await ReadAsync("camera.set");
            frame["mainCamera"]!["fovDeg"] = 65;
            props["blueCoreStage"] = 7;
            Send();
            await ReadAsync("camera.set");
            Assert.Equal(7, (await ReadAsync("props.setState")).GetProperty("blueCoreStage").GetInt32());
        }
        finally
        {
            if (Directory.Exists(dir)) Directory.Delete(dir, recursive: true);
        }
    }
}
