using System.Numerics;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Mcu;

namespace SimMaster.Engine.Services;

/// <summary>Web snapshots are immutable. Reuse their mapping between referee
/// updates while refreshing position, sentry allies and wall time independently.</summary>
internal sealed class RefereeInputCache
{
    private sealed record Entry(MatchSnapshotDto Source, ArenaMapId Map, RobotSlotId Slot, RefereeState State);

    // The publish loop and WebSocket input may both map a snapshot. Publish the
    // cache key and its state together without holding the solver or session lock.
    private volatile Entry? _latest;

    public RefereeState Map(SessionContextSnapshot ctx, RobotSlotId slot, Vector3 position, float yaw,
        IReadOnlyDictionary<RobotSlotId, Vector3>? positions)
    {
        var previous = _latest;
        if (previous is not null && ReferenceEquals(previous.Source, ctx.MatchSnapshot)
            && previous.Map == ctx.ArenaMapId && previous.Slot == slot)
        {
            return previous.State with
            {
                PositionGltf = position,
                YawRad = yaw,
                PositionsGltf = positions,
                UnixTimeUs = (ulong)DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() * 1000UL
            };
        }
        var state = McuHilBridgeSupport.MapMatchSnapshotToRefereeState(
            ctx.MatchSnapshot, ctx.ArenaMapId, slot, position, yaw, positions);
        _latest = new(ctx.MatchSnapshot, ctx.ArenaMapId, slot, state);
        return state;
    }
}
