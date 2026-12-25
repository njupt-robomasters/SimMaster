using L = SimMaster.Core.LocalizationService;
using SimMaster.Core;
using SimMaster.Proto;

namespace SimMaster.Net;

public static class RoomSnapshotMapper
{
    public static string FormatJoinReject(JoinRejectCode code) => code switch
    {
        JoinRejectCode.JoinRejectRoomLocked => L.Get("roomSnapshotMapper.RoomLocked"),
        JoinRejectCode.JoinRejectWrongPassword => L.Get("roomSnapshotMapper.IncorrectPassword"),
        JoinRejectCode.JoinRejectMissingRobot => L.Get("roomSnapshotMapper.RobotPackageMissing"),
        _ => L.Get("roomSnapshotMapper.JoinRequestDeclined")
    };

    public static string FormatSeatReject(SeatRejectCode code) => code switch
    {
        SeatRejectCode.SeatRejectUnavailable => L.Get("roomSessionService.RobotUnavailableOrManualControlDisabled"),
        SeatRejectCode.SeatRejectOccupied => L.Get("roomSessionService.SeatAlreadyOccupied"),
        SeatRejectCode.SeatRejectMissingRobot => L.Get("roomSnapshotMapper.RobotPackageMissing"),
        _ => L.Get("roomSnapshotMapper.LoginFailed")
    };

    public static string FormatMembershipEnd(MembershipEndCode code) => code switch
    {
        MembershipEndCode.MembershipEndKicked => L.Get("roomSnapshotMapper.AModeratorRemovedYouFromThe"),
        MembershipEndCode.MembershipEndKickedSpectator => L.Get("roomSnapshotMapper.AModeratorRemovedYouFromThe2"),
        MembershipEndCode.MembershipEndHostClosed => L.Get("lanRoomClient.HostClosedTheRoom"),
        _ => L.Get("lanRoomClient.HostConnectionLost")
    };

    public static LobbyRulesState EncodeRules(LobbyRules rules) => new()
    {
        FollowHostRobotParams = rules.FollowHostRobotParams,
        AllowExtraCameras = rules.AllowExtraCameras,
        AllowManualSentryControl = rules.AllowManualSentryControl,
        AllowDirectControl = rules.AllowDirectControl,
        AllowReturnToSpawn = rules.AllowReturnToSpawn,
        AllowRobotUpright = rules.AllowRobotUpright,
        AllowDebugMode = rules.AllowDebugMode,
        MinimapVisibility = (uint)rules.MinimapVisibility,
        AllowOverheadHealthBars = rules.AllowOverheadHealthBars,
        ShowEnemyInfo = rules.ShowEnemyInfo,
        ManualRules = (uint)rules.ManualRules
    };

    public static LobbyRules DecodeRules(LobbyRulesState rules) => new(
        rules.AllowExtraCameras,
        rules.AllowManualSentryControl,
        rules.AllowDirectControl,
        rules.AllowRobotUpright,
        rules.AllowDebugMode,
        Enum.IsDefined(typeof(MinimapVisibilityMode), (int)rules.MinimapVisibility)
            ? (MinimapVisibilityMode)rules.MinimapVisibility
            : MinimapVisibilityMode.Both,
        rules.AllowOverheadHealthBars, rules.ShowEnemyInfo, LobbyRules.ReadManualFlags(rules.ManualRules),
        AllowReturnToSpawn: rules.AllowReturnToSpawn,
        FollowHostRobotParams: rules.FollowHostRobotParams);

    public static RobotParametersState EncodeParameters(RobotParameters value, RobotParameters? previous = null)
    {
        var state = new RobotParametersState();
        if (previous?.DirectControlMoveSpeedMps != value.DirectControlMoveSpeedMps)
            state.DirectControlMoveSpeedMps = value.DirectControlMoveSpeedMps;
        if (previous?.DirectControlSpinRateRadS != value.DirectControlSpinRateRadS)
            state.DirectControlSpinRateRadS = value.DirectControlSpinRateRadS;
        if (previous?.DirectControlMoveAccelMps2 != value.DirectControlMoveAccelMps2)
            state.DirectControlMoveAccelMps2 = value.DirectControlMoveAccelMps2;
        if (previous?.DirectControlSpinAccelRadS2 != value.DirectControlSpinAccelRadS2)
            state.DirectControlSpinAccelRadS2 = value.DirectControlSpinAccelRadS2;
        if (previous?.JumpHeightM != value.JumpHeightM)
            state.JumpHeightM = value.JumpHeightM;
        if (previous?.WheelFriction != value.WheelFriction)
            state.WheelFriction = value.WheelFriction;
        if (previous?.SuperCapEnabled != value.SuperCapEnabled)
            state.SuperCapEnabled = value.SuperCapEnabled;
        if (previous?.ChassisUnlimitedPower != value.ChassisUnlimitedPower)
            state.ChassisUnlimitedPower = value.ChassisUnlimitedPower;
        if (previous?.ProjectileMuzzleSpeedMps != value.ProjectileMuzzleSpeedMps)
            state.ProjectileMuzzleSpeedMps = value.ProjectileMuzzleSpeedMps;
        if (previous?.DirectControlFireRateHz != value.DirectControlFireRateHz)
            state.DirectControlFireRateHz = value.DirectControlFireRateHz;
        if (previous?.ProjectileSpeedRangeMps != value.ProjectileSpeedRangeMps)
            state.ProjectileSpeedRangeMps = value.ProjectileSpeedRangeMps;
        if (previous?.DispersionDistanceM != value.DispersionDistanceM)
            state.DispersionDistanceM = value.DispersionDistanceM;
        if (previous?.DirectControlHeatProtectionEnabled != value.DirectControlHeatProtectionEnabled)
            state.DirectControlHeatProtectionEnabled = value.DirectControlHeatProtectionEnabled;
        if (previous?.AutoAimMode != value.AutoAimMode)
            state.AutoAimMode = (int)value.AutoAimMode;
        if (previous?.AutoAimFovDeg != value.AutoAimFovDeg)
            state.AutoAimFovDeg = value.AutoAimFovDeg;
        if (previous?.SupplyVoltage != value.SupplyVoltage)
            state.SupplyVoltage = value.SupplyVoltage;
        if (previous?.BatteryResistanceMilliOhm != value.BatteryResistanceMilliOhm)
            state.BatteryResistanceMilliOhm = value.BatteryResistanceMilliOhm;
        return state;
    }

    public static RobotParameters DecodeParameters(RobotParametersState state, RobotParameters? previous = null)
    {
        var current = previous ?? new RobotParameters();
        return (current with
        {
            DirectControlMoveSpeedMps = state.HasDirectControlMoveSpeedMps ? state.DirectControlMoveSpeedMps : current.DirectControlMoveSpeedMps,
            DirectControlSpinRateRadS = state.HasDirectControlSpinRateRadS ? state.DirectControlSpinRateRadS : current.DirectControlSpinRateRadS,
            DirectControlMoveAccelMps2 = state.HasDirectControlMoveAccelMps2 ? state.DirectControlMoveAccelMps2 : current.DirectControlMoveAccelMps2,
            DirectControlSpinAccelRadS2 = state.HasDirectControlSpinAccelRadS2 ? state.DirectControlSpinAccelRadS2 : current.DirectControlSpinAccelRadS2,
            JumpHeightM = state.HasJumpHeightM ? state.JumpHeightM : current.JumpHeightM,
            WheelFriction = state.HasWheelFriction ? state.WheelFriction : current.WheelFriction,
            SuperCapEnabled = state.HasSuperCapEnabled ? state.SuperCapEnabled : current.SuperCapEnabled,
            ChassisUnlimitedPower = state.HasChassisUnlimitedPower ? state.ChassisUnlimitedPower : current.ChassisUnlimitedPower,
            ProjectileMuzzleSpeedMps = state.HasProjectileMuzzleSpeedMps ? state.ProjectileMuzzleSpeedMps : current.ProjectileMuzzleSpeedMps,
            DirectControlFireRateHz = state.HasDirectControlFireRateHz ? state.DirectControlFireRateHz : current.DirectControlFireRateHz,
            ProjectileSpeedRangeMps = state.HasProjectileSpeedRangeMps ? state.ProjectileSpeedRangeMps : current.ProjectileSpeedRangeMps,
            DispersionDistanceM = state.HasDispersionDistanceM ? state.DispersionDistanceM : current.DispersionDistanceM,
            DirectControlHeatProtectionEnabled = state.HasDirectControlHeatProtectionEnabled ? state.DirectControlHeatProtectionEnabled : current.DirectControlHeatProtectionEnabled,
            AutoAimMode = state.HasAutoAimMode ? (AutoAimMode)state.AutoAimMode : current.AutoAimMode,
            AutoAimFovDeg = state.HasAutoAimFovDeg ? state.AutoAimFovDeg : current.AutoAimFovDeg,
            SupplyVoltage = state.HasSupplyVoltage ? state.SupplyVoltage : current.SupplyVoltage,
            BatteryResistanceMilliOhm = state.HasBatteryResistanceMilliOhm ? state.BatteryResistanceMilliOhm : current.BatteryResistanceMilliOhm,
        }).Normalize();
    }

    public static SimulationConfigState EncodeSimulation(SimulationConfig config) => new()
    {
        ControlSource = (uint)config.ControlSource,
        FirmwarePath = config.FirmwarePath ?? string.Empty,
        RenodeMips = config.RenodeMips,
        EnableGdbDebug = config.EnableGdbDebug,
        GdbPort = config.GdbPort,
        VisionNav = (uint)config.VisionNav,
        SelectedWslDistro = config.SelectedWslDistro ?? string.Empty,
        SelectedDockerTarget = config.SelectedDockerTarget ?? string.Empty,
        DockerTarImportPath = config.DockerTarImportPath ?? string.Empty,
        VirtualVideoDevice = config.VirtualVideoDevice ?? string.Empty,
        VirtualSerialDevice = config.VirtualSerialDevice ?? string.Empty,
        SelectedVehiclePackageId = config.SelectedVehiclePackageId ?? string.Empty,
        TargetSimSpeed = config.TargetSimSpeed,
        OpenOcdBoardId = config.OpenOcdBoardId ?? string.Empty,
        SlotVehicles = { config.SlotVehicles?.ToDictionary(p => (uint)p.Key, p => p.Value) ?? [] }
    };

    public static SimulationConfig DecodeSimulation(SimulationConfigState config) => new(
        Enum.IsDefined(typeof(ControlSourceMode), (int)config.ControlSource) ? (ControlSourceMode)config.ControlSource : ControlSourceMode.DirectControl,
        config.FirmwarePath,
        config.RenodeMips,
        config.EnableGdbDebug,
        config.GdbPort,
        Enum.IsDefined(typeof(VisionNavMode), (int)config.VisionNav) ? (VisionNavMode)config.VisionNav : VisionNavMode.Off,
        config.SelectedWslDistro,
        config.SelectedDockerTarget,
        config.DockerTarImportPath,
        config.VirtualVideoDevice,
        config.VirtualSerialDevice,
        config.SelectedVehiclePackageId,
        config.TargetSimSpeed,
        config.OpenOcdBoardId,
        config.SlotVehicles.Count == 0 ? null : config.SlotVehicles.ToDictionary(p => (RobotSlotId)p.Key, p => p.Value));

    public static RoomMeta EncodeMeta(RoomSnapshot room)
    {
        var output = new RoomMeta
        {
            RoomId = room.RoomId ?? string.Empty,
            RoomName = room.RoomName ?? string.Empty,
            HostAddress = room.HostAddress ?? string.Empty,
            HostPort = (uint)Math.Max(0, room.HostPort),
            MapId = room.MapId.ToString(),
            Format = room.Format.ToString(),
            Rules = EncodeRules(room.Rules),
            RobotParameters = room.Rules.FollowHostRobotParams ? EncodeParameters(room.RobotParameters) : null,
            SimConfig = EncodeSimulation(room.SimConfig),
            InArena = room.InArena,
            RoomPassword = string.Empty,
            AllowLanJoin = room.AllowLanJoin,
            AllowWanJoin = room.AllowWanJoin,
            HasPassword = room.HasPassword,
            NetworkMode = (uint)room.NetworkMode,
            AcceptsNewConnections = room.AcceptsNewConnections,
            RoomCode = room.RoomCode ?? string.Empty,
            BroadcastInLobby = room.BroadcastInLobby,
            BgmEpochUnixMs = room.BgmEpochUnixMs
        };
        output.Members.Add(room.Members.Select(member => new RoomMember
        {
            PeerId = member.PeerId ?? string.Empty,
            DisplayName = member.DisplayName ?? string.Empty,
            Role = (uint)member.Role,
            RobotId = (uint)member.RobotSlot,
            IsReady = member.IsReady,
            IsOwner = member.IsHost,
            IsAdmin = member.IsAdmin,
            ProcessId = member.ProcessId,
            JoinSeq = member.JoinSequence,
            Address = member.Address ?? string.Empty,
            IsOnline = member.IsOnline
        }));
        return output;
    }

    public static MatchTick EncodeTick(RoomSnapshot room, ulong revision)
    {
        var tick = CombatCodec.Encode(room.MatchState, participantsOnly: true);
        tick.ServerUnixMs = room.ServerUnixMs;
        tick.MetaRevision = revision;
        tick.MemberRttMs.Add(room.Members.Select(m => (uint)Math.Clamp(Math.Round(m.RttMs), 0, 9999)));
        return tick;
    }

    public static RoomSnapshot DecodeRoom(RoomMeta room, MatchTick tick, IReadOnlyList<Core.RoomEvent> events)
    {
        var map = Enum.TryParse<ArenaMapId>(room.MapId, true, out var parsedMap) ? parsedMap : ArenaMapId.Arena7v7;
        var format = Enum.TryParse<MatchFormat>(room.Format, true, out var parsedFormat) ? parsedFormat : ArenaMapMetadata.GetLockedFormat(map);
        var match = CombatCodec.Decode(tick);
        var participants = match.Robots.ToDictionary(robot => robot.Slot);
        match = match with
        {
            Robots = RobotRoster2027.CreateDefaultUnits(map).Select(unit => participants.GetValueOrDefault(unit.Slot, unit)).ToArray(),
            LastMessage = events.LastOrDefault(e => e.TargetTeam == 0)?.Message ?? default
        };
        return new RoomSnapshot(
            room.RoomId,
            room.RoomName,
            room.HostAddress,
            checked((int)Math.Min(room.HostPort, int.MaxValue)),
            map,
            format,
            room.Rules is null ? new LobbyRules() : DecodeRules(room.Rules),
            room.SimConfig is null ? new SimulationConfig() : DecodeSimulation(room.SimConfig),
            room.InArena,
            room.Members.Select((member, index) => new RoomSeatMember(
                member.PeerId,
                member.DisplayName,
                Enum.IsDefined(typeof(SeatRole), (int)member.Role) ? (SeatRole)member.Role : SeatRole.Spectator,
                Enum.IsDefined(typeof(RobotSlotId), (int)member.RobotId) ? (RobotSlotId)member.RobotId : RobotSlotId.Spectator,
                member.IsReady,
                member.IsOwner,
                member.ProcessId,
                member.IsAdmin,
                index < tick.MemberRttMs.Count ? tick.MemberRttMs[index] : 0,
                member.IsOnline, member.JoinSeq, member.Address)).ToArray(),
            match,
            tick.ServerUnixMs,
            room.RoomPassword,
            room.AllowLanJoin,
            room.AllowWanJoin,
            room.HasPassword,
            Enum.IsDefined(typeof(RoomNetworkMode), (int)room.NetworkMode) ? (RoomNetworkMode)room.NetworkMode : RoomNetworkMode.Solo,
            room.AcceptsNewConnections,
            room.RoomCode,
            room.BroadcastInLobby,
            events,
            room.BgmEpochUnixMs)
        {
            RobotParameters = room.RobotParameters is null ? new() : DecodeParameters(room.RobotParameters)
        };
    }
}
