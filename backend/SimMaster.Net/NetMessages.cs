using SimMaster.Core;

namespace SimMaster.Net;

public enum RefereeCommandKind
{
    StartPreparation,
    SkipToSelfCheck,
    StartCountdown,
    StartMatch,
    Pause,
    Resume,
    Reset,
    AbortMatch,
    DeclareRedLoss,
    DeclareBlueLoss,
    IssueYellowCard,
    IssueRedCard,
    ReviveRobot,
    BothYellowCard,
    EjectAll,
    ReviveAll,
    SetRobotLevel,
    SetRedEconomy,
    SetBlueEconomy,
    SetRedBaseHp,
    SetBlueBaseHp,
    SetRedOutpostHp,
    SetBlueOutpostHp,
    SetRedScore,
    SetBlueScore,
    SetCurrentRound,
    SetTotalRounds
}

public sealed record LanBeaconPacket(
    string Magic,
    string RoomId,
    string RoomName,
    int Port,
    ArenaMapId MapId,
    MatchFormat Format,
    int MemberCount,
    int HostPid,
    long SentUnixMs,
    bool HasPassword = false,
    string RoomCode = "",
    bool AllowNewJoins = true,
    bool BroadcastInLobby = true,
    IReadOnlyList<string>? Tags = null);
