using System.Runtime.InteropServices;
using SimMaster.Core.Platform;
namespace SimMaster.Core;

/// <summary>
/// Resolves green sibling-directory paths for SimMaster (zero OS AppData/XDG pollution, read-only assets/).
/// Standalone packages keep render beside the host and all writable state under user_data/.
/// CLI overrides:
/// - --config-dir redirects settings.json (and defaults logs/ and cache/ under config-dir for clean test isolation)
/// - --log-dir overrides logs/ independently
/// - --cache-dir overrides derived cache/ independently (shaders/ PSO cache, physics/ .mjb cache, manifest.json)
/// </summary>
public sealed record UserDataPaths(
    string AppRootDir,
    string ConfigDir,
    string SettingsFilePath,
    string LogsDir,
    string? RenderExecutablePath,
    bool IsCustomConfigOverride,
    bool IsCustomLogOverride,
    string CacheDir = "",
    bool IsCustomCacheOverride = false)
{
    public string ShaderCacheDir => Path.Combine(EffectiveCacheDir, "shaders");
    public string PhysicsCacheDir => Path.Combine(EffectiveCacheDir, "physics");
    public string CacheManifestPath => Path.Combine(EffectiveCacheDir, "manifest.json");

    private string EffectiveCacheDir => string.IsNullOrWhiteSpace(CacheDir)
        ? Path.Combine(ConfigDir, "cache")
        : CacheDir;

    public static UserDataPaths Resolve(
        string? cliConfigDir = null,
        string? appBaseDir = null,
        string? cliLogDir = null,
        string? cliCacheDir = null)
    {
        var baseDir = Path.GetFullPath(string.IsNullOrWhiteSpace(appBaseDir) ? AppContext.BaseDirectory : appBaseDir)
            .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);

        var appRoot = ResolvePublishRoot(baseDir);

        var hasCustomConfig = !string.IsNullOrWhiteSpace(cliConfigDir);
        var configDir = hasCustomConfig
            ? Path.GetFullPath(cliConfigDir!.Trim())
            : EnginePackage.DefaultConfigDir(appRoot);

        var hasCustomLog = !string.IsNullOrWhiteSpace(cliLogDir);
        var logsDir = hasCustomLog
            ? Path.GetFullPath(cliLogDir!.Trim())
            : Path.Combine(configDir, "logs");

        var hasCustomCache = !string.IsNullOrWhiteSpace(cliCacheDir);
        var cacheDir = hasCustomCache
            ? Path.GetFullPath(cliCacheDir!.Trim())
            : Path.Combine(configDir, "cache");

        var renderPath = FindRenderExecutable(appRoot, baseDir);

        return new UserDataPaths(
            AppRootDir: appRoot,
            ConfigDir: configDir,
            SettingsFilePath: Path.Combine(configDir, "settings.json"),
            LogsDir: logsDir,
            RenderExecutablePath: renderPath,
            IsCustomConfigOverride: hasCustomConfig,
            IsCustomLogOverride: hasCustomLog,
            CacheDir: cacheDir,
            IsCustomCacheOverride: hasCustomCache);
    }

    public static string ResolvePublishRoot(string baseDir)
    {
        if (EnginePackage.IsStandalone(baseDir)) return baseDir;
        try
        {
            var di = new DirectoryInfo(baseDir);
            if ((string.Equals(di.Name, "app", StringComparison.OrdinalIgnoreCase)
                    || string.Equals(di.Name, "engine", StringComparison.OrdinalIgnoreCase))
                && di.Parent is not null)
            {
                if (string.Equals(di.Parent.Name, "runtime", StringComparison.OrdinalIgnoreCase)
                    && di.Parent.Parent is not null)
                {
                    var grandParent = di.Parent.Parent.FullName;
                    if (Directory.Exists(Path.Combine(grandParent, "runtime", "render"))
                        || Directory.Exists(Path.Combine(grandParent, "runtime", "renode"))
                        || Directory.Exists(Path.Combine(grandParent, "runtime", "qemu"))
                        || Directory.Exists(Path.Combine(grandParent, "runtime", "mujoco"))
                        || Directory.Exists(Path.Combine(grandParent, "runtime", "scripts"))
                        || Directory.Exists(Path.Combine(grandParent, "app", "web"))
                        || Directory.Exists(Path.Combine(grandParent, "assets"))
                        || File.Exists(Path.Combine(grandParent, PlatformServices.Executable("SimMaster"))))
                    {
                        return grandParent;
                    }
                }

                var parent = di.Parent.FullName;
                if (Directory.Exists(Path.Combine(parent, "render"))
                    || Directory.Exists(Path.Combine(parent, "assets"))
                    || File.Exists(Path.Combine(parent, PlatformServices.Executable("SimMaster"))))
                {
                    return parent;
                }
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
        {
            Console.Error.WriteLine($"[Warn][Paths] {error.Message}");
        }
        return baseDir;
    }

    public static string? FindRenderExecutable(string appRoot, string baseDir)
    {
        var exeName = PlatformServices.Executable("render");
        if (EnginePackage.IsStandalone(appRoot))
        {
            var bundled = Path.Combine(appRoot, exeName);
            return File.Exists(bundled) ? bundled : null;
        }
        var normalizedBaseDir = Path.GetFullPath(baseDir)
            .TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        var baseParent = string.IsNullOrEmpty(normalizedBaseDir)
            ? null
            : Directory.GetParent(normalizedBaseDir)?.FullName;

        var candidates = new List<string>
        {
            Path.Combine(appRoot, "runtime", "render", exeName),
        };
        if (!string.IsNullOrWhiteSpace(baseParent))
        {
            candidates.Add(Path.Combine(baseParent, "render", exeName));
        }
        candidates.Add(Path.Combine(baseDir, "runtime", "render", exeName));
        candidates.Add(Path.Combine(appRoot, "render", exeName));
        candidates.Add(Path.Combine(baseDir, "render", exeName));
        candidates.Add(Path.Combine(appRoot, exeName));

        var repoRoot = AssetSlotLocator.FindRepoRoot(baseDir);
        if (!string.IsNullOrWhiteSpace(repoRoot))
        {
            var plat = PlatformServices.Name;
            var arch = RuntimeInformation.ProcessArchitecture == Architecture.Arm64 ? "arm64" : "x64";
            var ridPrefix = OperatingSystem.IsWindows() ? "win" : OperatingSystem.IsMacOS() ? "osx" : "linux";
            var rid = $"{ridPrefix}-{arch}";
            candidates.Add(Path.Combine(repoRoot, "build", "render", rid, "out", exeName));
            candidates.Add(Path.Combine(repoRoot, "build", "render", rid, exeName));
            candidates.Add(Path.Combine(repoRoot, "backend", ".artifacts", "render", rid, exeName));
            candidates.Add(Path.Combine(repoRoot, "backend", "render", "build", "out", rid, exeName));
            candidates.Add(Path.Combine(repoRoot, "build", plat, "out", "runtime", "render", exeName));
            candidates.Add(Path.Combine(repoRoot, "build", plat, "out", "render", exeName));
            candidates.Add(Path.Combine(repoRoot, "build", plat, "intermediate", "cmake", exeName));
        }

        foreach (var c in candidates)
        {
            if (File.Exists(c)) return c;
        }
        return null;
    }

    public bool ClearSettingsFile()
    {
        try
        {
            if (File.Exists(SettingsFilePath))
            {
                File.Delete(SettingsFilePath);
                return true;
            }
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException or ArgumentException)
        {
            Console.Error.WriteLine($"[Warn][Paths] {error.Message}");
        }
        return false;
    }
}
