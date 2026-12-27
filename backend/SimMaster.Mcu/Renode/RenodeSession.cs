using SimMaster.Core.Platform;
using System.Diagnostics;
using System.Text;

namespace SimMaster.Mcu;

/// <summary>Renode owns a separate local clock per board and arbitrates shared CAN links internally.</summary>
public sealed class RenodeSession : McuEmulatorSession
{
    internal RenodeSession(string configDir, IReadOnlyList<RenodeBoard> boards, IReadOnlyList<string[]> canLinks,
        Action<string>? log) : base([new WireProcess("renode", configDir, boards.ToArray(), canLinks, log)]) { }

    public static async Task<RenodeSession> StartAsync(string runtimeDir, string configDir, string profileId,
        IReadOnlyList<RenodeBoard> boards, IReadOnlyList<string[]> canLinks, Action<string>? log = null,
        CancellationToken cancellationToken = default) =>
        (RenodeSession)await McuEmulatorSession.StartAsync("renode", runtimeDir, configDir, profileId,
            boards, canLinks, log, cancellationToken).ConfigureAwait(false);

    private protected override void ConfigureProcess(ProcessStartInfo info, string runtime, int port,
        RenodeBoard[] boards, BoardStorage[] stores)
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
        info.Environment["DOTNET_GCHeapCount"] = Math.Min(boards.Length, 4).ToString();
    }
}
