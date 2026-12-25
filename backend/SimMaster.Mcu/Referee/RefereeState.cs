using System.Numerics;
using SimMaster.Core;
using SimMaster.Referee;

namespace SimMaster.Mcu;

public sealed record RefereeGraphic(int Name, int Type, int Layer, int Color, int Width, int X, int Y,
    int EndX, int EndY, int Radius, int StartAngle, int EndAngle, int FontSize, string Text);

public sealed record RefereeDiagnostic(int Command, IReadOnlyDictionary<string, double> Fields,
    double Hz, double? AgeSeconds, double? IntervalMs, int Dropped, bool Triggered, long Count);

public sealed record RefereeState
{
    public MatchStateSnapshot Match { get; init; } = new();
    public RobotMatchUnitState? Unit { get; init; }
    public int RobotId { get; init; } = 3;
    public int Hp { get; init; } = 200;
    public int PowerLimitW { get; init; } = 45;
    public int HeatLimit { get; init; } = 40;
    public double BufferJ { get; init; } = 60;
    public double Heat { get; init; }
    public PowerPorts Ports { get; init; } = new(true, true, true);
    public Vector3 PositionGltf { get; init; }
    public float YawRad { get; init; }
    public IReadOnlyDictionary<RobotSlotId, Vector3>? PositionsGltf { get; init; }
    public ulong UnixTimeUs { get; init; }
    public byte DartRemainingSeconds { get; init; }
    public ushort DartInfo { get; init; }
    public uint SentryInfo { get; init; }
    public ushort SentryMode { get; init; } = 3 << 12;
    public ulong SentryTimers { get; init; }
    internal bool Heavy => RobotId % 100 == 1;
    internal RefereeTeam Team => RobotId < 100 ? RefereeTeam.Red : RefereeTeam.Blue;
    internal RefereeTeamSnapshot Allies => RobotId < 100 ? Match.Red : Match.Blue;
    internal RefereeTeamSnapshot Enemies => RobotId < 100 ? Match.Blue : Match.Red;
    internal RuneSide? Rune => Match.Rune?.Side((int)Team);

    // RMUC 5.7.2 starts every sentry in movement mode. Until a stance command
    // is supported, only that mode spends its 180 s budget, even after reconnect.
    private static ulong InitialStanceTimers(double elapsed)
    {
        ulong movement = (ulong)Math.Clamp(Math.Ceiling(180 - elapsed - 1e-8), 0, 180);
        return 180UL | (180UL << 8) | (movement << 16) | (15UL << 32) | (15UL << 40) | (15UL << 48);
    }

    public static RefereeState From(MatchStateSnapshot match, RobotSlotId slot, Vector3 positionGltf, float yawRad)
    {
        RobotMatchUnitState? unit = null;
        for (int i = 0; i < match.Robots.Count; i++)
        {
            if (match.Robots[i].Slot != slot) continue;
            unit = match.Robots[i];
            break;
        }
        bool on = match.Phase != MatchPhase.Finished && (unit is null || unit.IsAlive && !unit.IsLoggedOut);
        var team = (int)slot < 100 ? match.Red : match.Blue;
        return new RefereeState
        {
            Match = match, Unit = unit, RobotId = (int)slot, Hp = unit?.Hp ?? 200,
            PowerLimitW = unit is { ChassisPowerWatts: > 0 } ? unit.ChassisPowerWatts : 45,
            HeatLimit = unit is { HeatLimit: > 0 } ? unit.HeatLimit : 40, Heat = unit?.Heat ?? 0,
            Ports = new PowerPorts(on && !(unit?.ChassisCutSeconds > 0), on, unit?.HasShooterPower(match) ?? match.Phase != MatchPhase.Finished),
            PositionGltf = positionGltf, YawRad = yawRad,
            DartRemainingSeconds = match.Phase == MatchPhase.Finished ? (byte)0 :
                (byte)Math.Clamp(Math.Ceiling((team.DartWindowSeconds ?? 0) - 1e-8), 0, 30),
            SentryTimers = match.Format == MatchFormat.Rmuc7v7 ? InitialStanceTimers(match.MatchElapsedSeconds) : 0
        };
    }
}
