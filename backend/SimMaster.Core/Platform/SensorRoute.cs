using System.Net;
using System.Net.Sockets;
using System.Text;

namespace SimMaster.Core.Platform;

public sealed record SensorCommandSpec(string FileName, IReadOnlyList<string> Arguments,
    IReadOnlyDictionary<string, string>? Environment = null, bool IsReverse = false);

public sealed record WslSubnetAlias(string Distro, string InterfaceName, IPAddress Address, int PrefixLength);

/// <summary>USB/IP binds to the local side of the WSL link. MID-360 uses the reverse route.</summary>
public sealed record SensorRoute(IPAddress Host, IPAddress Client)
{
    public const string CameraBus = "1-1";
    public const string SerialBus = "1-2";

    public static SensorRoute Local { get; } = new(IPAddress.Loopback, IPAddress.Loopback);
    public static bool Supported => !OperatingSystem.IsMacOS();

    public static IReadOnlyList<string> SelectableDistros(IEnumerable<WslDistroInfo> distros) => distros
        .Where(d => d.Version == "2" && !IsHelperDistro(d.Name))
        .OrderByDescending(d => d.IsDefault)
        .Select(d => d.Name)
        .ToArray();

    public static bool IsHelperDistro(string name) =>
        name.StartsWith("docker-desktop", StringComparison.OrdinalIgnoreCase);

    public static async Task<IReadOnlyList<string>> ListDistrosAsync(CancellationToken ct)
    {
        var distros = await WslHost.EnumerateAsync(ct);
        return distros == null ? [] : SelectableDistros(distros);
    }

    public static async Task<SensorRoute> DetectAsync(string distro, CancellationToken ct)
    {
        if (!PlatformServices.Current.SupportsWsl) return Local;
        var env = new Dictionary<string, string> { ["WSL_UTF8"] = "1" };
        var mode = await EnvironmentProbe.RunProcessAsync("wsl.exe",
            ["-d", distro, "--exec", "wslinfo", "--networking-mode"], Encoding.UTF8, 7500, ct, env);
        ct.ThrowIfCancellationRequested();
        if (mode.ExitCode == 0 && mode.StdOut.Trim().Equals("mirrored", StringComparison.OrdinalIgnoreCase)) return Local;
        var routes = await EnvironmentProbe.RunProcessAsync("wsl.exe",
            ["-d", distro, "--exec", "ip", "-o", "-4", "route", "show"], Encoding.UTF8, 3500, ct, env);
        ct.ThrowIfCancellationRequested();
        var parsed = Parse(routes.StdOut);
        if (routes.ExitCode != 0 || parsed == Local || !AddressFor(parsed.Client).Equals(parsed.Host))
            throw new InvalidOperationException($"WSL {distro}: no matching host IPv4 route ({routes.ExitCode}).");
        return parsed;
    }

    public static SensorRoute Parse(string routes)
    {
        var lines = routes.Split('\n').Select(line => line.Split(' ', StringSplitOptions.RemoveEmptyEntries)).ToArray();
        var gateway = lines.FirstOrDefault(parts => parts is ["default", "via", _, "dev", _, ..]);
        if (gateway == null || !IPAddress.TryParse(gateway[2], out var host)) return Local;
        foreach (var line in lines)
        {
            int index = Array.IndexOf(line, "src");
            if (index > 0 && index + 1 < line.Length && line.Contains(gateway[4]) && IPAddress.TryParse(line[index + 1], out var client)
                && client.AddressFamily == AddressFamily.InterNetwork && host.AddressFamily == AddressFamily.InterNetwork)
                return new(host, client);
        }
        return Local;
    }

    public static bool IsSameSlash24(IPAddress a, IPAddress b)
    {
        if (a.AddressFamily != AddressFamily.InterNetwork || b.AddressFamily != AddressFamily.InterNetwork)
            return false;
        Span<byte> ab = stackalloc byte[4];
        Span<byte> bb = stackalloc byte[4];
        return a.TryWriteBytes(ab, out _) && b.TryWriteBytes(bb, out _)
            && ab[0] == bb[0] && ab[1] == bb[1] && ab[2] == bb[2];
    }

    public static bool TryParseWslIpv4Interface(
        string ipAddrOutput,
        IPAddress clientIp,
        out string interfaceName,
        out int prefixLength,
        out IReadOnlyList<IPAddress> existingAddresses)
    {
        interfaceName = string.Empty;
        prefixLength = 20;
        var byInterface = new Dictionary<string, List<(IPAddress Ip, int Prefix)>>(StringComparer.Ordinal);
        foreach (var rawLine in ipAddrOutput.Split(['\r', '\n'], StringSplitOptions.RemoveEmptyEntries))
        {
            var parts = rawLine.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            // Format: "2: eth0    inet 172.22.20.48/20 brd ... scope global eth0\ ..."
            if (parts.Length < 4 || !string.Equals(parts[2], "inet", StringComparison.Ordinal))
                continue;
            var iface = parts[1].TrimEnd(':');
            var cidr = parts[3].Split('/');
            if (cidr.Length != 2 || !IPAddress.TryParse(cidr[0], out var ip) || ip.AddressFamily != AddressFamily.InterNetwork
                || !int.TryParse(cidr[1], out var prefix) || prefix is < 1 or > 32)
                continue;
            if (!byInterface.TryGetValue(iface, out var list))
            {
                list = [];
                byInterface[iface] = list;
            }
            list.Add((ip, prefix));
            if (ip.Equals(clientIp))
            {
                interfaceName = iface;
                prefixLength = prefix;
            }
        }
        if (string.IsNullOrEmpty(interfaceName))
        {
            existingAddresses = [];
            return false;
        }
        existingAddresses = byInterface[interfaceName].Select(x => x.Ip).ToArray();
        return true;
    }

    public static IPAddress? FindExistingSameSlash24(IPAddress lidarIp, IReadOnlyCollection<IPAddress> existing) =>
        existing.FirstOrDefault(ip => !ip.Equals(lidarIp) && IsSameSlash24(lidarIp, ip));

    public static IPAddress? PickSameSlash24Alias(IPAddress lidarIp, IReadOnlyCollection<IPAddress> existing)
    {
        if (lidarIp.AddressFamily != AddressFamily.InterNetwork) return null;
        var bytes = lidarIp.GetAddressBytes();
        var used = new HashSet<IPAddress>(existing) { lidarIp };
        for (int host = 2; host <= 254; host++)
        {
            var candidate = new IPAddress([bytes[0], bytes[1], bytes[2], (byte)host]);
            if (!used.Contains(candidate))
                return candidate;
        }
        return null;
    }

    /// <summary>
    /// For Windows -> WSL2 NAT links where the WSL gateway and eth0 are in different /24 blocks
    /// (e.g. 172.22.16.1 vs 172.22.20.48/20), adds a temporary same-/24 secondary IPv4 alias on eth0
    /// so Livox SDK2 / ROS2 MID-360 drivers discover and stream from the radar out of the box.
    /// </summary>
    public static async Task<(IPAddress EffectiveHostIp, WslSubnetAlias? CreatedAlias)> EnsureWslSameSlash24AliasAsync(
        string distro,
        IPAddress lidarIp,
        IPAddress clientIp,
        CancellationToken ct)
    {
        if (!PlatformServices.Current.SupportsWsl || string.IsNullOrWhiteSpace(distro)
            || IPAddress.IsLoopback(lidarIp) || IsSameSlash24(lidarIp, clientIp))
            return (clientIp, null);

        var env = new Dictionary<string, string> { ["WSL_UTF8"] = "1" };
        var probe = await EnvironmentProbe.RunProcessAsync("wsl.exe",
            ["-d", distro, "-u", "root", "--exec", "ip", "-o", "-4", "addr", "show"],
            Encoding.UTF8, 5000, ct, env).ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        if (probe.ExitCode != 0 || !TryParseWslIpv4Interface(probe.StdOut, clientIp, out var iface, out var prefix, out var existing))
            return (clientIp, null);

        if (FindExistingSameSlash24(lidarIp, existing) is { } reused)
            return (reused, null);

        var alias = PickSameSlash24Alias(lidarIp, existing);
        if (alias == null) return (clientIp, null);

        var add = await EnvironmentProbe.RunProcessAsync("wsl.exe",
            ["-d", distro, "-u", "root", "--exec", "ip", "addr", "replace", $"{alias}/{prefix}", "dev", iface],
            Encoding.UTF8, 5000, ct, env).ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        if (add.ExitCode != 0)
            return (clientIp, null);

        return (alias, new WslSubnetAlias(distro, iface, alias, prefix));
    }

    public static async Task<bool> RemoveWslSubnetAliasAsync(WslSubnetAlias alias, CancellationToken ct)
    {
        if (!PlatformServices.Current.SupportsWsl || string.IsNullOrWhiteSpace(alias.Distro))
            return true;
        var env = new Dictionary<string, string> { ["WSL_UTF8"] = "1" };
        var res = await EnvironmentProbe.RunProcessAsync("wsl.exe",
            ["-d", alias.Distro, "-u", "root", "--exec", "ip", "addr", "del", $"{alias.Address}/{alias.PrefixLength}", "dev", alias.InterfaceName],
            Encoding.UTF8, 5000, ct, env).ConfigureAwait(false);
        return res.ExitCode == 0;
    }

    public static IPAddress AddressFor(IPAddress target)
    {
        if (IPAddress.IsLoopback(target)) return IPAddress.Loopback;
        using var socket = new Socket(AddressFamily.InterNetwork, SocketType.Dgram, ProtocolType.Udp);
        socket.Connect(target, 56100);
        return ((IPEndPoint)socket.LocalEndPoint!).Address;
    }

    public static string ToWslPath(string path)
    {
        if (path.Length >= 3 && path[1] == ':' && (path[2] == '\\' || path[2] == '/'))
            return $"/mnt/{char.ToLowerInvariant(path[0])}/{path[3..].Replace('\\', '/')}";
        return path.Replace('\\', '/');
    }

    public const string RuntimeAttachRelativePath = "runtime/scripts/usbip_attach.py";

    public static string ResolveAttachScriptPath(string appRoot) =>
        ResolveAttachScriptPath(appRoot, AppContext.BaseDirectory);

    public static string ResolveAttachScriptPath(string appRoot, string? baseDir)
    {
        var underAppRoot = Path.Combine(appRoot, "runtime", "scripts", "usbip_attach.py");
        if (EnginePackage.IsStandalone(appRoot) || File.Exists(underAppRoot)) return underAppRoot;

        if (!string.IsNullOrWhiteSpace(baseDir))
        {
            var siblingUnderBaseDir = Path.GetFullPath(Path.Combine(baseDir, "..", "scripts", "usbip_attach.py"));
            if (File.Exists(siblingUnderBaseDir)) return siblingUnderBaseDir;

            var underBaseDir = Path.Combine(baseDir, "runtime", "scripts", "usbip_attach.py");
            if (File.Exists(underBaseDir)) return underBaseDir;
        }

        var legacyUnderAppRoot = Path.Combine(appRoot, "runtime", "sensors", "usbip_attach.py");
        if (File.Exists(legacyUnderAppRoot)) return legacyUnderAppRoot;

        return underAppRoot;
    }

    public string AttachCommand(string appRoot, int port, string? distro = null, string? bus = null, string? symlink = null)
    {
        var path = ResolveAttachScriptPath(appRoot);
        var prefix = "";
        if (distro != null)
        {
            // The Windows command is pasted into PowerShell. WSL receives each argument verbatim.
            prefix = $"wsl.exe -d '{distro.Replace("'", "''")}' -u root --exec ";
            path = ToWslPath(path);
        }
        else
        {
            prefix = "sudo ";
            path = path.Replace('\\', '/');
        }
        var quoted = "'" + path.Replace("'", distro != null ? "''" : "'\\''") + "'";
        var sb = new StringBuilder();
        sb.Append($"{prefix}python3 {quoted} --host {Host} --port {port}");
        if (!string.IsNullOrWhiteSpace(bus)) sb.Append($" --bus {bus}");
        if (!string.IsNullOrWhiteSpace(symlink)) sb.Append($" --symlink {symlink}");
        return sb.ToString();
    }

    public SensorCommandSpec? BuildAutoMountCommand(string appRoot, int port, string bus, string? symlink,
        string? distro, bool isPrivileged, bool hasPkexec, bool hasGraphicalSession,
        string? currentUser = null, string? protocol = null)
    {
        var scriptPath = ResolveAttachScriptPath(appRoot);
        bool reverse = distro != null;
        var pyArgs = new List<string>
        {
            reverse ? ToWslPath(scriptPath) : scriptPath,
            "--host", Host.ToString(),
            "--port", port.ToString(),
            "--bus", bus,
            "--replace",
            "--json"
        };
        if (reverse)
        {
            pyArgs.Add("--reverse");
            pyArgs.Add("--protocol");
            pyArgs.Add(string.IsNullOrWhiteSpace(protocol) ? (bus == SerialBus ? "serial" : "uvc") : protocol);
        }
        if (!string.IsNullOrWhiteSpace(symlink))
        {
            pyArgs.Add("--symlink");
            pyArgs.Add(symlink);
        }
        if (distro == null && !string.IsNullOrWhiteSpace(currentUser) && currentUser != "root")
        {
            pyArgs.Add("--user");
            pyArgs.Add(currentUser);
        }
        return WrapPrivilegedPython(pyArgs, distro, isPrivileged, hasPkexec, hasGraphicalSession, isReverse: reverse);
    }

    public SensorCommandSpec? BuildAutoDetachCommand(string appRoot, int? rhport, string bus,
        IReadOnlyList<string>? symlinks, string? distro, bool isPrivileged, bool hasPkexec, bool hasGraphicalSession)
    {
        var scriptPath = ResolveAttachScriptPath(appRoot);
        var pyArgs = new List<string>
        {
            distro != null ? ToWslPath(scriptPath) : scriptPath,
        };
        if (rhport is >= 0)
        {
            pyArgs.Add("--detach");
            pyArgs.Add(rhport.Value.ToString());
        }
        else
        {
            pyArgs.Add("--detach-bus");
            pyArgs.Add(bus);
        }
        if (symlinks != null)
        {
            foreach (var link in symlinks)
            {
                if (string.IsNullOrWhiteSpace(link)) continue;
                pyArgs.Add("--unlink");
                pyArgs.Add(link);
            }
        }
        pyArgs.Add("--json");
        return WrapPrivilegedPython(pyArgs, distro, isPrivileged, hasPkexec, hasGraphicalSession);
    }

    private static SensorCommandSpec? WrapPrivilegedPython(List<string> pyArgs, string? distro,
        bool isPrivileged, bool hasPkexec, bool hasGraphicalSession, bool isReverse = false)
    {
        if (distro != null)
        {
            var args = new List<string> { "-d", distro, "-u", "root", "--exec", "python3" };
            args.AddRange(pyArgs);
            return new SensorCommandSpec("wsl.exe", args,
                new Dictionary<string, string> { ["WSL_UTF8"] = "1", ["PYTHONUTF8"] = "1" },
                IsReverse: isReverse);
        }
        if (isPrivileged)
            return new SensorCommandSpec("python3", pyArgs, new Dictionary<string, string> { ["PYTHONUTF8"] = "1" });
        if (!hasPkexec || !hasGraphicalSession)
            return null;
        var pkArgs = new List<string> { "python3" };
        pkArgs.AddRange(pyArgs);
        return new SensorCommandSpec("pkexec", pkArgs, new Dictionary<string, string> { ["PYTHONUTF8"] = "1" });
    }

    public static bool HasPkexec()
    {
        if (OperatingSystem.IsWindows() || OperatingSystem.IsMacOS()) return false;
        var path = Environment.GetEnvironmentVariable("PATH") ?? "/usr/bin:/bin";
        foreach (var dir in path.Split(Path.PathSeparator, StringSplitOptions.RemoveEmptyEntries))
        {
            if (File.Exists(Path.Combine(dir, "pkexec"))) return true;
        }
        return false;
    }

    public static bool HasGraphicalAuthSession() =>
        !string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("DISPLAY")) ||
        !string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("WAYLAND_DISPLAY"));

    public static Task<(int ExitCode, string StdOut, string StdErr)> RunCommandAsync(
        SensorCommandSpec spec, int timeoutMs, CancellationToken ct) =>
        EnvironmentProbe.RunProcessAsync(spec.FileName, spec.Arguments, Encoding.UTF8, timeoutMs, ct, spec.Environment);

    /// <summary>Runs a reverse-listening attach.py process, connects outbound once ready, and returns final stdout.</summary>
    public static async Task<(int ExitCode, string StdOut, string StdErr)> RunReverseAttachAsync(
        SensorCommandSpec spec, Func<int, CancellationToken, Task> onListenPortReady, int timeoutMs, CancellationToken ct)
    {
        try
        {
            using var proc = new System.Diagnostics.Process();
            proc.StartInfo = new System.Diagnostics.ProcessStartInfo
            {
                FileName = spec.FileName,
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            if (spec.Environment != null)
            {
                foreach (var (key, value) in spec.Environment) proc.StartInfo.Environment[key] = value;
            }
            foreach (var arg in spec.Arguments) proc.StartInfo.ArgumentList.Add(arg);
            if (!proc.Start()) return (-1, string.Empty, "Failed to start process");

            using var timeoutCts = CancellationTokenSource.CreateLinkedTokenSource(ct);
            timeoutCts.CancelAfter(timeoutMs);
            var errTask = proc.StandardError.ReadToEndAsync(timeoutCts.Token);
            var stdout = new StringBuilder();
            bool connected = false;
            try
            {
                while (await proc.StandardOutput.ReadLineAsync(timeoutCts.Token).ConfigureAwait(false) is { } line)
                {
                    stdout.AppendLine(line);
                    if (!connected && line.TrimStart().StartsWith('{') && line.Contains("\"listenPort\"", StringComparison.Ordinal))
                    {
                        using var doc = System.Text.Json.JsonDocument.Parse(line);
                        if (doc.RootElement.TryGetProperty("listenPort", out var portProp) && portProp.TryGetInt32(out int listenPort) && listenPort > 0)
                        {
                            connected = true;
                            await onListenPortReady(listenPort, timeoutCts.Token).ConfigureAwait(false);
                        }
                    }
                }
                await proc.WaitForExitAsync(timeoutCts.Token).ConfigureAwait(false);
                string err;
                try
                {
                    err = await errTask.WaitAsync(TimeSpan.FromSeconds(1), ct).ConfigureAwait(false);
                }
                catch (TimeoutException)
                {
                    err = errTask.IsCompletedSuccessfully ? errTask.Result : string.Empty;
                }
                return (proc.ExitCode, stdout.ToString(), err);
            }
            catch (OperationCanceledException)
            {
                return (-2, stdout.ToString(), "Timed out");
            }
            finally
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
            }
        }
        catch (Exception ex)
        {
            return (-1, string.Empty, ex.Message);
        }
    }
}

internal static class WslHost
{
    internal static async Task<IReadOnlyList<WslDistroInfo>?> EnumerateAsync(CancellationToken ct)
    {
        if (!PlatformServices.Current.SupportsWsl) return [];
        var (exit, bytes, _) = await EnvironmentProbe.RunProcessBytesAsync("wsl.exe", ["-l", "-v"], 6000, ct);
        if (exit != 0) return null;
        return EnvironmentProbe.ParseWslOutput(EnvironmentProbe.DecodeWslOutput(bytes));
    }
}
