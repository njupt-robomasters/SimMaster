using System.Diagnostics;
using SimMaster.Mcu;

// A single-board measurement deliberately leaves the other MCU disconnected.
// These diagnostics are excluded from closed-loop comparisons.
internal sealed class TimedSession(IMcuEmulatorSession session, string? boardOnly) : IMcuEmulatorSession
{
    public IReadOnlyList<int> ProcessIds => session.ProcessIds;
    public IReadOnlyList<CdcChannel> Cdc => session.Cdc;
    public long CdcEpochNs { get => session.CdcEpochNs; set => session.CdcEpochNs = value; }
    public int DebugPort => session.DebugPort;
    public double SampleMemoryMb() => session.SampleMemoryMb();
    public void SetDebugBoard(string? id) => session.SetDebugBoard(id);
    public void PublishDebugPort() => session.PublishDebugPort();
    public void ResetBoard(string id, BoardAction action) => session.ResetBoard(id, action);
    public void Dispose() => session.Dispose();

    public long? FirstCanAt { get; private set; }
    public long? FirstCanUs { get; private set; }
    public BusFrame? FirstCan { get; private set; }
    public double WaitMs { get; private set; }
    public double PhysicsMs { get; private set; }
    public double ReplyMs { get; private set; }
    public long CanOverflows { get; private set; }
    private long before, afterPhysics;
    private Action<long, IReadOnlyList<BusFrame>>? stepPhysics, timedPhysics;
    public double[] CpuMs() => ProcessIds.Select(pid =>
    {
        using var process = Process.GetProcessById(pid);
        return process.TotalProcessorTime.TotalMilliseconds;
    }).ToArray();

    public McuTick Step(IReadOnlyList<BoardImu> imu, IReadOnlyList<SerialPacket> serial, IReadOnlyList<BusFrame> can,
        Action<long, IReadOnlyList<BusFrame>>? advance = null)
    {
        if (boardOnly is not null)
        {
            serial = serial.Where(p => p.BoardId == boardOnly).ToArray();
            can = can.Where(p => p.BoardId == boardOnly).ToArray();
        }
        before = afterPhysics = Stopwatch.GetTimestamp();
        stepPhysics = advance;
        var result = session.Step(imu, serial, can, timedPhysics ??= MeasurePhysics);
        ReplyMs += Stopwatch.GetElapsedTime(afterPhysics).TotalMilliseconds;
        // Both bridges reset the overrun counter after EACH reply.
        for (int i = 0; i < result.Boards.Count; i++) CanOverflows += result.Boards[i].CanOverflows;
        return result;
    }

    private void MeasurePhysics(long time, IReadOnlyList<BusFrame> received)
    {
        long arrived = Stopwatch.GetTimestamp();
        if (FirstCanAt == null && received.Count > 0)
        {
            FirstCanAt = arrived;
            FirstCanUs = time;
            FirstCan = received[0];
        }
        stepPhysics?.Invoke(time, received);
        afterPhysics = Stopwatch.GetTimestamp();
        WaitMs += Stopwatch.GetElapsedTime(before, arrived).TotalMilliseconds;
        PhysicsMs += Stopwatch.GetElapsedTime(arrived, afterPhysics).TotalMilliseconds;
    }
}
