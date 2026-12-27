using SimMaster.Core;
using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using System.IO;

namespace SimMaster.Mcu;

// A selector byte packs an operation and a five-bit board index.
public enum BoardAction : byte { Restart = 0x80, Restore = 0xa0, Clear = 0xc0 }

// Both the CPU plugin and the host use this reader. ELF segments are loaded at their
// physical flash addresses. A RAM .data VMA and a gap between LOADs are not erase ranges.
internal sealed class FlashImage
{
    internal uint Base { get; }
    private long End => (long)Base + Bytes.Length;
    private const uint Magic = 0x31464D53; // SMF1
    private readonly byte storageId;
    private readonly int[] boundaries;
    private readonly SortedDictionary<int, byte[]> saved = new();
    private readonly HashSet<int> code = new();
    public byte[] Bytes { get; }
    public uint VectorAddress { get; private set; }
    public List<(int Start, int Length)> Segments { get; } = [];

    public FlashImage(BoardProfile profile)
    {
        var flash = profile.Flash;
        Base = flash.Base;
        Bytes = new byte[checked((int)flash.Size)];
        storageId = profile.StorageId;
        var sizes = profile.SectorSizesKiB;
        boundaries = new int[sizes.Length + 1];
        for (int i = 0; i < sizes.Length; i++)
            boundaries[i + 1] = checked(boundaries[i] + sizes[i] * 1024);
        if (boundaries[^1] != Bytes.Length) throw new InvalidDataException("Unexpected flash layout size.");
        Array.Fill(Bytes, (byte)0xff);
    }

    public void Restore(string path)
    {
        if (!File.Exists(path)) return;
        using var reader = new BinaryReader(File.OpenRead(path));
        if (reader.ReadUInt32() != Magic || reader.ReadByte() != storageId)
            throw new InvalidDataException("Flash data belongs to another MCU or format.");
        int count = reader.ReadByte();
        for (int i = 0; i < count; i++)
        {
            int index = reader.ReadByte();
            if (index >= boundaries.Length - 1 || saved.ContainsKey(index))
                throw new InvalidDataException("Invalid nonvolatile flash sector index.");
            var data = new byte[boundaries[index + 1] - boundaries[index]];
            reader.BaseStream.ReadExactly(data);
            saved.Add(index, data);
            data.CopyTo(Bytes, boundaries[index]);
        }
        if (reader.BaseStream.Position != reader.BaseStream.Length)
            throw new InvalidDataException("Unexpected trailing flash data.");
    }

    public void OverlayElf(ReadOnlySpan<byte> file)
    {
        if (file.Length < 52 || !file[..6].SequenceEqual(new byte[] { 0x7f, 69, 76, 70, 1, 1 }) ||
            BinaryPrimitives.ReadUInt16LittleEndian(file[18..]) != 40)
            throw new InvalidDataException("Firmware must be a little-endian ARM ELF32 file.");
        uint table = BinaryPrimitives.ReadUInt32LittleEndian(file[28..]);
        int width = BinaryPrimitives.ReadUInt16LittleEndian(file[42..]);
        int count = BinaryPrimitives.ReadUInt16LittleEndian(file[44..]);
        if (width < 32 || table + (long)width * count > file.Length)
            throw new InvalidDataException("Invalid ELF program header table.");
        code.Clear();
        Segments.Clear();
        uint lowest = uint.MaxValue;
        for (int i = 0; i < count; i++)
        {
            var header = file.Slice((int)table + i * width, width);
            if (BinaryPrimitives.ReadUInt32LittleEndian(header) != 1) continue;
            uint offset = BinaryPrimitives.ReadUInt32LittleEndian(header[4..]);
            uint address = BinaryPrimitives.ReadUInt32LittleEndian(header[12..]);
            uint length = BinaryPrimitives.ReadUInt32LittleEndian(header[16..]);
            if (length == 0) continue;
            if ((ulong)offset + length > (ulong)file.Length)
                throw new InvalidDataException("Truncated ELF segment.");
            if (address < Base || address >= End) continue;
            if (length > End - address)
                throw new InvalidDataException("Firmware exceeds board flash size.");
            int start = (int)(address - Base);
            Segments.Add((start, (int)length));
            for (int sector = 0; sector < boundaries.Length - 1; sector++)
            {
                if (start >= boundaries[sector + 1] || start + length <= boundaries[sector]) continue;
                if (code.Add(sector)) Bytes.AsSpan(boundaries[sector], boundaries[sector + 1] - boundaries[sector]).Fill(0xff);
            }
            file.Slice((int)offset, (int)length).CopyTo(Bytes.AsSpan(start));
            lowest = Math.Min(lowest, address);
        }
        if (lowest > End - 8)
            throw new InvalidDataException("ELF contains no loadable flash vector table.");
        VectorAddress = lowest;
    }

    // Called only after an enabled programming operation or an erase command.
    public void Capture(ReadOnlySpan<byte> current, string path)
    {
        bool changed = false;
        for (int i = 0; i < boundaries.Length - 1; i++)
        {
            if (code.Contains(i)) continue;
            int length = boundaries[i + 1] - boundaries[i];
            var sector = current.Slice(boundaries[i], length);
            if (sector.SequenceEqual(Bytes.AsSpan(boundaries[i], length))) continue;
            saved[i] = sector.ToArray();
            changed = true;
        }
        if (!changed) return;
        using var stream = new MemoryStream();
        using var writer = new BinaryWriter(stream);
        writer.Write(Magic);
        writer.Write(storageId);
        writer.Write((byte)saved.Count);
        foreach (var pair in saved)
        {
            writer.Write((byte)pair.Key);
            writer.Write(pair.Value);
        }
        ReplaceFile(path, stream.ToArray());
        current.CopyTo(Bytes);
    }

    internal static void ReplaceFile(string path, ReadOnlySpan<byte> data) => ReplaceFile(path, data, static () => { });

    private static void ReplaceFile(string path, ReadOnlySpan<byte> data, Action beforePublish)
    {
        string temporary = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var file = new FileStream(temporary, FileMode.CreateNew, FileAccess.Write, FileShare.None))
            {
                file.Write(data);
                file.Flush(flushToDisk: true);
            }
            beforePublish();
            File.Move(temporary, path, true);
        }
        catch
        {
            File.Delete(temporary);
            throw;
        }
    }

    // Roll back the internal sectors if the second store is locked.
    internal static void ClearStorage(string nvPath, string externalPath)
    {
        var saved = File.Exists(nvPath) ? File.ReadAllBytes(nvPath) : null;
        File.Delete(nvPath);
        try { File.Delete(externalPath); }
        catch
        {
            if (saved != null) ReplaceFile(nvPath, saved);
            throw;
        }
    }

    public void Program(string path, byte[] elf, uint previousVector, Func<byte[]> read,
        Action<byte[]> write, Action<uint> reset, Func<bool> connected) =>
        Install(previousVector, read, write, reset, apply => ReplaceFile(path, elf, () =>
        {
            apply();
            if (!connected()) throw new IOException("SWD target disconnected before commit.");
        }));

    // The target is halted. Publish the new persistence state only after readback and reset.
    internal void Install(uint previousVector, Func<byte[]> read, Action<byte[]> write,
        Action<uint> reset, Action<Action> commit)
    {
        byte[] previous = read();
        bool changed = false;
        bool restarted = false;
        try
        {
            commit(() =>
            {
                changed = true;
                write(Bytes);
                if (!read().AsSpan().SequenceEqual(Bytes)) throw new IOException("Flash readback mismatch.");
                restarted = true;
                reset(VectorAddress);
            });
        }
        catch (Exception failure) when (changed)
        {
            try
            {
                write(previous);
                if (!read().AsSpan().SequenceEqual(previous)) throw new IOException("Flash rollback mismatch.");
                if (restarted) reset(previousVector);
            }
            catch (Exception recovery)
            {
                throw new AggregateException("Failed to restore the previous board image.", failure, recovery);
            }
            throw;
        }
    }
}
