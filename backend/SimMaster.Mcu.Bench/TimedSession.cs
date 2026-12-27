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
    public double CpuMs() => ProcessIds.Sum(pid =>
    {
        using var process = Process.GetProcessById(pid);
        return process.TotalProcessorTime.TotalMilliseconds;
    });

    public McuTick Step(IReadOnlyList<BoardImu> imu, IReadOnlyList<SerialPacket> serial, IReadOnlyList<BusFrame> can,
        Action<long, IReadOnlyList<BusFrame>>? advance = null)
    {
        if (boardOnly is not null)
        {
            serial = serial.Where(p => p.BoardId == boardOnly).ToArray();
            can = can.Where(p => p.BoardId == boardOnly).ToArray();
        }
        long before = Stopwatch.GetTimestamp(), afterPhysics = before;
        var result = session.Step(imu, serial, can, (time, received) =>
        {
            long arrived = Stopwatch.GetTimestamp();
            if (FirstCanAt == null && received.Count > 0)
            {
                FirstCanAt = arrived;
                FirstCanUs = time;
                FirstCan = received[0];
            }
            advance?.Invoke(time, received);
            afterPhysics = Stopwatch.GetTimestamp();
            WaitMs += Stopwatch.GetElapsedTime(before, arrived).TotalMilliseconds;
            PhysicsMs += Stopwatch.GetElapsedTime(arrived, afterPhysics).TotalMilliseconds;
        });
        ReplyMs += Stopwatch.GetElapsedTime(afterPhysics).TotalMilliseconds;
        return result;
    }
}
