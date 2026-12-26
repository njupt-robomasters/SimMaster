using System.Text.Json;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class RenderStartupProgressTests
{
    [Fact]
    public void ParseLoadProgressParams_ExtractsShaderCountsColdFlagAndClampsPendingProgress()
    {
        using var doc = JsonDocument.Parse("""
        {
          "stage": "shaders",
          "label": "编译着色器与光照",
          "percent": 42,
          "current": 4,
          "total": 9,
          "coldCompile": true,
          "ready": false
        }
        """);

        var parsed = RenderProcessManager.ParseLoadProgressParams(doc.RootElement);
        Assert.Equal("shaders", parsed.Stage);
        Assert.Equal(0.42, parsed.Progress, precision: 6);
        Assert.Equal(4, parsed.Current);
        Assert.Equal(9, parsed.Total);
        Assert.True(parsed.ColdCompile);
        Assert.Equal("编译着色器与光照", parsed.Message);
        Assert.False(parsed.Ready);
    }

    [Theory]
    [InlineData("compile_shaders", "shaders")]
    [InlineData("first_frame", "shaders")]
    [InlineData("build_bvh", "accel")]
    [InlineData("accel", "accel")]
    [InlineData("load_field", "arenas")]
    [InlineData("preload_arenas", "arenas")]
    [InlineData("init_gpu", "arenas")]
    [InlineData("ready", "ready")]
    public void ParseLoadProgressParams_NormalizesCanonicalStages(string rawStage, string expectedStage)
    {
        using var doc = JsonDocument.Parse($"{{\"stage\":\"{rawStage}\",\"percent\":100}}");
        var parsed = RenderProcessManager.ParseLoadProgressParams(doc.RootElement);
        Assert.Equal(expectedStage, parsed.Stage);
        if (expectedStage == "ready")
        {
            Assert.True(parsed.Ready);
            Assert.Equal(1.0, parsed.Progress, precision: 6);
        }
        else
        {
            Assert.False(parsed.Ready);
            Assert.Equal(0.99, parsed.Progress, precision: 6);
        }
    }

    [Fact]
    public void RenderStatusDto_SerializesOptionalStartupFieldsOnlyWhenPresent()
    {
        var idle = new RenderStatusDto(
            Available: true,
            Running: false,
            ShmName: "",
            Width: 1280,
            Height: 720,
            BackendName: "Render · D3D12",
            ActiveGpu: "RTX 4070");

        var idleJson = JsonSerializer.Serialize(idle, EngineJson.Options);
        Assert.DoesNotContain("startupStage", idleJson, StringComparison.Ordinal);
        Assert.DoesNotContain("startupProgress", idleJson, StringComparison.Ordinal);

        var compiling = idle with
        {
            Running = true,
            ShmName = "simmaster_fb_1",
            StartupStage = "shaders",
            StartupProgress = 0.44,
            StartupCurrent = 4,
            StartupTotal = 9,
            StartupColdCompile = true,
            StartupMessage = "Compiling shaders"
        };

        var compilingJson = JsonSerializer.Serialize(compiling, EngineJson.Options);
        using var parsed = JsonDocument.Parse(compilingJson);
        var root = parsed.RootElement;
        Assert.Equal("shaders", root.GetProperty("startupStage").GetString());
        Assert.Equal(0.44, root.GetProperty("startupProgress").GetDouble(), precision: 6);
        Assert.Equal(4, root.GetProperty("startupCurrent").GetInt32());
        Assert.Equal(9, root.GetProperty("startupTotal").GetInt32());
        Assert.True(root.GetProperty("startupColdCompile").GetBoolean());
        Assert.Equal("Compiling shaders", root.GetProperty("startupMessage").GetString());
    }
}
