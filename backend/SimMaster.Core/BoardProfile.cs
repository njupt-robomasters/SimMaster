using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;

namespace SimMaster.Core;

public sealed record BoardMemory(string Name, uint Base, uint Size, bool Ram = false, bool ReadOnly = false)
{
    public long End => (long)Base + Size;
}
public sealed record BoardPeripheral(string Name, string Kind, uint Base, uint Size, int[] Irq, string Sensor = "",
    bool Enabled = true, uint Width = 0, uint Frequency = 0);

// Core, the portable Renode plugin and OpenOCD embed exactly the same board files.
// The QEMU host merges per-device settings into a private copy of the same manifest.
// StorageId is part of the on-disk SMF1 format. Never reassign an existing value.
public sealed record BoardProfile(
    string Platform, string Model, string Chip, string Core, string DebugTarget, int DefaultMips,
    string CpuType, uint Frequency, byte StorageId, int[] SectorSizesKiB, uint CpuId, uint RomComponent,
    uint DebugId, uint FlashSizeAddress, uint UidAddress, uint[] Uid, int CdcCount,
    BoardMemory[] Memory, BoardPeripheral[] Peripherals)
{
    public const uint WireVersion = 7;
    public const string RenodeTranslatorPrefix = "simmaster-tlib-";

    public string[] HighFreqTimerWhitelist { get; init; } = [];
    public string[] SerialPorts { get; } = Peripherals.Where(p => p.Enabled && p.Kind == "uart")
        .Select(p => p.Name.ToUpperInvariant()).ToArray();
    public string[] CanPorts { get; } = Peripherals.Where(p => p.Enabled && p.Kind is ("can" or "fdcan"))
        .Select(p => p.Name.ToUpperInvariant()).ToArray();
    public uint DebugIdAddress => Memory.Single(m => m.Name == "dbgmcu").Base;
    public BoardMemory Flash => Memory.Single(m => m.Name == "flash");
    public string FlashController => "sysbus." + Peripherals.Single(p => p.Kind == "flash").Name;
    public string ExternalFlash => Peripherals.SingleOrDefault(p => p.Kind == "octospi") is { } chip
        ? "sysbus." + chip.Name : "";
    public string UsbPath => "sysbus." + Peripherals.Single(p => p.Kind == "otg").Name;
    public string SensorPath
    {
        get
        {
            var spi = Peripherals.Single(p => !string.IsNullOrEmpty(p.Sensor));
            return $"sysbus.{spi.Name}.{spi.Sensor}";
        }
    }

    private const string Prefix = "SimMaster.Boards.";
    private static readonly Dictionary<string, BoardProfile> Supported = Load();

    private static Dictionary<string, BoardProfile> Load()
    {
        var entries = new Dictionary<string, BoardProfile>(StringComparer.OrdinalIgnoreCase);
        var storageIds = new HashSet<byte>();
        var options = new JsonSerializerOptions(JsonSerializerDefaults.Web);
        foreach (var path in typeof(BoardProfile).Assembly.GetManifestResourceNames())
        {
            if (!path.StartsWith(Prefix, StringComparison.Ordinal) || !path.EndsWith(".board.json", StringComparison.Ordinal)) continue;
            using var stream = OpenResource(path);
            var p = JsonSerializer.Deserialize<BoardProfile>(stream, options)
                ?? throw new InvalidDataException($"Missing board profile in {path}.");
            if (path != Prefix + p.Platform + ".board.json" || p.DefaultMips <= 0 || p.Frequency == 0 ||
                p.Uid is not { Length: 3 } || !storageIds.Add(p.StorageId) ||
                p.Memory.Any(m => m.Size == 0 || m.End > 1L << 32 || m.ReadOnly && m.Ram) ||
                p.SectorSizesKiB.Any(n => n <= 0) || p.SectorSizesKiB.Sum() * 1024L != p.Flash.Size ||
                p.Peripherals.Select(d => d.Name).Distinct(StringComparer.OrdinalIgnoreCase).Count() != p.Peripherals.Length ||
                p.Peripherals.Any(d => d.Size == 0 || d.Irq.Any(i => i < 0) || d.Kind == "timer" &&
                    (d.Width is not (16 or 32) || d.Frequency == 0 || d.Irq.Length != 1)))
                throw new InvalidDataException($"Invalid board profile in {path}.");
            entries.Add(p.Platform, p);
            entries.Add(p.Model, p);
        }
        if (entries.Count == 0) throw new InvalidDataException("No embedded board profiles.");
        return entries;
    }

    private static Stream OpenResource(string path) => typeof(BoardProfile).Assembly.GetManifestResourceStream(path)
        ?? throw new InvalidDataException($"Missing embedded board profile '{path}'.");

    public Stream OpenManifest() => OpenResource(Prefix + Platform + ".board.json");

    public static BoardProfile Resolve(string identifier) => Supported.TryGetValue(identifier, out var profile)
        ? profile : throw new InvalidDataException($"Unknown board profile '{identifier}'. Check the platform in ecu.json.");
}
