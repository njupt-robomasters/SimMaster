using System.Diagnostics;

namespace SimMaster.Sensors;

public readonly record struct SerialRateSample(
    string Board,
    string Name,
    bool Open,
    long TotalToBoard,
    long TotalFromBoard,
    double ToBoardBytesPerSec,
    double FromBoardBytesPerSec);

public readonly record struct LidarRateSample(
    long TotalPoints,
    long TotalImu,
    double PointHz,
    double ImuHz);

/// <summary>Headless sliding-window traffic rate meter for USB CDC serial and MID-360 UDP packets.</summary>
public sealed class SensorTrafficMeter
{
    private readonly double windowSeconds;
    private readonly Dictionary<string, Queue<(double TimeSec, long FromBoard, long ToBoard)>> serialWindows = new(StringComparer.Ordinal);
    private readonly Queue<(double TimeSec, long Points, long Imu)> lidarWindow = new();
    private double lastNowSec;

    public SensorTrafficMeter(double windowSeconds = 1.0)
    {
        this.windowSeconds = Math.Clamp(windowSeconds, 0.2, 5.0);
    }

    public static double NowSeconds() => Stopwatch.GetTimestamp() / (double)Stopwatch.Frequency;

    public void Reset()
    {
        serialWindows.Clear();
        lidarWindow.Clear();
        lastNowSec = 0;
    }

    public IReadOnlyList<SerialRateSample> UpdateSerial(IReadOnlyList<SerialActivity> activity, double? nowSec = null)
    {
        double now = nowSec ?? NowSeconds();
        if (now < lastNowSec) Reset();
        lastNowSec = now;
        if (activity.Count == 0)
        {
            serialWindows.Clear();
            return [];
        }

        var activeKeys = new HashSet<string>(StringComparer.Ordinal);
        var result = new SerialRateSample[activity.Count];
        for (int i = 0; i < activity.Count; i++)
        {
            var item = activity[i];
            var key = $"{item.Board}:{item.Name}";
            activeKeys.Add(key);
            if (!serialWindows.TryGetValue(key, out var queue))
            {
                queue = new Queue<(double, long, long)>();
                serialWindows[key] = queue;
            }
            if (queue.Count > 0)
            {
                var last = queue.Last();
                // Counter reset (device remounted/restarted) clears history cleanly.
                if (item.FromBoard < last.FromBoard || item.ToBoard < last.ToBoard)
                    queue.Clear();
            }
            queue.Enqueue((now, item.FromBoard, item.ToBoard));
            while (queue.Count > 2 && now - queue.Peek().TimeSec > windowSeconds)
                queue.Dequeue();

            double fromRate = 0, toRate = 0;
            if (queue.Count >= 2)
            {
                var oldest = queue.Peek();
                double dt = now - oldest.TimeSec;
                if (dt >= 0.05)
                {
                    fromRate = Math.Max(0, (item.FromBoard - oldest.FromBoard) / dt);
                    toRate = Math.Max(0, (item.ToBoard - oldest.ToBoard) / dt);
                }
            }
            result[i] = new SerialRateSample(item.Board, item.Name, item.Open, item.ToBoard, item.FromBoard, toRate, fromRate);
        }

        if (serialWindows.Count != activeKeys.Count)
        {
            foreach (var stale in serialWindows.Keys.Where(k => !activeKeys.Contains(k)).ToArray())
                serialWindows.Remove(stale);
        }
        return result;
    }

    public LidarRateSample UpdateLidar(long totalPoints, long totalImu, bool active, double? nowSec = null)
    {
        if (!active)
        {
            lidarWindow.Clear();
            return new LidarRateSample(0, 0, 0, 0);
        }
        double now = nowSec ?? NowSeconds();
        if (now < lastNowSec) lidarWindow.Clear();
        lastNowSec = now;
        if (lidarWindow.Count > 0)
        {
            var last = lidarWindow.Last();
            if (totalPoints < last.Points || totalImu < last.Imu)
                lidarWindow.Clear();
        }
        lidarWindow.Enqueue((now, totalPoints, totalImu));
        while (lidarWindow.Count > 2 && now - lidarWindow.Peek().TimeSec > windowSeconds)
            lidarWindow.Dequeue();

        double ptHz = 0, imuHz = 0;
        if (lidarWindow.Count >= 2)
        {
            var oldest = lidarWindow.Peek();
            double dt = now - oldest.TimeSec;
            if (dt >= 0.05)
            {
                ptHz = Math.Max(0, (totalPoints - oldest.Points) / dt);
                imuHz = Math.Max(0, (totalImu - oldest.Imu) / dt);
            }
        }
        return new LidarRateSample(totalPoints, totalImu, ptHz, imuHz);
    }

    public static string FormatBytesPerSec(double bytesPerSec)
    {
        if (!double.IsFinite(bytesPerSec) || bytesPerSec <= 0.5) return "0 B/s";
        if (bytesPerSec < 1024) return $"{Math.Round(bytesPerSec):0} B/s";
        if (bytesPerSec < 1024 * 1024) return $"{bytesPerSec / 1024.0:0.0} KB/s";
        return $"{bytesPerSec / (1024.0 * 1024.0):0.00} MB/s";
    }

    public static string FormatBytesTotal(long bytes)
    {
        if (bytes <= 0) return "0 B";
        if (bytes < 1024) return $"{bytes} B";
        if (bytes < 1024 * 1024) return $"{bytes / 1024.0:0.0} KB";
        return $"{bytes / (1024.0 * 1024.0):0.00} MB";
    }
}
