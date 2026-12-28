using System;
using System.Collections.Generic;
using System.Text;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.Bus;

namespace Antmicro.Renode.Peripherals.USB;

// Device mode, internal full-speed PHY and programmed I/O. The board bridge
// acts as the USB host at quantum boundaries. Firmware owns all endpoint I/O.
public sealed class Stm32OtgDwc2 : IDoubleWordPeripheral, IKnownSize
{
    private const int Ahb = 0x008, Global = 0x014, Mask = 0x018, DeviceControl = 0x804;
    private const int InMask = 0x810, OutMask = 0x814, All = 0x818, AllMask = 0x81c, EmptyMask = 0x834;
    private const int In = 0x900, Out = 0xb00, Stride = 0x20, Interrupt = 8, Transfer = 0x10;
    private const uint UsbReset = 1u << 12, Enumerated = 1u << 13, RxLevel = 1u << 4;
    private const uint Enabled = 1u << 31, Disable = 1u << 30, Stall = 1u << 21;
    private const uint SizeMask = 0x7ffff, Complete = 1, SetupDone = 8, TxEmpty = 0x80;

    private enum Phase
    {
        Detached,
        Reset,
        Enumerate,
        GetDeviceDesc,
        Address,
        GetStringMfr,
        GetStringProd,
        GetStringSerial,
        Probed,
        Configure,
        Active
    }

    private Phase phase;
    private readonly uint[] regs = new uint[0x1000 / 4];
    private readonly uint fifoWords;
    private readonly Endpoint[] endpoints;
    private byte[] received;
    private int rxTarget, rxOffset, packetEnd, rxEnd;
    private bool setup;
    private uint rxStatus;
    private uint frame;

    // EP0 descriptor probe state (filled during boot before SET_CONFIGURATION).
    private readonly List<byte> ep0In = new(128);
    private bool ep0InDone, ep0NeedStatusOut, ep0StatusOutSent;
    private int ep0ExpectedMax, ep0WaitTicks;
    private bool descriptorProbed;
    private byte strMfrIdx, strProdIdx, strSerialIdx;
    private ushort fwVendorId, fwProductId;
    private string fwManufacturer = string.Empty, fwProduct = string.Empty, fwSerial = string.Empty;
    private int descriptorGeneration;

    private static readonly byte[] GetDeviceDescriptor = { 0x80, 0x06, 0x00, 0x01, 0x00, 0x00, 0x12, 0x00 };
    private static readonly byte[] SetAddress = { 0x00, 0x05, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00 };
    private static readonly byte[] SetConfiguration = { 0x00, 0x09, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00 };

    private sealed class Endpoint
    {
        public byte[] Data = Array.Empty<byte>();
        public int Count;
        public bool Pending;
        public long TimeNs;
    }

    public GPIO IRQ { get; } = new();
    public long Size => 0x40000;
    internal Func<long> ClockNs { private get; set; }
    internal bool SoftConnected => (Reg(Ahb) & 1) != 0 && (Reg(DeviceControl) & 2) == 0;
    internal bool DescriptorProbed => descriptorProbed;
    internal int DescriptorGeneration => descriptorGeneration;
    internal ushort FirmwareVendorId => fwVendorId;
    internal ushort FirmwareProductId => fwProductId;
    internal string FirmwareManufacturer => fwManufacturer;
    internal string FirmwareProduct => fwProduct;
    internal string FirmwareSerial => fwSerial;

    private ref uint Reg(int offset) => ref regs[offset >> 2];

    public Stm32OtgDwc2(uint numDevEp = 3, uint totalFifoWords = 320)
    {
        if (numDevEp is 0 or > 15) throw new ArgumentOutOfRangeException(nameof(numDevEp));
        endpoints = new Endpoint[numDevEp + 1];
        for (int i = 0; i < endpoints.Length; i++) endpoints[i] = new Endpoint();
        fifoWords = totalFifoWords;
        Reset();
    }

    public void Reset()
    {
        Array.Clear(regs);
        Reg(0x024) = fifoWords;
        Reg(0x028) = fifoWords << 16;
        for (int off = 0x104; off <= 0x13c; off += 4) Reg(off) = fifoWords << 16;
        Reg(0x010) = 0x80000000; // AHB idle, reset and FIFO flush self-clear.
        Reg(0x040) = 0x4f54281a;
        Reg(0x048) = (uint)(endpoints.Length - 1) << 10;
        Reg(0x04c) = fifoWords << 16;
        Reg(DeviceControl) = 2; // Soft disconnect until firmware starts the core.
        ClearProbedDescriptors();
        ResetTransfers();
    }

    private void ClearProbedDescriptors()
    {
        bool hadAny = descriptorProbed || fwVendorId != 0 || fwProductId != 0;
        descriptorProbed = false;
        strMfrIdx = strProdIdx = strSerialIdx = 0;
        fwVendorId = fwProductId = 0;
        fwManufacturer = fwProduct = fwSerial = string.Empty;
        if (hadAny) descriptorGeneration++;
    }

    private void ResetTransfers()
    {
        phase = Phase.Detached;
        received = null;
        rxStatus = 0;
        ResetEp0Request();
        Reg(EmptyMask) = 0;
        Reg(Global) = 0;
        Reg(All) = 0;
        for (int i = 0; i < endpoints.Length; i++)
        {
            endpoints[i].Pending = false;
            endpoints[i].Count = 0;
            Reg(In + Stride * i + Interrupt) = 0;
            Reg(Out + Stride * i + Interrupt) = 0;
        }
        IRQ.Unset();
    }

    private void ResetEp0Request()
    {
        ep0In.Clear();
        ep0InDone = false;
        ep0NeedStatusOut = false;
        ep0StatusOutSent = false;
        ep0ExpectedMax = 0;
        ep0WaitTicks = 0;
    }

    internal void Frame(bool attached)
    {
        if (!SoftConnected) return;
        // Run a one-shot descriptor probe as soon as firmware enables USB soft-connect,
        // without enabling bulk CDC streaming until a host port actually attaches.
        bool wantBus = attached || !descriptorProbed;
        if (!wantBus && phase is Phase.Detached or Phase.Probed) return;

        Reg(0x808) = 6 | ((frame++ & 0x3fff) << 8);

        if (!attached && phase is Phase.Configure or Phase.Active)
        {
            ResetTransfers();
            Reg(Global) = UsbReset;
            UpdateInterrupt();
            return;
        }
        if (phase == Phase.Detached)
        {
            ResetTransfers();
            Reg(Global) = UsbReset;
            phase = Phase.Reset;
            UpdateInterrupt();
            return;
        }
        if (phase == Phase.Reset)
        {
            if ((Reg(Global) & UsbReset) == 0)
            {
                Reg(Global) |= Enumerated;
                phase = Phase.Enumerate;
            }
            UpdateInterrupt();
            return;
        }

        // Complete pending EP0 IN-data Status OUT ZLP stage once firmware arms EP0 OUT.
        if (ep0NeedStatusOut && !ep0StatusOutSent && received == null && (Reg(Out) & Enabled) != 0)
        {
            Receive(0, Array.Empty<byte>(), 0, false);
            ep0StatusOutSent = true;
            UpdateInterrupt();
            return;
        }

        if (phase is Phase.GetDeviceDesc or Phase.GetStringMfr or Phase.GetStringProd or Phase.GetStringSerial)
        {
            ep0WaitTicks++;
            bool stalled = ((Reg(In) | Reg(Out)) & Stall) != 0;
            bool statusFinished = ep0InDone && (!ep0NeedStatusOut || (ep0StatusOutSent && received == null && (Reg(Out + Transfer) & (3u << 29)) != 0));
            if (!statusFinished && !stalled && ep0WaitTicks < 8)
            {
                UpdateInterrupt();
                return;
            }
            if (stalled)
            {
                Reg(In) &= ~Stall;
                Reg(Out) &= ~Stall;
            }
            FinishDescriptorPhase();
        }

        if (received != null)
        {
            UpdateInterrupt();
            return;
        }

        bool ep0Ready = (Reg(Out + Transfer) & (3u << 29)) != 0;
        if (phase == Phase.Probed)
        {
            if (attached && ep0Ready)
            {
                Receive(0, SetConfiguration, 8, true);
                phase = Phase.Configure;
            }
            UpdateInterrupt();
            return;
        }

        if (!ep0Ready)
        {
            UpdateInterrupt();
            return;
        }

        switch (phase)
        {
            case Phase.Enumerate:
                if (!descriptorProbed)
                {
                    StartEp0InRequest(GetDeviceDescriptor, 18);
                    phase = Phase.GetDeviceDesc;
                }
                else
                {
                    Receive(0, SetAddress, 8, true);
                    phase = Phase.Address;
                }
                break;

            case Phase.Address:
                if (!descriptorProbed)
                {
                    AdvanceToNextStringOrFinish();
                }
                else if (attached)
                {
                    Receive(0, SetConfiguration, 8, true);
                    phase = Phase.Configure;
                }
                else
                {
                    phase = Phase.Probed;
                }
                break;

            case Phase.Configure:
                phase = Phase.Active;
                break;
        }
        UpdateInterrupt();
    }

    private void StartEp0InRequest(byte[] setupPacket, int expectedMax)
    {
        ResetEp0Request();
        ep0ExpectedMax = expectedMax;
        Receive(0, setupPacket, 8, true);
    }

    private static byte[] MakeGetStringDescriptor(byte index) =>
        new byte[] { 0x80, 0x06, index, 0x03, 0x09, 0x04, 0x80, 0x00 };

    private void FinishDescriptorPhase()
    {
        if (phase == Phase.GetDeviceDesc)
        {
            if (ep0In.Count >= 18 && ep0In[0] >= 18 && ep0In[1] == 0x01)
            {
                fwVendorId = (ushort)(ep0In[8] | (ep0In[9] << 8));
                fwProductId = (ushort)(ep0In[10] | (ep0In[11] << 8));
                strMfrIdx = ep0In[14];
                strProdIdx = ep0In[15];
                strSerialIdx = ep0In[16];
            }
            ResetEp0Request();
            if (received == null && (Reg(Out + Transfer) & (3u << 29)) != 0)
            {
                Receive(0, SetAddress, 8, true);
                phase = Phase.Address;
            }
            else
            {
                // Fallback if EP0 isn't ready yet: let next frame issue SetAddress.
                phase = Phase.Enumerate;
                descriptorProbed = true;
                descriptorGeneration++;
            }
            return;
        }

        string decoded = DecodeUsbStringDescriptor(ep0In);
        if (phase == Phase.GetStringMfr)
        {
            if (!string.IsNullOrEmpty(decoded)) fwManufacturer = decoded;
            strMfrIdx = 0;
        }
        else if (phase == Phase.GetStringProd)
        {
            if (!string.IsNullOrEmpty(decoded)) fwProduct = decoded;
            strProdIdx = 0;
        }
        else if (phase == Phase.GetStringSerial)
        {
            if (!string.IsNullOrEmpty(decoded)) fwSerial = decoded;
            strSerialIdx = 0;
        }
        ResetEp0Request();
        AdvanceToNextStringOrFinish();
    }

    private void AdvanceToNextStringOrFinish()
    {
        if (received == null && (Reg(Out + Transfer) & (3u << 29)) != 0)
        {
            if (strMfrIdx != 0)
            {
                StartEp0InRequest(MakeGetStringDescriptor(strMfrIdx), 128);
                phase = Phase.GetStringMfr;
                return;
            }
            if (strProdIdx != 0)
            {
                StartEp0InRequest(MakeGetStringDescriptor(strProdIdx), 128);
                phase = Phase.GetStringProd;
                return;
            }
            if (strSerialIdx != 0)
            {
                StartEp0InRequest(MakeGetStringDescriptor(strSerialIdx), 128);
                phase = Phase.GetStringSerial;
                return;
            }
        }
        descriptorProbed = true;
        descriptorGeneration++;
        phase = Phase.Probed;
    }

    private static string DecodeUsbStringDescriptor(List<byte> bytes)
    {
        if (bytes.Count < 4 || bytes[1] != 0x03) return string.Empty;
        int len = Math.Min(bytes[0], bytes.Count);
        int payload = (len - 2) & ~1;
        if (payload <= 0) return string.Empty;
        var raw = Encoding.Unicode.GetString(bytes.ToArray(), 2, payload);
        var clean = new StringBuilder(raw.Length);
        foreach (char c in raw)
        {
            if (c is >= ' ' and <= '~') clean.Append(c);
        }
        return clean.ToString().Trim();
    }

    internal int Send(int endpoint, byte[] data)
    {
        int control = Out + Stride * endpoint;
        if (phase != Phase.Active || received != null || (Reg(control) & (Enabled | Stall)) != Enabled) return 0;
        int length = Math.Min(data.Length, (int)(Reg(control + Transfer) & SizeMask));
        if (length == 0) return 0;
        Receive(endpoint, data, length, false);
        UpdateInterrupt();
        return length;
    }

    private void Receive(int endpoint, byte[] data, int length, bool isSetup)
    {
        received = data;
        rxTarget = endpoint;
        rxEnd = length;
        rxOffset = 0;
        setup = isSetup;
        QueuePacket();
    }

    private void QueuePacket()
    {
        int control = Out + Stride * rxTarget;
        int mps = setup ? 8 : Math.Max(1, (int)(Reg(control) & 0x7ff));
        int length = Math.Min(rxEnd - rxOffset, mps);
        packetEnd = rxOffset + length;
        rxStatus = (uint)rxTarget | (uint)length << 4 | (setup ? 6u : 2u) << 17;
        Reg(Global) |= RxLevel;
        // Cube's non-DMA PCD can reuse the remaining EP0 SETUP slots after SET_ADDRESS.
        uint size = Reg(control + Transfer), slots = (size >> 29) & 3;
        uint bytes = size & SizeMask;
        uint remaining = bytes - Math.Min(bytes, (uint)length);
        if (setup && slots > 0) remaining |= (slots - 1) << 29;
        Reg(control + Transfer) = remaining;
    }

    private uint PopWord()
    {
        if (received == null) return 0;
        uint value = 0;
        for (int i = 0; i < 4 && rxOffset < packetEnd; i++) value |= (uint)received[rxOffset++] << (8 * i);
        if (rxOffset < packetEnd) return value;
        if (rxOffset < rxEnd) QueuePacket();
        else
        {
            int control = Out + Stride * rxTarget;
            Reg(control) &= ~Enabled;
            Reg(control + Interrupt) |= setup ? SetupDone : Complete;
            received = null;
        }
        UpdateInterrupt();
        return value;
    }

    internal bool Read(int endpoint, out ReadOnlySpan<byte> bytes, out long timeNs)
    {
        var ep = endpoints[endpoint];
        timeNs = ep.TimeNs;
        bytes = ep.Data.AsSpan(0, ep.Count);
        if (!ep.Pending) return false;
        ep.Pending = false;
        CompleteIn(endpoint);
        UpdateInterrupt();
        return true;
    }

    private void CompleteIn(int endpoint)
    {
        int control = In + Stride * endpoint;
        Reg(control) &= ~Enabled;
        Reg(control + Transfer) = 0;
        Reg(control + Interrupt) = Complete;
    }

    private void PushWord(int endpoint, uint value)
    {
        var ep = endpoints[endpoint];
        int control = In + Stride * endpoint;
        if ((Reg(control) & Enabled) == 0 || ep.Pending) return;
        int length = Math.Min(4, (int)(Reg(control + Transfer) & SizeMask));
        if (length > ep.Data.Length - ep.Count) return;
        for (int i = 0; i < length; i++) ep.Data[ep.Count++] = (byte)(value >> (8 * i));
        Reg(control + Transfer) -= (uint)length;
        if ((Reg(control + Transfer) & SizeMask) != 0) return;
        Reg(control + Interrupt) &= ~TxEmpty;
        if (endpoint == 0)
        {
            if (phase is Phase.GetDeviceDesc or Phase.GetStringMfr or Phase.GetStringProd or Phase.GetStringSerial)
            {
                for (int i = 0; i < ep.Count; i++) ep0In.Add(ep.Data[i]);
                int declaredLen = ep0In.Count > 0 ? ep0In[0] : ep0ExpectedMax;
                int targetLen = Math.Min(ep0ExpectedMax, declaredLen > 0 ? declaredLen : ep0ExpectedMax);
                if (ep.Count < 64 || ep0In.Count >= targetLen)
                {
                    ep0InDone = true;
                    ep0NeedStatusOut = true;
                }
            }
            CompleteIn(0);
        }
        else
        {
            ep.TimeNs = ClockNs?.Invoke() ?? 0;
            ep.Pending = true;
        }
        UpdateInterrupt();
    }

    private void UpdateInterrupt()
    {
        uint active = 0;
        for (int i = 0; i < endpoints.Length; i++)
        {
            uint mask = Reg(InMask);
            if ((Reg(EmptyMask) & (1u << i)) != 0) mask |= TxEmpty;
            if ((Reg(In + Stride * i + Interrupt) & mask) != 0) active |= 1u << i;
            if ((Reg(Out + Stride * i + Interrupt) & Reg(OutMask)) != 0) active |= 1u << (16 + i);
        }
        Reg(All) = active;
        active &= Reg(AllMask);
        Reg(Global) &= ~(3u << 18);
        if ((active & 0xffff) != 0) Reg(Global) |= 1u << 18;
        if ((active >> 16) != 0) Reg(Global) |= 1u << 19;
        IRQ.Set((Reg(Ahb) & 1) != 0 && (Reg(Global) & Reg(Mask)) != 0);
    }

    public uint ReadDoubleWord(long offset)
    {
        if (offset == 0x1000) return PopWord();
        if (offset == 0x01c) return rxStatus;
        if (offset == 0x020)
        {
            uint result = rxStatus;
            rxStatus = 0;
            Reg(Global) &= ~RxLevel;
            // Zero-length OUT packet (e.g. EP0 status ZLP) has no FIFO payload to pop via 0x1000.
            if (received != null && rxOffset == packetEnd && rxOffset == rxEnd)
            {
                int control = Out + Stride * rxTarget;
                Reg(control) &= ~Enabled;
                Reg(control + Interrupt) |= setup ? SetupDone : Complete;
                received = null;
            }
            UpdateInterrupt();
            return result;
        }
        if (offset is >= In and < Out && (offset & 31) == 0x18) return fifoWords;
        return offset < 0x1000 ? Reg((int)offset) : 0;
    }

    public void WriteDoubleWord(long offset, uint value)
    {
        if (offset >= 0x1000)
        {
            int endpoint = (int)(offset / 0x1000) - 1;
            if (endpoint < endpoints.Length) PushWord(endpoint, value);
            return;
        }
        int address = (int)offset;
        if (address == 0x010) return;
        if (address == Global) Reg(Global) &= ~value;
        else if (address is >= In and < 0xd00 && (address & 31) == Interrupt)
            Reg(address) &= ~(value & ~TxEmpty); // TXFE is a read-only FIFO level.
        else if (address is >= In and < 0xd00 && (address & 31) == 0) WriteControl(address, value);
        else Reg(address) = value;
        if (address == DeviceControl && (value & 2) != 0) ResetTransfers();
        UpdateInterrupt();
    }

    private void WriteControl(int address, uint value)
    {
        bool input = address < Out;
        int index = (address - (input ? In : Out)) / Stride;
        if ((value & Disable) != 0)
        {
            Reg(address) = value & ~(Enabled | Disable);
            Reg(address + Interrupt) = 2;
            return;
        }
        Reg(address) = value;
        if (!input || index >= endpoints.Length || (value & Enabled) == 0) return;
        int length = (int)(Reg(address + Transfer) & SizeMask);
        if (length == 0)
        {
            if (index == 0 && phase is Phase.GetDeviceDesc or Phase.GetStringMfr or Phase.GetStringProd or Phase.GetStringSerial)
            {
                ep0InDone = true;
                ep0NeedStatusOut = true;
            }
            CompleteIn(index);
        }
        else
        {
            var ep = endpoints[index];
            ep.Count = 0;
            ep.Pending = false;
            if (ep.Data.Length < length) ep.Data = new byte[length];
            Reg(address + Interrupt) = TxEmpty;
        }
    }
}
