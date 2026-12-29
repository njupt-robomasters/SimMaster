using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Engine.Services;
using Xunit;

namespace SimMaster.Engine.Tests;

/// <summary>
/// Cross-end WS protocol contract guard ensuring every canonical C# WebSocket message type
/// routed or emitted by SimMaster.Engine exists in web/src/contracts/LocalEngineProtocol.ts,
/// and enforcing Gate 1 / dead-file / legacy-alias cleanup invariants.
/// </summary>
public sealed class LocalEngineProtocolParityTests : IDisposable
{
    private readonly string _tempRoot;

    public LocalEngineProtocolParityTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"parity-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Theory]
    [InlineData(typeof(EngineHelloPayload), "EngineHelloPayload")]
    [InlineData(typeof(EngineWelcomePayload), "EngineWelcomePayload")]
    [InlineData(typeof(AssetEntry), "EngineAssetEntry")]
    [InlineData(typeof(AssetPlan), "EngineAssetPlan")]
    [InlineData(typeof(AssetDelta), "EngineAssetDelta")]
    [InlineData(typeof(SensorsConfigurePayload), "SensorsConfigurePayload")]
    [InlineData(typeof(SensorsBridgeStatusDto), "SensorsBridgeStatus")]
    [InlineData(typeof(SensorSerialNodeInfoDto), "SensorSerialNodeInfo")]
    [InlineData(typeof(CameraLiveSettingsDto), "CameraLiveSettings")]
    [InlineData(typeof(SensorsWslListResponseDto), "SensorsWslListResponse")]
    [InlineData(typeof(EngineRenderConfigurePayload), "EngineRenderConfigurePayload")]
    [InlineData(typeof(RenderStatusDto), "RenderProcessStatus")]
    [InlineData(typeof(RenderAdapterDetailDto), "RenderAdapterDetail")]
    [InlineData(typeof(EngineCapabilitiesDto), "EngineCapabilities")]
    [InlineData(typeof(EngineLogsBundleResp), "EngineLogsBundleResp")]
    [InlineData(typeof(McuStartHilPayload), "McuStartHilPayload")]
    [InlineData(typeof(McuUpdateConfigPayload), "McuUpdateConfigPayload")]
    [InlineData(typeof(McuScopeSubscribePayload), "McuScopeSubscribePayload")]
    [InlineData(typeof(McuOpenOcdTogglePayload), "McuOpenOcdTogglePayload")]
    [InlineData(typeof(McuHilStatusDto), "McuHilStatusPayload")]
    [InlineData(typeof(McuHilPosePayload), "McuHilPosePayload")]
    [InlineData(typeof(McuScopeSampleDto), "McuScopeSample")]
    [InlineData(typeof(McuMotorTelemetryDto), "McuMotorTelemetry")]
    [InlineData(typeof(McuEnergyTelemetryDto), "McuEnergyTelemetry")]
    [InlineData(typeof(McuBatteryTelemetryDto), "McuBatteryTelemetry")]
    [InlineData(typeof(McuCapacitorTelemetryDto), "McuCapacitorTelemetry")]
    public void WireFields_MatchPublicTypeScriptContract(Type dto, string name)
    {
        var file = name switch
        {
            "EngineCapabilities" => "EngineCapabilities.ts",
            "SensorsBridgeStatus" or "SensorSerialNodeInfo" or "CameraLiveSettings" => "ISimulationSession.ts",
            _ => "LocalEngineProtocol.ts"
        };
        var path = Path.Combine(TestPaths.FindRepoRoot(), "web", "src", "contracts", file);
        var declaration = Regex.Match(File.ReadAllText(path),
            @"export interface " + name + @"\s*\{(?<fields>.*?)\r?\n\}", RegexOptions.Singleline);
        Assert.True(declaration.Success, $"Missing {name} in {file}");
        var web = Regex.Matches(declaration.Groups["fields"].Value, @"^[ \t]+(\w+)\??\s*:", RegexOptions.Multiline)
            .Select(match => match.Groups[1].Value).Order(StringComparer.Ordinal).ToArray();
        var engine = dto.GetProperties().Select(p => JsonNamingPolicy.CamelCase.ConvertName(p.Name))
            .Order(StringComparer.Ordinal).ToArray();
        Assert.Equal(engine, web);
    }

    [Fact]
    public void CanonicalWsTypes_MatchTypeScriptContract_OneToOne()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var tsContractPath = Path.Combine(repoRoot, "web", "src", "contracts", "LocalEngineProtocol.ts");
        Assert.True(File.Exists(tsContractPath), $"Missing TS contract: {tsContractPath}");

        var tsSource = File.ReadAllText(tsContractPath);
        var tsClientTypes = ExtractTsConstStringArray(tsSource, "LOCAL_ENGINE_CLIENT_MESSAGE_TYPES");
        var tsServerTypes = ExtractTsConstStringArray(tsSource, "LOCAL_ENGINE_SERVER_MESSAGE_TYPES");

        Assert.NotEmpty(tsClientTypes);
        Assert.NotEmpty(tsServerTypes);

        // Verify exact 1-to-1 parity between C# router canonical registries and TS contract arrays.
        var missingInTsClient = EngineEnvelopeRouter.CanonicalClientMessageTypes.Except(tsClientTypes, StringComparer.Ordinal).OrderBy(s => s).ToArray();
        var extraInTsClient = tsClientTypes.Except(EngineEnvelopeRouter.CanonicalClientMessageTypes, StringComparer.Ordinal).OrderBy(s => s).ToArray();
        Assert.True(missingInTsClient.Length == 0, $"Client WS types missing in LocalEngineProtocol.ts: {string.Join(", ", missingInTsClient)}");
        Assert.True(extraInTsClient.Length == 0, $"Client WS types in LocalEngineProtocol.ts not handled by C# router: {string.Join(", ", extraInTsClient)}");

        var missingInTsServer = EngineEnvelopeRouter.CanonicalServerMessageTypes.Except(tsServerTypes, StringComparer.Ordinal).OrderBy(s => s).ToArray();
        var extraInTsServer = tsServerTypes.Except(EngineEnvelopeRouter.CanonicalServerMessageTypes, StringComparer.Ordinal).OrderBy(s => s).ToArray();
        Assert.True(missingInTsServer.Length == 0, $"Server WS types missing in LocalEngineProtocol.ts: {string.Join(", ", missingInTsServer)}");
        Assert.True(extraInTsServer.Length == 0, $"Server WS types in LocalEngineProtocol.ts not emitted by C# engine: {string.Join(", ", extraInTsServer)}");
    }

    [Fact]
    public void CSharpServicesSource_AllRoutedAndEmittedWsTypes_AreInTsContract()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var tsSource = File.ReadAllText(Path.Combine(repoRoot, "web", "src", "contracts", "LocalEngineProtocol.ts"));
        var tsClientTypes = ExtractTsConstStringArray(tsSource, "LOCAL_ENGINE_CLIENT_MESSAGE_TYPES");
        var tsServerTypes = ExtractTsConstStringArray(tsSource, "LOCAL_ENGINE_SERVER_MESSAGE_TYPES");

        var servicesDir = Path.Combine(repoRoot, "backend", "SimMaster.Engine", "Services");
        var routerSource = File.ReadAllText(Path.Combine(servicesDir, "EngineEnvelopeRouter.cs"));

        // Every switch case in RouteTextEnvelopeAsync must be registered in TS client contract.
        var switchMatch = Regex.Match(routerSource, @"switch\s*\(type\)\s*\{(?<body>[\s\S]*?)default:", RegexOptions.CultureInvariant);
        Assert.True(switchMatch.Success, "Could not locate switch(type) in EngineEnvelopeRouter.cs");
        var routedCases = Regex.Matches(switchMatch.Groups["body"].Value, @"case\s+""(?<name>[a-zA-Z0-9._-]+)""\s*:")
            .Select(m => m.Groups["name"].Value)
            .ToHashSet(StringComparer.Ordinal);

        Assert.NotEmpty(routedCases);
        Assert.Equal(EngineEnvelopeRouter.CanonicalClientMessageTypes.OrderBy(s => s), routedCases.OrderBy(s => s));
        Assert.All(routedCases, msgType => Assert.Contains(msgType, tsClientTypes));

        // Every outbound WS message sent across all Services/*.cs must be registered in TS server contract.
        var sendPattern = new Regex(
            @"(?:SendReplyAsync|SendToClientAsync)\s*\([^,\r\n]+,\s*""(?<type>[a-zA-Z0-9._-]+)""|(?:BroadcastAsync|BroadcastPersonalizedAsync)\s*\(\s*""(?<type>[a-zA-Z0-9._-]+)""",
            RegexOptions.CultureInvariant);

        var emittedTypes = new HashSet<string>(StringComparer.Ordinal);
        foreach (var csFile in Directory.EnumerateFiles(servicesDir, "*.cs"))
        {
            var content = File.ReadAllText(csFile);
            foreach (Match match in sendPattern.Matches(content))
            {
                emittedTypes.Add(match.Groups["type"].Value);
            }
        }

        Assert.NotEmpty(emittedTypes);
        var uncontractedServerTypes = emittedTypes.Except(tsServerTypes, StringComparer.Ordinal).OrderBy(s => s).ToArray();
        Assert.True(uncontractedServerTypes.Length == 0,
            $"Outbound C# WS types missing from LocalEngineProtocol.ts: {string.Join(", ", uncontractedServerTypes)}");
        Assert.Equal(EngineEnvelopeRouter.CanonicalServerMessageTypes.OrderBy(s => s), emittedTypes.OrderBy(s => s));
    }

    [Fact]
    public async Task DeadLegacyWsAliases_AreRejectedAsUnknownMessageType()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var ws = new ClientWebSocket();
        await ws.ConnectEngineAsync(server, CancellationToken.None);

        await SendEnvelopeAsync(ws, "hello-1", "engine.hello", new EngineHelloPayload(1, "0.13.0", "parity-cli", "browser", "Parity Test"));
        _ = await ReceiveTypeAsync(ws, "engine.welcome", e => e.Id == "hello-1");

        string[] removedAliases =
        [
            "net.relay",
            "net.relayFrame",
            "sim.input",
            "mcu.startSession",
            "mcu.stopSession",
            "sim.matchSnapshot",
            "lan.discover",
            "lan.hostRoom",
            "lan.stopHost",
            "lan.webServerToggle",
            "lan.webserver.toggle",
            "renderer.configure",
            "logs.bundle"
        ];
        foreach (var alias in removedAliases)
        {
            var reqId = $"legacy-{alias}";
            await SendEnvelopeAsync(ws, reqId, alias, new { });
            var errEnv = await ReceiveTypeAsync(ws, "engine.error", e => e.Id == reqId);
            var err = errEnv.Payload.Deserialize<EngineErrorPayload>(EngineJson.Options)!;
            Assert.Equal("UNKNOWN_MESSAGE_TYPE", err.Code);
        }

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public void ArchitectureGuards_DeadFilesRemoved_AndNoWheelLegOrDistPreviewHardcoding()
    {
        var repoRoot = TestPaths.FindRepoRoot();

        // Dead files removed from SimMaster.Core and SimMaster.Engine
        Assert.False(File.Exists(Path.Combine(repoRoot, "backend", "SimMaster.Core", "ArenaTunnel.cs")));
        Assert.False(File.Exists(Path.Combine(repoRoot, "backend", "SimMaster.Core", "TaskExtensions.cs")));
        Assert.False(File.Exists(Path.Combine(repoRoot, "backend", "SimMaster.Engine", "Services", "LanDiscoveryService.cs")));
        Assert.False(File.Exists(Path.Combine(repoRoot, "backend", "SimMaster.Engine", "Services", "LanWebServerHost.cs")));

        // Engine binds loopback-only: zero mDNS (5353), LAN web server (18088), multicast, or wildcard 0.0.0.0 binds
        // outside the explicit WSL2 sensor bridge coordinator.
        var engineSrcDir = Path.Combine(repoRoot, "backend", "SimMaster.Engine");
        foreach (var csFile in Directory.EnumerateFiles(engineSrcDir, "*.cs", SearchOption.AllDirectories))
        {
            var fileName = Path.GetFileName(csFile);
            if (string.Equals(fileName, "SensorsBridgeCoordinator.cs", StringComparison.OrdinalIgnoreCase))
                continue;
            var src = File.ReadAllText(csFile);
            Assert.DoesNotContain("IPAddress.Any", src, StringComparison.Ordinal);
            Assert.DoesNotContain("0.0.0.0", src, StringComparison.Ordinal);
            Assert.DoesNotContain("MulticastOption", src, StringComparison.Ordinal);
            Assert.DoesNotContain("224.0.0.251", src, StringComparison.Ordinal);
            Assert.DoesNotContain("18088", src, StringComparison.Ordinal);
            Assert.DoesNotContain("5353", src, StringComparison.Ordinal);
        }

        // Capabilities DTO exposes neither mDNS nor embedded LAN web server flags
        var capProps = typeof(EngineCapabilitiesDto).GetProperties().Select(p => p.Name).ToArray();
        Assert.DoesNotContain(capProps, p => p.Contains("Mdns", StringComparison.OrdinalIgnoreCase));
        Assert.DoesNotContain(capProps, p => p.Contains("LanWebServer", StringComparison.OrdinalIgnoreCase));

        // Gate 1: No WheelLeg* properties on AssetSlotPaths
        var assetProps = typeof(AssetSlotPaths).GetProperties().Select(p => p.Name).ToArray();
        Assert.DoesNotContain(assetProps, p => p.Contains("WheelLeg", StringComparison.OrdinalIgnoreCase));
        Assert.Contains("AssetManifestPath", assetProps);

        // EngineAssetLocator has zero dist-preview and zero wheel_leg hardcoding
        var locatorSource = File.ReadAllText(Path.Combine(repoRoot, "backend", "SimMaster.Engine", "Services", "EngineAssetLocator.cs"));
        Assert.DoesNotContain("dist-preview", locatorSource, StringComparison.OrdinalIgnoreCase);
        Assert.DoesNotContain("wheel_leg", locatorSource, StringComparison.OrdinalIgnoreCase);

        // Catalog/manifest-driven robot discovery works cleanly even with Web Meshopt GLBs
        var assets = EngineAssetLocator.DiscoverAssets(Path.Combine(repoRoot, "assets"));
        var robots = EngineAssetLocator.EnumerateRobotDescriptors(assets);
        Assert.NotEmpty(robots);
        Assert.Contains(robots, r => string.Equals(r.ProfileId, EngineAssetLocator.ResolveDefaultProfileId(assets), StringComparison.Ordinal));

        // Native render web-compressed GLB extension detection works cleanly
        var fieldGlb = assets.Rmuc2027FieldGlbPath;
        if (fieldGlb is not null && File.Exists(fieldGlb))
        {
            Assert.True(EngineAssetLocator.HasWebCompressedGlbExtensions(fieldGlb));
        }
        Assert.False(EngineAssetLocator.HasWebCompressedGlbExtensions(Path.Combine(_tempRoot, "missing.glb")));
    }

    private static HashSet<string> ExtractTsConstStringArray(string tsSource, string constName)
    {
        var match = Regex.Match(
            tsSource,
            $@"export\s+const\s+{Regex.Escape(constName)}\s*=\s*\[(?<body>[\s\S]*?)\]\s*as\s+const\s*;",
            RegexOptions.CultureInvariant);
        Assert.True(match.Success, $"Could not find exported const array '{constName}' in LocalEngineProtocol.ts");

        return Regex.Matches(match.Groups["body"].Value, @"'([^']+)'")
            .Select(m => m.Groups[1].Value)
            .ToHashSet(StringComparer.Ordinal);
    }

    private static async Task SendEnvelopeAsync<T>(ClientWebSocket ws, string? id, string type, T payload)
    {
        var json = JsonSerializer.SerializeToUtf8Bytes(new OutgoingEngineEnvelope<T>(id, type, payload), EngineJson.Options);
        await ws.SendAsync(json, WebSocketMessageType.Text, endOfMessage: true, CancellationToken.None);
    }

    private static async Task<IncomingEngineEnvelope> ReceiveTypeAsync(
        ClientWebSocket ws,
        string expectedType,
        Func<IncomingEngineEnvelope, bool>? predicate = null)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        var buf = new byte[64 * 1024];
        using var ms = new MemoryStream();

        while (!cts.IsCancellationRequested)
        {
            ms.SetLength(0);
            WebSocketReceiveResult res;
            do
            {
                res = await ws.ReceiveAsync(buf, cts.Token);
                if (res.MessageType == WebSocketMessageType.Close)
                    throw new EndOfStreamException($"WebSocket closed while waiting for '{expectedType}'.");
                ms.Write(buf, 0, res.Count);
            }
            while (!res.EndOfMessage);

            var text = Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
            var env = JsonSerializer.Deserialize<IncomingEngineEnvelope>(text, EngineJson.Options);
            if (env is not null
                && string.Equals(env.Type, expectedType, StringComparison.Ordinal)
                && (predicate is null || predicate(env)))
            {
                return env;
            }
        }

        throw new TimeoutException($"Timed out waiting for WS message '{expectedType}'.");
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
