using System.Collections.ObjectModel;
using System.Text.Json;
using System.Text.Json.Serialization;

namespace SimMaster.Engine.Protocol;

// Graphics contain only integers and text. Generate their normal camel-case
// writer without touching the floating-point policy used by motion samples.
[JsonSourceGenerationOptions(GenerationMode = JsonSourceGenerationMode.Serialization,
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase, DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(SightGraphicPrimitiveDto[]))]
internal sealed partial class PoseGraphicsJson : JsonSerializerContext;

/// <summary>
/// The publisher owns the array and never mutates it. Cache only a repeated
/// drawing, so a firmware that changes every graphic every frame does not
/// allocate an extra UTF-8 copy. Preserve the ordinary list on the wire.
/// </summary>
internal sealed class PoseGraphics(SightGraphicPrimitiveDto[] items)
    : ReadOnlyCollection<SightGraphicPrimitiveDto>(items)
{
    private bool _sent;
    private byte[]? _encoded;

    internal void WriteTo(Utf8JsonWriter writer)
    {
        var graphics = (SightGraphicPrimitiveDto[])Items;
        var type = PoseGraphicsJson.Default.SightGraphicPrimitiveDtoArray;
        if (!_sent)
        {
            JsonSerializer.Serialize(writer, graphics, type);
            _sent = true;
            return;
        }
        _encoded ??= JsonSerializer.SerializeToUtf8Bytes(graphics, type);
        // These bytes come exclusively from the serializer above.
        writer.WriteRawValue(_encoded, skipInputValidation: true);
    }
}

internal sealed class PoseGraphicsConverter : JsonConverter<IReadOnlyList<SightGraphicPrimitiveDto>>
{
    public override IReadOnlyList<SightGraphicPrimitiveDto>? Read(
        ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options) =>
        JsonSerializer.Deserialize<SightGraphicPrimitiveDto[]>(ref reader, options);

    public override void Write(Utf8JsonWriter writer, IReadOnlyList<SightGraphicPrimitiveDto> value,
        JsonSerializerOptions options)
    {
        if (value.Count == 0)
        {
            writer.WriteStartArray();
            writer.WriteEndArray();
        }
        else if (value is PoseGraphics graphics && ReferenceEquals(options, EngineJson.Options))
            graphics.WriteTo(writer);
        else
            JsonSerializer.Serialize(writer, value, options);
    }
}
