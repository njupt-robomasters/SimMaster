namespace SimMaster.Mcu;

// Jacobian rows map (hip,knee) rates to A/E. Its transpose maps torques back,
// so the five-bar constraint neither creates nor destroys mechanical work.
public readonly record struct FiveBarPose(double AngleA, double AngleE, double Hip, double KneeA, double KneeE)
{
    public (double A, double E) Speeds(double hip, double knee) =>
        (Hip * hip + KneeA * knee, Hip * hip + KneeE * knee);
    public (double Hip, double Knee) Torques(double a, double e) => (Hip * (a + e), KneeA * a + KneeE * e);

    public static FiveBarPose Solve(FiveBarBinding leg, double hip, double knee)
    {
        var (s, c) = Math.SinCos(knee);
        double dx = c * leg.Calf[0] + s * leg.Calf[1];
        double dz = -s * leg.Calf[0] + c * leg.Calf[1];
        double x = leg.Thigh[0] + dx, z = leg.Thigh[1] + dz;
        double length = Math.Max(1e-6, Math.Sqrt(x * x + z * z));
        double swing = hip + Math.Atan2(-x, -z);
        double dl = (x * dz - z * dx) / length;
        double ds = (x * dx + z * dz) / (length * length);
        double a = leg.ActiveLinkM, b = leg.PassiveLinkM;
        double cosine = Math.Clamp((length * length + a * a - b * b) / (2 * a * length), -.999999, .999999);
        double spread = Math.Acos(cosine);
        double derivative = -(1 - (a * a - b * b) / (length * length)) * dl / (2 * a * Math.Sin(spread));
        double center = Math.PI / 2 + leg.Mirror * swing;
        return new(Math.PI - center - spread, spread - center, -leg.Mirror,
            -leg.Mirror * ds - derivative, -leg.Mirror * ds + derivative);
    }
}
