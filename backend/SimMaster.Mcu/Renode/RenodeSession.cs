using SimMaster.Core.Platform;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Text;
using SimMaster.Core;

namespace SimMaster.Mcu;

/// <summary>One emulator owns the local clocks and physical bus links of one robot.</summary>
public sealed partial class RenodeSession : IDisposable
{
    private readonly List<FileStream> leases = [];
    private readonly RenodeBoard[] boards;
    private readonly long[] boardEpochUs;
    private readonly string work;
    private readonly string discovery;
    private readonly Process process = new();
    private readonly Queue<string> tail = new();
    private readonly Action<string>? log;
    private readonly object gate = new();
    private TcpClient? client;
    private BinaryReader input = null!;
    private int selector;
    private bool started;
    private CancellationToken lifetime;
    private CancellationTokenRegistration killRegistration;
    private bool disposed;
    public int DebugPort { get; private set; }
    public int ProcessId => process.Id;

    private RenodeSession(string configDir, RenodeBoard[] machines, Action<string>? logger)
    {
        boards = machines;
        boardEpochUs = new long[machines.Length];
        log = logger;
        var data = Path.GetFullPath(Path.Combine(configDir, "user_data"));
        discovery = Path.Combine(data, "swd");
        work = Path.Combine(data, "renode", $"{Environment.ProcessId}-{Guid.NewGuid():N}");
    }

    public static async Task<RenodeSession> StartAsync(string runtimeDir, string configDir, string profileId,
        IReadOnlyList<RenodeBoard> boards, IReadOnlyList<string[]> canLinks, Action<string>? log = null,
        CancellationToken cancellationToken = default)
    {
        if (boards.Count is 0 or > 32 || boards.Select(b => b.BoardId).Distinct().Count() != boards.Count)
            throw new ArgumentException("Expected 1–32 unique board IDs.", nameof(boards));
        var session = new RenodeSession(configDir, boards.ToArray(), log);
        try
        {
            cancellationToken.ThrowIfCancellationRequested();
            session.MapWires(canLinks);
            var stores = boards.Select(b => new BoardStorage(configDir, profileId, b)).ToArray();
            foreach (var store in stores)
            {
                session.leases.Add(store.Acquire());
                if (!File.Exists(store.FirmwarePath)) throw new FileNotFoundException("Missing board ELF.", store.FirmwarePath);
            }
            await session.LaunchAsync(Path.GetFullPath(runtimeDir), stores, cancellationToken).ConfigureAwait(false);
            return session;
        }
        catch (Exception e)
        {
            session.Dispose();
            cancellationToken.ThrowIfCancellationRequested();
            lock (session.tail)
                throw new InvalidOperationException($"Renode: {e.Message}\n{string.Join('\n', session.tail)}", e);
        }
    }

    private async Task LaunchAsync(string runtime, BoardStorage[] stores, CancellationToken cancellationToken)
    {
        using var listener = new TcpListener(IPAddress.Loopback, 0);
        listener.Start();
        CleanAbandonedSessions(Path.GetDirectoryName(work)!, log);
        Directory.CreateDirectory(work);
        var script = new StringBuilder("logLevel 3\nemulation SetSeed 1\n");
        foreach (var board in boards)
        {
            if (board.Mips < 1) throw new ArgumentOutOfRangeException(nameof(board.Mips));
            string platform = board.Profile.Platform;
            string description = platform + ".repl";
            if (!File.Exists(Path.Combine(work, description)))
                File.Copy(Path.Combine(runtime, description), Path.Combine(work, description));
            script.AppendLine($"emulation CreateBoard \"{board.BoardId}\" {(boards.Length > 1 ? "true" : "false")}");
            script.AppendLine($"mach set \"{board.BoardId}\"");
            script.AppendLine($"machine LoadPlatformDescription @{platform}.repl");
            script.AppendLine($"cpu PerformanceInMips {board.Mips}");
        }
        script.AppendLine("emulation SetGlobalQuantum \"0.001\"");
        script.AppendLine("emulation SetGlobalSerialExecution false");
        script.AppendLine("emulation SetGlobalAdvanceImmediately true");
        script.AppendLine($"emulation RunBoards {((IPEndPoint)listener.LocalEndpoint).Port}");
        script.AppendLine("quit");
        string runner = Path.Combine(work, "boot.resc");
        File.WriteAllText(runner, script.ToString());
        process.StartInfo = new ProcessStartInfo
        {
            FileName = Path.Combine(runtime, PlatformServices.Executable("renode")),
            WorkingDirectory = work,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            // Renode resolves a relative configuration against its executable directory.
            ArgumentList = { "--disable-gui", "--plain", "--port", "-1", "--config", Path.Combine(work, "renode.ini"), "-e", "include @boot.resc" },
            StandardOutputEncoding = Encoding.UTF8,
            StandardErrorEncoding = Encoding.UTF8
        };
        // Isolate Renode's PID-based temp cleanup from other sessions and system processes.
        foreach (string variable in new[] { "TMPDIR", "TEMP", "TMP" }) process.StartInfo.Environment[variable] = work;
        process.StartInfo.Environment["DOTNET_GCHeapCount"] = Math.Min(boards.Length, 4).ToString();
        process.OutputDataReceived += Record;
        process.ErrorDataReceived += Record;
        using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
        deadline.CancelAfter(TimeSpan.FromSeconds(45));
        process.EnableRaisingEvents = true;
        process.Exited += (_, _) => { try { deadline.Cancel(); } catch (ObjectDisposedException) { } };
        cancellationToken.ThrowIfCancellationRequested();
        ChildProcessGuard.Start(process);
        started = true;
        lifetime = cancellationToken;
        killRegistration = cancellationToken.Register(KillProcessTree);
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();
        ChildProcessGuard.PrioritizeRealtimeWorker(process, log);
        client = await listener.AcceptTcpClientAsync(deadline.Token).ConfigureAwait(false);
        client.ReceiveTimeout = client.SendTimeout = 10000;
        client.NoDelay = true;
        using var cancellation = deadline.Token.Register(client.Dispose);
        var stream = client.GetStream();
        input = new BinaryReader(new BufferedStream(stream, 8192));
        using var setup = new BinaryWriter(stream, Encoding.UTF8, leaveOpen: true);
        Configure(setup, stores);
        selector = input.ReadInt32();
        if (input.ReadUInt32() != BoardProfile.WireVersion)
            throw new InvalidDataException($"Incompatible Renode board bridge. Expected wire v{BoardProfile.WireVersion}.");
        if (input.ReadUInt32() != 1000) throw new InvalidDataException("Expected a 1 ms quantum.");
        foreach (var board in boards)
            if (input.ReadUInt32() != board.Mips) throw new InvalidDataException("Unexpected CPU budget.");
    }

    // Each emulator has a private TEMP. Check both the previous host PID and
    // the Renode child PID, which can outlive its host while it flushes Flash.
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
                    !File.Exists(Path.Combine(dir.FullName, "boot.resc"))) continue;
                var children = dir.GetDirectories();
                if (children.Any(d => !d.Name.StartsWith("renode-", StringComparison.Ordinal) ||
                    d.Attributes.HasFlag(FileAttributes.ReparsePoint) || !Exited(d.Name.Split('-')[1]))) continue;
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

    private void Record(object sender, DataReceivedEventArgs e)
    {
        if (string.IsNullOrWhiteSpace(e.Data)) return;
        lock (tail)
        {
            if (tail.Count == 10) tail.Dequeue();
            tail.Enqueue(e.Data);
        }
        log?.Invoke(e.Data);
    }

    public void ResetBoard(string boardId, BoardAction action = BoardAction.Restart)
    {
        if (!Enum.IsDefined(action)) throw new ArgumentOutOfRangeException(nameof(action));
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            int index = Array.FindIndex(boards, b => b.BoardId == boardId);
            if (index < 0) throw new ArgumentException("Unknown board.", nameof(boardId));
            int result = SelectTarget((byte)((int)action | index));
            if (result != 1) throw new InvalidOperationException("The board did not acknowledge reset.");
            boardEpochUs[index] = tick * 1000L;
        }
    }

    public double SampleMemoryMb()
    {
        lock (gate)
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
                process.Refresh();
                return process.WorkingSet64 / (1024.0 * 1024.0);
            }
            catch (Exception e) when (e is InvalidOperationException or IOException or System.ComponentModel.Win32Exception)
            {
                return -1;
            }
        }
    }

    public void SetDebugBoard(string? boardId)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            int index = string.IsNullOrEmpty(boardId) ? 255 : Array.FindIndex(boards, b => b.BoardId == boardId);
            if (index < 0) throw new ArgumentException("Unknown debug board.", nameof(boardId));
            ClearDiscovery();
            DebugPort = SelectTarget((byte)index);
        }
    }

    // The engine starts its own bridge via SIMMASTER_MEM_PORT. External tools
    // may discover the board only once both GDB and Tcl have bound successfully.
    internal void PublishDebugPort()
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (DebugPort == 0) throw new InvalidOperationException("SWD is disconnected.");
            FlashImage.ReplaceFile(discovery, Encoding.ASCII.GetBytes(DebugPort.ToString()));
        }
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
        lock (gate)
        {
            if (disposed) return;
            disposed = true;
            foreach (var channel in cdc) channel.Close();
            try
            {
                killRegistration.Dispose();
                if (started && lifetime.IsCancellationRequested) KillProcessTree();
                client?.Dispose();
                if (started && !process.WaitForExit(500))
                {
                    KillProcessTree();
                    process.WaitForExit(3000);
                }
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
}
