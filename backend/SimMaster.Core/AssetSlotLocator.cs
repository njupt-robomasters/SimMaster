namespace SimMaster.Core;

public sealed record AssetSlotPaths(
    string? RepoRoot,
    string? AssetsRootDir,
    string? Rmuc2027FieldGlbPath,
    string? BgmTrackPath,
    string? MatchPrepTrackPath,
    string? MatchStartCuePath,
    string? MatchBattleTrackPath,
    string? MatchFinishCuePath,
    string? EmblemMarkPath,
    string? BrandWordmarkPath,
    string? RobotIconsDir,
    string? Rmuc2027MinimapTopPath = null,
    string? Rmul3v3FieldGlbPath = null,
    string? Rmul1v1FieldGlbPath = null,
    string? LabFlatFieldGlbPath = null,
    string? Rmul3v3MinimapTopPath = null,
    string? Rmul1v1MinimapTopPath = null,
    string? LabFlatMinimapTopPath = null,
    string? DefaultVenueGlbPath = null,
    string? DefaultVenueEnvHdrPath = null,
    string? I18nDir = null,
    string? ArenaManifestPath = null,
    string? AssetManifestPath = null)
{
    public IReadOnlyList<string> RobotRoots { get; init; } = [];
    public string? Vt13Faceplate { get; init; }

    public string? GetArenaFieldGlbPath(ArenaMapId map) => map switch
    {
        ArenaMapId.Arena3v3 => Rmul3v3FieldGlbPath,
        ArenaMapId.Arena1v1 => Rmul1v1FieldGlbPath,
        ArenaMapId.LabFlat => LabFlatFieldGlbPath,
        _ => Rmuc2027FieldGlbPath
    };

    public string? GetArenaMinimapTopPath(ArenaMapId map) => map switch
    {
        ArenaMapId.Arena3v3 => Rmul3v3MinimapTopPath,
        ArenaMapId.Arena1v1 => Rmul1v1MinimapTopPath,
        ArenaMapId.LabFlat => LabFlatMinimapTopPath,
        _ => Rmuc2027MinimapTopPath
    };

    public string? GetArenaPhysicsXmlPath(ArenaMapId map)
    {
        var fieldGlb = GetArenaFieldGlbPath(map);
        if (!string.IsNullOrWhiteSpace(fieldGlb))
        {
            var dir = Path.GetDirectoryName(fieldGlb);
            if (!string.IsNullOrWhiteSpace(dir))
            {
                var xml = Path.Combine(dir, "physics", "mujoco.xml");
                if (File.Exists(xml)) return xml;
            }
        }
        if (!string.IsNullOrWhiteSpace(AssetsRootDir))
        {
            var xml = Path.Combine(AssetsRootDir, "arenas", ArenaMapMetadata.GetArenaIdString(map), "physics", "mujoco.xml");
            if (File.Exists(xml)) return xml;
        }
        return null;
    }
}

public static class AssetSlotLocator
{
    public const string RootAssetManifestFileName = "manifest.json";

    public static AssetSlotPaths FromRoot(string assetsRootDir)
    {
        var root = Path.GetFullPath(assetsRootDir);
        return Resolve(Directory.GetParent(root)?.FullName, root, [root]);
    }

    public static AssetSlotPaths Discover(string? startDirectory = null)
    {
        var baseDir = startDirectory ?? AppContext.BaseDirectory;
        var appRoot = UserDataPaths.ResolvePublishRoot(baseDir);
        var repoRoot = FindRepoRoot(baseDir);
        var overrideAssetsDir = Environment.GetEnvironmentVariable("SIMMASTER_ASSETS_DIR");

        var roots = EnumerateAssetRoots(appRoot, baseDir, repoRoot, overrideAssetsDir)
            .Where(Directory.Exists).Distinct().ToArray();
        return Resolve(repoRoot, roots.FirstOrDefault(), roots);
    }

    private static AssetSlotPaths Resolve(string? repoRoot, string? assetsRoot, string[] roots)
    {
        string? FindFirstFile(params string[] relativePaths)
        {
            foreach (var root in roots)
            {
                foreach (var rel in relativePaths)
                {
                    var full = Path.Combine(root, rel);
                    if (File.Exists(full)) return full;
                }
            }
            return null;
        }

        string? FindFirstDir(string relativePath) =>
            roots.Select(root => Path.Combine(root, relativePath)).FirstOrDefault(Directory.Exists);
        string? ArenaFile(ArenaMapId map, string name) =>
            FindFirstFile(Path.Combine("arenas", ArenaMapMetadata.GetArenaIdString(map), name));
        string? Track(string name) => FindFirstFile(
            Path.Combine("audio", "bgm", name + ".mp3"), Path.Combine("audio", "bgm", name + ".wav"));
        var manifest = FindFirstFile(RootAssetManifestFileName);
        var studio = Path.Combine("environments", "default_studio");

        return new AssetSlotPaths(
            RepoRoot: repoRoot,
            AssetsRootDir: assetsRoot,
            Rmuc2027FieldGlbPath: ArenaFile(ArenaMapId.Arena7v7, "field.glb"),
            BgmTrackPath: Track("robot_heart"),
            MatchPrepTrackPath: Track("prep_3min"),
            MatchStartCuePath: Track("countdown_5s"),
            MatchBattleTrackPath: Track("match_loop"),
            MatchFinishCuePath: Track("match_end"),
            EmblemMarkPath: FindFirstFile(Path.Combine("images", "brand", "emblem.png")),
            BrandWordmarkPath: FindFirstFile(Path.Combine("images", "brand", "wordmark-white.svg")),
            RobotIconsDir: FindFirstDir(Path.Combine("images", "ui", "icons")),
            Rmuc2027MinimapTopPath: ArenaFile(ArenaMapId.Arena7v7, "minimap.png"),
            Rmul3v3FieldGlbPath: ArenaFile(ArenaMapId.Arena3v3, "field.glb"),
            Rmul1v1FieldGlbPath: ArenaFile(ArenaMapId.Arena1v1, "field.glb"),
            LabFlatFieldGlbPath: ArenaFile(ArenaMapId.LabFlat, "field.glb"),
            Rmul3v3MinimapTopPath: ArenaFile(ArenaMapId.Arena3v3, "minimap.png"),
            Rmul1v1MinimapTopPath: ArenaFile(ArenaMapId.Arena1v1, "minimap.png"),
            LabFlatMinimapTopPath: ArenaFile(ArenaMapId.LabFlat, "minimap.png"),
            DefaultVenueGlbPath: FindFirstFile(Path.Combine(studio, "stadium.glb")),
            DefaultVenueEnvHdrPath: FindFirstFile(Path.Combine(studio, "env.hdr")),
            I18nDir: FindFirstDir("i18n"),
            ArenaManifestPath: manifest,
            AssetManifestPath: manifest)
        {
            Vt13Faceplate = FindFirstFile(Path.Combine("images", "ui", "vt13.svg")),
            RobotRoots = roots
                .Select(root => Path.GetFullPath(Path.Combine(root, "robots")))
                .Distinct().Where(Directory.Exists).ToArray()
        };
    }

    private static IEnumerable<string> EnumerateAssetRoots(string appRoot, string baseDir, string? repoRoot, string? overrideAssetsDir)
    {
        if (!string.IsNullOrWhiteSpace(overrideAssetsDir) && Directory.Exists(overrideAssetsDir))
            yield return overrideAssetsDir;

        yield return Path.Combine(appRoot, "assets");
        yield return Path.Combine(appRoot, "app", "web", "assets");
        if (!string.Equals(appRoot, baseDir, StringComparison.OrdinalIgnoreCase))
            yield return Path.Combine(baseDir, "assets");
        if (!string.IsNullOrEmpty(repoRoot))
            yield return Path.Combine(repoRoot, "assets");
    }

    public static string? FindRepoRoot(string startDirectory)
    {
        try
        {
            var dir = new DirectoryInfo(startDirectory);
            for (var depth = 0; depth < 12 && dir is not null; depth++)
            {
                if (File.Exists(Path.Combine(dir.FullName, "SimMaster.sln"))
                    || File.Exists(Path.Combine(dir.FullName, "AGENTS.md")))
                {
                    return dir.FullName;
                }
                dir = dir.Parent;
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
        {
            Console.Error.WriteLine($"[Warn][Assets] {startDirectory}: {error.Message}");
        }
        return null;
    }
}
