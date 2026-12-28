using System.Buffers.Binary;

namespace SimMaster.Mcu;

/// <summary>Signed 16-bit CAN fields with per-signal conversion between SI units and wire counts.</summary>
public sealed record CapacitorField(string Signal, int Offset, double CountsPerUnit)
{
    internal double Read(in CapacitorSnapshot state) => Signal switch
    {
        "busVoltage" => state.BusVoltageV,
        "inputCurrent" => state.BusCurrentA,
        "outputCurrent" => state.OutputCurrentA,
        "terminalVoltage" => state.TerminalV,
        "openCircuitVoltage" => state.OpenCircuitV,
        "current" => state.CurrentA,
        "energy" => state.EnergyJ,
        "buffer" => state.VirtualBufferJ,
        "targetPower" => state.TargetPowerW,
        _ => throw new InvalidDataException($"Unknown capacitor feedback signal '{Signal}'.")
    };
}

public sealed record CapacitorProtocol(string ByteOrder, int EnableByte, byte EnableMask, int PowerByte,
    double WattsPerCount, int TimeoutMs, int FeedbackPeriodMs, CapacitorField[] Feedback,
    bool Extended = false, int CommandLength = 8, int FeedbackLength = 8)
{
    internal static void Validate(CapacitorSpec spec)
    {
        var p = spec.Protocol ?? throw new InvalidDataException("Missing supercapacitor protocol.");
        uint maxId = p.Extended ? 0x1fffffffu : 0x7ffu;
        if (spec.CommandId > maxId || spec.FeedbackId > maxId || p.ByteOrder is not ("big" or "little") ||
            p.CommandLength is < 3 or > 8 || p.EnableByte < 0 || p.EnableByte >= p.CommandLength || p.EnableMask == 0 ||
            p.PowerByte < 0 || p.PowerByte >= p.CommandLength - 1 || p.EnableByte - p.PowerByte is 0 or 1 ||
            p.WattsPerCount <= 0 || p.TimeoutMs <= 0 || p.FeedbackPeriodMs <= 0 ||
            p.FeedbackLength is < 2 or > 8 || p.Feedback is not { Length: > 0 and <= 4 })
            throw new InvalidDataException("Invalid supercapacitor CAN frame layout or timing.");

        int mask = 0;
        foreach (var field in p.Feedback)
        {
            if (field is null || field.Offset < 0 || field.Offset >= p.FeedbackLength - 1 ||
                (mask & (3 << field.Offset)) != 0 || field.CountsPerUnit == 0)
                throw new InvalidDataException($"Overlapping or invalid capacitor signal '{field?.Signal}'.");
            mask |= 3 << field.Offset;
            field.Read(default);
        }
    }

    internal double Power(ReadOnlySpan<byte> bytes) => WattsPerCount * (ByteOrder == "big"
        ? BinaryPrimitives.ReadInt16BigEndian(bytes[PowerByte..])
        : BinaryPrimitives.ReadInt16LittleEndian(bytes[PowerByte..]));

    internal CanFrame Encode(in CapacitorSnapshot state, uint id, long timeUs)
    {
        Span<byte> data = stackalloc byte[FeedbackLength];
        data.Clear();
        foreach (var field in Feedback)
        {
            var value = CanMotor.Signed(field.Read(state) * field.CountsPerUnit);
            var bytes = data[field.Offset..];
            if (ByteOrder == "big") BinaryPrimitives.WriteInt16BigEndian(bytes, value);
            else BinaryPrimitives.WriteInt16LittleEndian(bytes, value);
        }
        return new(id, data, Extended, timeUs);
    }
}
