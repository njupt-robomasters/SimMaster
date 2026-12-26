using System.Diagnostics;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace SimMaster.Core;

public sealed record CacheManifestEntry(
    [property: JsonPropertyName("category")] string Category,
    [property: JsonPropertyName("relativePath")] string RelativePath,
    [property: JsonPropertyName("sourceSha256")] string SourceSha256,
    [property: JsonPropertyName("engineVersion")] string EngineVersion,
    [property: JsonPropertyName("driverFingerprint")] string DriverFingerprint,
    [property: JsonPropertyName("updatedUtc")] string UpdatedUtc,
    [property: JsonPropertyName("sizeBytes")] long SizeBytes)
{
    [JsonPropertyName("fileSha256")]
    [JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)]
    public string? FileSha256 { get; init; }

    // Native render keeps backend-specific fields such as hardwareFingerprint and updatedEpochSec.
    [JsonExtensionData]
    public Dictionary<string, JsonElement>? AdditionalFields { get; init; }
}

public sealed class CacheManifestDocument
{
    [JsonPropertyName("schemaVersion")]
    public int SchemaVersion { get; set; } = 1;

    [JsonPropertyName("entries")]
    public Dictionary<string, CacheManifestEntry> Entries { get; set; } = new(StringComparer.Ordinal);
}

/// <summary>
/// Unified derived-data cache manifest store (cache/manifest.json).
/// Keeps derived caches (GPU PSO/shader binaries under cache/shaders/, MuJoCo .mjb under cache/physics/)
/// in their standard native formats while storing source SHA-256, engine version, and hardware/driver fingerprints
/// in a single manifest so deleting cache/ always regenerates cleanly without mutating read-only assets/.
/// </summary>
public sealed class CacheManifestStore
{
    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        WriteIndented = true,
        PropertyNameCaseInsensitive = true
    };

    public string CacheDir { get; }
    public string ManifestPath { get; }

    private readonly TimeSpan _lockTimeout;

    public CacheManifestStore(string cacheDir, TimeSpan? lockTimeout = null)
    {
        if (string.IsNullOrWhiteSpace(cacheDir))
            throw new ArgumentException("Cache directory cannot be empty.", nameof(cacheDir));
        CacheDir = Path.GetFullPath(cacheDir);
        _lockTimeout = lockTimeout ?? TimeSpan.FromSeconds(10);
        ManifestPath = Path.Combine(CacheDir, "manifest.json");
        CleanupTemporaryFiles();
    }

    // FileShare.None matches native render's exclusive sharing on Windows and flock on Unix.
    private FileStream AcquireLock()
    {
        Directory.CreateDirectory(CacheDir);
        var path = Path.Combine(CacheDir, ".manifest.lock");
        var started = Stopwatch.StartNew();
        while (true)
        {
            try { return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None); }
            catch (IOException) when (started.Elapsed < _lockTimeout) { Thread.Sleep(5); }
        }
    }

    private void CleanupTemporaryFiles()
    {
        if (!Directory.Exists(CacheDir)) return;
        try
        {
            using var guard = AcquireLock();
            foreach (var dir in new[] { CacheDir, Path.Combine(CacheDir, "physics"), Path.Combine(CacheDir, "shaders") })
            {
                if (!Directory.Exists(dir) || File.GetAttributes(dir).HasFlag(FileAttributes.ReparsePoint)) continue;
                foreach (var path in Directory.EnumerateFiles(dir, "*.tmp"))
                {
                    if (!HasLiveWriter(path)) File.Delete(path);
                }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }

    private static bool HasLiveWriter(string path)
    {
        // Native: name.pid.tmp. Managed: name.pid.guid.tmp. Legacy MJB: name.guid.tmp.
        var parts = Path.GetFileName(path).Split('.');
        var index = parts.Length - 2;
        if (index > 0 && Guid.TryParseExact(parts[index], "N", out _)) index--;
        if (index < 0 || !int.TryParse(parts[index], out var pid) || pid <= 0) return false;
        try
        {
            using var process = Process.GetProcessById(pid);
            return !process.HasExited;
        }
        catch (ArgumentException) { return false; }
        catch (System.ComponentModel.Win32Exception) { return true; }
    }

    public string ResolveCacheFilePath(string relativePath)
    {
        var norm = relativePath.Replace('\\', '/').TrimStart('/');
        return Path.GetFullPath(Path.Combine(CacheDir, norm.Replace('/', Path.DirectorySeparatorChar)));
    }

    public CacheManifestDocument Load()
    {
        using (AcquireLock())
        {
            return LoadUnlocked();
        }
    }

    public bool TryGetValidEntry(
        string entryKey,
        string expectedSourceSha256,
        string expectedEngineVersion,
        string expectedDriverFingerprint,
        out string fullCachePath,
        out CacheManifestEntry? entry) =>
        TryReadEntry(entryKey, expectedSourceSha256, expectedEngineVersion, expectedDriverFingerprint,
            out fullCachePath, out entry, out _);

    public bool TryReadEntry(string entryKey, string expectedSourceSha256, string expectedEngineVersion,
        string expectedDriverFingerprint, out string fullCachePath, out CacheManifestEntry? entry, out byte[] bytes)
    {
        bytes = [];
        fullCachePath = string.Empty;
        entry = null;
        using var guard = AcquireLock();
        if (!LoadUnlocked().Entries.TryGetValue(entryKey, out var found) || found is null
            || !string.Equals(found.SourceSha256, expectedSourceSha256, StringComparison.OrdinalIgnoreCase)
            || found.EngineVersion != expectedEngineVersion || found.DriverFingerprint != expectedDriverFingerprint
            || string.IsNullOrWhiteSpace(found.RelativePath)) return false;

        var candidate = ResolveCacheFilePath(found.RelativePath);
        var fi = new FileInfo(candidate);
        if (!fi.Exists || fi.Length <= 0 || (found.SizeBytes > 0 && fi.Length != found.SizeBytes)) return false;
        var data = File.ReadAllBytes(candidate);
        if (entryKey.StartsWith("physics/", StringComparison.Ordinal) && !string.Equals(found.FileSha256,
            ComputeBytesSha256(data), StringComparison.OrdinalIgnoreCase)) return false;
        bytes = data;
        fullCachePath = candidate;
        entry = found;
        return true;
    }

    public void RecordEntry(
        string entryKey,
        string category,
        string relativePath,
        string sourceSha256,
        string engineVersion,
        string driverFingerprint,
        long? sizeBytesOverride = null,
        byte[]? payload = null)
    {
        using (AcquireLock())
        {
            Directory.CreateDirectory(CacheDir);
            var normRel = relativePath.Replace('\\', '/').TrimStart('/');
            var fullPath = ResolveCacheFilePath(normRel);
            if (payload is not null) WriteAtomic(fullPath, payload);
            var sizeBytes = sizeBytesOverride ?? (File.Exists(fullPath) ? new FileInfo(fullPath).Length : 0L);

            var doc = LoadUnlocked();
            doc.SchemaVersion = 1;
            doc.Entries[entryKey] = new CacheManifestEntry(
                Category: category,
                RelativePath: normRel,
                SourceSha256: sourceSha256,
                EngineVersion: engineVersion,
                DriverFingerprint: driverFingerprint,
                UpdatedUtc: DateTimeOffset.UtcNow.ToString("O"),
                SizeBytes: sizeBytes)
            {
                FileSha256 = category == "physics" ? ComputeFileSha256(fullPath) : null
            };
            SaveUnlocked(doc);
        }
    }

    public bool RemoveEntry(string entryKey)
    {
        using (AcquireLock())
        {
            var doc = LoadUnlocked();
            if (!doc.Entries.Remove(entryKey)) return false;
            SaveUnlocked(doc);
            return true;
        }
    }

    public static string ComputeFileSha256(string filePath)
    {
        using var stream = File.OpenRead(filePath);
        var hash = SHA256.HashData(stream);
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    public static string ComputeBytesSha256(ReadOnlySpan<byte> data)
    {
        var hash = SHA256.HashData(data);
        return Convert.ToHexString(hash).ToLowerInvariant();
    }

    /// <summary>
    /// Computes a deterministic SHA-256 fingerprint across a set of source files (e.g. arena.xml + referenced mesh files).
    /// </summary>
    public static string ComputeFilesSha256(IEnumerable<string> filePaths, string? baseRootDir = null)
    {
        var normalized = filePaths
            .Where(p => !string.IsNullOrWhiteSpace(p) && File.Exists(p))
            .Select(Path.GetFullPath)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(p => p, StringComparer.OrdinalIgnoreCase)
            .ToList();

        using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var nl = new byte[] { (byte)'\n' };
        foreach (var path in normalized)
        {
            var label = !string.IsNullOrWhiteSpace(baseRootDir)
                ? Path.GetRelativePath(baseRootDir, path).Replace('\\', '/').ToLowerInvariant()
                : Path.GetFileName(path).ToLowerInvariant();
            sha.AppendData(Encoding.UTF8.GetBytes(label));
            sha.AppendData(nl);

            using var fs = File.OpenRead(path);
            var buf = new byte[65536];
            int read;
            while ((read = fs.Read(buf, 0, buf.Length)) > 0)
                sha.AppendData(buf, 0, read);
            sha.AppendData(nl);
        }
        return Convert.ToHexString(sha.GetHashAndReset()).ToLowerInvariant();
    }

    private CacheManifestDocument LoadUnlocked()
    {
        try
        {
            if (!File.Exists(ManifestPath))
                return new CacheManifestDocument();
            var text = File.ReadAllText(ManifestPath);
            var parsed = JsonSerializer.Deserialize<CacheManifestDocument>(text, JsonOpts);
            if (parsed is not null)
            {
                parsed.Entries ??= new Dictionary<string, CacheManifestEntry>(StringComparer.Ordinal);
                return parsed;
            }
        }
        catch (JsonException)
        {
            // Corrupted manifest is safely discarded and regenerated on demand.
        }
        return new CacheManifestDocument();
    }

    private void SaveUnlocked(CacheManifestDocument doc)
    {
        WriteAtomic(ManifestPath, JsonSerializer.SerializeToUtf8Bytes(doc, JsonOpts));
    }

    private static void WriteAtomic(string path, byte[] bytes)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        var tmp = path + $".{Environment.ProcessId}.{Guid.NewGuid():N}.tmp";
        try
        {
            using (var stream = new FileStream(tmp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                stream.Write(bytes);
                stream.Flush(flushToDisk: true);
            }
            File.Move(tmp, path, overwrite: true);
        }
        finally
        {
            try { if (File.Exists(tmp)) File.Delete(tmp); } catch { }
        }
    }
}
