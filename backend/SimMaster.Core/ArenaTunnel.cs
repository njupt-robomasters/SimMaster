using System.Numerics;

namespace SimMaster.Core;

/// <summary>Official Z-up coordinates of the 800 mm clear openings, mirrored by half-turn.</summary>
public readonly record struct ArenaTunnel(int Route, Vector2 Center, Vector2 Axis, float SoffitAtRidge)
{
    public static ReadOnlySpan<ArenaTunnel> Seven => SevenGates;
    private static readonly ArenaTunnel[] SevenGates =
    [
        new(3, new(4.68645f, 5.24178f), Vector2.UnitY, .458956f),
        new(4, new(.02375f, 6.93588f), Vector2.UnitX, .448956f),
        new(10, new(-.92625f, 5.96098f), Vector2.UnitX, .248956f)
    ];

    public float Ceiling(float y) => SoffitAtRidge - .026186f * Math.Abs(y);

    public static bool NeedsLowProfile(ArenaMapId map, float x, float y, float chassisZ, float reach = .56f)
    {
        if (map == ArenaMapId.Arena3v3)
            return Math.Abs(Math.Abs(x) - 2.5f) < reach && Math.Abs(y + MathF.CopySign(3.46f, x)) < .4f && chassisZ < .25f;
        if (map != ArenaMapId.Arena7v7) return false;
        var point = new Vector2(x, y) * MathF.CopySign(1, y);
        foreach (var gate in Seven)
        {
            var delta = point - gate.Center;
            var along = Vector2.Dot(delta, gate.Axis);
            var across = delta - gate.Axis * along;
            if (Math.Abs(along) < reach && across.LengthSquared() < .4f * .4f && chassisZ < gate.Ceiling(y))
                return true;
        }
        return false;
    }
}
