using SimMaster.Core;
using System;
using System.IO;
using Antmicro.Renode.Core;
using Antmicro.Renode.Peripherals.Bus;
using Antmicro.Renode.Peripherals.Memory;
using Antmicro.Renode.Peripherals.Miscellaneous;
using SimMaster.Mcu;

namespace Antmicro.Renode.Peripherals.MTD;

public interface ITrackedFlash
{
    bool Changed { get; set; }
}

// The native controllers perform unlock, erase and PG handling. Never infer a
// parameter partition from code length, BSS, private symbol names or CPU reads.
[AllowedTranslations(AllowedTranslation.ByteToDoubleWord | AllowedTranslation.WordToDoubleWord)]
public sealed class PersistentF407Flash : STM32F4_FlashController, ITrackedFlash
{
    public PersistentF407Flash(IMachine machine, MappedMemory flash) : base(machine, flash) { }
    public bool Changed { get; set; }
    public override void WriteDoubleWord(long offset, uint value)
    {
        if (offset == 0x10 && (ReadDoubleWord(offset) & (1u << 31)) == 0 && (value & 0x10001) != 0)
            Changed = true;
        base.WriteDoubleWord(offset, value);
    }
}

[AllowedTranslations(AllowedTranslation.ByteToDoubleWord | AllowedTranslation.WordToDoubleWord)]
public sealed class PersistentH723Flash : STM32H7_FlashController, ITrackedFlash
{
    // The H723 has one bank. An unregistered second bank keeps the stock H7
    // dual-bank controller from treating writes as a second programming stream.
    public PersistentH723Flash(IMachine machine, MappedMemory flash)
        : base(machine, flash, new MappedMemory(machine, FlashImage.Size)) { }
    public bool Changed { get; set; }
    public override void WriteDoubleWord(long offset, uint value)
    {
        if (offset == 0x0c && (ReadDoubleWord(offset) & 1) == 0 && (value & 0x82) != 0)
            Changed = true;
        base.WriteDoubleWord(offset, value);
    }
}

internal sealed class BoardFlash
{
    private readonly MappedMemory flash;
    private readonly BoardProfile profile;
    private readonly ITrackedFlash controller;
    private readonly W25Q64Controller external;
    private readonly string factoryPath, overridePath;
    internal bool HasUserFirmware { get; private set; }
    private readonly string nvPath;
    private readonly string externalPath;
    private FlashImage image;
    public uint VectorAddress => image.VectorAddress;

    public BoardFlash(IMachine machine, BoardProfile profile, string directory, string firmware)
    {
        factoryPath = firmware;
        overridePath = Path.Combine(directory, "firmware.elf");
        HasUserFirmware = File.Exists(overridePath);
        nvPath = Path.Combine(directory, "flash_nv.bin");
        externalPath = Path.Combine(directory, "w25q64.bin");
        flash = (MappedMemory)machine["sysbus.flash"];
        this.profile = profile;
        controller = (ITrackedFlash)machine[profile.FlashController];
        if (profile.ExternalFlash.Length > 0)
        {
            external = (W25Q64Controller)machine[profile.ExternalFlash];
            external.Chip.Restore(externalPath);
        }
        image = Load(File.ReadAllBytes(HasUserFirmware ? overridePath : factoryPath));
        Write(image.Bytes);
    }

    private FlashImage Load(byte[] elf)
    {
        var next = new FlashImage(profile);
        next.Restore(nvPath);
        next.OverlayElf(elf);
        return next;
    }

    private byte[] Read() => flash.ReadBytes(0, FlashImage.Size);
    private void Write(byte[] data) => flash.WriteBytes(0, data, data.Length);

    public void Program(byte[] elf, Action<uint> reset, Func<bool> connected)
    {
        Flush();
        var next = Load(elf);
        next.Program(overridePath, elf, image.VectorAddress,
            Read, Write, reset, connected);
        image = next;
        HasUserFirmware = true;
    }

    public void Reload(BoardAction action, Action<uint> reset)
    {
        Flush();
        bool clear = action == BoardAction.Clear;
        var elf = File.ReadAllBytes(clear && HasUserFirmware ? overridePath : factoryPath);
        var next = new FlashImage(profile);
        if (!clear) next.Restore(nvPath);
        next.OverlayElf(elf);
        next.Install(image.VectorAddress, Read, Write, reset, apply =>
        {
            apply();
            if (clear)
            {
                FlashImage.ClearStorage(nvPath, externalPath);
                external?.Chip.Clear();
            }
            else
            {
                File.Delete(overridePath);
                HasUserFirmware = false;
            }
        });
        image = next;
    }

    public void Flush()
    {
        if (controller.Changed)
        {
            image.Capture(Read(), nvPath);
            controller.Changed = false;
        }
        external?.Chip.Save(externalPath);
    }
}
