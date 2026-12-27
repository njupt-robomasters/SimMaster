using System.Text.Json;
using SimMaster.Core;
using SimMaster.Mcu;

// Standalone USB acceptance. No vehicle, motor control, or physics is active here.
internal static class CdcProbe
{
    public static async Task RunAsync(string[] args)
    {
        if (args.Length != 6)
            throw new ArgumentException("Usage: usb <backend> <runtime> <platform> <firmware> <runDir>");
        var (backend, runtime, platform, elf, dir) = (args[1], args[2], args[3], args[4], args[5]);
        var chip = BoardProfile.Resolve(platform);
        var board = new McuBoard("probe", chip, elf)
        {
            CdcEndpoints = Enumerable.Range(1, chip.CdcCount).Select(i => checked((byte)i)).ToArray()
        };
        Directory.CreateDirectory(dir);
        using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(30));
        using var log = TextWriter.Synchronized(new StreamWriter(Path.Combine(dir, "emulator.log")) { AutoFlush = true });
        using var sim = await McuEmulatorSession.StartAsync(backend, runtime, dir, "usb", [board], [],
            log.WriteLine, timeout.Token);
        var channels = sim.Cdc;
        if (channels.Count == 0 || channels.Count != chip.CdcCount)
            throw new InvalidDataException($"Expected {chip.CdcCount} CDC ports, found {channels.Count}.");
        var sent = channels.Select(_ => new List<byte>()).ToArray();
        var received = channels.Select(_ => new List<byte>()).ToArray();
        string serial = $"{unchecked(chip.Uid[0] + chip.Uid[2]):X8}{chip.Uid[1] >> 16:X4}";
        var expected = new FirmwareUsbDescriptor(0x0483, 0x5740, "SimMaster", "CubeCDC", serial);
        int tick = 0;
        int? enumerationMs = null;

        void Step(int count)
        {
            for (int i = 0; i < count; i++)
            {
                timeout.Token.ThrowIfCancellationRequested();
                var status = sim.Step([], [], []).Boards.Single();
                tick++;
                if (status.Offline) throw new IOException($"CPU offline at {tick} ms, PC=0x{status.Pc:x}.");
                for (int port = 0; port < channels.Count; port++)
                    while (channels[port].TryRead(out var packet)) received[port].AddRange(packet.Data);
                if (enumerationMs is null && channels.All(c => c.FirmwareDescriptor == expected)) enumerationMs = tick;
            }
        }

        void Connect(bool connected)
        {
            foreach (var channel in channels) channel.Connected = connected;
            Step(connected ? 180 : 15);
            if (connected && channels.Any(c => c.FirmwareDescriptor != expected))
                throw new InvalidDataException($"Expected {expected}, received {channels[0].FirmwareDescriptor}.");
        }

        void Echo(int length)
        {
            for (int i = 0; i < channels.Count; i++)
            {
                // Port-specific patterns catch cross-talk, reordering and stale data after replug.
                var bytes = new byte[length];
                for (int j = 0; j < length; j++) bytes[j] = (byte)(i * 157 + j * 83 + sent[i].Count);
                if (!channels[i].TryWrite(bytes)) throw new IOException("CDC queue full.");
                sent[i].AddRange(bytes);
            }
            Step(Math.Max(10, (length / 64 + 2) * channels.Count * 3));
            for (int i = 0; i < channels.Count; i++)
            {
                var channel = channels[i];
                if (channel.BytesAccepted != sent[i].Count || !received[i].SequenceEqual(sent[i]))
                    throw new InvalidDataException($"{channel.Peripheral} at {tick} ms, tx={sent[i].Count}, " +
                        $"accepted={channel.BytesAccepted}, rx={received[i].Count}.");
            }
        }

        Step(380); // Firmware can report its identity before the guest opens a port.
        Connect(true);
        foreach (int n in new[] { 1, 3, 4, 17, 63, 64, 65, 128, 257, 1024, 2051 }) Echo(n);
        Connect(false);
        Connect(true);
        Echo(120);
        var result = new
        {
            backend, platform, enumerationMs, ticks = tick, serial,
            echoed = channels.ToDictionary(ch => ch.Peripheral, ch => ch.BytesAccepted)
        };
        string json = JsonSerializer.Serialize(result);
        File.WriteAllText(Path.Combine(dir, "result.json"), json + Environment.NewLine);
        Console.WriteLine(json);
    }
}
