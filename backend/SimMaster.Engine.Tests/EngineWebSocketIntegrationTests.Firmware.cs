using System.Net.WebSockets;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Engine.Protocol;
using SimMaster.Engine.Services;
using SimMaster.Mcu;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed partial class EngineWebSocketIntegrationTests
{
    [Fact]
    public void FirmwareState_WireUsesCurrentProfileAndNeverReplaysPreResetSource()
    {
        var board = new McuBoard("controller", BoardProfile.Resolve("f407"), "factory.elf");
        var boards = new Dictionary<string, McuBoardTelemetryDto>
        {
            [board.BoardId] = new(board.BoardId, "Controller", "", board.FactoryElf, true, 1, board.Mips,
                0, false, 0, 0, 0, 0, null)
        };
        var firmware = new Dictionary<string, BoardFirmwarePaths>();
        foreach (var profile in new[] { "first", "second" })
        {
            // No override exists on disk. Only the Wire bit is authoritative while running.
            var paths = new BoardFirmwarePaths(_tempRoot, profile, board) { ResetThroughUs = 20_000 };
            firmware[board.BoardId] = paths;
            Assert.False(paths.ReadStorage().User);
            Sample(20_000, true);
            Assert.False(boards[board.BoardId].UserFirmware);
            Assert.Equal(board.FactoryElf, boards[board.BoardId].FirmwarePath);
            Sample(30_000, true);
            Assert.True(boards[board.BoardId].UserFirmware);
            Assert.Equal(Path.Combine(_tempRoot, "user_data", "robots", profile, "boards", board.BoardId, "firmware.elf"),
                boards[board.BoardId].FirmwarePath);
            Sample(40_000, false);
            Assert.False(boards[board.BoardId].UserFirmware);
            Assert.Equal(board.FactoryElf, boards[board.BoardId].FirmwarePath);
        }

        void Sample(long timeUs, bool user)
        {
            var snapshot = new McuSnapshot(timeUs, [new BoardStatus(board.BoardId, 1, 2, false, 0, user)],
                [], [], [], default, 0, 0, 0, 0);
            McuHilBridgeSupport.ApplySnapshotToBoardsLocked(boards, firmware, snapshot, true, 1, "", 0, false, null);
        }
    }

    [StagedMcuFact("renode", "qemu"), Trait("Category", "DualMcu")]
    public async Task FirmwareState_OpenOcdProgramsAndLiveResetsKeepPathAndSourceTogetherAcrossBackendSwitch()
    {
        await using var server = ScopeServer(TestPaths.StagedRuntimes());
        await server.StartAsync();
        using var ws = new ClientWebSocket();
        await ws.ConnectEngineAsync(server, CancellationToken.None);
        await ScopeHelloAsync(ws, "firmware", "browser");
        string userPath = Path.Combine(_tempRoot, "config", "user_data", "robots", "tunnel_sentry", "boards", "main", "firmware.elf");
        string source = Path.Combine(_tempRoot, "固件 verify.elf");
        string? factory = null;
        foreach (var backend in new[] { "renode", "qemu" })
        {
            var request = new McuStartHilPayload(ArenaId: "lab_flat", ProfileId: "tunnel_sentry", RobotId: 7,
                BoardId: "main", GdbEnabled: true, GdbPort: 0, TclPort: 0, PublishHz: 60, Backend: backend);
            await SendEnvelopeAsync(ws, backend, "mcu.startHil", request);
            var started = (await ReceiveTypeAsync(ws, "mcu.hilStatus", e => e.Id == backend, timeoutSec: 60))
                .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
            Assert.True(started.Running, started.Error);
            Assert.Equal(backend, started.Backend);
            var board = Assert.Single(started.Boards);
            Assert.True(board.GdbConnected, board.FaultText);
            factory ??= board.FirmwarePath;
            Assert.True(File.Exists(factory));
            AssertFirmware(board, backend == "qemu");
            if (board.UserFirmware) await ResetAsync("Restore", false);

            byte[] original = await File.ReadAllBytesAsync(factory);
            foreach (byte marker in new byte[] { 1, 2 })
            {
                // A trailing marker distinguishes two valid ELFs with identical load segments.
                byte[] custom = [.. original, marker];
                await File.WriteAllBytesAsync(source, custom);
                var program = "program {" + source.Replace('\\', '/') + "} verify reset";
                Assert.Contains("Programming Finished", await QueryOpenOcdAsync(started.TclPort, program));
                Assert.Equal("running", await QueryOpenOcdAsync(started.TclPort, "resume; poll"));
                Assert.Equal(custom, await File.ReadAllBytesAsync(userPath));
                var frame = await ReceiveTypeAsync(ws, "mcu.hilPose", e =>
                    e.Payload.GetProperty("backend").GetString() == backend &&
                    e.Payload.GetProperty("boards")[0].GetProperty("userFirmware").GetBoolean(), timeoutSec: 10);
                AssertFirmware(Assert.Single(frame.Payload.Deserialize<McuHilPosePayload>(EngineJson.Options)!.Boards), true);
            }
            await ResetAsync("Restart", true);
            await ResetAsync("Clear", true);
            // Hand the actual persisted Renode image to QEMU before restoring the factory image.
            if (backend == "qemu") await ResetAsync("Restore", false);

            async Task ResetAsync(string action, bool user)
            {
                string id = $"{backend}-{action}";
                await SendEnvelopeAsync(ws, id, "mcu.resetBoard", new McuResetBoardPayload("main", action));
                var reply = await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == id, timeoutSec: 15);
                var current = Assert.Single(reply.Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!.Boards);
                Assert.Null(current.FaultText);
                AssertFirmware(current, user);
                // One in-flight 60 Hz pose frame captured before RefreshBoardFirmwareLocked can arrive
                // right after the reset's mcu.telemetry reply; confirm the stream converges and stays on it.
                var next = await ReceiveTypeAsync(ws, "mcu.hilPose", e =>
                    e.Payload.GetProperty("backend").GetString() == backend &&
                    e.Payload.GetProperty("boards")[0].GetProperty("userFirmware").GetBoolean() == user, timeoutSec: 10);
                AssertFirmware(Assert.Single(next.Payload.Deserialize<McuHilPosePayload>(EngineJson.Options)!.Boards), user);
                var steady = await ReceiveTypeAsync(ws, "mcu.hilPose", timeoutSec: 10);
                AssertFirmware(Assert.Single(steady.Payload.Deserialize<McuHilPosePayload>(EngineJson.Options)!.Boards), user);
            }

            void AssertFirmware(McuBoardTelemetryDto current, bool user)
            {
                Assert.Equal(user, current.UserFirmware);
                Assert.Equal(user ? userPath : factory, current.FirmwarePath);
                Assert.Equal(user, File.Exists(userPath));
            }
        }
    }

    [StagedMcuFact("renode", "qemu"), Trait("Category", "DualMcu")]
    public async Task FirmwareState_PreloadedImageAndPausedOpenOcdProgramStayOnSelectedBoard()
    {
        await using var server = ScopeServer(TestPaths.StagedRuntimes());
        await server.StartAsync();
        using var ws = new ClientWebSocket();
        await ws.ConnectEngineAsync(server, CancellationToken.None);
        var hello = await ScopeHelloAsync(ws, "preload", "browser");
        var factory = hello.McuBoards.ToDictionary(b => b.BoardId, b => b.FirmwarePath);
        string userPath = Path.Combine(_tempRoot, "config", "user_data", "robots", "wheel_leg", "boards", "up", "firmware.elf");
        string source = Path.Combine(_tempRoot, "预置程序.elf");
        byte[] original = await File.ReadAllBytesAsync(factory["up"]);
        await File.WriteAllBytesAsync(source, [.. original, 1]);
        var request = new McuStartHilPayload(ArenaId: "lab_flat", ProfileId: "wheel_leg", RobotId: 3,
            BoardId: "up", FirmwarePath: source, GdbEnabled: true, GdbPort: 0, TclPort: 0, Backend: "qemu");
        await SendEnvelopeAsync(ws, "preload", "mcu.startHil", request);
        var started = (await ReceiveTypeAsync(ws, "mcu.hilStatus", e => e.Id == "preload", timeoutSec: 60))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.True(started.Running, started.Error);
        CheckPair(started.Boards, true);
        Assert.Equal(1, (await File.ReadAllBytesAsync(userPath))[^1]);

        await File.WriteAllBytesAsync(source, [.. original, 2]);
        await SendEnvelopeAsync(ws, "rewrite", "mcu.loadFirmware", new McuLoadFirmwarePayload("wheel_leg", "up", source));
        var boot = await ReceiveTypeAsync(ws, "mcu.hilStatus", e => e.Payload.GetProperty("running").GetBoolean(), timeoutSec: 60);
        var restarted = boot.Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        var rewritten = await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "rewrite");
        CheckPair(rewritten.Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!.Boards, true);
        Assert.Equal(2, (await File.ReadAllBytesAsync(userPath))[^1]);
        await ReceiveTypeAsync(ws, "mcu.hilPose", e => e.Payload.GetProperty("mcuTimeUs").GetInt64() > 0);

        // While paused, the same sampled Wire bit is replayed every publish.
        var paused = McuHilBridgeSupport.CreateDefaultMatchSnapshot(ArenaMapId.LabFlat, "wheel_leg", 3, 1, 1)
            with { Stage = 6, PausedFromStage = 4 };
        await SendEnvelopeAsync(ws, "pause", "sim.refereeSync", paused);
        await SendEnvelopeAsync(ws, "restore", "mcu.resetBoard", new McuResetBoardPayload("up", "Restore"));
        var restored = await ReceiveTypeAsync(ws, "mcu.telemetry", e => e.Id == "restore");
        CheckPair(restored.Payload.Deserialize<McuTelemetryEventPayload>(EngineJson.Options)!.Boards, false);
        long? frozen = null;
        for (int i = 0; i < 3; i++)
        {
            var pose = (await ReceiveTypeAsync(ws, "mcu.hilPose")).Payload.Deserialize<McuHilPosePayload>(EngineJson.Options)!;
            CheckPair(pose.Boards, false);
            frozen ??= pose.McuTimeUs;
            Assert.Equal(frozen, pose.McuTimeUs);
        }

        // Program and stop without a subsequent Wire tick. The stopped status
        // must reflect what the next backend will actually boot.
        var program = "program {" + source.Replace('\\', '/') + "} verify reset";
        Assert.Contains("Programming Finished", await QueryOpenOcdAsync(restarted.TclPort, program));
        Assert.Equal(2, (await File.ReadAllBytesAsync(userPath))[^1]);
        await SendEnvelopeAsync(ws, "stop", "mcu.stopHil", new McuStopHilPayload());
        var stopped = (await ReceiveTypeAsync(ws, "mcu.hilStatus", e => e.Id == "stop", timeoutSec: 15))
            .Payload.Deserialize<McuHilStatusDto>(EngineJson.Options)!;
        Assert.False(stopped.Running);
        CheckPair(stopped.Boards, true);

        void CheckPair(IReadOnlyList<McuBoardTelemetryDto> boards, bool user)
        {
            Assert.Equal(2, boards.Count);
            foreach (var b in boards)
            {
                bool custom = user && b.BoardId == "up";
                Assert.Equal(custom, b.UserFirmware);
                Assert.Equal(custom ? userPath : factory[b.BoardId], b.FirmwarePath);
            }
        }
    }
}
