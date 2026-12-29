using SimMaster.Mcu;
using Xunit;

namespace SimMaster.Engine.Tests;

public sealed class McuBatterySolverTests
{
    private const double Dt = .001;

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void MatchesFullBisectionWithChangingLimitsBackEmfAndBraking(bool useConverter)
    {
        var random = new Random(168);
        var motors = Enumerable.Range(0, 11).Select(i => new CanMotor(
            new("axis" + i, "joint" + i, "board", "can1", "motor", 0x200, 0x201,
                i < 6 ? "chassis" : "shooter", InvertDir: i % 2 == 1),
            new("DJI_CURRENT", 3.0, 20.0, i % 3 == 0 ? 0 : .2, RawCurrent: 16384))).ToArray();
        var cap = useConverter ? new SuperCapacitor(new(1, 2, 3, .05, 24, 10, .95,
            new("big", 0, 1, 1, 1, 100, 10, [new("busVoltage", 0, 100)]))) : null;
        for (int i = 0; i < 512; i++)
        {
            if (i % 16 == 0) cap?.Receive(new(1, [1, 0, (byte)random.Next(256), 0, 0, 0, 0, 0]));
            foreach (var motor in motors)
            {
                var bytes = new byte[8];
                random.NextBytes(bytes);
                if (i % 2 == 0) bytes[0] &= 7;
                motor.Receive(new(0x200, bytes));
                double speed = (random.NextDouble() - .5) * (i % 2 == 0 ? 80 : 600);
                motor.Prepare(0, speed, random.Next(5) != 0, Dt);
            }
            double open = random.NextDouble() * 18 + 12;
            double resistance = i % 17 == 0 ? 0 : random.NextDouble() * 450;
            double low = open / 2, high = open;
            while (resistance > 0 && high - low > 1e-7)
            {
                double trial = (low + high) * .5;
                double drive = 0, other = 0;
                foreach (var motor in motors)
                {
                    motor.ApplyVoltage(trial);
                    if (motor.Binding.PowerPort == "chassis") drive += motor.InputPowerW;
                    else other += motor.InputPowerW;
                }
                if (cap != null) drive = cap.Evaluate(drive, Dt).BatteryW;
                if (resistance * .001 * (drive + other) > trial * (open - trial)) high = trial;
                else low = trial;
            }
            var actual = BatteryBus.Step(motors, cap, open, resistance, 80, Dt, out _);
            Assert.Equal(BitConverter.DoubleToInt64Bits(high), BitConverter.DoubleToInt64Bits(actual.VoltageV));
        }
    }
}
