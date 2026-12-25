using L = SimMaster.Core.LocalizationService;
using System.Diagnostics;
using System.Runtime.InteropServices;

namespace SimMaster.Core.Platform;

internal sealed class WindowsPlatformServices : IPlatformServices
{
    public string ProbeOsVersionSummary()
    {
        var architecture = RuntimeInformation.OSArchitecture.ToString().ToLowerInvariant();
        if (OperatingSystem.IsWindows())
        {
            try
            {
                using var key = Microsoft.Win32.Registry.LocalMachine.OpenSubKey(
                    @"SOFTWARE\Microsoft\Windows NT\CurrentVersion");
                if (key != null)
                    return PlatformServices.FormatWindowsVersion(key.GetValue("ProductName") as string,
                        key.GetValue("DisplayVersion") as string, key.GetValue("CurrentBuildNumber")?.ToString(),
                        key.GetValue("UBR") as int?, architecture);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or System.Security.SecurityException) { }
        }
        return $"{RuntimeInformation.OSDescription.Trim()} ({architecture})";
    }

    public bool SupportsWsl => true;

    public bool RevealFileInFileManager(string filePath)
    {
        if (string.IsNullOrWhiteSpace(filePath)) return false;
        try
        {
            var fullPath = Path.GetFullPath(filePath);
            if (File.Exists(fullPath))
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = "explorer.exe",
                    Arguments = $"/select,\"{fullPath}\"",
                    UseShellExecute = false,
                    CreateNoWindow = true
                });
                return true;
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
            Process.Start(new ProcessStartInfo
            {
                FileName = "explorer.exe",
                Arguments = $"\"{Path.GetFullPath(directoryPath)}\"",
                UseShellExecute = false,
                CreateNoWindow = true
            });
            return true;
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
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            return true;
        }
        catch
        {
            return false;
        }
    }

    public ISystemCpuSampler CreateSystemCpuSampler() => new WindowsPdhCpuSampler();
    public IHighResWaiter CreateHighResWaiter() => new WindowsHighResWaiter();

    public bool TryReadSystemMemoryGb(out double usedGb, out double totalGb)
    {
        usedGb = 0;
        totalGb = 0;
        try
        {
            var status = new MEMORYSTATUSEX { dwLength = (uint)Marshal.SizeOf<MEMORYSTATUSEX>() };
            if (GlobalMemoryStatusEx(ref status) && status.ullTotalPhys > 0)
            {
                totalGb = status.ullTotalPhys / (1024.0 * 1024.0 * 1024.0);
                var usedBytes = status.ullTotalPhys >= status.ullAvailPhys ? status.ullTotalPhys - status.ullAvailPhys : 0UL;
                usedGb = usedBytes / (1024.0 * 1024.0 * 1024.0);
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
            const uint hkeyLocalMachine = 0x80000002;
            const int keyRead = 0x20019;
            if (RegOpenKeyExW(new UIntPtr(hkeyLocalMachine), @"HARDWARE\DESCRIPTION\System\CentralProcessor\0", 0, keyRead, out var hKey) == 0)
            {
                try
                {
                    uint type = 0;
                    uint cbData = 512;
                    var buffer = new byte[cbData];
                    if (RegQueryValueExW(hKey, "ProcessorNameString", IntPtr.Zero, ref type, buffer, ref cbData) == 0 && cbData >= 2)
                    {
                        var name = System.Text.Encoding.Unicode.GetString(buffer, 0, (int)cbData).TrimEnd('\0').Trim();
                        if (!string.IsNullOrWhiteSpace(name))
                            return PlatformServices.CollapseSpaces(name);
                    }
                }
                finally
                {
                    RegCloseKey(hKey);
                }
            }
        }
        catch { }

        return L.Format("linuxPlatformServices.CpuThreads", RuntimeInformation.ProcessArchitecture, Environment.ProcessorCount);
    }

    public (int Width, int Height, int RefreshHz) ProbePrimaryDisplayMode()
    {
        try
        {
            var devMode = new DEVMODEW { dmSize = (ushort)Marshal.SizeOf<DEVMODEW>() };
            if (EnumDisplaySettingsW(null, ENUM_CURRENT_SETTINGS, ref devMode))
            {
                var currentHz = devMode.dmDisplayFrequency is >= 30 and <= 360 ? (int)devMode.dmDisplayFrequency : 60;
                var w = devMode.dmPelsWidth > 0 ? (int)devMode.dmPelsWidth : 1920;
                var h = devMode.dmPelsHeight > 0 ? (int)devMode.dmPelsHeight : 1080;
                return (w, h, currentHz);
            }
        }
        catch { }
        return (1920, 1080, 60);
    }

    public IReadOnlyList<DisplayDeviceInfo> ProbeAllDisplays(int fallbackW, int fallbackH, int fallbackHz)
    {
        var results = new List<DisplayDeviceInfo>();
        try
        {
            var idx = 0;
            EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (hMon, _, _, _) =>
            {
                idx++;
                var mi = new MONITORINFOEXW { cbSize = Marshal.SizeOf<MONITORINFOEXW>() };
                if (!GetMonitorInfoW(hMon, ref mi)) return true;

                var isPrimary = (mi.dwFlags & MONITORINFOF_PRIMARY) != 0;
                var w = Math.Max(1, mi.rcMonitor.Right - mi.rcMonitor.Left);
                var h = Math.Max(1, mi.rcMonitor.Bottom - mi.rcMonitor.Top);
                var hz = 60;
                var devMode = new DEVMODEW { dmSize = (ushort)Marshal.SizeOf<DEVMODEW>() };
                if (EnumDisplaySettingsW(mi.szDevice, ENUM_CURRENT_SETTINGS, ref devMode))
                {
                    if (devMode.dmPelsWidth > 0) w = (int)devMode.dmPelsWidth;
                    if (devMode.dmPelsHeight > 0) h = (int)devMode.dmPelsHeight;
                    if (devMode.dmDisplayFrequency is >= 30 and <= 360) hz = (int)devMode.dmDisplayFrequency;
                }

                var scalePct = 100;
                try
                {
                    if (GetDpiForMonitor(hMon, 0, out var dpiX, out _) == 0 && dpiX >= 96)
                        scalePct = (int)Math.Round(dpiX * 100.0 / 96.0);
                }
                catch { }

                results.Add(new DisplayDeviceInfo(L.Format("windowsPlatformServices.Display", idx), w, h, hz, scalePct, isPrimary));
                return true;
            }, IntPtr.Zero);
        }
        catch { }

        if (results.Count == 0)
            results.Add(new DisplayDeviceInfo(L.Get("linuxPlatformServices.Display1"), fallbackW, fallbackH, fallbackHz, 100, IsPrimary: true));

        // Strictly ascending order: 显示器 1, 显示器 2, ... (NEVER push primary to top!)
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
            foreach (var d in DriveInfo.GetDrives())
            {
                try
                {
                    if (!d.IsReady || d.TotalSize <= 0) continue;
                    if (d.DriveType is not (DriveType.Fixed or DriveType.Removable)) continue;

                    var totalGb = d.TotalSize / (1024.0 * 1024.0 * 1024.0);
                    var availGb = d.AvailableFreeSpace / (1024.0 * 1024.0 * 1024.0);
                    var cleanName = d.Name.TrimEnd('\\');
                    if (string.IsNullOrEmpty(cleanName)) cleanName = d.Name;
                    var isApp = !string.IsNullOrEmpty(appRootDrive)
                        && string.Equals(d.Name.TrimEnd('\\'), appRootDrive.TrimEnd('\\'), StringComparison.OrdinalIgnoreCase);
                    list.Add(new StorageDriveInfo(cleanName, availGb, totalGb, isApp));
                }
                catch { }
            }
        }
        catch { }

        if (list.Count == 0 && !string.IsNullOrWhiteSpace(appRootPath))
        {
            try
            {
                var root = Path.GetPathRoot(Path.GetFullPath(appRootPath));
                if (!string.IsNullOrEmpty(root))
                {
                    var d = new DriveInfo(root);
                    if (d.IsReady && d.TotalSize > 0)
                        list.Add(new StorageDriveInfo(root.TrimEnd('\\'), d.AvailableFreeSpace / (1024.0 * 1024.0 * 1024.0), d.TotalSize / (1024.0 * 1024.0 * 1024.0), true));
                }
            }
            catch { }
        }

        // Strictly ascending by drive letter (C:, D:, E:...) — NEVER push current drive to top!
        return list.OrderBy(x => x.Name, StringComparer.OrdinalIgnoreCase).ToList();
    }

    /// <summary>
    /// Windows Task Manager 1:1 CPU sampler using Win32 PDH
    /// "\Processor Information(_Total)\% Processor Utility" + "% Processor Performance",
    /// falling back to GetSystemTimes only if PDH counters are unavailable.
    /// </summary>
    private sealed class WindowsPdhCpuSampler : ISystemCpuSampler
    {
        private const uint PDH_FMT_DOUBLE = 0x00000200;
        private const uint PDH_FMT_NOCAP100 = 0x00008000;
        private const uint PDH_CSTATUS_VALID_DATA = 0x00000000;
        private const uint PDH_CSTATUS_NEW_DATA = 0x00000001;

        private IntPtr _query;
        private IntPtr _utilCounter;
        private IntPtr _perfCounter;
        private bool _pdhReady;
        private bool _hasLastPdh;
        private double _lastPdhCpu;
        private double _lastPdhPerf = 1.0;
        private bool _disposed;

        private ulong _lastIdle;
        private ulong _lastKernel;
        private ulong _lastUser;
        private bool _hasFallbackTimes;

        public WindowsPdhCpuSampler()
        {
            try
            {
                if (PdhOpenQueryW(IntPtr.Zero, IntPtr.Zero, out _query) == 0 && _query != IntPtr.Zero)
                {
                    var rcUtil = PdhAddEnglishCounterW(_query, @"\Processor Information(_Total)\% Processor Utility", IntPtr.Zero, out _utilCounter);
                    if (rcUtil == 0 && _utilCounter != IntPtr.Zero)
                    {
                        _ = PdhAddEnglishCounterW(_query, @"\Processor Information(_Total)\% Processor Performance", IntPtr.Zero, out _perfCounter);
                        _ = PdhCollectQueryData(_query);
                        _pdhReady = true;
                    }
                    else
                    {
                        PdhCloseQuery(_query);
                        _query = IntPtr.Zero;
                    }
                }
            }
            catch
            {
                _pdhReady = false;
            }

            if (!_pdhReady && TryReadFallbackTimes(out var i, out var k, out var u))
            {
                _lastIdle = i;
                _lastKernel = k;
                _lastUser = u;
                _hasFallbackTimes = true;
            }
        }

        public bool TrySampleSystemCpuPercent(out double systemCpuPercent, out double perfScaleFactor)
        {
            systemCpuPercent = _lastPdhCpu;
            perfScaleFactor = _lastPdhPerf;

            if (_pdhReady && !_disposed && _query != IntPtr.Zero)
            {
                try
                {
                    if (PdhCollectQueryData(_query) == 0
                        && PdhGetFormattedCounterValue(_utilCounter, PDH_FMT_DOUBLE | PDH_FMT_NOCAP100, out _, out var utilVal) == 0
                        && utilVal.CStatus is PDH_CSTATUS_VALID_DATA or PDH_CSTATUS_NEW_DATA
                        && double.IsFinite(utilVal.DoubleValue))
                    {
                        systemCpuPercent = Math.Clamp(utilVal.DoubleValue, 0.0, 100.0);

                        if (_perfCounter != IntPtr.Zero
                            && PdhGetFormattedCounterValue(_perfCounter, PDH_FMT_DOUBLE | PDH_FMT_NOCAP100, out _, out var perfVal) == 0
                            && perfVal.CStatus is PDH_CSTATUS_VALID_DATA or PDH_CSTATUS_NEW_DATA
                            && double.IsFinite(perfVal.DoubleValue)
                            && perfVal.DoubleValue is >= 10.0 and <= 400.0)
                        {
                            perfScaleFactor = perfVal.DoubleValue / 100.0;
                        }

                        _lastPdhCpu = systemCpuPercent;
                        _lastPdhPerf = perfScaleFactor;
                        _hasLastPdh = true;
                        return true;
                    }
                }
                catch { }

                // Never degrade to lower GetSystemTimes() readings when PDH is available and merely warming up.
                return _hasLastPdh;
            }

            // Fallback to GetSystemTimes delta only when Win32 PDH counters are unavailable on the host.
            if (TryReadFallbackTimes(out var idle, out var kernel, out var user))
            {
                var ok = false;
                if (_hasFallbackTimes)
                {
                    var dIdle = idle >= _lastIdle ? idle - _lastIdle : 0UL;
                    var dKernel = kernel >= _lastKernel ? kernel - _lastKernel : 0UL;
                    var dUser = user >= _lastUser ? user - _lastUser : 0UL;
                    var total = dKernel + dUser;
                    if (total > 0)
                    {
                        var busy = total >= dIdle ? total - dIdle : 0UL;
                        systemCpuPercent = Math.Clamp((double)busy / total * 100.0, 0.0, 100.0);
                        ok = true;
                    }
                }
                _lastIdle = idle;
                _lastKernel = kernel;
                _lastUser = user;
                _hasFallbackTimes = true;
                return ok;
            }

            return false;
        }

        private static bool TryReadFallbackTimes(out ulong idle, out ulong kernel, out ulong user)
        {
            idle = kernel = user = 0;
            try
            {
                if (GetSystemTimes(out var ftIdle, out var ftKernel, out var ftUser))
                {
                    idle = ((ulong)ftIdle.dwHighDateTime << 32) | ftIdle.dwLowDateTime;
                    kernel = ((ulong)ftKernel.dwHighDateTime << 32) | ftKernel.dwLowDateTime;
                    user = ((ulong)ftUser.dwHighDateTime << 32) | ftUser.dwLowDateTime;
                    return true;
                }
            }
            catch { }
            return false;
        }

        public void Dispose()
        {
            if (_disposed) return;
            _disposed = true;
            if (_query != IntPtr.Zero)
            {
                try { PdhCloseQuery(_query); } catch { }
                _query = IntPtr.Zero;
                _utilCounter = IntPtr.Zero;
                _perfCounter = IntPtr.Zero;
            }
        }
    }

    private const int ENUM_CURRENT_SETTINGS = -1;
    private const uint MONITORINFOF_PRIMARY = 0x00000001;

    private delegate bool MonitorEnumProc(IntPtr hMonitor, IntPtr hdcMonitor, IntPtr lprcMonitor, IntPtr dwData);

    [StructLayout(LayoutKind.Sequential)]
    private struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct FILETIME { public uint dwLowDateTime; public uint dwHighDateTime; }

    [StructLayout(LayoutKind.Sequential)]
    private struct PDH_FMT_COUNTERVALUE
    {
        public uint CStatus;
        public double DoubleValue;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct MONITORINFOEXW
    {
        public int cbSize;
        public RECT rcMonitor;
        public RECT rcWork;
        public uint dwFlags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string szDevice;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MEMORYSTATUSEX
    {
        public uint dwLength;
        public uint dwMemoryLoad;
        public ulong ullTotalPhys;
        public ulong ullAvailPhys;
        public ulong ullTotalPageFile;
        public ulong ullAvailPageFile;
        public ulong ullTotalVirtual;
        public ulong ullAvailVirtual;
        public ulong ullAvailExtendedVirtual;
    }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct DEVMODEW
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string dmDeviceName;
        public ushort dmSpecVersion;
        public ushort dmDriverVersion;
        public ushort dmSize;
        public ushort dmDriverExtra;
        public uint dmFields;
        public int dmPositionX;
        public int dmPositionY;
        public uint dmDisplayOrientation;
        public uint dmDisplayFixedOutput;
        public short dmColor;
        public short dmDuplex;
        public short dmYResolution;
        public short dmTTOption;
        public short dmCollate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string dmFormName;
        public ushort dmLogPixels;
        public uint dmBitsPerPel;
        public uint dmPelsWidth;
        public uint dmPelsHeight;
        public uint dmDisplayFlags;
        public uint dmDisplayFrequency;
        public uint dmICMMethod;
        public uint dmICMIntent;
        public uint dmMediaType;
        public uint dmDitherType;
        public uint dmReserved1;
        public uint dmReserved2;
        public uint dmPanningWidth;
        public uint dmPanningHeight;
    }

    [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
    private static extern uint PdhOpenQueryW(IntPtr szDataSource, IntPtr dwUserData, out IntPtr phQuery);

    [DllImport("pdh.dll", CharSet = CharSet.Unicode)]
    private static extern uint PdhAddEnglishCounterW(IntPtr hQuery, string szFullCounterPath, IntPtr dwUserData, out IntPtr phCounter);

    [DllImport("pdh.dll")]
    private static extern uint PdhCollectQueryData(IntPtr hQuery);

    [DllImport("pdh.dll")]
    private static extern uint PdhGetFormattedCounterValue(IntPtr hCounter, uint dwFormat, out uint lpdwType, out PDH_FMT_COUNTERVALUE pValue);

    [DllImport("pdh.dll")]
    private static extern uint PdhCloseQuery(IntPtr hQuery);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GetSystemTimes(out FILETIME lpIdleTime, out FILETIME lpKernelTime, out FILETIME lpUserTime);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool GlobalMemoryStatusEx(ref MEMORYSTATUSEX lpBuffer);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool EnumDisplaySettingsW(string? lpszDeviceName, int iModeNum, ref DEVMODEW lpDevMode);

    [DllImport("user32.dll")]
    private static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr lprcClip, MonitorEnumProc lpfnEnum, IntPtr dwData);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern bool GetMonitorInfoW(IntPtr hMonitor, ref MONITORINFOEXW lpmi);

    [DllImport("shcore.dll")]
    private static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern int RegOpenKeyExW(UIntPtr hKey, string lpSubKey, int ulOptions, int samDesired, out IntPtr phkResult);

    [DllImport("advapi32.dll", CharSet = CharSet.Unicode)]
    private static extern int RegQueryValueExW(IntPtr hKey, string lpValueName, IntPtr lpReserved, ref uint lpType, byte[] lpData, ref uint lpcbData);

    [DllImport("advapi32.dll")]
    private static extern int RegCloseKey(IntPtr hKey);

    private sealed class WindowsHighResWaiter : IHighResWaiter
    {
        private const uint CreateWaitableTimerHighResolution = 0x00000002;
        private const uint TimerAllAccess = 0x001F0003;
        private IntPtr _timer;

        public WindowsHighResWaiter()
        {
            _timer = CreateWaitableTimerExW(IntPtr.Zero, null, CreateWaitableTimerHighResolution, TimerAllAccess);
            if (_timer == IntPtr.Zero)
                _timer = CreateWaitableTimerExW(IntPtr.Zero, null, 0, TimerAllAccess);
        }

        public void WaitMilliseconds(double milliseconds)
        {
            if (milliseconds <= 0.05) return;
            if (_timer != IntPtr.Zero)
            {
                long dueTime100Ns = -(long)Math.Max(1000.0, milliseconds * 10_000.0);
                if (SetWaitableTimer(_timer, ref dueTime100Ns, 0, IntPtr.Zero, IntPtr.Zero, false))
                {
                    WaitForSingleObject(_timer, 100);
                    return;
                }
            }
            Thread.Sleep(Math.Max(1, (int)Math.Round(milliseconds)));
        }

        public void Dispose()
        {
            var h = Interlocked.Exchange(ref _timer, IntPtr.Zero);
            if (h != IntPtr.Zero) CloseHandle(h);
        }
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateWaitableTimerExW(IntPtr lpTimerAttributes, string? lpTimerName, uint dwFlags, uint dwDesiredAccess);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetWaitableTimer(IntPtr hTimer, ref long pDueTime, int lPeriod, IntPtr pfnCompletionRoutine, IntPtr lpArgToCompletionRoutine, bool fResume);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern uint WaitForSingleObject(IntPtr hHandle, uint dwMilliseconds);

    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr hObject);
}
