using System.IO.Compression;
using System.Net;
using System.Net.Http.Json;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Security.Cryptography;
using System.Text.Json.Nodes;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Engine.Services;
using SimMaster.Physics;
using SimMaster.Sensors;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class EngineAssetBlobTests : IDisposable
{
    private const string Plan = "/v1/assets/plan";
    private const string Commit = "/v1/assets/commit";
    private const string Blobs = "/v1/assets/blobs/";
    private const string Header = "X-SimMaster-Client";
    private readonly string _work = Path.Combine(TestPaths.FindRepoRoot(), "tmp", "engine-assets", Guid.NewGuid().ToString("N"));
    private static readonly string Assets = Path.Combine(TestPaths.FindRepoRoot(), "assets");
    private readonly Dictionary<string, byte[]> _content = [];
    private EngineServer Server(bool local = false) => new(new EngineCliOptions
    {
        Port = 0, LoopbackOnly = true, AssetsDir = local ? Assets : Path.Combine(_work, "missing"),
        ConfigDir = Path.Combine(_work, "config"), LogDir = Path.Combine(_work, "logs"), CacheDir = Path.Combine(_work, "cache")
    });

    private AssetEntry Entry(string path, byte[] content)
    {
        var hash = Convert.ToHexString(SHA256.HashData(content)).ToLowerInvariant();
        _content[hash] = content;
        return new(path, hash, content.Length);
    }

    private AssetEntry FileEntry(string file) =>
        Entry(Path.GetRelativePath(Assets, file).Replace('\\', '/'), File.ReadAllBytes(file));

    private AssetPlan Scene(bool includeRobot)
    {
        IEnumerable<string> tree(string prefix) => Directory.EnumerateFiles(Path.Combine(Assets, prefix), "*", SearchOption.AllDirectories);
        return new([FileEntry(Path.Combine(Assets, "manifest.json")), ..tree("arenas/lab_flat").Select(FileEntry),
            ..(includeRobot ? tree("robots/wheel_leg").Select(FileEntry) : [])]);
    }

    private AssetEntry Archive(string? extra = null, float? lidarHeight = null)
    {
        using var bytes = new MemoryStream();
        using (var zip = new ZipArchive(bytes, ZipArchiveMode.Create, true))
        {
            var root = Path.Combine(Assets, "robots", "wheel_leg");
            foreach (var file in Directory.EnumerateFiles(root, "*", SearchOption.AllDirectories))
            {
                var name = "我的战车 1/" + Path.GetRelativePath(root, file).Replace('\\', '/');
                if (lidarHeight is null || Path.GetFileName(file) != "robot.json")
                {
                    zip.CreateEntryFromFile(file, name);
                    continue;
                }
                var robot = JsonNode.Parse(File.ReadAllText(file))!;
                robot["mounts"]!["lidars"]![0]!["localPose"]!["xyz"]![2] = lidarHeight.Value;
                using var writer = new StreamWriter(zip.CreateEntry(name).Open());
                writer.Write(robot.ToJsonString());
            }
            if (extra != null) zip.CreateEntry(extra);
            zip.CreateEntry("我的战车 1/imported.txt");
        }
        return Entry("imports/wheel_leg.zip", bytes.ToArray());
    }

    private static async Task<ClientWebSocket> Authorize(EngineServer engine, HttpClient http, bool local)
    {
        var token = await http.AuthorizeEngineAsync();
        var socket = await EngineAccessTests.Connect(engine.WebSocketUrl, token, "https://simmaster.pages.dev");
        var welcome = (await EngineAccessTests.Hello(socket, token)).GetProperty("payload");
        Assert.Equal(local, welcome.GetProperty("assetsLocal").GetBoolean());
        Assert.True(welcome.GetProperty("lease").GetProperty("isSelfActiveController").GetBoolean());
        http.DefaultRequestHeaders.Remove(Header);
        http.DefaultRequestHeaders.Add(Header, welcome.GetProperty("assetSession").GetString());
        return socket;
    }

    private static async Task<AssetDelta> Delta(HttpClient http, AssetPlan plan)
    {
        using var reply = await http.PostAsJsonAsync(Plan, plan);
        reply.EnsureSuccessStatusCode();
        return (await reply.Content.ReadFromJsonAsync<AssetDelta>())!;
    }

    private async Task Upload(HttpClient http, AssetDelta delta)
    {
        await Parallel.ForEachAsync(delta.Missing, new ParallelOptions { MaxDegreeOfParallelism = 3 }, async (hash, ct) =>
        {
            using var put = await http.PutAsync(Blobs + hash, new ByteArrayContent(_content[hash]), ct);
            Assert.Equal(HttpStatusCode.NoContent, put.StatusCode);
        });
    }

    private void VerifyPhysics(EngineServer engine)
    {
        var assets = engine.Session.AssetView;
        Assert.True(File.Exists(assets.GetArenaFieldGlbPath(ArenaMapId.LabFlat)));
        var robot = EngineAssetLocator.ResolveRobotDescriptor(assets, "wheel_leg");
        Assert.Equal(2, robot.Boards.Count);
        using var world = MujocoArenaPhysicsWorld.LoadForHil(ArenaMapId.LabFlat, RobotSlotId.Red3Infantry, robot,
            assets, Path.Combine(_work, "hil"));
    }

    [Fact]
    public async Task CancelledRestoreLeavesTheCurrentUploadPlanIntact()
    {
        var store = new AssetBlobStore(_work, AssetSlotLocator.FromRoot(Assets), _ => { });
        var entry = Archive();
        var delta = await store.PlanAsync(new([entry]), () => true, CancellationToken.None);
        Assert.Equal(entry.Sha256, Assert.Single(delta.Missing));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            store.PlanAsync(new([]), () => true, new CancellationToken(true)));
        using var data = new MemoryStream(_content[entry.Sha256]);
        await store.PutAsync(entry.Sha256, entry.Size, data, () => true, CancellationToken.None);
        Assert.Empty((await store.PlanAsync(new([entry]), () => true, CancellationToken.None)).Missing);
    }

    [Fact]
    public async Task ActiveLidarFollowsZipReplacementRestoreAndSeatChangesWithoutRemountingUsb()
    {
        await using var engine = Server(local: true);
        await engine.StartAsync();
        using var http = new HttpClient { BaseAddress = new Uri(engine.BaseHttpUrl) };
        using var ws = await Authorize(engine, http, true);
        using var sink = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        int target = ((IPEndPoint)sink.Client.LocalEndPoint!).Port;
        var host = engine.Session;
        await host.Sensors.HandleConfigureAsync("access-test", new SensorsConfigurePayload(
            Enabled: true, UsbipPort: 0, Mid360UdpEnabled: true, Mid360TargetHost: "127.0.0.1", Mid360TargetPort: target),
            host.ActiveProfileId, null, null);
        var original = Assert.Single(host.Mid360Feed!.Sensors);
        var camera = host.Sensors.ActiveUsbIpServer;
        Assert.NotNull(camera);

        async Task Publish(AssetPlan plan)
        {
            await Upload(http, await Delta(http, plan));
            Assert.Equal(HttpStatusCode.NoContent, (await http.PostAsJsonAsync(Commit, plan)).StatusCode);
            Assert.Same(camera, host.Sensors.ActiveUsbIpServer);
            Assert.Equal(target, host.GetSensorsStatus().Mid360TargetPort);
        }

        async Task CheckLidar(int expectedHeightMm)
        {
            var bridge = Assert.IsType<Mid360Bridge>(host.Mid360Bridge);
            var config = JsonNode.Parse(bridge.ConfigJson)!["lidar_configs"]![0]!["extrinsic_parameter"]!;
            Assert.Equal(expectedHeightMm, config["z"]!.GetValue<int>());
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            var frame = Mid360BinaryFrameParser.Encode(0, 5_000_000_000UL, 1, [new Mid360Point(1, 2, 3)]);
            await ws.SendAsync(frame, WebSocketMessageType.Binary, true, timeout.Token);
            var packet = await sink.ReceiveAsync(timeout.Token);
            Assert.Equal(bridge.PointPort, packet.RemoteEndPoint.Port);
            Assert.Equal(Mid360Protocol.DataHeader + 14, packet.Buffer.Length);
        }

        var unchanged = host.Mid360Bridge;
        await Publish(new([Archive()]));
        Assert.Same(unchanged, host.Mid360Bridge);

        await Publish(new([Archive(lidarHeight: 0.417f)]));
        Assert.Equal(0.417f, Assert.Single(host.Mid360Feed!.Sensors).LocalPositionMj.Z);
        Assert.NotSame(unchanged, host.Mid360Bridge);
        await CheckLidar(417);
        await Publish(new([]));
        Assert.Equal(original, Assert.Single(host.Mid360Feed!.Sensors));
        await CheckLidar((int)MathF.Round(original.LocalPositionMj.Z * 1000));

        await host.HandleStartArenaAsync(new SimStartArenaPayload("lab_flat", null, "tunnel_sentry", 7),
            null, "access-test", CancellationToken.None);
        var sentry = EngineAssetLocator.ResolveRobotDescriptor(host.AssetView, "tunnel_sentry");
        var mount = Assert.Single(sentry.Lidars);
        Assert.Equal(mount, Assert.Single(host.Mid360Feed!.Sensors));
        await CheckLidar((int)MathF.Round(mount.LocalPositionMj.Z * 1000));
        Assert.Same(camera, host.Sensors.ActiveUsbIpServer);
        ws.Abort();
    }

    [Fact]
    public async Task RenderOnlyViewDetachesMissingIdleBoardsWithoutSelectingAnotherVehicle()
    {
        await using var engine = Server();
        await engine.StartAsync();
        using var http = new HttpClient { BaseAddress = new Uri(engine.BaseHttpUrl) };
        using var ws = await Authorize(engine, http, false);
        async Task Publish(AssetPlan plan)
        {
            await Upload(http, await Delta(http, plan));
            Assert.Equal(HttpStatusCode.NoContent, (await http.PostAsJsonAsync(Commit, plan)).StatusCode);
        }

        var first = Scene(true);
        await Publish(first);
        Assert.Equal(2, engine.Session.GetMcuBoardsSnapshot().Count);
        var alternate = Directory.EnumerateFiles(Path.Combine(Assets, "robots", "tunnel_sentry"),
            "*", SearchOption.AllDirectories).Select(FileEntry);
        await Publish(new AssetPlan([..Scene(false).Files, ..alternate]));
        Assert.Equal("wheel_leg", engine.Session.ActiveProfileId);
        Assert.Empty(engine.Session.GetMcuBoardsSnapshot());
        Assert.DoesNotContain(Directory.EnumerateFiles(Path.Combine(_work, "logs"), "*", SearchOption.AllDirectories),
            file => TestPaths.ReadActiveLog(file).Any(line => line.Contains("Could not load ECU boards")));
        await Publish(first);
        Assert.Equal(2, engine.Session.GetMcuBoardsSnapshot().Count);
        ws.Abort();
    }

    [Fact]
    public async Task EmptyPortableRoot_UsesOnlyVerifiedBlobsAndRestartsWithoutAnyPut()
    {
        var plan = Scene(true);
        for (int pass = 0; pass < 2; pass++)
        {
            await using var engine = Server();
            await engine.StartAsync();
            using var http = new HttpClient { BaseAddress = new Uri(engine.BaseHttpUrl) };
            Assert.Null(engine.Session.AssetView.AssetManifestPath);
            Assert.Equal(HttpStatusCode.Forbidden, (await http.PostAsJsonAsync(Plan, plan)).StatusCode);
            using var ws = await Authorize(engine, http, false);
            var delta = await Delta(http, plan);
            Assert.False(delta.Ready);
            if (pass == 0)
            {
                Assert.Equal(_content.Count, delta.Missing.Length);
                var hash = delta.Missing.First();
                var correct = _content[hash];
                var wrong = correct.ToArray();
                wrong[0] ^= 1;
                foreach (var bytes in new[] { wrong, correct[..^1] })
                    Assert.Equal(HttpStatusCode.BadRequest, (await http.PutAsync(Blobs + hash, new ByteArrayContent(bytes))).StatusCode);
                Assert.Equal(HttpStatusCode.BadRequest, (await http.PostAsJsonAsync(Commit, plan)).StatusCode);
                await Upload(http, delta with { Missing = [..delta.Missing, hash] });
            }
            else Assert.Empty(delta.Missing);
            Assert.Equal(HttpStatusCode.NoContent, (await http.PostAsJsonAsync(Commit, plan)).StatusCode);
            Assert.True((await Delta(http, plan)).Ready);
            VerifyPhysics(engine);
            if (pass == 0)
            {
                var field = plan.Files.Single(f => f.Path.EndsWith("/field.glb"));
                var damaged = _content[field.Sha256].ToArray();
                damaged[^1] ^= 1;
                await File.WriteAllBytesAsync(Path.Combine(_work, "cache", "blobs", field.Sha256), damaged);
                var repair = await Delta(http, plan);
                Assert.Equal(field.Sha256, Assert.Single(repair.Missing));
                await Upload(http, repair);
                var resume = await Delta(http, plan);
                Assert.Empty(resume.Missing);
                Assert.False(resume.Ready);
                Assert.Equal(HttpStatusCode.NoContent, (await http.PostAsJsonAsync(Commit, plan)).StatusCode);
                Assert.Equal(_content[field.Sha256], File.ReadAllBytes(engine.Session.AssetView.LabFlatFieldGlbPath!));
            }
            var view = engine.Session.AssetView;
            http.DefaultRequestHeaders.Remove(Header);
            http.DefaultRequestHeaders.Add(Header, "wrong");
            Assert.Equal(HttpStatusCode.Forbidden, (await http.PostAsJsonAsync(Commit, plan)).StatusCode);
            Assert.Same(view, engine.Session.AssetView);
            ws.Abort();
        }
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task ZipAndOfficialViewsRejectEscapesAndSwitchAtomically(bool local)
    {
        await using var engine = Server(local);
        await engine.StartAsync();
        using var http = new HttpClient { BaseAddress = new Uri(engine.BaseHttpUrl) };
        using var ws = await Authorize(engine, http, local);
        var original = engine.Session.AssetView;
        AssetPlan official = local ? new([]) : Scene(false);
        if (local) Assert.True((await Delta(http, official)).Ready);
        var overlay = new AssetPlan([..official.Files, Archive()]);
        var delta = await Delta(http, overlay);
        if (local) Assert.Single(delta.Missing);
        await Upload(http, delta);
        Assert.Equal(HttpStatusCode.NoContent, (await http.PostAsJsonAsync(Commit, overlay)).StatusCode);
        var published = engine.Session.AssetView;
        Assert.True(engine.Session.AssetStore.Overridden);
        var marker = Path.Combine("robots", "wheel_leg", "imported.txt");
        Assert.True(File.Exists(Path.Combine(published.AssetsRootDir!, marker)));
        Assert.False(File.Exists(Path.Combine(Assets, marker)));
        VerifyPhysics(engine);
        foreach (var malicious in new[] { "我的战车 1/../outside.txt", "我的战车 1/../", "我的战车 1/other/robot.json" })
        {
            var bad = new AssetPlan([..official.Files, Archive(malicious)]);
            await Upload(http, await Delta(http, bad));
            Assert.Equal(HttpStatusCode.BadRequest, (await http.PostAsJsonAsync(Commit, bad)).StatusCode);
            Assert.Same(published, engine.Session.AssetView);
        }
        var traversal = new AssetPlan([..official.Files, Entry("robots/../escape.txt", [1])]);
        Assert.Equal(HttpStatusCode.BadRequest, (await http.PostAsJsonAsync(Plan, traversal)).StatusCode);
        if (local)
        {
            Assert.False((await Delta(http, official)).Ready);
            Assert.Equal(HttpStatusCode.NoContent, (await http.PostAsJsonAsync(Commit, official)).StatusCode);
            Assert.Same(original, engine.Session.AssetView);
            Assert.False(engine.Session.AssetStore.Overridden);
            Assert.Empty((await Delta(http, overlay)).Missing);
            Assert.Equal(HttpStatusCode.NoContent, (await http.PostAsJsonAsync(Commit, overlay)).StatusCode);
            Assert.Same(published, engine.Session.AssetView);
            var conflict = new AssetPlan([overlay.Files[^1] with { Path = "imports/WHEEL_LEG.zip" }]);
            await Upload(http, await Delta(http, conflict));
            Assert.Equal(HttpStatusCode.BadRequest, (await http.PostAsJsonAsync(Commit, conflict)).StatusCode);
            Assert.Same(published, engine.Session.AssetView);
        }
        ws.Abort();
    }

    public void Dispose()
    {
        if (Directory.Exists(_work)) Directory.Delete(_work, true);
    }
}
