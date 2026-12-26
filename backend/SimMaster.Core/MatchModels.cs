using SimMaster.Referee;
using L = SimMaster.Core.LocalizationService;
namespace SimMaster.Core;

public enum MatchFormat
{
    Rmuc7v7,
    Rmul3v3,
    Rmul1v1,
    FreeRoam
}

public enum SeatRole
{
    RedPlayer,
    BluePlayer,
    Spectator
}

public enum RobotSlotId
{
    Spectator = 0,
    Red1Heavy = 1,
    Red3Infantry = 3,
    Red4Infantry = 4,
    Red6Aerial = 6,
    Red7Sentry = 7,
    Red8Dart = 8,
    Red9Radar = 9,
    Blue1Heavy = 101,
    Blue3Infantry = 103,
    Blue4Infantry = 104,
    Blue6Aerial = 106,
    Blue7Sentry = 107,
    Blue8Dart = 108,
    Blue9Radar = 109
}

public enum MatchPhase
{
    Waiting,
    Preparation,
    SelfCheck,
    Countdown,
    Running,
    Paused,
    Finished
}

public sealed record RobotSlotDescriptor(
    RobotSlotId Slot,
    bool IsRed,
    int Number,
    string ShortCode,
    string RoleKey,
    int DefaultMaxHp,
    bool IsSentry = false,
    bool IsAutoReserved = false,
    bool ShowInArenaTopBar = true)
{
    public string RoleName => L.Get(RoleKey);
    public string FullLabel => $"{L.Get(IsRed ? "common.Red" : "common.Blue")} {Number} {RoleName}";
    public string CompactLabel => $"{Number} {RoleName}";
}

public readonly record struct RobotStatus(string Text, RoomEventSeverity Severity)
{
    public static RobotStatus Resolve(bool ejected, bool alive, bool online, bool weak, double remaining)
    {
        if (ejected) return new(L.Get("matchModels.Ejected"), RoomEventSeverity.Error);
        if (!alive) return new(L.Get("matchModels.Destroyed"), RoomEventSeverity.Error);
        if (!online) return new(L.Get("matchModels.Offline"), RoomEventSeverity.Warn);
        if (weak) return new(L.Get("matchModels.Weakness"), RoomEventSeverity.Warn);
        if (remaining > 0.05) return new(L.Format("matchModels.InCombatS", Math.Ceiling(remaining)), RoomEventSeverity.Warn);
        return new(L.Get("matchModels.Idle"), RoomEventSeverity.Info);
    }
}

public sealed record RobotMatchUnitState(
    RobotSlotId Slot,
    int Hp,
    int MaxHp,
    int YellowCards = 0,
    bool IsRedCardEjected = false,
    bool IsOnline = false,
    int Level = 1,
    bool HasEverJoined = false,
    double YellowWindowSeconds = 0,
    double ScreenBlockSeconds = 0,
    double ChassisCutSeconds = 0)
{
    public uint RobotId => (uint)Slot;
    public RefereeTeam Team => (int)Slot < 100 ? RefereeTeam.Red : RefereeTeam.Blue;
    public bool IsHeavy => (int)Slot % 100 == 1;
    public bool IsAlive => Hp > 0 && !IsRedCardEjected;
    public double Heat { get; init; }
    public int HeatLimit { get; init; }
    public double CoolingPerSecond { get; init; }
    public int AllowedAmmo { get; init; }
    public int PenaltyPercent { get; init; }
    public RobotSlotId PenaltyOffender { get; init; }
    public int SentryMinutesCollected { get; init; }
    public int ReserveAmmo { get; init; }
    public double OverpowerRemainingSeconds { get; init; }
    public long AvailableAmmo => (long)AllowedAmmo + (IsHeavy ? ReserveAmmo / 10 : ReserveAmmo);
    public bool HasShooterPower(MatchStateSnapshot match) => IsAlive && !IsLoggedOut && !IsFireLocked
        && match.Phase != MatchPhase.Finished && (!match.InMatch || AvailableAmmo > 0);
    public double Experience { get; init; }
    public double FireLockRemainingSeconds { get; init; }
    public double FireLockTotalSeconds { get; init; }
    public bool IsMatchFireLocked { get; init; }
    public bool IsHeatLocked { get; init; }
    public bool IsLoggedOut { get; init; }
    public double HeatAtLock { get; init; }
    public uint LastAcceptedShot { get; init; }
    public double EffectiveCoolingPerSecond
    {
        get
        {
            var rate = CoolingPerSecond;
            foreach (var buff in Buffs)
            {
                if (buff.Kind == RefereeBuffKind.CoolingMultiplier) rate = Math.Max(rate, CoolingPerSecond * buff.Value);
                if (buff.Kind == RefereeBuffKind.CoolingBonus) rate = Math.Max(rate, CoolingPerSecond + buff.Value);
            }
            return rate;
        }
    }
    public bool IsFireLocked { get; init; }
    public bool IsFpvDisabled { get; init; }
    public double OutOfCombatRemainingSeconds { get; init; }
    public double RespawnRemainingSeconds { get; init; }
    public double InvulnerableRemainingSeconds { get; init; }
    public ChassisPriority ChassisPriority { get; init; }
    public WeaponPriority WeaponPriority { get; init; }
    public IReadOnlyList<RefereeBuff> Buffs { get; init; } = [];
    public long DamageDealt { get; init; }
    public int Kills { get; init; }
    public bool CanBuyHere { get; init; }
    public double DeliverySeconds { get; init; }
    public ulong RfidMask { get; init; }
    public int ChassisPowerWatts { get; init; }
    public bool IsWeak { get; init; }
    public double InvulnerableElapsedSeconds { get; init; }
    public double RespawnPowerBoostSeconds { get; init; }
    public double CaptureSeconds { get; init; }
    public double CaptureHoldSeconds { get; init; }
    public bool IsFortressActive { get; init; }
    public double WeaknessRemainingSeconds { get; init; }
    public double WeaknessTotalSeconds { get; init; }
    public double InvulnerableTotalSeconds { get; init; }
    public double PendingAmmoDelaySeconds { get; init; }
    public double PendingHealDelaySeconds { get; init; }
    public double RespawnTotalSeconds { get; init; }
    public int PendingAmmo { get; init; }
    public int PendingHealAmount { get; init; }
    public bool ReadBarRespawn { get; init; }

    public RobotMatchUnitState ResetHealth() => this with { Hp = IsRedCardEjected ? 0 : MaxHp };
}

public sealed record MatchStateSnapshot(
    MatchPhase Phase = MatchPhase.Waiting,
    double RemainingSeconds = 420.0,
    double TotalSeconds = 420.0,
    MatchPhase PausedFromPhase = MatchPhase.Running,
    int RedScore = 0,
    int BlueScore = 0,
    RoomMessage LastMessage = default,
    long Sequence = 0,
    long EventSequence = 0,
    int CurrentRound = 1,
    int TotalRounds = 3,
    RoomEventSeverity LastEventSeverity = RoomEventSeverity.Info,
    long ResetSequence = 0)
{
    public IReadOnlyList<RobotMatchUnitState> Robots { get; init; } = [];
    public RefereeTeamSnapshot Red { get; init; } = new(RefereeTeam.Red, 800, 600, 10000, 1000, 0, 0, 0, null, null);
    public RefereeTeamSnapshot Blue { get; init; } = new(RefereeTeam.Blue, 800, 600, 10000, 1000, 0, 0, 0, null, null);
    public bool CanOpenSupply(RobotSlotId slot) => slot != RobotSlotId.Spectator
        && Phase != MatchPhase.Finished && Format != MatchFormat.Rmul1v1
        && RobotRoster2027.FindDescriptor(slot)?.IsSentry != true;
    public bool CanBuyRespawn(RobotSlotId slot)
    {
        if (Format != MatchFormat.Rmuc7v7 || Phase is MatchPhase.Finished or MatchPhase.Paused) return false;
        var unit = Robots.FirstOrDefault(robot => robot.Slot == slot);
        if (unit is not { IsAlive: false, IsOnline: true, IsRedCardEjected: false }) return false;
        var team = unit.Team == RefereeTeam.Red ? Red : Blue;
        return IsPractice || team.Gold >= RefereeTeamSnapshot.ImmediateRespawnCost(MatchElapsedSeconds, unit.Level);
    }

    public bool IsPractice => (Phase == MatchPhase.Paused ? PausedFromPhase : Phase)
        is MatchPhase.Waiting or MatchPhase.Preparation or MatchPhase.SelfCheck or MatchPhase.Countdown;
    public bool InMatch => Format != MatchFormat.FreeRoam &&
        (Phase == MatchPhase.Running || Phase == MatchPhase.Paused && PausedFromPhase == MatchPhase.Running);
    public double MatchRemainingSeconds => Phase is MatchPhase.Running or MatchPhase.Finished ||
        Phase == MatchPhase.Paused && PausedFromPhase == MatchPhase.Running
            ? RemainingSeconds : ArenaMapMetadata.GetDefaultDurationSeconds(Format);
    public MatchFormat Format { get; init; }
    public PowerRuneState? Rune { get; init; }
    public double MatchElapsedSeconds { get; init; }
    public RefereeTeam? Winner { get; init; }
    public IReadOnlyList<RefereeControlZoneSnapshot> ControlZones { get; init; } = [];
    public IReadOnlyList<RefereeTerritorySnapshot> Territories { get; init; } = [];
    public double RedLogisticsLambda { get; init; }
    public double BlueLogisticsLambda { get; init; }
    public bool RedBaseInvulnerable { get; init; }
    public bool BlueBaseInvulnerable { get; init; }
    public string WinReasonText => MatchWinReasonText.ToDisplayText(WinReason);
    public bool Aborted { get; init; }
    public int StoppedOutposts { get; init; }
    public int RedRebuilds { get; init; }
    public int BlueRebuilds { get; init; }
    public int RedFortressSpent { get; init; }
    public int BlueFortressSpent { get; init; }
    public double RedFortressSeconds { get; init; }
    public double BlueFortressSeconds { get; init; }
    public int OpenBaseMask { get; init; }
    public RefereeTeam RedOutpostOwner { get; init; }
    public RefereeTeam BlueOutpostOwner { get; init; } = RefereeTeam.Blue;
    public MatchWinReason WinReason { get; init; }
}

public static class RobotRoster2027
{
    public static readonly IReadOnlyList<RobotSlotDescriptor> AllDescriptors =
    [
        new(RobotSlotId.Red1Heavy, true, 1, "R1", "matchModels.Hero", 500),
        new(RobotSlotId.Red3Infantry, true, 3, "R3", "matchModels.Infantry", 200),
        new(RobotSlotId.Red4Infantry, true, 4, "R4", "matchModels.Infantry", 200),
        new(RobotSlotId.Red6Aerial, true, 6, "R6", "matchModels.Aerial", 200, IsAutoReserved: true, ShowInArenaTopBar: true),
        new(RobotSlotId.Red7Sentry, true, 7, "R7", "matchModels.Sentry", 400, IsSentry: true),
        new(RobotSlotId.Red8Dart, true, 8, "R8", "matchModels.Dart", 0, IsAutoReserved: true, ShowInArenaTopBar: false),
        new(RobotSlotId.Red9Radar, true, 9, "R9", "matchModels.Radar", 0, IsAutoReserved: true, ShowInArenaTopBar: false),

        new(RobotSlotId.Blue1Heavy, false, 1, "B1", "matchModels.Hero", 500),
        new(RobotSlotId.Blue3Infantry, false, 3, "B3", "matchModels.Infantry", 200),
        new(RobotSlotId.Blue4Infantry, false, 4, "B4", "matchModels.Infantry", 200),
        new(RobotSlotId.Blue6Aerial, false, 6, "B6", "matchModels.Aerial", 200, IsAutoReserved: true, ShowInArenaTopBar: true),
        new(RobotSlotId.Blue7Sentry, false, 7, "B7", "matchModels.Sentry", 400, IsSentry: true),
        new(RobotSlotId.Blue8Dart, false, 8, "B8", "matchModels.Dart", 0, IsAutoReserved: true, ShowInArenaTopBar: false),
        new(RobotSlotId.Blue9Radar, false, 9, "B9", "matchModels.Radar", 0, IsAutoReserved: true, ShowInArenaTopBar: false)
    ];

    public static bool SupportsLevel(RobotSlotId slot) => slot is
        RobotSlotId.Red1Heavy or RobotSlotId.Red3Infantry or RobotSlotId.Red4Infantry or
        RobotSlotId.Blue1Heavy or RobotSlotId.Blue3Infantry or
        RobotSlotId.Blue4Infantry;

    public static IReadOnlyList<RobotSlotDescriptor> GetLobbyRosterForMap(ArenaMapId mapId, bool redSide)
    {
        var list = AllDescriptors.Where(d => d.IsRed == redSide);
        return mapId switch
        {
            ArenaMapId.Arena7v7 => list.ToList(),
            ArenaMapId.Arena3v3 => list.Where(d => d.Number is 1 or 3 or 7).ToList(),
            ArenaMapId.Arena1v1 => list.Where(d => d.Number is 3).ToList(),
            // UI-1.6: LabFlat uses full 7V7 roster (including greyed-out unselectable 6 Aerial slot)
            ArenaMapId.LabFlat => list.ToList(),
            _ => list.ToList()
        };
    }

    public static IReadOnlyList<RobotSlotDescriptor> GetRosterForMap(ArenaMapId mapId, bool redSide) =>
        GetLobbyRosterForMap(mapId, redSide).Where(d => d.ShowInArenaTopBar).ToList();

    public static IReadOnlyList<RobotSlotDescriptor> GetFullRosterForMap(ArenaMapId mapId) =>
        GetRosterForMap(mapId, true).Concat(GetRosterForMap(mapId, false)).ToList();

    public static IReadOnlyList<RobotSlotId> GetLoginableSlotsForMap(ArenaMapId mapId) =>
        GetFullRosterForMap(mapId)
            .Where(d => IsSlotSelectable(d.Slot, mapId, LobbyRules.CreateDefault(RoomNetworkMode.Solo, mapId)))
            .Select(d => d.Slot)
            .ToList();

    public static int GetDefaultMaxHpForMap(ArenaMapId mapId, RobotSlotId slot)
    {
        var desc = FindDescriptor(slot);
        if (desc is null) return 200;
        return mapId switch
        {
            // RMUL 2027 Chapter 4: 1V1 Infantry initial/max HP = 200
            ArenaMapId.Arena1v1 => 200,
            // RMUL 2027 Chapter 3: 3V3 Heavy 450 (42mm ready), Infantry 350 (default HP-priority), Sentry 400
            ArenaMapId.Arena3v3 => desc.Number switch
            {
                1 => 450,
                3 => 350,
                7 => 400,
                _ => desc.DefaultMaxHp
            },
            _ => desc.DefaultMaxHp
        };
    }

    public static RobotSlotDescriptor? FindDescriptor(RobotSlotId slot) =>
        AllDescriptors.FirstOrDefault(d => d.Slot == slot);

    public static SeatRole GetSeatRole(RobotSlotId slot)
    {
        if (slot == RobotSlotId.Spectator) return SeatRole.Spectator;
        return (int)slot < 100 ? SeatRole.RedPlayer : SeatRole.BluePlayer;
    }

    public static bool IsSlotSelectable(RobotSlotId slot, ArenaMapId mapId, LobbyRules rules)
    {
        if (slot == RobotSlotId.Spectator) return true;
        var desc = FindDescriptor(slot);
        if (desc is null) return false;
        if (desc.IsAutoReserved) return false;
        var inMap = GetFullRosterForMap(mapId).Any(d => d.Slot == slot);
        if (!inMap) return false;
        return desc.Number is 3 or 4 or 7;
    }

    public static string GetSlotDisplayName(RobotSlotId slot)
    {
        if (slot == RobotSlotId.Spectator) return L.Get("arenaModels.Spectator");
        var desc = FindDescriptor(slot);
        return desc is not null ? desc.FullLabel : slot.ToString();
    }

    public static string GetSlotShortCode(RobotSlotId slot)
    {
        if (slot == RobotSlotId.Spectator) return "OBS";
        var desc = FindDescriptor(slot);
        return desc is not null ? desc.ShortCode : slot.ToString();
    }

    public static IReadOnlyList<RobotMatchUnitState> CreateDefaultUnits(ArenaMapId mapId) =>
        GetFullRosterForMap(mapId)
            .Select(d =>
            {
                var hp = GetDefaultMaxHpForMap(mapId, d.Slot);
                return new RobotMatchUnitState(d.Slot, hp, hp, 0, false, IsOnline: false, Level: 1, HasEverJoined: false);
            })
            .ToList();
}
