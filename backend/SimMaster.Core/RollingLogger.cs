using System.Text;

namespace SimMaster.Core;

public sealed record LogStorageStats(
    int FileCount,
    long TotalBytes,
    string LogDirectory,
    long MaxTotalBytes = RollingLogger.DefaultMaxTotalBytes,
    int RetentionDays = RollingLogger.DefaultRetentionDays);

/// <summary>
/// Unified 4-level rolling file logger:
/// - Format: yyyy-MM-dd HH:mm:ss.fff LEVEL [Category] message
/// - Single file roll: 2 MB (DefaultMaxFileBytes), clamped to MaxTotalBytes when smaller
/// - Unified directory cap: deletes oldest non-active *.log across ALL components (SimMaster and render)
///   when total directory size exceeds MaxTotalBytes (default 10 MB; 0 = unlimited) or age exceeds RetentionDays (default 7).
/// - Error lines are also mirrored to stderr so WinExe/headless sessions never swallow crashes.
/// </summary>
public sealed class RollingLogger : IDisposable
{
    public const long DefaultMaxFileBytes = 2L * 1024L * 1024L;
    public const long DefaultMaxTotalBytes = 10L * 1024L * 1024L;
    public const int DefaultRetentionDays = 7;

    private readonly object _gate = new();
    private readonly long _maxFileBytes;
    private readonly string _componentName;
    private readonly string _filePrefix;
    private long _maxTotalBytes;
    private int _retentionDays;
    private int _fileSequence;
    private string? _stamp;
    private string? _activeFilePath;
    private StreamWriter? _writer;
    private long _currentFileBytes;
    private volatile LogLevel _minLevel;

    private string _graphics = "gpu=pending driver=pending";
    private long _graphicsOffset;
    private const int GraphicsBytes = 192;

    // GPU selection completes after startup. Patch just the reserved field, preserving the timestamp.
    public void SetGraphicsInfo(string gpu, string driver)
    {
        lock (_gate)
        {
            _graphics = $"gpu={gpu} driver={driver}";
            if (_writer?.BaseStream is not FileStream stream) return;
            try
            {
                _writer.Flush();
                RandomAccess.Write(stream.SafeFileHandle, Encoding.UTF8.GetBytes(GraphicsField()), _graphicsOffset);
            }
            catch (IOException) { }
        }
    }

    private string GraphicsField()
    {
        var size = Encoding.UTF8.GetByteCount(_graphics);
        return size <= GraphicsBytes ? _graphics + new string(' ', GraphicsBytes - size)
            : "gpu=see-handshake driver=see-handshake".PadRight(GraphicsBytes);
    }

    public string LogDirectory { get; }

    public LogLevel MinLevel
    {
        get => _minLevel;
        set => _minLevel = value;
    }

    public long MaxTotalBytes
    {
        get => Interlocked.Read(ref _maxTotalBytes);
        set
        {
            var clamped = value <= 0 ? 0L : Math.Max(1024L, value);
            Interlocked.Exchange(ref _maxTotalBytes, clamped);
            PruneOldFiles();
        }
    }

    public int RetentionDays
    {
        get => Volatile.Read(ref _retentionDays);
        set
        {
            var clamped = value <= 0 ? 0 : Math.Clamp(value, 1, 3650);
            Volatile.Write(ref _retentionDays, clamped);
            PruneOldFiles();
        }
    }

    public RollingLogger(
        string logDirectory,
        LogLevel initialLevel = LogLevel.Info,
        long maxFileBytes = DefaultMaxFileBytes,
        long maxTotalBytes = DefaultMaxTotalBytes,
        string componentName = "SimMaster",
        string filePrefix = "SimMaster",
        int retentionDays = DefaultRetentionDays)
    {
        LogDirectory = logDirectory;
        _minLevel = initialLevel;
        _maxFileBytes = Math.Max(1024, maxFileBytes);
        _maxTotalBytes = maxTotalBytes <= 0 ? 0L : Math.Max(1024L, maxTotalBytes);
        _retentionDays = retentionDays <= 0 ? 0 : Math.Clamp(retentionDays, 1, 3650);
        _componentName = string.IsNullOrWhiteSpace(componentName) ? "SimMaster" : componentName;
        _filePrefix = string.IsNullOrWhiteSpace(filePrefix) ? "SimMaster" : filePrefix;

        PruneOldFiles();
    }

    public void Debug(string category, string message) => Write(LogLevel.Debug, category, message);
    public void Info(string category, string message) => Write(LogLevel.Info, category, message);
    public void Warn(string category, string message) => Write(LogLevel.Warn, category, message);
    public void Error(string category, string message, Exception? ex = null) => Write(LogLevel.Error, category, message, ex);

    public void Write(LogLevel level, string category, string message, Exception? ex = null)
    {
        if (level < _minLevel) return;

        var line = FormatLine(level, category, message, ex);
        var byteCount = Encoding.UTF8.GetByteCount(line) + Environment.NewLine.Length;

        if (level >= LogLevel.Error)
        {
            try { Console.Error.WriteLine(line); } catch { }
        }

        lock (_gate)
        {
            try
            {
                EnsureWriterUnlocked(byteCount);
                _writer!.WriteLine(line);
                _writer.Flush();
                _currentFileBytes += byteCount;
            }
            catch
            {
                // Logger must never throw into application flow.
            }
        }
    }

    public LogStorageStats GetStats()
    {
        lock (_gate)
        {
            var cap = Interlocked.Read(ref _maxTotalBytes);
            var days = Volatile.Read(ref _retentionDays);
            if (!Directory.Exists(LogDirectory))
                return new LogStorageStats(0, 0, LogDirectory, cap, days);

            var files = Directory.GetFiles(LogDirectory, "*.log");
            long total = 0;
            foreach (var file in files)
            {
                try { total += new FileInfo(file).Length; } catch { }
            }
            return new LogStorageStats(files.Length, total, LogDirectory, cap, days);
        }
    }

    public int ClearAllLogs()
    {
        lock (_gate)
        {
            CloseWriterUnlocked();
            if (!Directory.Exists(LogDirectory)) return 0;

            var deleted = 0;
            foreach (var file in Directory.GetFiles(LogDirectory, "*.log"))
            {
                try
                {
                    File.Delete(file);
                    deleted++;
                }
                catch
                {
                    // Active log held by another live process cannot be removed; skip cleanly.
                }
            }
            return deleted;
        }
    }

    public void PruneOldFiles()
    {
        lock (_gate)
        {
            PruneOldFilesUnlocked();
        }
    }

    private long EffectiveMaxFileBytesUnlocked()
    {
        var cap = Interlocked.Read(ref _maxTotalBytes);
        return cap > 0 ? Math.Min(_maxFileBytes, cap) : _maxFileBytes;
    }

    private void EnsureWriterUnlocked(int incomingBytes)
    {
        var effectiveMaxFileBytes = EffectiveMaxFileBytesUnlocked();
        if (_writer is not null && _currentFileBytes + incomingBytes > effectiveMaxFileBytes)
            CloseWriterUnlocked();

        if (_writer is not null) return;

        Directory.CreateDirectory(LogDirectory);
        PruneOldFilesUnlocked(reserveBytes: effectiveMaxFileBytes);

        _stamp ??= DateTime.Now.ToString("yyyy-MM-dd_HH-mm-ss", System.Globalization.CultureInfo.InvariantCulture);
        while (true)
        {
            var suffix = ++_fileSequence == 1 ? "" : $"_{_fileSequence:D2}";
            var path = Path.Combine(LogDirectory, $"{_filePrefix}_{_stamp}{suffix}.log");
            try
            {
                var fs = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read);
                _writer = new StreamWriter(fs, new UTF8Encoding(false));
                _activeFilePath = path;
                var prefix = FormatLine(LogLevel.Info, "Startup",
                    $"os={System.Runtime.InteropServices.RuntimeInformation.OSDescription} ", null);
                _graphicsOffset = Encoding.UTF8.GetByteCount(prefix);
                var header = $"{prefix}{GraphicsField()} version={AppVersionInfo.Version}";
                _writer.WriteLine(header);
                _currentFileBytes = Encoding.UTF8.GetByteCount(header) + Environment.NewLine.Length;
                return;
            }
            catch (IOException) when (File.Exists(path)) { }
        }
    }

    private void PruneOldFilesUnlocked(long reserveBytes = 0)
    {
        if (!Directory.Exists(LogDirectory)) return;

        var cap = Interlocked.Read(ref _maxTotalBytes);
        var retentionDays = Volatile.Read(ref _retentionDays);
        if (cap <= 0 && retentionDays <= 0) return;

        var files = new DirectoryInfo(LogDirectory)
            .GetFiles("*.log")
            .OrderBy(f => f.LastWriteTimeUtc)
            .ThenBy(f => f.Name, StringComparer.Ordinal)
            .ToList();

        // 1. Time-based retention pruning (when enabled)
        if (retentionDays > 0)
        {
            var cutoffUtc = DateTime.UtcNow.AddDays(-retentionDays);
            for (var i = files.Count - 1; i >= 0; i--)
            {
                var f = files[i];
                if (_activeFilePath is not null && string.Equals(f.FullName, _activeFilePath, StringComparison.OrdinalIgnoreCase))
                    continue;
                try
                {
                    if (f.LastWriteTimeUtc < cutoffUtc)
                    {
                        f.Delete();
                        files.RemoveAt(i);
                    }
                }
                catch { }
            }
        }

        if (cap <= 0) return;
        var targetCap = Math.Max(0, cap - Math.Min(reserveBytes, cap / 2));

        long total = 0;
        var sizes = new Dictionary<string, long>(StringComparer.OrdinalIgnoreCase);
        foreach (var f in files)
        {
            try
            {
                var len = f.Length;
                sizes[f.FullName] = len;
                total += len;
            }
            catch
            {
            }
        }

        if (total <= targetCap) return;

        foreach (var f in files)
        {
            if (total <= targetCap) break;
            if (_activeFilePath is not null && string.Equals(f.FullName, _activeFilePath, StringComparison.OrdinalIgnoreCase))
                continue;

            try
            {
                f.Delete();
                if (sizes.TryGetValue(f.FullName, out var sz)) total = Math.Max(0, total - sz);
            }
            catch
            {
                // Held open by another active process (e.g. render active log); skip and delete next oldest.
            }
        }
    }

    private void CloseWriterUnlocked()
    {
        try { _writer?.Dispose(); }
        catch { }
        finally
        {
            _writer = null;
            _activeFilePath = null;
            _currentFileBytes = 0;
        }
    }

    private static string FormatLevelPadded(LogLevel level) => level switch
    {
        LogLevel.Error => "ERROR",
        LogLevel.Warn => "WARN ",
        LogLevel.Info => "INFO ",
        LogLevel.Debug => "DEBUG",
        _ => "INFO "
    };

    private string FormatLine(LogLevel level, string category, string message, Exception? ex)
    {
        var ts = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff");
        var lvl = FormatLevelPadded(level);
        var cat = string.IsNullOrWhiteSpace(category) ? _componentName : category;
        return ex is null
            ? $"{ts} {lvl} [{cat}] {message}"
            : $"{ts} {lvl} [{cat}] {message} | {ex.GetType().Name}: {ex.Message}";
    }

    public void Dispose()
    {
        lock (_gate)
        {
            CloseWriterUnlocked();
        }
    }
}
