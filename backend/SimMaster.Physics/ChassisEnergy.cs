using SimMaster.Core;

namespace SimMaster.Physics;

public readonly record struct EnergySnapshot(double PowerW, double BufferJ, double CapacitorJ, double CapacityJ,
    double ThrustScale, double CutSeconds, bool CapacitorEnabled, bool LimitEnabled, double LimitW = 0);

public sealed class ChassisEnergy
{
    public const double BufferCapacity = 60;
    public const double IdealCapacity = 2000;
    // Ideal direct-drive store uses the same 23.85 V and 10 A ratings as
    // the stock converter. MCU mode also models ESR and conversion losses.
    private const double FullVoltageV = 23.85;
    private const double CurrentLimitA = 10;
    private const double CapacitanceF = 2 * IdealCapacity / (FullVoltageV * FullVoltageV);
    private double buffer = BufferCapacity, capacitor = IdealCapacity, scale = 1, cut, interval;
    private double excessJ, uncoveredJ;
    public EnergySnapshot State { get; private set; } = new(0, BufferCapacity, IdealCapacity, IdealCapacity, 1, 0, false, false);

    public double StepDirect(double requestedW, PowerControlProfile policy, double dt,
        double quadraticW = 0, double idleW = 0)
    {
        if (!policy.DrivePowered)
        {
            Settle(0, policy, capacitor, IdealCapacity, 0, dt);
            return 0;
        }
        if (!policy.Enabled)
        {
            Settle(requestedW + quadraticW + idleW, policy, IdealCapacity, IdealCapacity, 1, dt);
            return 1;
        }
        // Mechanical power is linear in effort. Copper loss, slip and the
        // change of velocity over this step are quadratic in the same effort.
        double MaxEffort(double availableW)
        {
            double budgetW = Math.Max(0, availableW - idleW);
            if (requestedW + quadraticW <= budgetW) return 1;
            if (budgetW == 0) return 0;
            return 2 * budgetW / (requestedW + Math.Sqrt(requestedW * requestedW + 4 * quadraticW * budgetW));
        }

        double limit = Math.Max(1, policy.MaxPowerW);
        // E = C V² / 2. Bound both directions by the charge that can cross
        // in one step, including the last step before empty or full.
        double voltage = Math.Sqrt(2 * capacitor / CapacitanceF);
        double voltageStep = policy.SuperCapEnabled ? CurrentLimitA * dt / CapacitanceF : 0;
        double minVoltage = Math.Max(0, voltage - voltageStep);
        double maxVoltage = Math.Min(FullVoltageV, voltage + voltageStep);
        double supply = .5 * CapacitanceF * (voltage - minVoltage) * (voltage + minVoltage) / dt;
        double target = MaxEffort(limit + supply + buffer / .12);
        scale += (target - scale) * (1 - Math.Exp(-dt / .035));
        // Never borrow energy from the next integration step while the regulator is slewing.
        double available = limit + supply + buffer / dt;
        double thrust = cut > 0 ? 0 : Math.Min(scale, MaxEffort(available));
        double load = cut > 0 ? 0 : Math.Min(available, idleW + thrust * (requestedW + thrust * quadraticW));
        if (policy.SuperCapEnabled)
        {
            double charge = .5 * CapacitanceF * (maxVoltage - voltage) * (maxVoltage + voltage);
            double delta = Math.Clamp((limit - load) * dt, -supply * dt, charge);
            capacitor = Math.Clamp(capacitor + delta, 0, IdealCapacity);
            load += delta / dt;
        }
        Settle(load, policy, capacitor, IdealCapacity, thrust, dt);
        return thrust;
    }

    public void Settle(double batteryW, PowerControlProfile policy, double energyJ, double capacityJ, double thrust, double dt)
    {
        double limit = Math.Max(1, policy.MaxPowerW);
        if (!policy.Enabled)
        {
            // A later switch back to regulated power starts with full reserves and a fresh 100 ms window.
            buffer = BufferCapacity;
            capacitor = IdealCapacity;
            scale = 1;
            cut = interval = excessJ = uncoveredJ = 0;
            State = new(batteryW, buffer, capacitor, IdealCapacity, thrust, 0, policy.SuperCapEnabled, false, limit);
            return;
        }
        cut = policy.TripEnabled ? Math.Max(0, cut - dt) : 0;
        // Integrate real energy at solver cadence, then apply the 2027 §5.1.4 decision at 10 Hz.
        double delta = (batteryW - limit) * dt;
        excessJ += delta;
        // A regulated drive may spend the last joule exactly on the 100 ms boundary.
        // Only battery demand beyond the remaining reserve constitutes an overrun.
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
