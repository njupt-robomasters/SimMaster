using SimMaster.Core.Platform;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using SimMaster.Core;

namespace SimMaster.Mcu;

// One child process, one Wire v7 connection and an independent SWD selector.
// McuEmulatorSession serializes all operations except the cancellation callback.
internal sealed partial class WireProcess : IDisposable
{
    private readonly List<FileStream> leases = [];
    private readonly string backend;
    private readonly McuBoard[] boards;
    internal IReadOnlyList<McuBoard> Boards => boards;
    private readonly long[] boardEpochUs;
    private readonly string work;
    private readonly string discovery;
    private readonly Process process = new();
    private Task output = Task.CompletedTask;
    private readonly List<string> stderrHead = [];
    private readonly Queue<string> tail = new();
    private readonly Action<string>? log;
    private readonly string logPrefix;
    private TcpClient? client;
    private WireInput input = null!;
    private int selector;
    private bool started;
    private CancellationTokenRegistration killRegistration;
    private bool disposed;
    public int DebugPort { get; private set; }
    public int ProcessId => process.Id;

    internal WireProcess(string backend, string configDir, McuBoard[] machines, IReadOnlyList<string[]> links,
        Action<string>? logger)
    {
        this.backend = backend;
        boards = machines;
        MapWires(links);
        boardEpochUs = new long[machines.Length];
        log = logger;
        logPrefix = $"[{string.Join(',', boards.Select(b => b.BoardId))}] ";
        var data = EnginePackage.UserDataDir(configDir);
        discovery = Path.Combine(data, "swd");
        work = Path.Combine(data, backend, $"{Environment.ProcessId}-{Guid.NewGuid():N}");
    }

    internal delegate void ConfigureLaunch(ProcessStartInfo info, string runtime, int port,
        McuBoard[] boards);

    internal async Task StartAsync(string runtime, string configDir, string profileId,
        ConfigureLaunch launch, CancellationToken cancellationToken)
    {
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            var stores = boards.Select(b => new BoardStorage(configDir, profileId, b)).ToArray();
            foreach (var store in stores)
            {
                leases.Add(store.Acquire());
                if (!File.Exists(store.FirmwarePath)) throw new FileNotFoundException("Missing board ELF.", store.FirmwarePath);
            }
            await LaunchAsync(runtime, stores, launch, cancellationToken).ConfigureAwait(false);
        }
        catch (Exception e)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var reason = e.Message;
            bool brokenHandshake = client != null && e is IOException or SocketException;
            if (started && (brokenHandshake || process.HasExited))
            {
                // A partial handshake can reach EOF before the peer writes its error and exits.
                client?.Dispose();
                await DrainOutputAsync(cancellationToken, waitForExit: true).ConfigureAwait(false);
                cancellationToken.ThrowIfCancellationRequested();
                if (process.HasExited)
                {
                    var exit = $"exited {process.ExitCode}";
                    reason = e is OperationCanceledException ? exit : $"{reason} ({exit})";
                }
            }
            lock (tail)
                throw new InvalidOperationException($"{backend}: {reason}\n{string.Join('\n', stderrHead.Concat(tail))}", e);
        }
    }

    private async Task LaunchAsync(string runtime, BoardStorage[] stores, ConfigureLaunch launch, CancellationToken cancellationToken)
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        CleanAbandonedSessions(Path.GetDirectoryName(work)!, log);
        Directory.CreateDirectory(work);
        process.StartInfo = new ProcessStartInfo
        {
            WorkingDirectory = work,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        foreach (string variable in new[] { "TMPDIR", "TEMP", "TMP" }) process.StartInfo.Environment[variable] = work;
        launch(process.StartInfo, runtime, ((IPEndPoint)listener.LocalEndpoint).Port, boards);
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(45));
        process.EnableRaisingEvents = true;
        process.Exited += (_, _) => { try { deadline.Cancel(); } catch (ObjectDisposedException) { } };
        cancellationToken.ThrowIfCancellationRequested();
        ChildProcessGuard.Start(process);
        started = true;
        File.WriteAllText(Path.Combine(work, "child.pid"), process.Id.ToString());
        // Closing the socket releases a blocking receive and lets the emulator
        // persist non-volatile state. Dispose enforces a bounded exit deadline.
        killRegistration = cancellationToken.Register(() => client?.Dispose());
        output = Task.WhenAll(ChildProcessGuard.DrainLinesAsync(process.StandardOutput, line => Record(line, false)),
            ChildProcessGuard.DrainLinesAsync(process.StandardError, line => Record(line, true)));
        ChildProcessGuard.PrioritizeRealtimeWorker(process, log);
        client = await listener.AcceptTcpClientAsync(deadline.Token).ConfigureAwait(false);
        client.ReceiveTimeout = client.SendTimeout = 10000;
        client.NoDelay = true;
        using var cancellation = deadline.Token.Register(client.Dispose);
        var stream = client.GetStream();
        input = new WireInput(stream);
        txWriter = new BinaryWriter(txBuffer, Encoding.UTF8, leaveOpen: true);
        Configure(txWriter, stores);
        stream.Write(txBuffer.GetBuffer(), 0, (int)txBuffer.Position);
        input.BeginFixed(12 + sizeof(uint) * boards.Length);
        selector = input.ReadInt32();
        if (selector is < 1 or > 65535) throw new InvalidDataException("Invalid board selector port.");
        if (input.ReadUInt32() != BoardProfile.WireVersion)
            throw new InvalidDataException($"Incompatible MCU board bridge. Expected wire v{BoardProfile.WireVersion}.");
        if (input.ReadUInt32() != 1000) throw new InvalidDataException("Expected a 1 ms quantum.");
        foreach (var board in boards)
            if (input.ReadUInt32() != board.Mips) throw new InvalidDataException("Unexpected CPU budget.");
    }

    // Each emulator has a private TEMP. Check both the previous host PID and
    // the child PID, which can outlive its host while it flushes Flash.
    internal static void CleanAbandonedSessions(string root, Action<string>? log = null)
    {
        var parent = new DirectoryInfo(root);
        if (!parent.Exists || parent.Attributes.HasFlag(FileAttributes.ReparsePoint)) return;
        foreach (var dir in parent.EnumerateDirectories("*-*"))
        {
            try
            {
                var name = dir.Name.Split('-', 2);
                if (name.Length != 2 || !Guid.TryParseExact(name[1], "N", out _) ||
                    !Exited(name[0]) || dir.Attributes.HasFlag(FileAttributes.ReparsePoint) ||
                    !File.Exists(Path.Combine(dir.FullName, "child.pid"))) continue;
                var child = File.ReadAllText(Path.Combine(dir.FullName, "child.pid"));
                if (!Exited(child)) continue;
                var translator = BoardProfile.RenodeTranslatorPrefix + child;
                if (dir.EnumerateDirectories().Any(d => d.Attributes.HasFlag(FileAttributes.ReparsePoint) ||
                    d.Name != "profile" && d.Name != translator &&
                    (!d.Name.StartsWith("renode-", StringComparison.Ordinal) || !Exited(d.Name.Split('-')[1])))) continue;
                dir.Delete(recursive: true);
            }
            catch (Exception e) when (e is IOException or UnauthorizedAccessException)
            {
                log?.Invoke(e.Message);
            }
        }

        static bool Exited(string id)
        {
            if (!int.TryParse(id, out int pid) || pid <= 0) return false;
            try
            {
                using var owner = Process.GetProcessById(pid);
                return owner.HasExited;
            }
            catch (ArgumentException) { return true; }
            catch (System.ComponentModel.Win32Exception) { return false; }
        }
    }

    private async Task DrainOutputAsync(CancellationToken cancellationToken = default, bool waitForExit = false)
    {
        // One shared deadline for EOF on both pipes and the process exit notification.
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(1));
        try
        {
            if (waitForExit) await process.WaitForExitAsync(deadline.Token).ConfigureAwait(false);
            await output.WaitAsync(deadline.Token).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            cancellationToken.ThrowIfCancellationRequested();
            log?.Invoke($"{logPrefix}output: timed out");
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException)
        { log?.Invoke($"{logPrefix}output: {e.Message}"); }
    }

    private void Record(string line, bool stderr)
    {
        if (string.IsNullOrWhiteSpace(line)) return;
        lock (tail)
        {
            // Long managed stack traces otherwise evict the exception that explains the failure.
            if (stderr && stderrHead.Count < 4) stderrHead.Add(line);
            else
            {
                if (tail.Count == 10) tail.Dequeue();
                tail.Enqueue(line);
            }
        }
        log?.Invoke(logPrefix + line);
    }

    public void ResetBoard(string boardId, BoardAction action = BoardAction.Restart)
    {
        if (!Enum.IsDefined(action)) throw new ArgumentOutOfRangeException(nameof(action));
        ObjectDisposedException.ThrowIf(disposed, this);
        int index = Array.FindIndex(boards, b => b.BoardId == boardId);
        if (index < 0) throw new ArgumentException("Unknown board.", nameof(boardId));
        int result = SelectTarget((byte)((int)action | index));
        if (result != 1) throw new InvalidOperationException("The board did not acknowledge reset.");
        boardEpochUs[index] = tick * 1000L;
    }

    public double SampleMemoryMb()
    {
        if (disposed || !started) return -1;
        try
        {
            if (process.HasExited) return -1;
            if (OperatingSystem.IsLinux())
            {
                var statusPath = $"/proc/{process.Id}/status";
                if (File.Exists(statusPath) && McuTelemetryTracker.ParseLinuxVmRssMb(File.ReadAllText(statusPath)) is { } rssMb)
                    return rssMb;
            }
            return ChildProcessGuard.ReadWorkingSetBytes(process) / (1024.0 * 1024.0);
        }
        catch (Exception e) when (e is InvalidOperationException or IOException or System.ComponentModel.Win32Exception)
        {
            return -1;
        }
    }

    public void SetDebugBoard(string? boardId)
    {
        ObjectDisposedException.ThrowIf(disposed, this);
        int index = string.IsNullOrEmpty(boardId) ? 255 : Array.FindIndex(boards, b => b.BoardId == boardId);
        if (index < 0) throw new ArgumentException("Unknown debug board.", nameof(boardId));
        ClearDiscovery();
        DebugPort = SelectTarget((byte)index);
    }

    // The engine starts its own bridge via SIMMASTER_MEM_PORT. External tools
    // may discover the board only once both GDB and Tcl have bound successfully.
    internal void PublishDebugPort()
    {
        ObjectDisposedException.ThrowIf(disposed, this);
        if (DebugPort == 0) throw new InvalidOperationException("SWD is disconnected.");
        FlashImage.ReplaceFile(discovery, Encoding.ASCII.GetBytes(DebugPort.ToString()));
    }

    private int SelectTarget(byte command)
    {
        using var control = new TcpClient { ReceiveTimeout = 5000 };
        control.Connect(IPAddress.Loopback, selector);
        var stream = control.GetStream();
        stream.WriteByte(command);
        using var reader = new BinaryReader(stream);
        int result = reader.ReadInt32();
        if (result < 0) throw new InvalidOperationException(reader.ReadString());
        return result;
    }

    private void ClearDiscovery()
    {
        if (DebugPort != 0 && File.Exists(discovery) && File.ReadAllText(discovery) == DebugPort.ToString())
            File.Delete(discovery);
    }

    private void KillProcessTree()
    {
        try
        {
            if (!process.HasExited) process.Kill(entireProcessTree: true);
        }
        catch (Exception e) when (e is InvalidOperationException or System.ComponentModel.Win32Exception or AggregateException)
        {
            log?.Invoke(e.Message);
        }
    }

    public void Dispose()
    {
        if (disposed) return;
        disposed = true;
        foreach (var channel in cdc) channel.Close();
        try
        {
            killRegistration.Dispose();
            client?.Dispose();
            if (started && !process.WaitForExit(500))
            {
                KillProcessTree();
                process.WaitForExit(3000);
            }
            // The final profile record can still be in the pipe after the
            // child exits. Drain it before the caller closes its log.
            DrainOutputAsync().GetAwaiter().GetResult();
            ClearDiscovery();
            if (Directory.Exists(work)) Directory.Delete(work, recursive: true);
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException or InvalidOperationException)
        { log?.Invoke(e.Message); }
        finally
        {
            process.Dispose();
            foreach (var lease in leases) lease.Dispose();
        }
    }
}
