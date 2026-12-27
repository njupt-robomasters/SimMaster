using System.Buffers.Binary;
using System.Diagnostics;
using System.Text;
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
    public void ResolveRenderAssets_UsesPrimaryCompressedAssetsDirectly_WithZeroWarnings()
    {
        var resourcesRoot = Path.Combine(_tempRoot, "packaged", "resources");
        var webAssetsRoot = Path.Combine(resourcesRoot, "app", "web", "assets");

        var webField = Path.Combine(webAssetsRoot, "arenas", "rmuc2027_7v7", "field.glb");
        Directory.CreateDirectory(Path.GetDirectoryName(webField)!);
        WriteMinimalGlb(webField, "{\"asset\":{\"version\":\"2.0\"},\"extensionsRequired\":[\"EXT_meshopt_compression\",\"EXT_texture_webp\"]}");

        var primaryAssets = EngineAssetLocator.BuildAssetSlotPaths(webAssetsRoot);
        var warns = new List<string>();

        var resolved = EngineAssetLocator.ResolveRenderAssets(
            primaryAssets,
            renderAvailable: true,
            logInfo: (_, _) => { },
            logWarn: (_, msg) => warns.Add(msg));

        Assert.Empty(warns);
        Assert.Equal(Path.GetFullPath(webAssetsRoot), Path.GetFullPath(resolved.AssetsRootDir!));
    }

    [Fact]
    public void ResolveRenderAssets_ChecksRenderExeDirAssets_WhenPrimaryHasNoFieldGlb()
    {
        var emptyPrimaryRoot = Path.Combine(_tempRoot, "custom-layout", "empty-assets");
        var customExeDir = Path.Combine(_tempRoot, "custom-layout", "native-bin");
        var exeAssetsRoot = Path.Combine(customExeDir, "assets");
        var fakeExe = Path.Combine(customExeDir, "render.exe");

        var fallbackField = Path.Combine(exeAssetsRoot, "arenas", "rmuc2027_7v7", "field.glb");
        Directory.CreateDirectory(emptyPrimaryRoot);
        Directory.CreateDirectory(Path.GetDirectoryName(fallbackField)!);
        File.WriteAllText(fakeExe, "stub");
        WriteMinimalGlb(fallbackField, "{\"asset\":{\"version\":\"2.0\"},\"extensionsRequired\":[\"EXT_meshopt_compression\",\"EXT_texture_webp\"]}");

        var primaryAssets = EngineAssetLocator.BuildAssetSlotPaths(emptyPrimaryRoot);
        var warns = new List<string>();

        var resolved = EngineAssetLocator.ResolveRenderAssets(
            primaryAssets,
            renderAvailable: true,
            logInfo: (_, _) => { },
            logWarn: (_, msg) => warns.Add(msg),
            renderExecutablePath: fakeExe);

        Assert.Empty(warns);
        Assert.Equal(Path.GetFullPath(exeAssetsRoot), Path.GetFullPath(resolved.AssetsRootDir!));
    }

    [Fact]
    public void ResolveRenderAssets_WarnsOnlyWhenFieldGlbIsTrulyMissing()
    {
        var isolatedEmptyRoot = Path.Combine(_tempRoot, "isolated", "app", "web", "assets");
        Directory.CreateDirectory(isolatedEmptyRoot);

        var primaryAssets = EngineAssetLocator.BuildAssetSlotPaths(isolatedEmptyRoot);
        var warns = new List<string>();

        var resolved = EngineAssetLocator.ResolveRenderAssets(
            primaryAssets,
            renderAvailable: true,
            logInfo: (_, _) => { },
            logWarn: (_, msg) => warns.Add(msg));

        Assert.Single(warns);
        Assert.Equal(Path.GetFullPath(isolatedEmptyRoot), Path.GetFullPath(resolved.AssetsRootDir!));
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

    private static void WriteMinimalGlb(string path, string json)
    {
        var raw = Encoding.UTF8.GetBytes(json);
        int paddedLen = (raw.Length + 3) & ~3;
        var padded = new byte[paddedLen];
        Array.Copy(raw, padded, raw.Length);
        for (int i = raw.Length; i < paddedLen; i++) padded[i] = (byte)' ';

        var glb = new byte[12 + 8 + paddedLen];
        BinaryPrimitives.WriteUInt32LittleEndian(glb.AsSpan(0, 4), 0x46546C67u);
        BinaryPrimitives.WriteUInt32LittleEndian(glb.AsSpan(4, 4), 2u);
        BinaryPrimitives.WriteUInt32LittleEndian(glb.AsSpan(8, 4), (uint)glb.Length);
        BinaryPrimitives.WriteUInt32LittleEndian(glb.AsSpan(12, 4), (uint)paddedLen);
        BinaryPrimitives.WriteUInt32LittleEndian(glb.AsSpan(16, 4), 0x4E4F534Au);
        Array.Copy(padded, 0, glb, 20, paddedLen);
        File.WriteAllBytes(path, glb);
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
