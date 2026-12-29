using System.Net;
using System.Text.Json;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class EngineCacheClearTests : IDisposable
{
    private readonly string _tempRoot;

    public EngineCacheClearTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"cache-clear-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Fact]
    public async Task PostApiCacheClear_DeletesShaderAndPhysicsCaches_WhilePreservingSettingsLogsAndChromiumCacheData()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var configDir = Path.Combine(_tempRoot, "config");
        var logsDir = Path.Combine(_tempRoot, "logs");
        var cacheDir = Path.Combine(configDir, "cache");
        var shadersDir = Path.Combine(cacheDir, "shaders");
        var nestedShadersDir = Path.Combine(shadersDir, "nested");
        var physicsDir = Path.Combine(cacheDir, "physics");
        var chromiumCacheDataDir = Path.Combine(cacheDir, "Cache_Data");

        Directory.CreateDirectory(nestedShadersDir);
        Directory.CreateDirectory(physicsDir);
        Directory.CreateDirectory(chromiumCacheDataDir);
        Directory.CreateDirectory(logsDir);

        // Protected user data & sibling Chromium Cache_Data
        var settingsPath = Path.Combine(configDir, "settings.json");
        var desktopConfigPath = Path.Combine(configDir, "desktop-config.json");
        var logFilePath = Path.Combine(logsDir, "desktop.log");
        var chromiumDataPath = Path.Combine(chromiumCacheDataDir, "data_0");
        await File.WriteAllTextAsync(settingsPath, "{\"language\":\"zh-CN\"}");
        await File.WriteAllTextAsync(desktopConfigPath, "{\"gpuPreference\":\"high-performance\"}");
        await File.WriteAllTextAsync(logFilePath, "keep-me\n");
        await File.WriteAllBytesAsync(chromiumDataPath, new byte[64]);

        // Derived render shader/PSO cache + MuJoCo physics cache + manifest + temp file
        var psoPath = Path.Combine(shadersDir, "pso_d3d12.bin");
        var dxilPath = Path.Combine(shadersDir, "scene_0123456789abcdef.dxil");
        var nestedBlobPath = Path.Combine(nestedShadersDir, "ray_aabb.dxil");
        var mjbPath = Path.Combine(physicsDir, "hil-rmuc2027_7v7-wheel_leg-abcdef0123456789.mjb");
        var manifestPath = Path.Combine(cacheDir, "manifest.json");
        var lockPath = Path.Combine(cacheDir, ".manifest.lock");
        var strayTmpPath = Path.Combine(cacheDir, "manifest.json.1234.tmp");

        await File.WriteAllBytesAsync(psoPath, new byte[2048]);
        await File.WriteAllBytesAsync(dxilPath, new byte[1024]);
        await File.WriteAllBytesAsync(nestedBlobPath, new byte[512]);
        await File.WriteAllBytesAsync(mjbPath, new byte[4096]);
        await File.WriteAllTextAsync(manifestPath, "{\"schemaVersion\":1,\"entries\":{}}");
        await File.WriteAllBytesAsync(lockPath, []);
        await File.WriteAllBytesAsync(strayTmpPath, new byte[128]);

        var expectedMinBytes =
            2048L + 1024L + 512L + 4096L + new FileInfo(manifestPath).Length + 128L;

        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            ConfigDir = configDir,
            LogDir = logsDir,
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var http = new HttpClient { BaseAddress = new Uri(server.BaseHttpUrl) };
        await http.AuthorizeEngineAsync();
        using var resp = await http.PostAsync("/api/cache/clear", content: null);
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

        var body = await resp.Content.ReadAsStringAsync();
        var dto = JsonSerializer.Deserialize<CacheClearResponseDto>(body, EngineJson.Options);
        Assert.NotNull(dto);
        Assert.True(dto!.Ok);
        Assert.True(dto.RenderShaderCacheCleared);
        Assert.True(dto.PhysicsCacheCleared);
        Assert.Equal(0, dto.LockedFilesCount);
        Assert.False(dto.RestartRequired);
        Assert.Equal(6, dto.DeletedFiles);
        Assert.Equal(expectedMinBytes, dto.ClearedBytes);
        Assert.Equal(Path.GetFullPath(cacheDir), dto.CacheDir);
        Assert.Equal(Path.GetFullPath(shadersDir), dto.ShaderCachePath);

        // Derived cache directories & files deleted
        Assert.False(Directory.Exists(shadersDir));
        Assert.False(Directory.Exists(physicsDir));
        Assert.False(File.Exists(manifestPath));
        Assert.False(File.Exists(lockPath));
        Assert.False(File.Exists(strayTmpPath));

        // User settings, desktop config, logs, and Chromium Cache_Data preserved
        Assert.True(File.Exists(settingsPath));
        Assert.Equal("{\"language\":\"zh-CN\"}", await File.ReadAllTextAsync(settingsPath));
        Assert.True(File.Exists(desktopConfigPath));
        Assert.True(File.Exists(logFilePath));
        Assert.True(File.Exists(chromiumDataPath));
    }

    [Fact]
    public async Task PostApiCacheClear_SupportsExplicitCacheDirOverride_AndHandlesEmptyCacheIdempotently()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var configDir = Path.Combine(_tempRoot, "cfg-override");
        var logsDir = Path.Combine(_tempRoot, "logs-override");
        var customCacheDir = Path.Combine(_tempRoot, "custom-cache-root");
        var shadersDir = Path.Combine(customCacheDir, "shaders");
        Directory.CreateDirectory(shadersDir);

        var spvPath = Path.Combine(shadersDir, "pbr_main_1234.spv");
        await File.WriteAllBytesAsync(spvPath, new byte[768]);

        var parsed = EngineCliOptions.Parse([
            "--port", "0",
            "--assets-dir", Path.Combine(repoRoot, "assets"),
            "--config-dir", configDir,
            "--log-dir", logsDir,
            "--cache-dir", customCacheDir,
            "--loopback-only"
        ]);
        Assert.Equal(Path.GetFullPath(customCacheDir), parsed.CacheDir);

        await using var server = new EngineServer(parsed);
        await server.StartAsync();

        using var http = new HttpClient { BaseAddress = new Uri(server.BaseHttpUrl) };
        await http.AuthorizeEngineAsync();
        using var firstResp = await http.PostAsync("/api/cache/clear", content: null);
        Assert.Equal(HttpStatusCode.OK, firstResp.StatusCode);
        var first = JsonSerializer.Deserialize<CacheClearResponseDto>(
            await firstResp.Content.ReadAsStringAsync(), EngineJson.Options)!;
        Assert.True(first.Ok);
        Assert.True(first.RenderShaderCacheCleared);
        Assert.Equal(1, first.DeletedFiles);
        Assert.Equal(768L, first.ClearedBytes);
        Assert.Equal(Path.GetFullPath(shadersDir), first.ShaderCachePath);
        Assert.False(File.Exists(spvPath));

        // Second call on empty cache succeeds idempotently
        using var secondResp = await http.PostAsync("/api/cache/clear", content: null);
        Assert.Equal(HttpStatusCode.OK, secondResp.StatusCode);
        var second = JsonSerializer.Deserialize<CacheClearResponseDto>(
            await secondResp.Content.ReadAsStringAsync(), EngineJson.Options)!;
        Assert.True(second.Ok);
        Assert.True(second.RenderShaderCacheCleared);
        Assert.Equal(0, second.DeletedFiles);
        Assert.Equal(0L, second.ClearedBytes);
        Assert.Equal(0, second.LockedFilesCount);
        Assert.False(second.RestartRequired);
    }

    [Fact]
    public async Task PostApiCacheClear_HandlesLockedShaderFileGracefully_WithoutThrowing()
    {
        if (!OperatingSystem.IsWindows())
            return;

        var repoRoot = TestPaths.FindRepoRoot();
        var configDir = Path.Combine(_tempRoot, "cfg-lock");
        var logsDir = Path.Combine(_tempRoot, "logs-lock");
        var shadersDir = Path.Combine(configDir, "cache", "shaders");
        Directory.CreateDirectory(shadersDir);

        var lockedPath = Path.Combine(shadersDir, "pso_d3d12.bin");
        var unlockedPath = Path.Combine(shadersDir, "shadow_pass.dxil");
        await File.WriteAllBytesAsync(lockedPath, new byte[1024]);
        await File.WriteAllBytesAsync(unlockedPath, new byte[512]);

        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            ConfigDir = configDir,
            LogDir = logsDir,
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var lockStream = new FileStream(lockedPath, FileMode.Open, FileAccess.ReadWrite, FileShare.None);
        using var http = new HttpClient { BaseAddress = new Uri(server.BaseHttpUrl) };
        await http.AuthorizeEngineAsync();
        using var resp = await http.PostAsync("/api/cache/clear", content: null);
        Assert.Equal(HttpStatusCode.OK, resp.StatusCode);

        var dto = JsonSerializer.Deserialize<CacheClearResponseDto>(
            await resp.Content.ReadAsStringAsync(), EngineJson.Options)!;
        Assert.False(dto.Ok);
        Assert.False(dto.RenderShaderCacheCleared);
        Assert.True(dto.RestartRequired);
        Assert.Equal(1, dto.LockedFilesCount);
        Assert.Equal(1, dto.DeletedFiles);
        Assert.Equal(512L, dto.ClearedBytes);
        Assert.False(File.Exists(unlockedPath));
        Assert.True(File.Exists(lockedPath));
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
