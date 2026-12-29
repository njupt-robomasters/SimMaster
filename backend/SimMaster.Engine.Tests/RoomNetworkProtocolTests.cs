using System.Numerics;
using Google.Protobuf;
using SimMaster.Physics;
using SimMaster.Proto;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class RoomNetworkProtocolTests
{
    [Theory]
    [InlineData("BA020408016000", false, null)]
    [InlineData("BA02026001", true, null)]
    [InlineData("BA02020801", null, null)]
    [InlineData("C201021800", null, 0)]
    [InlineData("C20100", null, null)]
    public void PreservesMapIntentAndArenaEpoch(string wireHex, bool? changeMap, int? arenaEpoch)
    {
        var bytes = Convert.FromHexString(wireHex);
        var packet = NetEnvelope.Parser.ParseFrom(bytes);
        Assert.Equal(changeMap, packet.UpdateConfig?.HasChangeMap == true ? packet.UpdateConfig.ChangeMap : (bool?)null);
        Assert.Equal(arenaEpoch, packet.PropOverride?.HasArenaEpoch == true ? (int)packet.PropOverride.ArenaEpoch : (int?)null);
        Assert.Equal(bytes, packet.ToByteArray());
    }

    [Theory]
    [InlineData("0A0A0A06302E31332E305001", true)]
    [InlineData("0A080A06302E31332E30", false)]
    public void NegotiatesRoomPasswordProof(string wireHex, bool supported)
    {
        var bytes = Convert.FromHexString(wireHex);
        var packet = NetEnvelope.Parser.ParseFrom(bytes);
        Assert.Equal(supported, packet.HelloReq.SupportsPasswordProof);
        Assert.Equal(bytes, packet.ToByteArray());
    }

    [Theory]
    [InlineData("0A0A0A06302E31332E305801", 1, "")]
    [InlineData("0A100A06302E31332E304A01525802620150", 2, "P")]
    [InlineData("0A0A0A06302E31332E305803", 3, "")]
    [InlineData("0A080A06302E31332E30", 0, "")]
    public void BindsSessionIntentToAnOptionalPriorPeer(string wireHex, int intent, string peer)
    {
        var bytes = Convert.FromHexString(wireHex);
        var packet = NetEnvelope.Parser.ParseFrom(bytes);
        Assert.Equal(intent, (int)packet.HelloReq.JoinIntent);
        Assert.Equal(peer, packet.HelloReq.PreviousPeerId);
        Assert.Equal(bytes, packet.ToByteArray());
        var echoed = NetEnvelope.Parser.ParseFrom(Convert.FromHexString("120C08011206302E31332E303001"));
        Assert.Equal(1, (int)echoed.HelloResp.JoinIntent);
        var replaced = NetEnvelope.Parser.ParseFrom(Convert.FromHexString("F202020804"));
        Assert.Equal(4, (int)replaced.MembershipEnded.Code);
    }

    [Fact]
    public void RejoinReferencesAnExactRoomInstance()
    {
        var hello = NetEnvelope.Parser.ParseFrom(Convert.FromHexString("0A0B0A06302E31332E304A0152"));
        Assert.Equal("R", hello.HelloReq.ResumeRoomId);
        var rejected = NetEnvelope.Parser.ParseFrom(Convert.FromHexString("9202020805"));
        Assert.Equal(JoinRejectCode.JoinRejectRoomChanged, rejected.JoinRejected.Code);
    }

    [Fact]
    public void MeasuredSpeedStaysIndependentOfMuzzleDirectionAndDispersion()
    {
        var random = new Random(2027);
        var spread = new BallisticDispersion(0, 10);
        var seenProjectionAboveLimit = false;
        foreach (var pitch in new[] { -20, 0, 35 })
        for (var yaw = 0; yaw < 360; yaw++)
        {
            var direction = Vector3.Transform(Vector3.UnitX,
                Quaternion.CreateFromYawPitchRoll(yaw * MathF.PI / 180, 0, pitch * MathF.PI / 180));
            var (velocity, speed) = spread.SampleVelocity(direction, 16.5f, random);
            Assert.Equal(16.5f, speed);
            seenProjectionAboveLimit |= velocity.Length() > speed;
            var (_, over) = spread.SampleVelocity(direction, MathF.BitIncrement(16.5f), random);
            Assert.True(over > 16.5f);
        }
        Assert.True(seenProjectionAboveLimit);
    }

    [Fact]
    public void MeasuredVelocityAndSightSpeedRetainTheirPrecision()
    {
        var shot = Convert.FromHexString("BA011D2A120940A867D38360304011F5EE587735160040510000000000803040");
        var packet = NetEnvelope.Parser.ParseFrom(shot);
        Assert.Equal(16.377011502081814, packet.FireShot.MuzzleVel.X);
        Assert.Equal(2.0108441661849334, packet.FireShot.MuzzleVel.Y);
        Assert.Equal(16.5, packet.FireShot.MeasuredSpeedMps);
        Assert.Equal(shot, packet.ToByteArray());

        var sight = Convert.FromHexString("B20309312A7FAD0100803040");
        var view = NetEnvelope.Parser.ParseFrom(sight);
        Assert.Equal(16.5000001, view.SightState.MuzzleSpeed);
        Assert.Equal(sight, view.ToByteArray());
    }

    [Fact]
    public void MatchHandoverRetainsTerrainWindowsAndSpecificBuffOrigins()
    {
        var bytes = Convert.FromHexString("9A03357A1F08679A041A08091043184221000000000000E43F28013100000000008026408201040867480282010A08675206637573746F6D");
        var packet = NetEnvelope.Parser.ParseFrom(bytes);
        var terrain = Assert.Single(packet.MatchTick.Robots).Terrain;
        Assert.Equal(9u, terrain.Awards);
        Assert.Equal(-34, terrain.LastCard);
        Assert.Equal(33, terrain.StartCard);
        Assert.Equal(0.625, terrain.Elapsed);
        Assert.True(terrain.Middle);
        Assert.Equal(11.25, terrain.RoadCooldown);
        Assert.Equal(2u, packet.MatchTick.RobotBuffs[0].SourceId);
        Assert.Equal("custom", packet.MatchTick.RobotBuffs[1].CustomSource);
        Assert.Equal(bytes, packet.ToByteArray());
    }

    [Fact]
    public void MatchHandoverRetainsAwardHistoryAndCoolingProgress()
    {
        var bytes = Convert.FromHexString("9A031E7A080807E80107880303BA01026802C201026801A903000000000000B03F");
        var packet = NetEnvelope.Parser.ParseFrom(bytes);
        var robot = Assert.Single(packet.MatchTick.Robots);
        Assert.Equal(7u, robot.RobotId);
        Assert.Equal(7u, robot.ExperienceTenths);
        Assert.Equal(3, robot.SentryMinutesCollected);
        Assert.Equal(2u, packet.MatchTick.Red.CompensationSteps);
        Assert.Equal(1u, packet.MatchTick.Blue.CompensationSteps);
        Assert.Equal(0.0625, packet.MatchTick.HeatAccumulator);
        Assert.Equal(bytes, packet.ToByteArray());
    }

    [Fact]
    public void BuybackRetainsBaseAndEffectiveLimitsAndRespawnHistory()
    {
        var bytes = Convert.FromHexString("9A03167A1481020000000000000440F803C80188040290046E");
        var packet = NetEnvelope.Parser.ParseFrom(bytes);
        var robot = Assert.Single(packet.MatchTick.Robots);
        Assert.Equal(2.5, robot.RespawnPowerBoost);
        Assert.Equal(200u, robot.ChassisPowerLimitWatts);
        Assert.Equal(2u, robot.RespawnCount);
        Assert.Equal(110u, robot.BaseChassisPowerLimitWatts);
        Assert.Equal(bytes, packet.ToByteArray());
    }

    [Fact]
    public void HeavyLauncherCalibrationIsIndependentOfTheLightLauncher()
    {
        var bytes = Convert.FromHexString("BA02165A14A901C7BAB88D06803040B1019A9999999999C93F");
        var packet = NetEnvelope.Parser.ParseFrom(bytes);
        var settings = packet.UpdateConfig.RobotParameters;
        Assert.Equal(16.5001, settings.HeavyMuzzleSpeedMps);
        Assert.Equal(0.2, settings.HeavySpeedRangeMps);
        Assert.False(settings.HasProjectileMuzzleSpeedMps);
        Assert.Equal(bytes, packet.ToByteArray());
    }

    [Fact]
    public void FloorContactCarriesItsCaliberIndependentlyOfTheFiringSeat()
    {
        var bytes = Convert.FromHexString("F201080A06086710012801");
        var packet = NetEnvelope.Parser.ParseFrom(bytes);
        var contact = Assert.Single(packet.RestingShots.Contacts);
        Assert.Equal(103u, contact.ShooterId);
        Assert.Equal(1, (int)contact.AmmoType);
        Assert.Equal(bytes, packet.ToByteArray());
    }

    // Identical vectors are encoded and decoded by protobufjs in ProtoCodec.test.ts.
    [Theory]
    [InlineData("0A0E0A06302E31332E304204636F6E65", "cone")]
    [InlineData("5A0E520C82010973796D6D6574726963", "symmetric")]
    [InlineData("BA03090A07756E6B6E6F776E", "unknown")]
    [InlineData("0A080A06302E31332E30", "")]
    public void RoundTripsMemberNetworkClassification(string wireHex, string expected)
    {
        var bytes = Convert.FromHexString(wireHex);
        var packet = NetEnvelope.Parser.ParseFrom(bytes);
        var classification = packet.PayloadCase switch
        {
            NetEnvelope.PayloadOneofCase.HelloReq => packet.HelloReq.NatType,
            NetEnvelope.PayloadOneofCase.RoomMeta => Assert.Single(packet.RoomMeta.Members).NatType,
            NetEnvelope.PayloadOneofCase.MemberNetworkUpdate => packet.MemberNetworkUpdate.NatType,
            _ => throw new InvalidOperationException("Unexpected network packet"),
        };
        Assert.Equal(expected, classification);
        Assert.Equal(bytes, packet.ToByteArray());
    }
}
