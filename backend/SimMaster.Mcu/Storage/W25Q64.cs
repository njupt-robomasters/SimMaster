using System;
using System.IO;

namespace SimMaster.Mcu;

/// <summary>Single-line serial NOR storage. Each Begin/End pair is one chip-select interval.</summary>
public sealed class W25Q64
{
    public const int Capacity = 8 * 1024 * 1024;
    private readonly byte[] bytes = new byte[Capacity];
    private int address, index;
    private bool enabled, resetArmed, sleeping, dirty;
    private byte instruction;
    private byte status2, status3;

    public W25Q64() => Array.Fill(bytes, (byte)0xff);

    public void Restore(string path)
    {
        if (!File.Exists(path)) return;
        using var input = File.OpenRead(path);
        if (input.Length != Capacity) throw new InvalidDataException("Invalid W25Q64 image length.");
        input.ReadExactly(bytes);
        dirty = false;
    }

    public void Save(string path)
    {
        if (!dirty) return;
        FlashImage.ReplaceFile(path, bytes);
        dirty = false;
    }

    internal void Clear()
    {
        Array.Fill(bytes, (byte)0xff);
        status2 = status3 = 0;
        dirty = false;
        Reset();
    }

    public void Reset()
    {
        enabled = resetArmed = sleeping = false;
        instruction = 0;
        index = 0;
    }

    public void Begin(byte command, uint offset = 0)
    {
        instruction = sleeping && command != 0xab ? (byte)0 : command;
        address = (int)(offset % Capacity);
        index = 0;
        switch (instruction)
        {
            case 0x06: enabled = true; break;
            case 0x04: enabled = false; break;
            case 0x66: resetArmed = true; break;
            case 0x99 when resetArmed: Reset(); break;
            case 0xb9: sleeping = true; break;
            case 0xab: sleeping = false; break;
            case 0x20: Erase(4096); break;
            case 0x52: Erase(32768); break;
            case 0xd8: Erase(65536); break;
            case 0x60:
            case 0xc7: Erase(Capacity); break;
        }
        if (command != 0x66) resetArmed = false;
    }

    public byte Read()
    {
        int position = index++;
        return instruction switch
        {
            0x9f => (position % 3) switch { 0 => (byte)0xef, 1 => (byte)0x40, _ => (byte)0x17 },
            0x90 => (address + position) % 2 == 0 ? (byte)0xef : (byte)0x16,
            0xab => 0x16,
            0x05 => enabled ? (byte)2 : (byte)0,
            0x35 => status2,
            0x15 => status3,
            0x03 or 0x0b or 0xeb or 0x6b => bytes[(address + position) & (Capacity - 1)],
            _ => 0xff
        };
    }

    public void Write(byte value)
    {
        if (!enabled) return;
        if (instruction is 0x02 or 0x32)
        {
            int target = (address & ~255) | ((address + index) & 255);
            bytes[target] &= value;
            dirty = true;
        }
        else if (instruction == 0x31 || (instruction == 0x01 && index == 1)) status2 = value;
        else if (instruction == 0x11) status3 = value;
        index++;
    }

    public void End()
    {
        if (instruction is 0x02 or 0x32 or 0x01 or 0x31 or 0x11 && index != 0) enabled = false;
        instruction = 0;
    }

    private void Erase(int length)
    {
        if (!enabled) return;
        bytes.AsSpan(address & -length, length).Fill(0xff);
        dirty = true;
        enabled = false;
    }
}
