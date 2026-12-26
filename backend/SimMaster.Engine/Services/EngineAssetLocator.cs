using System.Buffers.Binary;
using System.Text;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Physics;

namespace SimMaster.Engine.Services;

/// <summary>
/// Discovers shared assets (manifest.json, arenas, robots, venues), portable Renode runtime,
/// built frontend web distribution directory, and SimRender native asset compatibility.
/// Catalog-driven robot resolution without hardcoded profile IDs.
/// </summary>
public static class EngineAssetLocator
{
    public const string RootAssetManifestFileName = "manifest.json";

    public static AssetSlotPaths DiscoverAssets(string? explicitAssetsDir)
    {
        if (!string.IsNullOrWhiteSpace(explicitAssetsDir) && Directory.Exists(explicitAssetsDir))
            return BuildAssetSlotPaths(Path.GetFullPath(explicitAssetsDir));

        return AssetSlotLocator.Discover();
    }

    public static AssetSlotPaths BuildAssetSlotPaths(string assetsRootDir)
    {
        var root = Path.GetFullPath(assetsRootDir);
        var robotsDir = Path.Combine(root, "robots");
        return new AssetSlotPaths(
            RepoRoot: Directory.GetParent(root)?.FullName,
            AssetsRootDir: root,
            Rmuc2027FieldGlbPath: ExistingFile(root, "arenas", "rmuc2027_7v7", "field.glb"),
            BgmTrackPath: ExistingFile(root, "audio", "robot_heart.mp3") ?? ExistingFile(root, "audio", "robot_heart.wav"),
            MatchPrepTrackPath: ExistingFile(root, "audio", "prep_3min.mp3") ?? ExistingFile(root, "audio", "prep_3min.wav"),
            MatchStartCuePath: ExistingFile(root, "audio", "countdown_5s.mp3") ?? ExistingFile(root, "audio", "countdown_5s.wav"),
            MatchBattleTrackPath: ExistingFile(root, "audio", "match_loop.mp3") ?? ExistingFile(root, "audio", "match_loop.wav"),
            MatchFinishCuePath: ExistingFile(root, "audio", "match_end.mp3") ?? ExistingFile(root, "audio", "match_end.wav"),
            EmblemMarkPath: ExistingFile(root, "images", "brand", "emblem.png"),
            BrandWordmarkPath: ExistingFile(root, "images", "brand", "wordmark.png"),
            RobotIconsDir: ExistingDir(root, "images", "icons"),
            Rmuc2027MinimapTopPath: ExistingFile(root, "arenas", "rmuc2027_7v7", "minimap.png"),
            Rmul3v3FieldGlbPath: ExistingFile(root, "arenas", "rmul2027_3v3", "field.glb"),
            Rmul1v1FieldGlbPath: ExistingFile(root, "arenas", "rmul2027_1v1", "field.glb"),
            LabFlatFieldGlbPath: ExistingFile(root, "arenas", "lab_flat", "field.glb"),
            Rmul3v3MinimapTopPath: ExistingFile(root, "arenas", "rmul2027_3v3", "minimap.png"),
            Rmul1v1MinimapTopPath: ExistingFile(root, "arenas", "rmul2027_1v1", "minimap.png"),
            LabFlatMinimapTopPath: ExistingFile(root, "arenas", "lab_flat", "minimap.png"),
            DefaultVenueGlbPath: ExistingFile(root, "venues", "default_studio", "venue.glb"),
            DefaultVenueEnvHdrPath: ExistingFile(root, "venues", "default_studio", "env.hdr"),
            I18nDir: ExistingDir(root, "i18n"),
            ArenaManifestPath: ExistingFile(root, "arenas", "manifest.json"),
            AssetManifestPath: ExistingFile(root, RootAssetManifestFileName))
        {
            Vt13Faceplate = ExistingFile(root, "images", "ui", "vt13.svg"),
            RobotRoots = Directory.Exists(robotsDir) ? [robotsDir] : []
        };
    }

    public static string? DiscoverRenodeDir(string? explicitRenodeDir, string appRoot, string? repoRoot)
    {
        var exe = PlatformServices.Executable("renode");
        var platform = PlatformServices.Name;
        if (!string.IsNullOrWhiteSpace(explicitRenodeDir))
            return File.Exists(Path.Combine(explicitRenodeDir, exe)) ? Path.GetFullPath(explicitRenodeDir) : null;

        var candidates = new List<string>
        {
            Path.Combine(appRoot, "runtime", "renode")
        };
        if (!string.IsNullOrWhiteSpace(repoRoot))
        {
            candidates.Add(Path.Combine(repoRoot, "build", platform, "out", "runtime", "renode"));
            var parent = Directory.GetParent(repoRoot)?.FullName;
            if (!string.IsNullOrWhiteSpace(parent))
                candidates.Add(Path.Combine(parent, "SimMaster", "build", platform, "out", "runtime", "renode"));
            candidates.Add(Path.Combine(repoRoot, "tools", platform, "renode"));
            if (!string.IsNullOrWhiteSpace(parent))
                candidates.Add(Path.Combine(parent, "SimMaster", "tools", platform, "renode"));
        }

        string? fallbackBare = null;
        foreach (var dir in candidates)
        {
            if (string.IsNullOrWhiteSpace(dir) || !File.Exists(Path.Combine(dir, exe))) continue;
            var full = Path.GetFullPath(dir);
            if (File.Exists(Path.Combine(full, "f407.repl")))
                return full;
            fallbackBare ??= full;
        }
        return fallbackBare;
    }

    public static string? DiscoverWebDistDir(string? explicitWebDistDir, string appRoot, string? repoRoot)
    {
        var candidates = new List<string>();
        if (!string.IsNullOrWhiteSpace(explicitWebDistDir)) candidates.Add(explicitWebDistDir);
        candidates.Add(Path.Combine(appRoot, "app", "web"));
        candidates.Add(Path.Combine(appRoot, "dist-web"));
        if (!string.IsNullOrWhiteSpace(repoRoot))
        {
            candidates.Add(Path.Combine(repoRoot, "web", "dist"));
            candidates.Add(Path.Combine(repoRoot, "tmp", "preview", "web"));
            candidates.Add(Path.Combine(repoRoot, "dist-web"));
        }

        foreach (var dir in candidates)
        {
            if (!string.IsNullOrWhiteSpace(dir) && Directory.Exists(dir))
                return Path.GetFullPath(dir);
        }
        return null;
    }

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

    /// <summary>
    /// Selects a safe asset source for native SimRender (which parses GLB via cgltf without
    /// EXT_meshopt_compression or EXT_texture_webp decoding). Logs a clean diagnostic if only
    /// web-compressed GLBs are present alongside SimRender.
    /// </summary>
    public static AssetSlotPaths ResolveSimRenderAssets(
        AssetSlotPaths primaryAssets,
        bool simRenderAvailable,
        Action<string, string> logInfo,
        Action<string, string> logWarn,
        string? appRootDir = null,
        string? simRenderExecutablePath = null)
    {
        var overrideDir = Environment.GetEnvironmentVariable("SIMMASTER_SIMRENDER_ASSETS_DIR");
        if (!string.IsNullOrWhiteSpace(overrideDir) && Directory.Exists(overrideDir))
        {
            var custom = BuildAssetSlotPaths(overrideDir);
            logInfo("SIMRENDER", $"Using explicit SimRender assets directory: {custom.AssetsRootDir}");
            return custom;
        }

        var probeGlb = primaryAssets.Rmuc2027FieldGlbPath ?? primaryAssets.LabFlatFieldGlbPath;
        if (!HasWebCompressedGlbExtensions(probeGlb))
            return primaryAssets;

        var nativeCandidates = new List<string>();
        void AddCandidate(string? dir)
        {
            if (string.IsNullOrWhiteSpace(dir)) return;
            try
            {
                var full = Path.GetFullPath(dir);
                if (!nativeCandidates.Contains(full, StringComparer.OrdinalIgnoreCase))
                    nativeCandidates.Add(full);
            }
            catch { }
        }

        if (!string.IsNullOrWhiteSpace(simRenderExecutablePath))
        {
            var renderExeDir = Path.GetDirectoryName(simRenderExecutablePath);
            if (!string.IsNullOrWhiteSpace(renderExeDir))
                AddCandidate(Path.Combine(renderExeDir, "assets"));
        }

        if (!string.IsNullOrWhiteSpace(AppContext.BaseDirectory))
        {
            var exeDir = AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            AddCandidate(Path.Combine(exeDir, "assets"));
            AddCandidate(Path.Combine(exeDir, "..", "render", "assets"));
            AddCandidate(Path.Combine(exeDir, "..", "..", "runtime", "render", "assets"));
        }

        if (!string.IsNullOrWhiteSpace(appRootDir))
        {
            AddCandidate(Path.Combine(appRootDir, "runtime", "render", "assets"));
            AddCandidate(Path.Combine(appRootDir, "app", "web", "assets-native"));
        }

        var walkStart = primaryAssets.AssetsRootDir ?? primaryAssets.RepoRoot;
        if (!string.IsNullOrWhiteSpace(walkStart))
        {
            var cur = new DirectoryInfo(walkStart);
            for (int depth = 0; depth < 4 && cur is not null; depth++, cur = cur.Parent)
            {
                AddCandidate(Path.Combine(cur.FullName, "assets-native"));
                AddCandidate(Path.Combine(cur.FullName, "runtime", "render", "assets"));
                AddCandidate(Path.Combine(cur.FullName, "render", "assets"));
            }
        }

        if (!string.IsNullOrWhiteSpace(primaryAssets.RepoRoot))
        {
            AddCandidate(Path.Combine(primaryAssets.RepoRoot, "assets-native"));
            var parent = Directory.GetParent(primaryAssets.RepoRoot)?.FullName;
            if (!string.IsNullOrWhiteSpace(parent))
                AddCandidate(Path.Combine(parent, "SimMaster", "assets"));
        }

        foreach (var candidate in nativeCandidates)
        {
            if (!Directory.Exists(candidate)) continue;
            var candidateField = ExistingFile(candidate, "arenas", "rmuc2027_7v7", "field.glb")
                ?? ExistingFile(candidate, "arenas", "lab_flat", "field.glb");
            if (candidateField is not null && !HasWebCompressedGlbExtensions(candidateField))
            {
                var nativeAssets = BuildAssetSlotPaths(candidate);
                logInfo("SIMRENDER", $"Selected uncompressed native assets for SimRender: {nativeAssets.AssetsRootDir}");
                return nativeAssets;
            }
        }

        var message = $"Primary assets ({primaryAssets.AssetsRootDir ?? "<unresolved>"}) contain web-compressed GLBs (EXT_meshopt_compression/EXT_texture_webp) and no uncompressed native asset directory was detected alongside them. Set SIMMASTER_SIMRENDER_ASSETS_DIR if launching native SimRender.";
        if (simRenderAvailable)
            logWarn("SIMRENDER", message);
        else
            logInfo("SIMRENDER", message);

        return primaryAssets;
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

    private static string? ExistingFile(string root, params string[] parts)
    {
        var full = Path.Combine(new[] { root }.Concat(parts).ToArray());
        return File.Exists(full) ? full : null;
    }

    private static string? ExistingDir(string root, params string[] parts)
    {
        var full = Path.Combine(new[] { root }.Concat(parts).ToArray());
        return Directory.Exists(full) ? full : null;
    }
}
