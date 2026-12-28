namespace SimMaster.Mcu;

public readonly record struct BatterySnapshot(double OpenCircuitV, double ResistanceMilliOhm,
    double VoltageV, double CurrentA)
{
    public double DropV => OpenCircuitV - VoltageV;
    public double PowerW => VoltageV * CurrentA;
}

/// <summary>Common battery feeding three referee branches. Only chassis goes through the DC/DC.</summary>
internal static class BatteryBus
{
    internal static BatterySnapshot Step(CanMotor[] motors, SuperCapacitor? converter,
        double openCircuitV, double resistanceMilliOhm, double limitW, double dt, out double chassisW)
    {
        double resistance = resistanceMilliOhm * .001;
        double low = openCircuitV / 2, high = openCircuitV;
        double load = 0;
        bool constantLoad = false;
        // Select the high-voltage root of V² - Voc V + R P(V) = 0. At demand above
        // maximum transfer, clamp at the double root. P(V) includes back-EMF and copper loss.
        while (resistance > 0 && high - low > 1e-7)
        {
            double trial = (low + high) * .5;
            bool atTargets = true;
            if (!constantLoad)
            {
                double drive = 0, auxiliary = 0;
                foreach (var motor in motors)
                {
                    double power = motor.EstimatePower(trial, out bool atTarget);
                    atTargets &= atTarget;
                    if (motor.Binding.PowerPort == "chassis") drive += power;
                    else auxiliary += power;
                }
                if (converter != null) drive = converter.Evaluate(drive, dt).BatteryW;
                load = drive + auxiliary;
            }
            // Once the lower bound supplies every requested torque, increasing
            // voltage can never clip it. Keep bisecting on the same FP grid.
            if (resistance * load > trial * (openCircuitV - trial)) high = trial;
            else
            {
                low = trial;
                constantLoad = atTargets;
            }
        }

        double voltage = high;
        chassisW = 0;
        double otherW = 0;
        foreach (var motor in motors)
        {
            motor.ApplyVoltage(voltage);
            if (motor.Binding.PowerPort == "chassis") chassisW += motor.InputPowerW;
            else otherW += motor.InputPowerW;
        }
        if (converter != null) chassisW = converter.Step(chassisW, voltage, limitW, dt);
        return new(openCircuitV, resistanceMilliOhm, voltage, (chassisW + otherW) / voltage);
    }
}
