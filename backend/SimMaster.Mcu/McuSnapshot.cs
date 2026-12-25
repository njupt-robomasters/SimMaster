using SimMaster.Physics;

namespace SimMaster.Mcu;

public sealed record MotorDiagnostic(MotorBinding Binding, MotorSample Actual, bool Online, bool Powered,
    double TargetTorqueNm, double TargetCurrentA, double CommandHz, double FeedbackHz)
{
    public uint? CommandId { get; init; } = Binding.CommandId;
    public uint? FeedbackId { get; init; } = Binding.FeedbackId;
}

public sealed record McuSnapshot(long TimeUs, IReadOnlyList<BoardStatus> Boards, IReadOnlyList<MotorDiagnostic> Motors,
    IReadOnlyList<RefereeDiagnostic> Messages, IReadOnlyList<RefereeGraphic> Graphics, EnergySnapshot Energy,
    float SpeedMps, float RateHz, long Shots, double VirtualBufferJ)
{
    public string? ProfileId { get; init; }
    public float? LastShotSpeedMps { get; init; }
    public BatterySnapshot Battery { get; init; }
    public CapacitorSnapshot Capacitor { get; init; }
    public Vt13State RadioFrame { get; init; }
}

public readonly record struct CapacitorSnapshot(bool Connected, bool ConverterEnabled, double BusVoltageV,
    double BusCurrentA, double OutputCurrentA, double TerminalV, double OpenCircuitV, double CurrentA,
    double EnergyJ, double CapacityJ, double VirtualBufferJ, double TargetPowerW)
{
    public double InputPowerW => BusVoltageV * BusCurrentA;
}
