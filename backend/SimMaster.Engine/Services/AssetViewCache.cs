using SimMaster.Core;

namespace SimMaster.Engine.Services;

/// <summary>Keep immutable views alive while HIL or a retiring renderer may still hold a path.
/// One directory lock protects this host's generations from other local engine instances.</summary>
internal sealed class AssetViewCache(string root)
{
    private sealed record View(AssetSlotPaths Assets, HashSet<string> Hashes);
    private readonly Dictionary<string, View> _views = [];
    private readonly string _session = Path.Combine(root, "session-" + Guid.NewGuid().ToString("N"));
    private FileStream? _lifetime;

    public string CreateDirectory()
    {
        if (_lifetime is null)
        {
            Directory.CreateDirectory(_session);
            _lifetime = new FileStream(Path.Combine(_session, "owner.lock"), FileMode.CreateNew, FileAccess.Write, FileShare.None);
            foreach (var dir in Directory.EnumerateDirectories(root, "session-*"))
            {
                if (dir == _session || !Guid.TryParseExact(Path.GetFileName(dir)[8..], "N", out _)
                    || new DirectoryInfo(dir).LinkTarget != null) continue;
                var marker = Path.Combine(dir, "owner.lock");
                if (!File.Exists(marker)) continue;
                try
                {
                    // An exclusive open succeeds only once the old process has released its handle.
                    using (new FileStream(marker, FileMode.Open, FileAccess.ReadWrite, FileShare.None)) { }
                    Directory.Delete(dir, true);
                }
                catch (IOException) { /* another host owns this view or is reaping it */ }
                catch (UnauthorizedAccessException) { /* a different user owns this view */ }
            }
        }
        return Directory.CreateDirectory(Path.Combine(_session, Guid.NewGuid().ToString("N"))).FullName;
    }

    // All dictionary accesses are serialized by AssetBlobStore's publication lock.
    public void Remember(string key, AssetSlotPaths assets, AssetEntry[] files) =>
        _views[key] = new(assets, files.Select(f => f.Sha256).ToHashSet());

    public AssetSlotPaths? Find(string key) =>
        _views.TryGetValue(key, out var view) && File.Exists(view.Assets.AssetManifestPath) ? view.Assets : null;

    public void Invalidate(ICollection<string> missing)
    {
        if (missing.Count == 0) return;
        foreach (var pair in _views)
            if (pair.Value.Hashes.Overlaps(missing)) _views.Remove(pair.Key);
    }

    public void Release(Action<string> warn)
    {
        if (_lifetime is null) return;
        _lifetime.Dispose();
        try { Directory.Delete(_session, true); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            warn($"Could not remove an expired asset view ({ex.GetType().Name}).");
        }
    }
}
