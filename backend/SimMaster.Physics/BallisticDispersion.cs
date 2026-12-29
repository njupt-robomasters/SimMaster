using System.Numerics;
using SimMaster.Core;

namespace SimMaster.Physics;

/// <summary>Sample once at the muzzle. Tracking and hit prediction use the nominal trajectory.</summary>
public readonly record struct BallisticDispersion
{
    private readonly double _speedSigma;
    private readonly double _angleSigma;

    public BallisticDispersion(float speedRangeMps, int distanceMeters)
    {
        _speedSigma = AppSettings.NormalizeProjectileSpeedRangeMps(speedRangeMps) / 6.0;
        var distance = Math.Clamp(distanceMeters, 0, 20);
        _angleSigma = distance == 0 ? 0 : Math.Atan(.0675 / distance) / 3;
    }

    public (Vector3 Velocity, float SpeedMps) SampleVelocity(Vector3 forward, float nominalSpeed, Random random)
    {
        if (_speedSigma == 0 && _angleSigma == 0) return (forward * nominalSpeed, nominalSpeed);
        double speed = nominalSpeed;
        if (_speedSigma > 0)
        {
            double sample;
            do sample = GaussianPair(random).X;
            while (Math.Abs(sample) > 3);
            speed += _speedSigma * sample;
        }
        // The muzzle sensor and referee use the sampled scalar. Taking the
        // norm of a projected float vector can put a legal shot over its limit.
        var measured = (float)speed;
        if (_angleSigma == 0) return (forward * measured, measured);

        // Rotate in the tangent plane by the sampled polar angle. Rejecting the tail
        // keeps the cone edge free of the point mass produced by clamping.
        (double X, double Y) offset;
        double radius;
        do
        {
            offset = GaussianPair(random);
            radius = Math.Sqrt(offset.X * offset.X + offset.Y * offset.Y);
        } while (radius > 3 || radius == 0);

        var axis = Math.Abs(forward.Z) < .9999f ? Vector3.UnitZ : Vector3.UnitY;
        var lateral = Vector3.Normalize(Vector3.Cross(axis, forward));
        var up = Vector3.Cross(forward, lateral);
        var tangent = lateral * (float)(offset.X / radius) + up * (float)(offset.Y / radius);
        var (sin, cos) = Math.SinCos(radius * _angleSigma);
        return (Vector3.Normalize(forward * (float)cos + tangent * (float)sin) * measured, measured);
    }

    private static (double X, double Y) GaussianPair(Random random)
    {
        var radius = Math.Sqrt(-2 * Math.Log(1 - random.NextDouble()));
        var (sin, cos) = Math.SinCos(Math.Tau * random.NextDouble());
        return (radius * cos, radius * sin);
    }
}
