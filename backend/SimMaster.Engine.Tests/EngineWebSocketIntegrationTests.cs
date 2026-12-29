using System.Buffers.Binary;
using System.Diagnostics;
using System.Net;
using System.Net.Sockets;
using System.Net.WebSockets;
using System.Text;
using System.Text.Json;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Server;
using SimMaster.Engine.Services;
using SimMaster.Mcu;
using SimMaster.Sensors;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed partial class EngineWebSocketIntegrationTests : IDisposable
{
    private readonly string _tempRoot;

    public EngineWebSocketIntegrationTests()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        _tempRoot = Path.Combine(repoRoot, "tmp", "engine-test", $"ws-{Guid.NewGuid():N}");
        Directory.CreateDirectory(_tempRoot);
    }

    [Fact]
    public async Task HealthAndWsLifecycle_HelloWelcome_TakeoverSeamless_SmicBinary_LogsBundle()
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
        Assert.True(server.BoundPort > 0);

        // 1. Verify GET /health and OPTIONS PNA preflight headers
        using var http = new HttpClient { BaseAddress = new Uri(server.BaseHttpUrl) };
        var healthResp = await http.GetAsync("/health");
        Assert.Equal(HttpStatusCode.OK, healthResp.StatusCode);
        Assert.Equal("true", healthResp.Headers.GetValues("Access-Control-Allow-Private-Network").First());
        Assert.Equal("*", healthResp.Headers.GetValues("Access-Control-Allow-Origin").First());

        var health = JsonSerializer.Deserialize<HealthResponseDto>(
            await healthResp.Content.ReadAsStringAsync(), EngineJson.Options);
        Assert.NotNull(health);
        Assert.True(health!.Ok);
        Assert.Equal("0.13.0", health.EngineVersion);
        Assert.Equal(Environment.ProcessId, health.Pid);
        Assert.Equal(1, health.ProtocolVersion);
        Assert.Equal(server.BoundPort, health.Port);

        using var preflightReq = new HttpRequestMessage(HttpMethod.Options, "/health");
        var preflightResp = await http.SendAsync(preflightReq);
        Assert.Equal(HttpStatusCode.NoContent, preflightResp.StatusCode);
        Assert.Equal("true", preflightResp.Headers.GetValues("Access-Control-Allow-Private-Network").First());

        // 2. Client 1 connects -> hello -> welcome (automatically ActiveController)
        using var ws1 = new ClientWebSocket();
        await ws1.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);

        await SendEnvelopeAsync(ws1, "req-1", "engine.hello", new EngineHelloPayload(
            ProtocolVersion: 1,
            AppVersion: "0.13.0",
            ClientId: "browser-1",
            ClientKind: "browser",
            ClientLabel: "Chrome Main"));

        var welcome1Env = await ReceiveTypeAsync(ws1, "engine.welcome");
        Assert.Equal("req-1", welcome1Env.Id);
        var welcome1 = welcome1Env.Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        Assert.Equal(1, welcome1.ProtocolVersion);
        Assert.Equal("0.13.0", welcome1.EngineVersion);
        Assert.True(welcome1.Capabilities.LocalEngineConnected);
        Assert.True(welcome1.Lease.IsSelfActiveController);
        Assert.Equal("browser-1", welcome1.Lease.ActiveControllerClientId);
        Assert.Equal(1, welcome1.Lease.LeaseEpoch);
        Assert.NotEmpty(welcome1.Gpus);

        // Client 1 enables sensors (USB/IP on ephemeral port 0) so we verify takeover does NOT interrupt it!
        await SendEnvelopeAsync(ws1, "req-sens", "sensors.configure", new SensorsConfigurePayload(
            Enabled: true,
            CameraMode: "uvc-mjpeg",
            CameraWidth: 128,
            CameraHeight: 96,
            CameraFps: 60,
            UsbipPort: 0));

        var sensStatusEnv = await ReceiveTypeAsync(ws1, "sensors.status");
        var sensStatus = sensStatusEnv.Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.True(sensStatus.Enabled);
        Assert.True(sensStatus.UsbipListening);
        var originalUsbipPort = sensStatus.UsbipPort;
        Assert.True(originalUsbipPort > 0);

        // 3. Client 2 connects -> joins in read-only follower mode
        using var ws2 = new ClientWebSocket();
        await ws2.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);

        await SendEnvelopeAsync(ws2, "req-2", "engine.hello", new EngineHelloPayload(
            ProtocolVersion: 1,
            AppVersion: "0.13.0",
            ClientId: "electron-2",
            ClientKind: "electron",
            ClientLabel: "Desktop Shell"));

        var welcome2Env = await ReceiveTypeAsync(ws2, "engine.welcome");
        var welcome2 = welcome2Env.Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        Assert.False(welcome2.Lease.IsSelfActiveController);
        Assert.Equal("browser-1", welcome2.Lease.ActiveControllerClientId);
        Assert.Equal(2, welcome2.Lease.ConnectedClientsCount);
        Assert.True(welcome2.Capabilities.IsElectronShell);

        // Follower attempting write gets control.rejected
        await SendEnvelopeAsync(ws2, "req-deny", "render.configure", new EngineRenderConfigurePayload(false, 1280, 720));
        var rejectedEnv = await ReceiveTypeAsync(ws2, "control.rejected");
        Assert.Equal("req-deny", rejectedEnv.Id);

        // 4. Client 2 sends control.takeover -> atomic seamless transfer without interrupting USB/IP sensor bridge!
        await SendEnvelopeAsync(ws2, "req-takeover", "control.takeover", new EngineControlTakeoverReq("electron-2", "user-click"));

        var lease1After = (await ReceiveTypeAsync(ws1, "control.leaseChanged", predicate: e =>
            e.Payload.GetProperty("leaseEpoch").GetInt64() >= 2)).Payload.Deserialize<ControlLeaseStateDto>(EngineJson.Options)!;
        var lease2After = (await ReceiveTypeAsync(ws2, "control.leaseChanged", predicate: e =>
            e.Payload.GetProperty("leaseEpoch").GetInt64() >= 2)).Payload.Deserialize<ControlLeaseStateDto>(EngineJson.Options)!;

        Assert.False(lease1After.IsSelfActiveController);
        Assert.True(lease2After.IsSelfActiveController);
        Assert.Equal("electron-2", lease1After.ActiveControllerClientId);
        Assert.Equal("electron-2", lease2After.ActiveControllerClientId);
        Assert.Equal(lease1After.LeaseEpoch, lease2After.LeaseEpoch);

        // Client 2 receives full live state snapshot showing sensor USB/IP bridge is STILL running on the exact same port!
        var takeoverPush = (await ReceiveTypeAsync(ws2, "engine.statePush", predicate: e => e.Id == "req-takeover"))
            .Payload.Deserialize<EngineStatePushPayload>(EngineJson.Options)!;
        Assert.NotNull(takeoverPush.Sensors);
        Assert.True(takeoverPush.Sensors!.Enabled);
        Assert.Equal(originalUsbipPort, takeoverPush.Sensors.UsbipPort);
        Assert.NotNull(takeoverPush.Match);

        // 5. Send SMIC RGBA8 binary frame over WS and verify IndustrialCameraBridge decodes & meters it
        var rgba = new byte[128 * 96 * 4];
        rgba[0] = 200; rgba[1] = 100; rgba[2] = 50; rgba[3] = 255;
        var smicPkt = SmicFrameParser.Encode(SmicCodec.Rgba8, 128, 96, 555_000_000UL, 1, rgba);
        await ws2.SendAsync(smicPkt, WebSocketMessageType.Binary, endOfMessage: true, CancellationToken.None);

        // Wait briefly for server to ingest binary frame
        var deadline = DateTime.UtcNow.AddSeconds(2);
        while (server.Session.CameraBridge.GetStats().DecodedFrames < 1 && DateTime.UtcNow < deadline)
            await Task.Delay(15);
        Assert.Equal(1, server.Session.CameraBridge.GetStats().DecodedFrames);

        // 6. Verify logs.setPolicy + logs.bundleRequest + sensors.wslList + mcu.vt13/openOcdToggle + render.configure + net.relayFrame
        Assert.Equal(2L * 1024L * 1024L, SimMaster.Core.RollingLogger.DefaultMaxFileBytes);
        Assert.Equal(10L * 1024L * 1024L, SimMaster.Core.RollingLogger.DefaultMaxTotalBytes);
        Assert.Equal(7, SimMaster.Core.RollingLogger.DefaultRetentionDays);
        Assert.Equal(10L * 1024L * 1024L, server.Session.Logger.MaxTotalBytes);
        Assert.Equal(7, server.Session.Logger.RetentionDays);

        await SendEnvelopeAsync(ws2, null, "logs.setPolicy", new EngineLogsSetPolicyPayload(
            Level: "Debug",
            MaxTotalBytes: 25L * 1024L * 1024L,
            RetentionDays: 14));
        var policyDeadline = DateTime.UtcNow.AddSeconds(2);
        while ((server.Session.Logger.MinLevel != SimMaster.Core.LogLevel.Debug
                || server.Session.Logger.MaxTotalBytes != 25L * 1024L * 1024L
                || server.Session.Logger.RetentionDays != 14)
               && DateTime.UtcNow < policyDeadline)
        {
            await Task.Delay(15);
        }
        Assert.Equal(SimMaster.Core.LogLevel.Debug, server.Session.Logger.MinLevel);
        Assert.Equal(25L * 1024L * 1024L, server.Session.Logger.MaxTotalBytes);
        Assert.Equal(14, server.Session.Logger.RetentionDays);

        var rolledDesktopLog = Path.Combine(options.LogDir, "desktop_20261225-000000.log");
        var activeDesktopLog = Path.Combine(options.LogDir, "desktop.log");
        File.WriteAllText(rolledDesktopLog, "2026-12-25 00:00:01.000 INFO  [DESKTOP] Rolled startup log\n");
        File.SetLastWriteTimeUtc(rolledDesktopLog, DateTime.UtcNow.AddMinutes(-5));
        File.WriteAllText(activeDesktopLog, "2026-12-25 00:05:01.000 WARN  [DESKTOP] Active GPU/SHM diagnostic line\n");
        File.SetLastWriteTimeUtc(activeDesktopLog, DateTime.UtcNow);

        await SendEnvelopeAsync(ws2, "req-logs", "logs.bundleRequest", new { });
        var logsResp = (await ReceiveTypeAsync(ws2, "logs.bundleResponse", e => e.Id == "req-logs"))
            .Payload.Deserialize<EngineLogsBundleResp>(EngineJson.Options)!;
        Assert.Contains("SimMaster.Engine", logsResp.EngineLogText);
        Assert.Contains("INFO  [BOOT]", logsResp.EngineLogText);
        Assert.DoesNotContain("[SimMaster]", logsResp.EngineLogText);
        Assert.NotNull(logsResp.DesktopLogText);
        Assert.Contains("Rolled startup log", logsResp.DesktopLogText!);
        Assert.Contains("Active GPU/SHM diagnostic line", logsResp.DesktopLogText!);
        Assert.True(
            logsResp.DesktopLogText!.IndexOf("Rolled startup log", StringComparison.Ordinal)
            < logsResp.DesktopLogText!.IndexOf("Active GPU/SHM diagnostic line", StringComparison.Ordinal),
            "Desktop log tail should preserve chronological order across rotated files.");
        Assert.False(string.IsNullOrWhiteSpace(logsResp.GeneratedAtIso));

        await SendEnvelopeAsync(ws2, "req-wsl", "sensors.wslList", new { });
        var wslResp = (await ReceiveTypeAsync(ws2, "sensors.wslList", e => e.Id == "req-wsl"))
            .Payload.Deserialize<SensorsWslListResponseDto>(EngineJson.Options)!;
        Assert.NotNull(wslResp.Distros);

        await SendEnvelopeAsync(ws2, null, "mcu.vt13", new McuVt13Payload(Mode: 1, LeftY: 0.5f, Trigger: true));
        await SendEnvelopeAsync(ws2, "req-ocd", "mcu.openOcdToggle", new McuOpenOcdTogglePayload(Enabled: true, GdbPort: 3333));
        var ocdResp = (await ReceiveTypeAsync(ws2, "mcu.telemetry", e => e.Id == "req-ocd"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        Assert.NotNull(ocdResp.Boards);

        await SendEnvelopeAsync(ws2, "req-sr-off", "render.configure", new EngineRenderConfigurePayload(false, 1280, 720));
        var srResp = (await ReceiveTypeAsync(ws2, "render.status", e => e.Id == "req-sr-off"))
            .Payload.Deserialize<RenderStatusDto>(EngineJson.Options)!;
        Assert.False(srResp.Running);

        var relayData = Convert.ToBase64String(Encoding.UTF8.GetBytes("hello-peer"));
        await SendEnvelopeAsync(ws2, null, "net.relayFrame", new EngineNetRelayPayload("browser-1", 3, relayData));
        var relayed = (await ReceiveTypeAsync(ws1, "net.relayFrame"))
            .Payload.Deserialize<EngineNetRelayPayload>(EngineJson.Options)!;
        Assert.Equal("electron-2", relayed.PeerId);
        Assert.Equal(3, relayed.Channel);
        Assert.Equal(relayData, relayed.DataBase64);

        await ws1.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
        await ws2.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public void PackagedElectronLayout_WithSpacesAndUnicode_ResolvesRootRenodeWebAssetsAndCliFlag()
    {
        var resourcesRoot = Path.Combine(_tempRoot, "测试 路径", "SimMaster Desktop", "resources");
        var engineDir = Path.Combine(resourcesRoot, "runtime", "engine");
        var renodeDir = Path.Combine(resourcesRoot, "runtime", "renode");
        var webDir = Path.Combine(resourcesRoot, "app", "web");
        var assetsDir = Path.Combine(webDir, "assets");
        var scriptsDir = Path.Combine(resourcesRoot, "runtime", "scripts");

        Directory.CreateDirectory(engineDir);
        Directory.CreateDirectory(renodeDir);
        Directory.CreateDirectory(assetsDir);
        Directory.CreateDirectory(scriptsDir);

        File.WriteAllText(Path.Combine(renodeDir, SimMaster.Core.Platform.PlatformServices.Executable("renode")), "");
        File.WriteAllText(Path.Combine(renodeDir, "f407.repl"), "");
        File.WriteAllText(Path.Combine(webDir, "index.html"), "<html></html>");
        File.WriteAllText(Path.Combine(assetsDir, "manifest.json"), "{}");
        File.WriteAllText(Path.Combine(scriptsDir, "usbip_attach.py"), "#!/usr/bin/env python3");

        var resolvedPaths = SimMaster.Core.UserDataPaths.Resolve(appBaseDir: engineDir);
        Assert.Equal(Path.GetFullPath(resourcesRoot), resolvedPaths.AppRootDir);
        File.WriteAllText(Path.Combine(renodeDir, "SimMaster.RenodePlugins.dll"), "");
        var runtimes = new McuRuntimeCatalog(new(), resolvedPaths.AppRootDir, null);
        Assert.Equal(Path.GetFullPath(renodeDir), runtimes.Find("renode"));

        var discoveredAssets = SimMaster.Core.AssetSlotLocator.Discover(engineDir);
        Assert.Equal(Path.GetFullPath(assetsDir), discoveredAssets.AssetsRootDir);
        Assert.Equal(Path.Combine(scriptsDir, "usbip_attach.py"), SimMaster.Core.Platform.SensorRoute.ResolveAttachScriptPath(resolvedPaths.AppRootDir));

        var cli = EngineCliOptions.Parse(["--exit-on-stdin-eof"]);
        Assert.True(cli.ExitOnStdinEof);
        Assert.True(cli.UseFallbackPortRange);
    }

    [Fact]
    public void RenderProcessManager_AcceptsCompressedPrimaryAssetsNatively_AndFailsFastWhenFieldMissing()
    {
        var resourcesRoot = Path.Combine(_tempRoot, "packaged-render", "resources");
        var engineDir = Path.Combine(resourcesRoot, "runtime", "engine");
        var renderDir = Path.Combine(resourcesRoot, "runtime", "render");
        var webAssetsRoot = Path.Combine(resourcesRoot, "app", "web", "assets");
        var webAssetsField = Path.Combine(webAssetsRoot, "arenas", "rmuc2027_7v7", "field.glb");

        Directory.CreateDirectory(engineDir);
        Directory.CreateDirectory(renderDir);
        Directory.CreateDirectory(Path.GetDirectoryName(webAssetsField)!);

        var fakeExe = Path.Combine(renderDir, SimMaster.Core.Platform.PlatformServices.Executable("render"));
        File.WriteAllText(fakeExe, "stub");

        // Primary compressed GLB declaring EXT_meshopt_compression + EXT_texture_webp + KHR_mesh_quantization
        WriteMinimalGlb(webAssetsField, "{\"asset\":{\"version\":\"2.0\"},\"extensionsRequired\":[\"EXT_meshopt_compression\",\"EXT_texture_webp\",\"KHR_mesh_quantization\"]}");

        var webAssets = EngineAssetLocator.BuildAssetSlotPaths(webAssetsRoot);
        var paths = SimMaster.Core.UserDataPaths.Resolve(appBaseDir: engineDir);

        var (resolved, compatible) = RenderProcessManager.ResolveCompatibleAssets(webAssets, paths, fakeExe);
        Assert.True(compatible);
        Assert.Equal(Path.GetFullPath(webAssetsRoot), Path.GetFullPath(resolved.AssetsRootDir!));

        // Explicit SIMMASTER_RENDER_ASSETS_DIR override still takes precedence when configured
        var customDir = Path.Combine(_tempRoot, "custom-render-assets");
        var customField = Path.Combine(customDir, "arenas", "rmuc2027_7v7", "field.glb");
        Directory.CreateDirectory(Path.GetDirectoryName(customField)!);
        WriteMinimalGlb(customField, "{\"asset\":{\"version\":\"2.0\"}}");
        var prevEnv = Environment.GetEnvironmentVariable("SIMMASTER_RENDER_ASSETS_DIR");
        try
        {
            Environment.SetEnvironmentVariable("SIMMASTER_RENDER_ASSETS_DIR", customDir);
            var (overrideResolved, overrideCompat) = RenderProcessManager.ResolveCompatibleAssets(webAssets, paths, fakeExe);
            Assert.True(overrideCompat);
            Assert.Equal(Path.GetFullPath(customDir), Path.GetFullPath(overrideResolved.AssetsRootDir!));
        }
        finally
        {
            Environment.SetEnvironmentVariable("SIMMASTER_RENDER_ASSETS_DIR", prevEnv);
        }

        // Truly missing field.glb in an isolated directory must still report incompatible
        var isolatedRoot = Path.Combine(Path.GetTempPath(), $"sm-isolated-{Guid.NewGuid():N}");
        try
        {
            var isoAssetsDir = Path.Combine(isolatedRoot, "resources", "app", "web", "assets");
            var isoRenderExe = Path.Combine(isolatedRoot, "resources", "runtime", "render", SimMaster.Core.Platform.PlatformServices.Executable("render"));
            Directory.CreateDirectory(isoAssetsDir);
            Directory.CreateDirectory(Path.GetDirectoryName(isoRenderExe)!);
            File.WriteAllText(isoRenderExe, "stub");

            var isoAssets = EngineAssetLocator.BuildAssetSlotPaths(isoAssetsDir);
            var isoPaths = SimMaster.Core.UserDataPaths.Resolve(appBaseDir: Path.Combine(isolatedRoot, "resources", "runtime", "engine"));
            var (_, isoCompat) = RenderProcessManager.ResolveCompatibleAssets(isoAssets, isoPaths, isoRenderExe);
            Assert.False(isoCompat);
        }
        finally
        {
            if (Directory.Exists(isolatedRoot))
                Directory.Delete(isolatedRoot, recursive: true);
        }
    }

    private static void WriteMinimalGlb(string path, string json)
    {
        var raw = Encoding.UTF8.GetBytes(json);
        int paddedLen = (raw.Length + 3) & ~3;
        var padded = new byte[paddedLen];
        Array.Copy(raw, padded, raw.Length);
        for (int i = raw.Length; i < paddedLen; i++) padded[i] = (byte)' ';

        var glb = new byte[12 + 8 + paddedLen];
        BinaryPrimitives.WriteUInt32LittleEndian(glb.AsSpan(0, 4), 0x46546C67u); // glTF
        BinaryPrimitives.WriteUInt32LittleEndian(glb.AsSpan(4, 4), 2u);
        BinaryPrimitives.WriteUInt32LittleEndian(glb.AsSpan(8, 4), (uint)glb.Length);
        BinaryPrimitives.WriteUInt32LittleEndian(glb.AsSpan(12, 4), (uint)paddedLen);
        BinaryPrimitives.WriteUInt32LittleEndian(glb.AsSpan(16, 4), 0x4E4F534Au); // JSON
        Array.Copy(padded, 0, glb, 20, paddedLen);
        File.WriteAllBytes(path, glb);
    }

    [Fact]
    public async Task McuFirmwareStorage_ValidatesElf32Upfront_PersistsViaBoardStorage_OfflineRestoreAndClear_AndIsolatesMipsPerProfile()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        var configDir = Path.Combine(_tempRoot, "config");
        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            RenodeDir = Path.Combine(_tempRoot, "no-renode"),
            QemuDir = Path.Combine(_tempRoot, "no-qemu"),
            ConfigDir = configDir,
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var ws = new ClientWebSocket();
        await ws.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(ws, "h-fw", "engine.hello", new EngineHelloPayload(1, "0.13.0", "fw-ctrl", "browser", "FW Test"));
        var welcome = (await ReceiveTypeAsync(ws, "engine.welcome", e => e.Id == "h-fw"))
            .Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        var initialUp = welcome.McuBoards.First(b => b.BoardId == "up");
        Assert.False(initialUp.UserFirmware);
        var factoryUpElf = initialUp.FirmwarePath;
        Assert.True(File.Exists(factoryUpElf));

        // 1. Raw .bin / .hex files MUST be rejected upfront by ELF32 header validation before BoardStorage import.
        var fakeBin = Path.Combine(_tempRoot, "raw_image.bin");
        await File.WriteAllBytesAsync(fakeBin, new byte[256]);
        await SendEnvelopeAsync(ws, "fw-bin", "mcu.loadFirmware", new McuLoadFirmwarePayload("wheel_leg", "up", fakeBin, Mips: 55));
        var binResp = (await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "fw-bin"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        var upAfterBin = binResp.Boards.First(b => b.BoardId == "up");
        Assert.Contains("ELF32", upAfterBin.FaultText, StringComparison.OrdinalIgnoreCase);
        Assert.Equal(factoryUpElf, upAfterBin.FirmwarePath);
        Assert.NotEqual(55, upAfterBin.Mips);
        var expectedOverridePath = Path.GetFullPath(Path.Combine(configDir, "user_data", "robots", "wheel_leg", "boards", "up", "firmware.elf"));
        Assert.False(File.Exists(expectedOverridePath));

        // 2. Valid ARM ELF32 persists via BoardStorage.ImportFirmware and records profile-scoped MIPS override.
        var customElf = Path.Combine(_tempRoot, "custom_up.elf");
        byte[] original = await File.ReadAllBytesAsync(factoryUpElf);
        await File.WriteAllBytesAsync(customElf, original);
        await SendEnvelopeAsync(ws, "fw-ok", "mcu.loadFirmware", new McuLoadFirmwarePayload("wheel_leg", "up", customElf, Mips: 62));
        var okResp = (await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "fw-ok"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        var upAfterImport = okResp.Boards.First(b => b.BoardId == "up");
        Assert.True(upAfterImport.UserFirmware);
        Assert.Null(upAfterImport.FaultText);
        Assert.Equal(expectedOverridePath, Path.GetFullPath(upAfterImport.FirmwarePath));
        Assert.True(File.Exists(expectedOverridePath));
        Assert.Equal(62, upAfterImport.Mips);

        byte[] rewritten = [.. original, 1];
        await File.WriteAllBytesAsync(customElf, rewritten);
        await SendEnvelopeAsync(ws, "fw-update", "mcu.loadFirmware", new McuLoadFirmwarePayload("wheel_leg", "up", customElf));
        var updated = (await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "fw-update"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!.Boards.First(b => b.BoardId == "up");
        Assert.True(updated.UserFirmware);
        Assert.Equal(expectedOverridePath, updated.FirmwarePath);
        Assert.Equal(rewritten, await File.ReadAllBytesAsync(updated.FirmwarePath));

        await SendEnvelopeAsync(ws, "rst-restart", "mcu.resetBoard", new McuResetBoardPayload("up", "Restart"));
        var restarted = (await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "rst-restart"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!.Boards.First(b => b.BoardId == "up");
        Assert.True(restarted.UserFirmware);
        Assert.Equal(expectedOverridePath, restarted.FirmwarePath);

        // 3. Offline Clear removes flash_nv.bin & w25q64.bin while preserving imported firmware.elf and refreshing FirmwarePath.
        var boardStorageDir = Path.GetDirectoryName(expectedOverridePath)!;
        var nvFile = Path.Combine(boardStorageDir, "flash_nv.bin");
        var extFile = Path.Combine(boardStorageDir, "w25q64.bin");
        await File.WriteAllBytesAsync(nvFile, [1, 2, 3, 4]);
        await File.WriteAllBytesAsync(extFile, [5, 6, 7, 8]);

        await SendEnvelopeAsync(ws, "rst-clear", "mcu.resetBoard", new McuResetBoardPayload("up", "Clear"));
        var clearResp = (await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "rst-clear"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        var upAfterClear = clearResp.Boards.First(b => b.BoardId == "up");
        Assert.True(upAfterClear.UserFirmware);
        Assert.False(File.Exists(nvFile));
        Assert.False(File.Exists(extFile));
        Assert.True(File.Exists(expectedOverridePath));
        Assert.Equal(expectedOverridePath, Path.GetFullPath(upAfterClear.FirmwarePath));
        Assert.Null(upAfterClear.FaultText);

        // 4. Offline Restore executes BoardStorage.RestoreDefaultFirmware() and refreshes FirmwarePath back to true factory ELF.
        await SendEnvelopeAsync(ws, "rst-restore", "mcu.resetBoard", new McuResetBoardPayload("up", "Restore"));
        var restoreResp = (await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "rst-restore"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        var upAfterRestore = restoreResp.Boards.First(b => b.BoardId == "up");
        Assert.False(upAfterRestore.UserFirmware);
        Assert.False(File.Exists(expectedOverridePath));
        Assert.Equal(Path.GetFullPath(factoryUpElf), Path.GetFullPath(upAfterRestore.FirmwarePath));
        Assert.Null(upAfterRestore.FaultText);

        // 5. MIPS override is keyed by (profileId, boardId) and never bleeds across robots.
        await SendEnvelopeAsync(ws, "arena-sentry", "sim.startArena", new SimStartArenaPayload("lab_flat", "default_studio", "tunnel_sentry", 7));
        var sentryPush = (await ReceiveTypeAsync(ws, "engine.statePush", e => e.Id == "arena-sentry"))
            .Payload.Deserialize<EngineStatePushPayload>(EngineJson.Options)!;
        Assert.NotNull(sentryPush.McuBoards);
        Assert.All(sentryPush.McuBoards!, b => Assert.NotEqual(62, b.Mips));

        // Switching back to wheel_leg retains wheel_leg/up MIPS=62.
        await SendEnvelopeAsync(ws, "arena-wl", "sim.startArena", new SimStartArenaPayload("lab_flat", "default_studio", "wheel_leg", 3));
        var wlPush = (await ReceiveTypeAsync(ws, "engine.statePush", e => e.Id == "arena-wl"))
            .Payload.Deserialize<EngineStatePushPayload>(EngineJson.Options)!;
        Assert.Equal(62, wlPush.McuBoards!.First(b => b.BoardId == "up").Mips);

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    [Fact]
    public async Task OpenOcdMultiBoardState_AndBoundedDispose()
    {
        Assert.Equal(45_000, McuHilSessionCoordinator.DefaultBootTimeoutMs);

        var repoRoot = TestPaths.FindRepoRoot();

        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            RenodeDir = Path.Combine(_tempRoot, "no-renode"),
            QemuDir = Path.Combine(_tempRoot, "no-qemu"),
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var ws = new ClientWebSocket();
        await ws.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(ws, "h-ocd", "engine.hello", new EngineHelloPayload(1, "0.13.0", "ocd-ctrl", "browser", "OCD Test"));
        _ = await ReceiveTypeAsync(ws, "engine.welcome", e => e.Id == "h-ocd");

        // Trigger a stale fault on board "up" first, then arm OpenOCD on "up" and switch to "down".
        await SendEnvelopeAsync(ws, "fw-bad", "mcu.loadFirmware", new McuLoadFirmwarePayload("wheel_leg", "up", Path.Combine(_tempRoot, "missing.elf")));
        var badTel = (await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "fw-bad"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        Assert.False(string.IsNullOrWhiteSpace(badTel.Boards.First(b => b.BoardId == "up").FaultText));

        await SendEnvelopeAsync(ws, "ocd-up", "mcu.openOcdToggle", new McuOpenOcdTogglePayload(Enabled: true, BoardId: "up", GdbPort: 3344));
        var ocdUp = (await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "ocd-up"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        Assert.Equal(3344, ocdUp.Boards.First(b => b.BoardId == "up").GdbPort);
        Assert.Null(ocdUp.Boards.First(b => b.BoardId == "up").FaultText);
        Assert.Equal(0, ocdUp.Boards.First(b => b.BoardId == "down").GdbPort);
        Assert.False(ocdUp.Boards.First(b => b.BoardId == "down").GdbConnected);

        // Switching target board to "down" MUST clear GdbPort=0 & GdbConnected=false on "up".
        await SendEnvelopeAsync(ws, "ocd-down", "mcu.openOcdToggle", new McuOpenOcdTogglePayload(Enabled: true, BoardId: "down", GdbPort: 3355));
        var ocdDown = (await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "ocd-down"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        Assert.Equal(0, ocdDown.Boards.First(b => b.BoardId == "up").GdbPort);
        Assert.False(ocdDown.Boards.First(b => b.BoardId == "up").GdbConnected);
        Assert.Equal(3355, ocdDown.Boards.First(b => b.BoardId == "down").GdbPort);
        Assert.Null(ocdDown.Boards.First(b => b.BoardId == "down").FaultText);

        await ws.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);

        var disposeSw = Stopwatch.StartNew();
        await server.DisposeAsync();
        disposeSw.Stop();
        Assert.True(disposeSw.Elapsed < TimeSpan.FromSeconds(4), $"DisposeAsync took {disposeSw.ElapsedMilliseconds}ms (> 4s budget).");
    }

    [Fact]
    public async Task RealRenodeHil_OpenOcdNoPortCollision_InvalidLoadPreservesHil_ArenaSwitchAndDisconnectCleanup_AndCompletedBroadcast()
    {
        var repoRoot = TestPaths.FindRepoRoot();
        // The bare tools/ download has no board descriptions. Exercise the
        // staged Renode plugin and .repl files when a local publish is available.
        var staged = Path.Combine(repoRoot, "build", "backend", System.Runtime.InteropServices.RuntimeInformation.RuntimeIdentifier,
            "publish", "runtime", "renode");
        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            RenodeDir = Directory.Exists(staged) ? staged : null,
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        var cdcEvents = new List<int>();
        server.Session.McuCdcChannelsChanged += channels =>
        {
            lock (cdcEvents) cdcEvents.Add(channels.Count);
        };

        using var ws1 = new ClientWebSocket();
        await ws1.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(ws1, "h1", "engine.hello", new EngineHelloPayload(1, "0.13.0", "hil-ctrl-1", "browser", "HIL Integration"));
        var welcome = (await ReceiveTypeAsync(ws1, "engine.welcome", e => e.Id == "h1"))
            .Payload.Deserialize<EngineWelcomePayload>(EngineJson.Options)!;
        if (options.RenodeDir is null && !welcome.Capabilities.AvailableMcuBackends.Contains("renode"))
            return;
        Assert.Contains("renode", welcome.Capabilities.AvailableMcuBackends);

        var (gdbPort, tclPort) = ReserveOpenOcdPorts();

        // Arm OpenOCD BEFORE HIL starts -> MUST auto-launch once HIL finishes booting!
        await SendEnvelopeAsync(ws1, "arm-ocd", "mcu.openOcdToggle", new McuOpenOcdTogglePayload(Enabled: true, BoardId: "up", GdbPort: gdbPort, TclPort: tclPort));
        var armedTel = (await ReceiveTypeAsync(ws1, "mcu.telemetry", e => e.Id == "arm-ocd"))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        Assert.Equal(gdbPort, armedTel.Boards.First(b => b.BoardId == "up").GdbPort);
        Assert.False(armedTel.Boards.First(b => b.BoardId == "up").GdbConnected);

        // Start real HIL -> boots cleanly and auto-launches OpenOCD on requested gdbPort (NEVER sim.DebugPort!).
        await SendEnvelopeAsync(ws1, null, "mcu.scopeSubscribe", new McuScopeSubscribePayload(true));
        await SendEnvelopeAsync(ws1, "start-1", "mcu.startHil", new McuStartHilPayload(ArenaId: "lab_flat", ProfileId: "wheel_leg", RobotId: 3, PublishHz: 60, Backend: "renode", PoseShmVersion: 1));
        var startStatus = (await ReceiveTypeAsync(ws1, "mcu.hilStatus", e => e.Id == "start-1", timeoutSec: 20))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        if (options.RenodeDir is null && !startStatus.Running && startStatus.Error?.Contains(".repl", StringComparison.OrdinalIgnoreCase) == true)
            return;

        Assert.True(startStatus.Running, $"Expected HIL to start cleanly, got error: {startStatus.Error}");
        var activeSim = server.Session.ActiveMcuSimulation;
        Assert.NotNull(activeSim);
        Assert.True(activeSim!.DebugPort > 0);
        var swd = Path.Combine(options.ConfigDir!, "user_data", "swd");
        Assert.Equal(activeSim.DebugPort.ToString(), File.ReadAllText(swd));
        Assert.NotEqual(activeSim.DebugPort, gdbPort);
        var upStarted = startStatus.Boards.First(b => b.BoardId == "up");
        var downStarted = startStatus.Boards.First(b => b.BoardId == "down");
        Assert.Equal(gdbPort, upStarted.GdbPort);
        Assert.True(upStarted.GdbConnected, $"Expected OpenOCD auto-launched on GDB port {gdbPort}, fault={upStarted.FaultText}");
        Assert.Null(upStarted.FaultText);
        Assert.Equal(0, downStarted.GdbPort);
        Assert.False(downStarted.GdbConnected);

        Assert.Equal("renode", startStatus.Backend);
        Assert.Equal(1, startStatus.PoseShm?.Version);
        Assert.NotEmpty(startStatus.PoseShm!.Joints);
        Assert.Equal(tclPort, startStatus.TclPort);
        Assert.True(welcome.Capabilities.CanUseOpenOcd);

        // Use the advertised Tcl listener immediately, with no startup delay.
        Assert.Equal("1", await QueryOpenOcdAsync(tclPort, "emberprobe_read_scatter version"));
        Assert.Equal("41c20f41\n13640710", await QueryOpenOcdAsync(tclPort,
            "emberprobe_read_scatter {0xe000ed00 32 1} {0xe0042000 32 1}"));
        var mismatch = await QueryOpenOcdAsync(tclPort,
            "proc _ep_target_word {address count} {}; foreach {_ep_field _ep_value} {idcode 00000483} {}");
        Assert.StartsWith("EP_ERR:", mismatch);
        Assert.Equal("running", await QueryOpenOcdAsync(tclPort, "poll"));
        // EmberProbe requests the new state in the same Tcl RPC as each action.
        for (int i = 0; i < 12; i++)
            Assert.Equal("halted\nrunning", await QueryOpenOcdAsync(tclPort, "halt; poll; resume; poll"));

        // Equal 10 ms timestamps over the slower pose stream, no interpolated samples.
        long previousUs = 0;
        for (int count = 0; count < 10;)
        {
            var streamed = (await ReceiveTypeAsync(ws1, "mcu.hilPose", e =>
                e.Payload.TryGetProperty("scopeSamples", out var samples) && samples.ValueKind == JsonValueKind.Array))
                .Payload.Deserialize<McuHilPosePayload>(EngineJson.Options)!;
            Assert.Equal("renode", streamed.Backend);
            foreach (var sample in streamed.ScopeSamples!)
            {
                Assert.InRange(sample.McuTimeUs, 10000L, streamed.McuTimeUs);
                Assert.Equal(0L, sample.McuTimeUs % 10000);
                if (count > 0) Assert.Equal(10000L, sample.McuTimeUs - previousUs);
                Assert.True(double.IsFinite(sample.GimbalYawRad));
                Assert.NotEmpty(sample.Motors);
                previousUs = sample.McuTimeUs;
                count++;
            }
        }
        await SendEnvelopeAsync(ws1, "backend-invalid", "mcu.startHil", new McuStartHilPayload(Backend: "../qemu"));
        var error = await ReceiveTypeAsync(ws1, "engine.error", e => e.Id == "backend-invalid");
        Assert.Equal("MCU_BACKEND_UNAVAILABLE", error.Payload.GetProperty("code").GetString());
        Assert.Same(activeSim, server.Session.ActiveMcuSimulation);
        Assert.Equal("running", await QueryOpenOcdAsync(tclPort, "poll"));

        // A live helper process is not a ready proxy. Report the exact occupied
        // port and leave the MCU running so the next toggle can recover.
        using (var blocker = new TcpListener(IPAddress.Loopback, 0))
        {
            blocker.Start();
            int busyTclPort = ((IPEndPoint)blocker.LocalEndpoint).Port;
            var conflict = new McuOpenOcdTogglePayload(Enabled: true, BoardId: "up", GdbPort: gdbPort, TclPort: busyTclPort);
            await SendEnvelopeAsync(ws1, "ocd-conflict", "mcu.openOcdToggle", conflict);
            var failed = (await ReceiveTypeAsync(ws1, "mcu.telemetry", e => e.Id == "ocd-conflict", timeoutSec: 10))
                .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!.Boards.First(b => b.BoardId == "up");
            Assert.False(failed.GdbConnected);
            Assert.Contains($"Cannot bind Tcl on 127.0.0.1:{busyTclPort}", failed.FaultText);
            Assert.True(activeSim.IsRunning);
            Assert.Equal(0, activeSim.DebugPort);
            Assert.False(File.Exists(swd));
        }

        // Switch OpenOCD live from "up" -> "down": SWD port refreshes, OpenOCD rebinds gdbPort without AddressAlreadyInUse, and "up" clears.
        await SendEnvelopeAsync(ws1, "ocd-switch", "mcu.openOcdToggle", new McuOpenOcdTogglePayload(Enabled: true, BoardId: "down", GdbPort: 0, TclPort: 0));
        var switchedTel = (await ReceiveTypeAsync(ws1, "mcu.telemetry", e => e.Id == "ocd-switch", timeoutSec: 10))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        Assert.Equal(0, switchedTel.Boards.First(b => b.BoardId == "up").GdbPort);
        Assert.False(switchedTel.Boards.First(b => b.BoardId == "up").GdbConnected);
        var bound = (await ReceiveTypeAsync(ws1, "mcu.hilStatus", e =>
            e.Payload.TryGetProperty("gdbBoardId", out var board) && board.GetString() == "down"))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        var gdbPort2 = bound.GdbPort;
        Assert.InRange(gdbPort2, 1, 65535);
        Assert.InRange(bound.TclPort, 1, 65535);
        Assert.NotEqual(gdbPort2, bound.TclPort);
        Assert.Equal("running", await QueryOpenOcdAsync(bound.TclPort, "poll"));
        Assert.Equal(gdbPort2, switchedTel.Boards.First(b => b.BoardId == "down").GdbPort);
        Assert.True(switchedTel.Boards.First(b => b.BoardId == "down").GdbConnected, $"Expected OpenOCD on down board, fault={switchedTel.Boards.First(b => b.BoardId == "down").FaultText}");
        Assert.NotEqual(activeSim.DebugPort, gdbPort2);
        Assert.Equal(activeSim.DebugPort.ToString(), File.ReadAllText(swd));
        await SendEnvelopeAsync(ws1, "ocd-disable-live", "mcu.openOcdToggle", new McuOpenOcdTogglePayload(Enabled: false));
        _ = await ReceiveTypeAsync(ws1, "mcu.telemetry", e => e.Id == "ocd-disable-live");
        Assert.Equal(0, activeSim.DebugPort);
        Assert.False(File.Exists(swd));

        // Invalid mcu.loadFirmware while HIL is running MUST NOT kill the healthy HIL session!
        var invalidBin = Path.Combine(_tempRoot, "not_an_elf.bin");
        await File.WriteAllBytesAsync(invalidBin, [0x01, 0x02, 0x03, 0x04]);
        await SendEnvelopeAsync(ws1, "fw-invalid-live", "mcu.loadFirmware", new McuLoadFirmwarePayload("wheel_leg", "up", invalidBin));
        var invalidLiveTel = (await ReceiveTypeAsync(ws1, "mcu.telemetry", e => e.Id == "fw-invalid-live", timeoutSec: 5))
            .Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!;
        Assert.True(server.Session.IsMcuHilRunning);
        Assert.Same(activeSim, server.Session.ActiveMcuSimulation);
        Assert.True(invalidLiveTel.Boards.First(b => b.BoardId == "up").Running);
        Assert.Contains("ELF32", invalidLiveTel.Boards.First(b => b.BoardId == "up").FaultText, StringComparison.OrdinalIgnoreCase);

        // External sim completion triggers RunPublishLoopAsync IsCompleted broadcast (Running=false on status & boards).
        await activeSim.StopAsync();
        var completedStatus = (await ReceiveTypeAsync(ws1, "mcu.hilStatus", e =>
            e.Payload.TryGetProperty("running", out var r) && !r.GetBoolean(), timeoutSec: 5))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.False(completedStatus.Running);
        Assert.Null(completedStatus.PoseShm);
        Assert.All(completedStatus.Boards, b => Assert.False(b.Running));

        // Disable OpenOCD, start HIL again, and verify sim.startArena stops old HIL cleanly (zero orphan streaming).
        await SendEnvelopeAsync(ws1, "ocd-off", "mcu.openOcdToggle", new McuOpenOcdTogglePayload(Enabled: false));
        _ = await ReceiveTypeAsync(ws1, "mcu.telemetry", e => e.Id == "ocd-off");

        await SendEnvelopeAsync(ws1, "start-2", "mcu.startHil", new McuStartHilPayload(ArenaId: "lab_flat", ProfileId: "wheel_leg", RobotId: 3, PublishHz: 60));
        var start2 = (await ReceiveTypeAsync(ws1, "mcu.hilStatus", e => e.Id == "start-2", timeoutSec: 20))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.True(start2.Running);
        Assert.Null(start2.PoseShm);
        Assert.Equal("renode", start2.Backend);
        Assert.True(server.Session.IsMcuHilRunning);

        await SendEnvelopeAsync(ws1, "arena-switch", "sim.startArena", new SimStartArenaPayload("lab_flat", "default_studio", "tunnel_sentry", 7));
        _ = await ReceiveTypeAsync(ws1, "engine.statePush", e => e.Id == "arena-switch", timeoutSec: 10);
        Assert.False(server.Session.IsMcuHilRunning);
        Assert.Null(server.Session.ActiveMcuSimulation);

        // Verify last-WS disconnect grace timer: cancels on fast F5 reconnect, stops HIL after grace expires!
        server.Session.LastClientDisconnectGracePeriod = TimeSpan.FromMilliseconds(350);
        await SendEnvelopeAsync(ws1, "start-3", "mcu.startHil", new McuStartHilPayload(ArenaId: "lab_flat", ProfileId: "wheel_leg", RobotId: 3, PublishHz: 60));
        var start3 = (await ReceiveTypeAsync(ws1, "mcu.hilStatus", e => e.Id == "start-3", timeoutSec: 20))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.True(start3.Running);

        // Close ws1 and reconnect within 100ms (< 350ms grace) -> HIL stays running!
        await ws1.CloseAsync(WebSocketCloseStatus.NormalClosure, "f5-reload", CancellationToken.None);
        await Task.Delay(80);
        using var ws2 = new ClientWebSocket();
        await ws2.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(ws2, "h2", "engine.hello", new EngineHelloPayload(1, "0.13.0", "hil-ctrl-2", "browser", "Reconnected"));
        _ = await ReceiveTypeAsync(ws2, "engine.welcome", e => e.Id == "h2");
        await Task.Delay(450);
        Assert.True(server.Session.IsMcuHilRunning, "HIL should remain running when a client reconnects within the grace window.");

        // Close ws2 with no reconnect -> HIL auto-stops cleanly once grace expires!
        await ws2.CloseAsync(WebSocketCloseStatus.NormalClosure, "tab-closed", CancellationToken.None);
        var autoStopDeadline = DateTime.UtcNow.AddSeconds(5);
        while (server.Session.IsMcuHilRunning && DateTime.UtcNow < autoStopDeadline)
            await Task.Delay(50);
        Assert.False(server.Session.IsMcuHilRunning, "HIL should auto-stop after last WS disconnects and grace period elapses.");
        Assert.Null(server.Session.ActiveMcuSimulation);

        lock (cdcEvents)
            Assert.True(cdcEvents.Count >= 2, "Expected McuCdcChannelsChanged notifications on HIL start/stop.");
    }

    [Fact]
    public async Task Mid360TextEnvelopePushesSmldAndImuToFeed()
    {
        var repoRoot = TestPaths.FindRepoRoot();

        using var udpReceiver = new UdpClient(new IPEndPoint(IPAddress.Loopback, 0));
        int udpPort = ((IPEndPoint)udpReceiver.Client.LocalEndPoint!).Port;

        var options = new EngineCliOptions
        {
            Port = 0,
            AssetsDir = Path.Combine(repoRoot, "assets"),
            RenodeDir = Path.Combine(_tempRoot, "no-renode"),
            QemuDir = Path.Combine(_tempRoot, "no-qemu"),
            ConfigDir = Path.Combine(_tempRoot, "config"),
            LogDir = Path.Combine(_tempRoot, "logs"),
            LoopbackOnly = true
        };

        await using var server = new EngineServer(options);
        await server.StartAsync();

        using var ctrlWs = new ClientWebSocket();
        await ctrlWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(ctrlWs, "h-ctrl", "engine.hello", new EngineHelloPayload(1, "0.13.0", "ctrl-glue", "browser", "Main"));
        _ = await ReceiveTypeAsync(ctrlWs, "engine.welcome", e => e.Id == "h-ctrl");

        using var followWs = new ClientWebSocket();
        await followWs.ConnectAsync(new Uri(server.WebSocketUrl), CancellationToken.None);
        await SendEnvelopeAsync(followWs, "h-follow", "engine.hello", new EngineHelloPayload(1, "0.13.0", "follow-glue", "browser", "Follower"));
        _ = await ReceiveTypeAsync(followWs, "engine.welcome", e => e.Id == "h-follow");

        // Enable MID-360 bridge and verify sensors.mid360Frame text envelope (smldBase64 + points + IMU)
        await SendEnvelopeAsync(ctrlWs, "cfg-mid360", "sensors.configure", new SensorsConfigurePayload(
            Mid360UdpEnabled: true,
            Mid360TargetHost: "127.0.0.1",
            Mid360TargetPort: udpPort));
        var midStatus = (await ReceiveTypeAsync(ctrlWs, "sensors.status", e => e.Id == "cfg-mid360"))
            .Payload.Deserialize<SensorsBridgeStatusDto>(EngineJson.Options)!;
        Assert.True(midStatus.Mid360UdpEnabled);

        // Follower sending sensors.mid360Frame must receive control.rejected
        await SendEnvelopeAsync(followWs, "deny-mid", "sensors.mid360Frame", new { sensorIndex = 0 });
        var rejected = await ReceiveTypeAsync(followWs, "control.rejected", e => e.Id == "deny-mid");
        Assert.Equal("deny-mid", rejected.Id);

        // Active controller sends smldBase64 + IMU batch
        var rawPts = new Mid360Point[32];
        for (int i = 0; i < rawPts.Length; i++)
            rawPts[i] = new Mid360Point(1.5f + i * 0.05f, -0.5f, 0.25f, Reflectivity: 145, Tag: 1);
        var smldB64 = Convert.ToBase64String(Mid360BinaryFrameParser.Encode(0, 20_000_000_000UL, 1, rawPts, includeReflectivity: true));

        await SendEnvelopeAsync(ctrlWs, null, "sensors.mid360Frame", new
        {
            sensorIndex = 0,
            timestampNs = 20_000_000_000UL,
            seq = 1,
            smldBase64 = smldB64,
            imu = new
            {
                angularVelocity = new { x = 0.01, y = -0.02, z = 0.3 },
                specificForce = new { x = 0.0, y = 0.0, z = 9.81 }
            }
        });

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        var udp1 = await udpReceiver.ReceiveAsync(cts.Token);
        Assert.Equal(Mid360Protocol.DataHeader + 32 * 14, udp1.Buffer.Length);
        Assert.Equal(Mid360Protocol.Crc32(udp1.Buffer.AsSpan(28)), BinaryPrimitives.ReadUInt32LittleEndian(udp1.Buffer.AsSpan(24, 4)));

        // Also test JSON points array -> SMLD encoding path
        await SendEnvelopeAsync(ctrlWs, null, "sensors.mid360Frame", new
        {
            sensorIndex = 0,
            timestampNs = 21_000_000_000UL,
            seq = 2,
            points = new[]
            {
                new { x = 2.0f, y = 1.0f, z = 0.5f, reflectivity = 130, tag = 0 },
                new { x = 3.0f, y = -1.0f, z = 0.2f, reflectivity = 90, tag = 0 }
            }
        });

        var udp2 = await udpReceiver.ReceiveAsync(cts.Token);
        Assert.Equal(Mid360Protocol.DataHeader + 2 * 14, udp2.Buffer.Length);

        await ctrlWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
        await followWs.CloseAsync(WebSocketCloseStatus.NormalClosure, "bye", CancellationToken.None);
    }

    private static (int Gdb, int Tcl) ReserveOpenOcdPorts()
    {
        using var gdb = new TcpListener(IPAddress.Loopback, 0);
        using var tcl = new TcpListener(IPAddress.Loopback, 0);
        gdb.Start();
        tcl.Start();
        return (((IPEndPoint)gdb.LocalEndpoint).Port, ((IPEndPoint)tcl.LocalEndpoint).Port);
    }

    private static async Task<string> QueryOpenOcdAsync(int port, string command)
    {
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
        using var client = new TcpClient();
        await client.ConnectAsync(IPAddress.Loopback, port, timeout.Token);
        using var stream = client.GetStream();
        await stream.WriteAsync(Encoding.UTF8.GetBytes(command + '\x1a'), timeout.Token);
        var response = new byte[1024];
        int size = 0;
        while (size < response.Length)
        {
            int read = await stream.ReadAsync(response.AsMemory(size), timeout.Token);
            if (read == 0) throw new EndOfStreamException("OpenOCD closed the Tcl connection.");
            size += read;
            if (response[size - 1] == 0x1a) return Encoding.UTF8.GetString(response, 0, size - 1);
        }
        throw new InvalidDataException("Unexpectedly long Tcl reply.");
    }

    private static async Task SendEnvelopeAsync<T>(ClientWebSocket ws, string? id, string type, T payload)
    {
        var json = JsonSerializer.SerializeToUtf8Bytes(new OutgoingEngineEnvelope<T>(id, type, payload), EngineJson.Options);
        await ws.SendAsync(json, WebSocketMessageType.Text, endOfMessage: true, CancellationToken.None);
    }

    private static async Task<IncomingEngineEnvelope> ReceiveTypeAsync(
        ClientWebSocket ws,
        string? expectedType,
        Func<IncomingEngineEnvelope, bool>? predicate = null,
        int timeoutSec = 5)
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(timeoutSec));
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
                && (expectedType is null || string.Equals(env.Type, expectedType, StringComparison.Ordinal))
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
