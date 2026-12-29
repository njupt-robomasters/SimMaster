using System.Text;
using System.Text.Json;

namespace SimMaster.Engine.Tests;

internal static class GlbFixture
{
    private const uint Magic = 0x46546C67;
    private const uint JsonChunk = 0x4E4F534A;

    internal static void WriteMinimal(string path, string json)
    {
        var bytes = Encoding.UTF8.GetBytes(json);
        int length = (bytes.Length + 3) & ~3;
        using var writer = new BinaryWriter(File.Create(path));
        writer.Write(Magic);
        writer.Write(2);
        writer.Write(20 + length);
        writer.Write(length);
        writer.Write(JsonChunk);
        writer.Write(bytes);
        for (int i = bytes.Length; i < length; i++) writer.Write((byte)' ');
    }

    internal static bool HasWebCompression(string? path)
    {
        if (!File.Exists(path)) return false;
        using var reader = new BinaryReader(File.OpenRead(path));
        if (reader.ReadUInt32() != Magic || reader.ReadInt32() != 2 ||
            reader.ReadInt32() != reader.BaseStream.Length) return false;
        int length = reader.ReadInt32();
        if (length is <= 0 or > 4 * 1024 * 1024 || reader.ReadUInt32() != JsonChunk) return false;
        using var doc = JsonDocument.Parse(reader.ReadBytes(length));
        return doc.RootElement.TryGetProperty("extensionsRequired", out var extensions) &&
            extensions.EnumerateArray().Any(ext => ext.GetString() is "EXT_meshopt_compression" or "EXT_texture_webp");
    }
}
