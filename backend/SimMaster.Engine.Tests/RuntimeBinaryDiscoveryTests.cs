using System.Diagnostics;
using System.Runtime.InteropServices;
using SimMaster.Core;
using SimMaster.Core.Platform;
using SimMaster.Engine.Services;
using SimMaster.Mcu;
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
    public void McuCatalog_DeclaresOnlyUsableRuntimesAndRejectsPathSelectors()
    {
        var packaged = Path.Combine(_tempRoot, "app with spaces");
        var renode = Directory.CreateDirectory(Path.Combine(packaged, "runtime", "renode")).FullName;
        var qemu = Directory.CreateDirectory(Path.Combine(packaged, "runtime", "qemu")).FullName;
        McuRuntimeCatalog Inspect(params string[] args) => new(EngineCliOptions.Parse(args), packaged, null);
        var none = Inspect();
        Assert.Empty(none.Available);
        Assert.Null(none.Default);
        Assert.False(none.CanUseOpenOcd);
        File.WriteAllText(Path.Combine(renode, PlatformServices.Executable("renode")), "");
        File.WriteAllText(Path.Combine(renode, "SimMaster.RenodePlugins.dll"), "");
        Assert.Empty(Inspect().Available); // a bare download cannot boot a board
        File.WriteAllText(Path.Combine(renode, "test.repl"), "");
        var renodeOnly = Inspect();
        Assert.Equal(new[] { "renode" }, renodeOnly.Available);
        Assert.Equal("renode", renodeOnly.Default);

        File.WriteAllText(Path.Combine(qemu, PlatformServices.Executable("qemu-system-arm")), "");
        var both = Inspect();
        Assert.Equal(new[] { "qemu", "renode" }, both.Available);
        Assert.Equal("qemu", both.Default);
        Assert.Equal(renode, both.Find("renode"));
        Assert.Equal(qemu, both.Find("qemu"));
        Assert.Null(both.Find(qemu));
        Assert.Null(both.Find("../qemu"));

        var missing = Path.Combine(_tempRoot, "missing");
        var qemuOnly = Inspect("--renode-dir", missing);
        Assert.Equal(new[] { "qemu" }, qemuOnly.Available);
        Assert.Equal("qemu", qemuOnly.Default);
        var missingQemu = Inspect("--qemu-dir", missing);
        Assert.Null(missingQemu.Find("qemu"));
        Assert.Equal("renode", missingQemu.Default);
        var explicitDir = Directory.CreateDirectory(Path.Combine(_tempRoot, "sdk")).FullName;
        File.WriteAllText(Path.Combine(explicitDir, PlatformServices.Executable("qemu-system-arm")), "");
        Assert.Equal(explicitDir, Inspect("--qemu-dir", explicitDir).Find("qemu"));
    }

    [Fact]
    public void McuCatalog_PackagedAppDoesNotBorrowAnEmulatorFromItsParentCheckout()
    {
        var app = Path.Combine(_tempRoot, "release", "app");
        var dev = Directory.CreateDirectory(Path.Combine(_tempRoot, "build", "qemu", RuntimeInformation.RuntimeIdentifier)).FullName;
        File.WriteAllText(Path.Combine(dev, PlatformServices.Executable("qemu-system-arm")), "");
        McuRuntimeCatalog Inspect(params string[] args) => new(EngineCliOptions.Parse(args), app, _tempRoot);
        Assert.Equal(dev, Inspect().Find("qemu"));
        Directory.CreateDirectory(Path.Combine(app, "runtime", "engine"));
        Assert.Empty(Inspect().Available);
        Assert.Equal(dev, Inspect("--qemu-dir", dev).Find("qemu"));
    }

    [Fact]
    public async Task McuStartFailurePreservesEarlyStderrAndFinalFrames()
    {
        var firmware = Path.Combine(_tempRoot, "固件 文件.elf");
        File.WriteAllText(firmware, "unused");
        var board = new McuBoard("probe", BoardProfile.Resolve("f407"), firmware);
        using var child = new WireProcess("renode", _tempRoot, [board], [], null);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        var error = await Assert.ThrowsAsync<InvalidOperationException>(() =>
            child.StartAsync("", _tempRoot, "probe", (info, _, _, _) =>
            {
                info.FileName = OperatingSystem.IsWindows() ? Path.Combine(Environment.SystemDirectory, "cmd.exe") : "/bin/sh";
                if (OperatingSystem.IsWindows())
                    foreach (var arg in new[] { "/d", "/q", "/c" }) info.ArgumentList.Add(arg);
                info.ArgumentList.Add("startup.cmd");
                File.WriteAllLines(Path.Combine(info.WorkingDirectory, "startup.cmd"),
                    ["echo Unhandled exception. Failed to load translator 1>&2",
                     .. Enumerable.Repeat("echo at LoadPlatformDescription 1>&2", 80),
                     "echo at Thread.StartCallback 1>&2", "exit 1"]);
            }, timeout.Token));
        Assert.Contains("exited 1", error.Message);
        Assert.Contains("Failed to load translator", error.Message);
        Assert.Contains("at Thread.StartCallback", error.Message);
        Assert.True(error.Message.Length < 1200);
    }

    [Fact]
    public void Renode_UsesAndReclaimsASessionLocalProfile()
    {
        var root = Directory.CreateDirectory(Path.Combine(_tempRoot, "便携 引擎", "renode")).FullName;
        var session = Path.Combine(root, $"{int.MaxValue}-{Guid.NewGuid():N}");
        var start = new ProcessStartInfo { WorkingDirectory = session };
        var config = RenodeSession.ConfigureProfile(start);
        var profile = Path.Combine(session, "profile");
        Assert.Equal(Path.Combine(profile, "renode.ini"), config);
        Assert.Equal($"[general]\nhistory-path = {Path.Combine(profile, "history")}\n", File.ReadAllText(config));
        foreach (var name in new[] { "HOME", "APPDATA", "XDG_CONFIG_HOME", "DOTNET_BUNDLE_EXTRACT_BASE_DIR" })
            Assert.Equal(profile, start.Environment[name]);
        if (OperatingSystem.IsMacOS()) Assert.Equal(profile, start.Environment["CFFIXED_USER_HOME"]);
        var translator = Directory.CreateDirectory(Path.Combine(session, $"simmaster-tlib-{Environment.ProcessId}"));
        File.WriteAllText(Path.Combine(translator.FullName, "cpu.tmp"), "loaded");
        var child = Path.Combine(session, "child.pid");
        File.WriteAllText(child, Environment.ProcessId.ToString());
        WireProcess.CleanAbandonedSessions(root);
        Assert.True(File.Exists(config));

        // A private translator directory is only ours when its PID matches child.pid.
        File.WriteAllText(child, int.MaxValue.ToString());
        WireProcess.CleanAbandonedSessions(root);
        Assert.True(File.Exists(config));
        translator.MoveTo(Path.Combine(session, $"simmaster-tlib-{int.MaxValue}"));
        WireProcess.CleanAbandonedSessions(root);
        Assert.False(Directory.Exists(session));
    }

    [Fact]
    public void Standalone_UsesOneDataRootAndHonorsExplicitOverrides()
    {
        var root = StandaloneRoot();
        var user = Path.Combine(root, "user_data");
        var paths = UserDataPaths.Resolve(appBaseDir: root);
        Assert.Equal(root, paths.AppRootDir);
        Assert.Equal(user, paths.ConfigDir);
        Assert.Equal(user, EnginePackage.UserDataDir(paths.ConfigDir));
        Assert.Equal(Path.Combine(user, "settings.json"), paths.SettingsFilePath);
        Assert.Equal(Path.Combine(user, "logs"), paths.LogsDir);
        Assert.Equal(Path.Combine(user, "cache"), paths.CacheDir);

        var custom = Path.Combine(_tempRoot, "external");
        var config = UserDataPaths.Resolve(custom, root, custom + "-logs", custom + "-cache");
        Assert.Equal(custom, config.ConfigDir);
        Assert.Equal(custom + "-logs", config.LogsDir);
        Assert.Equal(custom + "-cache", config.CacheDir);
        Assert.Equal(Path.Combine(custom, "user_data"), EnginePackage.UserDataDir(config.ConfigDir));
    }

    [Fact]
    public void Standalone_RefusesParentCheckoutOrDesktopHelpersWhenFilesAreMissing()
    {
        var root = StandaloneRoot();
        string Stub(params string[] segments)
        {
            var file = Path.Combine(segments);
            Directory.CreateDirectory(Path.GetDirectoryName(file)!);
            File.WriteAllText(file, "stub");
            return file;
        }

        var parent = Path.GetDirectoryName(root)!;
        var render = PlatformServices.Executable("render");
        var qemu = PlatformServices.Executable("qemu-system-arm");
        Stub(parent, "render", render);
        Stub(parent, "scripts", "usbip_attach.py");
        Stub(_tempRoot, "build", "qemu", RuntimeInformation.RuntimeIdentifier, qemu);
        Stub(root, "SimMaster.OpenOcd.dll");
        McuRuntimeCatalog Catalog() => new(new EngineCliOptions(), root, _tempRoot);
        Assert.Empty(Catalog().Available);
        Assert.Null(UserDataPaths.Resolve(appBaseDir: root).RenderExecutablePath);
        Assert.Null(McuHilBridgeSupport.ResolveOpenOcdLaunchTarget(root).FileName);
        Assert.Equal(Path.Combine(root, "runtime", "scripts", "usbip_attach.py"),
            SensorRoute.ResolveAttachScriptPath(root, root));
        Assert.All(MujocoNative.EnumerateCandidateLibraryPaths(root),
            candidate => Assert.Equal(Path.Combine(root, "runtime", "mujoco"), Path.GetDirectoryName(candidate)));

        var executable = Stub(root, render);
        Stub(root, "runtime", "qemu", qemu);
        var launcher = Stub(root, PlatformServices.Executable("openocd_proxy"));
        Assert.False(Catalog().CanUseOpenOcd); // scripts are required too
        Stub(root, "runtime", "openocd_proxy", "scripts", "interface", "simmaster.cfg");
        Assert.True(Catalog().CanUseOpenOcd);
        Assert.Equal(executable, UserDataPaths.Resolve(appBaseDir: root).RenderExecutablePath);
        var proxy = McuHilBridgeSupport.ResolveOpenOcdLaunchTarget(root + Path.DirectorySeparatorChar);
        Assert.Equal(launcher, proxy.FileName);
        Assert.Equal(Path.Combine(root, "runtime", "openocd_proxy", "scripts"), proxy.Scripts);
        Assert.Null(proxy.DllPath);
    }

    private string StandaloneRoot()
    {
        // This name and its parent also match a desktop runtime layout.
        var root = Directory.CreateDirectory(Path.Combine(_tempRoot, "独立 引擎", "runtime", "engine")).FullName;
        File.WriteAllText(Path.Combine(root, "package-manifest.json"), "{}");
        File.WriteAllText(Path.Combine(root, "SimMaster.Engine.runtimeconfig.json"), "{}");
        return root;
    }

    [Fact]
    public void OpenOcd_ResolvesNativeProxyForSourceAndPackagedLayoutsBeforeDeveloperFallbacks()
    {
        var repo = Path.Combine(_tempRoot, "项目 根目录");
        var desktop = Path.Combine(repo, "release", "unpacked", "中文 目录");
        foreach (var (root, engineDir) in new[]
        {
            (repo, Path.Combine(repo, "build", "backend", "win-x64", "publish")),
            (desktop, Path.Combine(desktop, "resources", "runtime", "engine")),
            (Path.Combine(desktop, "Contents", "Resources", "runtime"),
                Path.Combine(desktop, "Contents", "Resources", "runtime", "engine")),
        })
        {
            var launcher = Path.Combine(root, "openocd_proxy", "bin", PlatformServices.Executable("openocd"));
            var scripts = Path.Combine(root, "openocd_proxy", "scripts");
            Directory.CreateDirectory(engineDir);
            Directory.CreateDirectory(Path.GetDirectoryName(launcher)!);
            Directory.CreateDirectory(Path.Combine(scripts, "interface"));
            File.WriteAllText(launcher, "apphost");
            File.WriteAllText(Path.Combine(scripts, "interface", "simmaster.cfg"), "interface");
            File.WriteAllText(Path.Combine(engineDir, "SimMaster.OpenOcd.dll"), "dll");
            var target = McuHilBridgeSupport.ResolveOpenOcdLaunchTarget(engineDir + Path.DirectorySeparatorChar);
            Assert.Equal(launcher, target.FileName);
            Assert.Null(target.DllPath);
            Assert.Equal(scripts, target.Scripts);
        }
    }

    [Fact]
    public async Task OpenOcd_OnlyExplicitVirtualInterfaceMayAccessSimulation()
    {
        var tool = McuHilBridgeSupport.ResolveOpenOcdLaunchTarget(AppContext.BaseDirectory);
        Assert.NotNull(tool.FileName);
        async Task<string> Run(int expected, params string[] args)
        {
            var start = new ProcessStartInfo(tool.FileName)
            {
                WorkingDirectory = _tempRoot,
                CreateNoWindow = true,
                UseShellExecute = false,
                RedirectStandardError = true
            };
            if (tool.DllPath is not null) start.ArgumentList.Add(tool.DllPath);
            foreach (var argument in args) start.ArgumentList.Add(argument);
            start.Environment["SIMMASTER_CONFIG_DIR"] = _tempRoot;
            start.Environment.Remove("SIMMASTER_MEM_PORT");
            start.Environment["SIMMASTER_REAL_OPENOCD"] = Path.Combine(_tempRoot, "missing");
            using var process = Process.Start(start)!;
            try
            {
                var log = process.StandardError.ReadToEndAsync();
                await process.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(8));
                Assert.Equal(expected, process.ExitCode);
                return await log;
            }
            finally { if (!process.HasExited) process.Kill(entireProcessTree: true); }
        }

        Assert.Contains("cmsis-dap", await Run(0, "-c", "noinit", "-c", "adapter list", "-c", "shutdown"));
        Assert.Contains("TARGET_NOT_CONNECTED", await Run(1, "--file=interface/simmaster.cfg", "-ftarget/stm32f4x.cfg", "-cinit"));
        Assert.Contains("External OpenOCD not found", await Run(1, "-finterface/stlink.cfg", "-cshutdown"));
        Assert.Contains("External OpenOCD not found", await Run(1, "-c", "echo -finterface/simmaster.cfg", "-c", "shutdown"));
        Assert.Contains("Select one", await Run(1, "-f", "interface/simmaster.cfg", "-f", "interface/jlink.cfg"));
    }

    [Fact]
    public void OpenOcd_DeveloperBuildFindsConfigurationSiblingAssembly()
    {
        var bin = Path.Combine(_tempRoot, "bin");
        var engineDir = Path.Combine(bin, "SimMaster.Engine", "debug");
        var dll = Path.Combine(bin, "SimMaster.OpenOcd", "debug", "SimMaster.OpenOcd.dll");
        Directory.CreateDirectory(Path.GetDirectoryName(dll)!);
        File.WriteAllText(dll, "dll");
        var target = McuHilBridgeSupport.ResolveOpenOcdLaunchTarget(engineDir);
        Assert.Equal(dll, target.DllPath);
        Assert.Null(target.Scripts);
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
    public void UserDataPaths_Resolve_FindsPackagedSiblingRender_WithoutEngineSubdirDuplicate()
    {
        var resourcesRoot = Path.Combine(_tempRoot, "packaged-render", "resources");
        var engineDir = Path.Combine(resourcesRoot, "runtime", "engine");
        var renderDir = Path.Combine(resourcesRoot, "runtime", "render");
        Directory.CreateDirectory(engineDir);
        Directory.CreateDirectory(renderDir);

        var exeName = PlatformServices.Executable("render");
        var expectedRender = Path.Combine(renderDir, exeName);
        File.WriteAllText(expectedRender, "stub");

        var resolved = UserDataPaths.Resolve(appBaseDir: engineDir);

        Assert.Equal(Path.GetFullPath(resourcesRoot), Path.GetFullPath(resolved.AppRootDir));
        Assert.NotNull(resolved.RenderExecutablePath);
        Assert.Equal(Path.GetFullPath(expectedRender), Path.GetFullPath(resolved.RenderExecutablePath!));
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
    public void UserDataPaths_FindRenderExecutable_ResolvesDirectSiblingRenderDir()
    {
        var customRoot = Path.Combine(_tempRoot, "sibling-render");
        var engineDir = Path.Combine(customRoot, "engine");
        var renderDir = Path.Combine(customRoot, "render");
        Directory.CreateDirectory(engineDir);
        Directory.CreateDirectory(renderDir);

        var exeName = PlatformServices.Executable("render");
        var expectedRender = Path.Combine(renderDir, exeName);
        File.WriteAllText(expectedRender, "stub");

        var found = UserDataPaths.FindRenderExecutable(engineDir, engineDir);

        Assert.NotNull(found);
        Assert.Equal(Path.GetFullPath(expectedRender), Path.GetFullPath(found!));
    }

    [Fact]
    public void UserDataPaths_FindRenderExecutable_ResolvesCanonicalRepoBuildRenderOutDir()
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

        var exeName = PlatformServices.Executable("render");
        var expectedRender = Path.Combine(renderOutDir, exeName);
        File.WriteAllText(expectedRender, "stub");

        var resolved = UserDataPaths.Resolve(appBaseDir: publishDir);

        Assert.NotNull(resolved.RenderExecutablePath);
        Assert.Equal(Path.GetFullPath(expectedRender), Path.GetFullPath(resolved.RenderExecutablePath!));
    }

    [Fact]
    public void SensorRoute_ResolveAttachScriptPath_PrefersRuntimeScriptsThenSiblingThenBaseDirThenLegacySensors()
    {
        Assert.Equal("runtime/scripts/usbip_attach.py", SensorRoute.RuntimeAttachRelativePath);

        // 1. Canonical packaged path: <appRoot>/runtime/scripts/usbip_attach.py
        var appRoot1 = Path.Combine(_tempRoot, "attach-canonical", "resources");
        var engineDir1 = Path.Combine(appRoot1, "runtime", "engine");
        var scriptsDir1 = Path.Combine(appRoot1, "runtime", "scripts");
        var legacySensorsDir1 = Path.Combine(appRoot1, "runtime", "sensors");
        Directory.CreateDirectory(engineDir1);
        Directory.CreateDirectory(scriptsDir1);
        Directory.CreateDirectory(legacySensorsDir1);
        var canonicalPy = Path.Combine(scriptsDir1, "usbip_attach.py");
        File.WriteAllText(canonicalPy, "#!/usr/bin/env python3\n");
        File.WriteAllText(Path.Combine(legacySensorsDir1, "usbip_attach.py"), "# legacy\n");

        Assert.Equal(
            Path.GetFullPath(canonicalPy),
            Path.GetFullPath(SensorRoute.ResolveAttachScriptPath(appRoot1, engineDir1)));

        // 2. Sibling resolution from resources/runtime/engine -> resources/runtime/scripts/usbip_attach.py
        var siblingBundleRoot = Path.Combine(_tempRoot, "attach-sibling");
        var engineDir2 = Path.Combine(siblingBundleRoot, "engine");
        var siblingScriptsDir2 = Path.Combine(siblingBundleRoot, "scripts");
        Directory.CreateDirectory(engineDir2);
        Directory.CreateDirectory(siblingScriptsDir2);
        var siblingPy = Path.Combine(siblingScriptsDir2, "usbip_attach.py");
        File.WriteAllText(siblingPy, "#!/usr/bin/env python3\n");

        Assert.Equal(
            Path.GetFullPath(siblingPy),
            Path.GetFullPath(SensorRoute.ResolveAttachScriptPath(engineDir2, engineDir2)));

        // 3. Standalone dev build: <baseDir>/runtime/scripts/usbip_attach.py
        var devBaseDir = Path.Combine(_tempRoot, "attach-dev");
        var devScriptsDir = Path.Combine(devBaseDir, "runtime", "scripts");
        var otherAppRoot = Path.Combine(_tempRoot, "attach-dev-empty-root");
        Directory.CreateDirectory(devScriptsDir);
        Directory.CreateDirectory(otherAppRoot);
        var devPy = Path.Combine(devScriptsDir, "usbip_attach.py");
        File.WriteAllText(devPy, "#!/usr/bin/env python3\n");

        Assert.Equal(
            Path.GetFullPath(devPy),
            Path.GetFullPath(SensorRoute.ResolveAttachScriptPath(otherAppRoot, devBaseDir)));

        // 4. Graceful legacy fallback: <appRoot>/runtime/sensors/usbip_attach.py
        var legacyRoot = Path.Combine(_tempRoot, "attach-legacy");
        var legacyBaseDir = Path.Combine(_tempRoot, "attach-legacy-base");
        var legacyDir = Path.Combine(legacyRoot, "runtime", "sensors");
        Directory.CreateDirectory(legacyDir);
        Directory.CreateDirectory(legacyBaseDir);
        var legacyPy = Path.Combine(legacyDir, "usbip_attach.py");
        File.WriteAllText(legacyPy, "#!/usr/bin/env python3\n");

        Assert.Equal(
            Path.GetFullPath(legacyPy),
            Path.GetFullPath(SensorRoute.ResolveAttachScriptPath(legacyRoot, legacyBaseDir)));
    }

    [Fact]
    public void UserDataPaths_ResolvePublishRoot_RecognizesRuntimeScriptsMarker()
    {
        var resourcesRoot = Path.Combine(_tempRoot, "scripts-only-layout", "resources");
        var engineDir = Path.Combine(resourcesRoot, "runtime", "engine");
        var scriptsDir = Path.Combine(resourcesRoot, "runtime", "scripts");
        Directory.CreateDirectory(engineDir);
        Directory.CreateDirectory(scriptsDir);

        var appRoot = UserDataPaths.ResolvePublishRoot(engineDir);

        Assert.Equal(Path.GetFullPath(resourcesRoot), Path.GetFullPath(appRoot));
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
