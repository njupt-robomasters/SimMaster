using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Referee;

internal enum ZoneKind { Start, Supply, Base, Fortress, Peak, Outpost, HighGround, Control, RoadLow, RoadHigh, HighlandLow, TunnelA, TunnelMiddle, TunnelB }

internal sealed record ArenaZone(ZoneKind Kind, int Route, Vector2[] Boundary, ArenaTunnel? Tunnel = null)
{
    public bool Contains(Vector2 point, float z = 0)
    {
        if (Kind == ZoneKind.TunnelMiddle && Tunnel is { } gate && z >= gate.Ceiling(point.Y)) return false;
        bool inside = false;
        for (int i = 0, j = Boundary.Length - 1; i < Boundary.Length; j = i++)
        {
            var a = Boundary[i]; var b = Boundary[j];
            if ((a.Y > point.Y) != (b.Y > point.Y) && point.X < (b.X - a.X) * (point.Y - a.Y) / (b.Y - a.Y) + a.X) inside = !inside;
        }
        return inside;
    }
}

// Map-local metres, red half. Blue uses a half-turn. Boundaries follow the field-card footprints
// in RMUC 2027 fig. 5-23 and RMUL figs. 3-9/3-10. The central 3V3 square is 3 m across.
internal static class ArenaZoneTable2027
{
    private static ArenaZone Rect(ZoneKind kind, float x, float y, float width, float height, int route = 0) =>
        new(kind, route, [new(x - width/2, y - height/2), new(x + width/2, y - height/2),
            new(x + width/2, y + height/2), new(x - width/2, y + height/2)]);

    private static readonly ArenaZone[] Seven =
    [
        Rect(ZoneKind.Start, 9.08f, 0, 1.44f, 4.1f),
        new(ZoneKind.Supply, 0, [new(14,4.35f), new(11.1f,4.35f), new(10.5f,4.85f), new(10.5f,7.5f), new(14,7.5f)]),
        new(ZoneKind.Base, 0, [new(11.6f,-1.99f),new(13.17f,-1.12f),new(13.17f,1.18f),new(11.78f,2.01f),new(9.8f,0.85f),new(9.8f,-0.85f)]),
        new(ZoneKind.Fortress, 0, [new(7.95f,-1.1f),new(8.55f,0),new(7.95f,1.1f),new(6.74f,1.1f),new(6.16f,0),new(6.74f,-1.1f)]),
        Rect(ZoneKind.Peak,+12.55f,-4.62f,2.0f,1.83f),
        // [8] at the foot of the steps, [9] around the tower, [12] along the high edge.
        Rect(ZoneKind.HighlandLow, 5.23f, 0, .82f, 2.8f, 1),
        new(ZoneKind.Outpost, 0, [new(2.20f,4.25f), new(2.70f,4.80f), new(3.50f,4.80f),
            new(3.35f,4.15f), new(3.35f,3.50f), new(3.48f,2.91f), new(2.47f,2.91f), new(2.20f,3.53f)]),
        new(ZoneKind.HighGround, 1, [new(1.38f,-4.90f), new(3.67f,-2.05f), new(3.67f,2.33f),
            new(3.48f,2.91f), new(2.47f,2.91f), new(2.84f,2.30f), new(2.84f,-1.60f), new(1.38f,-4.0f)]),
        Rect(ZoneKind.RoadLow,5.78f,5.04f,0.95f,0.55f,2), Rect(ZoneKind.RoadHigh,5.78f,5.90f,0.95f,0.55f,2),
        .. TunnelCards()
    ];
    private static List<ArenaZone> TunnelCards()
    {
        // Fig. 5-23, cards [3], [4], [10]. Share axes and ceilings with collision geometry.
        var cards = new List<ArenaZone>();
        foreach (var gate in ArenaTunnel.Seven)
        {
            var normal = new Vector2(-gate.Axis.Y, gate.Axis.X) * .4f;
            foreach (var kind in new[] { ZoneKind.TunnelA, ZoneKind.TunnelMiddle, ZoneKind.TunnelB })
            {
                int index = kind - ZoneKind.TunnelMiddle;
                var center = gate.Center + index * .59f * gate.Axis;
                var half = gate.Axis * (index == 0 ? .16f : .37f);
                cards.Add(new(kind, gate.Route, [center-half-normal, center+half-normal,
                    center+half+normal, center-half+normal], gate));
            }
        }
        return cards;
    }

    private static readonly ArenaZone[] Three =
    [
        Rect(ZoneKind.Start,4.75f,-1.5f,2.5f,1),
        Rect(ZoneKind.Supply,4.75f,-2.5f,2.5f,3), Rect(ZoneKind.Control,2.5f,-0.8f,1.2f,1.2f),
        Rect(ZoneKind.TunnelA,4.75f,-3.0f,2.5f,2,1), Rect(ZoneKind.TunnelB,1.91f,-3.48f,0.84f,0.8f,1)
    ];
    // 0x0209 uses absolute red/blue bits for scoring zones and team-relative bits for crossings.
    // Bit 47 is local to SimMaster's practice start pad.
    public static ulong ReadCards(MatchFormat format, Vector2 local, bool red, float z)
    {
        if (format == MatchFormat.Rmul1v1)
            return MathF.Abs(local.X - 1.55f) < 0.55f && MathF.Abs(local.Y + 1.55f) < 0.55f ? 1UL << 47 : 0;
        var seven = format == MatchFormat.Rmuc7v7;
        ulong mask = !seven && MathF.Abs(local.X) <= 1.5f && MathF.Abs(local.Y) <= 1.5f ? 1UL << 13 : 0;
        foreach (var zone in For(format))
        {
            bool own = zone.Contains(local, z);
            if (!own && !zone.Contains(-local, z)) continue;
            int team = red == own ? 0 : 1;
            int bit = zone.Kind switch
            {
                ZoneKind.Start when own => 47,
                ZoneKind.Supply when own => 0,
                ZoneKind.Base => 2 + team,
                ZoneKind.Fortress => 4 + team,
                ZoneKind.HighGround => 6 + team,
                ZoneKind.Outpost => 8 + team,
                ZoneKind.Peak when own => 10,
                ZoneKind.Control => 11 + team,
                ZoneKind.HighlandLow => own ? 14 : 16,
                ZoneKind.RoadLow => own ? 18 : 20,
                ZoneKind.RoadHigh => own ? 19 : 21,
                ZoneKind.TunnelA or ZoneKind.TunnelB or ZoneKind.TunnelMiddle when seven || own =>
                    (own ? 22 : 32) + (seven ? zone.Route switch { 3 => 0, 4 => 3, 10 => 6, _ => throw new InvalidOperationException() } : 0) + (zone.Kind - ZoneKind.TunnelA),
                _ => -1
            };
            if (bit >= 0) mask |= 1UL << bit;
            if (zone.Kind == ZoneKind.HighGround) mask |= 1UL << (own ? 15 : 17);
        }
        return mask;
    }

    public static IReadOnlyList<ArenaZone> For(MatchFormat format) => format == MatchFormat.Rmuc7v7 ? Seven : Three;
    public static bool Has(IReadOnlyList<ArenaZone> zones, ZoneKind kind, Vector2 local) => zones.Any(z => z.Kind == kind && z.Contains(local));
}
