namespace SimMaster.Mcu;

public sealed class SuperCapacitor : ISuperCapEndpoint
{
    private readonly CapacitorSpec spec;
    private readonly double timeoutSeconds;
    internal long FeedbackPeriodUs => spec.Protocol.FeedbackPeriodMs * 1000L;
    private double chargeC;
    private double supply, inputCurrent, outputCurrent, current, commandW;
    private bool connected;
    private bool Converting => connected && enabled && commandAge <= timeoutSeconds;
    private double commandAge = double.PositiveInfinity;
    private bool enabled;
    public double Voltage => chargeC / spec.CapacitanceF + current * spec.ResistanceOhm;
    public double EnergyJ => .5 * chargeC * chargeC / spec.CapacitanceF;
    public double CapacityJ => .5 * spec.CapacitanceF * spec.FullVoltageV * spec.FullVoltageV;
    public double CurrentA => current;
    public double VirtualBufferJ { get; private set; } = 60;

    public SuperCapacitor(CapacitorSpec spec)
    {
        if (spec.CapacitanceF <= 0 || spec.Efficiency is <= 0 or > 1 || spec.ResistanceOhm < 0 ||
            spec.MaxCurrentA <= 0 || spec.FullVoltageV <= 0) throw new InvalidDataException("Invalid supercapacitor.");
        CapacitorProtocol.Validate(spec);
        this.spec = spec;
        timeoutSeconds = spec.Protocol.TimeoutMs / 1000d;
        chargeC = spec.CapacitanceF * spec.FullVoltageV;
    }

    public bool Receive(in CanFrame command)
    {
        var protocol = spec.Protocol;
        if (command.Extended != protocol.Extended || command.Id != spec.CommandId ||
            command.Data.Length != protocol.CommandLength) return false;
        enabled = (command.Data[protocol.EnableByte] & protocol.EnableMask) != 0;
        commandW = protocol.Power(command.Data);
        commandAge = 0;
        return true;
    }

    internal void MaintainFullCharge()
    {
        chargeC = spec.CapacitanceF * spec.FullVoltageV;
        current = 0;
        VirtualBufferJ = 60;
    }

    public void Bypass(double bufferJ)
    {
        connected = enabled = false;
        supply = inputCurrent = outputCurrent = current = commandW = 0;
        commandAge = double.PositiveInfinity;
        VirtualBufferJ = bufferJ;
    }

    // Preview the DC/DC exchange without integrating charge, heartbeat or buffer time.
    internal (double BatteryW, double CurrentA) Evaluate(double chassisW, double dt)
    {
        if (!enabled || commandAge + dt > timeoutSeconds || dt <= 0) return (chassisW, 0);
        double target = Math.Max(0, commandW) - chassisW;
        double terminalPower = target >= 0 ? target * spec.Efficiency : target / spec.Efficiency;
        double v = chargeC / spec.CapacitanceF;
        double root = Math.Sqrt(Math.Max(0, v * v + 4 * spec.ResistanceOhm * terminalPower));
        double amps = Math.Clamp(2 * terminalPower / Math.Max(.001, v + root), -spec.MaxCurrentA, spec.MaxCurrentA);
        double minCurrent = spec.ResistanceOhm > 0 ? -v / (2 * spec.ResistanceOhm) : -spec.MaxCurrentA;
        amps = Math.Clamp(amps, Math.Max(minCurrent, -chargeC / dt), (spec.FullVoltageV * spec.CapacitanceF - chargeC) / dt);
        double power = amps * (v + amps * spec.ResistanceOhm);
        double inputW = chassisW + (power >= 0 ? power / spec.Efficiency : power * spec.Efficiency);
        return (Math.Max(0, inputW), amps);
    }

    public double Step(double chassisW, double supplyV, double limitW, double dt)
    {
        supply = supplyV;
        connected = supply > 0;
        var exchange = connected ? Evaluate(chassisW, dt) : (BatteryW: chassisW, CurrentA: 0d);
        commandAge += dt;
        outputCurrent = connected ? chassisW / supply : 0;
        inputCurrent = connected ? exchange.BatteryW / supply : 0;
        current = exchange.CurrentA;
        if (!Converting || dt <= 0) return chassisW;
        double v = chargeC / spec.CapacitanceF;
        chargeC += current * dt;
        double boost = spec.MaxCurrentA * v * Math.Clamp((v - 10) / 2, 0, 1);
        VirtualBufferJ = Math.Clamp(VirtualBufferJ + (Math.Min(commandW, limitW) + boost - chassisW) * dt, 0, 60);
        return exchange.BatteryW;
    }

    public CapacitorSnapshot Snapshot() => new(connected, Converting, supply, inputCurrent, outputCurrent,
        Voltage, chargeC / spec.CapacitanceF, current, EnergyJ, CapacityJ, VirtualBufferJ, Converting ? commandW : 0);

    public CanFrame Feedback(long timeUs) =>
        new(spec.FeedbackId, spec.Protocol.Encode(Snapshot()), spec.Protocol.Extended, timeUs);
}
