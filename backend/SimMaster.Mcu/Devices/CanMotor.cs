using static System.Buffers.Binary.BinaryPrimitives;

namespace SimMaster.Mcu;

// Shaft state is in output-side SI. Only the CAN boundary uses encoder direction,
// zero, reduction (pole pairs for VESC), rpm and each controller's wire ranges.
public sealed class CanMotor : IMotorEndpoint
{
    private readonly MotorSpec model;
    private readonly int direction;
    private readonly VoltageControl? voltageControl;
    private readonly double encoderRatio;
    private readonly double torqueConstant;
    private bool enabled;
    private double? speedTarget;
    private double requested;
    private double targetPosition, targetSpeed, kp, kd;
    private byte rmdCommand = 0xa1;
    private double age = double.PositiveInfinity;
    private long windowStartUs;
    private int commands, feedbacks;
    private uint? commandId, feedbackId;
    public MotorBinding Binding { get; }
    public MotorSample Actual { get; private set; }
    public bool Online => age <= .1;
    public bool Powered { get; private set; } = true;
    public double TargetTorqueNm { get; private set; }
    public double TargetCurrentA => TargetTorqueNm / model.MaxTorqueNm * model.MaxCurrentA;
    public double InputPowerW { get; private set; }
    public double CommandHz { get; private set; }
    public double FeedbackHz { get; private set; }
    public long NextFeedbackUs { get; private set; }
    public long CommandsReceived { get; private set; }
    private double EncoderAngle => Binding.ZeroOffsetRad + Actual.AngleRad * encoderRatio;
    private double EncoderSpeed => Actual.SpeedRadS * encoderRatio;

    public CanMotor(MotorBinding binding, MotorSpec spec)
    {
        Binding = binding;
        model = spec with { MaxTorqueNm = binding.MaxTorqueNm ?? spec.MaxTorqueNm,
            MaxCurrentA = binding.MaxCurrentA ?? spec.MaxCurrentA };
        if (model.MaxTorqueNm <= 0 || model.MaxCurrentA <= 0 || model.Inertia <= 0 || model.ResistanceOhm < 0 ||
            model.Protocol is not ("DJI_CURRENT" or "DM_MIT" or "RMD" or "VESC" or "EL05") ||
            model.Protocol == "DJI_CURRENT" && model.RawCurrent <= 0 ||
            model.Protocol is "DM_MIT" or "EL05" && (model.AngleRange <= 0 || model.TorqueRange <= 0 || model.SpeedRange <= 0))
            throw new InvalidDataException($"Invalid motor model {binding.MotorType}.");
        if (model.Voltage is { } voltage)
        {
            if (model.Protocol != "DJI_CURRENT" || voltage.FullScale <= 0 || voltage.BackEmfPerRadS < 0 ||
                voltage.CommandIds is not { Length: > 0 } || voltage.CommandIds.Any(id => id > 0x7ff))
                throw new InvalidDataException($"Invalid voltage command layout for {binding.MotorType}.");
            if (voltage.CommandIds.Contains(binding.CommandId)) voltageControl = voltage;
        }
        direction = binding.InvertDir ? -1 : 1;
        encoderRatio = direction * binding.Reduction;
        torqueConstant = model.MaxTorqueNm / model.MaxCurrentA;
        NextFeedbackUs = binding.FeedbackPhaseUs;
        if (model.Protocol is not ("VESC" or "EL05"))
        {
            commandId = binding.CommandId;
            feedbackId = binding.FeedbackId;
        }
        enabled = model.Protocol is not ("DM_MIT" or "EL05");
    }

    public MotorDiagnostic Snapshot() => new(Binding, Actual, Online, Powered, TargetTorqueNm, TargetCurrentA,
        CommandHz, FeedbackHz) { CommandId = commandId, FeedbackId = feedbackId };

    public bool Receive(in CanFrame command)
    {
        var data = command.Data;
        if (!Powered || command.Extended != (model.Protocol is "VESC" or "EL05")) return false;
        if ((command.Extended ? command.Id & 255 : command.Id) != Binding.CommandId) return false;
        if (data.Length != 8 && !(model.Protocol == "VESC" && data.Length == 4)) return false;
        switch (model.Protocol)
        {
            case "DJI_CURRENT":
                int offset = (int)((Binding.FeedbackId - 0x201) % 4) * 2;
                var raw = ReadInt16BigEndian(data[offset..]);
                double fraction = voltageControl is { } mode
                    ? raw / mode.FullScale - EncoderSpeed * mode.BackEmfPerRadS
                    : raw / (double)model.RawCurrent;
                requested = fraction * model.MaxTorqueNm;
                break;
            case "DM_MIT":
                if (data[..7].IndexOfAnyExcept((byte)255) < 0 && data[7] is 0xfb or 0xfc or 0xfd)
                {
                    enabled = data[7] == 0xfc;
                    requested = kp = kd = 0;
                    break;
                }
                var word = ReadUInt64BigEndian(data);
                targetPosition = Decode((int)(word >> 48), model.AngleRange);
                targetSpeed = Decode((int)(word >> 36 & 4095), model.SpeedRange, 4095);
                kp = (word >> 24 & 4095) * 500d / 4095;
                kd = (word >> 12 & 4095) * 5d / 4095;
                requested = Decode((int)(word & 4095), model.TorqueRange, 4095);
                break;
            case "RMD":
                if (data[0] is not (0x94 or 0xa1)) return false;
                rmdCommand = data[0];
                if (rmdCommand == 0xa1) requested = ReadInt16LittleEndian(data[4..]) * .01 * model.MaxTorqueNm / model.MaxCurrentA;
                break;
            case "VESC":
                int value = ReadInt32BigEndian(data);
                if ((command.Id >> 8) == 3) speedTarget = value * Math.Tau / 60;
                else if ((command.Id >> 8) == 1)
                {
                    speedTarget = null;
                    requested = value * .001 * model.MaxTorqueNm / model.MaxCurrentA;
                }
                else return false;
                break;
            case "EL05":
                var type = command.Id >> 24;
                if (type == 1) requested = Decode((int)(command.Id >> 8 & 65535), model.TorqueRange);
                else if (type is 3 or 4 && (command.Id >> 8 & 255) == Binding.FeedbackId)
                {
                    enabled = type == 3;
                    requested = 0;
                }
                else return false;
                break;
        }
        commandId = command.Id;
        age = 0;
        commands++;
        CommandsReceived++;
        return true;
    }

    public double Step(double angleRad, double speedRadS, double voltage, bool powered, double dt)
    {
        Prepare(angleRad, speedRadS, powered && voltage > 0, dt);
        ApplyVoltage(voltage);
        return Actual.TorqueNm;
    }

    // Sample the command and encoder exactly once, including for multiple bus solver iterations.
    internal void Prepare(double angleRad, double speedRadS, bool powered, double dt)
    {
        Sample(angleRad, speedRadS, powered, dt);
        ResolveCommand();
    }

    // Feedback reports the measured pose and the previous interval's current.
    internal void Sample(double angleRad, double speedRadS, bool powered, double dt)
    {
        age += dt;
        Powered = powered;
        if (!Powered)
        {
            age = double.PositiveInfinity;
            enabled = model.Protocol is not ("DM_MIT" or "EL05");
        }
        Actual = new(angleRad, speedRadS, Powered ? Actual.TorqueNm : 0, Powered ? Actual.CurrentA : 0);
    }

    internal void ResolveCommand()
    {
        if (!enabled || !Online)
        {
            TargetTorqueNm = 0;
            return;
        }
        var effort = speedTarget.HasValue ? .006 * (speedTarget.Value - EncoderSpeed) / Binding.Reduction
            : requested + (kp == 0 ? 0 : kp * (targetPosition - Math.IEEERemainder(EncoderAngle, Math.Tau)))
                + kd * (targetSpeed - EncoderSpeed);
        TargetTorqueNm = direction * Math.Clamp(effort, -model.MaxTorqueNm, model.MaxTorqueNm);
    }

    private MotorSample AtVoltage(double voltage)
    {
        // Output-side SI units: the torque and back-EMF constants are identical.
        // A coasting or externally driven joint can exceed no-load speed and still brake.
        double maximum = model.MaxTorqueNm * Math.Clamp(voltage / Core.AppSettings.DefaultSupplyVoltage, 0, 1);
        double torque = Math.Clamp(TargetTorqueNm, -maximum, maximum);
        if (torque * Actual.SpeedRadS > 0)
        {
            double headroom = Math.Max(0, voltage - Math.Abs(Actual.SpeedRadS) * torqueConstant);
            double available = torqueConstant * headroom / Math.Max(1e-6, model.ResistanceOhm);
            torque = Math.Clamp(torque, -available, available);
        }
        return Actual with { TorqueNm = torque, CurrentA = torque / torqueConstant };
    }

    private double Power(in MotorSample sample) => Powered
        ? Math.Max(0, sample.TorqueNm * sample.SpeedRadS) + sample.CurrentA * sample.CurrentA * model.ResistanceOhm + 1 : 0;

    internal double EstimatePower(double voltage, out bool atTarget)
    {
        var sample = AtVoltage(voltage);
        atTarget = sample.TorqueNm == TargetTorqueNm;
        return Power(sample);
    }

    internal void ApplyVoltage(double voltage)
    {
        Actual = AtVoltage(voltage);
        InputPowerW = Power(Actual);
    }

    public void StepRotor(double voltage, bool powered, double dt)
    {
        Step(Actual.AngleRad, Actual.SpeedRadS, voltage, powered, dt);
        IntegrateRotor(voltage, dt);
    }

    internal void IntegrateRotor(double voltage, double dt)
    {
        double speed = Actual.SpeedRadS + (Actual.TorqueNm - model.Viscosity * Actual.SpeedRadS) * dt / model.Inertia;
        double ceiling = Math.Max(Math.Abs(Actual.SpeedRadS), voltage / torqueConstant);
        speed = Math.Clamp(speed, -ceiling, ceiling);
        Actual = Actual with { AngleRad = Actual.AngleRad + speed * dt, SpeedRadS = speed };
    }

    public void Advance(long endUs, ICollection<BusFrame> frames)
    {
        while (NextFeedbackUs < endUs)
        {
            if (Powered)
            {
                frames.Add(new(Binding.BoardId, Binding.CanBus, Feedback(NextFeedbackUs)));
                feedbacks++;
            }
            NextFeedbackUs += Binding.FeedbackPeriodUs;
        }
        if (endUs - windowStartUs < 250_000) return;
        CommandHz = 1e6 * commands / (endUs - windowStartUs);
        FeedbackHz = 1e6 * feedbacks / (endUs - windowStartUs);
        windowStartUs = endUs;
        commands = feedbacks = 0;
    }

    public CanFrame Feedback(long timeUs)
    {
        Span<byte> span = stackalloc byte[8];
        span.Clear();
        var id = Binding.FeedbackId;
        double positive = EncoderAngle - Math.Floor(EncoderAngle / Math.Tau) * Math.Tau;
        double current = Actual.CurrentA * direction;
        switch (model.Protocol)
        {
            case "DJI_CURRENT":
                WriteUInt16BigEndian(span, (ushort)((int)Math.Floor(positive / Math.Tau * 8192) & 8191));
                WriteInt16BigEndian(span[2..], Signed(EncoderSpeed * 60 / Math.Tau));
                WriteInt16BigEndian(span[4..], Signed(current / model.MaxCurrentA * model.RawCurrent));
                span[6] = 30;
                break;
            case "DM_MIT":
                span[0] = (byte)((enabled ? 16u : 0) | (Binding.CommandId & 15));
                WriteUInt16BigEndian(span[1..], Encode(Math.IEEERemainder(EncoderAngle, Math.Tau), model.AngleRange));
                var v = Encode(EncoderSpeed, model.SpeedRange, 4095);
                var t = Encode(Actual.TorqueNm * direction, model.TorqueRange, 4095);
                span[3] = (byte)(v >> 4);
                span[4] = (byte)((v << 4) | (t >> 8));
                span[5] = (byte)t;
                span[6] = span[7] = 30;
                break;
            case "RMD":
                span[0] = rmdCommand;
                if (rmdCommand == 0x94)
                {
                    int rmdTicks = (int)Math.Floor(positive * 36000 / Math.Tau) % 36000;
                    if (rmdTicks < 0) rmdTicks += 36000;
                    WriteUInt16LittleEndian(span[6..], (ushort)rmdTicks);
                }
                else
                {
                    span[1] = 30;
                    WriteInt16LittleEndian(span[2..], Signed(current * 100));
                    WriteInt16LittleEndian(span[4..], Signed(EncoderSpeed * 360 / Math.Tau));
                }
                break;
            case "VESC":
                id |= 9 << 8;
                WriteInt32BigEndian(span, (int)Math.Round(EncoderSpeed * 60 / Math.Tau));
                WriteInt16BigEndian(span[4..], Signed(current * 10));
                WriteInt16BigEndian(span[6..], Signed(1000 * current / model.MaxCurrentA));
                break;
            case "EL05":
                id |= 2u << 24 | (enabled ? 2u << 22 : 0) | Binding.CommandId << 8;
                WriteUInt16BigEndian(span, Encode(Math.IEEERemainder(EncoderAngle, 4 * Math.Tau), model.AngleRange));
                WriteUInt16BigEndian(span[2..], Encode(EncoderSpeed, model.SpeedRange));
                WriteUInt16BigEndian(span[4..], Encode(Actual.TorqueNm * direction, model.TorqueRange));
                WriteUInt16BigEndian(span[6..], 300);
                break;
        }
        feedbackId = id;
        return new(id, span, model.Protocol is "VESC" or "EL05", timeUs);
    }

    private static double Decode(int value, double range, int levels = 65535) => range * (2d * value / levels - 1);
    private static ushort Encode(double value, double range, int levels = 65535) =>
        (ushort)Math.Round((Math.Clamp(value / range, -1, 1) + 1) * levels / 2);
    internal static short Signed(double value) => (short)Math.Clamp(Math.Round(value), short.MinValue, short.MaxValue);
}
