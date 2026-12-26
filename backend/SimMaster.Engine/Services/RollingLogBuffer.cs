using System.Text;

namespace SimMaster.Engine.Services;

/// <summary>
/// Thread-safe bounded rolling log buffer used to collect Engine, Renode, and render logs
/// for diagnostics and logs.bundleRequest without unbounded memory growth.
/// </summary>
public sealed class RollingLogBuffer
{
    private readonly object _gate = new();
    private readonly Queue<string> _lines;
    private readonly int _maxLines;

    public RollingLogBuffer(int maxLines = 2000)
    {
        _maxLines = Math.Max(64, maxLines);
        _lines = new Queue<string>(Math.Min(_maxLines, 256));
    }

    public int Count
    {
        get
        {
            lock (_gate) return _lines.Count;
        }
    }

    public void Append(string line)
    {
        if (string.IsNullOrEmpty(line)) return;
        lock (_gate)
        {
            if (_lines.Count >= _maxLines)
                _lines.Dequeue();
            _lines.Enqueue(line);
        }
    }

    public void AppendFormatted(string level, string category, string message)
    {
        var ts = DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss.fff");
        var lvl = (level ?? "INFO").Trim().ToUpperInvariant() switch
        {
            "ERROR" => "ERROR",
            "WARN" or "WARNING" => "WARN ",
            "INFO" => "INFO ",
            "DEBUG" => "DEBUG",
            var other => other.PadRight(5)
        };
        var cat = string.IsNullOrWhiteSpace(category) ? "ENGINE" : category;
        Append($"{ts} {lvl} [{cat}] {message}");
    }

    public string SnapshotText(int maxTailChars = 512 * 1024)
    {
        string[] copy;
        lock (_gate)
        {
            if (_lines.Count == 0) return string.Empty;
            copy = _lines.ToArray();
        }

        var sb = new StringBuilder();
        foreach (var line in copy)
            sb.AppendLine(line);

        if (sb.Length <= maxTailChars)
            return sb.ToString();

        return sb.ToString(sb.Length - maxTailChars, maxTailChars);
    }

    public static string ReadLatestLogFileTail(string logDirectory, string searchPattern, int maxBytes = 256 * 1024)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(logDirectory) || !Directory.Exists(logDirectory))
                return string.Empty;

            var latest = new DirectoryInfo(logDirectory)
                .GetFiles(searchPattern)
                .OrderByDescending(f => f.LastWriteTimeUtc)
                .FirstOrDefault();

            if (latest is null || !latest.Exists)
                return string.Empty;

            using var fs = new FileStream(latest.FullName, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var length = fs.Length;
            var toRead = (int)Math.Min(length, Math.Max(1024, maxBytes));
            if (length > toRead)
                fs.Seek(length - toRead, SeekOrigin.Begin);

            var buf = new byte[toRead];
            var totalRead = 0;
            while (totalRead < toRead)
            {
                var n = fs.Read(buf, totalRead, toRead - totalRead);
                if (n <= 0) break;
                totalRead += n;
            }
            return Encoding.UTF8.GetString(buf, 0, totalRead);
        }
        catch
        {
            return string.Empty;
        }
    }
}
