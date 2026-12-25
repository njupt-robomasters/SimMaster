using System;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.Bus;
using SimMaster.Mcu;

namespace Antmicro.Renode.Peripherals.Miscellaneous;

// RM0468 indirect command, read/write and automatic-polling modes. With ADMODE
// set, AR starts the transfer. Without ADMODE the trigger is IR itself.
public sealed class W25Q64Controller : IDoubleWordPeripheral, IWordPeripheral, IBytePeripheral, IKnownSize
{
    private const int Cr = 0, Sr = 0x20, Fcr = 0x24, Dlr = 0x40, Ar = 0x48, Dr = 0x50;
    private const int Mask = 0x80, Match = 0x88, Ccr = 0x100, Ir = 0x110;
    private readonly uint[] registers = new uint[256];
    private long remaining;
    internal W25Q64 Chip { get; } = new();
    public long Size => 0x400;

    public void Reset()
    {
        Array.Clear(registers);
        remaining = 0;
        Chip.Reset();
    }

    public uint ReadDoubleWord(long offset) => offset == Dr ? ReadData(4) : registers[offset / 4];
    public ushort ReadWord(long offset) => (ushort)(offset == Dr ? ReadData(2) : ReadDoubleWord(offset));
    public byte ReadByte(long offset) => (byte)(offset == Dr ? ReadData(1) : ReadDoubleWord(offset));
    public void WriteWord(long offset, ushort value) => Write(offset, value, 2);
    public void WriteByte(long offset, byte value) => Write(offset, value, 1);
    public void WriteDoubleWord(long offset, uint value) => Write(offset, value, 4);

    private uint ReadData(int count)
    {
        uint result = 0;
        for (int i = 0; i < count && remaining > 0; i++)
        {
            result |= (uint)Chip.Read() << (8 * i);
            if (--remaining == 0) Complete();
        }
        return result;
    }

    private void Complete()
    {
        Chip.End();
        registers[Sr / 4] = 2; // TCF, empty FIFO
    }

    private void Write(long offset, uint value, int count)
    {
        if (offset == Dr)
        {
            for (int i = 0; i < count && remaining > 0; i++)
            {
                Chip.Write((byte)(value >> (8 * i)));
                if (--remaining == 0) Complete();
            }
            return;
        }
        if (offset == Fcr)
        {
            registers[Sr / 4] &= ~value;
            return;
        }
        if (offset == Cr && (value & 2) != 0)
        {
            remaining = 0;
            Complete();
            value &= ~2u;
        }
        registers[offset / 4] = value;
        uint config = registers[Ccr / 4];
        if (offset != ((config & 0x700) == 0 ? Ir : Ar)) return;
        Chip.Begin((byte)registers[Ir / 4], registers[Ar / 4]);
        remaining = (config & 0x07000000) == 0 ? 0 : registers[Dlr / 4] + 1L;
        if (remaining == 0) Complete();
        else if ((registers[Cr / 4] >> 28 & 3) == 2)
        {
            uint mask = registers[Mask / 4];
            uint status = ReadData(4);
            if (((status ^ registers[Match / 4]) & mask) == 0) registers[Sr / 4] |= 8;
        }
        else registers[Sr / 4] = 4u | ((uint)Math.Min(remaining, 32) << 8); // FTF, FLEVEL
    }
}
