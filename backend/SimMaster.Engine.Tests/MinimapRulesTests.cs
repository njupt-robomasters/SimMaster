using Google.Protobuf;
using SimMaster.Core;
using SimMaster.Proto;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class MinimapRulesTests
{
    // Shared wire vectors with web/src/net/__tests__/MinimapRules.test.ts, including omitted zero.
    [Theory]
    [InlineData("5A023A00", "BA02021200", MinimapVisibilityMode.Off)]
    [InlineData("5A043A023001", "BA020412023001", MinimapVisibilityMode.TeamOnly)]
    [InlineData("5A043A023002", "BA020412023002", MinimapVisibilityMode.Both)]
    public void PreservesMapVisibility(string metaHex, string updateHex, MinimapVisibilityMode mode)
    {
        foreach (var hex in new[] { metaHex, updateHex })
        {
            var bytes = Convert.FromHexString(hex);
            var packet = NetEnvelope.Parser.ParseFrom(bytes);
            var wireRules = packet.RoomMeta?.Rules ?? packet.UpdateConfig.Rules;
            Assert.Equal((uint)mode, wireRules.MinimapVisibility);
            Assert.Equal(bytes, packet.ToByteArray());
        }
        var rules = new LobbyRules(MinimapVisibility: mode);
        Assert.Equal(mode != MinimapVisibilityMode.Off, rules.AllowMinimap);
        Assert.Equal(mode == MinimapVisibilityMode.Both, rules.AllowEnemyPositions);
    }
}
