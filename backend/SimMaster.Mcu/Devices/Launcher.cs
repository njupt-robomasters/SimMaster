namespace SimMaster.Mcu;

public sealed class Launcher(LauncherBinding config)
{
    private double pending;
    private double lastShot = double.NegativeInfinity;
    private double elapsed;
    public float SpeedMps { get; private set; }
    public float RateHz { get; private set; }
    public long Shots { get; private set; }

    public int Advance(double leftRadS, double rightRadS, double feederDeltaRad, bool powered, double dt, bool allowCoast = false)
    {
        elapsed += dt;
        SpeedMps = (float)((Math.Abs(leftRadS) + Math.Abs(rightRadS)) * .5 * config.WheelRadiusM);
        if (elapsed - lastShot > Math.Max(.5, 2 / Math.Max(RateHz, 1))) RateHz = 0;
        if ((!powered && !allowCoast) || Math.Min(Math.Abs(leftRadS), Math.Abs(rightRadS)) * config.WheelRadiusM < 1)
        {
            pending = 0;
            return 0;
        }
        pending = Math.Max(0, pending + feederDeltaRad * config.ShotsPerRev / Math.Tau);
        var count = (int)Math.Floor(pending);
        if (count == 0) return 0;
        pending -= count;
        RateHz = (float)(count / (elapsed - lastShot));
        lastShot = elapsed;
        Shots += count;
        return count;
    }
}
