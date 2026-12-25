namespace SimMaster.Core;

public enum RuneStage { Idle, Activating, Active }

public sealed record RuneSide
{
    public RuneStage Stage { get; init; }
    public bool Large { get; init; }
    public bool NoTimeout { get; init; }
    public bool InStepMode { get; init; }
    public double AutoStepRemaining { get; init; }
    public int Opportunities { get; init; }
    public int CompletedLarge { get; init; }
    public int Lit { get; init; }
    public int Locked { get; init; }
    public int Groups { get; init; }
    public double Remaining { get; init; }
    public double ArmTime { get; init; }
    public double Blanking { get; init; }
    public double BonusExperience { get; init; }
    // Two entries per group. -1 is invalid, zero is empty or missed.
    public IReadOnlyList<int> Rings { get; init; } = new int[10];
    public int MinimumRing => Large ? 1 + 3 * Math.Min(2, CompletedLarge) : 1;
    public int Hits => Rings.Count(score => score > 0);
    public double Average => Rings.Where(score => score > 0).DefaultIfEmpty().Average();
    public bool SecondWindow => Large && Groups < 5 && Rings[Groups * 2] > 0;
    public double Defense => Stage != RuneStage.Active || NoTimeout ? 0 : Large && Average > 9 ? .5 : .25;
}

public readonly record struct RuneMotion(double Angle, int Direction, double Time = 0,
    double Amplitude = 0, double Frequency = 0)
{
    public double AngleAt(double seconds)
    {
        double delta = Frequency > 0
            ? (2.090 - Amplitude) * seconds + Amplitude / Frequency *
                (Math.Cos(Frequency * Time) - Math.Cos(Frequency * (Time + seconds)))
            : Math.PI / 3 * seconds;
        return Angle + Direction * delta;
    }
}

public sealed record PowerRuneState(RuneMotion Motion, RuneSide Red, RuneSide Blue, int Granted = 0,
    bool PracticeLarge = false, bool Stopped = false)
{
    public RuneSide Side(int side) => side == 0 ? Red : Blue;
}
