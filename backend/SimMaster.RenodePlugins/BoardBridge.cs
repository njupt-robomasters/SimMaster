using SimMaster.Core;
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using Antmicro.Renode.Core;
using Antmicro.Renode.Core.CAN;
using Antmicro.Renode.Peripherals.CAN;
using Antmicro.Renode.Peripherals.UART;
using Antmicro.Renode.Time;

namespace Antmicro.Renode.Utilities;

public static class BoardExtensions
{
    static BoardExtensions()
    {
        if (!OperatingSystem.IsWindows()) return;

        // Renode 1.17.1 switches to its install directory, then uses LoadLibraryA
        // for a private copy of each CPU translator. Keep only that loader path
        // ASCII and relative to the session's private TEMP, even in a Unicode install.
        // Initialize once: a second board must not recreate the first board's directory.
        Directory.SetCurrentDirectory(Path.GetTempPath());
        TemporaryFilesManager.Initialize(".", BoardProfile.RenodeTranslatorPrefix, true);
    }

    // Only parallel boards need an intermediate dispatcher for independent clocks.
    public static void CreateBoard(this Emulation emulation, string name, bool independentClock = true)
    {
        var machine = new Machine(createLocalTimeSource: independentClock);
        BoardAddressRanges.Initialize(machine);
        emulation.AddMachine(machine, name);
    }

    public static void RunBoards(this Emulation emulation, int port)
    {
        using var client = new TcpClient { NoDelay = true };
        client.Connect(IPAddress.Loopback, port);
        try { new BoardBridge(emulation, client.GetStream()).Run(); }
        catch (Exception e) { Console.Error.WriteLine(e); throw; }
    }
}

internal sealed class BoardBridge
{
    private readonly Emulation emulation;
    private readonly BinaryReader input;
    private readonly Stream output;
    private readonly MemoryStream buffer = new(4096);
    private readonly BinaryWriter reply;
    private readonly List<BoardClock> boards = new();
    private readonly List<SerialPort> serial = new();
    private readonly List<CdcBridge> usb = new();
    private readonly CanNetwork can = new();
    private long tick;
    private bool closed;

    private sealed class SerialPort
    {
        public readonly BoardClock Board;
        public readonly IUART Uart;
        public readonly List<byte> Data = new();
        public readonly List<(long TimeNs, int Offset)> Bursts = new();

        public SerialPort(BoardClock board, IUART uart)
        {
            Board = board;
            Uart = uart;
            uart.CharReceived += value =>
            {
                // DMA can write the whole buffer in one callback cycle. Preserve
                // gaps between distinct writes even inside a single 1 ms quantum.
                long nowNs = board.NowNs;
                if (Bursts.Count == 0 || Bursts[^1].TimeNs != nowNs)
                    Bursts.Add((nowNs, Data.Count));
                Data.Add(value);
            };
        }
    }

    public BoardBridge(Emulation emulation, Stream stream)
    {
        this.emulation = emulation;
        input = new BinaryReader(new BufferedStream(stream));
        output = stream;
        reply = new BinaryWriter(buffer);
        emulation.SingleStepBlocking = false;
        int boardCount = input.ReadByte();
        for (int i = 0; i < boardCount; i++)
        {
            var machine = emulation[input.ReadString()];
            machine.LocalTimeSource.Quantum = emulation.MasterTimeSource.Quantum;
            machine.LocalTimeSource.AdvanceImmediately = true;
            var board = new BoardClock(machine, BoardProfile.Resolve(input.ReadString()), input.ReadString(), input.ReadString());
            boards.Add(board);
            int serialCount = input.ReadByte();
            for (int j = 0; j < serialCount; j++)
            {
                var uart = (IUART)machine["sysbus." + input.ReadString()];
                serial.Add(new SerialPort(board, uart));
            }
            int channelCount = input.ReadByte();
            if (channelCount != 0) usb.Add(new CdcBridge(board, input.ReadBytes(channelCount)));
            int canCount = input.ReadByte();
            for (int j = 0; j < canCount; j++)
            {
                var port = (ICAN)machine["sysbus." + input.ReadString()];
                can.AddPort(board, port, input.ReadByte());
            }
        }
    }

    public void Run()
    {
        using var debug = new DebugSelector(boards);
        reply.Write(debug.Port);
        reply.Write(BoardProfile.WireVersion);
        reply.Write((uint)(emulation.MasterTimeSource.Quantum.TotalNanoseconds / 1000));
        foreach (var board in boards) reply.Write((uint)board.Cpu.PerformanceInMips);
        output.Write(buffer.GetBuffer(), 0, (int)buffer.Position);
        emulation.MasterTimeSource.SyncHook += Sync;
        try
        {
            if (!ReadInputs(0)) return;
            while (!closed) emulation.RunFor(TimeInterval.FromSeconds(3153600000));
        }
        catch (EndOfStreamException) when (closed) { }
        finally
        {
            emulation.MasterTimeSource.SyncHook -= Sync;
            foreach (var board in boards) board.Flash.Flush();
        }
    }

    private bool ReadInputs(long now)
    {
        foreach (var board in boards) board.Boundary(now, true);
        long sequence;
        try { sequence = input.ReadInt64(); }
        catch (EndOfStreamException) { return false; }
        if (sequence != tick) throw new InvalidDataException("Unexpected host tick");
        foreach (var board in boards)
        {
            board.Boundary(now, false);
            var sensor = board.Sensor;
            sensor.SampleTimeUs = now;
            sensor.AccelX = input.ReadInt16();
            sensor.AccelY = input.ReadInt16();
            sensor.AccelZ = input.ReadInt16();
            sensor.GyroX = input.ReadInt16();
            sensor.GyroY = input.ReadInt16();
            sensor.GyroZ = input.ReadInt16();
        }
        int count = input.ReadUInt16();
        for (int i = 0; i < count; i++)
        {
            var port = serial[input.ReadByte()];
            var data = input.ReadBytes(input.ReadUInt16());
            if (!port.Board.Offline)
                foreach (byte value in data) port.Uart.WriteChar(value);
        }
        foreach (var bridge in usb) bridge.ReadInputs(input);
        can.Schedule(input, now);
        buffer.Position = 4;
        can.WriteArrivals(reply, now + 1000);
        SendPacket();
        return true;
    }

    private void Sync(TimeInterval time)
    {
        long now = (long)(time.TotalNanoseconds / 1000);
        // Renode invokes the initial sync before releasing either CPU.
        if (now == 0 && tick == 0) return;
        if (now != (++tick) * 1000) throw new InvalidDataException($"Unexpected virtual clock {now} at {tick}");
        buffer.Position = 4;
        reply.Write(now);
        foreach (var board in boards)
        {
            board.Boundary(now, false);
            board.Flash.Flush();
            reply.Write(board.Cpu.ExecutedInstructions);
            reply.Write(board.Cpu.PC.RawValue);
            reply.Write(board.Offline);
            reply.Write(board.Overflows);
            reply.Write(board.Flash.HasUserFirmware);
            board.Overflows = 0;
        }
        can.Collect();
        int totalBursts = 0;
        for (int i = 0; i < serial.Count; i++)
        {
            var port = serial[i];
            if (!port.Board.Offline) totalBursts += port.Bursts.Count;
        }
        reply.Write(totalBursts);
        for (int i = 0; i < serial.Count; i++)
        {
            var port = serial[i];
            if (!port.Board.Offline && port.Bursts.Count != 0)
            {
                var span = System.Runtime.InteropServices.CollectionsMarshal.AsSpan(port.Data);
                for (int j = 0; j < port.Bursts.Count; j++)
                {
                    var (timeNs, offset) = port.Bursts[j];
                    int end = j + 1 < port.Bursts.Count ? port.Bursts[j + 1].Offset : span.Length;
                    reply.Write((byte)i);
                    reply.Write(timeNs);
                    reply.Write(checked((ushort)(end - offset)));
                    reply.Write(span.Slice(offset, end - offset));
                }
            }
            port.Data.Clear();
            port.Bursts.Clear();
        }
        foreach (var bridge in usb) bridge.WriteReply(reply);
        SendPacket();
        if (ReadInputs(now)) return;
        closed = true;
        throw new EndOfStreamException();
    }

    private void SendPacket()
    {
        int size = (int)buffer.Position;
        buffer.Position = 0;
        reply.Write(size - 4);
        output.Write(buffer.GetBuffer(), 0, size);
    }
}
