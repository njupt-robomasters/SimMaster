using System.Buffers.Binary;
using System.Text;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Physics;

namespace SimMaster.Engine.Services;

/// <summary>
/// Discovers shared assets (manifest.json, arenas, robots, environments)
/// and native render asset compatibility.
/// Catalog-driven robot resolution without hardcoded profile IDs.
/// </summary>
public static class EngineAssetLocator
{
    public const string RootAssetManifestFileName = AssetSlotLocator.RootAssetManifestFileName;

    public static AssetSlotPaths DiscoverAssets(string? explicitAssetsDir)
    {
        if (!string.IsNullOrWhiteSpace(explicitAssetsDir))
            return BuildAssetSlotPaths(explicitAssetsDir);

        return AssetSlotLocator.Discover();
    }

    public static AssetSlotPaths BuildAssetSlotPaths(string assetsRootDir) => AssetSlotLocator.FromRoot(assetsRootDir);

    public static IReadOnlyList<RobotPackageDescriptor> EnumerateRobotDescriptors(AssetSlotPaths assets)
    {
        var catalog = RobotVehicleCatalog.For(assets);
        if (catalog.Vehicles.Count > 0)
            return catalog.Vehicles.Select(v => v.Descriptor).ToArray();

        var byId = new Dictionary<string, RobotPackageDescriptor>(StringComparer.OrdinalIgnoreCase);
        var roots = new List<string>();
        if (!string.IsNullOrWhiteSpace(assets.AssetsRootDir))
            roots.Add(Path.Combine(assets.AssetsRootDir, "robots"));
        roots.AddRange(assets.RobotRoots);

        foreach (var root in roots.Distinct(StringComparer.OrdinalIgnoreCase))
        {
            if (!Directory.Exists(root)) continue;
            foreach (var dir in Directory.EnumerateDirectories(root).OrderBy(d => d, StringComparer.Ordinal))
            {
                var robotJson = Path.Combine(dir, "robot.json");
                if (!File.Exists(robotJson)) continue;
                try
                {
                    var desc = HilRobotManifestLoader.Load(robotJson);
                    byId.TryAdd(desc.ProfileId, desc);
                }
                catch { }
            }
        }

        return byId.Values
            .OrderBy(d => d.SortOrder)
            .ThenBy(d => d.ProfileId, StringComparer.Ordinal)
            .ToArray();
    }

    public static string ResolveDefaultProfileId(AssetSlotPaths assets)
    {
        var descriptors = EnumerateRobotDescriptors(assets);
        return descriptors.Count > 0 ? descriptors[0].ProfileId : RobotVehicleCatalog.DefaultPackageId;
    }

    public static RobotPackageDescriptor ResolveRobotDescriptor(AssetSlotPaths assets, string? profileId)
    {
        var resolvedId = string.IsNullOrWhiteSpace(profileId) ? ResolveDefaultProfileId(assets) : profileId.Trim();
        try
        {
            return RobotVehicleCatalog.For(assets).Get(resolvedId).Descriptor;
        }
        catch
        {
            return HilRobotManifestLoader.LoadFromAssets(assets, resolvedId);
        }
    }

    internal static bool HasWebCompressedGlbExtensions(string? glbPath)
    {
        if (string.IsNullOrWhiteSpace(glbPath) || !File.Exists(glbPath))
            return false;

        try
        {
            using var fs = new FileStream(glbPath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            Span<byte> header = stackalloc byte[20];
            if (fs.Read(header) < 20) return false;
            if (BinaryPrimitives.ReadUInt32LittleEndian(header[..4]) != 0x46546C67u) return false; // "glTF"
            uint jsonLength = BinaryPrimitives.ReadUInt32LittleEndian(header.Slice(12, 4));
            uint chunkType = BinaryPrimitives.ReadUInt32LittleEndian(header.Slice(16, 4));
            if (chunkType != 0x4E4F534Au || jsonLength == 0 || jsonLength > 4 * 1024 * 1024) return false;

            var jsonBytes = new byte[jsonLength];
            int read = fs.Read(jsonBytes, 0, (int)jsonLength);
            if (read <= 0) return false;

            using var doc = JsonDocument.Parse(jsonBytes.AsMemory(0, read));
            if (!doc.RootElement.TryGetProperty("extensionsRequired", out var req) || req.ValueKind != JsonValueKind.Array)
                return false;

            foreach (var item in req.EnumerateArray())
            {
                var ext = item.GetString();
                if (string.Equals(ext, "EXT_meshopt_compression", StringComparison.Ordinal)
                    || string.Equals(ext, "EXT_texture_webp", StringComparison.Ordinal))
                {
                    return true;
                }
            }
        }
        catch { }

        return false;
    }
}
