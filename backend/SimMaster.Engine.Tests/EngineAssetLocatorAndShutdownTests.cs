using System.Diagnostics;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class EngineAssetLocatorAndShutdownTests : IDisposable
{
    private readonly string _tempRoot;

    public EngineAssetLocatorAndShutdownTests()
    {
        _tempRoot = Path.Combine(TestPaths.FindRepoRoot(), "tmp", "engine-test", $"locator-shutdown-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Fact]
    public void SharedAssetSlots_ResolveTheSameFilesForExplicitAndDiscoveredRoots()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var root = Path.Combine(repoRoot, "assets");
        var manifestPath = Path.Combine(root, "manifest.json");
        using var manifest = JsonDocument.Parse(File.ReadAllBytes(manifestPath));
        var catalog = manifest.RootElement;
        var entries = catalog.GetProperty("files").EnumerateArray()
            .Select(file => Path.GetFullPath(file.GetProperty("path").GetString()!, root))
            .ToHashSet(StringComparer.Ordinal);
        var studio = catalog.GetProperty("venues").EnumerateArray().Single(v => v.GetProperty("id").GetString() == "default_studio");

        void CheckFile(string? path)
        {
            Assert.NotNull(path);
            Assert.Contains(path, entries);
            Assert.True(File.Exists(path), path);
        }

        foreach (var slots in new[] { AssetSlotLocator.Discover(repoRoot), EngineAssetLocator.DiscoverAssets(root) })
        {
            Assert.Equal(manifestPath, slots.AssetManifestPath);
            Assert.Equal(manifestPath, slots.ArenaManifestPath);
            Assert.Equal(Path.Combine(root, "images", "ui", "icons"), slots.RobotIconsDir);
            CheckFile(slots.Vt13Faceplate);
            CheckFile(slots.EmblemMarkPath);
            CheckFile(slots.BrandWordmarkPath);
            CheckFile(slots.BgmTrackPath);
            CheckFile(slots.MatchPrepTrackPath);
            CheckFile(slots.MatchStartCuePath);
            CheckFile(slots.MatchBattleTrackPath);
            CheckFile(slots.MatchFinishCuePath);
            CheckFile(slots.DefaultVenueGlbPath);
            CheckFile(slots.DefaultVenueEnvHdrPath);
            Assert.Equal(Path.GetFullPath(studio.GetProperty("assetPath").GetString()!, root), slots.DefaultVenueGlbPath);
            Assert.Equal(Path.GetFullPath(studio.GetProperty("envPath").GetString()!, root), slots.DefaultVenueEnvHdrPath);
            foreach (var map in ArenaMapMetadata.AllMaps)
            {
                var id = ArenaMapMetadata.GetArenaIdString(map);
                var arena = catalog.GetProperty("arenas").EnumerateArray().Single(a => a.GetProperty("id").GetString() == id);
                Assert.Equal(Path.GetFullPath(arena.GetProperty("assetPath").GetString()!, root), slots.GetArenaFieldGlbPath(map));
                CheckFile(slots.GetArenaFieldGlbPath(map));
                CheckFile(slots.GetArenaMinimapTopPath(map));
                CheckFile(slots.GetArenaPhysicsXmlPath(map));
            }
            foreach (var path in entries.Where(path => Path.GetFileName(path) == "robot.json"))
            {
                var profile = Directory.GetParent(path)!.Name;
                var robot = EngineAssetLocator.ResolveRobotDescriptor(slots, profile);
                Assert.Equal("physics/mujoco.xml", robot.PhysicsPath);
                CheckFile(robot.PhysicsFile);
            }
        }
    }

    [Fact]
    public void IncompleteLocalPackageDoesNotBypassTheValidatedCatalog()
    {
        var root = Path.Combine(_tempRoot, "assets");
        var robot = Path.Combine(root, "robots", "wheel_leg");
        Directory.CreateDirectory(robot);
        var source = Path.Combine(TestPaths.FindRepoRoot(), "assets", "robots", "wheel_leg");
        File.Copy(Path.Combine(source, "robot.json"), Path.Combine(robot, "robot.json"));
        File.Copy(Path.Combine(source, "ecu.json"), Path.Combine(robot, "ecu.json"));

        var slots = EngineAssetLocator.DiscoverAssets(root);
        var catalog = RobotVehicleCatalog.For(slots);
        Assert.Empty(catalog.Vehicles);
        var issue = Assert.Single(catalog.Errors);
        Assert.Empty(EngineAssetLocator.EnumerateRobotDescriptors(slots));
        var error = Assert.Throws<InvalidDataException>(() => EngineAssetLocator.ResolveRobotDescriptor(slots, "wheel_leg"));
        Assert.Equal(issue.Message, error.Message);
    }

    [Fact]
    public void ResolveRenderAssets_UsesPrimaryCompressedAssetsDirectly()
    {
        var resourcesRoot = Path.Combine(_tempRoot, "packaged", "resources");
        var webAssetsRoot = Path.Combine(resourcesRoot, "app", "web", "assets");

        var webField = Path.Combine(webAssetsRoot, "arenas", "rmuc2027_7v7", "field.glb");
        Directory.CreateDirectory(Path.GetDirectoryName(webField)!);
        GlbFixture.WriteMinimal(webField, "{\"asset\":{\"version\":\"2.0\"},\"extensionsRequired\":[\"EXT_meshopt_compression\",\"EXT_texture_webp\"]}");

        var resolved = EngineAssetLocator.DiscoverAssets(webAssetsRoot);
        Assert.Equal(Path.GetFullPath(webAssetsRoot), resolved.AssetsRootDir);
        Assert.Equal(webField, resolved.Rmuc2027FieldGlbPath);
        Assert.True(GlbFixture.HasWebCompression(resolved.Rmuc2027FieldGlbPath));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task ResolveRenderAssets_MissingOrEmptyPortableViewCannotInheritRenderSibling(bool exists)
    {
        var portable = Path.Combine(_tempRoot, "独立 Engine");
        var empty = Path.Combine(portable, "assets");
        var binary = Path.Combine(portable, "render");
        var fakeExe = Path.Combine(binary, SimMaster.Core.Platform.PlatformServices.Executable("render"));
        var siblingField = Path.Combine(binary, "assets", "arenas", "rmuc2027_7v7", "field.glb");
        Directory.CreateDirectory(Path.GetDirectoryName(siblingField)!);
        if (exists) Directory.CreateDirectory(empty);
        File.WriteAllText(fakeExe, "stub");
        GlbFixture.WriteMinimal(siblingField, "{\"asset\":{\"version\":\"2.0\"}}");

        using var logger = new RollingLogger(_tempRoot);
        var view = EngineAssetLocator.DiscoverAssets(empty);
        await using var manager = new RenderProcessManager(UserDataPaths.Resolve(portable, portable), view,
            logger, new(), fakeExe);
        Assert.Equal(empty, manager.AssetView.AssetsRootDir);
        Assert.Null(manager.AssetView.Rmuc2027FieldGlbPath);

        // The renderer remains available for later authenticated asset sync.
        var sync = AssetSlotLocator.FromRoot(Path.Combine(binary, "assets"));
        manager.UpdateAssets(sync);
        Assert.Same(sync, manager.AssetView);
        Assert.Equal(siblingField, manager.AssetView.Rmuc2027FieldGlbPath);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task EngineProcess_IgnoresCallerAppSettingsAndExitsCleanlyOnEof(bool closeImmediately)
    {
        var testOutDir = new DirectoryInfo(AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar));
        var configName = testOutDir.Name; // e.g. "release" or "debug"
        var engineOutDir = Path.Combine(testOutDir.Parent!.Parent!.FullName, "SimMaster.Engine", configName);
        var engineDll = Path.Combine(engineOutDir, "SimMaster.Engine.dll");
        Assert.True(File.Exists(engineDll), $"Expected built SimMaster.Engine.dll at {engineDll}");

        var dotnetHost = Environment.GetEnvironmentVariable("DOTNET_HOST_PATH");
        if (string.IsNullOrWhiteSpace(dotnetHost) || !File.Exists(dotnetHost))
        {
            var procPath = Environment.ProcessPath;
            if (!string.IsNullOrWhiteSpace(procPath)
                && string.Equals(Path.GetFileNameWithoutExtension(procPath), "dotnet", StringComparison.OrdinalIgnoreCase)
                && File.Exists(procPath))
            {
                dotnetHost = procPath;
            }
            else
            {
                dotnetHost = "dotnet";
            }
        }

        var configDir = Path.Combine(_tempRoot, "engine-cfg");
        var logDir = Path.Combine(_tempRoot, "engine-logs");
        Directory.CreateDirectory(configDir);
        Directory.CreateDirectory(logDir);
        // A launcher may run from an unrelated project with its own configuration.
        await File.WriteAllTextAsync(Path.Combine(_tempRoot, "appsettings.json"), "{invalid json");

        var psi = new ProcessStartInfo
        {
            FileName = dotnetHost,
            WorkingDirectory = _tempRoot,
            UseShellExecute = false,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            CreateNoWindow = true,
        };
        psi.ArgumentList.Add(engineDll);
        psi.ArgumentList.Add("--port");
        psi.ArgumentList.Add("0");
        psi.ArgumentList.Add("--loopback-only");
        psi.ArgumentList.Add("--exit-on-stdin-eof");
        psi.ArgumentList.Add("--config-dir");
        psi.ArgumentList.Add(configDir);
        psi.ArgumentList.Add("--log-dir");
        psi.ArgumentList.Add(logDir);

        using var proc = Process.Start(psi)!;
        using var timeoutCts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        string? startup = null;
        var stderrTask = proc.StandardError.ReadToEndAsync();
        try
        {
            if (!closeImmediately)
                startup = await proc.StandardOutput.ReadLineAsync(timeoutCts.Token);
            proc.StandardInput.Close();
            await proc.WaitForExitAsync(timeoutCts.Token);
        }
        finally
        {
            if (!proc.HasExited)
            {
                proc.Kill(entireProcessTree: true);
                await proc.WaitForExitAsync();
            }
        }

        var stderr = await stderrTask;
        Assert.True(proc.ExitCode == 0, $"Expected exit code 0, got {proc.ExitCode}. stderr: {stderr}");
        if (!closeImmediately) Assert.Contains("listening on http://127.0.0.1:", startup);
        Assert.DoesNotContain("Fatal startup error", stderr, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("operation was canceled", stderr, StringComparison.OrdinalIgnoreCase);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_tempRoot))
                Directory.Delete(_tempRoot, recursive: true);
        }
        catch { }
    }
}
