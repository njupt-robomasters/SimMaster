using System.Runtime.InteropServices;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Physics;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class RuntimeBinaryDiscoveryTests : IDisposable
{
    private readonly string _tempRoot;

    public RuntimeBinaryDiscoveryTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), $"sm-runtime-discovery-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Fact]
    public void MujocoNative_EnumerateCandidateLibraryPaths_IncludesBaseDirFirst_ThenSiblingAndRuntimeMujoco()
    {
        var resourcesRoot = Path.Combine(_tempRoot, "packaged", "resources");
        var engineDir = Path.Combine(resourcesRoot, "runtime", "engine");
        var mujocoDir = Path.Combine(resourcesRoot, "runtime", "mujoco");
        Directory.CreateDirectory(engineDir);
        Directory.CreateDirectory(mujocoDir);

        var libNames = PlatformServices.LibraryNames("mujoco", "3.17.0");
        var candidates = MujocoNative.EnumerateCandidateLibraryPaths(engineDir).ToList();

        var expectedBaseLib = Path.GetFullPath(Path.Combine(engineDir, libNames[0]));
        var expectedSiblingLib = Path.GetFullPath(Path.Combine(mujocoDir, libNames[0]));

        int baseIndex = candidates.FindIndex(p => PlatformServices.PathComparer.Equals(Path.GetFullPath(p), expectedBaseLib));
        int siblingIndex = candidates.FindIndex(p => PlatformServices.PathComparer.Equals(Path.GetFullPath(p), expectedSiblingLib));

        Assert.True(baseIndex >= 0, $"Expected baseDir candidate '{expectedBaseLib}' in candidate list.");
        Assert.True(siblingIndex > baseIndex, $"Expected sibling runtime/mujoco candidate '{expectedSiblingLib}' after baseDir candidate.");

        foreach (var libName in libNames)
        {
            var expectedPath = Path.GetFullPath(Path.Combine(mujocoDir, libName));
            Assert.Contains(candidates, p => PlatformServices.PathComparer.Equals(Path.GetFullPath(p), expectedPath));
        }

        // Verify deduplication: no candidate full path appears twice
        var normalized = candidates.Select(Path.GetFullPath).ToList();
        Assert.Equal(normalized.Count, normalized.Distinct(PlatformServices.PathComparer).Count());
    }

    [Fact]
    public void MujocoNative_EnumerateCandidateLibraryPaths_ResolvesSiblingMujoco_EvenWithoutRuntimeParent()
    {
        var customRoot = Path.Combine(_tempRoot, "custom-bundle");
        var engineDir = Path.Combine(customRoot, "engine");
        var siblingMujocoDir = Path.Combine(customRoot, "mujoco");
        Directory.CreateDirectory(engineDir);
        Directory.CreateDirectory(siblingMujocoDir);

        var libNames = PlatformServices.LibraryNames("mujoco", "3.17.0");
        var candidates = MujocoNative.EnumerateCandidateLibraryPaths(engineDir).ToList();

        foreach (var libName in libNames)
        {
            var expectedSibling = Path.GetFullPath(Path.Combine(siblingMujocoDir, libName));
            Assert.Contains(candidates, p => PlatformServices.PathComparer.Equals(Path.GetFullPath(p), expectedSibling));
        }
    }

    [Fact]
    public void UserDataPaths_Resolve_FindsPackagedSiblingSimRender_WithoutEngineSubdirDuplicate()
    {
        var resourcesRoot = Path.Combine(_tempRoot, "packaged-render", "resources");
        var engineDir = Path.Combine(resourcesRoot, "runtime", "engine");
        var renderDir = Path.Combine(resourcesRoot, "runtime", "render");
        Directory.CreateDirectory(engineDir);
        Directory.CreateDirectory(renderDir);

        var exeName = PlatformServices.Executable("SimRender");
        var expectedSimRender = Path.Combine(renderDir, exeName);
        File.WriteAllText(expectedSimRender, "stub");

        var resolved = UserDataPaths.Resolve(appBaseDir: engineDir);

        Assert.Equal(Path.GetFullPath(resourcesRoot), Path.GetFullPath(resolved.AppRootDir));
        Assert.NotNull(resolved.SimRenderExecutablePath);
        Assert.Equal(Path.GetFullPath(expectedSimRender), Path.GetFullPath(resolved.SimRenderExecutablePath!));
    }

    [Fact]
    public void UserDataPaths_ResolvePublishRoot_RecognizesRuntimeMujocoMarker()
    {
        var resourcesRoot = Path.Combine(_tempRoot, "mujoco-only-layout", "resources");
        var engineDir = Path.Combine(resourcesRoot, "runtime", "engine");
        var mujocoDir = Path.Combine(resourcesRoot, "runtime", "mujoco");
        Directory.CreateDirectory(engineDir);
        Directory.CreateDirectory(mujocoDir);

        var appRoot = UserDataPaths.ResolvePublishRoot(engineDir);

        Assert.Equal(Path.GetFullPath(resourcesRoot), Path.GetFullPath(appRoot));
    }

    [Fact]
    public void UserDataPaths_FindSimRenderExecutable_ResolvesDirectSiblingRenderDir()
    {
        var customRoot = Path.Combine(_tempRoot, "sibling-render");
        var engineDir = Path.Combine(customRoot, "engine");
        var renderDir = Path.Combine(customRoot, "render");
        Directory.CreateDirectory(engineDir);
        Directory.CreateDirectory(renderDir);

        var exeName = PlatformServices.Executable("SimRender");
        var expectedSimRender = Path.Combine(renderDir, exeName);
        File.WriteAllText(expectedSimRender, "stub");

        var found = UserDataPaths.FindSimRenderExecutable(engineDir, engineDir);

        Assert.NotNull(found);
        Assert.Equal(Path.GetFullPath(expectedSimRender), Path.GetFullPath(found!));
    }

    [Fact]
    public void UserDataPaths_FindSimRenderExecutable_ResolvesCanonicalRepoBuildRenderOutDir()
    {
        var fakeRepo = Path.Combine(_tempRoot, "fake-repo");
        Directory.CreateDirectory(fakeRepo);
        File.WriteAllText(Path.Combine(fakeRepo, "AGENTS.md"), "# test repo marker");

        var arch = RuntimeInformation.ProcessArchitecture == Architecture.Arm64 ? "arm64" : "x64";
        var ridPrefix = OperatingSystem.IsWindows() ? "win" : OperatingSystem.IsMacOS() ? "osx" : "linux";
        var rid = $"{ridPrefix}-{arch}";

        var publishDir = Path.Combine(fakeRepo, "build", "backend", rid, "publish");
        var renderOutDir = Path.Combine(fakeRepo, "build", "render", rid, "out");
        Directory.CreateDirectory(publishDir);
        Directory.CreateDirectory(renderOutDir);

        var exeName = PlatformServices.Executable("SimRender");
        var expectedSimRender = Path.Combine(renderOutDir, exeName);
        File.WriteAllText(expectedSimRender, "stub");

        var resolved = UserDataPaths.Resolve(appBaseDir: publishDir);

        Assert.NotNull(resolved.SimRenderExecutablePath);
        Assert.Equal(Path.GetFullPath(expectedSimRender), Path.GetFullPath(resolved.SimRenderExecutablePath!));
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
