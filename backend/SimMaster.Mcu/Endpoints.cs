namespace SimMaster.Mcu;

// Classical CAN on the peripheral bus. Timestamp is measured from virtual power-on.
public readonly record struct CanFrame(uint Id, byte[] Data, bool Extended = false, long TimestampUs = 0);
public readonly record struct BusFrame(string BoardId, string Bus, CanFrame Frame);
// A board TX burst starts when the UART data register is written. Host-originated
// packets may omit it and default to the current virtual time.
public readonly record struct SerialPacket(string BoardId, string Peripheral, byte[] Data, long? TimestampNs = null);
public readonly record struct MotorSample(double AngleRad, double SpeedRadS, double TorqueNm, double CurrentA);
public readonly record struct PowerPorts(bool Chassis, bool Gimbal, bool Shooter)
{
    public bool Supplies(string port) => port switch
    {
        "chassis" => Chassis,
        "gimbal" => Gimbal,
        "shooter" => Shooter,
        _ => throw new ArgumentOutOfRangeException(nameof(port))
    };
}

public interface IMotorEndpoint
{
    MotorSample Actual { get; }
    bool Receive(in CanFrame command);
    CanFrame Feedback(long timeUs);
    double Step(double angleRad, double speedRadS, double voltage, bool powered, double dt);
}

public interface ISuperCapEndpoint
{
    double EnergyJ { get; }
    bool Receive(in CanFrame command);
    CanFrame Feedback(long timeUs);
    double Step(double chassisW, double supplyV, double limitW, double dt);
}

public interface IRefereeTransport
{
    void Send(ReadOnlySpan<byte> frame, long nowUs);
    void Receive(ReadOnlySpan<byte> bytes, long nowUs);
    void Advance(long nowUs, ICollection<SerialPacket> serial, ICollection<BusFrame> can);
}
