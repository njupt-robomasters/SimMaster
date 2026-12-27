using System.Diagnostics;
using System.Numerics;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;
using SimMaster.Mcu;
using SimMaster.Physics;
using SimMaster.Referee;

namespace SimMaster.Engine.Services;

// The MCU reports the source bit, never a path. Bind both paths to the same
// profile and board once, including before the first OpenOCD program.
internal sealed class BoardFirmwarePaths(string configDir, string profileId, McuBoard board)
{
    private readonly string _userPath = new BoardStorage(configDir, profileId, board).OverridePath;
    public long ResetThroughUs { get; set; }
    public string Select(bool user) => user ? _userPath : board.FactoryElf;

    public (bool User, string Path) ReadStorage()
    {
        bool user = McuSimulation.HasUserBoardFirmware(configDir, profileId, board);
        return (user, Select(user));
    }
}

/// <summary>
/// Pure HIL DTO mappers (MatchSnapshot -> RefereeState, McuSnapshot -> telemetry/pose DTOs,
/// prop/remote-obstacle conversions) and OpenOCD child-process lifecycle helper.
/// </summary>
internal static class McuHilBridgeSupport
{
    public static MatchSnapshotDto CreateDefaultMatchSnapshot(
        ArenaMapId arenaMapId,
        string activeProfileId,
        int activeRobotId,
        long sequence,
        long resetSequence)
    {
        var activeSlot = (RobotSlotId)activeRobotId;
        var maxHp = RobotRoster2027.GetDefaultMaxHpForMap(arenaMapId, activeSlot);
        if (maxHp <= 0) maxHp = 200;

        var robot = new MatchRobotSnapshotDto(
            RobotId: activeRobotId,
            Team: activeRobotId < 100 ? "red" : "blue",
            ProfileId: activeProfileId,
            Hp: maxHp,
            MaxHp: maxHp,
            Level: 1,
            Experience: 0,
            AmmoRemaining: 0,
            AmmoReserve: 0,
            CurrentHeat: 0,
            HeatLimit: 100,
            CoolingRate: 20,
            ChassisPowerWatts: 60,
            ChassisPowerLimitWatts: 60,
            SuperCapEnergyRatio: 1.0,
            ChassisCutSeconds: 0,
            OverpowerRemainingSeconds: 0,
            RespawnRemainingSeconds: 0,
            RespawnTotalSeconds: 0,
            InvulnerableSeconds: 0,
            WeaknessRemainingSeconds: 0,
            FireLockRemainingSeconds: 0,
            IsAlive: true,
            IsOnline: true,
            IsDisabled: false,
            IsHeatLocked: false,
            IsRedCardEjected: false,
            YellowCards: 0,
            InSupplyZone: false,
            DamageDealt: 0,
            Kills: 0,
            RfidMask1: 0,
            RfidMask2: 0,
            Buffs: []);

        var (baseHp, outpostHp) = arenaMapId == ArenaMapId.Arena7v7 ? (10000, 1000) : (0, 0);
        return new MatchSnapshotDto(
            Sequence: sequence,
            ResetSequence: resetSequence,
            ArenaId: ArenaMapMetadata.GetArenaIdString(arenaMapId),
            Stage: 0,
            PhaseRemainingSeconds: 0,
            ElapsedSeconds: 0,
            RedGold: 200,
            BlueGold: 200,
            RedBaseHp: baseHp,
            BlueBaseHp: baseHp,
            RedOutpostHp: outpostHp,
            BlueOutpostHp: outpostHp,
            RedScore: 0,
            BlueScore: 0,
            RedControl: 0,
            BlueControl: 0,
            WinnerTeam: 0,
            WinReasonCode: 0,
            CurrentRound: 1,
            TotalRounds: 1,
            Robots: [robot],
            Territories: [],
            Rune: new MatchRuneSnapshotDto(0, 1, 0, 0, 0, 0, 0, 0, false, true),
            CustomUiGraphics: [],
            MuzzleSpeedMps: 25.0);
    }

    private static double FiniteOrZero(double value) => double.IsFinite(value) ? value : 0.0;
    private static double FiniteNonNeg(double value) => double.IsFinite(value) && value > 0.0 ? value : 0.0;

    private static MatchPhase MapMatchStage(int stage) => stage switch
    {
        1 => MatchPhase.Preparation,
        2 => MatchPhase.SelfCheck,
        3 => MatchPhase.Countdown,
        4 => MatchPhase.Running,
        5 => MatchPhase.Finished,
        6 => MatchPhase.Paused,
        _ => MatchPhase.Waiting
    };

    private static RefereeTeam? ParseOptionalTeam(string? raw)
    {
        if (string.IsNullOrWhiteSpace(raw)) return null;
        if (string.Equals(raw, "red", StringComparison.OrdinalIgnoreCase)) return RefereeTeam.Red;
        if (string.Equals(raw, "blue", StringComparison.OrdinalIgnoreCase)) return RefereeTeam.Blue;
        return null;
    }

    private static RuneStage MapRuneStage(int stage) => stage switch
    {
        1 => RuneStage.Activating,
        2 => RuneStage.Active,
        _ => RuneStage.Idle
    };

    public static RefereeState MapMatchSnapshotToRefereeState(
        MatchSnapshotDto dto,
        ArenaMapId mapId,
        RobotSlotId slot,
        Vector3 posGltf,
        float yawRad,
        IReadOnlyDictionary<RobotSlotId, Vector3>? positionsGltf = null,
        ulong? unixTimeUs = null)
    {
        var phase = MapMatchStage(dto.Stage);
        var pausedFromPhase = dto.PausedFromStage.HasValue
            ? MapMatchStage(dto.PausedFromStage.Value)
            : MatchPhase.Running;
        var format = ArenaMapMetadata.GetLockedFormat(mapId);

        var robots = dto.Robots ?? [];
        var units = new List<RobotMatchUnitState>(robots.Count);
        MatchRobotSnapshotDto? matchedRobotDto = null;
        long summedRedDamage = 0;
        long summedBlueDamage = 0;

        foreach (var r in robots)
        {
            var rSlot = Enum.IsDefined(typeof(RobotSlotId), r.RobotId) ? (RobotSlotId)r.RobotId : slot;
            if (rSlot == slot) matchedRobotDto = r;
            bool isBlueRobot = (int)rSlot >= 100 || string.Equals(r.Team, "blue", StringComparison.OrdinalIgnoreCase);
            if (isBlueRobot) summedBlueDamage += Math.Max(0, r.DamageDealt);
            else summedRedDamage += Math.Max(0, r.DamageDealt);

            var mappedBuffs = r.Buffs is { Count: > 0 }
                ? r.Buffs
                    .Where(b => Enum.IsDefined(typeof(RefereeBuffKind), b.Kind))
                    .Select(b => new RefereeBuff(
                        Kind: (RefereeBuffKind)b.Kind,
                        Value: FiniteOrZero(b.Value),
                        RemainingSeconds: FiniteNonNeg(b.RemainingSeconds),
                        Source: string.Empty,
                        SourceCode: Enum.IsDefined(typeof(RefereeBuffSource), (uint)Math.Max(0, b.SourceCode))
                            ? (RefereeBuffSource)(uint)Math.Max(0, b.SourceCode)
                            : RefereeBuffSource.None,
                        TotalDurationSeconds: FiniteNonNeg(b.TotalSeconds),
                        IsSustainedActive: b.IsSustainedActive))
                    .ToArray()
                : Array.Empty<RefereeBuff>();

            double powerLimitW = FiniteNonNeg(r.ChassisPowerLimitWatts > 0 ? r.ChassisPowerLimitWatts : r.ChassisPowerWatts);
            double baseCooling = FiniteNonNeg(r.BaseCoolingRate ?? r.CoolingRate);
            bool isWeak = FiniteNonNeg(r.WeaknessRemainingSeconds) > 0;
            bool isMatchFireLocked = r.IsMatchFireLocked ?? false;
            double fireLockRemaining = FiniteNonNeg(r.FireLockRemainingSeconds);
            bool isFireLocked = isMatchFireLocked || fireLockRemaining > 0 || r.IsHeatLocked || isWeak;

            units.Add(new RobotMatchUnitState(
                Slot: rSlot,
                Hp: Math.Max(0, r.Hp),
                MaxHp: Math.Max(1, r.MaxHp),
                YellowCards: Math.Max(0, r.YellowCards),
                IsRedCardEjected: r.IsRedCardEjected,
                IsOnline: r.IsOnline,
                Level: Math.Max(1, r.Level),
                HasEverJoined: r.HasParticipated ?? r.IsOnline,
                YellowWindowSeconds: FiniteNonNeg(r.YellowWindowSeconds ?? 0),
                ScreenBlockSeconds: FiniteNonNeg(r.ScreenBlockSeconds ?? 0),
                ChassisCutSeconds: Math.Max(FiniteNonNeg(r.ChassisCutSeconds), FiniteNonNeg(r.OverpowerRemainingSeconds)))
            {
                Heat = FiniteNonNeg(r.CurrentHeat),
                HeatLimit = Math.Max(0, r.HeatLimit),
                CoolingPerSecond = baseCooling,
                AllowedAmmo = r.AmmoRemaining,
                ReserveAmmo = Math.Max(0, r.AmmoReserve),
                ChassisPowerWatts = (int)Math.Round(powerLimitW, MidpointRounding.AwayFromZero),
                FireLockRemainingSeconds = fireLockRemaining,
                IsMatchFireLocked = isMatchFireLocked,
                IsFireLocked = isFireLocked,
                IsHeatLocked = r.IsHeatLocked,
                IsLoggedOut = !r.IsOnline,
                IsWeak = isWeak,
                WeaknessRemainingSeconds = FiniteNonNeg(r.WeaknessRemainingSeconds),
                RespawnRemainingSeconds = FiniteNonNeg(r.RespawnRemainingSeconds),
                RespawnTotalSeconds = FiniteNonNeg(r.RespawnTotalSeconds),
                InvulnerableRemainingSeconds = FiniteNonNeg(r.InvulnerableSeconds),
                OutOfCombatRemainingSeconds = FiniteNonNeg(r.OutOfCombatSeconds ?? 0),
                DamageDealt = Math.Max(0, r.DamageDealt),
                Kills = Math.Max(0, r.Kills),
                Experience = FiniteNonNeg(r.Experience),
                RfidMask = r.RfidMask1 | ((ulong)r.RfidMask2 << 32),
                Buffs = mappedBuffs
            });
        }

        var territories = dto.Territories is { Count: > 0 }
            ? dto.Territories.Select(t =>
            {
                var team = ParseOptionalTeam(t.Team) ?? RefereeTeam.Red;
                var fullOwner = ParseOptionalTeam(t.FullOwner) ?? team;
                var tempOwner = ParseOptionalTeam(t.TemporaryOwner);
                var highGroundHolder = ParseOptionalTeam(t.HighGroundHolder);
                var kind = t.Kind == (int)RefereeTerritoryKind.Base
                    ? RefereeTerritoryKind.Base
                    : RefereeTerritoryKind.Outpost;
                return new RefereeTerritorySnapshot(
                    Team: team,
                    Kind: kind,
                    FullOwner: fullOwner,
                    TemporaryOwner: tempOwner,
                    CaptureProgressSeconds: FiniteNonNeg(t.CaptureProgressSeconds),
                    FullControlProgressSeconds: FiniteNonNeg(t.FullControlProgressSeconds),
                    RedActive: t.RedActive,
                    BlueActive: t.BlueActive,
                    HighGroundHolder: highGroundHolder);
            }).ToArray()
            : Array.Empty<RefereeTerritorySnapshot>();

        var controlZones = dto.ControlZones is { Count: > 0 }
            ? dto.ControlZones.Select(z => new RefereeControlZoneSnapshot(
                Id: z.Id,
                Owner: ParseOptionalTeam(z.Owner),
                RedCaptureProgressSeconds: FiniteNonNeg(z.RedCaptureProgressSeconds),
                BlueCaptureProgressSeconds: FiniteNonNeg(z.BlueCaptureProgressSeconds),
                RedActive: z.RedActive,
                BlueActive: z.BlueActive)).ToArray()
            : Array.Empty<RefereeControlZoneSnapshot>();

        PowerRuneState? runeState = null;
        if (dto.Rune is { } runeDto)
        {
            var motion = new RuneMotion(FiniteOrZero(runeDto.AngleRad), runeDto.Direction < 0 ? -1 : 1);
            var redSide = new RuneSide
            {
                Stage = MapRuneStage(runeDto.RedStage),
                Large = runeDto.RedLarge || runeDto.IsLarge,
                Lit = runeDto.RedLitMask,
                Remaining = FiniteNonNeg(runeDto.RedRemainingSec),
                Opportunities = Math.Max(0, runeDto.RedOpportunities)
            };
            var blueSide = new RuneSide
            {
                Stage = MapRuneStage(runeDto.BlueStage),
                Large = runeDto.BlueLarge || runeDto.IsLarge,
                Lit = runeDto.BlueLitMask,
                Remaining = FiniteNonNeg(runeDto.BlueRemainingSec),
                Opportunities = Math.Max(0, runeDto.BlueOpportunities)
            };
            runeState = new PowerRuneState(motion, redSide, blueSide, Stopped: runeDto.IsStopped);
        }

        RefereeTeam? winner = dto.WinnerTeam switch
        {
            1 => RefereeTeam.Red,
            2 => RefereeTeam.Blue,
            _ => null
        };
        var winReason = Enum.IsDefined(typeof(MatchWinReason), dto.WinReasonCode)
            ? (MatchWinReason)dto.WinReasonCode
            : MatchWinReason.None;

        var redTeam = new RefereeTeamSnapshot(
            Team: RefereeTeam.Red,
            Gold: Math.Max(0, dto.RedGold),
            Control: Math.Max(0, dto.RedControl),
            BaseHp: Math.Max(0, dto.RedBaseHp),
            OutpostHp: Math.Max(0, dto.RedOutpostHp),
            DamageDealt: Math.Max(0, dto.RedDamageDealt ?? summedRedDamage),
            AmmoFired: 0,
            LivingInfantryHp: 0,
            FirstDamageTimeSeconds: null,
            FirstShotTimeSeconds: null,
            AmmoPurchased: Math.Max(0, dto.RedAmmoPurchased ?? 0))
        {
            DartWindowSeconds = dto.RedDartWindowSeconds.HasValue && double.IsFinite(dto.RedDartWindowSeconds.Value)
                ? Math.Max(0, dto.RedDartWindowSeconds.Value)
                : null
        };

        var blueTeam = new RefereeTeamSnapshot(
            Team: RefereeTeam.Blue,
            Gold: Math.Max(0, dto.BlueGold),
            Control: Math.Max(0, dto.BlueControl),
            BaseHp: Math.Max(0, dto.BlueBaseHp),
            OutpostHp: Math.Max(0, dto.BlueOutpostHp),
            DamageDealt: Math.Max(0, dto.BlueDamageDealt ?? summedBlueDamage),
            AmmoFired: 0,
            LivingInfantryHp: 0,
            FirstDamageTimeSeconds: null,
            FirstShotTimeSeconds: null,
            AmmoPurchased: Math.Max(0, dto.BlueAmmoPurchased ?? 0))
        {
            DartWindowSeconds = dto.BlueDartWindowSeconds.HasValue && double.IsFinite(dto.BlueDartWindowSeconds.Value)
                ? Math.Max(0, dto.BlueDartWindowSeconds.Value)
                : null
        };

        var match = new MatchStateSnapshot(
            Phase: phase,
            RemainingSeconds: FiniteNonNeg(dto.PhaseRemainingSeconds),
            TotalSeconds: ArenaMapMetadata.GetDefaultDurationSeconds(format),
            PausedFromPhase: pausedFromPhase,
            RedScore: Math.Max(0, dto.RedScore),
            BlueScore: Math.Max(0, dto.BlueScore),
            Sequence: dto.Sequence,
            CurrentRound: Math.Max(1, dto.CurrentRound),
            TotalRounds: Math.Max(1, dto.TotalRounds),
            ResetSequence: dto.ResetSequence)
        {
            Format = format,
            MatchElapsedSeconds = FiniteNonNeg(dto.ElapsedSeconds),
            Robots = units,
            Red = redTeam,
            Blue = blueTeam,
            Territories = territories,
            ControlZones = controlZones,
            Rune = runeState,
            Winner = winner,
            WinReason = winReason
        };

        bool isBlueSlot = (int)slot >= 100;
        int? rawDartInfo = isBlueSlot ? dto.BlueDartInfo : dto.RedDartInfo;
        ushort dartInfo = rawDartInfo.HasValue ? (ushort)Math.Clamp(rawDartInfo.Value, 0, ushort.MaxValue) : (ushort)0;

        var state = RefereeState.From(match, slot, posGltf, yawRad);
        if (matchedRobotDto is not null)
        {
            var p = state.Ports;
            state = state with
            {
                Ports = new PowerPorts(
                    Chassis: p.Chassis && (matchedRobotDto.ChassisPowerOn ?? true),
                    Gimbal: p.Gimbal && (matchedRobotDto.GimbalPowerOn ?? true),
                    Shooter: p.Shooter && (matchedRobotDto.ShooterPowerOn ?? true))
            };
        }
        return state with
        {
            UnixTimeUs = unixTimeUs ?? (ulong)DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() * 1000UL,
            PositionsGltf = positionsGltf,
            DartInfo = dartInfo
        };
    }

    public static McuInputs BuildMcuInputs(
        SessionContextSnapshot ctx,
        MujocoArenaPhysicsWorld? world,
        double voltage,
        double friction,
        double batteryResistanceMilliOhm = AppSettings.DefaultBatteryResistanceMilliOhm,
        ReadOnlySpan<RemoteRobotObstacle> remoteObstacles = default,
        HilRobotPoseSnapshot? preCapturedPose = null,
        bool chassisUnlimitedPower = false,
        bool superCapEnabled = true,
        double muzzleSpeedRangeMps = 0.0,
        int ballisticDispersionDistM = 0)
    {
        var slot = Enum.IsDefined(typeof(RobotSlotId), ctx.RobotId) && ctx.RobotId > 0
            ? (RobotSlotId)ctx.RobotId
            : RobotSlotId.Red3Infantry;

        Vector3 posGltf = Vector3.Zero;
        float yawRad = 0f;
        if (preCapturedPose is { } pSnap)
        {
            posGltf = new Vector3(pSnap.PositionMj.X, pSnap.PositionMj.Z, -pSnap.PositionMj.Y);
            // 0x0203 robot_pos angle reports the robot's barrel/gimbal orientation (matches native ArenaMcu.cs:130).
            yawRad = pSnap.GimbalWorldYawRad;
        }
        else if (world is not null)
        {
            try
            {
                var p = world.CapturePoseSnapshot();
                posGltf = new Vector3(p.PositionMj.X, p.PositionMj.Z, -p.PositionMj.Y);
                yawRad = p.GimbalWorldYawRad;
            }
            catch (ObjectDisposedException) { }
        }

        IReadOnlyDictionary<RobotSlotId, Vector3>? positionsGltf = null;
        if (RobotRoster2027.FindDescriptor(slot)?.IsSentry == true)
        {
            var map = new Dictionary<RobotSlotId, Vector3> { [slot] = posGltf };
            for (int i = 0; i < remoteObstacles.Length; i++)
            {
                var obs = remoteObstacles[i];
                if (!Enum.IsDefined(typeof(RobotSlotId), obs.RobotId) || obs.RobotId <= 0) continue;
                var obsSlot = (RobotSlotId)obs.RobotId;
                map[obsSlot] = new Vector3(obs.PositionMj.X, obs.PositionMj.Z, -obs.PositionMj.Y);
            }
            positionsGltf = map;
        }

        var refereeState = MapMatchSnapshotToRefereeState(
            ctx.MatchSnapshot, ctx.ArenaMapId, slot, posGltf, yawRad, positionsGltf);
        var effectivePhase = refereeState.Match.Phase == MatchPhase.Paused
            ? refereeState.Match.PausedFromPhase
            : refereeState.Match.Phase;
        bool powerLimitEnabled = !chassisUnlimitedPower;
        bool tripEnabled = powerLimitEnabled
            && refereeState.Match.Format != MatchFormat.FreeRoam
            && effectivePhase is MatchPhase.Preparation or MatchPhase.Running;

        var powerProfile = new PowerControlProfile(
            Enabled: powerLimitEnabled,
            MaxPowerW: refereeState.PowerLimitW > 0 ? refereeState.PowerLimitW : 60,
            SuperCapEnabled: superCapEnabled,
            WheelFriction: friction,
            TripEnabled: tripEnabled,
            DrivePowered: refereeState.Ports.Chassis);

        float safeSpeedRange = double.IsFinite(muzzleSpeedRangeMps) && muzzleSpeedRangeMps > 0
            ? AppSettings.NormalizeProjectileSpeedRangeMps((float)muzzleSpeedRangeMps)
            : 0f;
        int safeDispersionDist = Math.Clamp(ballisticDispersionDistM, 0, 20);

        return new McuInputs(
            Referee: refereeState,
            Power: powerProfile,
            Dispersion: new BallisticDispersion(safeSpeedRange, safeDispersionDist),
            Voltage: voltage,
            Friction: friction,
            WorldFrozen: refereeState.Match.Phase == MatchPhase.Paused,
            ResistanceMilliOhm: double.IsFinite(batteryResistanceMilliOhm) && batteryResistanceMilliOhm >= 0
                ? batteryResistanceMilliOhm
                : AppSettings.DefaultBatteryResistanceMilliOhm);
    }

    public static HilPropSyncState ToHilPropSync(SimPropSyncPayload req) => new(
        RedBaseOpening: req.RedBaseOpening,
        BlueBaseOpening: req.BlueBaseOpening,
        RedBaseCrownOffsetMm: req.RedBaseCrownOffsetMm,
        BlueBaseCrownOffsetMm: req.BlueBaseCrownOffsetMm,
        RedOutpostAngleRad: req.RedOutpostAngleRad,
        BlueOutpostAngleRad: req.BlueOutpostAngleRad,
        PowerRuneAngleRad: req.PowerRuneAngleRad,
        StationDoorOpenRed: req.StationDoorOpenRed,
        StationDoorOpenBlue: req.StationDoorOpenBlue,
        RedCoreJointDegrees: req.RedCoreJointDegrees,
        BlueCoreJointDegrees: req.BlueCoreJointDegrees,
        RedCoreTracks: req.RedCoreTracks,
        BlueCoreTracks: req.BlueCoreTracks);

    public static RemoteRobotObstacle[] ToRemoteObstacles(IReadOnlyList<RemoteRobotPoseDto> robots)
    {
        var obstacles = new RemoteRobotObstacle[robots.Count];
        for (int i = 0; i < robots.Count; i++)
        {
            var r = robots[i];
            var q = r.Orientation is { } o
                ? new Quaternion((float)o.X, (float)o.Y, (float)o.Z, (float)o.W)
                : Quaternion.Identity;
            obstacles[i] = new RemoteRobotObstacle(
                RobotId: r.RobotId,
                PositionMj: new Vector3((float)r.Position.X, (float)r.Position.Y, (float)r.Position.Z),
                OrientationMj: q,
                RadiusM: r.RadiusM is > 0 ? (float)r.RadiusM.Value : 0.28f,
                HalfHeightM: r.HalfHeightM is > 0 ? (float)r.HalfHeightM.Value : 0.25f);
        }
        return obstacles;
    }

    private static McuEnergyTelemetryDto MapEnergy(McuSnapshot snap) =>
        new McuEnergyTelemetryDto(
                PowerW: FiniteOrZero(snap.Energy.PowerW),
                BufferJ: FiniteOrZero(snap.Energy.BufferJ),
                CapacitorJ: FiniteOrZero(snap.Energy.CapacitorJ),
                CapacityJ: FiniteOrZero(snap.Energy.CapacityJ),
                ThrustScale: FiniteOrZero(snap.Energy.ThrustScale),
                CutSeconds: FiniteNonNeg(snap.Energy.CutSeconds),
                CapacitorEnabled: snap.Energy.CapacitorEnabled,
                LimitEnabled: snap.Energy.LimitEnabled,
                LimitW: FiniteNonNeg(snap.Energy.LimitW));

    private static McuBatteryTelemetryDto MapBattery(McuSnapshot snap) =>
        new McuBatteryTelemetryDto(
                OpenCircuitV: FiniteOrZero(snap.Battery.OpenCircuitV),
                ResistanceMilliOhm: FiniteOrZero(snap.Battery.ResistanceMilliOhm),
                VoltageV: FiniteOrZero(snap.Battery.VoltageV),
                CurrentA: FiniteOrZero(snap.Battery.CurrentA),
                DropV: FiniteOrZero(snap.Battery.DropV),
                PowerW: FiniteOrZero(snap.Battery.PowerW));

    private static McuCapacitorTelemetryDto MapCapacitor(McuSnapshot snap) =>
        new McuCapacitorTelemetryDto(
                Connected: snap.Capacitor.Connected,
                ConverterEnabled: snap.Capacitor.ConverterEnabled,
                BusVoltageV: FiniteOrZero(snap.Capacitor.BusVoltageV),
                BusCurrentA: FiniteOrZero(snap.Capacitor.BusCurrentA),
                OutputCurrentA: FiniteOrZero(snap.Capacitor.OutputCurrentA),
                TerminalV: FiniteOrZero(snap.Capacitor.TerminalV),
                OpenCircuitV: FiniteOrZero(snap.Capacitor.OpenCircuitV),
                CurrentA: FiniteOrZero(snap.Capacitor.CurrentA),
                EnergyJ: FiniteOrZero(snap.Capacitor.EnergyJ),
                CapacityJ: FiniteOrZero(snap.Capacitor.CapacityJ),
                VirtualBufferJ: FiniteOrZero(snap.Capacitor.VirtualBufferJ),
                TargetPowerW: FiniteOrZero(snap.Capacitor.TargetPowerW));

    private static McuMotorTelemetryDto MapMotor(MotorDiagnostic m) =>
        new McuMotorTelemetryDto(
                m.Binding.Name, m.Binding.BoardId, m.Binding.CanBus, m.Online, m.Powered,
                m.Actual.AngleRad, m.Actual.SpeedRadS, m.Actual.TorqueNm, m.TargetTorqueNm, m.CommandHz, m.FeedbackHz);

    private static List<McuScopeSampleDto>? ReadScope(McuSimulation sim, long throughUs)
    {
        List<McuScopeSampleDto>? batch = null;
        // The worker can cross the next 10 ms boundary while we serialize the outer pose.
        // Leave future samples queued for the next snapshot, including during cold start.
        while (sim.ScopeFrames.TryPeek(out var head) && head.Snapshot.TimeUs <= throughUs &&
               sim.ScopeFrames.TryRead(out var frame))
        {
            var (snap, pose) = frame;
            batch ??= [];
            batch.Add(new McuScopeSampleDto(snap.TimeUs,
                new(pose.PositionMj.X, pose.PositionMj.Y, pose.PositionMj.Z),
                new(pose.OrientationMj.X, pose.OrientationMj.Y, pose.OrientationMj.Z, pose.OrientationMj.W),
                new(pose.LinearVelocityMj.X, pose.LinearVelocityMj.Y, pose.LinearVelocityMj.Z),
                new(pose.AngularVelocityMj.X, pose.AngularVelocityMj.Y, pose.AngularVelocityMj.Z),
                pose.GimbalWorldYawRad, pose.GimbalPitchRad, snap.Motors.Select(MapMotor).ToArray(),
                MapEnergy(snap), MapBattery(snap), MapCapacitor(snap), snap.RateHz, snap.LastShotSpeedMps, snap.Shots));
        }
        return batch;
    }

    public static McuHilPosePayload BuildPosePayload(
        HilRobotPoseSnapshot pose,
        McuSimulation sim,
        McuSnapshot? snap,
        double localScale,
        double systemCpuPct,
        string phase,
        string debugBoard,
        int openOcdGdbPort,
        IReadOnlyList<McuBoardTelemetryDto> boards,
        IReadOnlyList<McuMotorTelemetryDto>? motors,
        List<HilShotEventDto>? shots)
    {
        double loadPct = double.IsFinite(sim.CpuLoadPct) && sim.CpuLoadPct >= 0 ? sim.CpuLoadPct : 0.0;
        double hostCpu = double.IsFinite(systemCpuPct) && systemCpuPct >= 0 ? Math.Round(systemCpuPct, 1) : 0.0;
        bool gdbEnabled = !string.IsNullOrEmpty(debugBoard);
        IReadOnlyList<SightGraphicPrimitiveDto>? customUiGraphics = snap?.Graphics is { } graphics
            ? graphics.Select(g => new SightGraphicPrimitiveDto(
                Name: unchecked((uint)g.Name),
                Type: g.Type,
                Layer: g.Layer,
                Color: g.Color,
                Width: g.Width,
                X: g.X,
                Y: g.Y,
                EndX: g.EndX,
                EndY: g.EndY,
                Radius: g.Radius,
                StartAngle: g.StartAngle,
                EndAngle: g.EndAngle,
                FontSize: g.FontSize,
                Text: g.Text ?? string.Empty)).ToArray()
            : null;

        return new(
            Running: sim.IsRunning,
            RobotId: pose.RobotId,
            ProfileId: pose.ProfileId,
            ArenaId: pose.ArenaId,
            SimTimeSec: pose.SimTimeSec,
            McuTimeUs: snap?.TimeUs ?? 0,
            LocalRobotTimeScale: localScale,
            Position: new Vec3Dto(pose.PositionMj.X, pose.PositionMj.Y, pose.PositionMj.Z),
            Orientation: new QuatDto(pose.OrientationMj.X, pose.OrientationMj.Y, pose.OrientationMj.Z, pose.OrientationMj.W),
            LinearVelocity: new Vec3Dto(pose.LinearVelocityMj.X, pose.LinearVelocityMj.Y, pose.LinearVelocityMj.Z),
            AngularVelocity: new Vec3Dto(pose.AngularVelocityMj.X, pose.AngularVelocityMj.Y, pose.AngularVelocityMj.Z),
            GimbalYawRad: pose.GimbalWorldYawRad,
            GimbalPitchRad: pose.GimbalPitchRad,
            Joints: pose.Joints,
            IsGrounded: pose.IsGrounded,
            PhysicsStepMs: pose.LastStepMs,
            CpuLoadPct: loadPct,
            MemoryMb: sim.MemoryMb,
            CircuitBreakerTrips: pose.CircuitBreakerTrips,
            Boards: boards,
            Motors: motors,
            Shots: shots,
            Error: null,
            SystemCpuPct: hostCpu,
            Phase: phase,
            Rtf: localScale,
            LoadPct: loadPct,
            HostCpuPct: hostCpu,
            CpuUsagePct: hostCpu,
            GdbEnabled: gdbEnabled,
            GdbBoardId: gdbEnabled ? debugBoard : null,
            GdbPort: gdbEnabled ? openOcdGdbPort : 0,
            CustomUiGraphics: customUiGraphics,
            Energy: snap is null ? null : MapEnergy(snap),
            Battery: snap is null ? null : MapBattery(snap),
            Capacitor: snap is null ? null : MapCapacitor(snap),
            LauncherSpeedMps: snap is not null && float.IsFinite(snap.SpeedMps) ? snap.SpeedMps : null,
            LauncherRateHz: snap is not null && float.IsFinite(snap.RateHz) ? snap.RateHz : null,
            LastShotSpeedMps: snap?.LastShotSpeedMps is { } lastSpeed && float.IsFinite(lastSpeed) ? lastSpeed : null,
            Backend: sim.Backend, ScopeSamples: ReadScope(sim, snap?.TimeUs ?? 0));
    }

    public static IReadOnlyList<McuMotorTelemetryDto>? ApplySnapshotToBoardsLocked(
        Dictionary<string, McuBoardTelemetryDto> boards,
        IReadOnlyDictionary<string, BoardFirmwarePaths> firmware,
        McuSnapshot? snap,
        bool isRunning,
        double localScale,
        string debugBoard,
        int openOcdGdbPort,
        bool openOcdConnected,
        string? openOcdError,
        IReadOnlyDictionary<string, string>? boardFaultOverrides = null)
    {
        if (snap is null) return null;

        var cmdHzByBoard = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        var fbHzByBoard = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        var motorsDto = snap.Motors.Select(m =>
        {
            cmdHzByBoard[m.Binding.BoardId] = cmdHzByBoard.GetValueOrDefault(m.Binding.BoardId) + m.CommandHz;
            fbHzByBoard[m.Binding.BoardId] = fbHzByBoard.GetValueOrDefault(m.Binding.BoardId) + m.FeedbackHz;
            return MapMotor(m);
        }).ToArray();

        foreach (var b in snap.Boards)
        {
            if (!boards.TryGetValue(b.BoardId, out var existing)) continue;
            bool isDebugTarget = !string.IsNullOrEmpty(debugBoard)
                && string.Equals(debugBoard, b.BoardId, StringComparison.OrdinalIgnoreCase);
            string? fault = b.Offline
                ? "Board offline"
                : (boardFaultOverrides is not null && boardFaultOverrides.TryGetValue(b.BoardId, out var loadErr)
                    ? loadErr
                    : (isDebugTarget ? openOcdError : null));
            bool userFirmware = existing.UserFirmware;
            string firmwarePath = existing.FirmwarePath;
            if (userFirmware != b.UserFirmware)
            {
                // A reset can complete between two 100 Hz samples, or while
                // the world is frozen. Never replay a pre-reset source bit.
                var paths = firmware[b.BoardId];
                if (snap.TimeUs > paths.ResetThroughUs)
                {
                    userFirmware = b.UserFirmware;
                    firmwarePath = paths.Select(userFirmware);
                }
            }
            boards[b.BoardId] = existing with
            {
                Running = !b.Offline && isRunning,
                SimSpeedRatio = localScale,
                GdbPort = isDebugTarget ? openOcdGdbPort : 0,
                GdbConnected = isDebugTarget && openOcdConnected,
                GdbEnabled = isDebugTarget,
                CanTxRateHz = Math.Round(cmdHzByBoard.GetValueOrDefault(b.BoardId), 1),
                CanRxRateHz = Math.Round(fbHzByBoard.GetValueOrDefault(b.BoardId), 1),
                FaultText = fault,
                UptimeUs = b.UptimeUs,
                UserFirmware = userFirmware,
                FirmwarePath = firmwarePath
            };
        }

        return motorsDto;
    }

    public static async Task<(Process? Process, int Gdb, int Tcl, string? Fault)> StartOpenOcdAsync(
        UserDataPaths paths, int swdPort, int gdbPort, int tclPort, Action<string, string> logWarn, CancellationToken ct)
    {
        var (fileName, openOcdDll, scripts) = ResolveOpenOcdLaunchTarget(AppContext.BaseDirectory);
        if (fileName is null)
            return (null, 0, 0, "OpenOCD helper binary was not found.");

        var psi = new ProcessStartInfo
        {
            FileName = fileName,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        psi.Environment["SIMMASTER_CONFIG_DIR"] = paths.ConfigDir;
        psi.Environment["SIMMASTER_MEM_PORT"] = swdPort.ToString(System.Globalization.CultureInfo.InvariantCulture);
        if (openOcdDll is not null) psi.ArgumentList.Add(openOcdDll);
        if (scripts is not null)
        {
            psi.ArgumentList.Add("-s");
            psi.ArgumentList.Add(scripts);
        }
        psi.ArgumentList.Add("-f");
        psi.ArgumentList.Add("interface/simmaster.cfg");
        psi.ArgumentList.Add("-c");
        psi.ArgumentList.Add($"gdb_port {gdbPort}");
        psi.ArgumentList.Add("-c");
        psi.ArgumentList.Add($"tcl_port {tclPort}");

        // The process can be alive while a slow SWD handshake is still pending.
        // Publish it to telemetry only after both listeners confirm their ports.
        var startup = new TaskCompletionSource<string?>(TaskCreationOptions.RunContinuationsAsynchronously);
        int boundTcl = 0, boundGdb = 0;
        Process? pending = null;
        try
        {
            pending = ChildProcessGuard.Start(psi);
            pending.OutputDataReceived += (_, _) => { };
            pending.ErrorDataReceived += (_, e) =>
            {
                if (e.Data is null)
                    startup.TrySetResult($"OpenOCD exited before listening on GDB {gdbPort} and Tcl {tclPort}.");
                else if (e.Data.StartsWith("Error:", StringComparison.OrdinalIgnoreCase))
                {
                    if (!startup.TrySetResult(e.Data)) logWarn("OPENOCD", e.Data);
                }
                else if (!startup.Task.IsCompleted)
                {
                    // A zero port requests an ephemeral loopback listener. Only
                    // accept the proxy's final bound ports, never a probed port.
                    if (e.Data.Split(' ') is ["Info", ":", "Listening", "on", "port", var value, "for", var kind, "connections"]
                        && int.TryParse(value, out var port) && port is > 0 and <= 65535)
                    {
                        if (kind == "tcl" && (tclPort == 0 || port == tclPort)) boundTcl = port;
                        if (kind == "gdb" && (gdbPort == 0 || port == gdbPort)) boundGdb = port;
                        if (boundTcl != 0 && boundGdb != 0) startup.TrySetResult(null);
                    }
                }
            };
            pending.BeginOutputReadLine();
            pending.BeginErrorReadLine();
            var fault = await startup.Task.WaitAsync(TimeSpan.FromSeconds(5), ct).ConfigureAwait(false);
            if (fault is not null) return (null, 0, 0, fault);
            var ready = pending;
            pending = null;
            return (ready, boundGdb, boundTcl, null);
        }
        catch (TimeoutException)
        {
            return (null, 0, 0, $"Timed out waiting for OpenOCD on GDB {gdbPort} and Tcl {tclPort}.");
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            return (null, 0, 0, $"OpenOCD launch failed: {ex.Message}");
        }
        finally { StopOpenOcd(ref pending); }
    }

    internal static (string? FileName, string? DllPath, string? Scripts) ResolveOpenOcdLaunchTarget(string engineDir)
    {
        var engine = new DirectoryInfo(engineDir);
        // Distinguish resources/runtime/engine from build/backend/<rid>/publish.
        // A packaged app extracted inside a checkout always runs its own proxy.
        var proxyRoot = engine switch
        {
            { Name: "engine", Parent: { Name: "runtime", Parent.Name: "Resources" } runtime } => runtime,
            { Name: "engine", Parent: { Name: "runtime", Parent: { Name: "resources", Parent: { } root } } } => root,
            { Name: "publish", Parent.Parent: { Name: "backend", Parent: { Name: "build", Parent: { } root } } } => root,
            _ => null,
        };
        if (proxyRoot is not null)
        {
            var proxyDir = Path.Combine(proxyRoot.FullName, "openocd_proxy");
            var launcher = Path.Combine(proxyDir, "bin", PlatformServices.Executable("openocd"));
            var scripts = Path.Combine(proxyDir, "scripts");
            if (File.Exists(launcher) && File.Exists(Path.Combine(scripts, "interface", "simmaster.cfg")))
                return (launcher, null, scripts);
        }

        // Framework-dependent builds and dotnet test may run directly from bin/.
        var exeName = PlatformServices.Executable("SimMaster.OpenOcd");
        string[] searchDirs =
        [
            engine.FullName,
            Path.GetFullPath(Path.Combine(engine.FullName, "..", "..", "SimMaster.OpenOcd", engine.Name))
        ];

        foreach (var dir in searchDirs)
        {
            var apphostPath = Path.Combine(dir, exeName);
            if (File.Exists(apphostPath))
                return (apphostPath, null, null);

            var openOcdDll = Path.Combine(dir, "SimMaster.OpenOcd.dll");
            if (File.Exists(openOcdDll))
                return (ResolveDotnetHost(), openOcdDll, null);
        }

        return (null, null, null);
    }

    private static string ResolveDotnetHost()
    {
        var processPath = Environment.ProcessPath;
        if (!string.IsNullOrWhiteSpace(processPath)
            && string.Equals(Path.GetFileNameWithoutExtension(processPath), "dotnet", StringComparison.OrdinalIgnoreCase)
            && File.Exists(processPath))
        {
            return processPath;
        }

        var dotnetHostEnv = Environment.GetEnvironmentVariable("DOTNET_HOST_PATH");
        if (!string.IsNullOrWhiteSpace(dotnetHostEnv) && File.Exists(dotnetHostEnv))
            return dotnetHostEnv;

        var coreLib = typeof(object).Assembly.Location;
        if (!string.IsNullOrWhiteSpace(coreLib))
        {
            var runtimeRoot = Path.GetFullPath(Path.Combine(Path.GetDirectoryName(coreLib)!, "..", "..", ".."));
            var candidate = Path.Combine(runtimeRoot, PlatformServices.Executable("dotnet"));
            if (File.Exists(candidate))
                return candidate;
        }

        return "dotnet";
    }

    public static void InitializeBoardsLocked(
        Dictionary<string, McuBoardTelemetryDto> boards,
        Dictionary<string, BoardFirmwarePaths> firmware,
        AssetSlotPaths assets,
        string configDir,
        string profileId,
        IReadOnlyDictionary<string, int>? profileMipsOverrides,
        Action<string, string> logWarn)
    {
        boards.Clear();
        firmware.Clear();
        try
        {
            var desc = EngineAssetLocator.ResolveRobotDescriptor(assets, profileId);
            var packageDir = desc.DirectoryPath;
            if (!string.IsNullOrWhiteSpace(packageDir) && File.Exists(Path.Combine(packageDir, "ecu.json")))
            {
                var ecu = new EcuPackage(packageDir);
                foreach (var board in ecu.Boards)
                {
                    var spec = desc.Boards.FirstOrDefault(s => string.Equals(s.Id, board.BoardId, StringComparison.OrdinalIgnoreCase));
                    var paths = new BoardFirmwarePaths(configDir, desc.ProfileId, board);
                    firmware[board.BoardId] = paths;
                    var (hasUserFirmware, firmwarePath) = paths.ReadStorage();
                    var mips = profileMipsOverrides is not null && profileMipsOverrides.TryGetValue(board.BoardId, out var ovMips) && ovMips > 0
                        ? ovMips
                        : board.Mips;
                    boards[board.BoardId] = new McuBoardTelemetryDto(
                        board.BoardId, spec?.DisplayName ?? board.BoardId, board.Profile.Model,
                        firmwarePath, false, 0, mips, 0, false, 0, 0, 0, 0, null,
                        GdbEnabled: false, UptimeUs: 0, UserFirmware: hasUserFirmware);
                }
            }
        }
        catch (Exception ex) { logWarn("MCU", $"Could not load ECU boards for profile '{profileId}': {ex.Message}"); }
    }

    public static string? ValidateEcuPackage(
        RobotPackageDescriptor descriptor,
        string profileId,
        string configDir,
        string backend, string runtimeDir,
        out string? packageDir,
        out EcuPackage? ecu)
    {
        packageDir = descriptor.DirectoryPath;
        ecu = null;
        if (string.IsNullOrWhiteSpace(packageDir) || !Directory.Exists(packageDir))
            return $"Robot package directory missing for '{profileId}'.";
        if (!File.Exists(Path.Combine(packageDir, "ecu.json")))
            return $"ECU manifest (ecu.json) missing for '{profileId}'.";

        ecu = new EcuPackage(packageDir);
        foreach (var board in ecu.Boards)
        {
            var elf = McuSimulation.ResolveBoardFirmwarePath(configDir, descriptor.ProfileId, board);
            try
            {
                McuSimulation.ValidateBoardFirmware(board.Profile, elf);
            }
            catch (Exception ex)
            {
                return $"Invalid firmware for board '{board.BoardId}': {ex.Message}";
            }
            if (backend == "renode" && !File.Exists(Path.Combine(runtimeDir, board.Profile.Platform + ".repl")))
                return $"Renode platform description missing ({board.Profile.Platform}.repl) in '{runtimeDir}'.";
        }
        return null;
    }

    public static void ApplyStartedBoardsLocked(
        Dictionary<string, McuBoardTelemetryDto> boards,
        IReadOnlyDictionary<string, BoardFirmwarePaths> firmware,
        EcuPackage ecu,
        IReadOnlyDictionary<string, McuBoardOverride> profileMipsOverrides,
        McuSimulation sim,
        string debugBoard,
        int openOcdGdbPort,
        bool openOcdConnected,
        string? openOcdError)
    {
        foreach (var b in ecu.Boards)
        {
            var (hasUserFirmware, elf) = firmware[b.BoardId].ReadStorage();
            var mips = profileMipsOverrides.TryGetValue(b.BoardId, out var ovM) && ovM.Mips is > 0 ? ovM.Mips.Value : b.Mips;
            bool isDebugTarget = !string.IsNullOrEmpty(debugBoard)
                && string.Equals(debugBoard, b.BoardId, StringComparison.OrdinalIgnoreCase);
            var cur = boards.TryGetValue(b.BoardId, out var existing)
                ? existing
                : new McuBoardTelemetryDto(b.BoardId, b.BoardId, b.Profile.Model, elf, false, 0, mips, 0, false, 0, 0, 0, 0, null);
            boards[b.BoardId] = cur with
            {
                FirmwarePath = elf,
                Mips = mips,
                Running = true,
                SimSpeedRatio = Math.Max(0.0, sim.Rate),
                GdbPort = isDebugTarget ? openOcdGdbPort : 0,
                GdbConnected = isDebugTarget && openOcdConnected,
                GdbEnabled = isDebugTarget,
                FaultText = isDebugTarget ? openOcdError : null,
                UserFirmware = hasUserFirmware
            };
        }
    }

    public static void ApplyBoardFaultLocked(
        Dictionary<string, McuBoardTelemetryDto> boards,
        string? targetBoardId,
        string fault)
    {
        if (!string.IsNullOrWhiteSpace(targetBoardId) && boards.TryGetValue(targetBoardId, out var target))
        {
            boards[targetBoardId] = target with
            {
                Running = false,
                SimSpeedRatio = 0.0,
                GdbConnected = false,
                CanTxRateHz = 0.0,
                CanRxRateHz = 0.0,
                FaultText = fault
            };
        }
        else if (boards.Count > 0)
        {
            foreach (var key in boards.Keys.ToArray())
            {
                boards[key] = boards[key] with
                {
                    Running = false,
                    SimSpeedRatio = 0.0,
                    GdbConnected = false,
                    CanTxRateHz = 0.0,
                    CanRxRateHz = 0.0,
                    FaultText = fault
                };
            }
        }
        else
        {
            var key = string.IsNullOrWhiteSpace(targetBoardId) ? "board0" : targetBoardId;
            boards[key] = new McuBoardTelemetryDto(key, key, "mcu", "", false, 0, 45, 0, false, 0, 0, 0, 0, fault);
        }
    }

    public static void StopOpenOcd(ref Process? process)
    {
        var proc = process;
        process = null;
        if (proc is null) return;
        try
        {
            if (!proc.HasExited)
            {
                proc.Kill(entireProcessTree: true);
                proc.WaitForExit(500);
            }
        }
        catch { }
        finally { proc.Dispose(); }
    }
}
