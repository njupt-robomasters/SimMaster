using SimMaster.Core;

namespace SimMaster.Referee;

public sealed record InfantryAttributes(int MaxHp, int ChassisPowerWatts, int HeatLimit, int CoolingPerSecond);

public sealed record RuleSet2027(
    MatchFormat Format,
    double PreparationSeconds,
    double MatchSeconds,
    int InitialInfantryHp,
    int InitialAmmo,
    int InitialGold,
    int InitialControl,
    int BaseHp,
    int OutpostHp,
    int HeatPer17MmShot,
    int Maximum17MmSpeedMetersPerSecond,
    int MaximumInfantryLevel,
    int ControlZoneCount,
    bool AllowsRespawn,
    bool AllowsHealingVampire)
{
    public const int RemoteAmmoAmount = 100;
    public const int RemoteAmmoCost = 150;
    public const int SupplyAmmoStep = 10;
    public static int RemoteHealthCost(double elapsedSeconds) => 50 + (int)Math.Ceiling(elapsedSeconds / 60.0 * 20);

    public const int Infantry17MmRawArmorDamage = 20;
    public const int ArmorMinimumDetectionIntervalMilliseconds = 50;
    public const double Infantry17MmSpeedLimitMetersPerSecond = 25.0;
    // UC table 5-3 and UL table 3-9. Zero seconds with permanent=true lasts through the round.
    public (double Seconds, bool Permanent) SpeedPenalty(double speed, bool heavy)
    {
        if (!heavy)
        {
            var excess = speed - Maximum17MmSpeedMetersPerSecond;
            if (excess <= 0) return default;
            if (excess >= 10) return (0, true);
            return (excess >= 5 ? 20 : 15, false);
        }
        const double limit = 16.5;
        if (speed <= limit) return default;
        if (Format == MatchFormat.Rmuc7v7) return speed <= 18 ? (15, false) : (0, true);
        if (speed <= limit * 1.1) return (15, false);
        return speed <= limit * 1.2 ? (20, false) : (0, true);
    }

    private static readonly int[] LevelExperience = [0, 550, 1100, 1650, 2200, 2750, 3300, 3850, 4400, 5000];
    private static readonly int[] PowerPriorityHp = [150, 175, 200, 225, 250, 275, 300, 325, 350, 400];
    private static readonly int[] PowerPriorityWatts = [60, 65, 70, 75, 80, 85, 90, 95, 100, 100];
    private static readonly int[] HealthPriorityHp = [200, 225, 250, 275, 300, 325, 350, 375, 400, 400];
    private static readonly int[] HealthPriorityWatts = [45, 50, 55, 60, 65, 70, 75, 80, 90, 100];
    private static readonly int[] BurstHeat = [170, 180, 190, 200, 210, 220, 230, 240, 250, 260];
    private static readonly int[] BurstCooling = [5, 7, 9, 11, 12, 13, 14, 16, 18, 20];
    private static readonly int[] CoolingHeat = [40, 48, 56, 64, 72, 80, 88, 96, 104, 120];
    private static readonly int[] CoolingRates = [12, 14, 16, 18, 20, 22, 24, 26, 28, 30];

    public static RuleSet2027 For(MatchFormat format) => format switch
    {
        MatchFormat.Rmul1v1 => new RuleSet2027(format, 120, 120, 200, 200, 0, 0, 0, 0, 10, 25, 1, 0, false, true),
        MatchFormat.Rmul3v3 => new RuleSet2027(format, 180, 300, 350, 0, 200, 600, 0, 0, 10, 25, 1, 3, true, false),
        MatchFormat.Rmuc7v7 => new RuleSet2027(format, 180, 420, 200, 0, 800, 0, 10000, 1000, 10, 25, 10, 0, true, false),
        _ => throw new ArgumentOutOfRangeException(nameof(format), format, "Free roam has no referee ruleset.")
    };

    public InfantryAttributes GetInfantryAttributes(
        int level,
        ChassisPriority chassisPriority = ChassisPriority.Health,
        WeaponPriority weaponPriority = WeaponPriority.Cooling)
    {
        var safeLevel = Math.Clamp(level, 1, MaximumInfantryLevel);
        if (Format == MatchFormat.Rmul1v1)
            return new InfantryAttributes(InitialInfantryHp, 120, 80, 12);
        if (Format == MatchFormat.Rmul3v3)
        {
            var power = chassisPriority == ChassisPriority.Power;
            var burst = weaponPriority == WeaponPriority.Burst;
            return new InfantryAttributes(power ? 300 : 350, power ? 90 : 75, burst ? 230 : 88, burst ? 14 : 24);
        }

        var index = safeLevel - 1;
        return new InfantryAttributes(
            chassisPriority == ChassisPriority.Power ? PowerPriorityHp[index] : HealthPriorityHp[index],
            chassisPriority == ChassisPriority.Power ? PowerPriorityWatts[index] : HealthPriorityWatts[index],
            weaponPriority == WeaponPriority.Burst ? BurstHeat[index] : CoolingHeat[index],
            weaponPriority == WeaponPriority.Burst ? BurstCooling[index] : CoolingRates[index]);
    }

    public int GetLevelForExperience(int experience)
    {
        if (Format != MatchFormat.Rmuc7v7)
            return 1;
        var result = 1;
        for (var index = 1; index < LevelExperience.Length; index++)
        {
            if (experience < LevelExperience[index])
                break;
            result = index + 1;
        }
        return Math.Min(result, MaximumInfantryLevel);
    }

    public int GetExperienceThreshold(int level) =>
        Format == MatchFormat.Rmuc7v7 && level is >= 1 and <= 10
            ? LevelExperience[level - 1]
            : 0;

    public static double GetLogisticsLambda(int baseHpLost) => Math.Clamp(1.0 - Math.Clamp(baseHpLost, 0, 20000) / 20000.0, 0.5, 1.0);

    public static double GetFpvLinearResolutionScaleFromLambda(double logisticsLambda) => Math.Clamp(logisticsLambda, 0.5, 1.0);

    public static int Get17MmRawDamage(uint targetId)
    {
        _ = targetId;
        return Infantry17MmRawArmorDamage;
    }

    public static int ApplyBuffDamage(int rawDamage, double attackMultiplier, double defenseFraction, double vulnerabilityFraction)
    {
        if (rawDamage <= 0)
            return 0;
        var adjusted = rawDamage * Math.Max(0.0, attackMultiplier) * Math.Max(0.0, 1.0 - Math.Clamp(defenseFraction, 0.0, 1.0) + Math.Max(0.0, vulnerabilityFraction));
        return Math.Max(0, (int)Math.Round(adjusted, MidpointRounding.AwayFromZero));
    }
}
