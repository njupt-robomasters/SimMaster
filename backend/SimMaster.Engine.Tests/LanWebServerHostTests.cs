using System.Net;
using System.Net.WebSockets;
using SimMaster.Core;
using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class LanWebServerHostTests : IDisposable
{
    private readonly string _tempRoot;

    public LanWebServerHostTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"lanweb-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Fact]
    public async Task DefaultOff_ToggleOnPort0_ServesStaticNoCacheAndWs_ThenToggleOff()
    {
        var webDir = Path.Combine(_tempRoot, "dist-web");
        var assetsDir = Path.Combine(webDir, "assets");
        var logsDir = Path.Combine(_tempRoot, "logs");
        Directory.CreateDirectory(assetsDir);
        Directory.CreateDirectory(logsDir);

        await File.WriteAllTextAsync(Path.Combine(webDir, "index.html"), "<!doctype html><html><body>SimMaster Web</body></html>");
        await File.WriteAllTextAsync(Path.Combine(assetsDir, "manifest.json"), """{"version":"0.13.0","files":[]}""");

        using var logger = new RollingLogger(logsDir, SimMaster.Core.LogLevel.Info, componentName: "Test", filePrefix: "Test");
        var logBuf = new RollingLogBuffer(128);

        var wsReady = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var host = new LanWebServerHost(
            webDir,
            assetsDir,
            async (ws, _, ct) =>
            {
                wsReady.TrySetResult();
                var buf = new byte[128];
                while (ws.State == WebSocketState.Open && !ct.IsCancellationRequested)
                {
                    var res = await ws.ReceiveAsync(buf, ct);
                    if (res.MessageType == WebSocketMessageType.Close)
                    {
                        await ws.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "ok", CancellationToken.None);
                        break;
                    }
                }
            },
            logger,
            logBuf);

        // Strictly OFF by default
        var initial = host.GetStatus();
        Assert.False(initial.Enabled);
        Assert.Equal(0, initial.Port);
        Assert.Empty(initial.Urls);
        Assert.Equal(0, initial.ConnectedClients);

        // Toggle ON using random ephemeral port 0
        var onStatus = await host.ToggleAsync(enabled: true, requestedPort: 0);
        Assert.True(onStatus.Enabled);
        Assert.True(onStatus.Port > 0);
        Assert.NotEmpty(onStatus.Urls);
        Assert.All(onStatus.Urls, u => Assert.Contains($":{onStatus.Port}", u));

        using var http = new HttpClient { BaseAddress = new Uri($"http://127.0.0.1:{onStatus.Port}") };

        // Verify root / and /index.html served with no-cache + CORS + PNA
        var rootResp = await http.GetAsync("/");
        Assert.Equal(HttpStatusCode.OK, rootResp.StatusCode);
        Assert.Contains("SimMaster Web", await rootResp.Content.ReadAsStringAsync());
        Assert.Contains("no-cache", rootResp.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);

        var idxResp = await http.GetAsync("/index.html");
        Assert.Equal(HttpStatusCode.OK, idxResp.StatusCode);
        Assert.Contains("SimMaster Web", await idxResp.Content.ReadAsStringAsync());
        Assert.Contains("no-cache", idxResp.Headers.CacheControl?.ToString() ?? string.Empty, StringComparison.OrdinalIgnoreCase);
        Assert.Equal("true", idxResp.Headers.GetValues("Access-Control-Allow-Private-Network").First());
        Assert.Equal("*", idxResp.Headers.GetValues("Access-Control-Allow-Origin").First());

        // Verify SPA fallback route serves index.html and path traversal is blocked
        var spaResp = await http.GetAsync("/lobby/room/123456");
        Assert.Equal(HttpStatusCode.OK, spaResp.StatusCode);
        Assert.Contains("SimMaster Web", await spaResp.Content.ReadAsStringAsync());

        var traversalResp = await http.GetAsync("/..%2F..%2Fsecret.txt");
        Assert.Equal(HttpStatusCode.NotFound, traversalResp.StatusCode);

        // Verify manifest.json served with strict no-cache, no-store, must-revalidate
        var manifestResp = await http.GetAsync("/assets/manifest.json");
        Assert.Equal(HttpStatusCode.OK, manifestResp.StatusCode);
        var manifestCacheControl = manifestResp.Headers.CacheControl?.ToString() ?? string.Empty;
        Assert.Contains("no-cache", manifestCacheControl, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("no-store", manifestCacheControl, StringComparison.OrdinalIgnoreCase);
        Assert.Contains("must-revalidate", manifestCacheControl, StringComparison.OrdinalIgnoreCase);

        // Verify /ws gateway accepts connection and tracks connectedClients
        using (var wsClient = new ClientWebSocket())
        {
            await wsClient.ConnectAsync(new Uri($"ws://127.0.0.1:{onStatus.Port}/ws"), CancellationToken.None);
            await wsReady.Task.WaitAsync(TimeSpan.FromSeconds(3));
            Assert.Equal(1, host.GetStatus().ConnectedClients);
            await wsClient.CloseAsync(WebSocketCloseStatus.NormalClosure, "done", CancellationToken.None);
        }

        // Toggle OFF cleanly stops server
        var offStatus = await host.ToggleAsync(enabled: false);
        Assert.False(offStatus.Enabled);
        Assert.Equal(0, offStatus.Port);
        Assert.Empty(offStatus.Urls);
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

internal static class TestPaths
{
    public static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (Directory.Exists(Path.Combine(dir.FullName, "backend"))
                && Directory.Exists(Path.Combine(dir.FullName, "proto")))
            {
                return dir.FullName;
            }
            dir = dir.Parent;
        }
        return Path.GetFullPath(Path.Combine(AppContext.BaseDirectory, "..", "..", "..", "..", ".."));
    }
}
