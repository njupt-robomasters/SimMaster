using System;
using System.Collections.Concurrent;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;

namespace Antmicro.Renode.Utilities;

// SWD binary channel. Bulk data and instructions stay separate from the
// synchronous sensor stream. A connection owns its fast Tcl and GDB leases.
internal sealed class LiveMemServer : IDisposable
{
    private readonly TcpListener listener = new(IPAddress.Loopback, 0);
    private readonly ConcurrentDictionary<TcpClient, Thread> clients = new();
    private readonly Thread acceptThread;
    private readonly BoardClock board;
    private readonly object gate = new();
    internal volatile bool running = true;
    public int Port => ((IPEndPoint)listener.LocalEndpoint).Port;

    public LiveMemServer(BoardClock board)
    {
        this.board = board;
        listener.Start();
        acceptThread = new Thread(Accept) { IsBackground = true, Name = "SWD" };
        acceptThread.Start();
    }

    private void Accept()
    {
        while (running)
        {
            try
            {
                var client = listener.AcceptTcpClient();
                client.NoDelay = true;
                var thread = new Thread(() => Serve(client)) { IsBackground = true, Name = "SWD client" };
                clients.TryAdd(client, thread);
                thread.Start();
            }
            catch (Exception e) when (e is SocketException or ObjectDisposedException)
            {
                if (running) Console.Error.WriteLine(e.Message);
            }
        }
    }

    private void Serve(TcpClient client)
    {
        FastTclServer tcl = null;
        LocalGdb gdb = null;
        try
        {
            using var stream = client.GetStream();
            using var reader = new BinaryReader(stream);
            using var writer = new BinaryWriter(stream);
            while (running)
            {
                byte command = reader.ReadByte();
                try
                {
                    switch (command)
                    {
                        case 1:
                            var address = reader.ReadUInt32();
                            var data = ReadBusBytes(address, reader.ReadUInt16());
                            writer.Write((byte)0);
                            writer.Write(data);
                            break;
                        case 2:
                            var destination = reader.ReadUInt32();
                            var payload = new byte[reader.ReadUInt16()];
                            stream.ReadExactly(payload);
                            lock (gate)
                            {
                                // Write aligned peripheral registers as one access. Byte-wise
                                // read/modify/write changes write-one-to-clear FIFO semantics.
                                if (destination >= 0x40000000 && (destination & 3) == 0 && payload.Length == 4)
                                    board.Machine.SystemBus.WriteDoubleWord(destination,
                                        System.Buffers.Binary.BinaryPrimitives.ReadUInt32LittleEndian(payload));
                                else board.Machine.SystemBus.WriteBytes(payload, destination);
                            }
                            writer.Write((byte)0);
                            break;
                        case 3:
                            writer.Write((byte)0);
                            writer.Write(board.Profile.Platform);
                            writer.Write(board.DebugHalted);
                            writer.Write(board.Cpu.ExecutedInstructions);
                            writer.Write((uint)board.Cpu.PC.RawValue);
                            break;
                        case 4:
                            lock (gate)
                            {
                                gdb ??= new LocalGdb(board);
                                writer.Write((byte)0);
                                writer.Write(gdb.Port);
                            }
                            break;
                        case 5:
                            tcl?.Dispose();
                            tcl = new FastTclServer(this, reader.ReadUInt16(), reader.ReadUInt16());
                            int port = tcl.Start();
                            writer.Write((byte)0);
                            writer.Write(port);
                            break;
                        case 6:
                            bool run = reader.ReadBoolean();
                            int size = reader.ReadInt32();
                            if (size <= 0 || size > 256 * 1024 * 1024) throw new InvalidDataException("Invalid ELF length");
                            byte[] elf = new byte[size];
                            stream.ReadExactly(elf);
                            lock (gate)
                                board.Reset(elf, run, () => running && client.Connected &&
                                    (!client.Client.Poll(0, SelectMode.SelectRead) || client.Available != 0));
                            writer.Write((byte)0);
                            break;
                        case 7:
                            lock (gate) board.Reset(null, reader.ReadBoolean());
                            writer.Write((byte)0);
                            break;
                        case 8:
                            lock (gate) board.Halt();
                            writer.Write((byte)0);
                            break;
                        case 9:
                            lock (gate) board.Resume();
                            writer.Write((byte)0);
                            break;
                        case 10:
                            var index = reader.ReadByte();
                            var write = reader.ReadBoolean();
                            if (write)
                            {
                                uint value = reader.ReadUInt32();
                                board.Halt();
                                board.Cpu.SetRegister(index, value);
                            }
                            uint result = (uint)board.Cpu.GetRegister(index).RawValue;
                            writer.Write((byte)0);
                            writer.Write(result);
                            break;
                        case 11:
                            board.Halt();
                            board.Cpu.ExecuteInstructions(1, out var executed);
                            if (executed != 1) throw new InvalidOperationException("Target failed to step");
                            writer.Write((byte)0);
                            break;
                        case 12:
                            gdb?.Dispose();
                            gdb = null;
                            writer.Write((byte)0);
                            break;
                        case 13:
                            board.ReleaseDebugHold();
                            writer.Write((byte)0);
                            break;
                        default: return;
                    }
                }
                catch (Exception e) when (e is not EndOfStreamException && running)
                {
                    writer.Write((byte)1);
                    writer.Write(e.Message);
                }
            }
        }
        catch (Exception e) when (e is IOException or ObjectDisposedException or SocketException)
        {
            if (running && e is not EndOfStreamException) Console.Error.WriteLine($"[Warn][SWD] {e.Message}");
        }
        finally
        {
            tcl?.Dispose();
            gdb?.Dispose();
            clients.TryRemove(client, out _);
            client.Dispose();
        }
    }

    private static readonly byte[] RomId = { 4, 0, 0, 0, 0xc4, 0xb4, 0x0b, 0, 0x0d, 0x10, 0x05, 0xb1 };
    internal byte[] ReadBusBytes(uint addr, int len)
    {
        var bus = board.Machine.SystemBus;
        if (addr < 0x40000000 || (addr & 3) != 0 || (len & 3) != 0) return bus.ReadBytes(addr, len);
        var data = new byte[len];
        for (int offset = 0; offset < len; offset += 4)
        {
            uint position = addr + (uint)offset;
            uint word = position switch
            {
                0xe000ed00 => board.Profile.CpuId,
                0xe00fffe0 => board.Profile.RomComponent,
                >= 0xe00fffd0 and <= 0xe00ffffc => RomId[(position - 0xe00fffd0) / 4],
                _ => bus.ReadDoubleWord(position)
            };
            System.Buffers.Binary.BinaryPrimitives.WriteUInt32LittleEndian(data.AsSpan(offset), word);
        }
        return data;
    }

    public void Dispose()
    {
        running = false;
        listener.Stop();
        acceptThread.Join();
        // Machine.Dispose also owns the GDB stub. Finish every client cleanup
        // before returning control to Renode or switching to the next board.
        var remaining = clients.ToArray();
        foreach (var client in remaining) client.Key.Dispose();
        foreach (var client in remaining) client.Value.Join();
        board.Resume();
    }
}
