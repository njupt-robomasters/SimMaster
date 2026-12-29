using SimMaster.Core.Platform;
using System.Diagnostics;

namespace SimMaster.Mcu;

/// <summary>One independent TCG process per MCU, joined at the 1 ms wire boundary.</summary>
public sealed class QemuSession : McuEmulatorSession
{
    private readonly Dictionary<string, byte[]> manifests;
    private readonly QemuBusRouter? router;
    private readonly List<BusFrame> submitted = [];
    private readonly List<BusFrame> pending = [];
    private readonly List<SerialPacket> received = [];

    internal QemuSession(string configDir, IReadOnlyList<McuBoard> boards,
        IReadOnlyList<string[]> canLinks, Action<string>? log)
        : this(configDir, boards.Select(QemuBoardConfiguration.Create).ToArray(), canLinks, log) { }

    private QemuSession(string configDir, QemuBoardConfiguration[] configs,
        IReadOnlyList<string[]> canLinks, Action<string>? log)
        : base(configs.Select(c => new WireProcess("qemu", configDir, [c.Board], [], log)).ToArray())
    {
        manifests = configs.ToDictionary(c => c.Board.BoardId, c => c.Manifest);
        if (configs.Length > 1 || canLinks.Count != 0)
            router = new QemuBusRouter(configs.Select(c => c.Board).ToArray(), canLinks);
    }

    private protected override void ConfigureProcess(ProcessStartInfo info, string runtime, int port,
        McuBoard[] boards)
    {
        var board = boards[0];
        string manifest = Path.Combine(info.WorkingDirectory, board.Profile.Platform + ".board.json");
        File.WriteAllBytes(manifest, manifests[board.BoardId]);
        info.Environment["SIMMASTER_BOARD"] = manifest;
        info.FileName = Path.Combine(runtime, PlatformServices.Executable("qemu-system-arm"));
        string machine = $"simmaster-stm32,port={port},mips={board.Mips}";
        // Only linked ports opt in to the pre-arbitration batch. An emulator
        // without this machine property rejects the launch before connecting.
        if (router?.LinkedMask(board.BoardId) is > 0 and var mask) machine += $",can-sync={mask}";
        foreach (string argument in new[] { "-M", machine,
            "-nographic", "-monitor", "none", "-serial", "none", "-nodefaults",
            "-icount", "shift=3,sleep=off" })
            info.ArgumentList.Add(argument);
    }

    private protected override McuTick StepCore(IReadOnlyList<BoardImu> imu,
        IReadOnlyList<SerialPacket> serial, IReadOnlyList<BusFrame> can, Action<long, IReadOnlyList<BusFrame>>? advance)
    {
        if (router == null) return base.StepCore(imu, serial, can, advance);
        router.Prepare(serial, can);
        // Dispatch all quanta before reading ANY reply. Both CPUs run in parallel
        // while the host consumes their already-arbitrated first packets.
        for (int i = 0; i < Peers.Length; i++)
        {
            var channel = router.Channels[i];
            Peers[i].Send(imu, channel.Serial, channel.Can, channel.Forwarded);
        }

        pending.Clear();
        foreach (var peer in Peers) peer.ReceiveCan(pending);
        pending.Sort(static (a, b) =>
        {
            var byTime = a.Frame.TimestampUs.CompareTo(b.Frame.TimestampUs);
            if (byTime != 0) return byTime;
            var byId = a.Frame.Id.CompareTo(b.Frame.Id);
            return byId != 0 ? byId : string.CompareOrdinal(a.BoardId, b.BoardId);
        });
        submitted.Clear();
        long endUs = Peers[0].EndUs;
        var arrivals = pending.ToArray();
        advance?.Invoke(endUs, arrivals);

        var status = new BoardStatus[Peers.Length];
        received.Clear();
        for (int i = 0; i < Peers.Length; i++)
        {
            var peer = Peers[i];
            if (peer.EndUs != endUs) throw new InvalidDataException("MCU clocks diverged.");
            received.AddRange(peer.ReceiveState(status.AsSpan(i, 1)));
            if (router.Channels[i].LinkedMask != 0) peer.ReceiveCan(submitted);
        }
        router.Forward(submitted);
        return new McuTick(endUs, arrivals, received.ToArray(), status);
    }
}
