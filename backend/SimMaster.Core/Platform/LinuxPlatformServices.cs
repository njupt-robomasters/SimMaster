using L = SimMaster.Core.LocalizationService;
using System.Diagnostics;
using System.Globalization;
using System.Runtime.InteropServices;

namespace SimMaster.Core.Platform;

internal sealed class LinuxPlatformServices : IPlatformServices
{
    public string ProbeOsVersionSummary()
    {
        const string prefix = "PRETTY_NAME=";
        var name = RuntimeInformation.OSDescription.Trim();
        try
        {
            var line = File.ReadLines("/etc/os-release").FirstOrDefault(x => x.StartsWith(prefix, StringComparison.Ordinal));
            var pretty = line?[prefix.Length..].Trim().Trim('"', '\'');
            if (!string.IsNullOrWhiteSpace(pretty)) name = pretty;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
        return $"{name} ({RuntimeInformation.OSArchitecture.ToString().ToLowerInvariant()})";
    }

    public bool SupportsWsl => false;

    public bool RevealFileInFileManager(string filePath)
    {
        if (string.IsNullOrWhiteSpace(filePath)) return false;
        try
        {
            var fullPath = Path.GetFullPath(filePath);
            if (File.Exists(fullPath))
            {
                var fileUri = new Uri(fullPath).AbsoluteUri;
                try
                {
                    using var proc = new Process();
                    proc.StartInfo = new ProcessStartInfo
                    {
                        FileName = "dbus-send",
                        UseShellExecute = false,
                        RedirectStandardOutput = true,
                        RedirectStandardError = true,
                        CreateNoWindow = true
                    };
                    proc.StartInfo.ArgumentList.Add("--session");
                    proc.StartInfo.ArgumentList.Add("--dest=org.freedesktop.FileManager1");
                    proc.StartInfo.ArgumentList.Add("--print-reply");
                    proc.StartInfo.ArgumentList.Add("--reply-timeout=1000");
                    proc.StartInfo.ArgumentList.Add("/org/freedesktop/FileManager1");
                    proc.StartInfo.ArgumentList.Add("org.freedesktop.FileManager1.ShowItems");
                    proc.StartInfo.ArgumentList.Add($"array:string:{fileUri}");
                    proc.StartInfo.ArgumentList.Add("string:");
                    if (proc.Start() && proc.WaitForExit(1200) && proc.ExitCode == 0)
                        return true;
                }
                catch { }
            }

            var dir = Path.GetDirectoryName(fullPath);
            return !string.IsNullOrWhiteSpace(dir) && OpenDirectory(dir);
        }
        catch
        {
            return false;
        }
    }

    public bool OpenDirectory(string directoryPath)
    {
        if (string.IsNullOrWhiteSpace(directoryPath)) return false;
        try
        {
            Directory.CreateDirectory(directoryPath);
            return OpenUrl(Path.GetFullPath(directoryPath));
        }
        catch
        {
            return false;
        }
    }

    public bool OpenUrl(string url)
    {
        if (string.IsNullOrWhiteSpace(url)) return false;
        try
        {
            var start = new ProcessStartInfo("xdg-open") { UseShellExecute = false };
            start.ArgumentList.Add(url);
            using var process = Process.Start(start);
            return process is not null;
        }
        catch
        {
            return false;
        }
    }

    public ISystemCpuSampler CreateSystemCpuSampler() => new LinuxProcCpuSampler();
    public IHighResWaiter CreateHighResWaiter() => new SleepHighResWaiter();

    private sealed class SleepHighResWaiter : IHighResWaiter
    {
        public void WaitMilliseconds(double milliseconds) =>
            Thread.Sleep(Math.Max(1, (int)Math.Round(milliseconds)));
        public void Dispose() { }
    }

    public bool TryReadSystemMemoryGb(out double usedGb, out double totalGb)
    {
        usedGb = 0;
        totalGb = 0;
        try
        {
            ulong totalKb = 0, availKb = 0, freeKb = 0;
            foreach (var line in File.ReadLines("/proc/meminfo"))
            {
                if (line.StartsWith("MemTotal:", StringComparison.Ordinal)) totalKb = ParseMeminfoKb(line);
                else if (line.StartsWith("MemAvailable:", StringComparison.Ordinal)) availKb = ParseMeminfoKb(line);
                else if (line.StartsWith("MemFree:", StringComparison.Ordinal)) freeKb = ParseMeminfoKb(line);
                if (totalKb > 0 && availKb > 0) break;
            }
            if (totalKb > 0)
            {
                var effAvail = availKb > 0 ? availKb : freeKb;
                totalGb = totalKb / (1024.0 * 1024.0);
                usedGb = (totalKb >= effAvail ? totalKb - effAvail : 0UL) / (1024.0 * 1024.0);
                return true;
            }
        }
        catch { }
        return false;
    }

    public string ProbeCpuModel()
    {
        try
        {
            foreach (var line in File.ReadLines("/proc/cpuinfo"))
            {
                if (line.StartsWith("model name", StringComparison.OrdinalIgnoreCase))
                {
                    var idx = line.IndexOf(':');
                    if (idx > 0 && idx + 1 < line.Length)
                        return PlatformServices.CollapseSpaces(line[(idx + 1)..]);
                }
            }
        }
        catch { }
        return L.Format("linuxPlatformServices.CpuThreads", RuntimeInformation.ProcessArchitecture, Environment.ProcessorCount);
    }

    public (int Width, int Height, int RefreshHz) ProbePrimaryDisplayMode()
    {
        var all = ProbeAllDisplays(1920, 1080, 60);
        var primary = all.FirstOrDefault(d => d.IsPrimary) ?? all.FirstOrDefault();
        return primary is not null ? (primary.Width, primary.Height, primary.RefreshHz) : (1920, 1080, 60);
    }

    public IReadOnlyList<DisplayDeviceInfo> ProbeAllDisplays(int fallbackW, int fallbackH, int fallbackHz)
    {
        var results = new List<DisplayDeviceInfo>();
        try
        {
            using var proc = new Process();
            proc.StartInfo = new ProcessStartInfo
            {
                FileName = "xrandr",
                Arguments = "--current",
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true
            };
            if (proc.Start())
            {
                var output = proc.StandardOutput.ReadToEnd();
                if (proc.WaitForExit(1200) && proc.ExitCode == 0)
                {
                    string? curName = null;
                    var curPrimary = false;
                    var idx = 0;
                    foreach (var rawLine in output.Split('\n'))
                    {
                        if (!rawLine.StartsWith(' ') && !rawLine.StartsWith('\t'))
                        {
                            if (rawLine.Contains(" connected", StringComparison.Ordinal))
                            {
                                var parts = rawLine.Trim().Split(' ', StringSplitOptions.RemoveEmptyEntries);
                                curName = parts.Length > 0 ? parts[0] : L.Format("linuxPlatformServices.Display", idx + 1);
                                curPrimary = rawLine.Contains(" primary", StringComparison.Ordinal);
                            }
                            else
                            {
                                curName = null;
                                curPrimary = false;
                            }
                            continue;
                        }

                        if (curName is null || !rawLine.Contains('*')) continue;
                        var tokens = rawLine.Trim().Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
                        if (tokens.Length < 2) continue;
                        var resParts = tokens[0].Split('x');
                        if (resParts.Length != 2 || !int.TryParse(resParts[0], out var rw) || !int.TryParse(resParts[1], out var rh))
                            continue;
                        var hz = 60;
                        foreach (var tok in tokens.Skip(1))
                        {
                            if (!tok.Contains('*')) continue;
                            var clean = tok.Replace("*", string.Empty).Replace("+", string.Empty);
                            if (double.TryParse(clean, NumberStyles.Float, CultureInfo.InvariantCulture, out var parsedHz)
                                && parsedHz is >= 30.0 and <= 360.0)
                            {
                                hz = (int)Math.Round(parsedHz);
                                break;
                            }
                        }
                        idx++;
                        results.Add(new DisplayDeviceInfo(L.Format("linuxPlatformServices.Display2", idx, curName), rw, rh, hz, 100, curPrimary));
                        curName = null;
                    }
                }
            }
        }
        catch { }

        if (results.Count == 0)
            results.Add(new DisplayDeviceInfo(L.Get("linuxPlatformServices.Display1"), fallbackW, fallbackH, fallbackHz, 100, IsPrimary: true));

        return results;
    }

    public IReadOnlyList<StorageDriveInfo> ProbeStorageDrives(string? appRootPath)
    {
        var list = new List<StorageDriveInfo>();
        string? appRootDrive = null;
        try
        {
            if (!string.IsNullOrWhiteSpace(appRootPath))
                appRootDrive = Path.GetPathRoot(Path.GetFullPath(appRootPath));
        }
        catch { }

        try
        {
            var seenMounts = new HashSet<string>(StringComparer.Ordinal);
            foreach (var d in DriveInfo.GetDrives())
            {
                try
                {
                    if (!d.IsReady || d.TotalSize <= 0) continue;
                    if (d.DriveType is not (DriveType.Fixed or DriveType.Removable)) continue;
                    var n = d.Name;
                    if (n.StartsWith("/snap", StringComparison.Ordinal)
                        || n.StartsWith("/boot", StringComparison.Ordinal)
                        || n.StartsWith("/run", StringComparison.Ordinal)
                        || n.StartsWith("/sys", StringComparison.Ordinal)
                        || n.StartsWith("/proc", StringComparison.Ordinal)
                        || n.StartsWith("/dev", StringComparison.Ordinal))
                        continue;

                    var dedupKey = $"{d.TotalSize}:{d.AvailableFreeSpace / (1024 * 1024 * 64)}";
                    if (n != "/" && !seenMounts.Add(dedupKey)) continue;
                    seenMounts.Add(dedupKey);

                    var totalGb = d.TotalSize / (1024.0 * 1024.0 * 1024.0);
                    var availGb = d.AvailableFreeSpace / (1024.0 * 1024.0 * 1024.0);
                    var isApp = !string.IsNullOrEmpty(appRootDrive)
                        && string.Equals(n, appRootDrive, StringComparison.OrdinalIgnoreCase);
                    list.Add(new StorageDriveInfo(n, availGb, totalGb, isApp));
                }
                catch { }
            }
        }
        catch { }

        return list.OrderBy(x => x.Name, StringComparer.OrdinalIgnoreCase).ToList();
    }

    public void ApplyNoActivateBottomMost(IntPtr nativeWindowHandle) { }

    private X11PointerLock? _pointerLock;

    public bool TryCenterCursorInWindow(IntPtr nativeWindowHandle, out int screenX, out int screenY)
    {
        screenX = screenY = 0;
        if (nativeWindowHandle == IntPtr.Zero) return false;
        _pointerLock ??= X11PointerLock.Open();
        if (_pointerLock == null) return false;
        if (_pointerLock.Center(nativeWindowHandle, out screenX, out screenY)) return true;
        ReleaseCursorLock();
        return false;
    }

    public void ReleaseCursorLock()
    {
        _pointerLock?.Dispose();
        _pointerLock = null;
    }

    public bool TryGetCursorScreenPosition(out int screenX, out int screenY)
    {
        screenX = screenY = 0;
        return _pointerLock != null && _pointerLock.Query(out screenX, out screenY);
    }

    private static ulong ParseMeminfoKb(string line)
    {
        var parts = line.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
        return parts.Length >= 2 && ulong.TryParse(parts[1], out var v) ? v : 0UL;
    }

    private sealed class LinuxProcCpuSampler : ISystemCpuSampler
    {
        private ulong _lastIdle;
        private ulong _lastTotal;
        private bool _hasPrev;

        public LinuxProcCpuSampler()
        {
            if (TryReadStat(out var idle, out var total))
            {
                _lastIdle = idle;
                _lastTotal = total;
                _hasPrev = true;
            }
        }

        public bool TrySampleSystemCpuPercent(out double systemCpuPercent, out double perfScaleFactor)
        {
            systemCpuPercent = 0.0;
            perfScaleFactor = 1.0;
            if (!TryReadStat(out var idle, out var total)) return false;

            var ok = false;
            if (_hasPrev && total > _lastTotal)
            {
                var dTotal = total - _lastTotal;
                var dIdle = idle >= _lastIdle ? idle - _lastIdle : 0UL;
                var busy = dTotal >= dIdle ? dTotal - dIdle : 0UL;
                systemCpuPercent = Math.Clamp((double)busy / dTotal * 100.0, 0.0, 100.0);
                ok = true;
            }

            _lastIdle = idle;
            _lastTotal = total;
            _hasPrev = true;
            return ok;
        }

        private static bool TryReadStat(out ulong idle, out ulong total)
        {
            idle = total = 0;
            try
            {
                using var sr = new StreamReader("/proc/stat");
                var first = sr.ReadLine();
                if (!string.IsNullOrWhiteSpace(first) && first.StartsWith("cpu ", StringComparison.Ordinal))
                {
                    var parts = first.Split([' ', '\t'], StringSplitOptions.RemoveEmptyEntries);
                    if (parts.Length >= 5
                        && ulong.TryParse(parts[1], out var u)
                        && ulong.TryParse(parts[2], out var nice)
                        && ulong.TryParse(parts[3], out var sys)
                        && ulong.TryParse(parts[4], out var id))
                    {
                        var iowait = parts.Length >= 6 && ulong.TryParse(parts[5], out var io) ? io : 0UL;
                        var irq = parts.Length >= 7 && ulong.TryParse(parts[6], out var q) ? q : 0UL;
                        var softirq = parts.Length >= 8 && ulong.TryParse(parts[7], out var sq) ? sq : 0UL;
                        var steal = parts.Length >= 9 && ulong.TryParse(parts[8], out var st) ? st : 0UL;
                        idle = id + iowait;
                        total = u + nice + sys + idle + irq + softirq + steal;
                        return true;
                    }
                }
            }
            catch { }
            return false;
        }

        public void Dispose() { }
    }
}
