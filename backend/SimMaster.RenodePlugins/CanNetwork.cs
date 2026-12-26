using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Antmicro.Renode.Core;
using Antmicro.Renode.Core.CAN;
using Antmicro.Renode.Peripherals.CAN;
using Antmicro.Renode.Time;

namespace Antmicro.Renode.Utilities;

// Each physical wire arbitrates by ready time and then the standard/extended
// arbitration field. Frames remain in flight across synchronization boundaries.
internal sealed class CanNetwork
{
    private sealed class Wire
    {
        public readonly List<Port> Ports = new();
        public readonly List<Packet> Waiting = new();
        public long FreeUs;
    }

    private sealed class Port
    {
        public byte Id;
        public BoardClock Board;
        public ICAN Device;
        public Wire Wire;
        public readonly List<Packet> Tx = new();
        public readonly List<CanArrival> Rx = new();
        public int Epoch;
    }

    private sealed record Packet(CANMessageFrame Frame, long ReadyUs, Port Source = null)
    {
        public long EndUs;
        public uint Priority => (Frame.StandardIdPart << 19) |
            (Frame.ExtendedFormat ? (1u << 18) | (Frame.Id & 0x3ffff) : 0u);
    }

    private readonly Dictionary<byte, Wire> wires = new();
    private readonly List<Port> ports = new();
    private readonly List<Packet> completed = new();

    public void AddPort(BoardClock board, ICAN device, byte wireId)
    {
        if (!wires.TryGetValue(wireId, out var wire)) wires[wireId] = wire = new Wire();
        var port = new Port { Id = (byte)ports.Count, Board = board, Device = device, Wire = wire };
        wire.Ports.Add(port);
        ports.Add(port);
        device.FrameSent += frame =>
        {
            if (!board.Offline)
                lock (port.Tx) port.Tx.Add(new Packet(frame, board.Now, port));
        };
    }

    public void Collect()
    {
        foreach (var port in ports)
        {
            lock (port.Tx)
            {
                if (!port.Board.Offline) port.Wire.Waiting.AddRange(port.Tx);
                port.Tx.Clear();
            }
            if (port.Epoch != port.Board.Epoch)
            {
                port.Epoch = port.Board.Epoch;
                port.Wire.Waiting.RemoveAll(p => p.Source == port);
                if (port.Board.Offline && port.Device is F407BxCan bx)
                {
                    for (long address = 0x0c; address <= 0x10; address += 4)
                    {
                        uint pending = bx.ReadDoubleWord(address) & 3;
                        for (int i = 0; i < pending; i++) bx.WriteDoubleWord(address, 0x20);
                    }
                }
            }
        }
    }

    // Arbitration fixes all delivery times for the next quantum before either
    // CPU starts it. Later packets stay on the wire until their own deadline.
    public void WriteArrivals(BinaryWriter reply, long now)
    {
        completed.Sort((a, b) => a.EndUs.CompareTo(b.EndUs));
        int count = 0;
        while (count < completed.Count && completed[count].EndUs <= now) count++;
        reply.Write(checked((ushort)count));
        for (int i = 0; i < count; i++)
        {
            var packet = completed[i];
            reply.Write(packet.Source.Id);
            reply.Write(packet.EndUs);
            reply.Write(packet.Frame.Id);
            reply.Write(packet.Frame.ExtendedFormat);
            reply.Write((byte)packet.Frame.Data.Length);
            reply.Write(packet.Frame.Data);
        }
        completed.RemoveRange(0, count);
    }

    public void Schedule(BinaryReader input, long now)
    {
        int count = input.ReadUInt16();
        for (int i = 0; i < count; i++)
        {
            var wire = wires[input.ReadByte()];
            long ready = input.ReadInt64();
            uint id = input.ReadUInt32();
            bool extended = input.ReadBoolean();
            var data = input.ReadBytes(input.ReadByte());
            wire.Waiting.Add(new Packet(new CANMessageFrame(id, data, extended), ready));
        }
        foreach (var port in ports) port.Rx.Clear();
        foreach (var wire in wires.Values) Arbitrate(wire, now);
        foreach (var port in ports)
        {
            if (port.Rx.Count == 0) continue;
            var board = port.Board;
            int epoch = board.Epoch;
            CanDelivery.Plan(port.Rx, 1000, true, (at, first, length) =>
            {
                // A delivery can fall in the next tick. Keep the scheduled batch
                // independent of the port's scratch buffer.
                var batch = port.Rx.GetRange(first, length);
                var delay = TimeInterval.FromMicroseconds((ulong)Math.Max(0, at - Math.Max(now, board.Now)));
                board.Machine.ScheduleAction(delay, _ =>
                {
                    if (board.Offline || board.Epoch != epoch || board.Stopped) return;
                    var bx = port.Device as F407BxCan;
                    uint before = bx == null ? 0 : bx.GetOverflowCount(0) + bx.GetOverflowCount(1);
                    foreach (var entry in batch) port.Device.OnFrameReceived(entry.Frame);
                    if (bx != null) board.Overflows += bx.GetOverflowCount(0) + bx.GetOverflowCount(1) - before;
                });
            });
        }
    }

    private void Arbitrate(Wire wire, long now)
    {
        var waiting = wire.Waiting;
        while (waiting.Count > 0)
        {
            long minReady = waiting[0].ReadyUs;
            for (int i = 1; i < waiting.Count; i++)
            {
                long r = waiting[i].ReadyUs;
                if (r < minReady) minReady = r;
            }
            long start = Math.Max(Math.Max(now, wire.FreeUs), minReady);
            if (start >= now + 1000) return;
            int nextIndex = -1;
            Packet next = null;
            for (int i = 0; i < waiting.Count; i++)
            {
                var candidate = waiting[i];
                if (candidate.ReadyUs <= start && (next == null || candidate.Priority < next.Priority))
                {
                    next = candidate;
                    nextIndex = i;
                }
            }
            waiting.RemoveAt(nextIndex);
            // Nominal 1 Mbit/s including IFS, excluding data-dependent bit stuffing.
            wire.FreeUs = next.EndUs = start + (next.Frame.ExtendedFormat ? 67 : 47) + next.Frame.Data.Length * 8;
            var wirePorts = wire.Ports;
            for (int i = 0; i < wirePorts.Count; i++)
            {
                var port = wirePorts[i];
                if (port == next.Source || port.Board.Offline || next.ReadyUs < port.Board.ResumeUs) continue;
                port.Rx.Add(new CanArrival { Frame = next.Frame, AtUs = next.EndUs });
            }
            if (next.Source != null) completed.Add(next);
        }
    }
}
