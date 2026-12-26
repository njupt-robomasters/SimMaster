using SimMaster.Core.Platform;
using L = SimMaster.Core.LocalizationService;
using System.Diagnostics;
using System.Text;

namespace SimMaster.Core;

public sealed record WslDistroInfo(string Name, string State, string Version, bool IsDefault)
{
    public bool IsRunning => IsRunningState(State);
    public string LocalizedState => L.Get(IsRunning ? "globalTopChrome.Running" : "settings.Stopped");

    public string DisplayLabel => IsDefault
        ? L.Format("environmentProbe.DefaultWsl", Name, Version, LocalizedState)
        : $"{Name} (WSL{Version} · {LocalizedState})";

    public static bool IsRunningState(string? state)
    {
        if (string.IsNullOrWhiteSpace(state)) return false;
        var s = state.Trim();
        return s.Equals("Running", StringComparison.OrdinalIgnoreCase)
            || s.Equals("正在运行", StringComparison.Ordinal)
            || s.Equals("运行中", StringComparison.Ordinal);
    }
}

public sealed record EnvironmentProbeSnapshot(
    bool RenodeAvailable,
    string RenodeDetail,
    bool WslAvailable,
    string WslSummary,
    IReadOnlyList<WslDistroInfo> WslDistros,
    DateTimeOffset ProbedAtUtc);

public static class EnvironmentProbe
{
    public static EnvironmentProbeSnapshot Empty => new(
        RenodeAvailable: false,
        RenodeDetail: L.Get("environmentProbe.Detecting"),
        WslAvailable: false,
        WslSummary: L.Get("environmentProbe.Detecting"),
        WslDistros: Array.Empty<WslDistroInfo>(),
        ProbedAtUtc: DateTimeOffset.MinValue);

    public static async Task<EnvironmentProbeSnapshot> ProbeAllAsync(
        string? repoRoot = null,
        CancellationToken ct = default)
    {
        var renodeTask = Task.Run(() => ProbeRenode(repoRoot), ct);
        var wslTask = ProbeWslAsync(ct);

        await Task.WhenAll(renodeTask, wslTask);

        var (renodeOk, renodeDetail) = await renodeTask;
        var (wslOk, wslSummary, distros) = await wslTask;

        return new EnvironmentProbeSnapshot(
            RenodeAvailable: renodeOk,
            RenodeDetail: renodeDetail,
            WslAvailable: wslOk,
            WslSummary: wslSummary,
            WslDistros: distros,
            ProbedAtUtc: DateTimeOffset.UtcNow);
    }

    private static (bool Available, string Detail) ProbeRenode(string? repoRoot)
    {
        string name = PlatformServices.Executable("renode");
        string published = UserDataPaths.ResolvePublishRoot(AppContext.BaseDirectory);
        var candidates = new List<string> { Path.Combine(published, "runtime", "renode", name) };
        if (!string.IsNullOrWhiteSpace(repoRoot))
        {
            string platform = PlatformServices.Name;
            candidates.Add(Path.Combine(repoRoot, "build", platform, "out", "runtime", "renode", name));
            candidates.Add(Path.Combine(repoRoot, "tools", platform, "renode", name));
            candidates.Add(Path.Combine(repoRoot, "tools", "renode", "bin", name));
            candidates.Add(Path.Combine(repoRoot, "tools", "renode", name));
        }

        foreach (var path in candidates)
        {
            if (File.Exists(path))
            {
                return (true, L.Format("environmentProbe.Portable", Path.GetFileName(path)));
            }
        }

        return (false, L.Get("environmentProbe.ToolsRenodeMissing"));
    }

    private static async Task<(bool Available, string Summary, IReadOnlyList<WslDistroInfo> Distros)> ProbeWslAsync(
        CancellationToken ct)
    {
        if (!PlatformServices.Current.SupportsWsl)
        {
            return (true, L.Get("environmentProbe.NativeLinuxUnix"), Array.Empty<WslDistroInfo>());
        }

        var raw = await WslHost.EnumerateAsync(ct);
        if (raw == null)
        {
            return (false, L.Get("environmentProbe.WslUnavailable"), Array.Empty<WslDistroInfo>());
        }

        var distros = FilterUserWslDistros(raw);
        var summary = distros.Count == 0
            ? L.Get("environmentProbe.WslInstalledWithoutDistributions")
            : L.Format("environmentProbe.DistributionsFound", distros.Count);
        return (distros.Count > 0, summary, distros);
    }

    public static IReadOnlyList<WslDistroInfo> FilterUserWslDistros(IEnumerable<WslDistroInfo> distros) =>
        distros.Where(d => !SensorRoute.IsHelperDistro(d.Name)).ToArray();

    public static IReadOnlyList<WslDistroInfo> ParseWslOutput(string rawOutput)
    {
        var cleaned = rawOutput.Replace("\0", string.Empty).TrimStart('\uFEFF');
        var lines = cleaned.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries);
        var list = new List<WslDistroInfo>();

        foreach (var rawLine in lines)
        {
            var line = rawLine.Trim();
            if (string.IsNullOrWhiteSpace(line))
            {
                continue;
            }

            if (line.StartsWith("NAME", StringComparison.OrdinalIgnoreCase)
                && line.Contains("STATE", StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            var isDefault = line.StartsWith('*');
            if (isDefault)
            {
                line = line[1..].Trim();
            }

            var tokens = line.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
            if (tokens.Length >= 3)
            {
                var version = tokens[^1];
                var state = tokens[^2];
                var name = string.Join(' ', tokens[..^2]);
                if (!string.IsNullOrWhiteSpace(name) && int.TryParse(version, out _))
                {
                    list.Add(new WslDistroInfo(name, state, version, isDefault));
                }
            }
        }

        return list;
    }

    public static string DecodeWslOutput(ReadOnlySpan<byte> bytes)
    {
        if (bytes.IsEmpty) return string.Empty;
        if (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE)
            return Encoding.Unicode.GetString(bytes[2..]);
        if (bytes.Length >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF)
            return Encoding.UTF8.GetString(bytes[3..]);
        // wsl.exe emits UTF-16LE by default (even bytes ASCII, odd bytes 0x00) unless WSL_UTF8=1 is set.
        int nulCount = 0;
        int probe = Math.Min(bytes.Length, 256);
        for (int i = 0; i < probe; i++)
            if (bytes[i] == 0) nulCount++;
        return nulCount >= Math.Max(2, probe / 6)
            ? Encoding.Unicode.GetString(bytes)
            : Encoding.UTF8.GetString(bytes);
    }

    internal static async Task<(int ExitCode, byte[] StdOut, string StdErr)> RunProcessBytesAsync(
        string fileName,
        IReadOnlyList<string> arguments,
        int timeoutMs,
        CancellationToken ct,
        IReadOnlyDictionary<string, string>? environment = null)
    {
        try
        {
            using var proc = new Process();
            proc.StartInfo = new ProcessStartInfo
            {
                FileName = fileName,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                StandardErrorEncoding = Encoding.UTF8
            };
            if (environment != null)
            {
                foreach (var (key, value) in environment) proc.StartInfo.Environment[key] = value;
            }
            foreach (var argument in arguments) proc.StartInfo.ArgumentList.Add(argument);
            if (!proc.Start())
                return (-1, Array.Empty<byte>(), "Failed to start process");

            using var stdout = new MemoryStream();
            var outTask = proc.StandardOutput.BaseStream.CopyToAsync(stdout, ct);
            var errTask = proc.StandardError.ReadToEndAsync(ct);

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(timeoutMs);

            try
            {
                await proc.WaitForExitAsync(timeoutCts.Token);
                await Task.WhenAll(outTask, errTask).WaitAsync(TimeSpan.FromSeconds(1), ct);
            }
            catch (OperationCanceledException)
            {
                if (!proc.HasExited) proc.Kill(entireProcessTree: true);
                return (-2, Array.Empty<byte>(), "Timed out");
            }

            return (proc.ExitCode, stdout.ToArray(), await errTask);
        }
        catch (Exception ex)
        {
            return (-1, Array.Empty<byte>(), ex.Message);
        }
    }

    internal static async Task<(int ExitCode, string StdOut, string StdErr)> RunProcessAsync(
        string fileName,
        IReadOnlyList<string> arguments,
        Encoding outputEncoding,
        int timeoutMs,
        CancellationToken ct,
        IReadOnlyDictionary<string, string>? environment = null)
    {
        try
        {
            using var proc = new Process();
            proc.StartInfo = new ProcessStartInfo
            {
                FileName = fileName,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                StandardOutputEncoding = outputEncoding,
                StandardErrorEncoding = Encoding.UTF8
            };
            if (environment != null)
            {
                foreach (var (key, value) in environment) proc.StartInfo.Environment[key] = value;
            }

            foreach (var argument in arguments) proc.StartInfo.ArgumentList.Add(argument);
            if (!proc.Start())
            {
                return (-1, string.Empty, "Failed to start process");
            }

            var outTask = proc.StandardOutput.ReadToEndAsync(ct);
            var errTask = proc.StandardError.ReadToEndAsync(ct);

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(timeoutMs);

            try
            {
                await proc.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
                await Task.WhenAll(outTask, errTask).WaitAsync(TimeSpan.FromSeconds(1), ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException)
            {
                try
                {
                    if (!proc.HasExited)
                    {
                        proc.Kill(entireProcessTree: true);
                        proc.WaitForExit(1000);
                    }
                }
                catch { }
                return (-2, string.Empty, "Timed out");
            }
            catch (TimeoutException)
            {
                return (proc.ExitCode,
                    outTask.IsCompletedSuccessfully ? outTask.Result : string.Empty,
                    errTask.IsCompletedSuccessfully ? errTask.Result : string.Empty);
            }

            return (proc.ExitCode, await outTask.ConfigureAwait(false), await errTask.ConfigureAwait(false));
        }
        catch (Exception ex)
        {
            return (-1, string.Empty, ex.Message);
        }
    }
}
