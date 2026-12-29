using System.Diagnostics;

namespace SimMaster.Mcu;

/// <summary>One robot, one electrical clock. The plant advances exactly once per millisecond.</summary>
public interface IMcuEmulatorSession : IDisposable
{
    IReadOnlyList<int> ProcessIds { get; }
    IReadOnlyList<CdcChannel> Cdc { get; }
    long CdcEpochNs { get; set; }
    int DebugPort { get; }
    double SampleMemoryMb();
    void SetDebugBoard(string? boardId);
    void PublishDebugPort();
    void ResetBoard(string boardId, BoardAction action = BoardAction.Restart);
    McuTick Step(IReadOnlyList<BoardImu> imu, IReadOnlyList<SerialPacket> serial, IReadOnlyList<BusFrame> can,
        Action<long, IReadOnlyList<BusFrame>>? advance = null);
}

public abstract class McuEmulatorSession : IMcuEmulatorSession
{
    private readonly object gate = new();
    private readonly Dictionary<string, WireProcess> boardOwners = new(StringComparer.Ordinal);
    private WireProcess? debug;
    private bool disposed;
    private protected readonly WireProcess[] Peers;
    public IReadOnlyList<int> ProcessIds { get; private set; } = [];
    public IReadOnlyList<CdcChannel> Cdc { get; }
    public int DebugPort => debug?.DebugPort ?? 0;
    public long CdcEpochNs
    {
        get => Peers[0].CdcEpochNs;
        set { foreach (var peer in Peers) peer.CdcEpochNs = value; }
    }

    private protected McuEmulatorSession(WireProcess[] peers)
    {
        Peers = peers;
        foreach (var peer in peers)
            foreach (var board in peer.Boards)
                boardOwners.Add(board.BoardId, peer);
        Cdc = peers.SelectMany(peer => peer.Cdc).ToArray();
    }

    public static async Task<IMcuEmulatorSession> StartAsync(string backend, string runtimeDir, string configDir,
        string profileId, IReadOnlyList<McuBoard> boards, IReadOnlyList<string[]> canLinks,
        Action<string>? log = null, CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        if (boards.Count is 0 or > 32 || boards.Select(b => b.BoardId).Distinct(StringComparer.OrdinalIgnoreCase).Count() != boards.Count)
            throw new ArgumentException("Expected 1–32 unique board IDs.", nameof(boards));
        if (boards.Any(b => b.Mips < 1)) throw new ArgumentOutOfRangeException(nameof(boards), "Invalid CPU budget.");
        McuEmulatorSession session = backend switch
        {
            "renode" => new RenodeSession(configDir, boards, canLinks, log),
            "qemu" => new QemuSession(configDir, boards, canLinks, log),
            _ => throw new ArgumentException("Unknown MCU backend: " + backend, nameof(backend))
        };
        try
        {
            var runtime = Path.GetFullPath(runtimeDir);
            await Task.WhenAll(session.Peers.Select(peer => peer.StartAsync(runtime, configDir, profileId,
                session.ConfigureProcess, cancellationToken))).ConfigureAwait(false);
            session.ProcessIds = session.Peers.Select(peer => peer.ProcessId).ToArray();
            return session;
        }
        catch
        {
            session.Dispose();
            throw;
        }
    }

    private protected abstract void ConfigureProcess(ProcessStartInfo info, string runtime, int port,
        McuBoard[] boards);

    public McuTick Step(IReadOnlyList<BoardImu> imu, IReadOnlyList<SerialPacket> serial, IReadOnlyList<BusFrame> can,
        Action<long, IReadOnlyList<BusFrame>>? advance = null)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            return StepCore(imu, serial, can, advance);
        }
    }

    // Renode handles all board clocks in one process. A single QEMU board follows the same path.
    private protected virtual McuTick StepCore(IReadOnlyList<BoardImu> imu, IReadOnlyList<SerialPacket> serial,
        IReadOnlyList<BusFrame> can, Action<long, IReadOnlyList<BusFrame>>? advance)
    {
        var peer = Peers[0];
        peer.Send(imu, serial, can);
        var arrivals = peer.ReceiveCan();
        long endUs = peer.EndUs;
        advance?.Invoke(endUs, arrivals);
        var status = new BoardStatus[peer.Boards.Count];
        var received = peer.ReceiveState(status);
        return new McuTick(endUs, arrivals, received, status);
    }

    public double SampleMemoryMb()
    {
        lock (gate)
        {
            double total = 0;
            foreach (var peer in Peers)
            {
                double rss = peer.SampleMemoryMb();
                if (rss < 0) return -1;
                total += rss;
            }
            return total;
        }
    }

    private WireProcess Owner(string id) => boardOwners.TryGetValue(id, out var peer)
        ? peer : throw new ArgumentException("Unknown board: " + id, nameof(id));

    public void ResetBoard(string boardId, BoardAction action = BoardAction.Restart)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            Owner(boardId).ResetBoard(boardId, action);
        }
    }

    public void SetDebugBoard(string? boardId)
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            var next = string.IsNullOrEmpty(boardId) ? null : Owner(boardId);
            if (debug != null && debug != next) debug.SetDebugBoard(null);
            debug = null;
            next?.SetDebugBoard(boardId);
            debug = next;
        }
    }

    public void PublishDebugPort()
    {
        lock (gate)
        {
            ObjectDisposedException.ThrowIf(disposed, this);
            if (debug is null) throw new InvalidOperationException("SWD is disconnected.");
            debug.PublishDebugPort();
        }
    }

    public void Dispose()
    {
        lock (gate)
        {
            if (disposed) return;
            disposed = true;
            debug = null;
            foreach (var peer in Peers) peer.Dispose();
        }
    }
}
