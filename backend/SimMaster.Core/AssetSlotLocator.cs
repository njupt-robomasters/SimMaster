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
    string? WheelLegRobotJsonPath = null,
    string? WheelLegRobotXmlPath = null,
    string? DefaultVenueGlbPath = null,
    string? DefaultVenueEnvHdrPath = null,
    string? I18nDir = null,
    string? ArenaManifestPath = null)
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
                var xml = Path.Combine(dir, "physics", "arena.xml");
                if (File.Exists(xml)) return xml;
            }
        }
        if (!string.IsNullOrWhiteSpace(AssetsRootDir))
        {
            var xml = Path.Combine(AssetsRootDir, "arenas", ArenaMapMetadata.GetArenaIdString(map), "physics", "arena.xml");
            if (File.Exists(xml)) return xml;
        }
        return null;
    }
}

public static class AssetSlotLocator
{
    public static AssetSlotPaths Discover(string? startDirectory = null)
    {
        var baseDir = startDirectory ?? AppContext.BaseDirectory;
        var appRoot = UserDataPaths.ResolvePublishRoot(baseDir);
        var repoRoot = FindRepoRoot(baseDir);
        var overrideAssetsDir = Environment.GetEnvironmentVariable("SIMMASTER_ASSETS_DIR");

        string? assetsRoot = null;
        foreach (var root in EnumerateAssetRoots(appRoot, baseDir, repoRoot, overrideAssetsDir))
        {
            if (Directory.Exists(root)) { assetsRoot = root; break; }
        }

        string? FindFirstFile(params string[] relativePaths)
        {
            foreach (var root in EnumerateAssetRoots(appRoot, baseDir, repoRoot, overrideAssetsDir))
            {
                foreach (var rel in relativePaths)
                {
                    var full = Path.Combine(root, rel);
                    if (File.Exists(full)) return full;
                }
            }
            return null;
        }

        string? FindFirstDir(params string[] relativePaths)
        {
            foreach (var root in EnumerateAssetRoots(appRoot, baseDir, repoRoot, overrideAssetsDir))
            {
                foreach (var rel in relativePaths)
                {
                    var full = Path.Combine(root, rel);
                    if (Directory.Exists(full)) return full;
                }
            }
            return null;
        }

        var arenaManifestPath = FindFirstFile(Path.Combine("arenas", "manifest.json"));
        var i18nDir = FindFirstDir("i18n");

        var fieldGlb = FindFirstFile(Path.Combine("arenas", "rmuc2027_7v7", "field.glb"));
        var rmucMinimap = FindFirstFile(Path.Combine("arenas", "rmuc2027_7v7", "minimap.png"));
        var rmul3v3Glb = FindFirstFile(Path.Combine("arenas", "rmul2027_3v3", "field.glb"));
        var rmul1v1Glb = FindFirstFile(Path.Combine("arenas", "rmul2027_1v1", "field.glb"));
        var labFlatGlb = FindFirstFile(Path.Combine("arenas", "lab_flat", "field.glb"));
        var rmul3v3Minimap = FindFirstFile(Path.Combine("arenas", "rmul2027_3v3", "minimap.png"));
        var rmul1v1Minimap = FindFirstFile(Path.Combine("arenas", "rmul2027_1v1", "minimap.png"));
        var labFlatMinimap = FindFirstFile(Path.Combine("arenas", "lab_flat", "minimap.png"));

        var defaultVenueGlb = FindFirstFile(Path.Combine("venues", "default_studio", "venue.glb"));
        var defaultVenueHdr = FindFirstFile(Path.Combine("venues", "default_studio", "env.hdr"));

        var bgm = FindFirstFile(Path.Combine("audio", "robot_heart.mp3"), Path.Combine("audio", "robot_heart.wav"));
        var prepTrack = FindFirstFile(Path.Combine("audio", "prep_3min.mp3"), Path.Combine("audio", "prep_3min.wav"));
        var startCue = FindFirstFile(Path.Combine("audio", "countdown_5s.mp3"), Path.Combine("audio", "countdown_5s.wav"));
        var battleTrack = FindFirstFile(Path.Combine("audio", "match_loop.mp3"), Path.Combine("audio", "match_loop.wav"));
        var finishCue = FindFirstFile(Path.Combine("audio", "match_end.mp3"), Path.Combine("audio", "match_end.wav"));

        var emblem = FindFirstFile(Path.Combine("images", "brand", "emblem.png"));
        var wordmark = FindFirstFile(Path.Combine("images", "brand", "wordmark.png"));

        var robotIconsDir = FindFirstDir(Path.Combine("images", "icons"));
        var wheelLegRobotJson = FindFirstFile(Path.Combine("robots", RobotVehicleCatalog.DefaultPackageId, "robot.json"));
        var wheelLegRobotXml = FindFirstFile(Path.Combine("robots", RobotVehicleCatalog.DefaultPackageId, "physics", "robot.xml"));

        return new AssetSlotPaths(
            RepoRoot: repoRoot,
            AssetsRootDir: assetsRoot,
            Rmuc2027FieldGlbPath: fieldGlb,
            BgmTrackPath: bgm,
            MatchPrepTrackPath: prepTrack,
            MatchStartCuePath: startCue,
            MatchBattleTrackPath: battleTrack,
            MatchFinishCuePath: finishCue,
            EmblemMarkPath: emblem,
            BrandWordmarkPath: wordmark,
            RobotIconsDir: robotIconsDir,
            Rmuc2027MinimapTopPath: rmucMinimap,
            Rmul3v3FieldGlbPath: rmul3v3Glb,
            Rmul1v1FieldGlbPath: rmul1v1Glb,
            LabFlatFieldGlbPath: labFlatGlb,
            Rmul3v3MinimapTopPath: rmul3v3Minimap,
            Rmul1v1MinimapTopPath: rmul1v1Minimap,
            LabFlatMinimapTopPath: labFlatMinimap,
            WheelLegRobotJsonPath: wheelLegRobotJson,
            WheelLegRobotXmlPath: wheelLegRobotXml,
            DefaultVenueGlbPath: defaultVenueGlb,
            DefaultVenueEnvHdrPath: defaultVenueHdr,
            I18nDir: i18nDir,
            ArenaManifestPath: arenaManifestPath)
        {
            Vt13Faceplate = FindFirstFile(Path.Combine("images", "ui", "vt13.svg")),
            RobotRoots = EnumerateAssetRoots(appRoot, baseDir, repoRoot, overrideAssetsDir)
                .Select(root => Path.GetFullPath(Path.Combine(root, "robots")))
                .Distinct().Where(Directory.Exists).ToArray()
        };
    }

    private static IEnumerable<string> EnumerateAssetRoots(string appRoot, string baseDir, string? repoRoot, string? overrideAssetsDir)
    {
        if (!string.IsNullOrWhiteSpace(overrideAssetsDir) && Directory.Exists(overrideAssetsDir))
            yield return overrideAssetsDir;

        yield return Path.Combine(appRoot, "assets");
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
