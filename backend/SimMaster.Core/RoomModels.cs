using L = SimMaster.Core.LocalizationService;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace SimMaster.Core;

public enum AppPage
{
    Splash,
    Menu,
    CreateRoom,
    JoinMatch,
    Arena,
    Settings
}

public enum CliRoleKind
{
    Player,
    Referee,
    Spectator
}

public enum LogLevel
{
    Debug,
    Info,
    Warn,
    Error
}

public enum ControlSourceMode
{
    DirectControl,
    McuRenode
}

public enum RoomNetworkMode
{
    Solo = 0,
    Lan = 1,
    Wan = 2
}

public enum VisionNavMode
{
    Off,
    LocalOrWsl,
    Docker
}

public static class SimFirmwareFormats
{
    public const string DisplayFilter = ".elf / .axf / .bin / .hex";
    public static readonly string[] Extensions = [".elf", ".axf", ".bin", ".hex"];

    public static bool IsSupportedPath(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return false;
        var ext = Path.GetExtension(path.Trim());
        return Extensions.Any(e => string.Equals(e, ext, StringComparison.OrdinalIgnoreCase));
    }

    public static string DescribeFormat(string? path)
    {
        if (string.IsNullOrWhiteSpace(path)) return L.Get("roomModels.NoFirmwareSelected");
        var ext = Path.GetExtension(path.Trim()).ToLowerInvariant();
        return ext switch
        {
            ".elf" => L.Get("roomModels.ElfDebugSymbols"),
            ".axf" => L.Get("roomModels.AxfKeilArmSymbols"),
            ".bin" => L.Get("roomModels.BinRawImage"),
            ".hex" => L.Get("roomModels.HexIntelHex"),
            _ => L.Get("roomModels.CustomFormat")
        };
    }
}

public static class RoomManagementPolicy
{
    public static string FormatHeaderMeta(RoomNetworkMode mode, string? roomName, int hostPort, string? hostAddress = null)
    {
        if (mode == RoomNetworkMode.Solo) return string.Empty;
        var cleanName = string.IsNullOrWhiteSpace(roomName) ? "SimMaster" : roomName.Trim();
        return hostPort > 0 && !string.IsNullOrWhiteSpace(hostAddress)
            ? $"{cleanName} ({hostAddress}:{hostPort})"
            : cleanName;
    }

    public static bool NeedsHostLeaveConfirmation(bool isHost, RoomNetworkMode mode, string localPeerId,
        IReadOnlyList<RoomSeatMember> members) =>
        isHost && mode is RoomNetworkMode.Lan or RoomNetworkMode.Wan
        && members.Any(member => !string.Equals(member.PeerId, localPeerId, StringComparison.Ordinal));

    public static bool CanToggleAdmin(bool actorIsHost, string actorPeerId, RoomSeatMember target) =>
        actorIsHost
        && !target.IsHost
        && !string.Equals(target.PeerId, actorPeerId, StringComparison.Ordinal);

    public static bool CanKickMember(bool actorIsHost, bool actorIsAdmin, string actorPeerId, RoomSeatMember target) =>
        (actorIsHost || actorIsAdmin)
        && !target.IsHost
        && !string.Equals(target.PeerId, actorPeerId, StringComparison.Ordinal)
        && (actorIsHost || !target.IsAdmin);

    public static bool CanKickRegularMembers(bool actorIsHost, bool actorIsAdmin) =>
        actorIsHost || actorIsAdmin;

    public static bool CanKickSpectators(bool actorIsHost, bool actorIsAdmin) =>
        actorIsHost || actorIsAdmin;

    public static bool CanRevokeAllAdmins(bool actorIsHost) => actorIsHost;

    public static bool IsRegularMemberKickTarget(RoomSeatMember member) =>
        !member.IsHost && !member.IsAdmin;

    public static bool IsSpectatorKickTarget(RoomSeatMember member) =>
        !member.IsHost && !member.IsAdmin && member.RobotSlot == RobotSlotId.Spectator;
}

public sealed record McuBoardSpec(
    string Id,
    string DisplayNameKey,
    string BoardModelKey)
{
    public string DisplayName => L.Get(DisplayNameKey);
    public string BoardModel => L.Get(BoardModelKey);
}

public enum MinimapVisibilityMode
{
    Off = 0,
    TeamOnly = 1,
    Both = 2
}

public sealed class LobbyRulesJsonConverter : JsonConverter<LobbyRules>
{
    public override LobbyRules Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType == JsonTokenType.Null)
            return new LobbyRules();

        using var doc = JsonDocument.ParseValue(ref reader);
        var root = doc.RootElement;
        if (root.ValueKind != JsonValueKind.Object)
            return new LobbyRules();

        static bool ReadBool(JsonElement obj, string name, bool fallback) =>
            obj.TryGetProperty(name, out var prop) && (prop.ValueKind == JsonValueKind.True || prop.ValueKind == JsonValueKind.False)
                ? prop.GetBoolean()
                : fallback;

        var allowExtraCameras = ReadBool(root, nameof(LobbyRules.AllowExtraCameras), true);
        var allowManualSentry = ReadBool(root, nameof(LobbyRules.AllowManualSentryControl), true);
        var allowDirectControl = ReadBool(root, nameof(LobbyRules.AllowDirectControl), true);
        var allowRobotUpright = ReadBool(root, nameof(LobbyRules.AllowRobotUpright), true);
        var allowDebugMode = ReadBool(root, nameof(LobbyRules.AllowDebugMode), true);
        var allowOverheadHp = ReadBool(root, nameof(LobbyRules.AllowOverheadHealthBars), true);

        MinimapVisibilityMode minimapMode;
        if (root.TryGetProperty(nameof(LobbyRules.MinimapVisibility), out var mvProp))
        {
            if (mvProp.ValueKind == JsonValueKind.Number && mvProp.TryGetInt32(out var mvInt))
                minimapMode = Enum.IsDefined(typeof(MinimapVisibilityMode), mvInt) ? (MinimapVisibilityMode)mvInt : MinimapVisibilityMode.Both;
            else if (mvProp.ValueKind == JsonValueKind.String && Enum.TryParse<MinimapVisibilityMode>(mvProp.GetString(), true, out var parsed))
                minimapMode = parsed;
            else
                minimapMode = MinimapVisibilityMode.Both;
        }
        else
        {
            var legacyMinimap = ReadBool(root, nameof(LobbyRules.AllowMinimap), true);
            var legacyEnemy = ReadBool(root, nameof(LobbyRules.AllowEnemyPositions), true);
            minimapMode = LobbyRules.FromLegacyMinimapFlags(legacyMinimap, legacyEnemy);
        }

        var manual = root.TryGetProperty(nameof(LobbyRules.ManualRules), out var mask)
            && mask.ValueKind == JsonValueKind.Number && mask.TryGetUInt32(out var flags)
            ? LobbyRules.ReadManualFlags(flags) : ManualRoomRules.None;
        return new LobbyRules(
            ManualRules: manual,
            FollowHostRobotParams: ReadBool(root, nameof(LobbyRules.FollowHostRobotParams), false),
            AllowExtraCameras: allowExtraCameras,
            AllowManualSentryControl: allowManualSentry,
            AllowDirectControl: allowDirectControl,
            AllowReturnToSpawn: ReadBool(root, nameof(LobbyRules.AllowReturnToSpawn), true),
            AllowRobotUpright: allowRobotUpright,
            AllowDebugMode: allowDebugMode,
            MinimapVisibility: minimapMode,
            AllowOverheadHealthBars: allowOverheadHp,
            ShowEnemyInfo: ReadBool(root, nameof(LobbyRules.ShowEnemyInfo), false));
    }

    public override void Write(Utf8JsonWriter writer, LobbyRules value, JsonSerializerOptions options)
    {
        writer.WriteStartObject();
        writer.WriteNumber(nameof(LobbyRules.ManualRules), (uint)value.ManualRules);
        writer.WriteBoolean(nameof(LobbyRules.FollowHostRobotParams), value.FollowHostRobotParams);
        writer.WriteBoolean(nameof(LobbyRules.AllowExtraCameras), value.AllowExtraCameras);
        writer.WriteBoolean(nameof(LobbyRules.AllowManualSentryControl), value.AllowManualSentryControl);
        writer.WriteBoolean(nameof(LobbyRules.AllowDirectControl), value.AllowDirectControl);
        writer.WriteBoolean(nameof(LobbyRules.AllowReturnToSpawn), value.AllowReturnToSpawn);
        writer.WriteBoolean(nameof(LobbyRules.AllowRobotUpright), value.AllowRobotUpright);
        writer.WriteBoolean(nameof(LobbyRules.AllowDebugMode), value.AllowDebugMode);
        writer.WriteNumber(nameof(LobbyRules.MinimapVisibility), (int)value.MinimapVisibility);
        writer.WriteBoolean(nameof(LobbyRules.AllowMinimap), value.AllowMinimap);
        writer.WriteBoolean(nameof(LobbyRules.AllowEnemyPositions), value.AllowEnemyPositions);
        writer.WriteBoolean(nameof(LobbyRules.ShowEnemyInfo), value.ShowEnemyInfo);
        writer.WriteBoolean(nameof(LobbyRules.AllowOverheadHealthBars), value.AllowOverheadHealthBars);
        writer.WriteEndObject();
    }
}

[Flags]
public enum ManualRoomRules : uint
{
    None = 0, Minimap = 1, HealthBars = 2, Cameras = 4, Upright = 8, Sentry = 16, EnemyInfo = 32,
    Direct = 64, Spawn = 256, FollowHostRobotParams = 32768
}

[JsonConverter(typeof(LobbyRulesJsonConverter))]
public sealed record LobbyRules(
    bool AllowExtraCameras = true,
    bool AllowManualSentryControl = true,
    bool AllowDirectControl = true,
    bool AllowRobotUpright = true,
    bool AllowDebugMode = true,
    MinimapVisibilityMode MinimapVisibility = MinimapVisibilityMode.Both,
    bool AllowOverheadHealthBars = true,
    bool ShowEnemyInfo = false,
    ManualRoomRules ManualRules = ManualRoomRules.None,
    bool AllowReturnToSpawn = true,
    bool FollowHostRobotParams = false)
{
    [JsonIgnore]
    public bool AllowMinimap => MinimapVisibility != MinimapVisibilityMode.Off;

    [JsonIgnore]
    public bool AllowEnemyPositions => MinimapVisibility == MinimapVisibilityMode.Both;

    public static MinimapVisibilityMode FromLegacyMinimapFlags(bool allowMinimap, bool allowEnemyPositions) =>
        !allowMinimap
            ? MinimapVisibilityMode.Off
            : (allowEnemyPositions ? MinimapVisibilityMode.Both : MinimapVisibilityMode.TeamOnly);

    // Keep the original bit positions. Bits 7 and 9–14 belonged to retired overrides.
    public static ManualRoomRules ReadManualFlags(uint flags) =>
        (ManualRoomRules)flags & (ManualRoomRules.Minimap | ManualRoomRules.HealthBars | ManualRoomRules.Cameras
            | ManualRoomRules.Upright | ManualRoomRules.Sentry | ManualRoomRules.EnemyInfo | ManualRoomRules.Direct
            | ManualRoomRules.Spawn | ManualRoomRules.FollowHostRobotParams);

    public bool AllowsSentryInput(RobotSlotId slot) =>
        AllowManualSentryControl || slot is not (RobotSlotId.Red7Sentry or RobotSlotId.Blue7Sentry);

    public bool CanSeeTeamInfo(RobotSlotId viewer, bool redTeam) =>
        ShowEnemyInfo || viewer == RobotSlotId.Spectator || ((int)viewer < 100) == redTeam;

    public static bool SupportsManualSentryToggle(ArenaMapId mapId) =>
        mapId is ArenaMapId.Arena7v7 or ArenaMapId.Arena3v3 or ArenaMapId.LabFlat;

    public static MinimapVisibilityMode GetDefaultMinimapVisibility(RoomNetworkMode networkMode, ArenaMapId mapId) =>
        networkMode == RoomNetworkMode.Solo ? MinimapVisibilityMode.Both
            : mapId == ArenaMapId.Arena7v7 ? MinimapVisibilityMode.TeamOnly : MinimapVisibilityMode.Off;

    public static LobbyRules CreateDefault(RoomNetworkMode networkMode, ArenaMapId mapId)
    {
        bool solo = networkMode == RoomNetworkMode.Solo;
        return new LobbyRules(solo, solo, true, solo, solo, GetDefaultMinimapVisibility(networkMode, mapId),
            solo, ShowEnemyInfo: solo, AllowReturnToSpawn: solo,
            FollowHostRobotParams: !solo);
    }

    public LobbyRules TrackChanges(LobbyRules previous)
    {
        var flags = previous.ManualRules | ManualRules;
        if (MinimapVisibility != previous.MinimapVisibility) flags |= ManualRoomRules.Minimap;
        if (AllowOverheadHealthBars != previous.AllowOverheadHealthBars) flags |= ManualRoomRules.HealthBars;
        if (AllowExtraCameras != previous.AllowExtraCameras) flags |= ManualRoomRules.Cameras;
        if (AllowDirectControl != previous.AllowDirectControl) flags |= ManualRoomRules.Direct;
        if (FollowHostRobotParams != previous.FollowHostRobotParams) flags |= ManualRoomRules.FollowHostRobotParams;
        if (AllowReturnToSpawn != previous.AllowReturnToSpawn) flags |= ManualRoomRules.Spawn;
        if (AllowRobotUpright != previous.AllowRobotUpright) flags |= ManualRoomRules.Upright;
        if (AllowManualSentryControl != previous.AllowManualSentryControl) flags |= ManualRoomRules.Sentry;
        if (ShowEnemyInfo != previous.ShowEnemyInfo) flags |= ManualRoomRules.EnemyInfo;
        return this with { ManualRules = flags };
    }

    public LobbyRules ForConfiguration(RoomNetworkMode mode, ArenaMapId map) => CreateDefault(mode, map);

    public IReadOnlyList<RoomMessage> DescribeChangesFrom(LobbyRules previous)
    {
        var changes = new List<RoomMessage>(9);
        if (FollowHostRobotParams != previous.FollowHostRobotParams)
            changes.Add(RoomMessage.Get(FollowHostRobotParams ? "roomModels.ParameterSyncOn" : "roomModels.ParameterSyncOff"));
        if (ShowEnemyInfo != previous.ShowEnemyInfo)
            changes.Add(ShowEnemyInfo ? RoomMessage.Get("roomModels.EnemyDetailsEnabled") : RoomMessage.Get("roomModels.EnemyDetailsHidden"));
        if (AllowOverheadHealthBars != previous.AllowOverheadHealthBars)
            changes.Add(AllowOverheadHealthBars ? RoomMessage.Get("roomModels.OverheadHpEnabled") : RoomMessage.Get("roomModels.OverheadHpHidden"));
        if (AllowExtraCameras != previous.AllowExtraCameras)
            changes.Add(AllowExtraCameras ? RoomMessage.Get("roomModels.FreeCameraEnabled") : RoomMessage.Get("roomModels.FreeCameraDisabled"));
        if (AllowDirectControl != previous.AllowDirectControl)
            changes.Add(AllowDirectControl ? RoomMessage.Get("roomModels.DirectEnabled") : RoomMessage.Get("roomModels.DirectDisabled"));
        if (AllowReturnToSpawn != previous.AllowReturnToSpawn)
            changes.Add(AllowReturnToSpawn ? RoomMessage.Get("roomModels.SpawnEnabled") : RoomMessage.Get("roomModels.SpawnDisabled"));
        if (AllowRobotUpright != previous.AllowRobotUpright)
            changes.Add(AllowRobotUpright ? RoomMessage.Get("roomModels.SelfRightingEnabled") : RoomMessage.Get("roomModels.SelfRightingDisabled"));
        if (AllowManualSentryControl != previous.AllowManualSentryControl)
            changes.Add(AllowManualSentryControl ? RoomMessage.Get("roomModels.ManualSentryControlEnabled") : RoomMessage.Get("roomModels.ManualSentryControlDisabled"));
        if (MinimapVisibility != previous.MinimapVisibility)
        {
            var label = MinimapVisibility switch
            {
                MinimapVisibilityMode.Off => RoomMessage.Get("roomModels.Off"),
                MinimapVisibilityMode.TeamOnly => RoomMessage.Get("roomModels.Allies"),
                _ => RoomMessage.Get("roomModels.Both")
            };
            changes.Add(RoomMessage.Format("roomModels.Minimap", label));
        }
        return changes;
    }
}

public sealed record SimulationConfig(
    ControlSourceMode ControlSource = ControlSourceMode.DirectControl,
    string FirmwarePath = "",
    int RenodeMips = 35,
    bool EnableGdbDebug = true,
    int GdbPort = 3333,
    VisionNavMode VisionNav = VisionNavMode.Off,
    string SelectedWslDistro = "",
    string SelectedDockerTarget = "",
    string DockerTarImportPath = "",
    string VirtualVideoDevice = "/dev/video10",
    string VirtualSerialDevice = "/dev/ttySIM0",
    string SelectedVehiclePackageId = RobotVehicleCatalog.DefaultPackageId,
    double TargetSimSpeed = 1.0,
    string OpenOcdBoardId = "",
    IReadOnlyDictionary<RobotSlotId, string>? SlotVehicles = null)
{
    public string VehicleFor(RobotSlotId slot) => SlotVehicles?.GetValueOrDefault(slot) ?? SelectedVehiclePackageId;

    public string VehicleLayoutKey => SlotVehicles is not { Count: > 0 } ? SelectedVehiclePackageId :
        SelectedVehiclePackageId + "|" + string.Join("|", SlotVehicles.OrderBy(pair => pair.Key)
            .Select(pair => $"{(int)pair.Key}={pair.Value}"));

    public SimulationConfig WithVehicle(RobotSlotId slot, string profileId)
    {
        var vehicle = RobotVehicleCatalog.Resolve(profileId);
        if (slot == RobotSlotId.Spectator)
            return this with { SelectedVehiclePackageId = vehicle.Id, OpenOcdBoardId = "" };
        if (RobotRoster2027.FindDescriptor(slot) is not { ShowInArenaTopBar: true })
            throw new ArgumentOutOfRangeException(nameof(slot));
        var next = SlotVehicles?.ToDictionary() ?? [];
        // Remember a deliberate choice even when it matches today's room default.
        next[slot] = vehicle.Id;
        return this with { SlotVehicles = next, OpenOcdBoardId = "" };
    }
}

public sealed record RoomSeatMember(
    string PeerId,
    string DisplayName,
    SeatRole Role,
    RobotSlotId RobotSlot,
    bool IsReady,
    bool IsHost,
    int ProcessId,
    bool IsAdmin = false,
    double RttMs = 0.0,
    bool IsOnline = true,
    ulong JoinSequence = 0,
    string Address = "");

public enum RoomEventSeverity
{
    Info = 0,
    Warn = 1,
    Error = 2,
    Success = 3
}

public sealed record RoomEvent(
    long UnixMs,
    RoomMessage Message,
    RoomEventSeverity Severity = RoomEventSeverity.Info,
    int TargetTeam = 0)
{
    public string Text => Message.Text;

    public bool IsVisibleTo(RobotSlotId slot)
    {
        if (TargetTeam == 0) return true;
        return RobotRoster2027.GetSeatRole(slot) switch
        {
            SeatRole.RedPlayer => (TargetTeam & 1) != 0,
            SeatRole.BluePlayer => (TargetTeam & 2) != 0,
            _ => false
        };
    }
}

public sealed record RoomSnapshot(
    string RoomId,
    string RoomName,
    string HostAddress,
    int HostPort,
    ArenaMapId MapId,
    MatchFormat Format,
    LobbyRules Rules,
    SimulationConfig SimConfig,
    bool InArena,
    IReadOnlyList<RoomSeatMember> Members,
    MatchStateSnapshot MatchState,
    long ServerUnixMs,
    string RoomPassword = "",
    bool AllowLanJoin = true,
    bool AllowWanJoin = false,
    bool HasPassword = false,
    RoomNetworkMode NetworkMode = RoomNetworkMode.Solo,
    bool AcceptsNewConnections = true,
    string RoomCode = "",
    bool BroadcastInLobby = false,
    IReadOnlyList<RoomEvent>? SystemEvents = null,
    long BgmEpochUnixMs = 0)
{
    public RobotParameters RobotParameters { get; init; } = new();
}

public sealed record DiscoveredLanRoom(
    string RoomId,
    string RoomName,
    string HostIp,
    int Port,
    ArenaMapId MapId,
    MatchFormat Format,
    int MemberCount,
    int HostPid,
    DateTimeOffset LastSeenUtc,
    bool HasPassword = false,
    string RoomCode = "",
    bool AllowNewJoins = true,
    bool BroadcastInLobby = false,
    IReadOnlyList<string>? Tags = null);

public static class RoomAudioClock
{
    public static long NextEpoch(long previous) => Math.Max(previous + 1, DateTimeOffset.UtcNow.ToUnixTimeMilliseconds());

    public static MatchPhase Track(MatchStateSnapshot state)
    {
        var phase = state.Phase == MatchPhase.Paused ? state.PausedFromPhase : state.Phase;
        return phase == MatchPhase.SelfCheck ? MatchPhase.Preparation : phase;
    }

    public static long DriftMs(long cursorMs, long targetMs, long durationMs)
    {
        if (durationMs <= 0) return 0;
        var delta = targetMs % durationMs - cursorMs % durationMs;
        if (delta > durationMs / 2) return delta - durationMs;
        if (delta < -durationMs / 2) return delta + durationMs;
        return delta;
    }

    public static long? CorrectionMs(long cursorMs, long elapsedMs, long durationMs)
    {
        if (durationMs <= 0 || elapsedMs < 0) return null;
        var target = elapsedMs % durationMs;
        return Math.Abs(DriftMs(cursorMs, target, durationMs)) > 120 ? target : null;
    }

    public static long ComputeSyncedSeekMs(long serverNowUnixMs, long bgmEpochUnixMs, long durationMs)
    {
        if (durationMs <= 0 || bgmEpochUnixMs <= 0) return 0L;
        var elapsed = serverNowUnixMs - bgmEpochUnixMs;
        if (elapsed <= 0) return 0L;
        return elapsed % durationMs;
    }
}

public sealed record WanServerBookmark(
    string Remark,
    string Endpoint,
    string LastKnownServerName = "");
