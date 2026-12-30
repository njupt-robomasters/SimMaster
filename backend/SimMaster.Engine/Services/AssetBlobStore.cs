using System.IO.Compression;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text.Json;
using System.Xml;
using SimMaster.Core;

namespace SimMaster.Engine.Services;

internal sealed record AssetEntry(string Path, string Sha256, long Size);
internal sealed record AssetPlan(AssetEntry[] Files);
internal sealed record AssetDelta(string[] Missing, bool Local, bool Ready);

/// <summary>Verified content store. Publication switches all consumers to a completed immutable view.</summary>
internal sealed class AssetBlobStore
{
    internal const int MaxBlob = 25 * 1024 * 1024;
    internal const int MaxArchive = 128 * 1024 * 1024;
    private const int MaxAssets = 2048;
    private const long MaxPlan = 512L * 1024 * 1024;
    private readonly string _blobs;
    private readonly AssetViewCache _views;
    private readonly AssetSlotPaths? _local;
    private readonly SemaphoreSlim _publish = new(1, 1);
    private readonly Action<AssetSlotPaths> _apply;
    private readonly object _gate = new();
    private Dictionary<string, long> _planned = [];
    private string? _active;
    private string? _pending;
    private bool _overridden;
    internal bool Local => _local != null;
    internal bool Overridden { get { lock (_gate) return _overridden; } }

    internal void ReleaseViews(Action<string> warn) => _views.Release(warn);

    internal AssetBlobStore(string cache, AssetSlotPaths? local, Action<AssetSlotPaths> apply)
    {
        _blobs = Path.Combine(cache, "blobs");
        _views = new AssetViewCache(Path.Combine(cache, "asset-views"));
        _local = local;
        _apply = apply;
    }

    internal static bool ValidDigest(string? hash) =>
        hash is { Length: 64 } && hash.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static void CheckPath(string? path, bool archiveMember = false)
    {
        if (string.IsNullOrWhiteSpace(path) || path.Length > 260
            || path.Any(c => !(char.IsAsciiLetterOrDigit(c) || c is '_' or '-' or '/' or '.')))
            throw new InvalidDataException("Invalid asset path.");
        var parts = path.Split('/');
        foreach (var part in parts)
        {
            var stem = part.Split('.')[0].ToUpperInvariant();
            if (part.Length is 0 or > 128 || part.StartsWith('.') || part.EndsWith('.')
                || stem is "CON" or "PRN" or "AUX" or "NUL"
                || (stem.Length == 4 && (stem.StartsWith("COM") || stem.StartsWith("LPT")) && char.IsDigit(stem[3])))
                throw new InvalidDataException("Invalid path segment.");
        }
        if (!archiveMember && path != "manifest.json" && (parts.Length < 2
            || parts[0] is not ("arenas" or "environments" or "robots" or "textures" or "images" or "i18n" or "imports")))
            throw new InvalidDataException("Unknown asset directory.");
        if (!archiveMember && parts[0] == "imports" && parts.Length == 2 && path.EndsWith(".zip", StringComparison.Ordinal))
            return;
        if (parts[0] == "imports" || Path.GetExtension(path).ToLowerInvariant() is not
            (".json" or ".xml" or ".glb" or ".webp" or ".png" or ".jpg" or ".hdr" or ".stl" or ".obj"
            or ".elf" or ".bin" or ".svg" or ".txt" or ".md"))
            throw new InvalidDataException("Unknown asset format.");
    }

    private AssetEntry[] Validate(AssetPlan plan)
    {
        if (plan.Files is not { Length: <= MaxAssets } || !Local && !plan.Files.Any(f => f?.Path == "manifest.json"))
            throw new InvalidDataException("Invalid file count.");
        long total = 0;
        var paths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        var sizes = new Dictionary<string, long>();
        foreach (var file in plan.Files)
        {
            if (file is null) throw new InvalidDataException("Missing asset.");
            CheckPath(file.Path);
            var zip = file.Path.StartsWith("imports/", StringComparison.Ordinal);
            if (zip && !RobotPackageValidator.IsIdentifier(Path.GetFileNameWithoutExtension(file.Path)))
                throw new InvalidDataException("Invalid robot id.");
            if (!paths.Add(file.Path) || !ValidDigest(file.Sha256) || file.Size < 1 || file.Size > (zip ? MaxArchive : MaxBlob)
                || (total += file.Size) > MaxPlan
                || sizes.TryGetValue(file.Sha256, out var size) && size != file.Size)
                throw new InvalidDataException("Invalid asset declaration.");
            sizes[file.Sha256] = file.Size;
        }
        return plan.Files.Where(f => !Local || f.Path.StartsWith("imports/", StringComparison.Ordinal))
            .OrderBy(f => f.Path, StringComparer.Ordinal).ToArray();
    }

    private static string Fingerprint(AssetEntry[] files) =>
        Convert.ToHexString(SHA256.HashData(JsonSerializer.SerializeToUtf8Bytes(files))).ToLowerInvariant();

    private async Task<bool> HasAsync(AssetEntry file, CancellationToken ct)
    {
        var blob = Path.Combine(_blobs, file.Sha256);
        var info = new FileInfo(blob);
        if (!info.Exists || info.Length != file.Size || info.LinkTarget != null) return false;
        await using var stream = new FileStream(blob, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete, 65536, true);
        var digest = await SHA256.HashDataAsync(stream, ct);
        return digest.AsSpan().SequenceEqual(Convert.FromHexString(file.Sha256));
    }

    internal async Task<AssetDelta> PlanAsync(AssetPlan plan, Func<bool> authorized, CancellationToken ct)
    {
        var files = Validate(plan);
        var key = Fingerprint(files);
        var missing = new Dictionary<string, long>();
        foreach (var file in files.DistinctBy(f => f.Sha256))
            if (!await HasAsync(file, ct)) missing[file.Sha256] = file.Size;
        lock (_gate)
        {
            ct.ThrowIfCancellationRequested();
            if (!authorized()) throw new UnauthorizedAccessException();
            _pending = key;
            _planned = missing;
            // Replacing a broken blob does not repair hard links in the existing view.
            // Require a new publication even if the uploader reconnects after PUT.
            _views.Invalidate(missing.Keys);
            bool ready = Local && !_overridden && files.Length == 0 || _active == key && _views.Find(key) != null;
            return new(missing.Keys.ToArray(), Local, missing.Count == 0 && ready);
        }
    }

    internal async Task PutAsync(string hash, long? length, Stream content, Func<bool> authorized, CancellationToken ct)
    {
        long expected;
        lock (_gate)
            if (!ValidDigest(hash) || !_planned.TryGetValue(hash, out expected) || length.HasValue && expected != length.Value)
                throw new InvalidDataException("Unexpected blob or size.");
        Directory.CreateDirectory(_blobs);
        var temp = Path.Combine(_blobs, Guid.NewGuid().ToString("N") + ".part");
        try
        {
            await using (var output = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536, true))
            {
                using var sha = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
                await CopyExactlyAsync(content, output, expected, sha, ct);
                if (!sha.GetHashAndReset().AsSpan().SequenceEqual(Convert.FromHexString(hash)))
                    throw new InvalidDataException("Blob SHA-256 mismatch.");
            }
            if (!authorized()) throw new UnauthorizedAccessException();
            File.Move(temp, Path.Combine(_blobs, hash), overwrite: true);
        }
        finally { File.Delete(temp); }
    }

    private static async Task CopyExactlyAsync(Stream from, Stream to, long expected, IncrementalHash? hash, CancellationToken ct)
    {
        var buffer = new byte[65536];
        int count;
        while ((count = await from.ReadAsync(buffer, ct)) > 0)
        {
            if ((expected -= count) < 0) throw new InvalidDataException("Blob exceeds declared size.");
            hash?.AppendData(buffer, 0, count);
            await to.WriteAsync(buffer.AsMemory(0, count), ct);
        }
        if (expected != 0) throw new InvalidDataException("Truncated blob.");
    }

    // CAS files and views normally live on the same volume. FAT or a separate local asset volume may need copies.
    [DllImport("libc", EntryPoint = "link")]
    private static extern int Link(string source, string target);
    [DllImport("kernel32.dll", EntryPoint = "CreateHardLinkW", CharSet = CharSet.Unicode)]
    private static extern bool CreateHardLink(string target, string source, IntPtr reserved);

    private static void Project(string source, string target)
    {
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        if (!(OperatingSystem.IsWindows() ? CreateHardLink(target, source, IntPtr.Zero) : Link(source, target) == 0))
            File.Copy(source, target);
    }

    private static async Task<long> ExtractRobotAsync(string source, string root, string profile, long remaining, CancellationToken ct)
    {
        using var zip = ZipFile.OpenRead(source);
        if (zip.Entries.Count is 0 or > 256) throw new InvalidDataException("Invalid robot archive.");
        var files = zip.Entries.Where(e => !e.FullName.EndsWith('/')).ToArray();
        foreach (var entry in zip.Entries)
        {
            var name = entry.FullName;
            // A discarded wrapper folder may contain Unicode and spaces. No wrapper
            // or directory entry is materialized before strict relative file checks.
            if (name.Length > 512 || name.Contains('\\') || name.Contains(':') || name.Any(char.IsControl)
                || name.TrimEnd('/').Split('/').Any(part => part is "" or "." or "..")
                || ((entry.ExternalAttributes >> 16) & 0xF000) == 0xA000)
                throw new InvalidDataException("Unsafe archive member.");
        }
        var manifests = files.Where(e => e.FullName == "robot.json" || e.FullName.EndsWith("/robot.json", StringComparison.Ordinal)).ToArray();
        if (manifests.Length != 1) throw new InvalidDataException("Expected a single robot.json.");
        var manifest = manifests[0];
        string prefix = manifest.FullName[..^"robot.json".Length];
        var target = Path.Combine(root, "robots", profile);
        if (Directory.Exists(target)) throw new InvalidDataException("Duplicate robot profile.");
        var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
        long total = 0;
        foreach (var entry in files)
        {
            if (!entry.FullName.StartsWith(prefix, StringComparison.Ordinal)
                || (total += entry.Length) > Math.Min(remaining, MaxArchive) || entry.Length > MaxBlob)
                throw new InvalidDataException("Invalid archive member.");
            var relative = entry.FullName[prefix.Length..];
            CheckPath(relative, true);
            if (!seen.Add(relative)) throw new InvalidDataException("Duplicate archive member.");
            var path = Path.Combine(target, relative);
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            await using var stream = entry.Open();
            await using var output = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None, 65536, true);
            await CopyExactlyAsync(stream, output, entry.Length, null, ct);
        }
        return total;
    }

    private static void ValidateView(string root)
    {
        using var manifest = JsonDocument.Parse(File.ReadAllBytes(Path.Combine(root, "manifest.json")));
        if (manifest.RootElement.ValueKind != JsonValueKind.Object || !manifest.RootElement.TryGetProperty("files", out var files) || files.ValueKind != JsonValueKind.Array)
            throw new InvalidDataException("Invalid manifest.");
        foreach (var xml in Directory.EnumerateFiles(root, "*.xml", SearchOption.AllDirectories))
        {
            using var reader = XmlReader.Create(xml, new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null });
            while (reader.Read())
            {
                if (reader.NodeType != XmlNodeType.Element) continue;
                foreach (var key in new[] { "file", "meshdir", "texturedir", "assetdir" })
                {
                    if (reader.GetAttribute(key) is not { Length: > 0 } name) continue;
                    if (Path.IsPathRooted(name) || name.Contains(':') || name.Contains('\\') || name.Split('/').Contains(".."))
                        throw new InvalidDataException("Unsafe asset reference.");
                }
            }
        }
        var robots = Path.Combine(root, "robots");
        if (Directory.Exists(robots))
            foreach (var folder in Directory.EnumerateDirectories(robots))
                RobotPackageValidator.Load(Path.Combine(folder, "robot.json"));
    }

    internal async Task CommitAsync(AssetPlan plan, Func<bool> authorized, CancellationToken ct)
    {
        var files = Validate(plan);
        var key = Fingerprint(files);
        await _publish.WaitAsync(ct);
        try
        {
            lock (_gate)
                if (key != _pending) throw new InvalidDataException("Asset plan changed.");
            foreach (var file in files.DistinctBy(f => f.Sha256))
                if (!await HasAsync(file, ct)) throw new InvalidDataException("Missing or invalid blob.");
            if (!authorized()) throw new UnauthorizedAccessException();
            if (files.Length == 0 && _local != null)
            {
                Publish(_local, false);
                return;
            }
            var archives = files.Where(f => f.Path.StartsWith("imports/", StringComparison.Ordinal)).ToArray();
            lock (_gate)
            {
                if (_views.Find(key) is { } existing)
                {
                    Publish(existing, archives.Length != 0);
                    return;
                }
            }
            var view = _views.CreateDirectory();
            try
            {
                var overrides = archives.Select(f => "robots/" + Path.GetFileNameWithoutExtension(f.Path) + "/").ToArray();
                bool Replaced(string path)
                {
                    foreach (var prefix in overrides)
                    {
                        if (path.StartsWith(prefix, StringComparison.Ordinal)) return true;
                        if (path.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
                            throw new InvalidDataException("Robot id differs only by case.");
                    }
                    return false;
                }
                if (_local?.AssetsRootDir is { } local)
                {
                    var options = new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint };
                    foreach (var file in Directory.EnumerateFiles(local, "*", options))
                    {
                        var relative = Path.GetRelativePath(local, file);
                        if (!relative.StartsWith("audio" + Path.DirectorySeparatorChar, StringComparison.Ordinal)
                            && !Replaced(relative.Replace(Path.DirectorySeparatorChar, '/')))
                            Project(file, Path.Combine(view, relative));
                    }
                }
                foreach (var file in files)
                {
                    ct.ThrowIfCancellationRequested();
                    var blob = Path.Combine(_blobs, file.Sha256);
                    if (!file.Path.StartsWith("imports/", StringComparison.Ordinal) && !Replaced(file.Path))
                        Project(blob, Path.Combine(view, file.Path));
                }
                var remaining = MaxPlan - files.Except(archives).Sum(f => f.Size);
                foreach (var file in archives)
                    remaining -= await ExtractRobotAsync(Path.Combine(_blobs, file.Sha256), view, Path.GetFileNameWithoutExtension(file.Path), remaining, ct);
                ValidateView(view);
                Publish(AssetSlotLocator.FromRoot(view), archives.Length != 0);
            }
            catch
            {
                Directory.Delete(view, true);
                throw;
            }
        }
        finally { _publish.Release(); }

        void Publish(AssetSlotPaths assets, bool overridden)
        {
            lock (_gate)
            {
                ct.ThrowIfCancellationRequested();
                if (!authorized()) throw new UnauthorizedAccessException();
                if (key != _pending) throw new InvalidDataException("Asset plan changed.");
                _apply(assets);
                _active = key;
                if (assets != _local) _views.Remember(key, assets, files);
                _overridden = overridden;
            }
        }
    }
}
