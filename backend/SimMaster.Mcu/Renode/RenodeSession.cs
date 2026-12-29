using SimMaster.Core.Platform;
using System.Diagnostics;
using System.Text;

namespace SimMaster.Mcu;

/// <summary>Renode owns a separate local clock per board and arbitrates shared CAN links internally.</summary>
public sealed class RenodeSession : McuEmulatorSession
{
    internal RenodeSession(string configDir, IReadOnlyList<McuBoard> boards, IReadOnlyList<string[]> canLinks,
        Action<string>? log) : base([new WireProcess("renode", configDir, boards.ToArray(), canLinks, log)]) { }

    private protected override void ConfigureProcess(ProcessStartInfo info, string runtime, int port,
        McuBoard[] boards)
    {
        var work = info.WorkingDirectory;
        var script = new StringBuilder("logLevel 3\nemulation SetSeed 1\n");
        foreach (var board in boards)
        {
            string description = board.Profile.Platform + ".repl";
            if (!File.Exists(Path.Combine(work, description)))
                File.Copy(Path.Combine(runtime, description), Path.Combine(work, description));
            script.AppendLine($"emulation CreateBoard \"{board.BoardId}\" {(boards.Length > 1 ? "true" : "false")}");
            script.AppendLine($"mach set \"{board.BoardId}\"");
            script.AppendLine($"machine LoadPlatformDescription @{description}");
            script.AppendLine($"cpu PerformanceInMips {board.Mips}");
        }
        script.AppendLine("emulation SetGlobalQuantum \"0.001\"");
        script.AppendLine("emulation SetGlobalSerialExecution false");
        script.AppendLine("emulation SetGlobalAdvanceImmediately true");
        script.AppendLine($"emulation RunBoards {port}");
        script.AppendLine("quit");
        File.WriteAllText(Path.Combine(work, "boot.resc"), script.ToString());
        info.FileName = Path.Combine(runtime, PlatformServices.Executable("renode"));
        // A relative Renode configuration would resolve against its bundled executable.
        foreach (var arg in new[] { "--disable-gui", "--plain", "--port", "-1", "--config",
            Path.Combine(work, "renode.ini"), "-e", "include @boot.resc" })
            info.ArgumentList.Add(arg);
        // Start counting calls while the portable runtime loads the board.
        // Promote recurrent MMIO paths early without optimizing one-off
        // startup helpers. Scope both CoreCLR hints to the Renode process.
        info.Environment["DOTNET_TC_CallCountingDelayMs"] = "0";
        info.Environment["DOTNET_TC_CallCountThreshold"] = "100";
        // Even a parallel board must rendezvous at each 1 ms boundary.
        // Workstation GC avoids multi-heap barriers. A 32 MiB minimum
        // gen0 budget (hex) amortizes the portable runtime's MMIO garbage.
        info.Environment["DOTNET_gcServer"] = "0";
        info.Environment["DOTNET_GCgen0size"] = "2000000";
    }
}
