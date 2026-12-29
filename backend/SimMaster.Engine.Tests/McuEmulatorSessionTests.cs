using System.Buffers.Binary;
using System.Text.Json;
using SimMaster.Core;
using SimMaster.Mcu;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class McuEmulatorSessionTests
{
    [Theory]
    [InlineData("C_BOARD", "f407", 14, 168000000, "USART1,USART3,USART6")]
    [InlineData("MC02", "h723", 16, 520000000, "USART1,UART5,UART7,USART10")]
    public void ManifestMapsAllExposedPortsAndTimerUpdateLines(string model, string platform, int count,
        uint clock, string serial)
    {
        var p = BoardProfile.Resolve(model);
        Assert.Same(p, BoardProfile.Resolve(platform));
        Assert.Equal(clock, p.Frequency);
        Assert.Equal(serial.Split(','), p.SerialPorts);
        Assert.Equal((long)p.Flash.Size, p.SectorSizesKiB.Sum() * 1024L);
        var timers = p.Peripherals.Where(d => d.Kind == "timer").ToArray();
        Assert.Equal(count, timers.Length);
        Assert.All(timers, t =>
        {
            Assert.Single(t.Irq);
            Assert.Equal(t.Name is "tim2" or "tim5" or "tim23" or "tim24" ? 32u : 16u, t.Width);
            Assert.True(t.Frequency > 0);
        });
        Assert.Equal(25, timers.Single(t => t.Name == "tim1").Irq[0]);
        Assert.Equal(54, timers.Single(t => t.Name == "tim6").Irq[0]);
        Assert.Equal(55, timers.Single(t => t.Name == "tim7").Irq[0]);
        Assert.Equal(45, timers.Single(t => t.Name == "tim14").Irq[0]);
        Assert.Equal([4], p.Peripherals.Single(d => d.Kind == "flash").Irq);
        Assert.Equal([5], p.Peripherals.Single(d => d.Kind == "rcc").Irq);
        var compiled = QemuBoardConfiguration.Create(new McuBoard("a", p, "test.elf"));
        Assert.All(compiled.Board.Profile.Peripherals, d => Assert.True(d.Enabled));
        Assert.DoesNotContain(compiled.Board.Profile.Peripherals, d => d.Kind is "crc" or "i2c" or "adc" or "rtc");
    }

    [Theory]
    [InlineData("f407")]
    [InlineData("h723")]
    public void AllOptionalDevicesCanBeOmittedWithoutChangingTheGlobalProfile(string platform)
    {
        var profile = BoardProfile.Resolve(platform);
        var board = new McuBoard("probe", profile, "device.elf") { CdcEndpoints = [1] };
        var all = QemuBoardConfiguration.Create(board).Board.Profile.Peripherals;
        var settings = new BoardBinding(board.BoardId, profile.Model, board.FactoryElf, "", new([0, 0, 0]),
            new([0, 0, 0], 9.81f), new(), Peripherals: all.Where(d => d.Kind != "nvic")
                .ToDictionary(d => d.Name, _ => new PeripheralOverride(false)));
        var ecu = new EcuManifest(2, [settings], [], [], new("can", "peer", "CAN1"), null, null, null);
        var disabled = QemuBoardConfiguration.Create(board with { Ecu = ecu }).Board;
        Assert.Equal("nvic", Assert.Single(disabled.Profile.Peripherals, d => d.Enabled).Kind);
        Assert.Empty(disabled.Profile.CanPorts);
        Assert.Empty(disabled.Profile.SerialPorts);
        Assert.Empty(disabled.CdcEndpoints);
        Assert.All(profile.Peripherals, p => Assert.True(p.Enabled));
        Assert.NotEmpty(profile.SerialPorts);
        Assert.NotEmpty(profile.CanPorts);
    }

    [Fact]
    public void FirmwareLoaderUsesDeclaredFlashBoundsAndPhysicalAddresses()
    {
        // A valid ELF may carry initial RAM data whose physical load address is in flash.
        const uint start = 0xfffe0000;
        var profile = BoardProfile.Resolve("f407") with
        {
            Memory = [new("flash", start, 128 * 1024)],
            SectorSizesKiB = [64, 64]
        };
        var image = new FlashImage(profile);
        Assert.Equal(1L << 32, profile.Flash.End);
        Assert.Equal(128 * 1024, image.Bytes.Length);
        var elf = new byte[92];
        new byte[] { 0x7f, 69, 76, 70, 1, 1 }.CopyTo(elf, 0);
        elf[18] = 40;
        elf[28] = 52;
        elf[42] = 32;
        elf[44] = 1;
        elf[52] = 1;
        elf[56] = 84;
        BinaryPrimitives.WriteUInt32LittleEndian(elf.AsSpan(60), 0x20000000);
        BinaryPrimitives.WriteUInt32LittleEndian(elf.AsSpan(64), 0xfffffff8);
        elf[68] = elf[72] = 8;
        elf[^1] = 0x5a;
        image.OverlayElf(elf);
        Assert.Equal(0xfffffff8u, image.VectorAddress);
        Assert.Equal(0x5a, image.Bytes[^1]);
        Assert.Equal(0xff, image.Bytes[0]);
        BinaryPrimitives.WriteUInt32LittleEndian(elf.AsSpan(64), 0xfffffff9);
        Assert.Throws<InvalidDataException>(() => image.OverlayElf(elf));
        BinaryPrimitives.WriteUInt32LittleEndian(elf.AsSpan(64), start - 1);
        Assert.Throws<InvalidDataException>(() => image.OverlayElf(elf));
        Assert.Throws<InvalidDataException>(() => new FlashImage(profile with { SectorSizesKiB = [16] }));
    }

    [Fact]
    public void PerBoardOverridesAffectOnlyThePrivateQemuConfiguration()
    {
        const string json = """
            {"peripherals":{"UART5":{"enabled":false},"fdcan2":{"enabled":false},"TIM2":{"enabled":false},
             "otg_hs":{"enabled":false}},"highFreqTimerWhitelist":["TiM1","TIM24"]}
            """;
        var original = FromSettings(json);
        var resolved = QemuBoardConfiguration.Create(original);
        Assert.Equal(["USART1", "UART7", "USART10"], resolved.Board.Profile.SerialPorts);
        Assert.Equal(["FDCAN1", "FDCAN3"], resolved.Board.Profile.CanPorts);
        Assert.Empty(resolved.Board.CdcEndpoints);
        Assert.Contains("UART5", original.Profile.SerialPorts);
        Assert.Equal(2, original.CdcEndpoints.Count);
        using var document = JsonDocument.Parse(resolved.Manifest);
        var devices = document.RootElement.GetProperty("peripherals").EnumerateArray()
            .ToDictionary(d => d.GetProperty("name").GetString()!);
        Assert.False(devices["tim2"].GetProperty("enabled").GetBoolean());
        Assert.True(devices["tim1"].GetProperty("highFreq").GetBoolean());
        Assert.True(devices["tim24"].GetProperty("highFreq").GetBoolean());
        Assert.False(devices["tim6"].TryGetProperty("highFreq", out _));
        Assert.Equal(12, devices["spi6"].GetProperty("tx").GetInt32());
        Assert.Equal(2, devices["spi6"].GetProperty("mux").GetInt32());
        var untouched = QemuBoardConfiguration.Create(FromSettings("{}"));
        Assert.Empty(untouched.Board.Profile.HighFreqTimerWhitelist);
        Assert.Contains("UART5", untouched.Board.Profile.SerialPorts);
    }

    [Theory]
    [InlineData("""{"peripherals":{"bad":{"enabled":false}}}""")]
    [InlineData("""{"peripherals":{"nvic":{"enabled":false}}}""")]
    [InlineData("""{"peripherals":{"fdcan1":{"enabled":false}}}""")]
    [InlineData("""{"peripherals":{"UART5":{"enabled":false},"uart5":{"enabled":true}}}""")]
    [InlineData("""{"peripherals":{"usart1":{"enabled":false}}}""")]
    [InlineData("""{"peripherals":{"tim6":{"enabled":false}},"highFreqTimerWhitelist":["tim6"]}""")]
    [InlineData("""{"highFreqTimerWhitelist":["tim1","TIM1"]}""")]
    [InlineData("""{"highFreqTimerWhitelist":["spi6"]}""")]
    public void InvalidOrConflictingConnectionsFailBeforeCpuLaunch(string json) =>
        Assert.Throws<InvalidDataException>(() => QemuBoardConfiguration.Create(FromSettings(json)));

    private static McuBoard FromSettings(string json)
    {
        var settings = JsonSerializer.Deserialize<BoardBinding>(json, new JsonSerializerOptions(JsonSerializerDefaults.Web))!
            with { BoardId = "controller", SerialBindings = new() { ["USART1"] = "VT13" } };
        var source = new EcuManifest(2, [settings], [], [], new("can", "controller", "FDCAN1"), null, null, null);
        return new McuBoard("controller", BoardProfile.Resolve("h723"), "unused.elf")
        {
            Ecu = source, CdcEndpoints = [1, 2]
        };
    }

    [Fact]
    public void LinkedCanPreservesSubmissionTimeAndNeverEchoesToOrigin()
    {
        var profile = BoardProfile.Resolve("f407");
        McuBoard[] boards = [new("a", profile, "a.elf"), new("b", profile, "b.elf")];
        var router = new QemuBusRouter(boards, [["a.CAN1", "b.CAN2"]]);
        Assert.Equal(1u, router.LinkedMask("a"));
        Assert.Equal(2u, router.LinkedMask("b"));
        CanFrame frame = new(0x101, [1, 2], timestampUs: 993);
        BusFrame message = new("a", "CAN1", frame);
        router.Prepare([], [message]);
        Assert.Single(router.Channels[0].Can);
        Assert.Single(router.Channels[1].Can);
        router.Forward([message]);
        Assert.Empty(router.Channels[0].Forwarded);
        Assert.Equal(new BusFrame("b", "CAN2", frame), Assert.Single(router.Channels[1].Forwarded));
        router.Forward([]);
        Assert.Empty(router.Channels[1].Forwarded);
        Assert.Throws<InvalidDataException>(() => new QemuBusRouter(boards, [["a.CAN1", "b.CAN9"]]));
        Assert.Throws<InvalidDataException>(() => new QemuBusRouter(boards, [["a.CAN1", "a.can1"]]));
    }

    [Fact]
    public void CdcAcknowledgesOnlyCurrentConnectionGeneration()
    {
        var cdc = new CdcChannel("a", 1) { Connected = true };
        using var request = new BinaryWriter(Stream.Null);
        static WireInput Reply(byte n)
        {
            var input = new WireInput(new MemoryStream([n, 0, 0, 0]));
            input.BeginFixed(4);
            return input;
        }
        Assert.True(cdc.TryWrite([1, 2, 3]));
        cdc.WriteRequest(request);
        cdc.Connected = false;
        cdc.Connected = true;
        Assert.True(cdc.TryWrite([8, 9]));
        cdc.ReadReply(Reply(3), 0);
        Assert.Equal(0, cdc.BytesAccepted);
        cdc.WriteRequest(request);
        cdc.ReadReply(Reply(1), 0);
        Assert.Equal(1, cdc.BytesAccepted);
        cdc.WriteRequest(request);
        Assert.Throws<InvalidDataException>(() => cdc.ReadReply(Reply(2), 0));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public async Task TruncatedHandshakeCollectsLateExitUnlessCallerCancels(bool cancel)
    {
        var root = Directory.CreateTempSubdirectory("mcu-handshake-");
        try
        {
            var firmware = Path.Combine(root.FullName, "probe.elf");
            File.WriteAllText(firmware, "unused");
            var board = new McuBoard("probe", BoardProfile.Resolve("f407"), firmware);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            bool reported = false;
            using var child = new WireProcess("renode", root.FullName, [board], [], line =>
            {
                if (!line.Contains("translator stopped")) return;
                reported = true;
                if (cancel) timeout.Cancel();
            });

            // Half-close a short reply. The peer reports its cause only after the host closes too.
            var startup = child.StartAsync("", root.FullName, "probe", (info, _, port, _) =>
            {
                info.FileName = "node";
                info.ArgumentList.Add("-e");
                info.ArgumentList.Add("""
                    const socket = require('node:net').connect(Number(process.argv[1]), '127.0.0.1');
                    socket.once('data', () => socket.end(Buffer.of(1)));
                    socket.once('close', () => {
                        console.error('translator stopped');
                        process.exitCode = 23;
                    });
                    """);
                info.ArgumentList.Add(port.ToString(System.Globalization.CultureInfo.InvariantCulture));
            }, timeout.Token);
            if (cancel)
            {
                var canceled = await Assert.ThrowsAnyAsync<OperationCanceledException>(() => startup);
                Assert.True(reported);
                Assert.Equal(timeout.Token, canceled.CancellationToken);
                return;
            }
            var error = await Assert.ThrowsAsync<InvalidOperationException>(() => startup);
            var eof = Assert.IsType<EndOfStreamException>(error.InnerException);
            Assert.Contains(eof.Message, error.Message);
            Assert.Contains("exited 23", error.Message);
            Assert.Contains("translator stopped", error.Message);
        }
        finally { root.Delete(true); }
    }

    [Fact]
    public async Task RejectInvalidBackendAndDuplicateBoardsBeforeCreatingFiles()
    {
        var board = new McuBoard("a", BoardProfile.Resolve("f407"), "a.elf");
        await Assert.ThrowsAsync<ArgumentException>(() =>
            McuEmulatorSession.StartAsync("unsupported", "", "", "", [board], []));
        await Assert.ThrowsAsync<ArgumentException>(() =>
            McuEmulatorSession.StartAsync("qemu", "", "", "", [board, board], []));
        await Assert.ThrowsAnyAsync<OperationCanceledException>(() =>
            McuEmulatorSession.StartAsync("renode", "", "", "", [board], [], cancellationToken: new(true)));
    }
}
