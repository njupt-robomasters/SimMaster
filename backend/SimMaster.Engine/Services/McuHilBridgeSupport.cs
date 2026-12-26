using System.Diagnostics;
using System.Numerics;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Protocol;
using SimMaster.Mcu;
using SimMaster.Physics;
using SimMaster.Referee;

namespace SimMaster.Engine.Services;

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

    public static RefereeState MapMatchSnapshotToRefereeState(
        MatchSnapshotDto dto,
        ArenaMapId mapId,
        RobotSlotId slot,
        Vector3 posGltf,
        float yawRad)
    {
        var phase = dto.Stage switch
        {
            1 => MatchPhase.Preparation,
            2 => MatchPhase.SelfCheck,
            3 => MatchPhase.Countdown,
            4 => MatchPhase.Running,
            5 => MatchPhase.Finished,
            6 => MatchPhase.Paused,
            _ => MatchPhase.Waiting
        };
        var format = ArenaMapMetadata.GetLockedFormat(mapId);
        var units = new List<RobotMatchUnitState>(dto.Robots.Count);
        foreach (var r in dto.Robots)
        {
            var rSlot = Enum.IsDefined(typeof(RobotSlotId), r.RobotId) ? (RobotSlotId)r.RobotId : slot;
            units.Add(new RobotMatchUnitState(
                Slot: rSlot,
                Hp: r.Hp,
                MaxHp: Math.Max(1, r.MaxHp),
                YellowCards: r.YellowCards,
                IsRedCardEjected: r.IsRedCardEjected,
                IsOnline: r.IsOnline,
                Level: Math.Max(1, r.Level),
                HasEverJoined: true,
                ChassisCutSeconds: r.ChassisCutSeconds)
            {
                Heat = r.CurrentHeat,
                HeatLimit = r.HeatLimit,
                CoolingPerSecond = r.CoolingRate,
                AllowedAmmo = r.AmmoRemaining,
                ReserveAmmo = r.AmmoReserve,
                ChassisPowerWatts = r.ChassisPowerLimitWatts > 0 ? r.ChassisPowerLimitWatts : r.ChassisPowerWatts,
                IsFireLocked = r.FireLockRemainingSeconds > 0,
                IsHeatLocked = r.IsHeatLocked,
                IsLoggedOut = !r.IsOnline || r.IsDisabled,
                RfidMask = r.RfidMask1 | ((ulong)r.RfidMask2 << 32)
            });
        }

        var match = new MatchStateSnapshot(
            Phase: phase,
            RemainingSeconds: dto.PhaseRemainingSeconds,
            TotalSeconds: ArenaMapMetadata.GetDefaultDurationSeconds(format),
            RedScore: dto.RedScore,
            BlueScore: dto.BlueScore,
            Sequence: dto.Sequence,
            CurrentRound: Math.Max(1, dto.CurrentRound),
            TotalRounds: Math.Max(1, dto.TotalRounds),
            ResetSequence: dto.ResetSequence)
        {
            Format = format,
            MatchElapsedSeconds = dto.ElapsedSeconds,
            Robots = units,
            Red = new RefereeTeamSnapshot(RefereeTeam.Red, dto.RedGold, dto.RedControl, dto.RedBaseHp, dto.RedOutpostHp, 0, 0, 0, null, null),
            Blue = new RefereeTeamSnapshot(RefereeTeam.Blue, dto.BlueGold, dto.BlueControl, dto.BlueBaseHp, dto.BlueOutpostHp, 0, 0, 0, null, null)
        };

        return RefereeState.From(match, slot, posGltf, yawRad);
    }

    public static McuInputs BuildMcuInputs(
        SessionContextSnapshot ctx,
        MujocoArenaPhysicsWorld? world,
        double voltage,
        double friction,
        string debugBoard,
        double batteryResistanceMilliOhm = AppSettings.DefaultBatteryResistanceMilliOhm)
    {
        var slot = Enum.IsDefined(typeof(RobotSlotId), ctx.RobotId) && ctx.RobotId > 0
            ? (RobotSlotId)ctx.RobotId
            : RobotSlotId.Red3Infantry;

        Vector3 posGltf = Vector3.Zero;
        float yawRad = 0f;
        if (world is not null)
        {
            try
            {
                var p = world.CapturePoseSnapshot();
                posGltf = new Vector3(p.PositionMj.X, p.PositionMj.Z, -p.PositionMj.Y);
                yawRad = p.ChassisYawRad;
            }
            catch (ObjectDisposedException) { }
        }

        var refereeState = MapMatchSnapshotToRefereeState(ctx.MatchSnapshot, ctx.ArenaMapId, slot, posGltf, yawRad);
        var powerProfile = new PowerControlProfile(
            Enabled: true,
            MaxPowerW: refereeState.PowerLimitW > 0 ? refereeState.PowerLimitW : 60,
            SuperCapEnabled: true,
            WheelFriction: friction,
            TripEnabled: true,
            DrivePowered: refereeState.Ports.Chassis);

        return new McuInputs(
            Referee: refereeState,
            Power: powerProfile,
            Dispersion: new BallisticDispersion(0f, 0),
            Voltage: voltage,
            Friction: friction,
            WorldFrozen: false,
            DebugBoard: debugBoard,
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
            GdbPort: gdbEnabled ? openOcdGdbPort : 0);
    }

    public static IReadOnlyList<McuMotorTelemetryDto>? ApplySnapshotToBoardsLocked(
        Dictionary<string, McuBoardTelemetryDto> boards,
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
            return new McuMotorTelemetryDto(
                m.Binding.Name, m.Binding.BoardId, m.Binding.CanBus, m.Online, m.Powered,
                m.Actual.AngleRad, m.Actual.SpeedRadS, m.Actual.TorqueNm, m.TargetTorqueNm, m.CommandHz, m.FeedbackHz);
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
                UserFirmware = b.UserFirmware
            };
        }

        return motorsDto;
    }

    public static Process? TryStartOpenOcd(UserDataPaths paths, int gdbPort, int tclPort, Action<string, string> logWarn)
    {
        var (fileName, openOcdDll) = ResolveOpenOcdLaunchTarget();
        if (fileName is null)
            return null;

        var psi = new ProcessStartInfo
        {
            FileName = fileName,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        psi.Environment["SIMMASTER_CONFIG_DIR"] = paths.ConfigDir;
        if (openOcdDll is not null) psi.ArgumentList.Add(openOcdDll);
        psi.ArgumentList.Add("-f");
        psi.ArgumentList.Add("simmaster.cfg");
        psi.ArgumentList.Add("-c");
        psi.ArgumentList.Add($"gdb_port {gdbPort}");
        psi.ArgumentList.Add("-c");
        psi.ArgumentList.Add($"tcl_port {tclPort}");

        try
        {
            var proc = ChildProcessGuard.Start(psi);
            // Drain redirected pipes asynchronously so OpenOCD never deadlocks on a full OS pipe buffer.
            proc.OutputDataReceived += (_, _) => { };
            proc.ErrorDataReceived += (_, e) =>
            {
                if (!string.IsNullOrWhiteSpace(e.Data) && e.Data.StartsWith("Error:", StringComparison.OrdinalIgnoreCase))
                    logWarn("OPENOCD", e.Data);
            };
            proc.BeginOutputReadLine();
            proc.BeginErrorReadLine();
            return proc;
        }
        catch (Exception ex)
        {
            logWarn("OPENOCD", $"OpenOCD helper launch skipped: {ex.Message}");
            return null;
        }
    }

    private static (string? FileName, string? DllPath) ResolveOpenOcdLaunchTarget()
    {
        var exeName = PlatformServices.Executable("SimMaster.OpenOcd");
        var baseDir = AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var configName = Path.GetFileName(baseDir);
        string[] searchDirs =
        [
            AppContext.BaseDirectory,
            Path.GetFullPath(Path.Combine(baseDir, "..", "..", "SimMaster.OpenOcd", configName))
        ];

        foreach (var dir in searchDirs)
        {
            var apphostPath = Path.Combine(dir, exeName);
            if (File.Exists(apphostPath))
                return (apphostPath, null);

            var openOcdDll = Path.Combine(dir, "SimMaster.OpenOcd.dll");
            if (File.Exists(openOcdDll))
                return (ResolveDotnetHost(), openOcdDll);
        }

        return (null, null);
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
        AssetSlotPaths assets,
        string configDir,
        string profileId,
        IReadOnlyDictionary<string, int>? profileMipsOverrides,
        Action<string, string> logWarn)
    {
        boards.Clear();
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
                    var firmwarePath = McuSimulation.ResolveBoardFirmwarePath(configDir, desc.ProfileId, board);
                    var hasUserFirmware = McuSimulation.HasUserBoardFirmware(configDir, desc.ProfileId, board);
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
        string renodeDir,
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
            if (!File.Exists(Path.Combine(renodeDir, board.Profile.Platform + ".repl")))
                return $"Renode platform description missing ({board.Profile.Platform}.repl) in '{renodeDir}'.";
        }
        return null;
    }

    public static void ApplyStartedBoardsLocked(
        Dictionary<string, McuBoardTelemetryDto> boards,
        string configDir,
        string profileId,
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
            var elf = McuSimulation.ResolveBoardFirmwarePath(configDir, profileId, b);
            var hasUserFirmware = McuSimulation.HasUserBoardFirmware(configDir, profileId, b);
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
