using L = SimMaster.Core.LocalizationService;
namespace SimMaster.Core;

public enum ArenaMapId
{
    Arena7v7,
    Arena3v3,
    Arena1v1,
    LabFlat
}

public static class ArenaMapMetadata
{
    public static IReadOnlyList<ArenaMapId> AllMaps { get; } =
    [
        ArenaMapId.Arena7v7,
        ArenaMapId.Arena3v3,
        ArenaMapId.Arena1v1,
        ArenaMapId.LabFlat
    ];

    public static bool IsSelectable(ArenaMapId map) => map is
        ArenaMapId.Arena7v7 or ArenaMapId.Arena3v3 or ArenaMapId.Arena1v1 or ArenaMapId.LabFlat;

    public static bool HasOfficial7v7Props(ArenaMapId map) => map == ArenaMapId.Arena7v7;

    public static string GetArenaIdString(ArenaMapId map) => map switch
    {
        ArenaMapId.Arena3v3 => "rmul2027_3v3",
        ArenaMapId.Arena1v1 => "rmul2027_1v1",
        ArenaMapId.LabFlat => "lab_flat",
        _ => "rmuc2027_7v7"
    };

    public static bool TryParseArenaId(string? raw, out ArenaMapId map)
    {
        var key = (raw ?? string.Empty).Trim().ToLowerInvariant();
        switch (key)
        {
            case "rmuc2027_7v7":
            case "rmuc2027":
            case "7v7":
            case "arena7v7":
                map = ArenaMapId.Arena7v7;
                return true;
            case "rmul2027_3v3":
            case "3v3":
            case "arena3v3":
                map = ArenaMapId.Arena3v3;
                return true;
            case "rmul2027_1v1":
            case "1v1":
            case "arena1v1":
                map = ArenaMapId.Arena1v1;
                return true;
            case "lab_flat":
            case "flat":
            case "labflat":
                map = ArenaMapId.LabFlat;
                return true;
            default:
                map = ArenaMapId.Arena7v7;
                return false;
        }
    }

    public static string GetDisplayName(ArenaMapId map) => map switch
    {
        ArenaMapId.Arena7v7 => L.Get("arenaModels.Rmuc20277v7Arena"),
        ArenaMapId.Arena3v3 => L.Get("arenaModels.Rmul20273v3Arena"),
        ArenaMapId.Arena1v1 => L.Get("arenaModels.Rmul20271v1Arena"),
        ArenaMapId.LabFlat => L.Get("arenaModels.FlatArena"),
        _ => map.ToString()
    };

    public static string GetShortName(ArenaMapId map) => map switch
    {
        ArenaMapId.Arena7v7 => "7V7",
        ArenaMapId.Arena3v3 => "3V3",
        ArenaMapId.Arena1v1 => "1V1",
        ArenaMapId.LabFlat => L.Get("arenaModels.FlatArena2"),
        _ => map.ToString()
    };

    public static string GetDescription(ArenaMapId map) => map switch
    {
        ArenaMapId.Arena7v7 => L.Get("arenaModels.28M16MRmuc7"),
        ArenaMapId.Arena3v3 => L.Get("arenaModels.12M8MRmul5"),
        ArenaMapId.Arena1v1 => L.Get("arenaModels.5M5MInfantryDuel"),
        ArenaMapId.LabFlat => L.Get("arenaModels.InfiniteCalibrationGridFreePractice"),
        _ => ""
    };

    public static (float Width, float Depth) GetDimensions(ArenaMapId map) => map switch
    {
        ArenaMapId.Arena7v7 => (28f, 16f),
        ArenaMapId.Arena3v3 => (12f, 8f),
        ArenaMapId.Arena1v1 => (5f, 5f),
        ArenaMapId.LabFlat => (32f, 32f),
        _ => (28f, 16f)
    };

    public static MatchFormat GetLockedFormat(ArenaMapId map) => map switch
    {
        ArenaMapId.Arena7v7 => MatchFormat.Rmuc7v7,
        ArenaMapId.Arena3v3 => MatchFormat.Rmul3v3,
        ArenaMapId.Arena1v1 => MatchFormat.Rmul1v1,
        _ => MatchFormat.FreeRoam
    };

    public static MatchFormat GetDefaultFormat(ArenaMapId map) => GetLockedFormat(map);

    public static string GetLockedFormatLabel(ArenaMapId map) => map switch
    {
        ArenaMapId.Arena7v7 => L.Get("arenaModels.Rmuc7v77Min"),
        ArenaMapId.Arena3v3 => L.Get("arenaModels.Rmul3v35Min"),
        ArenaMapId.Arena1v1 => L.Get("arenaModels.InfantryDuel2Min"),
        ArenaMapId.LabFlat => L.Get("arenaModels.FreePracticeUnlimited"),
        _ => L.Get("arenaModels.FreePractice")
    };

    public static double GetDefaultDurationSeconds(MatchFormat format) => format switch
    {
        MatchFormat.Rmuc7v7 => 420.0,
        MatchFormat.Rmul3v3 => 300.0,
        MatchFormat.Rmul1v1 => 120.0,
        MatchFormat.FreeRoam => 999.0,
        _ => 420.0
    };

    public static string GetMatchPhaseDisplayName(MatchPhase phase, MatchFormat format) => GetPhaseMessage(phase, format).Text;

    public static RoomMessage GetPhaseMessage(MatchPhase phase, MatchFormat format) => phase switch
    {
        MatchPhase.Waiting => RoomMessage.Get("arenaModels.Standby"),
        MatchPhase.Preparation => format == MatchFormat.Rmul1v1 ? RoomMessage.Get("arenaModels.2MinPrep") : RoomMessage.Get("arenaModels.3MinPrep"),
        MatchPhase.SelfCheck => RoomMessage.Get("arenaModels.15SCheck"),
        MatchPhase.Countdown => RoomMessage.Get("arenaModels.5SCountdown"),
        MatchPhase.Running => RoomMessage.Get("arenaModels.InProgress"),
        MatchPhase.Paused => RoomMessage.Get("arenaModels.OfficialPause"),
        MatchPhase.Finished => RoomMessage.Get("arenaModels.MatchOver"),
        _ => new(phase.ToString(), phase.ToString())
    };

    public static string GetRoleDisplayName(SeatRole role) => role switch
    {
        SeatRole.RedPlayer => L.Get("arenaModels.RedTeam"),
        SeatRole.BluePlayer => L.Get("arenaModels.BlueTeam"),
        SeatRole.Spectator => L.Get("arenaModels.Spectator"),
        _ => role.ToString()
    };
}
