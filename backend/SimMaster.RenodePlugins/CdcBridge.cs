using System;
using System.IO;
using Antmicro.Renode.Peripherals.USB;

namespace Antmicro.Renode.Utilities;

// The host retries unscheduled OUT bytes. IN stays pending in the peripheral
// when a connected reader is full, just as an absent USB IN token would.
internal sealed class CdcBridge
{
    private sealed class Port(byte endpoint)
    {
        public readonly byte Endpoint = endpoint;
        public bool Connected, CanReceive;
        public byte[] Data;
        public int Accepted;
    }

    private readonly BoardClock board;
    private readonly Stm32OtgDwc2 usb;
    private readonly Port[] ports;
    private readonly Port[] byEndpoint;
    private int next;
    private bool active;
    private int lastDescriptorGen;

    public CdcBridge(BoardClock board, byte[] endpoints)
    {
        this.board = board;
        usb = (Stm32OtgDwc2)board.Machine[board.Profile.UsbPath];
        usb.ClockNs = () => board.NowNs;
        ports = Array.ConvertAll(endpoints, ep => new Port(ep));
        byEndpoint = new Port[board.Profile.CdcCount + 1];
        foreach (var port in ports) byEndpoint[port.Endpoint] = port;
    }

    public void ReadInputs(BinaryReader input)
    {
        bool attached = false;
        foreach (var port in ports)
        {
            port.Accepted = 0;
            port.Connected = input.ReadBoolean();
            bool changed = input.ReadBoolean();
            if (changed && !board.Offline) usb.Read(port.Endpoint, out _, out _);
            if (!port.Connected) continue;
            attached = true;
            port.CanReceive = input.ReadBoolean();
            int length = input.ReadUInt16();
            port.Data = length == 0 ? Array.Empty<byte>() : input.ReadBytes(length);
        }
        if (board.Offline) return;
        if (!attached && !active)
        {
            if (!usb.DescriptorProbed && usb.SoftConnected) usb.Frame(false);
            return;
        }
        usb.Frame(attached);
        active = attached;
        if (!active) return;
        // One shared receive FIFO. Rotate the first grant so saturated ports
        // make progress independently even when both have bytes every tick.
        for (int i = 0; i < ports.Length; i++)
        {
            int index = (i + next) % ports.Length;
            var port = ports[index];
            if (!port.Connected || port.Data.Length == 0) continue;
            port.Accepted = usb.Send(port.Endpoint, port.Data);
            if (port.Accepted == 0) continue;
            next = (index + 1) % ports.Length;
            break;
        }
    }

    public void WriteReply(BinaryWriter reply)
    {
        int gen = usb.DescriptorGeneration;
        bool sendDesc = gen != lastDescriptorGen;
        reply.Write(sendDesc);
        if (sendDesc)
        {
            lastDescriptorGen = gen;
            reply.Write(usb.FirmwareVendorId);
            reply.Write(usb.FirmwareProductId);
            reply.Write(usb.FirmwareManufacturer ?? string.Empty);
            reply.Write(usb.FirmwareProduct ?? string.Empty);
            reply.Write(usb.FirmwareSerial ?? string.Empty);
        }
        foreach (var port in ports)
        {
            reply.Write((ushort)port.Accepted);
            if (port.Connected && port.CanReceive && !board.Offline &&
                usb.Read(port.Endpoint, out var data, out var timestamp))
            {
                reply.Write(checked((ushort)data.Length));
                reply.Write(timestamp);
                reply.Write(data);
            }
            else reply.Write((ushort)0);
        }
        if (!active || board.Offline) return;
        // An unopened interface of a composite device must not stall its peer.
        for (int ep = 1; ep < byEndpoint.Length; ep++)
            if (byEndpoint[ep]?.Connected != true) usb.Read(ep, out _, out _);
    }
}
