using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.Reflection;
using Antmicro.Renode.Core;
using Antmicro.Renode.Core.CAN;
using Antmicro.Renode.Core.Structure.Registers;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Peripherals.Memory;

namespace Antmicro.Renode.Peripherals.CAN;

// RM0468 FDCAN. Reuse Renode's register state and ordinary configuration,
// filter, loopback and FD paths. Encode classical FIFO messages directly.
[AllowedTranslations(AllowedTranslation.ByteToDoubleWord | AllowedTranslation.WordToDoubleWord)]
public sealed class H723Mcan : MCAN, IDoubleWordPeripheral, ICAN, IPeripheral
{
    private const long Control = 0x18, Protocol = 0x44, Interrupts = 0x50, Enable = 0x54, Select = 0x58, Lines = 0x5c;
    private const long GlobalFilter = 0x80, StandardFilters = 0x84, ExtendedFilters = 0x88;
    private const long RxConfig = 0xa0, RxStatus = 0xa4, RxSize = 0xbc;
    private const long TxConfig = 0xc0, TxStatus = 0xc4, TxSize = 0xc8, Pending = 0xcc, TxRequest = 0xd0;
    private const long Sent = 0xd8, Cancelled = 0xdc, TxEvents = 0xf0, TxEventStatus = 0xf4;
    private const uint ElementSize = 16;
    private const uint Full = 1u << 24, Lost = 1u << 25;
    private readonly MappedMemory ram;
    private readonly byte[] receiveBuffer = new byte[ElementSize];
    private readonly DoubleWordRegister rxStatus, txStatus, txEventStatus, interrupts, enable, select, lines;
    private readonly DoubleWordRegister sent, cancelled, pending, protocol;
    private readonly Func<CANMessageFrame, bool> transmit;
    private uint rxConfig, txConfig, standardFilters, extendedFilters, globalFilter;
    private bool classical;

    public H723Mcan(IMachine machine, MappedMemory messageRAM) : base(machine, messageRAM)
    {
        ram = messageRAM;
        // The pinned 1.17.1 MCAN keeps its register map private. Resolve the
        // live registers once so the HAL, reset and fallback always agree.
        const BindingFlags flags = BindingFlags.NonPublic | BindingFlags.Instance;
        object Registers(Type owner, object source) => owner.GetField("registers", flags)?.GetValue(source)
            ?? throw new MissingFieldException(owner.Name, "registers");
        var collection = Registers(typeof(MCAN), this);
        var map = (IDictionary<long, RegisterSelector<uint>>)Registers(typeof(DoubleWordRegisterCollection).BaseType, collection);
        var get = typeof(RegisterSelector<uint>).GetMethod("GetRegister", flags)
            ?? throw new MissingMethodException(nameof(RegisterSelector<uint>), "GetRegister");
        DoubleWordRegister Register(long offset) => (DoubleWordRegister)get.Invoke(map[offset], null);
        rxStatus = Register(RxStatus);
        txStatus = Register(TxStatus);
        txEventStatus = Register(TxEventStatus);
        interrupts = Register(Interrupts);
        enable = Register(Enable);
        select = Register(Select);
        lines = Register(Lines);
        sent = Register(Sent);
        cancelled = Register(Cancelled);
        pending = Register(Pending);
        protocol = Register(Protocol);
        transmit = typeof(MCAN).GetMethod("TransmitMessage", flags)?.CreateDelegate<Func<CANMessageFrame, bool>>(this)
            ?? throw new MissingMethodException(nameof(MCAN), "TransmitMessage");
    }

    public new void Reset()
    {
        classical = false;
        base.Reset();
        UpdateLines();
    }

    public new uint ReadDoubleWord(long offset)
    {
        if (!classical) return base.ReadDoubleWord(offset);
        switch (offset)
        {
            case Interrupts: return interrupts.Value;
            case Enable: return enable.Value;
            case RxConfig: return rxConfig;
            case TxConfig: return txConfig;
            case RxStatus:
                uint status = rxStatus.Value;
                uint depth = rxConfig >> 16 & 0x7f;
                if (depth == 0) break;
                return status & ~0x7fu | Fill(status, depth);
            case TxStatus:
                if ((txConfig & 0x403f0000) == 0 && pending.Value == 0)
                    return (txStatus.Value & 0x1f1f00) | (txConfig >> 24 & 0x3f);
                break;
        }
        return base.ReadDoubleWord(offset);
    }

    public new void WriteDoubleWord(long offset, uint value)
    {
        if (classical)
        {
            if (offset == TxRequest && TryTransmit(value)) return;
            if (offset == Interrupts && (value & ~0xfu) == 0)
            {
                interrupts.Value &= ~value;
                if ((value & 8) != 0) rxStatus.Value &= ~Lost;
                UpdateLines();
                return;
            }
        }
        base.WriteDoubleWord(offset, value);
        if (offset is Control or GlobalFilter or StandardFilters or ExtendedFilters or RxConfig or RxSize or TxConfig or TxSize or TxEvents)
        {
            rxConfig = base.ReadDoubleWord(RxConfig);
            txConfig = base.ReadDoubleWord(TxConfig);
            standardFilters = base.ReadDoubleWord(StandardFilters);
            extendedFilters = base.ReadDoubleWord(ExtendedFilters);
            globalFilter = base.ReadDoubleWord(GlobalFilter);
            classical = (base.ReadDoubleWord(Control) & 0xfff) == 0 && (base.ReadDoubleWord(RxSize) & 7) == 0
                && base.ReadDoubleWord(TxSize) == 0 && (base.ReadDoubleWord(TxEvents) & 0x3f0000) == 0;
        }
    }

    private void UpdateLines()
    {
        uint active = interrupts.Value & enable.Value;
        Line0.Set((lines.Value & 1) != 0 && (active & ~select.Value) != 0);
        Line1.Set((lines.Value & 2) != 0 && (active & select.Value) != 0);
    }

    private static uint Fill(uint status, uint depth)
    {
        if ((status & Full) != 0) return depth;
        uint put = status >> 16 & 63, get = status >> 8 & 63;
        return (put + depth - get) % depth;
    }

    public new void OnFrameReceived(CANMessageFrame frame)
    {
        uint depth = rxConfig >> 16 & 0x7f;
        uint status = rxStatus.Value;
        if (!classical || frame.FDFormat || frame.BitRateSwitch || frame.RemoteFrame || frame.Data.Length > 8 || depth is 0 or > 64 ||
            !AcceptsNonMatching(frame.ExtendedFormat) || (status & Full) != 0)
        {
            base.OnFrameReceived(frame);
            return;
        }
        uint put = status >> 16 & 63;
        uint address = (rxConfig & 0xfffc) + put * ElementSize;
        if (put >= depth || address + ElementSize > ram.Size)
        {
            base.OnFrameReceived(frame);
            return;
        }
        protocol.Value &= ~(1u << 13); // PSR.RFDF is clear for classical CAN.
        uint id = frame.ExtendedId | (frame.ExtendedFormat ? 1u << 30 : 0);
        uint meta = 0x80000000u | (uint)frame.Data.Length << 16; // ANMF and DLC
        BinaryPrimitives.WriteUInt32LittleEndian(receiveBuffer, id);
        BinaryPrimitives.WriteUInt32LittleEndian(receiveBuffer.AsSpan(4), meta);
        frame.Data.CopyTo(receiveBuffer, 8);
        ram.WriteBytes(address, receiveBuffer, 0, 8 + frame.Data.Length);
        put = (put + 1) % depth;
        status = (status & ~0x3f0000u) | put << 16;
        if (put == (status >> 8 & 63)) status |= Full;
        rxStatus.Value = status;
        uint watermark = rxConfig >> 24 & 0x7f;
        uint flags = 1;
        if (watermark != 0 && Fill(status, depth) >= watermark) flags |= 2;
        if ((status & Full) != 0) flags |= 4;
        interrupts.Value |= flags;
        UpdateLines();
    }

    private bool AcceptsNonMatching(bool extended)
    {
        // One disabled filter is a common CubeMX allocation. Recheck the RAM
        // every time so a filter programmed later takes effect immediately.
        uint filters = extended ? extendedFilters : standardFilters;
        if (((globalFilter >> (extended ? 2 : 4)) & 3) != 0) return false;
        uint count = filters >> 16;
        if (count == 0) return true;
        if (count > 1 || (filters & 0xfffc) + 4 > ram.Size) return false;
        uint word = ram.ReadDoubleWord(filters & 0xfffc);
        return ((word >> (extended ? 29 : 27)) & 7) == 0;
    }

    private bool TryTransmit(uint request)
    {
        uint index = txStatus.Value >> 16 & 31;
        uint depth = txConfig >> 24 & 0x3f;
        if (depth is 0 or > 32 || (txConfig & 0x403f0000) != 0 || pending.Value != 0 || index >= depth
            || request != (1u << (int)index)) return false;
        uint address = (txConfig & 0xfffc) + index * ElementSize;
        if (address + ElementSize > ram.Size) return false;
        uint id = ram.ReadDoubleWord(address);
        uint meta = ram.ReadDoubleWord(address + 4);
        int length = (int)(meta >> 16 & 15);
        if ((meta & 0xf00000) != 0 || length > 8 || (id & 0x20000000) != 0) return false;
        var data = ram.ReadBytes(address + 8, length);
        var frame = CANMessageFrame.CreateWithExtendedId(id & 0x1fffffff, data, (id & 0x40000000) != 0);
        if (!transmit(frame)) return false;
        uint next = (index + 1) % depth;
        txStatus.Value = (next << 16) | (next << 8);
        sent.Value |= request;
        cancelled.Value &= ~request;
        protocol.Value &= ~7u;
        // Renode 1.17.1 sets TEFL on successful transmission when TXEFC.EFS
        // is zero. Preserve both the status and W1C interrupt representations.
        txEventStatus.Value |= Lost;
        interrupts.Value |= (1u << 9) | (1u << 15);
        UpdateLines();
        return true;
    }
}
