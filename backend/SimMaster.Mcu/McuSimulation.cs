using System.Collections.Concurrent;
using System.Diagnostics;
using System.Numerics;
using System.Threading.Channels;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Physics;

namespace SimMaster.Mcu;

public sealed record McuInputs(RefereeState Referee, PowerControlProfile Power, BallisticDispersion Dispersion,
    double Voltage, double Friction, bool WorldFrozen, double ResistanceMilliOhm, bool ScopeEnabled = false);

public sealed record McuScopeFrame(McuSnapshot Snapshot, HilRobotPoseSnapshot Pose);

public readonly record struct McuBoardOverride(string? FirmwarePath = null, int? Mips = null);

/// <summary>The solver and board clocks have one owner. UI readers only consume published snapshots.</summary>
public sealed class McuSimulation : IDisposable
{
    private readonly CancellationTokenSource stop = new();
    private readonly ConcurrentQueue<(Vector3 Origin, Vector3 Velocity, float SpeedMps)> shots = new();
    private readonly ConcurrentQueue<Action<RobotHardware, IMcuEmulatorSession>> commands = new();
    private readonly object radioLock = new();
    private readonly object bindingGate = new();
    private MujocoArenaPhysicsWorld activeWorld;
    private volatile RobotHardware? activeHardware;
    public IReadOnlyList<CdcChannel> Cdc => activeHardware?.Cdc ?? [];
    private readonly Task worker;
    private Task? shutdown;
    private Vt13State radio, held, pending, tapped;
    public Vt13State LastRemote => snapshot?.RadioFrame ?? default;
    public string Backend { get; }
    // Preserve the simulation clock across slower WS publishing, GC/JIT stalls, and render cadences (2s at 100 Hz).
    private readonly Channel<McuScopeFrame> scopeFrames = Channel.CreateBounded<McuScopeFrame>(
        new BoundedChannelOptions(200) { FullMode = BoundedChannelFullMode.DropOldest, SingleWriter = true, SingleReader = true });
    public ChannelReader<McuScopeFrame> ScopeFrames => scopeFrames.Reader;
    private volatile McuInputs inputs;
    private volatile McuSnapshot? snapshot;
    private volatile Exception? failure;
    private volatile int debugPort;
    private double rate;
    private double cpuLoadPct = -1;
    private double memoryMb = -1;

    public McuSnapshot? Snapshot => snapshot;
    public Exception? Failure => failure;
    public bool IsRunning => !worker.IsCompleted && activeHardware is not null;
    public bool IsCompleted => worker.IsCompleted;
    public double Rate => Volatile.Read(ref rate);
    public double CpuLoadPct => Volatile.Read(ref cpuLoadPct);
    public double MemoryMb => Volatile.Read(ref memoryMb);
    public int DebugPort => debugPort;

    public static string ResolveBoardFirmwarePath(string configDir, string profileId, McuBoard board) =>
        new BoardStorage(configDir, profileId, board).FirmwarePath;

    public static bool HasUserBoardFirmware(string configDir, string profileId, McuBoard board) =>
        new BoardStorage(configDir, profileId, board).HasUserFirmware;

    public static void ValidateBoardFirmware(BoardProfile profile, string elfPath)
    {
        if (string.IsNullOrWhiteSpace(elfPath))
            throw new InvalidDataException("Firmware path is empty.");
        if (!File.Exists(elfPath))
            throw new FileNotFoundException($"Firmware file not found: {elfPath}", elfPath);

        Span<byte> header = stackalloc byte[6];
        using (var fs = new FileStream(elfPath, FileMode.Open, FileAccess.Read, FileShare.Read))
        {
            if (fs.Length < 52 || fs.Read(header) < 6
                || header[0] != 0x7f || header[1] != (byte)'E' || header[2] != (byte)'L' || header[3] != (byte)'F'
                || header[4] != 1)
            {
                throw new InvalidDataException("Firmware must be an ARM ELF32 file (.elf / .axf with \\x7fELF class=1 header); raw .bin/.hex files are not supported.");
            }
        }

        var data = File.ReadAllBytes(elfPath);
        var image = new FlashImage(profile);
        image.OverlayElf(data);
    }

    public static string ImportBoardFirmware(string configDir, string profileId, McuBoard board, string elfPath)
    {
        ValidateBoardFirmware(board.Profile, elfPath);
        var storage = new BoardStorage(configDir, profileId, board);
        storage.ImportFirmware(elfPath);
        return storage.FirmwarePath;
    }

    public static string RestoreDefaultBoardFirmware(string configDir, string profileId, McuBoard board)
    {
        var storage = new BoardStorage(configDir, profileId, board);
        storage.RestoreDefaultFirmware();
        return storage.FirmwarePath;
    }

    public static string ClearBoardStorage(string configDir, string profileId, McuBoard board)
    {
        var storage = new BoardStorage(configDir, profileId, board);
        storage.ClearStorage();
        return storage.FirmwarePath;
    }

    public McuSimulation(UserDataPaths paths, string packageDir, RobotPackageDescriptor package,
        MujocoArenaPhysicsWorld world, RobotSlotId slot, McuInputs initial, Action<string>? log,
        string backend, Task? previousShutdown = null, string? runtimeDir = null,
        IReadOnlyDictionary<string, McuBoardOverride>? boardOverrides = null)
    {
        inputs = initial;
        Backend = backend;
        activeWorld = world;
        var effectiveRuntimeDir = string.IsNullOrWhiteSpace(runtimeDir)
            ? Path.Combine(paths.AppRootDir, "runtime", backend)
            : runtimeDir;
        worker = Task.Run(async () =>
        {
            try
            {
                // A cancelled launch stays in the chain until its predecessor has
                // released the board files, even if it never starts its own child.
                if (previousShutdown != null) await previousShutdown.ConfigureAwait(false);
                stop.Token.ThrowIfCancellationRequested();
                var ecu = new EcuPackage(packageDir);
                var boards = ecu.Boards;
                if (boardOverrides is { Count: > 0 })
                {
                    boards = boards.Select(b =>
                    {
                        if (!boardOverrides.TryGetValue(b.BoardId, out var ov)) return b;
                        if (!string.IsNullOrWhiteSpace(ov.FirmwarePath))
                        {
                            var storage = new BoardStorage(paths.ConfigDir, package.ProfileId, b);
                            var fullOverride = Path.GetFullPath(ov.FirmwarePath);
                            if (!string.Equals(fullOverride, Path.GetFullPath(b.FactoryElf), StringComparison.OrdinalIgnoreCase)
                                && !string.Equals(fullOverride, Path.GetFullPath(storage.FirmwarePath), StringComparison.OrdinalIgnoreCase))
                            {
                                ImportBoardFirmware(paths.ConfigDir, package.ProfileId, b, ov.FirmwarePath);
                            }
                        }
                        var mips = ov.Mips is > 0 ? ov.Mips : b.MipsOverride;
                        return mips == b.MipsOverride ? b : b with { MipsOverride = mips };
                    }).ToArray();
                }
                using var session = await McuEmulatorSession.StartAsync(backend, effectiveRuntimeDir,
                    paths.ConfigDir, package.ProfileId, boards, ecu.Manifest.CanLinks, log, stop.Token).ConfigureAwait(false);
                stop.Token.ThrowIfCancellationRequested();
                lock (bindingGate)
                    activeHardware = new RobotHardware(session, ecu, package, activeWorld, slot, stop.Token) { WorldGate = bindingGate };
                using var hardware = activeHardware;
                hardware.Fired += (origin, velocity, speed) => shots.Enqueue((origin, velocity, speed));
                Run(hardware, session);
            }
            catch (Exception e)
            {
                if (!stop.IsCancellationRequested) failure = e;
            }
            finally
            {
                lock (bindingGate) activeHardware = null;
                debugPort = 0;
                scopeFrames.Writer.TryComplete();
            }
        });
    }

    public void Update(McuInputs next) => inputs = next;

    public void RebindWorld(MujocoArenaPhysicsWorld next, Action migrate)
    {
        lock (bindingGate)
        {
            // Do not hold the UI behind emulator I/O. Only the solver and sensor
            // reads share this gate with the short pose transfer.
            migrate();
            activeWorld = next;
            activeHardware?.RebindWorld(next);
        }
    }

    public Task ResetBoardAsync(string board, BoardAction action) =>
        RunSessionCommandAsync(session => session.ResetBoard(board, action));

    // Debug selection is ordered with firmware operations. A stale physics
    // snapshot must never reopen a board after the user has switched it off.
    public Task SetDebugBoardAsync(string? board) => RunSessionCommandAsync(session =>
    {
        session.SetDebugBoard(board);
        debugPort = session.DebugPort;
    });

    public Task PublishDebugPortAsync() => RunSessionCommandAsync(session => session.PublishDebugPort());

    private async Task RunSessionCommandAsync(Action<IMcuEmulatorSession> execute)
    {
        var operation = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        commands.Enqueue((_, session) =>
        {
            try
            {
                execute(session);
                operation.SetResult();
            }
            catch (Exception e) { operation.SetException(e); }
        });
        if (await Task.WhenAny(operation.Task, worker).ConfigureAwait(false) == worker && !operation.Task.IsCompleted)
            throw failure ?? new OperationCanceledException("Board session ended.");
        await operation.Task.ConfigureAwait(false);
    }
    public void TriggerHit(int armor = 0, int x = 0, int y = 0, int reason = 0) =>
        commands.Enqueue((hardware, _) => hardware.Referee.TriggerHit(armor, reason, hardware.TimeUs, x, y));
    public void ClearGraphics() => commands.Enqueue((hardware, _) => hardware.Referee.ClearGraphics());
    public void ResetEnergy() => commands.Enqueue((hardware, _) => hardware.ResetEnergy());
    public bool TryReadShot(out (Vector3 Origin, Vector3 Velocity, float SpeedMps) shot) => shots.TryDequeue(out shot);

    public void SetRemote(Vt13State next)
    {
        lock (radioLock)
        {
            if (next.Disconnected)
            {
                pending = tapped = default;
                radio = next.WithoutMotion();
                return;
            }
            tapped = new(Pause: tapped.Pause || next.Pause && !radio.Pause,
                Fn1: tapped.Fn1 || next.Fn1 && !radio.Fn1, Fn2: tapped.Fn2 || next.Fn2 && !radio.Fn2,
                Trigger: tapped.Trigger || next.Trigger && !radio.Trigger);
            radio = next.WithKeyboardMouse(new(MouseX: radio.MouseX, MouseY: radio.MouseY, MouseZ: radio.MouseZ));
        }
    }

    // Latch rising edges shorter than one UART interval. Releasing capture
    // discards physical events without touching the virtual transmitter's locks.
    public void SetViewportInput(Vt13State? input)
    {
        lock (radioLock)
        {
            var next = input.GetValueOrDefault();
            pending = input == null || radio.Disconnected ? default : pending.WithKeyboardMouse(next with
            {
                MouseLeft = next.MouseLeft && !held.MouseLeft, MouseRight = next.MouseRight && !held.MouseRight,
                MouseMiddle = next.MouseMiddle && !held.MouseMiddle, Keys = (ushort)(next.Keys & ~held.Keys)
            });
            held = next.WithoutMotion();
        }
    }

    private Vt13State ReadRemote()
    {
        lock (radioLock)
        {
            var frame = radio.Disconnected ? radio : radio.WithKeyboardMouse(held).WithKeyboardMouse(pending) with
            {
                Pause = radio.Pause || tapped.Pause, Trigger = radio.Trigger || tapped.Trigger,
                Fn1 = radio.Fn1 || tapped.Fn1, Fn2 = radio.Fn2 || tapped.Fn2
            };
            radio = radio.WithoutMotion();
            pending = tapped = default;
            return frame;
        }
    }

    private void Run(RobotHardware hardware, IMcuEmulatorSession session)
    {
        var previousPriority = Thread.CurrentThread.Priority;
        try { Thread.CurrentThread.Priority = ThreadPriority.AboveNormal; }
        catch { }
        try
        {
            RunLoop(hardware, session);
        }
        finally
        {
            try { Thread.CurrentThread.Priority = previousPriority; }
            catch { }
        }
    }

    private void RunLoop(RobotHardware hardware, IMcuEmulatorSession session)
    {
        using var waiter = PlatformServices.Current.CreateHighResWaiter();
        var clock = Stopwatch.StartNew();
        var telemetry = new McuTelemetryTracker();
        long epochUs = 0, sampleUs = 0;
        double sampleWallUs = 0;
        while (!stop.IsCancellationRequested)
        {
            var current = inputs;
            while (commands.TryDequeue(out var command)) command(hardware, session);
            if (current.WorldFrozen)
            {
                epochUs = sampleUs = hardware.TimeUs;
                sampleWallUs = 0;
                clock.Restart();
                telemetry.Reset(0);
                Volatile.Write(ref cpuLoadPct, 0);
                Thread.Sleep(4);
                continue;
            }
            // Sleep to the next 1 kHz deadline. Banking a full millisecond of slack
            // publishes bursts even at RTF 1. Keep the absolute clock across late wakes.
            double leadUs = hardware.TimeUs - epochUs - clock.Elapsed.TotalMicroseconds;
            if (leadUs >= 50)
                waiter.WaitMilliseconds(leadUs / 1000);
            else if (leadUs < -60_000)
                epochUs += (long)leadUs + 60_000; // bound catch-up after a debugger stop or a system suspend
            hardware.Dispersion = current.Dispersion;
            var frame = hardware.TimeUs % RobotHardware.RadioPeriodUs == 0 ? ReadRemote() : default;
            long beforeSimUs = hardware.TimeUs;
            double stepStartUs = clock.Elapsed.TotalMicroseconds;
            hardware.Tick(current.Referee, current.Power, frame, current.Voltage, current.Friction, current.ResistanceMilliOhm);
            double nowUs = clock.Elapsed.TotalMicroseconds;
            bool windowDone = telemetry.RecordStep(nowUs - stepStartUs, hardware.TimeUs - beforeSimUs, nowUs);
            if (telemetry.ShouldSampleMemory(nowUs))
            {
                var mem = session.SampleMemoryMb();
                if (mem >= 0)
                {
                    telemetry.UpdateMemoryMb(mem);
                    Volatile.Write(ref memoryMb, mem);
                }
            }
            if (hardware.TimeUs == 1000 || hardware.TimeUs % 10000 == 0)
            {
                var next = hardware.Snapshot();
                if (current.ScopeEnabled && next.TimeUs % 10000 == 0)
                {
                    lock (bindingGate)
                        scopeFrames.Writer.TryWrite(new McuScopeFrame(next, activeWorld.CaptureScopePose()));
                }
                snapshot = next;
            }
            if (windowDone)
                Volatile.Write(ref cpuLoadPct, telemetry.CpuLoadPct);
            if (nowUs - sampleWallUs < 500000) continue;
            Volatile.Write(ref rate, (hardware.TimeUs - sampleUs) / (nowUs - sampleWallUs));
            sampleUs = hardware.TimeUs;
            sampleWallUs = nowUs;
        }
    }

    public Task StopAsync()
    {
        lock (stop) return shutdown ??= StopCoreAsync();
    }

    private async Task StopCoreAsync()
    {
        // CancelAsync revokes the token synchronously. The solver checks it
        // under its own lock, so no late reply can restore old joint torques.
        Task termination = stop.CancelAsync();
        try { await Task.WhenAll(termination, worker).ConfigureAwait(false); }
        finally { stop.Dispose(); }
    }

    public void Dispose() => StopAsync().GetAwaiter().GetResult();
}
