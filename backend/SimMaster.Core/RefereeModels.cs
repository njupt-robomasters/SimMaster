using L = SimMaster.Core.LocalizationService;
using SimMaster.Core;

namespace SimMaster.Referee;

public enum ChassisPriority
{
    Power,
    Health
}

public enum WeaponPriority
{
    Burst,
    Cooling
}

public enum RefereeTeam
{
    Red,
    Blue
}

public enum RefereeBuffKind
{
    Defense,
    Healing,
    CoolingMultiplier,
    CoolingBonus,
    Attack,
    Vulnerability
}

public enum RefereeTerritoryKind
{
    Outpost,
    Base
}

public enum MatchWinReason
{
    None = 0,
    BaseDestroyed = 1,
    AllAnnihilated = 2,
    VpZero = 3,
    HigherVp = 4,
    HigherBaseHp = 5,
    HigherOutpostHp = 6,
    HigherDamage = 7,
    HigherLivingHp = 8,
    EarlierFirstDamage = 9,
    HigherAmmoFired = 10,
    EarlierFirstShot = 11,
    Draw = 12,
    Aborted = 13,
    ManualDecision = 14,
    HigherControl = 15
}

public static class MatchWinReasonText
{
    public static string ToDisplayText(MatchWinReason reason) => Message(reason).Text;

    public static RoomMessage Message(MatchWinReason reason) => reason switch
    {
        MatchWinReason.BaseDestroyed => RoomMessage.Get("refereeModels.EnemyBaseDestroyed"),
        MatchWinReason.AllAnnihilated => RoomMessage.Get("refereeModels.AllEnemyRobotsDestroyed"),
        MatchWinReason.VpZero => RoomMessage.Get("refereeModels.EnemyVictoryPointsDepleted"),
        MatchWinReason.HigherControl => RoomMessage.Get("refereeModels.TimeUpControlPoints"),
        MatchWinReason.HigherVp => RoomMessage.Get("refereeModels.TimeUpVictoryPoints"),
        MatchWinReason.HigherBaseHp => RoomMessage.Get("refereeModels.TimeUpBaseHp"),
        MatchWinReason.HigherOutpostHp => RoomMessage.Get("refereeModels.TimeUpOutpostHp"),
        MatchWinReason.HigherDamage => RoomMessage.Get("refereeModels.TimeUpTotalDamage"),
        MatchWinReason.HigherLivingHp => RoomMessage.Get("refereeModels.TimeUpRemainingHp"),
        MatchWinReason.EarlierFirstDamage => RoomMessage.Get("refereeModels.TimeUpFirstDamageTaken"),
        MatchWinReason.HigherAmmoFired => RoomMessage.Get("refereeModels.TimeUpShotsFired"),
        MatchWinReason.EarlierFirstShot => RoomMessage.Get("refereeModels.TimeUpFirstShot"),
        MatchWinReason.Draw => RoomMessage.Get("refereeModels.TimeUpDraw"),
        MatchWinReason.Aborted => RoomMessage.Get("refereeModels.RefereeStoppedTheMatch"),
        MatchWinReason.ManualDecision => RoomMessage.Get("refereeModels.RefereeDecision"),
        _ => new("", "")
    };
}

public enum RefereeBuffSource : uint
{
    None = 0,
    Fortress = 1,
    Supply = 2,
    Highland = 3,
    TerrainLeap = 4,
    CenterZone = 5,
    OutpostTerritory = 6,
    BaseTerritory = 7,
    RespawnWeakness = 8,
    RespawnInvulnerable = 9,
    BuyRespawnPower = 10,
    Custom = 11,
    PowerRune = 12
}

public static class RefereeBuffSourceText
{
    public static string ToDisplayText(RefereeBuffSource source) => source switch
    {
        RefereeBuffSource.PowerRune => L.Get("renderOptionsSchema.PowerRune"),
        RefereeBuffSource.Fortress => L.Get("refereeModels.Fortress"),
        RefereeBuffSource.Supply => L.Get("refereeModels.SupplyZone"),
        RefereeBuffSource.Highland => L.Get("refereeModels.HighGround"),
        RefereeBuffSource.TerrainLeap => L.Get("refereeModels.TerrainCrossing"),
        RefereeBuffSource.CenterZone => L.Get("refereeModels.CentralBuffPoint"),
        RefereeBuffSource.OutpostTerritory => L.Get("refereeModels.OutpostTerritory"),
        RefereeBuffSource.BaseTerritory => L.Get("refereeModels.BaseTerritory"),
        RefereeBuffSource.RespawnWeakness => L.Get("refereeModels.RespawnWeakness"),
        RefereeBuffSource.RespawnInvulnerable => L.Get("refereeModels.RespawnInvincibility"),
        RefereeBuffSource.BuyRespawnPower => L.Get("refereeModels.InstantRespawnPowerBoost"),
        _ => string.Empty
    };

    public static RefereeBuffSource Parse(string? text)
    {
        if (string.IsNullOrEmpty(text)) return RefereeBuffSource.None;
        if (Enum.TryParse<RefereeBuffSource>(text, true, out var source)) return source;
        foreach (var candidate in Enum.GetValues<RefereeBuffSource>())
            if (ToDisplayText(candidate) == text) return candidate;
        return RefereeBuffSource.Custom;
    }
}

public sealed record RefereeBuff(
    RefereeBuffKind Kind,
    double Value,
    double RemainingSeconds,
    string Source,
    RefereeBuffSource SourceCode = RefereeBuffSource.None,
    double TotalDurationSeconds = 0.0,
    bool IsSustainedActive = false)
{
    public RefereeTeam? OutpostSide { get; init; }

    public static IEnumerable<RefereeBuff> ForDisplay(RobotMatchUnitState robot, double elapsed)
    {
        // Compare both cooling modes in heat units per second, as in the referee.
        double Strength(RefereeBuff buff) => buff.Kind == RefereeBuffKind.CoolingMultiplier
            ? (buff.Value - 1) * robot.CoolingPerSecond : buff.Value;

        var active = robot.Buffs.Select(buff => buff with
        {
            RemainingSeconds = buff.IsSustainedActive ? buff.TotalDurationSeconds : buff.RemainingSeconds - elapsed
        }).Where(buff => buff.RemainingSeconds > 0 && Strength(buff) > 0);
        var strongest = active.GroupBy(buff => buff.Kind == RefereeBuffKind.CoolingMultiplier
                ? RefereeBuffKind.CoolingBonus : buff.Kind)
            .ToDictionary(group => group.Key, group => group.OrderByDescending(Strength)
                .ThenByDescending(buff => buff.IsSustainedActive).ThenByDescending(buff => buff.RemainingSeconds).First());
        strongest.Remove(RefereeBuffKind.Defense, out var defense);
        strongest.Remove(RefereeBuffKind.Vulnerability, out var vulnerability);
        var net = (defense?.Value ?? 0) - (vulnerability?.Value ?? 0);
        if (Math.Abs(net) > 1e-6)
            yield return (net > 0 ? defense! : vulnerability!) with { Value = Math.Abs(net) };
        foreach (var buff in strongest.Values) yield return buff;
    }
}

public sealed record RefereeTeamSnapshot(
    RefereeTeam Team,
    int Gold,
    int Control,
    int BaseHp,
    int OutpostHp,
    long DamageDealt,
    long AmmoFired,
    int LivingInfantryHp,
    double? FirstDamageTimeSeconds,
    double? FirstShotTimeSeconds,
    int AmmoPurchased = 0)
{
    public const int RmucAmmoQuota = 1000;
    public double? DartWindowSeconds { get; init; }
    public int? MinimumBaseHp { get; init; }
    public double ControlRemainder { get; init; }

    public static int ImmediateRespawnCost(double elapsedSeconds, int level) =>
        (int)Math.Ceiling(Math.Max(0, elapsedSeconds) / 60) * 80 + level * 20;
}

public sealed record RefereeControlZoneSnapshot(
    int Id,
    RefereeTeam? Owner,
    double RedCaptureProgressSeconds,
    double BlueCaptureProgressSeconds,
    bool RedActive,
    bool BlueActive);

public sealed record RefereeTerritorySnapshot(
    RefereeTeam Team,
    RefereeTerritoryKind Kind,
    RefereeTeam FullOwner,
    RefereeTeam? TemporaryOwner,
    double CaptureProgressSeconds,
    double FullControlProgressSeconds,
    bool RedActive = false,
    bool BlueActive = false,
    RefereeTeam? HighGroundHolder = null)
{
    public RefereeTeam Controller => TemporaryOwner ?? FullOwner;

    public static bool CanActivateFortress(RefereeTeam defender, RefereeTeam controller,
        RefereeTeam robot, bool practice, double elapsedSeconds) =>
        controller != defender && (robot == defender || practice || elapsedSeconds >= 180 - 1e-8);
}

public sealed record ShotPermission(bool Allowed, string Reason, bool FpvDisabled, double LockRemainingSeconds);

public sealed record RefereeActionResult(bool Accepted, string Reason, int Amount = 0, double DelaySeconds = 0.0);
