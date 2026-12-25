using System;
using System.IO;

namespace SimMaster.Core;

// The same silicon description is linked into the host, Renode plugin and SWD tool.
// StorageId is part of the on-disk SMF1 format. Never reassign an existing value.
public sealed record BoardProfile(
    string Platform, string Model, string Chip, string Core, string DebugTarget, int DefaultMips,
    string[] SerialPorts, string[] CanPorts, string SensorPath, string FlashController, string ExternalFlash,
    byte StorageId, int[] SectorSizesKiB, uint CpuId, uint RomComponent, uint DebugIdAddress, uint DebugId,
    uint FlashSizeAddress, uint UidAddress, uint[] Uid, string UsbPath, int CdcCount)
{
    public const uint WireVersion = 7;

    public static BoardProfile F407 { get; } = new(
        "f407", "C_BOARD", "STM32F407IGH6", "M4", "stm32f4x", 168,
        ["USART1", "USART3", "USART6"], ["CAN1", "CAN2"], "sysbus.spi1.bmi088", "sysbus.flash_controller", "",
        0, [16, 16, 16, 16, 64, 128, 128, 128, 128, 128, 128, 128],
        0x410fc241, 0xc4, 0xe0042000, 0x10076413, 0x1fff7a22, 0x1fff7a10, [0x30303031, 0x43424f41, 0x53494d34],
        "sysbus.otg_fs", 1);

    // Translated instruction budget is independent of peripheral and DWT clock rates.
    public static BoardProfile H723 { get; } = new(
        "h723", "MC02", "STM32H723VGT6", "M7", "stm32h7x", 45,
        ["USART1", "UART5", "UART7", "USART10"], ["FDCAN1", "FDCAN2", "FDCAN3"], "sysbus.spi2.bmi088",
        "sysbus.flashController", "sysbus.octospi1", 1, [128, 128, 128, 128, 128, 128, 128, 128],
        0x411fc272, 0xc7, 0x5c001000, 0x10016483, 0x1ff1e880, 0x1ff1e800, [0x30303032, 0x4d433032, 0x53494d37],
        "sysbus.otg_hs", 2);

    private static readonly BoardProfile[] Supported = [F407, H723];

    public static BoardProfile Resolve(string identifier)
    {
        foreach (var profile in Supported)
            if (string.Equals(identifier, profile.Platform, StringComparison.OrdinalIgnoreCase) ||
                string.Equals(identifier, profile.Model, StringComparison.OrdinalIgnoreCase)) return profile;
        throw new InvalidDataException($"Unknown board profile '{identifier}'. Specify a supported Renode platform in ecu.json.");
    }
}
