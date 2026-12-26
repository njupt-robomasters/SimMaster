using SimMaster.Core;

namespace SimMaster.Physics;

public readonly record struct EnergySnapshot(double PowerW, double BufferJ, double CapacitorJ, double CapacityJ,
    double ThrustScale, double CutSeconds, bool CapacitorEnabled, bool LimitEnabled, double LimitW = 0);

/// <summary>Chassis power buffer integrator for 1 kHz MCU HIL battery &amp; referee power enforcement.</summary>
public sealed class ChassisEnergy
{
    public const double BufferCapacity = 60;
    public const double IdealCapacity = 2000;
    private double buffer = BufferCapacity, cut, interval;
    private double excessJ, uncoveredJ;
    public EnergySnapshot State { get; private set; } = new(0, BufferCapacity, IdealCapacity, IdealCapacity, 1, 0, false, false);

    public void Reset()
    {
        buffer = BufferCapacity;
        cut = interval = excessJ = uncoveredJ = 0;
        double capJ = State.CapacityJ > 0 ? State.CapacityJ : IdealCapacity;
        State = new(0, BufferCapacity, capJ, capJ, 1, 0, State.CapacitorEnabled, State.LimitEnabled, State.LimitW);
    }

    public void Settle(double batteryW, PowerControlProfile policy, double energyJ, double capacityJ, double thrust, double dt)
    {
        double limit = Math.Max(1, policy.MaxPowerW);
        if (!policy.Enabled)
        {
            buffer = BufferCapacity;
            cut = interval = excessJ = uncoveredJ = 0;
            State = new(batteryW, buffer, IdealCapacity, IdealCapacity, thrust, 0, policy.SuperCapEnabled, false, limit);
            return;
        }
        cut = policy.TripEnabled ? Math.Max(0, cut - dt) : 0;
        // Integrate real energy at solver cadence, then apply the 2027 §5.1.4 decision at 10 Hz.
        double delta = (batteryW - limit) * dt;
        excessJ += delta;
        uncoveredJ += Math.Max(0, delta - buffer);
        interval += dt;
        buffer = Math.Clamp(buffer - delta, 0, BufferCapacity);
        if (interval >= .1 - 1e-9)
        {
            if (policy.TripEnabled && buffer < 1e-6 && batteryW > limit + .01 && excessJ > 1e-5 && uncoveredJ > 1e-5 && cut <= 0)
                cut = 5;
            interval -= .1;
            excessJ = uncoveredJ = 0;
        }
        State = new(batteryW, buffer, energyJ, capacityJ, thrust, cut, policy.SuperCapEnabled, policy.Enabled, limit);
    }
}
