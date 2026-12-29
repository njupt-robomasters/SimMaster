using System.Diagnostics;
using System.Numerics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Mcu;
using SimMaster.Physics;

if (args is ["usb", ..])
{
    await CdcProbe.RunAsync(args);
    return;
}

// Unpaced A/B benchmark. Uses the production lockstep worker's actual Tick,
// bypassing only its real-time limiter and the display/network publishing thread.
if (args.Length is < 8 or > 11)
    throw new ArgumentException("Usage: <backend> <runtime> <assets> <firmware> <profile> <robotId> <steps> <runDir> [single-board-id|-] [mips|-] [vision-port|-]");
var (backend, runtime, firmwareRoot, profile, dir) = (args[0], args[1], args[3], args[4], args[7]);
var steps = int.Parse(args[6]);
var slot = (RobotSlotId)int.Parse(args[5]);
if (steps is < 1 or > 1_000_000 || !Enum.IsDefined(slot) || slot == RobotSlotId.Spectator)
    throw new ArgumentException("Invalid step count or slot.");
var assets = AssetSlotLocator.FromRoot(args[2]);
var package = HilRobotManifestLoader.LoadFromAssets(assets, profile);
var ecu = new EcuPackage(package.DirectoryPath!);
var boardOnly = args.ElementAtOrDefault(8) is { } id && id != "-" ? id : null;
int? mips = args.ElementAtOrDefault(9) is { } budget && budget != "-" ? int.Parse(budget) : null;
var visionPort = args.ElementAtOrDefault(10);
if (mips is < 1 or > 1000) throw new ArgumentException("MIPS must be in [1, 1000].");
var boards = ecu.Boards.Where(b => boardOnly is null || b.BoardId == boardOnly).Select(b => b with
{
    MipsOverride = mips ?? b.MipsOverride,
    FactoryElf = firmwareRoot == "-" ? b.FactoryElf :
        Path.GetFullPath(Path.Combine(firmwareRoot, profile, Path.GetFileName(b.FactoryElf)))
}).ToArray();
if (boards.Length == 0) throw new ArgumentException("No matching board.");
var firmware = boards.Select(b =>
{
    McuSimulation.ValidateBoardFirmware(b.Profile, b.FactoryElf);
    return new { b.BoardId, b.Mips, b.Profile.Platform, sha256 = Convert.ToHexString(SHA256.HashData(File.ReadAllBytes(b.FactoryElf))).ToLowerInvariant() };
}).ToArray();
Directory.CreateDirectory(dir);
using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(90 + steps * 0.02));
Console.CancelKeyPress += (_, e) => { e.Cancel = true; timeout.Cancel(); };
using var log = TextWriter.Synchronized(new StreamWriter(Path.Combine(dir, "emulator.log")) { AutoFlush = true });
MujocoNative.VerifyAbiVersion();
using var world = MujocoArenaPhysicsWorld.LoadForHil(ArenaMapId.LabFlat, slot, package, assets, Path.Combine(dir, "cache"));
var launch = Stopwatch.GetTimestamp();
using var session = new TimedSession(await McuEmulatorSession.StartAsync(backend, runtime, dir, profile, boards,
    boardOnly is null ? ecu.Manifest.CanLinks : [], log.WriteLine, timeout.Token), boardOnly);
world.EnablePoseShm();
using var hardware = new RobotHardware(session, ecu, package, world, slot, timeout.Token);
var startupMs = Stopwatch.GetElapsedTime(launch).TotalMilliseconds;
var policy = new PowerControlProfile(Enabled: true, MaxPowerW: 80, SuperCapEnabled: true);
var unit = new RobotMatchUnitState(slot, 200, 200, IsOnline: true, HasEverJoined: true)
{
    HeatLimit = 240, CoolingPerSecond = 40, AllowedAmmo = 200, ChassisPowerWatts = (int)policy.MaxPowerW
};
var match = new MatchStateSnapshot(MatchPhase.Running) { Robots = [unit], Format = MatchFormat.FreeRoam };
var referee = RefereeState.From(match, slot, Vector3.Zero, 0);
var cdc = session.Cdc;
var bytesRead = new long[cdc.Count];
var vision = cdc.Where(c => c.Peripheral == visionPort).ToArray();
var target = VisionInput.Encode(yawDeg: -20, pitchDeg: 0, distanceM: 3);
int visionFrames = 0;
foreach (var channel in cdc) channel.Connected = true;
var samplesMs = new double[steps];
var trace = new List<Sample>(steps / 10);
// Process.Refresh can enumerate the Windows process table. Keep OS queries
// outside the timed interval, including the first simulated second.
var rssStartMiB = session.SampleMemoryMb();
double heat = 0;
int shots = 0;
var shotTimesMs = new List<int>();
var firstSecondMs = 0d;
var bootBoards = new BoardStatus[boards.Length];
double bootWait = 0, bootPhysics = 0, bootReply = 0;
var cpuStart = session.CpuMs();
using var host = Process.GetCurrentProcess();
var hostCpuStart = host.TotalProcessorTime;
long allocatedStart = GC.GetAllocatedBytesForCurrentThread();
int gen0 = GC.CollectionCount(0), gen1 = GC.CollectionCount(1), gen2 = GC.CollectionCount(2);
var start = Stopwatch.GetTimestamp();
for (int i = 0; i < steps; i++)
{
    timeout.Token.ThrowIfCancellationRequested();
    // A sentry under referee control needs a vision feed authorization.
    // Deliver the same real CDC command stream to both emulators.
    if (i is >= 7400 and < 9200 && i % 20 == 0)
    {
        foreach (var channel in vision)
            if (!channel.TryWrite(target)) throw new IOException("Vision write queue unavailable.");
        if (vision.Length > 0) visionFrames++;
    }
    if (i == 5000)
        foreach (var channel in cdc)
            if (!channel.TryWrite(new byte[64])) throw new IOException("CDC write queue unavailable.");
    // Identical, time-indexed VT13 frames for every backend. C -> N, stand up,
    // point the gimbal, then S with a sustained mouse trigger.
    var radio = new Vt13State(Mode: i < 1800 ? 0 : i < 5500 ? 1 : 2,
        Pause: i is >= 2200 and < 2340, LeftX: i is >= 4500 and < 4900 ? .24f : 0,
        LeftY: i is >= 5000 and < 5200 ? .18f : 0, MouseLeft: i is >= 7400 and < 9200);
    var before = Stopwatch.GetTimestamp();
    int fired = hardware.Tick(referee, policy, radio);
    samplesMs[i] = Stopwatch.GetElapsedTime(before).TotalMilliseconds;
    if (hardware.TimeUs != (i + 1L) * 1000)
        throw new InvalidDataException($"Lockstep diverged at {i + 1}: {hardware.TimeUs} us.");
    shots += fired;
    for (int n = 0; n < fired; n++) shotTimesMs.Add(i + 1);
    heat = Math.Max(0, heat + 10 * fired - unit.CoolingPerSecond / 1000);
    if ((i + 1) % 10 == 0)
    {
        var pose = world.CapturePoseSnapshot();
        var state = hardware.Snapshot();
        if (i == 999)
        {
            // Board buffers can be reused by the next step. Copy once into
            // preallocated storage, alongside the existing 100 Hz snapshot.
            for (int j = 0; j < bootBoards.Length; j++) bootBoards[j] = state.Boards[j];
            bootWait = session.WaitMs;
            bootPhysics = session.PhysicsMs;
            bootReply = session.ReplyMs;
        }
        trace.Add(new Sample(i + 1, pose.PositionMj.X, pose.PositionMj.Y, pose.PositionMj.Z, pose.ChassisPitchRad,
            pose.ChassisRollRad, pose.GimbalWorldYawRad, pose.GimbalPitchRad, state.Shots, state.SpeedMps,
            state.Motors.Count(m => m.Online), state.Graphics.Count, state.Battery.VoltageV, pose.IsGrounded));
        if (pose.CircuitBreakerTrips != 0 || Math.Abs(pose.SimTimeSec - hardware.TimeUs / 1e6) > 1e-6)
            throw new InvalidDataException($"Physics divergence at {hardware.TimeUs} us, {pose.SimTimeSec} s.");
        var p = pose.PositionMj;
        var current = unit with { Heat = heat, AllowedAmmo = unit.AllowedAmmo - shots };
        referee = RefereeState.From(match with { Robots = [current], MatchElapsedSeconds = pose.SimTimeSec },
            slot, new(p.X, p.Z, -p.Y), pose.ChassisYawRad);
        for (int j = 0; j < cdc.Count; j++)
            while (cdc[j].TryRead(out var packet)) bytesRead[j] += packet.Data.Length;
    }
    if (i == 999) firstSecondMs = Stopwatch.GetElapsedTime(start).TotalMilliseconds;
}
double wallMs = Stopwatch.GetElapsedTime(start).TotalMilliseconds;
var allocatedBytesPerStep = (GC.GetAllocatedBytesForCurrentThread() - allocatedStart) / (double)steps;
var collections = new[] { GC.CollectionCount(0) - gen0, GC.CollectionCount(1) - gen1, GC.CollectionCount(2) - gen2 };
var hostCpuCores = (host.TotalProcessorTime - hostCpuStart).TotalMilliseconds / wallMs;
var emulatorCpuCores = session.CpuMs().Select((ms, i) => (ms - cpuStart[i]) / wallMs).ToArray();
var rssEndMiB = session.SampleMemoryMb();
double? firstCanMs = session.FirstCanAt.HasValue
    ? Stopwatch.GetElapsedTime(launch, session.FirstCanAt.Value).TotalMilliseconds : null;
var last = hardware.Snapshot();
var end = world.CapturePoseSnapshot();
var mean = samplesMs.Average();
var ordered = samplesMs.Order().ToArray();
double Quantile(double p) => ordered[(int)Math.Ceiling(steps * p) - 1];
var finalSecond = trace.Where(x => x.Ms > steps - 1000).ToArray();
var result = new
{
    backend, profile, boardOnly, visionPort, visionFrames, robotId = (int)slot, firmware, steps, rid = RuntimeInformation.RuntimeIdentifier,
    mujoco = MujocoNative.GetVersionString(), simSeconds = end.SimTimeSec, wallMs, rtf = end.SimTimeSec * 1000 / wallMs,
    steadyRtf = steps > 1000 ? (steps - 1000) / (wallMs - firstSecondMs) : (double?)null,
    cpuCores = emulatorCpuCores.Sum(), emulatorCpuCores, hostCpuCores, emulatorProcesses = session.ProcessIds.Count,
    allocatedBytesPerStep, collections, firstSecondMs = steps >= 1000 ? firstSecondMs : (double?)null,
    waitForCanMs = session.WaitMs / steps, physicsMs = session.PhysicsMs / steps, waitForStateMs = session.ReplyMs / steps,
    steady = steps > 1000 ? new
    {
        steps = steps - 1000,
        waitForCanMs = (session.WaitMs - bootWait) / (steps - 1000),
        physicsMs = (session.PhysicsMs - bootPhysics) / (steps - 1000),
        waitForStateMs = (session.ReplyMs - bootReply) / (steps - 1000),
        boards = last.Boards.Select(b => new
        {
            b.BoardId,
            instructions = checked(b.Instructions - bootBoards.Single(x => x.BoardId == b.BoardId).Instructions)
        })
    } : null,
    startupMs, firstCanMs, firstCanSimUs = session.FirstCanUs, firstCanBoard = session.FirstCan?.BoardId,
    firstCanBus = session.FirstCan?.Bus, firstCanId = session.FirstCan?.Frame.Id, rssStartMiB, rssEndMiB,
    overrunPct = 100.0 * samplesMs.Count(ms => ms > 1) / steps,
    meanMs = mean, p50Ms = Quantile(.5), p95Ms = Quantile(.95), p99Ms = Quantile(.99),
    jitterMs = Math.Sqrt(samplesMs.Average(x => Math.Pow(x - mean, 2))),
    finalSecondGroundedFraction = finalSecond.Length > 0 ? (double)finalSecond.Count(x => x.Grounded) / finalSecond.Length : 0,
    end.CircuitBreakerTrips, session.CanOverflows, end.IsGrounded, end.ChassisRollRad, end.ChassisPitchRad, z = end.PositionMj.Z,
    finalSecondMaxTiltRad = finalSecond.Select(x => Math.Max(Math.Abs(x.Pitch), Math.Abs(x.Roll))).DefaultIfEmpty().Max(),
    last.Shots, shotTimesMs, last.LastShotSpeedMps, graphics = last.Graphics.Count,
    boards = last.Boards, motors = last.Motors.Select(m => new { m.Binding.Name, m.Online, m.CommandHz, m.FeedbackHz }),
    messages = last.Messages.Select(m => new { id = $"0x{m.Command:x4}", m.Count, m.Dropped }),
    cdc = cdc.Select((ch, i) => new { ch.BoardId, ch.Peripheral, ch.BytesAccepted, enumerated = ch.FirmwareDescriptor != null, bytesReceived = bytesRead[i] })
};
var json = new JsonSerializerOptions(JsonSerializerDefaults.Web) { WriteIndented = true };
File.WriteAllText(Path.Combine(dir, "result.json"), JsonSerializer.Serialize(result, json));
File.WriteAllText(Path.Combine(dir, "trace.json"), JsonSerializer.Serialize(new { samplesMs, trace }, json));
Console.WriteLine($"{backend} {profile} {steps} steps: {result.rtf:F3}x, P50/95/99 {result.p50Ms:F3}/{result.p95Ms:F3}/{result.p99Ms:F3} ms, " +
    $"first CAN {firstCanMs:F0} ms, end RSS {rssEndMiB:F1} MiB, z {result.z:F3}, tilt {result.finalSecondMaxTiltRad:F3}, " +
    $"shots {shots}, graphics {result.graphics}, motors {last.Motors.Count(m => m.Online)}/{last.Motors.Count}, CDC RX {string.Join('/', bytesRead)}");
if (boardOnly is null && steps >= 10000 && (shots == 0 || last.Motors.Any(m => !m.Online) ||
    cdc.Any(c => c.FirmwareDescriptor == null || c.BytesAccepted != 64 + (c.Peripheral == visionPort ? target.Length * visionFrames : 0)) || bytesRead.Any(n => n == 0) || !finalSecond.Any(x => x.Grounded) ||
    session.CanOverflows != 0 || result.finalSecondMaxTiltRad > .35 ||
    result.messages.Count(m => (m.id is "0x0201" or "0x0202") && m.Count >= 100 && m.Dropped == 0) != 2))
    throw new InvalidDataException("Check firing, motor, CDC and ground contact in result.json.");
if (firstCanMs == null || last.Boards.Any(b => b.Offline) || last.Boards.Count != boards.Length)
    throw new InvalidDataException("No CAN heartbeat or offline board. See result.json and emulator.log.");

record Sample(int Ms, float X, float Y, float Z, float Pitch, float Roll, float YawGimbal, float PitchGimbal,
    long Shots, float SpeedMps, int OnlineMotors, int Graphics, double Voltage, bool Grounded);
