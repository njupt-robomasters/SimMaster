using System.Buffers.Binary;
using System.Diagnostics;
using System.Text;
using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class EngineAssetLocatorAndShutdownTests : IDisposable
{
    private readonly string _tempRoot;

    public EngineAssetLocatorAndShutdownTests()
    {
        _tempRoot = Path.Combine(Path.GetTempPath(), $"sm-locator-shutdown-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Fact]
    public void ResolveSimRenderAssets_FindsSiblingPackagedRuntimeRenderAssets_WithZeroWarnings()
    {
        var resourcesRoot = Path.Combine(_tempRoot, "packaged", "resources");
        var webAssetsRoot = Path.Combine(resourcesRoot, "app", "web", "assets");
        var renderAssetsRoot = Path.Combine(resourcesRoot, "runtime", "render", "assets");

        var webField = Path.Combine(webAssetsRoot, "arenas", "rmuc2027_7v7", "field.glb");
        var nativeField = Path.Combine(renderAssetsRoot, "arenas", "rmuc2027_7v7", "field.glb");
        Directory.CreateDirectory(Path.GetDirectoryName(webField)!);
        Directory.CreateDirectory(Path.GetDirectoryName(nativeField)!);

        WriteMinimalGlb(webField, "{\"asset\":{\"version\":\"2.0\"},\"extensionsRequired\":[\"EXT_meshopt_compression\",\"EXT_texture_webp\"]}");
        WriteMinimalGlb(nativeField, "{\"asset\":{\"version\":\"2.0\"}}");

        var primaryAssets = EngineAssetLocator.BuildAssetSlotPaths(webAssetsRoot);
        var infos = new List<string>();
        var warns = new List<string>();

        var resolved = EngineAssetLocator.ResolveSimRenderAssets(
            primaryAssets,
            simRenderAvailable: true,
            logInfo: (_, msg) => infos.Add(msg),
            logWarn: (_, msg) => warns.Add(msg));

        Assert.Empty(warns);
        Assert.NotEmpty(infos);
        Assert.Equal(Path.GetFullPath(renderAssetsRoot), Path.GetFullPath(resolved.AssetsRootDir!));
    }

    [Fact]
    public void ResolveSimRenderAssets_ChecksSimRenderExeDirAssets_BeforeWarning()
    {
        var webAssetsRoot = Path.Combine(_tempRoot, "custom-layout", "web-assets");
        var customExeDir = Path.Combine(_tempRoot, "custom-layout", "native-bin");
        var exeAssetsRoot = Path.Combine(customExeDir, "assets");
        var fakeExe = Path.Combine(customExeDir, "SimRender.exe");

        var webField = Path.Combine(webAssetsRoot, "arenas", "rmuc2027_7v7", "field.glb");
        var nativeField = Path.Combine(exeAssetsRoot, "arenas", "rmuc2027_7v7", "field.glb");
        Directory.CreateDirectory(Path.GetDirectoryName(webField)!);
        Directory.CreateDirectory(Path.GetDirectoryName(nativeField)!);
        File.WriteAllText(fakeExe, "stub");

        WriteMinimalGlb(webField, "{\"asset\":{\"version\":\"2.0\"},\"extensionsRequired\":[\"EXT_meshopt_compression\"]}");
        WriteMinimalGlb(nativeField, "{\"asset\":{\"version\":\"2.0\"}}");

        var primaryAssets = EngineAssetLocator.BuildAssetSlotPaths(webAssetsRoot);
        var warns = new List<string>();

        var resolved = EngineAssetLocator.ResolveSimRenderAssets(
            primaryAssets,
            simRenderAvailable: true,
            logInfo: (_, _) => { },
            logWarn: (_, msg) => warns.Add(msg),
            simRenderExecutablePath: fakeExe);

        Assert.Empty(warns);
        Assert.Equal(Path.GetFullPath(exeAssetsRoot), Path.GetFullPath(resolved.AssetsRootDir!));
    }

    [Fact]
    public void ResolveSimRenderAssets_WarnsOnlyWhenUncompressedAssetsAreTrulyMissing()
    {
        var isolatedWebAssetsRoot = Path.Combine(_tempRoot, "isolated", "app", "web", "assets");
        var webField = Path.Combine(isolatedWebAssetsRoot, "arenas", "rmuc2027_7v7", "field.glb");
        Directory.CreateDirectory(Path.GetDirectoryName(webField)!);
        WriteMinimalGlb(webField, "{\"asset\":{\"version\":\"2.0\"},\"extensionsRequired\":[\"EXT_meshopt_compression\",\"EXT_texture_webp\"]}");

        var primaryAssets = EngineAssetLocator.BuildAssetSlotPaths(isolatedWebAssetsRoot);
        var warns = new List<string>();

        var resolved = EngineAssetLocator.ResolveSimRenderAssets(
            primaryAssets,
            simRenderAvailable: true,
            logInfo: (_, _) => { },
            logWarn: (_, msg) => warns.Add(msg));

        Assert.Single(warns);
        Assert.Equal(Path.GetFullPath(isolatedWebAssetsRoot), Path.GetFullPath(resolved.AssetsRootDir!));
    }

    [Fact]
    public async Task EngineProcess_FastStdinEofShutdown_ExitsZeroWithZeroFatalErrors()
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

        var psi = new ProcessStartInfo
        {
            FileName = dotnetHost,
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
        // Close stdin IMMEDIATELY to simulate fast `--headless-check` cancellation race during startup!
        proc.StandardInput.Close();

        var stdoutTask = proc.StandardOutput.ReadToEndAsync();
        var stderrTask = proc.StandardError.ReadToEndAsync();

        using var timeoutCts = new CancellationTokenSource(TimeSpan.FromSeconds(15));
        await proc.WaitForExitAsync(timeoutCts.Token);
        var stderr = await stderrTask;
        _ = await stdoutTask;

        Assert.True(proc.ExitCode == 0, $"Expected exit code 0, got {proc.ExitCode}. stderr: {stderr}");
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
